// End-to-end acceptance for the DIC-driven fingerprint test:
// IR authors the challenge, the broker schedules rounds and compares the
// answers with the reference bank, and the final archive step closes the job.
import assert from 'node:assert/strict';
import { createFingerprintBroker } from '../lib/fp-broker.mjs';

const detector = {
  analyze(outputs) {
    return { decision: 'scored', used_outputs: outputs.length,
      results: [{ model: 'kimi-k3', display_name: 'Kimi K3', score: 3, probability: 0.5 }] };
  },
};
const merge = (analyses) => {
  const results = [];
  for (const a of analyses) for (const r of a.results || []) results.push(r);
  return { decision: results.length ? 'scored' : 'unscorable', results, evidence: { label: 'fixture' } };
};

const broker = createFingerprintBroker({
  now: () => Date.now(),
  detectorLoader: async () => ({ detector, builtAt: 42 }),
  merge,
});

const started = broker.start({ token: 1001, model: { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能', reasoningEffort: 'high' }, rounds: 2 });
assert.equal(started.ok, true);
assert.equal(started.job.phase, 'running');
assert.equal(started.job.stage, 'open');
assert.equal(started.job.rounds, 2);
assert.equal(started.job.requestsTotal, 6);

// The first step opens three chat sessions in DIC.
const open = broker.poll();
assert.equal(open.step.kind, 'open');
assert.equal(open.step.model.provider, 'magpie');
assert.equal(open.step.model.reasoningEffort, 'high');
await broker.result({ kind: 'open', stepId: open.step.id, jobId: open.step.jobId, ok: true, sessions: ['s1', 's2', 's3'] });

// The ask step carries the prompts only; expected counts stay on the IR side.
const ask1 = broker.poll();
assert.equal(ask1.step.kind, 'ask');
assert.equal(ask1.step.round, 1);
assert.equal(ask1.step.slots.length, 3);
assert.ok(ask1.step.slots.every(s => typeof s.prompt === 'string' && s.prompt.length > 0));
assert.equal(JSON.stringify(ask1.step).includes('expected_count'), false, 'DIC never sees the expected counts');
await broker.result({ kind: 'ask', stepId: ask1.step.id, jobId: ask1.step.jobId, ok: true, results: [
  { slot: 0, ok: true, text: '1 2 3', ms: 10 }, { slot: 1, ok: true, text: '4 5', ms: 12 }, { slot: 2, ok: false, error: 'upstream 503', ms: 30 },
] });

// The second round runs in the same three sessions.
const ask2 = broker.poll();
assert.equal(ask2.step.kind, 'ask');
assert.equal(ask2.step.round, 2);
await broker.result({ kind: 'ask', stepId: ask2.step.id, jobId: ask2.step.jobId, ok: true, results: [
  { slot: 0, ok: true, text: '6 7', ms: 8 }, { slot: 1, ok: true, text: '8', ms: 9 }, { slot: 2, ok: true, text: '9 10', ms: 11 },
] });

// After the last round the broker asks DIC to archive the three sessions.
const archive = broker.poll();
assert.equal(archive.step.kind, 'archive');
assert.deepEqual(archive.step.sessions, ['s1', 's2', 's3']);
const state = broker.status(1001);
assert.equal(state.job.phase, 'done');
assert.equal(state.job.merged.decision, 'scored');
assert.equal(state.job.merged.prediction, 'kimi-k3');
assert.equal(state.job.requestsDone, 6);

// Prompt and answer never share a field.
const dialogue = state.job.dialogue;
assert.equal(dialogue.length, 6);
for (const row of dialogue) {
  assert.ok(row.prompt, 'each row keeps its own prompt');
  assert.equal(typeof row.answer, 'string', 'each row keeps its own answer');
}
assert.equal(dialogue.find(r => r.round === 1 && r.slot === 2).ok, false);
assert.match(dialogue.find(r => r.round === 1 && r.slot === 2).error, /503/);
assert.equal(dialogue.find(r => r.round === 1 && r.slot === 2).answer, '', 'a failed round keeps no answer text');

await broker.result({ kind: 'archive', stepId: archive.step.id, jobId: archive.step.jobId, ok: true, archived: ['s1', 's2', 's3'], failed: [] });
const done = broker.status(1001).job;
assert.equal(done.phase, 'done');
assert.equal(done.archive.state, 'done');
assert.deepEqual(done.archive.archived, ['s1', 's2', 's3']);

// A cancel stops the job and still asks for the archive.
const second = broker.start({ token: 1002, model: { provider: 'magpie', model: 'm' }, rounds: 1 });
assert.equal(second.ok, true);
broker.cancel(1002);
const pending = broker.poll();
assert.equal(pending.cancel, true);
await broker.result({ kind: 'open', stepId: pending.step.id, jobId: pending.step.jobId, ok: true, sessions: ['s1', 's2', 's3'] });
const afterCancel = broker.poll();
assert.equal(afterCancel.step.kind, 'archive');
assert.equal(afterCancel.step.reason, 'cancelled');
assert.equal(broker.status(1002).job.phase, 'cancelled');

// A finished job does not block the next one; a running job does.
const next = broker.start({ token: 1003, model: { provider: 'magpie', model: 'm' }, rounds: 1 });
assert.equal(next.ok, true);
const busy = broker.start({ token: 1004, model: { provider: 'magpie', model: 'm' }, rounds: 1 });
assert.equal(busy.ok, false);
assert.equal(busy.error, 'fingerprint_busy');

console.log('PASS fingerprint broker: rounds, prompts, answers, comparison and archive');
