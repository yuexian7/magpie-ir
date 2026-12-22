// 模型库任务状态的唯一口径：宿主、独立 worker 与页面共用同一套「谁更新」
// 规则。worker 是独立进程，宿主可能被 magpie 重启出多个实例；只按 phase
// 判断会让旧的 downloading 覆盖新的 error/cancelled，页面就永远转圈。
import { open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const LIBRARY_TERMINAL_PHASES = Object.freeze(["ready", "error", "cancelled"]);
export const LIBRARY_ACTIVE_PHASES = Object.freeze(["downloading", "parsing"]);
export const LIBRARY_LOCK_STALE_MS = 90000;

export function isLibraryTerminal(job) {
  return !!job && LIBRARY_TERMINAL_PHASES.includes(job.phase);
}
export function libraryJobStamp(job) {
  const value = Number(job?.updatedAt ?? job?.finishedAt ?? job?.startedAt ?? 0);
  return Number.isFinite(value) ? value : 0;
}
function phaseRank(job) {
  if (!job) return -1;
  if (isLibraryTerminal(job)) return 2;
  return job.phase === "parsing" ? 1 : 0;
}
// 页面与宿主都只展示「更新」的那一份：先比 updatedAt，时间相同才让终态优先，
// 再相同才比 token。永远不因为 phase 是 downloading 就盖掉更晚的终态。
export function newerLibraryJob(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const ta = libraryJobStamp(a), tb = libraryJobStamp(b);
  if (ta !== tb) return ta > tb ? a : b;
  const ra = phaseRank(a), rb = phaseRank(b);
  if (ra !== rb) return ra > rb ? a : b;
  return (Number(a.token) || 0) >= (Number(b.token) || 0) ? a : b;
}
// 写入前的单调闸门：同一 token 的终态一旦写下就是最终结果（取消/失败/完成
// 都不能被迟到的 downloading 顶掉）；旧 token 的迟到写入永远不接收；新 token
// 可以开启下一轮，所以比当前 token 大时放行。
export function acceptLibraryJob(current, incoming) {
  if (!incoming || typeof incoming !== "object") return false;
  if (!current || typeof current !== "object") return true;
  const ct = Number(current.token) || 0, it = Number(incoming.token) || 0;
  if (isLibraryTerminal(current)) {
    if (it <= ct) return false;
    return true;
  }
  if (ct && it && it < ct) return false;
  if (ct && it && it > ct) return true;
  if (libraryJobStamp(incoming) < libraryJobStamp(current)) return false;
  if (libraryJobStamp(incoming) === libraryJobStamp(current) && phaseRank(incoming) < phaseRank(current)) return false;
  return true;
}
export function terminalLibraryJob(job, phase, patch = {}) {
  const current = job && typeof job === "object" ? job : {};
  const stamp = Math.max(Date.now(), libraryJobStamp(current) + 1);
  // finishedAt 是「这次刷新结束的时间」，供页面显示上次成功/失败时间；
  // updatedAt 仍负责单调比较，不能混用源数据的 fetchedAt（抓取时间）。
  return { ...current, ...patch, phase, updatedAt: stamp, finishedAt: stamp };
}

export async function readLibraryLock(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
}
export function libraryLockActive(lock, now = Date.now(), staleMs = LIBRARY_LOCK_STALE_MS) {
  if (!lock) return false;
  const beat = Number(lock.beatAt ?? lock.updatedAt ?? 0);
  if (!(now - beat >= 0 && now - beat < staleMs)) return false;
  const pid = Number(lock.pid) || 0;
  // 宿主先建锁时还不知道 worker 的 pid（pid=0），此时只靠心跳判活。
  if (pid > 0) {
    try { process.kill(pid, 0); }
    catch (err) { return err?.code === "EPERM"; }
  }
  return true;
}
// Bakery tickets are owner-specific: never unlink another process's lock. Dead
// owners are ignored; an interrupted short-lived host cannot leave a permanent guard.
export async function withLibraryGuard(file, action, fallback=null) {
  const dir=dirname(file),prefix=basename(file)+".guard.",id=process.pid+"."+Date.now()+"."+Math.random().toString(36).slice(2);
  const ticket=join(dir,prefix+id);
  const alive=pid=>{try{process.kill(pid,0);return true;}catch(err){return err?.code==="EPERM";}};
  const list=async()=>{
    const out=[];
    for(const name of await readdir(dir)){
      if(!name.startsWith(prefix)||name.endsWith(".tmp"))continue;
      const path=join(dir,name),pid=Number(name.slice(prefix.length).split(".")[0]);
      if(!alive(pid))continue;
      try{out.push({...JSON.parse(await readFile(path,"utf8")),id:name.slice(prefix.length)});}catch{
        try{if(Date.now()-(await stat(path)).mtimeMs<5000)out.push({id:name.slice(prefix.length),choosing:true});}catch{}
      }
    }
    return out;
  };
  try{
    await writeFile(ticket,JSON.stringify({choosing:true,pid:process.pid}),{flag:"wx"});
    const number=1+Math.max(0,...(await list()).map(t=>Number(t.number)||0));
    const tmp=ticket+".tmp";
    await writeFile(tmp,JSON.stringify({choosing:false,number,pid:process.pid}));
    for(let attempt=0;;attempt++){try{await rename(tmp,ticket);break;}catch(err){if(!["EPERM","EBUSY"].includes(err?.code)||attempt>=5)throw err;await new Promise(resolve=>setTimeout(resolve,5*(attempt+1)));}}
    const deadline=Date.now()+3000;
    for(;;){
      const blocked=(await list()).some(t=>t.id!==id&&(t.choosing||t.number<number||t.number===number&&t.id<id));
      if(!blocked)return await action();
      if(Date.now()>=deadline)return fallback;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
  }finally{await unlink(ticket).catch(()=>{});await unlink(ticket+".tmp").catch(()=>{});}
}
async function acquireLocked(file, token, { pid = 0, host = false } = {}) {
  // Capture time inside the guard: a caller queued before another claim may
  // otherwise see that live claim's heartbeat as being in the future.
  const now = Date.now();
  const payload = JSON.stringify({ token: Number(token) || 0, pid: Number(pid) || 0, host: host === true, startedAt: now, beatAt: now });
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle;
    try { handle = await open(file, "wx"); }
    catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const current = await readLibraryLock(file);
      if (libraryLockActive(current, now)) return null;
      // 创建者刚 open("wx")、还没写完 JSON 时，这里会读到空锁。不能把
      // 一个只有几毫秒的文件当死锁删掉，否则两个宿主会同时 spawn。
      try {
        const info = await stat(file);
        if (!current && now - info.ctimeMs < 5000) return null;
      } catch { return null; }
      try { await unlink(file); } catch {}
      continue;
    }
    try { await handle.writeFile(payload); } finally { await handle.close(); }
    return JSON.parse(payload);
  }
  return null;
}
export async function acquireLibraryLock(file, token, options = {}) {
  return withLibraryGuard(file,()=>acquireLocked(file,token,options),null);
}
async function touchLocked(file, token, patch = {}) {
  const current = await readLibraryLock(file);
  if (!current || Number(current.token) !== Number(token)) return false;
  const next = { ...current, ...patch, token: Number(token) || 0, beatAt: Date.now() };
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(next), "utf8");
  await rename(tmp, file);
  return true;
}
export async function touchLibraryLock(file, token, patch = {}) {
  return withLibraryGuard(file,()=>touchLocked(file,token,patch),false);
}
async function releaseLocked(file, token) {
  const current = await readLibraryLock(file);
  if (current && Number(current.token) === Number(token)) {
    try { await unlink(file); } catch {}
  }
}
export async function releaseLibraryLock(file, token) {
  return withLibraryGuard(file,()=>releaseLocked(file,token),false);
}
