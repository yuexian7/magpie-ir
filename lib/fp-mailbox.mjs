// Private mailbox. Only the host and its detached worker touch this directory.
// There is no listener and nothing in page/ can submit a command. A token has
// one immutable launch claim and one terminal decision (exclusive creation).
import {existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

export const validToken = n => Number.isSafeInteger(n) && n > 0;
const box = root => join(root, '.ir-fp-mailbox');
export function dir(root, token) {
  if (!validToken(token)) throw new Error('无效指纹任务');
  return join(box(root), String(token));
}
export function prepare(root, token) {
  mkdirSync(dir(root,token), {recursive:true, mode:0o700});
}
export function newest(root) {
  try { return readdirSync(box(root)).reduce((max,name) => /^\d+$/.test(name) && validToken(Number(name)) ? Math.max(max,Number(name)) : max, 0); }
  catch (e) { if (e.code==='ENOENT') return 0; throw e; }
}
export function readJson(path) {
  let bytes;try { bytes=readFileSync(path); } catch(e) { if(e.code==='ENOENT')return null;throw e; }
  try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch {throw new Error('指纹信箱记录损坏；未读取或重放该任务。');}
}
const RETRY_CODES=new Set(['EPERM','EBUSY','EACCES','ENOTEMPTY']);
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
// Windows 上「改名覆盖」会因为另一个进程正在读这个文件而短暂失败
// （EPERM/EBUSY）。每次重试都用新的临时名：两次写入不能抢同一个临时文件，
// 否则先失败的那次会把后来者的内容删掉。
export function atomic(path,text,attempts=12) {
  let temp='';
  try {
    for(let attempt=0;attempt<attempts;attempt++){
      temp=path+'.'+process.pid+'.'+attempt+'.fp-next';
      writeFileSync(temp,text,{mode:0o600});
      for(let round=0;round<3;round++){
        try {renameSync(temp,path);temp='';return true;}
        catch(e){
          if(!RETRY_CODES.has(e.code))throw e;
          sleep(4+round*8);
        }
      }
      try {unlinkSync(temp);}catch{}
      temp='';
      sleep(8+attempt*6);
    }
    throw new Error('目标文件一直被占用，写入失败');
  } finally { if(temp){try {unlinkSync(temp);}catch{}} }
}
// 进度和页面投影只是给人看的。它们写不进去绝不能变成一个异常：
// 一次失败的进度写入不该中止一个已经发出去、可能已经计费的样本请求。
export function atomicQuiet(path,text,attempts=4) {
  try {return atomic(path,text,attempts);} catch {return false;}
}
export function putOnce(path,value) {
  if(existsSync(path))return false;
  // Publish complete immutable bytes. A reader cannot observe a half-written
  // terminal or request if a process dies just after exclusive file creation.
  const pending=path+'.'+process.pid+'.claim-next';
  writeFileSync(pending,JSON.stringify(value),{mode:0o600});
  let claimed=false;
  try {linkSync(pending,path);claimed=true;}
  catch(e){if(e.code!=='EEXIST'){try {unlinkSync(pending);}catch{}throw e;}}
  // 收尾的改名只是留个审计痕迹：它失败不能改写「有没有抢到」这个结果。
  finally {try {renameSync(pending,path+'.last-claim');}catch{}}
  return claimed;
}
export function localGateway(value) {
  const u=new URL(value || 'http://127.0.0.1:3425');
  if (u.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname)
    || u.username || u.password || u.search || u.hash || !['/','/v1','/v1/'].includes(u.pathname)) throw new Error('指纹网关必须是不含凭据的本机 HTTP 地址');
  if(u.hostname==='localhost')u.hostname='127.0.0.1';
  return u.origin;
}
export function targetOf(request) {
  const providerId=String(request.providerId||'').trim(), modelId=String(request.modelId||'').trim();
  if(!providerId || !modelId) throw new Error('未选择供应商或模型');
  // Whitelist values, never persist the rest of plugin options, keys or headers.
  const text=x=>String(x||'').trim().slice(0,300);
  return {token:request.token, providerId:text(providerId), modelId:text(modelId), modelApiId:text(request.modelApiId||modelId),
    modelName:text(request.modelName||modelId), account:text(request.account), rounds:Math.max(1,Math.min(3,Math.floor(Number(request.rounds)||1)))};
}
export const terminal=(root,token)=>readJson(join(dir(root,token),'terminal.json'));
export const stopped=(root,token)=>existsSync(join(dir(root,token),'terminal.json')) || newest(root)!==token;
const safeScript=v=>JSON.stringify(v).replace(/</g,'\\u003c').split(String.fromCharCode(0x2028)).join('\\u2028').split(String.fromCharCode(0x2029)).join('\\u2029');
export function publish(root, job) {
  const {token}=job;
  let live=false;
  try {live=newest(root)===token;} catch {return null;}
  if(!live) return null;
  let decision=null;
  try {decision=terminal(root,token);} catch {decision=null;}
  if(decision && decision.job?.phase!==job.phase) return null;
  const out={...job, beat:Date.now(), updatedAt:Date.now()};
  // 无论这两次写入成功与否都要把新进度交回去：调用方靠 beat 判断「还活着」，
  // 写失败时也必须让内存里的进度往前走，不能卡死在原地反复重写。
  try {atomicQuiet(join(dir(root,token),'status.json'), JSON.stringify(out), 8);} catch {}
  try {atomicQuiet(join(root,'page','fp-progress.js'), 'window.__IR_FP_PROGRESS__ = '+safeScript(out)+';\n', 3);} catch {}
  return out;
}
export function finish(root, job, record=null) {
  const at=Date.now();
  const body={job:{...job,beat:at,updatedAt:at},record};
  // 终局记录是这次运行唯一的结论。写不进去就退让重试，绝不把异常抛给
  // 调用方——抛出只会让进程带着「没有终局」退出，宿主随后误判成进程死掉。
  for(let attempt=0;attempt<4;attempt++){
    try { if(putOnce(join(dir(root,job.token),'terminal.json'),body)) break; }
    catch { sleep(20+attempt*40); continue; }
    break;
  }
  try {return terminal(root,job.token);} catch {return null;}
}
function live(pid) {
  if(!Number.isSafeInteger(pid) || pid<=0) return true;
  try { process.kill(pid,0); return true; } catch(e) { return e.code!=='ESRCH'; }
}
// 本机那个识别进程还活着，就绝不能把它当成「已中断」：一个跑得慢的样本
// 可能几分钟都没有新进度，但它仍然在做计费请求，抢先判死只会白浪费一轮。
export function workerAlive(root, token) {
  try {
    const w=readJson(join(dir(root,token),'worker.json'));
    const pid=Number(w?.pid);
    if(!Number.isSafeInteger(pid) || pid<=0) return false;
    return live(pid);
  } catch { return false; }
}
// Stable generation locks: a proven dead writer's unique owner file is never
// stolen/removed. All successors contend for the same next-generation lock.
// This avoids two reclaimers accidentally unlocking one another's live lock.
async function withHistoryLock(root, fn) {
  const base=box(root); mkdirSync(base,{recursive:true,mode:0o700});
  const id=randomUUID(); const candidate=join(base,'candidate-'+id+'.json');
  const owner={pid:process.pid,id}; writeFileSync(candidate,JSON.stringify(owner),{mode:0o600,flag:'wx'});
  let lock=join(base,'history.lock'), owned=false;
  const deadline=Date.now()+4000;
  try {
    while(!owned) {
      try { linkSync(candidate,lock); owned=true; }
      catch(e) {
        if(e.code!=='EEXIST')throw e;
        const previous=readJson(lock);
        if(previous && /^[0-9a-f-]{36}$/.test(previous.id) && !live(previous.pid)
          && readJson(lock)?.id===previous.id) { lock=join(base,'history-after-'+previous.id+'.lock'); continue; }
        if(Date.now()>=deadline)throw new Error('指纹历史提交繁忙；稍后重试');
        await new Promise(r=>setTimeout(r,20));
      }
    }
    return fn();
  } finally {
    // A rename releases the lock; no permanent removal. Bounded names rather
    // than accumulating a release file for each progress/history write.
    if(owned)renameSync(lock,join(base,'last-release.json'));
    renameSync(candidate,join(base,'last-candidate.json'));
  }
}
function writeHistory(root,records,receipt=null) {
  const limited=records.slice(0,100);
  atomic(join(root,'.ir-fingerprints.json'),JSON.stringify({v:1,updatedAt:Date.now(),records:limited,receipt}));
  atomic(join(root,'page','fingerprints.js'),'window.__IR_FINGERPRINTS__ = '+safeScript({v:1,records:limited,limit:100})+';\n');
  return limited;
}
function readHistory(root) {
  const file=join(root,'.ir-fingerprints.json');
  let data;try {data=JSON.parse(readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT')return [];throw new Error('指纹历史文件无法读取，保留原文件');}
  if(!Array.isArray(data?.records))throw new Error('指纹历史格式错误，保留原文件');
  // Canonical bytes contain both the record and its operation receipt. If the
  // host died between commit and publication, finish that receipt BEFORE any
  // delete/clear or another harvest can re-apply this operation.
  if(validToken(data.receipt))putOnce(join(dir(root,data.receipt),'published.json'),{at:Date.now()});
  return data.records;
}
export async function mutateHistory(root,mutate) {
  return withHistoryLock(root,()=>{
    const records=mutate(readHistory(root));
    if(!Array.isArray(records))throw new Error('历史修改必须同步返回数组');
    return writeHistory(root,records);
  });
}
export async function harvest(root,token) {
  const d=dir(root,token), outcome=terminal(root,token);
  if(!outcome)return null;
  const marker=join(d,'published.json');
  if(existsSync(marker))return outcome.job;
  await withHistoryLock(root,()=>{
    const previous=readHistory(root);
    if(existsSync(marker)) {
      // Recover the public projection after an interrupted private commit.
      atomic(join(root,'page','fingerprints.js'),'window.__IR_FINGERPRINTS__ = '+safeScript({v:1,records:previous,limit:100})+';\n');
    } else if(outcome.record) {
      const records=[{...outcome.record,requestToken:token},...previous.filter(r=>r?.requestToken!==token)];
      writeHistory(root,records,token);
    }
    publish(root,outcome.job);
    putOnce(marker,{at:Date.now()});
  });
  return outcome.job;
}
