import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {acceptLibraryJob,isLibraryTerminal,libraryLockActive,newerLibraryJob,terminalLibraryJob} from "../lib/library-job.mjs";

const host=readFileSync("host.js","utf8");
const start=host.indexOf("async function manageModelLibrary(");
const manageSource=host.slice(start,host.indexOf("let groupBusy",start)).replace('const {spawn}=await import("node:child_process");',"const {spawn}=workerSpawner;");
assert.ok(manageSource.includes("workerSpawner"),"test must use the injected spawner");
const clone=value=>value==null?value:JSON.parse(JSON.stringify(value));
const DEAD_PID=987654;
// terminalLibraryJob 用模块里的 Date.now；统一冻结测试时钟，避免假时间与真实时间混用。
const realNowFn=Date.now;let nowRef=realNowFn();Date.now=()=>nowRef;
try{
function harness(seed={}){
  nowRef=base;
  const clock={now:nowRef};
  const startNow=clock.now;
  const state={lastLibraryToken:0,lastLibraryCancel:0,...seed.state};
  let job=seed.job?clone(seed.job):null;
  let progress=seed.progress?clone(seed.progress):null;
  let lock=seed.lock?clone(seed.lock):null;
  const meta=seed.meta||{mtimeMs:7,size:20,fetchedAt:startNow};
  const spawns=[],patches=[],logs=[],runCalls=[];
  const h={clock,state,spawns,patches,logs,runCalls,getJob:()=>job,getProgress:()=>progress,getLock:()=>lock,setJob:v=>{job=clone(v);},setProgress:v=>{progress=clone(v);},setLock:v=>{lock=clone(v);}};
  const sync=next=>{
    if(!next)return;
    if(!progress||newerLibraryJob(next,progress)===next||isLibraryTerminal(next)&&Number(next.token)>=Number(progress.token))progress=clone(next);
  };
  const ctx={
    libraryBusy:false,num:Number,Date:{now:()=>clock.now},process:{versions:{},execPath:"node",kill:pid=>{if(pid===DEAD_PID)throw Object.assign(new Error("dead"),{code:"ESRCH"});return true;}},
    join:(...a)=>a.join("/"),basename:p=>String(p).split(/[\\/]/).pop(),DIR:"root",
    MODEL_LIBRARY:"cache",MODEL_LIBRARY_TTL:604800000,LIBRARY_JOB:"JOB",LIBRARY_LOCK:"LOCK",LIBRARY_CANCEL:"CANCEL",
    loadState:async()=>state,mutateState:async fn=>{fn(state);},
    readJSONFile:async file=>file===ctx.LIBRARY_JOB?clone(job):file===ctx.LIBRARY_CANCEL?null:null,
    readModelLibraryMeta:async()=>meta,
    updateJob:async(kind,patch)=>{patches.push(clone(patch));},
    readLibraryProgress:async()=>clone(progress),
    syncLibraryProgress:async next=>{sync(next);return true;},
    writeLibraryJob:async next=>{
      if(job&&Number(job.token)>Number(next.token))return false;
      if(job&&job.phase==="cancelled"&&job.token===next.token)return false;
      job=clone(next);sync(job);return true;
    },
    writeLibraryJobIfAllowed:async next=>{
      if(job&&!acceptLibraryJob(job,next))return false;
      job=clone(next);sync(job);return true;
    },
    readLibraryLock:async()=>clone(lock),libraryLockActive,
    acquireLibraryLock:async(_file,token)=>{if(lock&&libraryLockActive(lock,clock.now))return null;lock={token,pid:process.pid,host:true,beatAt:clock.now};return clone(lock);},
    releaseLibraryLock:async(_file,token)=>{if(lock&&Number(lock.token)===Number(token))lock=null;return true;},
    writeLibraryCancelMarker:async()=>{},
    newerLibraryJob,isLibraryTerminal,terminalLibraryJob,
    open:async()=>({fd:2,close:async()=>{}}),clearFileCache:()=>{},
    log:{info(){},warn(){},op:(action,data)=>logs.push({action,data:clone(data)})},
    run:async reason=>{runCalls.push(reason);state.libraryMeta={mtimeMs:meta.mtimeMs,size:meta.size};return {};},
  };
  let spawnCount=0;
  ctx.workerSpawner={spawn:(exe,args)=>{
    const handlers={};
    const child={pid:6000+spawnCount++,args,handlers,once:(event,cb)=>{handlers[event]=cb;},unref(){}};
    spawns.push(child);return child;
  }};
  vm.runInNewContext(manageSource,ctx);
  h.ctx=ctx;
  h.manage=async(options={},force=true)=>ctx.manageModelLibrary({irLibraryRefreshAt:0,...options},force,ctx.run);
  return h;
}

const base=nowRef;
{
  // 1) 锁还在但 pid 已死：下一次 tick 立即判错；15 秒后换新 token 自动重试，成功后 ready 单调。
  const h=harness({job:{token:1000,phase:"downloading",automatic:false,attempt:1,maxAttempts:2,updatedAt:base-61000,receivedBytes:5},lock:{token:1000,pid:DEAD_PID,beatAt:base-2000},state:{lastLibraryToken:1000}});
  await h.manage({irLibraryRefreshAt:1000});
  let job=h.getJob();
  assert.equal(job.phase,"error","dead pid must end the job immediately");
  assert.match(job.error,/pid=987654/);assert.match(job.error,/已退出/);assert.match(job.error,/61 秒没有进度/);
  assert.equal(job.attempt,1);assert.equal(job.finishedAt,base);
  assert.equal(h.spawns.length,0,"must not spawn in the same tick that writes the death terminal");
  assert.equal(h.getProgress().phase,"error");assert.equal(h.getProgress().token,1000);
  assert.ok(h.logs.some(x=>x.action==="library.dead"),"dead worker must leave an op log");
  h.clock.now+=14000;await h.manage({irLibraryRefreshAt:1000});
  assert.equal(h.spawns.length,0,"no retry before the retry delay");
  h.clock.now+=1500;await h.manage({irLibraryRefreshAt:1000});
  assert.equal(h.spawns.length,1,"one automatic retry after the retry delay");
  job=h.getJob();assert.equal(job.phase,"downloading");assert.equal(job.attempt,2);assert.equal(job.retryOf,1000);assert.equal(job.automatic,true);
  assert.ok(job.token>1000,"retry token must pass the monotonic gate");
  assert.equal(h.spawns[0].args[2],"automatic");
  assert.ok(h.logs.some(x=>x.action==="library.retry"&&x.data.attempt===2&&x.data.retryOf===1000));
  const retryToken=job.token;
  h.setJob(terminalLibraryJob(job,"ready",{fetchedAt:base+30500,count:3,dataDate:"2026-12-22",downloaded:true,error:""}));
  h.setProgress(h.getJob());h.setLock(null);h.clock.now+=1000;
  await h.manage({irLibraryRefreshAt:1000});
  job=h.getJob();assert.equal(job.phase,"ready");assert.equal(job.token,retryToken);assert.equal(job.attempt,2);
  assert.equal(h.state.lastLibraryApplied,retryToken,"retry success must be applied");
  assert.equal(h.patches.at(-1).phase,"ready");
  const spawnedBefore=h.spawns.length;await h.manage({irLibraryRefreshAt:1000});assert.equal(h.spawns.length,spawnedBefore,"ready must stay stable");
}

{
  // 1b) 连续两次自动重试都要发生，第三次失败才停止。
  const h=harness({state:{lastLibraryToken:0}});
  await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,1);
  let job=h.getJob();
  h.setJob(terminalLibraryJob(job,"error",{error:"第一次网络失败"}));
  h.setLock(null);h.clock.now+=16000;await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,2,"first retry");
  job=h.getJob();assert.equal(job.attempt,2);
  h.setJob(terminalLibraryJob(job,"error",{error:"第二次网络失败"}));
  h.setLock(null);h.clock.now+=16000;await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,3,"second retry");
  job=h.getJob();assert.equal(job.attempt,3);
  h.setJob(terminalLibraryJob(job,"error",{error:"第三次仍然失败"}));
  h.setLock(null);h.clock.now+=16000;await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,3,"exhausted after three attempts");
}

{
  // 2) 第三次仍失败（attempt=3/maxAttempts=3）后不得无限重试；手动刷新永远可以重开新周期。
  const h=harness({job:{token:2000,phase:"error",automatic:true,attempt:3,maxAttempts:3,retryOf:1900,updatedAt:base-16000,finishedAt:base-16000,error:"网络失败"},state:{lastLibraryToken:2000,lastLibraryRetryOf:2000}});
  await h.manage({irLibraryRefreshAt:2000});assert.equal(h.spawns.length,0);
  h.clock.now+=16000;await h.manage({irLibraryRefreshAt:2000});assert.equal(h.spawns.length,0,"attempt 3 failure must not schedule attempt 4");
  h.clock.now+=60000;await h.manage({irLibraryRefreshAt:2000});assert.equal(h.spawns.length,0,"still no fourth attempt");
  h.clock.now+=1000;const manualToken=h.clock.now;
  await h.manage({irLibraryRefreshAt:manualToken});
  assert.equal(h.spawns.length,1,"manual click after failure must work immediately");
  const job=h.getJob();assert.equal(job.token,manualToken);assert.equal(job.attempt,1);assert.equal(job.automatic,false);
  assert.equal(h.spawns[0].args[1],String(manualToken));assert.equal(h.spawns[0].args[2],"manual");
  assert.equal(h.state.lastLibraryToken,manualToken);
}

{
  // 3) 权威 job 写失败时 worker 只把 ready 写进了 library-progress.js；宿主不能误判成失败。
  const ready={token:4000,phase:"ready",automatic:true,attempt:1,updatedAt:base-1000,finishedAt:base-1000,count:7,dataDate:"2026-12-22",fetchedAt:base-1000,downloaded:true,error:""};
  const h=harness({job:{token:4000,phase:"downloading",automatic:true,attempt:1,updatedAt:base-5000,receivedBytes:9},progress:ready,lock:null,state:{lastLibraryToken:0}});
  await h.manage({irLibraryRefreshAt:0},false);
  assert.equal(h.getJob().phase,"ready","progress terminal must be adopted instead of overwritten by an error");
  assert.equal(h.getJob().count,7);assert.equal(h.getProgress().phase,"ready");
  assert.equal(h.spawns.length,0);assert.equal(h.state.lastLibraryApplied,4000);
  assert.ok(h.logs.some(x=>x.action==="library.heal"));
}

{
  // 4) 真实 child exit 回调立即写终态（含 code/signal），不依赖 60 秒轮询。
  const h=harness({state:{lastLibraryToken:0}});
  await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,1);const child=h.spawns[0];assert.equal(typeof child.handlers.exit,"function");
  child.handlers.exit(1,null);
  await new Promise(resolve=>setTimeout(resolve,20));
  let job=h.getJob();
  assert.equal(job.phase,"error");assert.equal(job.exitCode,1);assert.equal(job.exitSignal,null);assert.match(job.error,/code=1/);assert.equal(job.failure,"worker-exit");
  assert.ok(job.finishedAt>=base);assert.equal(h.getProgress().phase,"error");
  assert.ok(h.logs.some(x=>x.action==="library.exit"&&x.data.code===1));
  assert.equal(h.getLock(),null,"exit handler must release its own lock");
  h.clock.now+=15001;await h.manage({irLibraryRefreshAt:5000});
  assert.equal(h.spawns.length,2,"exit failure must auto retry after the retry delay");
  job=h.getJob();assert.equal(job.attempt,2);assert.equal(job.retryOf,5000);assert.equal(job.automatic,true);assert.equal(h.spawns[1].args[2],"automatic");
}

{
  // 5) 锁匹配但心跳停了：pid 还活着时最多等 60 秒；超过后错误要说明心跳停了多久。
  const h=harness({job:{token:6000,phase:"downloading",automatic:false,attempt:1,updatedAt:base-30000,receivedBytes:1},lock:{token:6000,pid:process.pid,beatAt:base-95000},state:{lastLibraryToken:6000}});
  await h.manage({irLibraryRefreshAt:6000});
  assert.equal(h.getJob().phase,"downloading","healthy pid with stale lock gets the 60s grace");
  h.clock.now+=31000;await h.manage({irLibraryRefreshAt:6000});
  assert.equal(h.getJob().phase,"error");assert.match(h.getJob().error,/锁心跳已停止/);assert.match(h.getJob().error,/61 秒没有进度/);
}

{
  // 6) 空闲轮询不重写 jobs：同样内容第二次 updateJob 不落盘，改变后才写。
  const jobsSource=host.slice(host.indexOf("let jobsCache = null;"),host.indexOf("let libraryBusy = false;"));
  let current={token:7,phase:"ready",updatedAt:base,fetchedAt:base,count:2,error:""};
  let writes=0,jsWrites=0,lastJs="";
  const jobsCtx={
    pluginDisposed:false,activeHostEpoch:0,
    readJSON:file=>file==="JOBS"?{}:null,
    readJSONFile:async file=>file==="LIBRARY_JOB"?current:null,
    LIBRARY_JOB:"LIBRARY_JOB",JOBS:"JOBS",JOBS_JS:"JOBS_JS",isLibraryTerminal,
    writeAtomic:async file=>{if(file==="JOBS")writes++;},
    writeIfChanged:async(file,text)=>{if(file==="JOBS_JS"&&text!==lastJs){lastJs=text;jsWrites++;}return true;},
    log:{op(){},warn(){}},
  };
  vm.runInNewContext(jobsSource,jobsCtx);
  await jobsCtx.updateJob("library",current);
  const afterFirst=writes,jsAfterFirst=jsWrites;assert.equal(afterFirst,1);assert.equal(jsAfterFirst,1);
  await jobsCtx.updateJob("library",current);await jobsCtx.updateJob("library",current);
  assert.equal(writes,afterFirst,"identical library poll must not rewrite .ir-jobs.json");
  assert.equal(jsWrites,jsAfterFirst,"identical library poll must not rewrite jobs.js");
  current={...current,phase:"error",error:"boom",updatedAt:base+1};
  await jobsCtx.updateJob("library",current);assert.ok(writes>afterFirst,"real change must still be written");
  const afterChange=writes;await jobsCtx.updateJob("library",current);assert.equal(writes,afterChange);
}

console.log("library retry: dead pid/lock immediate terminal, 15s automatic retries, ready monotonic, bounded attempts, manual reopen, progress heal, exit handler, idle job dedupe PASS");
}finally{Date.now=realNowFn;}
