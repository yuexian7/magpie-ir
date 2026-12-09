// Private mailbox. Only the host and its detached worker touch this directory.
// There is no listener and nothing in page/ can submit a command. A token has
// one immutable launch claim and one terminal decision (exclusive creation).
import {existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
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
export function atomic(path,text) {
  const temp=path+'.'+process.pid+'.fp-next';
  writeFileSync(temp,text,{mode:0o600});
  for(let attempt=0;;attempt++){
    try {renameSync(temp,path);return;}catch(e){
      if(!['EPERM','EBUSY','EACCES'].includes(e.code)||attempt>=8)throw e;
      // Readers on Windows can briefly hold the target; retry only the rename,
      // not the write or request. This critical section stays synchronous.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    }
  }
}
export function putOnce(path,value) {
  if(existsSync(path))return false;
  // Publish complete immutable bytes. A reader cannot observe a half-written
  // terminal or request if a process dies just after exclusive file creation.
  const pending=path+'.'+process.pid+'.claim-next';
  writeFileSync(pending,JSON.stringify(value),{mode:0o600});
  try {linkSync(pending,path);return true;}
  catch(e){if(e.code==='EEXIST')return false;throw e;}
  finally {renameSync(pending,path+'.last-claim');}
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
  if (newest(root)!==token) return;
  const decision=terminal(root,token);
  if(decision && decision.job.phase!==job.phase) return;
  const out={...job, beat:Date.now(), updatedAt:Date.now()};
  atomic(join(dir(root,token),'status.json'), JSON.stringify(out));
  atomic(join(root,'page','fp-progress.js'), 'window.__IR_FP_PROGRESS__ = '+safeScript(out)+';\n');
  return out;
}
export function finish(root, job, record=null) {
  const at=Date.now();
  putOnce(join(dir(root,job.token),'terminal.json'), {job:{...job,beat:at,updatedAt:at},record});
  return terminal(root,job.token);
}
function live(pid) {
  if(!Number.isSafeInteger(pid) || pid<=0) return true;
  try { process.kill(pid,0); return true; } catch(e) { return e.code!=='ESRCH'; }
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
