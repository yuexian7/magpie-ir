// 指纹历史仓库：只有历史记录读写，没有任务信箱。
// 旧版的「任务信箱」随浏览器发题方式一起废弃：现在题目由 IR 生成、执行在 DSH 的聊天会话里，
// 任务状态在常驻 bridge 进程里，插件目录只保留历史记录。
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const validToken = n => Number.isSafeInteger(n) && n > 0;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const safeScript = v => JSON.stringify(v).replace(/</g, '\\u003c').split(String.fromCharCode(0x2028)).join('\\u2028').split(String.fromCharCode(0x2029)).join('\\u2029');

export function atomic(path, text, attempts = 12) {
  let temp = '';
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      temp = path + '.' + process.pid + '.' + attempt + '.fp-next';
      writeFileSync(temp, text, { mode: 0o600 });
      for (let round = 0; round < 3; round++) {
        try { renameSync(temp, path); temp = ''; return true; }
        catch (e) {
          if (!RETRY_CODES.has(e.code)) throw e;
          sleep(4 + round * 8);
        }
      }
      try { unlinkSync(temp); } catch {}
      temp = '';
      sleep(8 + attempt * 6);
    }
    throw new Error('目标文件一直被占用，写入失败');
  } finally { if (temp) { try { unlinkSync(temp); } catch {} } }
}

export function atomicQuiet(path, text, attempts = 4) {
  try { return atomic(path, text, attempts); } catch { return false; }
}

function live(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

// Stable generation locks: a proven dead writer's unique owner file is never
// stolen/removed. All successors contend for the same next-generation lock.
async function withHistoryLock(root, fn) {
  const base = join(root, '.ir-fp-mailbox');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const candidate = join(base, 'candidate-' + id + '.json');
  const owner = { pid: process.pid, id };
  writeFileSync(candidate, JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
  let lock = join(base, 'history.lock'), owned = false;
  const deadline = Date.now() + 4000;
  try {
    while (!owned) {
      try { linkSync(candidate, lock); owned = true; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const previous = readJson(lock);
        if (previous && /^[0-9a-f-]{36}$/.test(previous.id) && !live(previous.pid) && readJson(lock)?.id === previous.id) {
          lock = join(base, 'history-after-' + previous.id + '.lock'); continue;
        }
        if (Date.now() >= deadline) throw new Error('指纹历史提交繁忙；稍后重试');
        await new Promise(r => setTimeout(r, 20));
      }
    }
    return fn();
  } finally {
    if (owned) renameSync(lock, join(base, 'last-release.json'));
    renameSync(candidate, join(base, 'last-candidate.json'));
  }
}

function readJson(path) {
  let bytes;
  try { bytes = readFileSync(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('指纹历史记录损坏；未读取或重放该记录。'); }
}

function writeHistory(root, records, receipt = null) {
  const limited = records.slice(0, 100);
  atomic(join(root, '.ir-fingerprints.json'), JSON.stringify({ v: 1, updatedAt: Date.now(), records: limited, receipt }));
  atomic(join(root, 'page', 'fingerprints.js'), 'window.__IR_FINGERPRINTS__ = ' + safeScript({ v: 1, records: limited, limit: 100 }) + ';\n');
  return limited;
}

function readHistory(root) {
  const file = join(root, '.ir-fingerprints.json');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return []; throw new Error('指纹历史文件无法读取，保留原文件'); }
  if (!Array.isArray(data?.records)) throw new Error('指纹历史格式错误，保留原文件');
  return data.records;
}

export async function mutateHistory(root, mutate) {
  return withHistoryLock(root, () => {
    const records = mutate(readHistory(root));
    if (!Array.isArray(records)) throw new Error('历史修改必须同步返回数组');
    return writeHistory(root, records);
  });
}
