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
  const update=(patch={})=>{if(current()) {job={...job,...patch}; const out=publish(root,job);if(out)job=out;} };
  const tick=setInterval(()=>{
    try {
      if(!current()) ac.abort('cancel');
      else if(Date.now()-command.at>budgetMs) { finish(root,{...job,phase:'error',stage:'',error:'测试超过时限，已中止。'});ac.abort('timeout'); }
      else if(Date.now()-(job.beat||0)>2000) update();
    } catch { ac.abort('storage error'); }
  },100);
  try {
    update();
    const pinned=await interruptible(()=>preflight({url:gateway,...target,signal}),signal);
    if(!current()) return;
    if(!pinned?.ok || !pinned.pin) {
      finish(root,{...job,phase:'error',stage:'preflight',error:'指定的账号或模型不可请求，或无法读取本机账号列表。未发题。'});return;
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
    const error=out.error?'指纹请求失败或响应模型不符；未将错误响应当作成功样本。':'';
    const samples=(out.samples||[]).map(s=>({...s,model:s.model===pinned.model?pinned.model:null,error:s.error?'样本请求未完成':null}));
    const record=fingerprintRecord({...target,...out,account:pinned.account,bankAt:bank.builtAt,samples,error});
    finish(root,{...job,phase:error?'error':'done',stage:'',bankAt:bank.builtAt,error},record);
  } catch {
    if(!terminal(root,token) && !stopped(root,token))finish(root,{...job,phase:'error',stage:'',error:'指纹测试中断，请核对本机网关和参考库。'});
  } finally {clearInterval(tick);ac.abort('complete');}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url) && process.argv[2]==='--work') {
  const token=Number(process.argv[3]), root=process.cwd();
  if(!validToken(token))process.exit(2);
  try { await runPageWorker({root,token}); process.exit(0); }
  catch { try {finish(root,{token,phase:'error',stage:'',error:'指纹进程未能运行'});}catch{}process.exit(1); }
}
