// 0.9.4 UI acceptance rewritten for the DIC flow: the page selects a DSH model
// and a reasoning effort, then starts the test through official options.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync('page/app.js', 'utf8');
const html = readFileSync('page/index.html', 'utf8');
const section = (begin, end) => {
  const a = app.indexOf(begin), b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, 'missing function section: ' + begin);
  return app.slice(a, b);
};
const fpStateCode = section('  const fpState = {', '  function fpCatalog()');
for (const [saved, expected] of [[undefined, 1], [0, 1], [4, 1], [1, 1], [2, 2], [3, 3]]) {
  const store = { get: (key, fallback) => key === 'fp.rounds' && saved !== undefined ? saved : fallback };
  const selected = new Function('store', fpStateCode + '\nreturn fpState;')(store);
  assert.equal(selected.rounds, expected, 'default one round; valid user choices remain');
}

const catalog = { providers: [{ id: 'magpie', name: 'Magpie', models: [
  { id: 'group/ir-all', name: 'IR 全能', efforts: [{ id: 'off', name: 'off' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
  { id: 'dumate/kimi-k31', name: 'Kimi K3.1', efforts: [] },
] }] };
const state = {
  data: { rows: [], fpBank: { builtAt: 1, count: 3 } },
  options: { irFingerprint: { token: Date.now() + 10000, provider: 'magpie', model: 'group/ir-all', reasoningEffort: 'high', rounds: 3 } },
  jobs: { fpCatalog: catalog }, fpBusy: false, fingerprints: [],
};
const fpState = { key: 'magpie|group/ir-all', effort: 'high', rounds: 3, cancelling: false, confirming: false, open: null };
const pendingJobs = new Map(), abandonedJobs = new Map();
const notices = [], confirmations = [], saves = [];
let approve = true, confirmBarrier;
const box = { innerHTML: '' };
const dependencies = {
  state, fpState, pendingJobs, abandonedJobs, store: { get: (k, d) => d, set: () => {} },
  confirmAction: async opts => { confirmations.push(opts); return confirmBarrier ? await confirmBarrier : approve; },
  toast: (...args) => notices.push(args), renderFingerprint: () => {},
  flushSave: async () => { saves.push({ ...state.options }); return true; },
  markPending: (kind, token) => pendingJobs.set(kind, { token, at: Date.now() }),
  clearTimeout: () => {}, pollJobs: () => {}, jobPollTimer: 0, esc: s => String(s).replace(/</g, '&lt;'),
  fmtTime: () => '', fpResultCard: () => '', fpHistoryCard: () => '', fpBankLabel: () => '', fpBankCount: () => '',
  inject: async () => {}, window: {}, document: { getElementById: () => ({}) }, $: () => box,
};
const actions = new Function(...Object.keys(dependencies),
  section('  function fpCatalog()', '  // 手动更新参考库') + '\nreturn { fpStart, fpRetry, fpCancel };')(...Object.values(dependencies));

// The page must offer the DSH model catalog and the reasoning effort of that model.
const renderDependencies = { ...dependencies, fpCatalog: () => catalog.providers, fpFlatModels: undefined };
const render = new Function(...Object.keys(renderDependencies),
  section('  function fpCatalog()', '  async function fpStart()') + section('  function renderFingerprint()', '  function fpResultCard(') + '\nreturn renderFingerprint;')(...Object.values(renderDependencies));
render();
assert.match(box.innerHTML, /id="fpModel"/);
assert.match(box.innerHTML, /id="fpEffort"/);
assert.match(box.innerHTML, /group\/ir-all/);
assert.match(box.innerHTML, /思考档位/);
// Pin line now names the actual model (matched against magpie rows; '-' when unmatched).
assert.match(box.innerHTML, /当前设置的实际模型为：<b>-<\/b>/);
assert.match(box.innerHTML, /data-fp-catalog-refresh/);
assert.match(box.innerHTML, /刷新模型列表/);

// Failure keeps a manual retry and never starts one by itself.
for (const phase of ['error', 'timeout']) {
  state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase, error: '<failed>' };
  render();
  assert.match(box.innerHTML, /id="fpRetry"/);
  // 0.20.4 起不再宣称「不会自动重试」：断线会自动恢复。
  assert.doesNotMatch(box.innerHTML, /不会自动重试/);
  assert.match(box.innerHTML, /&lt;failed>/);
}

// A failed question is shown as failed with a per-question retry button; only
// after the whole test is done (DIC will delete that question's old session).
state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase: 'done', stage: 'done', round: 1, rounds: 1,
  dialogue: [
    { round: 1, slot: 0, state: 'done', answer: '1 2 3', numbers: 3, expected_count: 3, prompt: 'q0', ok: true },
    { round: 1, slot: 1, state: 'failed', error: '回复超过输出上限（1500 token）已中断，回答不符合格式', prompt: 'q1', ok: false, numbers: 0, expected_count: 3 },
  ] };
render();
assert.match(box.innerHTML, /data-fp-retry="1:1"/, 'failed question offers retry');
assert.doesNotMatch(box.innerHTML, /data-fp-retry="1:0"/, 'answered question has no retry');
assert.match(box.innerHTML, /回复超过输出上限/);
assert.match(box.innerHTML, /<details class="fp-turn" open>/, 'failed row is expanded');
// 恢复失败态，供下面的「整次重试」用例使用。
state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase: 'error', error: '<failed>' };

// A cancelled confirmation starts nothing.
approve = false;
const oldToken = state.options.irFingerprint.token;
await actions.fpRetry();
assert.equal(confirmations.length, 1);
assert.equal(saves.length, 0, 'cancel quota confirmation performs no save');
assert.equal(state.options.irFingerprint.token, oldToken);
assert.match(confirmations[0].body, /3 个聊天模式会话/);
assert.match(confirmations[0].body, /3 轮、共 9 个数字题/);
assert.match(confirmations[0].body, /消耗该模型额度/);
assert.match(confirmations[0].body, /归档/);
assert.equal(confirmations[0].focus, 'cancel');

// A confirmed start writes the model, the effort and the rounds into options.
approve = true;
await actions.fpRetry();
assert.equal(saves.length, 1);
assert.ok(state.options.irFingerprint.token > oldToken, 'manual retry allocates a new token even beyond wall clock');
assert.equal(state.options.irFingerprint.provider, 'magpie');
assert.equal(state.options.irFingerprint.model, 'group/ir-all');
assert.equal(state.options.irFingerprint.reasoningEffort, 'high');
assert.equal(state.options.irFingerprint.rounds, 3);
assert.equal(state.jobs.fingerprint.requestsTotal, 9);
assert.equal(state.fpBusy, true);
render();
assert.doesNotMatch(box.innerHTML, /id="fpRetry"/);
assert.match(box.innerHTML, /id="fpCancel"/);

// Cancel restores the controls and records the intent in official options.
const runningToken = state.jobs.fingerprint.token;
actions.fpCancel();
assert.equal(state.fpBusy, false);
assert.equal(state.jobs.fingerprint, undefined, 'cancel immediately restores controls');
assert.equal(abandonedJobs.get('fingerprint'), runningToken);
assert.equal(state.options.irFingerprintCancel.of, runningToken);
render();
assert.match(box.innerHTML, /id="fpStart"/);
assert.doesNotMatch(box.innerHTML, /id="fpCancel"/);

// The page never drives a browser or a chat frame any more.
for (const source of [app, html]) {
  assert.doesNotMatch(source, /<iframe|createElement\(['"]iframe|window\.open\(/, 'no embedded frame');
  assert.doesNotMatch(source, /IRFingerprintPage/, 'the old page adapter is gone');
}
console.log('v0.9.4 UI acceptance (DIC flow) ok');
