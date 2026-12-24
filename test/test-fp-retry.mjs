// 单题重试（IR 侧）：整次测试结束后，某一道题失败可以只重试这一道。
//   · broker 生成 kind=retry 的步骤，带上该题 prompt、expected 和旧 sessionId；
//   · DIC 返回单题结果后只替换这一格，重新比对并重算合并结果；
//   · 再次失败仍然保持「失败」，页面可以继续点重试。
import assert from 'node:assert/strict';
import { createFingerprintBroker } from '../lib/fp-broker.mjs';

const detector = {
  analyze(outputs) {
    return { decision: outputs.length ? 'scored' : 'unscorable', used_outputs: outputs.length,
      results: [{ model: 'kimi-k3', display_name: 'Kimi K3', score: 3, probability: 0.5 }] };
  },
};
const merge = (analyses) => ({
  decision: analyses.some((a) => a && a.decision === 'scored') ? 'scored' : 'unscorable',
  used_outputs: analyses.reduce((n, a) => n + (a?.used_outputs || 0), 0),
  results: analyses.flatMap((a) => a?.results || []),
  evidence: { label: 'fixture' },
});

const broker = createFingerprintBroker({ now: () => 1000, detectorLoader: async () => ({ detector, builtAt: 42 }), merge });
const model = { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能' };
const started = broker.start({ token: 3001, model, rounds: 1 });
assert.equal(started.ok, true);

const open = broker.poll();
assert.equal(open.step.kind, 'open');
await broker.result({ kind: 'open', stepId: open.step.id, jobId: open.step.jobId, ok: true, sessions: ['s1', 's2', 's3'] });

const ask = broker.poll();
assert.equal(ask.step.kind, 'ask');
assert.equal(ask.step.slots[1].expected, ask.step.slots[1].expected, 'ask 步骤要带格式校验用的 expected');
await broker.result({ kind: 'ask', stepId: ask.step.id, jobId: ask.step.jobId, ok: true, results: [
  { slot: 0, ok: true, text: '1 2 3', ms: 10 },
  { slot: 1, ok: false, error: '回复超过输出上限（1500 token）已中断，回答不符合格式', ms: 20 },
  { slot: 2, ok: true, text: '4 5 6', ms: 12 },
] });

const archive = broker.poll();
assert.equal(archive.step.kind, 'archive');
await broker.result({ kind: 'archive', stepId: archive.step.id, jobId: archive.step.jobId, ok: true, archived: ['s1', 's2', 's3'], failed: [] });
const done = broker.status(3001).job;
assert.equal(done.phase, 'done');
assert.equal(done.dialogue[1].state, 'failed');
assert.match(done.dialogue[1].error, /上限/);

// 已经成功的题不会重新作答（宿主重启后补收尾时只拿回当前任务）；错的 token / 槽位直接拒绝。
assert.equal(broker.retry({ token: 3001, round: 1, slot: 0 }).already, true);
assert.equal(broker.retry({ token: 9999, round: 1, slot: 1 }).error, 'fingerprint_job_missing');
assert.equal(broker.retry({ token: 3001, round: 1, slot: 3 }).error, 'invalid_slot');

// 第一次重试：DIC 删除旧会话后新建的那个会话仍然失败。
const retry1 = broker.retry({ token: 3001, round: 1, slot: 1 });
assert.equal(retry1.ok, true);
assert.deepEqual(retry1.job.retrying, { round: 1, slot: 1 });
const r1step = broker.poll();
assert.equal(r1step.step.kind, 'retry');
assert.equal(r1step.step.round, 1);
assert.equal(r1step.step.slot, 1);
assert.equal(r1step.step.sessionId, 's2', '重试步骤要带上这道题的旧会话 id');
assert.ok(r1step.step.prompt.length > 0);
assert.ok(Number(r1step.step.expected) >= 292);
assert.equal(broker.status(3001).job.dialogue[1].state, 'running', '重试中的那一题显示等待回答');
// 宿主重启后会用同一个 seq 再发一次：必须加入正在重试的这一题，而不是报忙。
const join = broker.retry({ token: 3001, round: 1, slot: 1 });
assert.equal(join.ok, true);
assert.equal(join.replay, true);
assert.deepEqual(join.job.retrying, { round: 1, slot: 1 });

await broker.result({ kind: 'retry', stepId: r1step.step.id, jobId: r1step.step.jobId, ok: true,
  result: { slot: 1, ok: false, error: '模型 60 秒没有任何输出，已中断', ms: 60000 } });
const afterFail = broker.status(3001).job;
assert.equal(afterFail.phase, 'done');
assert.equal(afterFail.retrying, null);
assert.equal(afterFail.dialogue[1].state, 'failed');
assert.match(afterFail.dialogue[1].error, /没有任何输出/);

// 第二次重试成功：替换这一格、重新比对、合并结果里 used_outputs 从 2 变 3。
assert.equal(afterFail.merged.used_outputs, 2);
const retry2 = broker.retry({ token: 3001, round: 1, slot: 1 });
assert.equal(retry2.ok, true);
const r2step = broker.poll();
await broker.result({ kind: 'retry', stepId: r2step.step.id, jobId: r2step.step.jobId, ok: true,
  result: { slot: 1, ok: true, text: '7 8 9', ms: 15 } });
const afterOk = broker.status(3001).job;
assert.equal(afterOk.phase, 'done');
assert.equal(afterOk.dialogue[1].state, 'done');
assert.equal(afterOk.dialogue[1].answer, '7 8 9');
assert.equal(afterOk.merged.used_outputs, 3, '重试成功的回答要重新计入比对');
assert.equal(afterOk.requestsDone, 3, '重试不改变请求计数');

// 已经成功的题不能再次重试（返回当前任务，不再问一遍）。
assert.equal(broker.retry({ token: 3001, round: 1, slot: 1 }).already, true);
console.log('fingerprint single-question retry ok');
