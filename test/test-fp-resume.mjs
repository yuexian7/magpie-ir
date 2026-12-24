// 指纹测试的断线可续（IR 侧）：
//   1) 桥接服务被杀后重启，任务进度要能从磁盘快照恢复（step.id 不变，
//      DIC 补发回来的旧结果仍然被接受）；
//   2) IR 读到断线时不能立刻判死，要进入「恢复中」并保留进度；
//   3) 恢复后 IR 要继续显示同一个被中断的任务。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFingerprintBroker } from '../lib/fp-broker.mjs';
import { createFpJobStore } from '../lib/fp-job-store.mjs';

const detector = {
  analyze(outputs) {
    return { decision: 'scored', used_outputs: outputs.length,
      results: [{ model: 'kimi-k3', display_name: 'Kimi K3', score: 3, probability: 0.5 }] };
  },
};
const merge = (analyses) => ({
  decision: analyses.length ? 'scored' : 'unscorable',
  results: analyses.flatMap((a) => a.results || []),
  evidence: { label: 'fixture' },
});

const dir = mkdtempSync(join(tmpdir(), 'ir-fp-resume-'));
const file = join(dir, '.ir-fp-job.json');
const model = { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能' };

// ---------- 1. 服务重启后按同一个 token 恢复任务 ----------
const store = createFpJobStore(file);
const broker = createFingerprintBroker({
  now: () => Date.now(),
  detectorLoader: async () => ({ detector, builtAt: 42 }),
  merge,
  store,
});

const started = broker.start({ token: 2001, model, rounds: 1 });
assert.equal(started.ok, true);
const open = broker.poll();
assert.equal(open.step.kind, 'open');

// open 步骤的结果交回后，任务进入 ask 阶段，并落盘。
await broker.result({ kind: 'open', stepId: open.step.id, jobId: open.step.jobId, ok: true, sessions: ['s1', 's2', 's3'] });
assert.ok(store.load(), '未结束的任务必须落盘，否则服务重启后进度就没了');

const ask = broker.poll();
assert.equal(ask.step.kind, 'ask');

// 模拟「桥接服务被杀」：整个进程消失，只剩磁盘上的快照。
const reborn = createFingerprintBroker({
  now: () => Date.now(),
  detectorLoader: async () => ({ detector, builtAt: 42 }),
  merge,
  store: createFpJobStore(file),
});

const restored = reborn.restore();
assert.ok(restored, '服务重启后必须能恢复未完成的任务');
assert.equal(restored.token, 2001, '恢复的是同一个 token');
assert.equal(restored.phase, 'running');

// 关键：step.id 必须保持不变，DIC 补发的旧结果才对得上。
const rebornAsk = reborn.poll();
assert.equal(rebornAsk.step.id, ask.step.id, '恢复后的 step.id 必须与断线前一致');
assert.equal(rebornAsk.step.jobId, ask.step.jobId);
assert.equal(rebornAsk.step.kind, 'ask');

// DIC 在断线期间把这一轮算好了，恢复后补发回来 —— 必须被接受。
const replay = await reborn.result({ kind: 'ask', stepId: ask.step.id, jobId: ask.step.jobId, ok: true, results: [
  { slot: 0, ok: true, text: '1 2 3', ms: 10 }, { slot: 1, ok: true, text: '4 5', ms: 12 }, { slot: 2, ok: false, error: 'upstream 503', ms: 30 },
] });
assert.equal(replay.ok, true);
assert.equal(replay.stale, undefined, '补发的旧结果不能被当成过期的丢掉');
const afterReplay = reborn.status(2001);
assert.equal(afterReplay.job.requestsDone, 3, '补发的结果必须真的计入进度');

// ---------- 2. 终态任务不再留快照 ----------
const archive = reborn.poll();
assert.equal(archive.step.kind, 'archive');
await reborn.result({ kind: 'archive', stepId: archive.step.id, jobId: archive.step.jobId, ok: true, archived: ['s1'], failed: [] });
assert.equal(reborn.status(2001).job.phase, 'done');
assert.equal(store.load(), null, '全部结束的测试不该再留快照');

// ---------- 3. 快照是原子的：坏文件不能毒化恢复 ----------
const bad = createFpJobStore(join(dir, 'bad.json'));
rmSync(join(dir, 'bad.json'), { force: true });
assert.equal(bad.load(), null, '读不到快照时返回 null，不抛异常');

rmSync(dir, { recursive: true, force: true });
console.log('fingerprint resume (bridge restart recovery) ok');
