// Independent download: shared Bun host restarts cannot cancel the library request.
// 这个进程是模型库更新的唯一写者。进度/终态都经过单调闸门，取消标记由宿主
// 写文件通知，迟到的 ready/error 不会覆盖较新的 cancelled/error。
import {readFile,writeFile,rename,unlink} from "node:fs/promises";
import {appendFileSync,readFileSync} from "node:fs";
import {join,dirname,basename,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {ensureModelLibrary,isModelLibraryCancelled,modelLibraryErrorText,MODEL_LIBRARY_TIMEOUT_MS,MODEL_LIBRARY_STALL_MS} from "./model-library.mjs";
import {acceptLibraryJob,acquireLibraryLock,isLibraryTerminal,readLibraryLock,releaseLibraryLock,terminalLibraryJob,touchLibraryLock,withLibraryGuard} from "./library-job.mjs";
const root=dirname(dirname(fileURLToPath(import.meta.url))),token=Number(process.argv[2]);
if(!Number.isSafeInteger(token)||token<1)throw new Error("Invalid library token");
// 运行数据（job/lock/取消标记/缓存）必须和宿主用同一个目录：npm/git 安装时
// 宿主把 DATA_DIR 放在 <configDir>/ir，安装目录会被更新整目录替换。宿主把
// 实际数据目录作为第 4 个参数传进来；旧调用方不传时回退到插件目录。
const dataDir=process.argv[4]?resolve(process.argv[4]):root;
const automatic=process.argv[3]==="automatic",file=join(dataDir,".ir-library-job.json"),cancelFile=join(dataDir,".ir-library-cancel.json"),lockFile=join(dataDir,".ir-library-job.lock");
const progressFile=join(root,"page","library-progress.js");
const logFile=join(root,".ir-log.txt");
// 状态文件可能被 Windows 杀毒/索引短暂占用。终态必须多试几次；进度写失败
// 只记录，不阻断下载——真实宿主里 EPERM 曾把成功下载拖成失败。
const TERMINAL_ATTEMPTS=5,TERMINAL_BACKOFF_MS=[100,250,500,1000,2000],WRITE_BUSY="busy";
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const clip=(value,max=300)=>{const text=typeof value==="string"?value:JSON.stringify(value);return text&&text.length>max?text.slice(0,max)+"…":text||"";};
// 任何 throw 都留一行 op 级日志：worker 的 stderr 在真实 Bun 宿主里曾被
// 0 字节文件吞掉，用户反馈时至少要能从插件日志看到 token/阶段/错误码。
function workerLog(action,data={}){
  try{
    const payload={token,pid:process.pid,...data};
    for(const key of Object.keys(payload))if(typeof payload[key]==="string")payload[key]=clip(payload[key]);
    appendFileSync(logFile,new Date().toISOString()+" [op] "+action+" "+JSON.stringify(payload)+"\n","utf8");
  }catch{}
}
function workerError(label,error,data={}){
  const message=clip(error?.message||String(error)),code=String(error?.cause?.code||error?.code||"");
  try{console.error("[library-worker] "+label+"："+message+(code?" ("+code+")":""));}catch{}
  workerLog("library.worker."+label,{code,msg:message,...data});
  return message;
}
async function atomic(path,text,attempts=6){
  const tmp=path+"."+process.pid+"."+Date.now()+".tmp";
  try{
    await writeFile(tmp,text,"utf8");
    for(let attempt=0;;attempt++){
      try{await rename(tmp,path);break;}
      catch(err){
        if(!["EPERM","EBUSY","EACCES"].includes(err?.code)||attempt>=attempts){
          throw Object.assign(new Error("模型库状态写入失败（"+(err?.code||"IO")+"，"+basename(path)+"）"),{code:err?.code||"LIBRARY_IO",cause:err});
        }
        await sleep(20*(2**attempt));
      }
    }
  }catch(err){try{await unlink(tmp);}catch{}throw err;}
}
async function readJob(){try{return JSON.parse(await readFile(file,"utf8"));}catch{return null;}}
async function readProgress(){try{const text=await readFile(progressFile,"utf8"),match=text.match(/window\.__IR_LIBRARY_PROGRESS__\s*=\s*(\{[\s\S]*\});?\s*$/);return match?JSON.parse(match[1]):null;}catch{return null;}}
function progressText(job){return "window.__IR_LIBRARY_PROGRESS__ = "+JSON.stringify(job).replace(/</g,"\\u003c")+";\n";}
async function writeProgressUnlocked(job,attempts=6){
  // 进度脚本是展示兜底，也要遵守单调闸门：旧 token 晚到的 ready 不能盖掉新 token。
  const current=await readProgress();
  if(current&&!acceptLibraryJob(current,job))return "rejected";
  await atomic(progressFile,progressText(job),attempts);
  return "written";
}
function cancelToken(){try{const value=JSON.parse(readFileSync(cancelFile,"utf8"));return Number(value?.token)||0;}catch{return 0;}}
let cancelFlag=false,receivedBytes=0,last=0,lastLock=0,chain=Promise.resolve(),activeProgress=null,lastWriteErrorKey="",lastWriteErrorAt=0;
let jobAttempt=1,jobMaxAttempts=3,retryOf=null;
function reportWriteError(label,error,data={}){
  const key=label+":"+(error?.code||"")+":"+(error?.message||String(error));
  if(key===lastWriteErrorKey&&Date.now()-lastWriteErrorAt<5000)return;
  lastWriteErrorKey=key;lastWriteErrorAt=Date.now();
  workerError(label,error,data);
}
const cancelController=new AbortController();
function cancelled(){
  if(cancelFlag||(token>0&&cancelToken()>=token))return true;
  try{const job=JSON.parse(readFileSync(file,"utf8"));return Number(job.token)>token||job.token===token&&["cancelled","error"].includes(job.phase);}catch{return false;}
}
function queue(job,force=false){
  const now=Date.now();
  if(!force&&job.phase==="downloading"&&now-last<200)return chain;
  last=now;
  const next={...job,token,automatic,pid:process.pid,updatedAt:now,attempt:jobAttempt,maxAttempts:jobMaxAttempts};
  if(retryOf)next.retryOf=retryOf;
  const pending=chain.then(async()=>{
    let result=WRITE_BUSY;
    try{
      result=await withLibraryGuard(file,async()=>{
        // Worker 文件是跨宿主的权威状态；比当前状态旧/降级的一律不写。
        if(!acceptLibraryJob(await readJob(),next))return "rejected";
        try{await atomic(file,JSON.stringify(next),3);}
        catch(err){reportWriteError("状态写入失败",err,{where:"job",phase:next.phase});return "failed";}
        // 进度脚本只是展示兜底。它写失败不能算下载失败，也不阻断后续进度。
        try{await writeProgressUnlocked(next,4);}
        catch(err){reportWriteError("进度写入失败",err,{where:"progress",phase:next.phase});}
        return "written";
      },WRITE_BUSY);
    }catch(err){reportWriteError("状态写入异常",err,{where:"guard",phase:next.phase});result="failed";}
    if(now-lastLock>=5000){lastLock=now;await touchLibraryLock(lockFile,token,{pid:process.pid}).catch(()=>{});}
    return result;
  });
  // 进度通知是 fire-and-forget，必须立即接住拒绝；状态写失败已记录，不再
  // 传给 commitGuard，否则一次 Windows 文件占用就会让已经下载的数据作废。
  chain=pending;
  return pending;
}
function progress(p){
  if(p.phase==="downloading")receivedBytes=p.receivedBytes||receivedBytes;
  if(p.phase==="parsing")receivedBytes=p.receivedBytes||receivedBytes;
  if(p.phase==="downloading"||p.phase==="parsing"){
    // retried 只是给页面看的「正在重试连接」提示，不进终态；
    // 上游不返回 content-length 时 0 字节会持续几秒，用户需要知道它还在动。
    activeProgress={phase:p.phase,receivedBytes,totalBytes:p.totalBytes??null,error:"",...(p.retried?{retrying:true}:{})};
    void queue(activeProgress);
  }
}
async function writeTerminalJob(final){
  for(let attempt=0;attempt<TERMINAL_ATTEMPTS;attempt++){
    let error=null,result=WRITE_BUSY;
    try{
      result=await withLibraryGuard(file,async()=>{
        if(!acceptLibraryJob(await readJob(),final))return "rejected";
        try{await atomic(file,JSON.stringify(final),4);return "written";}
        catch(err){error=err;return "failed";}
      },WRITE_BUSY);
    }catch(err){error=err;}
    if(result==="written"||result==="rejected")return result;
    reportWriteError("终态写入失败",error||new Error("模型库终态写入繁忙"),{attempt:attempt+1,phase:final.phase});
    if(attempt<TERMINAL_ATTEMPTS-1)await sleep(TERMINAL_BACKOFF_MS[attempt]||2000);
  }
  return "failed";
}
async function writeTerminalProgress(final){
  for(let attempt=0;attempt<TERMINAL_ATTEMPTS;attempt++){
    let error=null,result=WRITE_BUSY;
    try{result=await withLibraryGuard(file,()=>writeProgressUnlocked(final,4),WRITE_BUSY);}
    catch(err){error=err;}
    if(result==="written"||result==="rejected")return result;
    reportWriteError("进度终态写入失败",error||new Error("模型库进度写入繁忙"),{attempt:attempt+1,phase:final.phase});
    if(attempt<TERMINAL_ATTEMPTS-1)await sleep(TERMINAL_BACKOFF_MS[attempt]||2000);
  }
  // 最后兜底：不依赖 guard，先比较单调闸门再直接写，页面至少能看到终态。
  try{
    const current=await readProgress();
    if(!current||acceptLibraryJob(current,final)){await atomic(progressFile,progressText(final),6);return "written";}
  }catch(err){reportWriteError("展示兜底写入失败",err,{phase:final.phase});}
  return "failed";
}
async function finish(phase,patch={}){
  activeProgress=null;
  clearInterval(poller);clearInterval(heartbeat);
  // 等排队的进度写完再落终态，避免较旧的 downloading 在终态之后才落盘。
  await chain.catch(()=>{});
  const current=await readJob();
  const base=current&&Number(current.token)===token?current:{};
  const final=terminalLibraryJob({...base,token,automatic,pid:process.pid,receivedBytes,attempt:jobAttempt,maxAttempts:jobMaxAttempts,...(retryOf?{retryOf}:{}),...patch},phase);
  const jobResult=await writeTerminalJob(final);
  // 权威 job 被新 token 拒绝时不要用旧进度再盖一次；其它情况独立重试展示兜底。
  const progressResult=jobResult==="rejected"?"skipped":await writeTerminalProgress(final);
  await releaseLibraryLock(lockFile,token).catch(()=>{});
  if(!["written","rejected"].includes(jobResult)){
    process.exitCode=1;
    workerError("终态无法写入",new Error("模型库终态写入失败（"+jobResult+"）"),{phase,progress:progressResult});
  }else if(progressResult==="failed")workerLog("library.worker.progress-fallback-failed",{phase});
  return {job:jobResult,progress:progressResult};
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
  if(current&&Number(current.token)===token){
    jobAttempt=Math.max(1,Number(current.attempt)||1);
    jobMaxAttempts=Math.max(jobAttempt,Number(current.maxAttempts)||3);
    retryOf=Number(current.retryOf)||null;
  }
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
  const result=await ensureModelLibrary({file:join(dataDir,".ir-model-library.json"),force:true,onProgress:progress,signal:cancelController.signal,shouldCancel:cancelled,timeoutMs:MODEL_LIBRARY_TIMEOUT_MS,stallMs:MODEL_LIBRARY_STALL_MS,url:process.env.IR_MODEL_LIBRARY_URL||undefined,
    commitGuard:async commit=>{
      // 早期 progress 写失败已经记录，绝不能再在这里抛出——那会把一次成功
      // 下载连同 64MB 上限/超时预算一起变成“失败”。这里只守取消与缓存写入。
      for(let attempt=0;attempt<3;attempt++){
        if(cancelled()){cancelController.abort();throw Object.assign(new Error("cancelled"),{code:"LIBRARY_CANCELLED"});}
        let committed=false,lastError=null;
        try{
          committed=await withLibraryGuard(file,async()=>{
            if(cancelled()){cancelController.abort();throw Object.assign(new Error("cancelled"),{code:"LIBRARY_CANCELLED"});}
            await commit();return true;
          },false);
        }catch(err){
          if(isModelLibraryCancelled(err))throw err;
          lastError=err;
          reportWriteError("缓存提交失败",err,{phase:"committing",attempt:attempt+1});
        }
        if(committed)return;
        if(attempt<2)await sleep(200*(attempt+1));
        if(lastError&&attempt>=2)throw lastError;
      }
      throw new Error("模型库提交繁忙，请重试");
    }});
  if(result.cancelled||cancelled()){
    await finish("cancelled",{receivedBytes,hasCache:!!result.data,error:"已取消，继续使用原有数据"});
  }else if(result.error){
    // ensureModelLibrary 把下载错误作为返回值而不是 throw；仍要留下可查的一行。
    const error=result.error.startsWith("模型库")?result.error:"模型库更新失败："+result.error;
    workerError("下载失败",new Error(error),{phase:"download"});
    await finish("error",{receivedBytes,hasCache:!!result.data,error});
  }else{
    // 终态前再查一次取消标记，避免「取消之后 worker 仍写 ready」。
    if(cancelled()){await finish("cancelled",{receivedBytes,hasCache:true,error:"已取消，继续使用原有数据"});}
    else await finish("ready",{receivedBytes,fetchedAt:result.data.fetchedAt,count:result.data.count,previousCount:result.data.previousCount,countDelta:result.data.countDelta,dataDate:result.data.dataDate,updatedAtSource:result.data.updatedAt,format:result.data.format,sourceUrl:result.data.sourceUrl,modelDataDate:result.data.modelDataDate,scoreDataDate:result.data.scoreDataDate,algorithmVersion:result.data.algorithmVersion,downloaded:true,error:""});
  }
}catch(err){
  if(!lockReady&&["superseded","already finished","cancelled before start","another library worker is active"].includes(err?.message)){
    // 这些是正常的抢先退出，也要留一行，下一次才能区分「没启动」和「启动失败」。
    workerLog("library.worker.skip",{reason:err?.message});
    process.exitCode=0;
  }
  else{
    const phase=isModelLibraryCancelled(err)?"cancelled":"error";
    const error=phase==="cancelled"?"已取消，继续使用原有数据":"模型库更新失败："+modelLibraryErrorText(err);
    // 任何 throw 都先落插件日志，再尝试终态；终态失败由 finish 自己重试+兜底。
    workerError("任务异常",err,{phase});
    try{await finish(phase,{receivedBytes,error});}
    catch(writeError){workerError("终态写入异常",writeError,{phase});process.exitCode=1;}
  }
}finally{
  clearInterval(poller);clearInterval(heartbeat);
  await chain.catch(()=>{});
  if(lockReady)await releaseLibraryLock(lockFile,token).catch(()=>{});
}
