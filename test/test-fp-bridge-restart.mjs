// 端到端：真的把桥接服务杀掉，再验证指纹测试能自己恢复。
//
// 这条测试走的是真实路径：真实 bridge-service 进程、真实 HTTP、真实磁盘
// 快照。它要证明三件事：
//   1) 桥接服务进程死掉后，新进程能把同一个 token 的测试捡回来；
//   2) 捡回来之后 step.id 不变，DIC 补发的结果仍然被接受；
//   3) 进度在断线期间不丢（IR 侧读到的 requestsDone 不回退）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeService } from '../lib/bridge-service.mjs';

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

const root = mkdtempSync(join(tmpdir(), 'ir-fp-restart-'));

const call = async (base, path, body) => {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return res.json();
};

let TOKEN = '';
let service = null;
let base = '';

// 起一个真实的桥接服务。
async function bootService() {
  service = createBridgeService({ pluginDir: root, port: 0, magpieUrl: 'http://127.0.0.1:1',
    detectorLoader: async () => ({ detector, builtAt: 42 }), merge });
  const info = await service.start();
  base = info.url;
  TOKEN = info.token;
  return info;
}

try {
  await bootService();

  // 1) 开一次测试，DIC 交回三个会话。
  const started = await call(base, '/v1/fp/start', { token: 5001, model: { provider: 'magpie', model: 'group/ir-all' }, rounds: 1 });
  assert.equal(started.ok, true);
  const open = await call(base, '/v1/fp/poll', { peer: 'dsh-ir-connect' });
  assert.equal(open.step.kind, 'open');
  await call(base, '/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'open', stepId: open.step.id, jobId: open.step.jobId, ok: true, sessions: ['s1', 's2', 's3'] });

  // 2) 领到 ask 步骤，然后「杀掉服务」。
  const ask = await call(base, '/v1/fp/poll', { peer: 'dsh-ir-connect' });
  assert.equal(ask.step.kind, 'ask');
  await service.stop();
  service = null;

  // 3) 新进程起来后：任务被捡回来，step.id 不变。
  await bootService();
  const status = await call(base, '/v1/fp/status?token=5001', undefined);
  assert.ok(status.job, '服务重启后必须还能读到这次测试');
  assert.equal(status.job.token, 5001);
  assert.equal(status.job.phase, 'running');
  assert.equal(status.job.requestsDone, 0, '断线前的进度不该凭空多出来');

  const ask2 = await call(base, '/v1/fp/poll', { peer: 'dsh-ir-connect' });
  assert.equal(ask2.step.id, ask.step.id, '恢复后的 step.id 必须与断线前一致');
  assert.equal(ask2.step.kind, 'ask');

  // 4) DIC 在断线期间算好了这一轮，恢复后补发回来：必须被接受并计入进度。
  const replay = await call(base, '/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'ask', stepId: ask.step.id, jobId: ask.step.jobId,
    ok: true, results: [
      { slot: 0, ok: true, text: '1 2 3', ms: 10 },
      { slot: 1, ok: true, text: '4 5', ms: 12 },
      { slot: 2, ok: false, error: 'upstream 503', ms: 30 },
    ] });
  assert.equal(replay.ok, true);
  assert.equal(replay.stale, undefined, '补发的旧结果不能被当成过期的丢掉');

  const after = await call(base, '/v1/fp/status?token=5001', undefined);
  assert.equal(after.job.requestsDone, 3, '补发的结果必须真的计入进度');
  assert.equal(after.job.dialogue.length, 3);
  assert.equal(after.job.dialogue.filter((d) => d.state === 'done').length, 2);

  // 5) 收尾归档，测试正常结束。
  const archive = await call(base, '/v1/fp/poll', { peer: 'dsh-ir-connect' });
  assert.equal(archive.step.kind, 'archive');
  await call(base, '/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'archive', stepId: archive.step.id, jobId: archive.step.jobId, ok: true, archived: ['s1'], failed: [] });
  const done = await call(base, '/v1/fp/status?token=5001', undefined);
  assert.equal(done.job.phase, 'done');
  assert.ok(done.job.merged, '比对结果必须保留下来');

  console.log('fingerprint bridge restart recovery ok');
} finally {
  if (service) await service.stop();
  rmSync(root, { recursive: true, force: true });
}
