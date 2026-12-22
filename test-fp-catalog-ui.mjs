// 指纹页模型目录的刷新：DIC 上报的 fpCatalog 在 loadJobs 之后才到，
// 页面必须在进入指纹页、boot 装载任务快照后重画，并在停在指纹页时低频跟进。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const app = readFileSync('page/app.js', 'utf8');

// 1) go(): 进入指纹页每次都重画，不再只在第一次加载历史时重画。
const go = app.slice(app.indexOf('  function go(page) {'), app.indexOf('  function moveInk()'));
assert.ok(go.includes('if (page === "fingerprint") {'), '指纹页分支存在');
assert.ok(/if \(page === "fingerprint"\) \{[\s\S]*?renderFingerprint\(\);/.test(go), '进入指纹页即重画');
assert.ok(go.includes('void loadJobs().then('), '进入指纹页顺带读一次任务快照');
assert.ok(go.includes('syncFpCatalogPolling();'), '进入指纹页启动目录轮询');

// 2) boot: await loadJobs() 之后要补画一次指纹页（首次 renderAll 早于 loadJobs）。
const bootIdx = app.indexOf('  async function boot()');
assert.ok(bootIdx > 0);
const boot = app.slice(bootIdx);
const lj = boot.indexOf('await loadJobs();');
assert.ok(lj > 0);
assert.ok(boot.slice(lj, lj + 300).includes('if (state.tab === "fingerprint") renderFingerprint();'), '装载任务快照后补画指纹页');

// 3) pollFpCatalog 行为：仅指纹页可见时读快照；目录 at 变化才重画。
const start = app.indexOf('  const FP_CATALOG_POLL_MS =');
const end = app.indexOf('  // ── 设置 ─', start) > start ? app.indexOf('  // ── 设置 ─', start) : app.indexOf('  const BRIDGE_POLL_MS =', start);
assert.ok(start > 0, 'FP_CATALOG_POLL_MS 定义存在');
let code = app.slice(start, end < start ? start + 2400 : end);
if (!code.includes('function pollFpCatalog')) code = app.slice(start, app.indexOf('  const BRIDGE_POLL_MS =', start));
assert.ok(code.includes('function pollFpCatalog') && code.includes('function syncFpCatalogPolling'));
assert.ok(code.includes('state.tab === "fingerprint" && !document.hidden'), '只在指纹页可见时读快照');
assert.equal(/loadData|loadVersion|flushSave|renderSettings/.test(code), false);

const timers = new Map(); let nextTimer = 0; let renders = 0; let jobsReads = 0; let snapshot = { fpCatalog: { at: 5, providers: [{ id: 'p', models: [] }] } };
const state = { tab: 'fingerprint', jobs: {} };
const doc = { hidden: false, addEventListener: () => {} };
const api = new Function('state', 'document', 'readJobsSnapshot', 'renderFingerprint', 'setTimeout', 'clearTimeout', 'addEventListener',
  code + '\nreturn { poll: pollFpCatalog, sync: syncFpCatalogPolling };')(state, doc, async () => { jobsReads++; return snapshot; }, () => { renders++; },
  (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; }, (id) => timers.delete(id), () => {});
api.sync();
await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
assert.equal(jobsReads, 1, '进入指纹页读一次快照');
assert.equal(renders, 1, '目录从无到有要重画');
assert.equal(state.jobs.fpCatalog.at, 5);
assert.equal(timers.size, 1, '停指纹页时继续低频轮询');

// 目录 at 未变时不重画。
const before = renders;
const tick = [...timers.values()][0]; timers.clear(); await tick.fn();
await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
assert.equal(renders, before, '目录未变化不重画');

// 目录 at 变化 → 重画。
snapshot = { fpCatalog: { at: 9, providers: [{ id: 'p', models: [] }] } };
const tick2 = [...timers.values()][0]; timers.clear(); await tick2.fn();
await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
assert.equal(renders, before + 1, '目录更新后重画');

// 离开指纹页不读快照，也不排下一次定时。
state.tab = 'endurance'; const reads = jobsReads; api.sync();
assert.equal(timers.size, 0);
assert.equal(jobsReads, reads);

// 页面隐藏时不读快照。
state.tab = 'fingerprint'; doc.hidden = true; api.sync();
await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
assert.equal(jobsReads, reads);
assert.equal(timers.size, 0);
console.log('fingerprint catalog refresh on tab/boot/poll ok');
