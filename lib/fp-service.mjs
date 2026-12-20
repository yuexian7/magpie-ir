// Detached one-shot sampler. No listening port or foreground browser. The
// isolated headless browser loads only the built-in local chat page; a host
// restart neither kills nor replays a potentially billable sample.
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {preflightFingerprint,loadFpDetector,runFingerprint,fingerprintRecord} from './fingerprint.mjs';
import {createChatTransport} from './fp-chat.mjs';
import {resolveFingerprintConcurrency} from './fp-concurrency.mjs';
import {parseNumbers} from '../vendor/lmfpd-sdk/index.js';
import {dir,readJson,putOnce,validToken,targetOf,localGateway,finish,publish,stopped,terminal} from './fp-mailbox.mjs';

const BUDGET_MS=20*60_000;
const progressKeys=['stage','round','total','roundDone','roundTotal','requestsDone','requestsTotal','failed',
  'event','sample','sampleIndex','roundIndex','attempt','sampleState','retryable','retryDelayMs','httpStatus'];
const cleanProgress=e=>Object.fromEntries(progressKeys.filter(k=>e[k]!==undefined && !['requestsDone','failed','httpStatus'].includes(k)).map(k=>[k,e[k]]));
const FAILURE_CODES=new Set(['http','protocol','model','truncated','timeout','network','hostrestart']);
const safeFailure=answer=>({failureCode:FAILURE_CODES.has(answer?.code)?answer.code:'protocol',
  httpStatus:Number.isInteger(answer?.httpStatus)&&answer.httpStatus>=100&&answer.httpStatus<=599?answer.httpStatus:null});
const safeTerminal=(root,token)=>{try {return terminal(root,token);} catch {return null;}};
// Do not wait indefinitely for a bank loader that does not support abort.
function interruptible(operation,signal) {
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(new Error('cancelled'));
    if(signal.aborted) return stop();
    signal.addEventListener('abort',stop,{once:true});
    Promise.resolve().then(operation).then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
  });
}
export async function runPageWorker({root,token,preflight=preflightFingerprint,detectorLoader=loadFpDetector,
  runner=runFingerprint,ask,chatTransport=createChatTransport,budgetMs=BUDGET_MS,configFile}) {
  const d=dir(root,token);
  const now=Date.now();
  // Lock file exists before execution starts; a crash during preflight/bank/run
  // cannot rerun potentially billable prompts automatically.
  if(stopped(root,token) || !putOnce(join(d,'worker.json'),{pid:process.pid,at:now}))return;
  const command=readJson(join(d,'request.json'));
  if(command?.target?.token!==token) throw new Error('无有效任务');
  const target=targetOf(command.target), gateway=localGateway(command.gateway);
  const ac=new AbortController(), {signal}=ac;
  let browser;
  let job={...target,phase:'running',stage:'preflight',requestsDone:0,requestsTotal:target.rounds*3,dialogue:[],error:''};
  const current=()=>!signal.aborted && !stopped(root,token);
  // 进度写入永远不能让正在飞的请求失败。之前这里把任何磁盘异常都当成中止
  // 信号，一次「文件被占用」就会掐断一个已经发出、已经计费的样本，magpie
  // 那边看到的正是 the agent canceled the request（499）。
  const update=(patch={})=>{
    if(!current())return;
    job={...job,...patch};
    try {const out=publish(root,job);if(out)job=out;} catch {}
  };
  const tick=setInterval(()=>{
    if(!current()){ac.abort('cancel');return;}
    if(Date.now()-command.at>budgetMs) { finish(root,{...job,phase:'error',stage:'',error:'这次测试超过时限，已中止。'});ac.abort('timeout');return; }
    if(Date.now()-(job.beat||0)>2000) update();
  },100);
  try {
    update();
    const pinned=await interruptible(()=>preflight({url:gateway,...target,signal}),signal);
    if(!current()) return;
    if(!pinned?.ok || !pinned.pin) {
      // The preflight owns these authored diagnostics (404, timeout, disabled
      // account, unavailable model); preserve them instead of one generic error.
      finish(root,{...job,phase:'error',stage:'preflight',failureCode:'preflight',error:String(pinned?.error||'这个账号或模型现在请求不了，或读不到本机账号列表。').slice(0,600)+' 没有发出任何题目；不会自动重试。'});return;
    }
    update({stage:'bank',account:pinned.account});
    const concurrency=await resolveFingerprintConcurrency({gateway,pinned,target,configFile});
    update({concurrency});
    const bank=await interruptible(()=>detectorLoader(join(root,'.ir-fp-data.bin')),signal);
    if(!current())return;
    // Bank and selected-account preflight must succeed before starting Chromium.
    // An explicit ask preserves offline test injection; production has no ordinary
    // gateway transport fallback, even when the chat page/browser is unavailable.
    if(typeof ask!=='function') {
      update({stage:'chat',startupStage:'browser',detail:'正在创建隔离后台聊天；尚未发送题目…'});
      browser=await interruptible(()=>chatTransport({url:gateway,model:pinned.model,accountPin:pinned.pin,signal,
        onProgress:e=>update({stage:'chat',startupStage:e.startupStage,detail:e.detail})}),signal);
    }
    if(!current())return;
    update({detail:'',startupStage:''});
    const sampleAsk=typeof ask==='function'?ask:args=>browser.ask(args);
    const runAc=new AbortController();
    const abortRun=()=>runAc.abort(signal.reason);
    signal.addEventListener('abort',abortRun,{once:true});
    let requestFailed=false;
    const dialogue=new Map();
    // fp-run counts queued cancellations as finished samples. The page must show
    // only completed requests that actually entered this transport, not 9/9 after
    // the first failed request cancels the eight never-sent questions.
    const requestCounts=()=>({requestsDone:[...dialogue.values()].filter(d=>['done','failed'].includes(d.state)).length,
      failed:[...dialogue.values()].filter(d=>d.state==='failed').length});
    const setTurn=(round,sample,data)=>{
      if(!current())return;
      const key=round+':'+sample;
      dialogue.set(key,{round,sample,...dialogue.get(key),...data});
      update({dialogue:[...dialogue.values()].sort((a,b)=>a.round-b.round||a.sample-b.sample),...requestCounts()});
    };
    const out=await interruptible(()=>runner({url:gateway,model:pinned.model,account:pinned.account,accountPin:pinned.pin,
      requirePin:true,rounds:target.rounds,detector:bank.detector,signal:runAc.signal,tries:1,concurrency,
      onProgress:e=>{
        update({...cleanProgress(e),...requestCounts()});
        // The runner retries only an explicitly recoverable transport interruption.
        // Stop after the final failed attempt, then map this internal
        // stop to an error, not a user cancellation. Never replace questions.
        if(e.event==='attempt-failed'){requestFailed=true;runAc.abort('sample-failed');}
      },
      sampleTransport:async({challenge,round,index,signal:askSignal})=>{
        if(!current()||askSignal.aborted)return {ok:false,cancelled:true,code:'cancelled'};
        setTurn(round,index+1,{question:String(challenge.prompt).slice(0,3500),answer:'',state:'running'});
        let answer;
        try {answer=await sampleAsk({url:gateway,model:pinned.model,account:pinned.account,accountPin:pinned.pin,requirePin:true,challenge,signal:askSignal});}
        catch {answer={ok:false,code:'network',error:'聊天后台连接失败',retryable:false};}
        if(current()&&!askSignal.aborted){
          // Actual answer values for this synthetic 1..355 number challenge only.
          // Never publish untrusted free text, errors, response headers or keys.
          const values=answer?.ok ? parseNumbers(String(answer.text||'')).filter(n=>n>=1&&n<=355).slice(0,355) : [];
          // 并发中第一条失败会停止其余请求；其余被停止后的499不能覆盖真正原因。
          if(!answer?.ok && !job.failureCode)update({...safeFailure(answer),rawError:String(answer.error||'')});
          setTurn(round,index+1,{answer:answer?.ok?values.join(', '):String(answer.error||''),state:answer?.ok?'done':'failed'});
        }
        // Only a structured 499/backend interruption is recoverable here.
        // Arbitrary injected retryable flags never replay a billable question.
        return {...answer,retryable:false};
      },
    }),signal);
    signal.removeEventListener('abort',abortRun);
    if(!current())return;
    if(requestFailed){out.cancelled=false;out.error='聊天请求失败，已停止；没有更换模型或补题。';}
    if(out.cancelled) {finish(root,{...job,phase:'cancelled',stage:'',dialogue:[]});return;}
    const diagnostic=job.failureCode?('（'+job.failureCode+(job.httpStatus?'；HTTP '+job.httpStatus:'')+'）'):'';
    const error=out.error?(job.rawError||out.error)+diagnostic:'';
    const samples=(out.samples||[]).map(s=>({...s,model:s.model===pinned.model?pinned.model:null,error:s.error?'这次请求没跑完':null}));
    const record=fingerprintRecord({...target,...out,account:pinned.account,bankAt:bank.builtAt,samples,error});
    finish(root,{...job,...requestCounts(),phase:error?'error':'done',stage:'',decision:record.decision,bankAt:bank.builtAt,error},record);
  } catch (err) {
    const labels={browser:'隔离浏览器启动失败；请检查本机 Chrome/Edge、IR_CHROME 和 Node 原生 WebSocket',
      cdp:'后台浏览器连接失败',page:'本机内置聊天页载入失败',catalog:'聊天模型目录核对失败',ready:'后台聊天就绪检查中断'};
    const startupStage=labels[err?.startupStage]?err.startupStage:job.startupStage;
    const message=job.stage==='chat'&&!browser
      ? (labels[startupStage]||'本地聊天后台创建失败')+'。没有发送题目；请修复后手动重新开始。'
      : job.stage==='bank'&&!browser ? '参考数据读取失败；请检查本地参考库，或手动更新参考数据。没有发送题目。'
      : job.stage==='preflight' ? '账号与模型预检中断；没有发送题目。'
      : '本地聊天后台中断，已停止；没有自动重试或补题。';
    const httpStatus=Number.isInteger(err?.httpStatus)&&err.httpStatus>=100&&err.httpStatus<=599?err.httpStatus:null;
    if(!safeTerminal(root,token) && !stopped(root,token))finish(root,{...job,phase:'error',startupStage,
      failureCode:job.stage==='chat'?'startup':job.stage,httpStatus,error:message+(httpStatus?'（HTTP '+httpStatus+'）':'')});
  } finally {clearInterval(tick);ac.abort('complete');await browser?.close();}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url) && process.argv[2]==='--work') {
  const token=Number(process.argv[3]), root=process.cwd();
  if(!validToken(token))process.exit(2);
  try { await runPageWorker({root,token}); process.exit(0); }
  catch { try {finish(root,{token,phase:'error',stage:'',error:'识别进程没能启动'});}catch{}process.exit(1); }
}
