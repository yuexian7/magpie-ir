// 指纹页的「恢复中」状态：断线的测试任务必须继续显示，不能消失，
// 也不能再宣称「不会自动重试」。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync('page/app.js', 'utf8');

// 把 renderFingerprint 那一段切出来，在 vm 里跑：验证真实的 DOM 输出。
// 切片从 fpFlatModels 开始：renderFingerprint 用到它。
const begin = app.indexOf('  function fpFlatModels(');
const end = app.indexOf('  function fpHistoryCard(', begin);
assert.ok(begin >= 0 && end > begin, '找不到指纹页渲染代码');
const code = app.slice(begin, end);

const state = {
  data: { rows: [], fpBank: { builtAt: 1, count: 3 } },
  options: { irFingerprint: { token: 424242, provider: 'magpie', model: 'group/ir-all', rounds: 1 } },
  jobs: {
    fpCatalog: { providers: [{ id: 'magpie', name: 'Magpie', models: [
      { id: 'group/ir-all', name: 'IR 全能', efforts: [] },
    ] }] },
    fingerprint: {
      token: 424242, phase: 'reconnecting', stage: 'ask', round: 1, rounds: 1, total: 1,
      requestsDone: 1, requestsTotal: 3,
      model: { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能' },
      dialogue: [
        { round: 1, slot: 0, prompt: 'q0', state: 'done', answer: '1 2', error: '', ms: 10, numbers: 2, expected_count: 3, ok: true },
        { round: 1, slot: 1, prompt: 'q1', state: 'running', answer: '', error: '', ms: 0, numbers: 0, expected_count: 3, ok: false },
        { round: 1, slot: 2, prompt: 'q2', state: 'queued', answer: '', error: '', ms: 0, numbers: 0, expected_count: 3, ok: false },
      ],
      error: '', cancelRequested: false,
    },
  },
  fpBusy: false, fingerprints: [],
};

const fpState = { key: 'magpie|group/ir-all', effort: '', rounds: 1, cancelling: false, confirming: false, open: null };
const box = { innerHTML: '' };
const dependencies = {
  state, fpState, pendingJobs: new Map(), abandonedJobs: new Map(),
  store: { get: (k, d) => d, set: () => {} },
  toast: () => {}, flushSave: async () => true, markPending: () => {}, clearTimeout: () => {},
  esc: s => String(s).replace(/</g, '&lt;'),
  fmtTime: () => '', fpResultCard: () => '', fpHistoryCard: () => '',
  fpCatalog: () => state.jobs.fpCatalog.providers,
  window: {}, document: { getElementById: () => ({}) }, $: () => box,
};

const render = new Function(...Object.keys(dependencies), code + '\nreturn renderFingerprint;')(...Object.values(dependencies));
render();
const html = box.innerHTML;

// 1) 被中断的测试任务必须继续显示：进度行还在。
assert.ok(html.includes('连接中断，正在尝试恢复'), '恢复中要有明确提示');
assert.ok(html.includes('进度已保留'), '要告诉用户进度被保留了');

// 2) 不能再说「不会自动重试」。
assert.ok(!html.includes('不会自动重试'), '页面不能再宣称不会自动重试');

// 3) 断线前的进度还在（已完成的会话不能消失）。
assert.ok(html.includes('q0'), '断线前的题目还要显示');
assert.ok(html.includes('1 2'), '断线前的回答还要显示');

// 4) 恢复中也是「进行中」：不能把控制按钮还给用户（否则会重开一次测试）。
//    开始按钮还在，但必须是禁用状态，文案是「测试中…」——恢复中不能
//    允许用户重开一次测试。
assert.ok(html.includes('id="fpStart"'), '恢复中仍显示开始按钮（但是禁用的）');
assert.ok(/id="fpStart"[^>]*disabled/.test(html), '恢复中开始按钮必须禁用');
assert.ok(!html.includes('>开始测试<'), '恢复中按钮文案不是「开始测试」');

console.log('fingerprint reconnecting UI ok');
