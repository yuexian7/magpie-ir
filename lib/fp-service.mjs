// Detached one-shot sampler. No listening port, browser API, page navigation,
// or credentials in assets. A host restart neither kills nor replays a sample.
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {preflightFingerprint,loadFpDetector,runFingerprint,fingerprintRecord,askSample} from './fingerprint.mjs';
import {parseNumbers} from '../vendor/lmfpd-sdk/index.js';
import {dir,readJson,putOnce,validToken,targetOf,localGateway,finish,publish,stopped,terminal} from './fp-mailbox.mjs';

const BUDGET_MS=20*60_000;
const progressKeys=['stage','round','total','roundDone','roundTotal','requestsDone','requestsTotal','failed',
  'event','sample','sampleIndex','roundIndex','attempt','sampleState','retryable','retryDelayMs','httpStatus'];
const cleanProgress=e=>Object.fromEntries(progressKeys.filter(k=>e[k]!==undefined).map(k=>[k,e[k]]));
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
  runner=runFingerprint,ask=askSample,budgetMs=BUDGET_MS}) {
  const d=dir(root,token);
  const now=Date.now();
  // Lock file exists before execution starts; a crash during preflight/bank/run
  // cannot rerun potentially billable prompts automatically.
  if(stopped(root,token) || !putOnce(join(d,'worker.json'),{pid:process.pid,at:now}))return;
  const command=readJson(join(d,'request.json'));
  if(command?.target?.token!==token) throw new Error('无有效任务');
  const target=targetOf(command.target), gateway=localGateway(command.gateway);
  const ac=new AbortController(), {signal}=ac;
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
      finish(root,{...job,phase:'error',stage:'preflight',error:'这个账号或模型现在请求不了，也可能读不到本机账号列表。没有发出任何题目。'});return;
    }
    update({stage:'bank',account:pinned.account});
    const bank=await interruptible(()=>detectorLoader(join(root,'.ir-fp-data.bin')),signal);
    if(!current())return;
    const dialogue=new Map();
    const setTurn=(round,sample,data)=>{
      if(!current())return;
      const key=round+':'+sample;
      dialogue.set(key,{round,sample,...dialogue.get(key),...data});
      update({dialogue:[...dialogue.values()].sort((a,b)=>a.round-b.round||a.sample-b.sample)});
    };
    const out=await interruptible(()=>runner({url:gateway,model:pinned.model,account:pinned.account,accountPin:pinned.pin,
      requirePin:true,rounds:target.rounds,detector:bank.detector,signal,
      onProgress:e=>update(cleanProgress(e)),
      sampleTransport:async({challenge,round,index,signal:askSignal})=>{
        if(!current()||askSignal.aborted)return {ok:false,cancelled:true,code:'cancelled'};
        setTurn(round,index+1,{question:String(challenge.prompt).slice(0,3500),answer:'',state:'running'});
        const answer=await ask({url:gateway,model:pinned.model,account:pinned.account,accountPin:pinned.pin,requirePin:true,challenge,signal:askSignal});
        if(current()&&!askSignal.aborted){
          // Actual answer values for this synthetic 1..355 number challenge only.
          // Never publish untrusted free text, errors, response headers or keys.
          const values=answer.ok ? parseNumbers(String(answer.text||'')).filter(n=>n>=1&&n<=355).slice(0,355) : [];
          setTurn(round,index+1,{answer:values.join(', '),state:answer.ok?'done':'failed'});
        }
        return answer;
      },
    }),signal);
    if(!current())return;
    if(out.cancelled) {finish(root,{...job,phase:'cancelled',stage:'',dialogue:[]});return;}
    const error=out.error?'请求失败，或回来的模型对不上；错误响应没有被算作成功样本。':'';
    const samples=(out.samples||[]).map(s=>({...s,model:s.model===pinned.model?pinned.model:null,error:s.error?'这次请求没跑完':null}));
    const record=fingerprintRecord({...target,...out,account:pinned.account,bankAt:bank.builtAt,samples,error});
    finish(root,{...job,phase:error?'error':'done',stage:'',bankAt:bank.builtAt,error},record);
  } catch {
    if(!safeTerminal(root,token) && !stopped(root,token))finish(root,{...job,phase:'error',stage:'',error:'这次测试中断了，请检查本机网关和参考数据。'});
  } finally {clearInterval(tick);ac.abort('complete');}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url) && process.argv[2]==='--work') {
  const token=Number(process.argv[3]), root=process.cwd();
  if(!validToken(token))process.exit(2);
  try { await runPageWorker({root,token}); process.exit(0); }
  catch { try {finish(root,{token,phase:'error',stage:'',error:'识别进程没能启动'});}catch{}process.exit(1); }
}
