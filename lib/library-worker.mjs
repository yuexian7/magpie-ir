// Independent download: shared Bun host restarts cannot cancel the library request.
// 这个进程是模型库更新的唯一写者。进度/终态都经过单调闸门，取消标记由宿主
// 写文件通知，迟到的 ready/error 不会覆盖较新的 cancelled/error。
import {readFile,writeFile,rename,unlink} from "node:fs/promises";
import {readFileSync} from "node:fs";
import {join,dirname,basename} from "node:path";
import {fileURLToPath} from "node:url";
import {ensureModelLibrary,isModelLibraryCancelled,MODEL_LIBRARY_TIMEOUT_MS,MODEL_LIBRARY_STALL_MS} from "./model-library.mjs";
import {acceptLibraryJob,acquireLibraryLock,isLibraryTerminal,readLibraryLock,releaseLibraryLock,terminalLibraryJob,touchLibraryLock,withLibraryGuard} from "./library-job.mjs";
const root=dirname(dirname(fileURLToPath(import.meta.url))),token=Number(process.argv[2]);
if(!Number.isSafeInteger(token)||token<1)throw new Error("Invalid library token");
const automatic=process.argv[3]==="automatic",file=join(root,".ir-library-job.json"),cancelFile=join(root,".ir-library-cancel.json"),lockFile=join(root,".ir-library-job.lock");
const progressFile=join(root,"page","library-progress.js");
async function atomic(path,text){
  const tmp=path+"."+process.pid+"."+Date.now()+".tmp";
  try{
    await writeFile(tmp,text,"utf8");
    for(let attempt=0;;attempt++){
      try{await rename(tmp,path);break;}
      catch(err){
        if(!["EPERM","EBUSY"].includes(err?.code)||attempt>=6){
          throw Object.assign(new Error("模型库状态写入失败（"+(err?.code||"IO")+"，"+basename(path)+"）"),{code:err?.code||"LIBRARY_IO",cause:err});
        }
        await new Promise(resolve=>setTimeout(resolve,20*(2**attempt)));
      }
    }
  }catch(err){try{await unlink(tmp);}catch{}throw err;}
}
async function readJob(){try{return JSON.parse(await readFile(file,"utf8"));}catch{return null;}}
function cancelToken(){try{const value=JSON.parse(readFileSync(cancelFile,"utf8"));return Number(value?.token)||0;}catch{return 0;}}
let cancelFlag=false,receivedBytes=0,last=0,lastLock=0,chain=Promise.resolve(),progressError=null,activeProgress=null;
const cancelController=new AbortController();
function cancelled(){
  if(cancelFlag||(token>0&&cancelToken()>=token))return true;
  try{const job=JSON.parse(readFileSync(file,"utf8"));return Number(job.token)>token||job.token===token&&["cancelled","error"].includes(job.phase);}catch{return false;}
}
function queue(job,force=false){
  const now=Date.now();
  if(!force&&job.phase==="downloading"&&now-last<200)return chain;
  last=now;
  const next={...job,token,automatic,pid:process.pid,updatedAt:now};
  const pending=chain.then(()=>withLibraryGuard(file,async()=>{
    // Worker 文件是跨宿主的权威状态；比当前状态旧/降级的一律不写。
    if(!acceptLibraryJob(await readJob(),next))return;
    await atomic(file,JSON.stringify(next));
    await atomic(progressFile,"window.__IR_LIBRARY_PROGRESS__ = "+JSON.stringify(next).replace(/</g,"\\u003c")+";\n");
    if(now-lastLock>=5000){lastLock=now;await touchLibraryLock(lockFile,token,{pid:process.pid}).catch(()=>{});}
  },false)).then(wrote=>{
    if(wrote===false)throw new Error("模型库状态写入繁忙，请重试");
    progressError=null;
  });
  // onProgress is fire-and-forget. Observe rejection immediately, not only when
  // the next progress arrives: Node otherwise exits on an unhandled rejection.
  chain=pending.catch(err=>{progressError=err;});
  return pending;
}
function progress(p){
  if(p.phase==="downloading")receivedBytes=p.receivedBytes||receivedBytes;
  if(p.phase==="parsing")receivedBytes=p.receivedBytes||receivedBytes;
  if(p.phase==="downloading"||p.phase==="parsing"){
    activeProgress={phase:p.phase,receivedBytes,totalBytes:p.totalBytes??null,error:""};
    void queue(activeProgress);
  }
}
async function finish(phase,patch={}){
  activeProgress=null;
  clearInterval(poller);clearInterval(heartbeat);
  const final=terminalLibraryJob({token,automatic,pid:process.pid,receivedBytes,...patch},phase);
  await queue(final,true);
  await chain;
  await releaseLibraryLock(lockFile,token).catch(()=>{});
}
const poller=setInterval(()=>{if(cancelled()){cancelFlag=true;cancelController.abort();clearInterval(poller);}},300);
poller.unref?.();
// The host watches job timestamps as well as the lock. Keep a live bounded
// request visible even while waiting for headers/chunks; never revive a terminal.
const heartbeat=setInterval(()=>{
  void touchLibraryLock(lockFile,token,{pid:process.pid}).catch(()=>{});
  if(activeProgress&&!cancelled())void queue(activeProgress,true).catch(()=>{});
},5000);
heartbeat.unref?.();
let lockReady=false;
try{
  const current=await readJob();
  if(current&&Number(current.token)>token)throw new Error("superseded");
  if(current&&Number(current.token)===token&&isLibraryTerminal(current))throw new Error("already finished");
  if(cancelled())throw new Error("cancelled before start");
  const held=await readLibraryLock(lockFile);
  if(held&&Number(held.token)!==token){
    // 别的 token 正在写：不重复下载，让宿主的锁/取消流程处理。
    throw new Error("another library worker is active");
  }
  if(!held||Number(held.token)!==token){
    const acquired=await acquireLibraryLock(lockFile,token,{pid:process.pid});
    if(!acquired)throw new Error("another library worker is active");
  }else{
    await touchLibraryLock(lockFile,token,{pid:process.pid}).catch(()=>{});
  }
  lockReady=true;
  activeProgress={phase:"downloading",receivedBytes:0,totalBytes:null,error:""};
  await queue({phase:"downloading",receivedBytes:0,totalBytes:null,error:""},true);
  const result=await ensureModelLibrary({file:join(root,".ir-model-library.json"),force:true,onProgress:progress,signal:cancelController.signal,shouldCancel:cancelled,timeoutMs:MODEL_LIBRARY_TIMEOUT_MS,stallMs:MODEL_LIBRARY_STALL_MS,url:process.env.IR_MODEL_LIBRARY_URL||undefined,
    commitGuard:async commit=>{await chain;if(progressError)throw progressError;const committed=await withLibraryGuard(file,async()=>{if(cancelled()){cancelController.abort();throw Object.assign(new Error("cancelled"),{code:"LIBRARY_CANCELLED"});}await commit();return true;},false);if(!committed)throw new Error("模型库提交繁忙，请重试");}});
  if(result.cancelled||cancelled()){
    await finish("cancelled",{receivedBytes,hasCache:!!result.data,error:"已取消，继续使用原有数据"});
  }else if(result.error){
    await finish("error",{receivedBytes,hasCache:!!result.data,error:result.error});
  }else{
    // 终态前再查一次取消标记，避免「取消之后 worker 仍写 ready」。
    if(cancelled()){await finish("cancelled",{receivedBytes,hasCache:true,error:"已取消，继续使用原有数据"});}
    else await finish("ready",{receivedBytes,fetchedAt:result.data.fetchedAt,count:result.data.count,previousCount:result.data.previousCount,countDelta:result.data.countDelta,dataDate:result.data.dataDate,updatedAtSource:result.data.updatedAt,format:result.data.format,sourceUrl:result.data.sourceUrl,modelDataDate:result.data.modelDataDate,scoreDataDate:result.data.scoreDataDate,algorithmVersion:result.data.algorithmVersion,downloaded:true,error:""});
  }
}catch(err){
  if(!lockReady&&["superseded","already finished","cancelled before start","another library worker is active"].includes(err?.message))process.exitCode=0;
  else{
    const phase=isModelLibraryCancelled(err)?"cancelled":"error";
    const error=phase==="cancelled"?"已取消，继续使用原有数据":[err?.message||String(err),err?.cause?.code||err?.code||""].filter(Boolean).join(" · ");
    try{await finish(phase,{receivedBytes,error});}
    catch(writeError){
      const terminal=terminalLibraryJob({token,automatic,pid:process.pid,receivedBytes},"error",{error:"模型库终态写入失败："+(writeError?.message||String(writeError)),downloaded:false});
      await withLibraryGuard(file,async()=>{
        // Emergency display also respects newer tokens and cancellation.
        if(cancelToken()>=token||!acceptLibraryJob(await readJob(),terminal))return;
        try{
          const text=await readFile(progressFile,"utf8");
          const displayed=JSON.parse(text.slice(text.indexOf("=")+1).trim().replace(/;$/, ""));
          if(!acceptLibraryJob(displayed,terminal))return;
        }catch{}
        await atomic(progressFile,"window.__IR_LIBRARY_PROGRESS__ = "+JSON.stringify(terminal).replace(/</g,"\\u003c")+";\n");
      }).catch(()=>{});
      console.error(terminal.error);process.exitCode=1;
    }
  }
}finally{
  clearInterval(poller);clearInterval(heartbeat);
  await chain.catch(()=>{});
  if(lockReady)await releaseLibraryLock(lockFile,token).catch(()=>{});
}
