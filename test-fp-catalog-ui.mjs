// 指纹页模型目录：优先本地缓存（data.js 的 fpCatalog），其次 jobs.fpCatalog；
// 进入指纹页只读一次 jobs，不再常驻轮询。点「刷新模型列表」才写新 token 并 bounded 轮询。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync('page/app.js', 'utf8');

// 1) go(): 进入指纹页每次都重画；只读一次 jobs，不再启动 4 秒目录轮询。
const go = app.slice(app.indexOf('  function go(page) {'), app.indexOf('  function moveInk()'));
assert.ok(go.includes('if (page === "fingerprint") {'), '指纹页分支存在');
assert.ok(/if \(page === "fingerprint"\) \{[\s\S]*?renderFingerprint\(\);/.test(go), '进入指纹页即重画');
assert.ok(go.includes('void loadJobs().then('), '进入指纹页顺带读一次任务快照');
assert.ok(!go.includes('syncFpCatalogPolling'), '进入指纹页不再启动目录轮询');
assert.ok(go.includes('void readBridgeOnce();'), '进入设置页单次读 jobs 连通状态');
assert.ok(!app.includes('function syncFpCatalogPolling') && !app.includes('function pollFpCatalog') && !app.includes('FP_CATALOG_POLL_MS'), '4 秒目录轮询已删除');
assert.ok(!app.includes('function syncBridgePolling') && !app.includes('BRIDGE_POLL_MS') && !app.includes('BRIDGE_STALE_MS'), '连通常驻轮询与 45 秒过期判断已删除');

// 2) boot: await loadJobs() 之后要补画一次指纹页（首次 renderAll 早于 loadJobs）。
const bootIdx = app.indexOf('  async function boot()');
assert.ok(bootIdx > 0);
const boot = app.slice(bootIdx);
const lj = boot.indexOf('await loadJobs();');
assert.ok(lj > 0);
assert.ok(boot.slice(lj, lj + 300).includes('if (state.tab === "fingerprint") renderFingerprint();'), '装载任务快照后补画指纹页');
// 2b) boot 只在页面生命周期内写一次目录 token（静默 flushSave），同一生命周期不重复写。
assert.ok(boot.includes('window.__IR_FP_CATALOG_ASKED__') && boot.includes('irFpCatalogAt: Date.now()') && boot.includes('void flushSave(false);'), 'boot 写一次 irFpCatalogAt 并静默保存');

// 3) fpCatalog 优先级：本地缓存 data.fpCatalog 优先；jobs 只有 at 更晚才用（刷新后新列表先在 jobs）。
const catStart = app.indexOf('  function fpCatalog() {');
const catEnd = app.indexOf('  function fpFlatModels() {', catStart);
assert.ok(catStart > 0 && catEnd > catStart, 'fpCatalog 函数存在');
const catCode = app.slice(catStart, catEnd);
assert.ok(catCode.includes('state.data?.fpCatalog') && catCode.includes('state.jobs?.fpCatalog'), '目录同时看本地缓存与 jobs');
const catState = { data: { fpCatalog: { at: 3, providers: [{ id: 'local', models: [] }] } }, jobs: { fpCatalog: { at: 5, providers: [{ id: 'live', models: [] }] } } };
const catFn = new Function('state', catCode + '\nreturn fpCatalog;')(catState);
assert.equal(catFn()[0].id, 'live', 'jobs 的 at 更晚时用 jobs');
catState.jobs.fpCatalog = { at: 2, providers: [{ id: 'older', models: [] }] };
assert.equal(catFn()[0].id, 'local', '本地缓存更新时优先本地');
catState.jobs.fpCatalog = { at: 5, providers: [] };
assert.equal(catFn()[0].id, 'local', 'jobs 为空时用本地缓存');

// 4) fpCatalogRefresh：写 token、最多 10 秒轮询、at 变了才重画并提示。
const refStart = app.indexOf('  async function fpCatalogRefresh() {');
const refEnd = app.indexOf('  async function fpBankRefresh() {', refStart);
assert.ok(refStart > 0 && refEnd > refStart, '刷新模型列表函数存在');
const refCode = app.slice(refStart, refEnd);
assert.ok(refCode.includes('irFpCatalogAt: token'), '写新的目录 token');
assert.ok(refCode.includes('10000'), '最多轮询 10 秒');
assert.ok(!refCode.includes('setInterval'), '不用常驻定时器');
assert.ok(app.includes('data-fp-catalog-refresh') && app.includes('刷新模型列表'), '右上角刷新按钮存在');
assert.ok(app.includes('还没获取模型列表：先在本机 DSH 启用「IR连接」（DIC），点「刷新模型列表」重试'), '未连通空目录提示');

let renders = 0, jobsReads = 0, savedToken = 0, toastText = '';
const snapshot = { fpCatalog: { at: 5, providers: [{ id: 'p', models: [{ id: 'm' }] }] } };
const state = { tab: 'fingerprint', data: { fpCatalog: { at: 3, providers: [{ id: 'p', models: [{ id: 'm' }] }] } }, jobs: {}, options: {} };
const refApi = new Function('state', 'readJobsSnapshot', 'renderFingerprint', 'flushSave', 'toast', 'setTimeout',
  catCode + refCode + '\nreturn { refresh: fpCatalogRefresh };')(state, async () => { jobsReads++; return snapshot; }, () => { renders++; }, async () => { savedToken = state.options.irFpCatalogAt; return true; }, (t) => { toastText = t; }, (fn) => setTimeout(fn, 0));
await refApi.refresh();
assert.ok(savedToken > 0, '刷新写入 irFpCatalogAt');
assert.equal(jobsReads, 1, '轮询一次就拿到新 at');
assert.equal(renders, 1, 'at 变化后重画');
assert.equal(state.jobs.fpCatalog.at, 5);
assert.ok(toastText.includes('模型列表已更新'), '更新后提示');

// 5) 目录为空时仍保留历史结果与最近记录（不被空状态吞掉）。
assert.ok(app.includes('(openRecord ? fpResultCard(openRecord) : "") + (records.length ? fpHistoryCard(records) : "")'), '空目录仍显示历史');

// 6) 可点击行用 pointer，展开后的正文仍是文本光标。
const css = readFileSync('page/app.css', 'utf8');
assert.ok(/\.fp-turn summary[^{]*\{[^}]*cursor:\s*pointer/.test(css), '题答折叠行用 pointer');
assert.ok(/\.fp-history-main[^{]*\{[^}]*cursor:\s*pointer/.test(css), '历史行用 pointer');
assert.ok(/\.fp-turn p[^{]*\{[^}]*cursor:\s*text/.test(css), '展开后的正文保持 text');
console.log('fingerprint catalog cache, one-shot refresh and click cursor ok');
