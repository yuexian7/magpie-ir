// 0.9.4 UI acceptance: real page functions, offline; no browser or gateway.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync('page/app.js', 'utf8');
const html = readFileSync('page/index.html', 'utf8');
const adapter = readFileSync('page/fp-launch.js', 'utf8');
const section = (begin, end) => {
  const a = app.indexOf(begin), b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, 'missing function section: ' + begin);
  return app.slice(a, b);
};
const fpStateCode = section('  const fpState = {', '  const fpProviderRows');
for (const [saved, expected] of [[undefined, 1], [0, 1], [4, 1], [1, 1], [2, 2], [3, 3]]) {
  const store = { get: (key, fallback) => key === 'fp.rounds' && saved !== undefined ? saved : fallback };
  const selected = new Function('store', fpStateCode + '\nreturn fpState;')(store);
  assert.equal(selected.rounds, expected, 'default one round; valid user choices remain');
}

const state = {
  data: { rows: [{ providerId: 'p', providerName: 'P', account: 'a', models: [{ id: 'm', apiId: 'm-api', name: 'M' }] }] },
  options: { irFingerprint: { token: Date.now() + 10000, providerId: 'p', account: 'a', modelId: 'm', rounds: 3 } },
  jobs: {}, fpBusy: false, fingerprints: [],
};
const fpState = { providerId: 'p', modelId: 'm', account: 'a', effectiveAccount: 'a', rounds: 3, cancelling: false, confirming: false };
const pendingJobs = new Map(), abandonedJobs = new Map();
const notices = [], confirmations = [], launches = [], saves = [];
let approve = true, confirmBarrier, launchFailure, launchBarrier, hostSnapshot = {}, now = Date.now();
const box = { innerHTML: '' };
const window = { IRFingerprintPage: {
  async launch({ request, setOptions }) {
    launches.push({ ...request });
    if (launchBarrier) await launchBarrier;
    if (launchFailure) throw new Error(launchFailure);
    await setOptions(request);
  },
  cancel() {}, renderDialogue() {},
} };
const dependencies = {
  state, fpState, window, pendingJobs, abandonedJobs,
  fpProviderRows: pid => state.data.rows.filter(r => r.providerId === pid),
  fpModels: () => state.data.rows[0].models,
  confirmAction: async opts => { confirmations.push(opts); return confirmBarrier ? await confirmBarrier : approve; },
  toast: (...args) => notices.push(args), renderFingerprint: () => {},
  flushSave: async () => { saves.push({ ...state.options }); return true; },
  markPending: (kind, token) => pendingJobs.set(kind, { token, at: now }),
  clearTimeout: () => {}, pollJobs: () => {}, jobPollTimer: 0,
};
const actions = new Function(...Object.keys(dependencies),
  section('  async function fpStart()', '  // 手动更新参考库') + '\nreturn { fpStart, fpRetry, fpCancel };')(...Object.values(dependencies));
const renderDependencies = {
  state, fpState, window, document: { getElementById: () => ({}) },
  $: () => box, fpModels: dependencies.fpModels,
  fpAccounts: () => [{ account: 'a', label: 'a' }], fpProviders: () => [{ id: 'p', name: 'P' }],
  fpBankLabel: () => '', fpBankCount: () => '', esc: s => String(s).replace(/</g, '&lt;'),
  fmtTime: () => '', fpResultCard: () => '', fpHistoryCard: () => '',
  fpActualOf: () => null,
};
const render = new Function(...Object.keys(renderDependencies),
  section('  function fpQueueCounts(', '  async function fpStart(') +
  section('  function providerModelLabel(', '  async function loadFingerprints(') +
  section('  function renderFingerprint()', '  function fpResultCard') + '\nreturn renderFingerprint;')(...Object.values(renderDependencies));

for (const phase of ['error', 'timeout']) {
  state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase, error: '<failed>' };
  render();
  assert.match(box.innerHTML, /id="fpRetry"/);
  assert.match(box.innerHTML, /不会自动重试/);
  assert.match(box.innerHTML, /&lt;failed>/);
  assert.equal(launches.length, 0, 'rendering failure never starts a retry');
}
approve = false;
const oldToken = state.options.irFingerprint.token;
await actions.fpRetry();
assert.equal(confirmations.length, 1);
assert.equal(launches.length, 0, 'cancel quota confirmation performs no launch');
assert.equal(state.options.irFingerprint.token, oldToken);
assert.match(confirmations[0].body, /后台内置聊天网页/);
assert.match(confirmations[0].body, /3 轮、共 9 个请求/);
assert.match(confirmations[0].body, /所有轮次进入同一全局队列/);
assert.match(confirmations[0].body, /消耗额度/);
assert.equal(confirmations[0].focus, 'cancel');

approve = true;
await actions.fpRetry();
assert.equal(launches.length, 1);
assert.ok(launches[0].token > oldToken, 'manual retry allocates a new token even beyond wall clock');
assert.equal(launches[0].account, 'a');
assert.equal(launches[0].modelApiId, 'm-api');
assert.equal(launches[0].rounds, 3);
assert.equal(state.jobs.fingerprint.requestsTotal, 9);
assert.equal(state.fpBusy, true);
render();
assert.doesNotMatch(box.innerHTML, /id="fpRetry"/);
assert.match(box.innerHTML, /id="fpCancel"/);
const runningToken = state.jobs.fingerprint.token;
actions.fpCancel();
assert.equal(state.fpBusy, false);
assert.equal(state.jobs.fingerprint, undefined, 'cancel immediately restores controls');
assert.equal(abandonedJobs.get('fingerprint'), runningToken);
assert.equal(state.options.irFingerprintCancel.of, runningToken);
render();
assert.match(box.innerHTML, /id="fpStart"/);
assert.doesNotMatch(box.innerHTML, /id="fpCancel"/);

// Repeated click during confirmation cannot replace the promise or double launch.
state.jobs.fingerprint = { token: runningToken, phase: 'error', error: 'offline' };
let approveNow;
confirmBarrier = new Promise(resolve => { approveNow = resolve; });
const first = actions.fpRetry();
await actions.fpRetry();
const beforeApproval = launches.length;
approveNow(true); await first; confirmBarrier = undefined;
assert.equal(launches.length, beforeApproval + 1);
assert.ok(state.jobs.fingerprint.token > runningToken);
actions.fpCancel();

// An old launch rejection after cancellation must not resurrect failure UI.
state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase: 'error' };
let failNow;
launchBarrier = new Promise(resolve => { failNow = resolve; });
launchFailure = 'late old exception';
const delayed = actions.fpRetry();
await Promise.resolve(); await Promise.resolve();
assert.equal(state.fpBusy, true);
actions.fpCancel(); failNow(); await delayed;
launchBarrier = undefined; launchFailure = undefined;
assert.equal(state.fpBusy, false);
assert.equal(state.jobs.fingerprint, undefined);

// Polling a running fingerprint is read-only, even when its heartbeat is stale.
const resume = new Function('state', 'fpState', 'flushSave', 'toast',
  'const RESUME_AFTER_MS=15000; const nudgeCounts=new Map(); let lastNudgeAt=0; const abandonedJobs=new Map();' +
  section('  function maybeResumeStaleJobs()', '  async function pollJobs()') + '\nreturn maybeResumeStaleJobs;')(
    state, fpState, dependencies.flushSave, dependencies.toast);
state.jobs.fingerprint = { token: 700, phase: 'running', beat: 1 };
const savesBefore = saves.length;
for (let i = 0; i < 10; i++) resume();
assert.equal(saves.length, savesBefore, 'no automatic fingerprint wake or retry');
assert.equal(state.jobs.fingerprint.phase, 'running', 'do not mistake a live background job for failed');

// Timeout remains available for manual retry and old host results stay discarded.
const load = new Function('state', 'window', 'readJobsSnapshot', 'pendingJobs', 'abandonedJobs', 'PENDING_MS', 'inject',
  section('  async function loadJobs()', '  // 主动拉一次最新数据') + '\nreturn loadJobs;')(
    state, {}, async () => ({ ...hostSnapshot }), pendingJobs, abandonedJobs, 25000, async () => {});
state.jobs.fingerprint = { token: state.options.irFingerprint.token, phase: 'error' };
launchFailure = 'cannot start';
await actions.fpRetry(); launchFailure = undefined;
const failedToken = state.jobs.fingerprint.token;
assert.equal(state.jobs.fingerprint.phase, 'error');
assert.equal(abandonedJobs.get('fingerprint'), failedToken);
hostSnapshot = { fingerprint: { token: failedToken, phase: 'running' } };
await load();
assert.equal(state.jobs.fingerprint.phase, 'error', 'startup failure retry remains visible after late host snapshot');
state.options.irFingerprint = { token: 800 };
state.jobs.fingerprint = { token: 800, phase: 'running' };
pendingJobs.set('fingerprint', { token: 800, at: Date.now() - 30000 });
await load();
assert.equal(state.jobs.fingerprint.phase, 'running', '30 秒仍在宿主 35 秒启动保护内，不判超时');
pendingJobs.set('fingerprint', { token: 800, at: Date.now() - 90000 });
hostSnapshot = {};
await load();
assert.equal(state.jobs.fingerprint.phase, 'timeout');
hostSnapshot = { fingerprint: { token: 800, phase: 'done' } };
await load();
assert.equal(state.jobs.fingerprint.phase, 'timeout', 'late result cannot remove manual retry button');
state.jobs = {}; abandonedJobs.set('fingerprint', 801);
hostSnapshot = { fingerprint: { token: 801, phase: 'running' } };
await load();
assert.equal(state.jobs.fingerprint, undefined, 'late cancelled generation never restores running UI');

// Fresh heartbeat must come from this token's backend snapshot, not local fallback.
for (const [name, job, expected] of [
  ['fresh backend', { token: 900, phase: 'running', beat: Date.now() }, 'running'],
  ['local fresh', { token: 901, phase: 'running', beat: Date.now(), local: true }, 'timeout'],
  ['stale backend', { token: 902, phase: 'running', beat: Date.now() - 30000 }, 'timeout'],
  ['missing heartbeat', { token: 903, phase: 'running' }, 'timeout'],
  ['future heartbeat', { token: 904, phase: 'running', beat: Date.now() + 60000 }, 'timeout'],
  ['wrong token', { token: 1, phase: 'running', beat: Date.now() }, 'timeout'],
  ['local fallback only', null, 'timeout'],
]) {
  const token = 900 + ['fresh backend', 'local fresh', 'stale backend', 'missing heartbeat', 'future heartbeat', 'wrong token', 'local fallback only'].indexOf(name);
  state.options.irFingerprint = { token };
  state.jobs = { fingerprint: { token, phase: 'running', beat: Date.now(), local: true } };
  pendingJobs.clear(); abandonedJobs.clear();
  pendingJobs.set('fingerprint', { token, at: Date.now() - 90000 });
  hostSnapshot = job ? { fingerprint: job } : {};
  await load();
  assert.equal(state.jobs.fingerprint.phase, expected, name);
  assert.equal(pendingJobs.has('fingerprint'), false, name + ': pending acknowledged or expired');
}

// Same UI ID can map to different API IDs per account; never borrow union's first.
state.data.rows.push({ providerId: 'p', providerName: 'P', account: 'b', models: [{ id: 'm', apiId: 'm-api-b', name: 'M B' }] });
state.options.irFingerprint = { token: 1001, providerId: 'p', account: 'b', modelId: 'm', modelApiId: 'outdated-api', rounds: 3 };
state.jobs = { fingerprint: { token: 1001, phase: 'error' } };
state.fpBusy = false; pendingJobs.clear(); abandonedJobs.clear();
await actions.fpRetry();
assert.equal(launches.at(-1).account, 'b');
assert.equal(launches.at(-1).modelApiId, 'm-api-b', 'retry uses selected account current API ID');
assert.match(confirmations.at(-1).body, /M B/);
actions.fpCancel();
state.jobs = { fingerprint: { token: state.options.irFingerprint.token, phase: 'error' } };
state.data.rows[1].models = [];
const launchesBeforeMissing = launches.length, confirmationsBeforeMissing = confirmations.length;
await actions.fpRetry();
assert.equal(launches.length, launchesBeforeMissing, 'model unavailable in selected account cannot launch');
assert.equal(confirmations.length, confirmationsBeforeMissing, 'unavailable model rejected before quota confirmation');
assert.equal(state.fpBusy, false);

// Adapter only publishes options and reads its own progress script; no chat frame/navigation.
for (const source of [app, html, adapter]) {
  assert.doesNotMatch(source, /<iframe|createElement\(['"]iframe|window\.open\(|location\.(?:assign|replace)\(/i);
}
assert.match(app, /后台内置聊天网页/);
const context = { window: {}, Date, Number, Object, Error };
vm.runInNewContext(adapter, context);
let sent;
await context.window.IRFingerprintPage.launch({ request: { token: 1000, rounds: 3 }, setOptions: value => { sent = value; } });
assert.equal(sent.intent, 'sample-v1');
assert.equal(sent.rounds, 3);
context.window.__IR_FP_PROGRESS__ = { token: 999 };
assert.equal(await context.window.IRFingerprintPage.progress(1000, async () => {}), null);
context.window.IRFingerprintPage.cancel(1000);
await assert.rejects(() => context.window.IRFingerprintPage.launch({ request: { token: 1000 }, setOptions() {} }), /取消/);
console.log('v0.9.4 UI: PASS manual retry + quota confirmation + new token + cancel/late recovery + default 1 round + no foreground chat');
