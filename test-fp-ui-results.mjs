// 指纹结果呈现：相似度只显示闭集归一化值；判定与候选名有稳定文案；
// 实际模型行只在能匹配到 magpie 已启用模型时出现，按钮才可写映射。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const app = readFileSync('page/app.js', 'utf8');
const block = (a, b) => { const start = app.indexOf(a); assert.ok(start >= 0, a); const end = app.indexOf(b, start); assert.ok(end > start, b); return app.slice(start, end); };
const ctx = { asMap: v => v && typeof v === 'object' ? v : {}, realModelKey: (r, m) => r.providerId + '||' + (m.apiId || m.id), applyRealModelFeedback() {}, renderEndurance() {}, renderGroups() {}, previewState: {}, renderRoutePreviewBody() {}, touchConfig() {}, Date, state: { actualModels: {}, dirtyKeys: { actualModels: new Set() }, data: { rows: [], modelLibraryEntries: [] } }, fpState: { open: null }, esc: s => String(s ?? ''), fmtTime: () => 'fixture', toast: s => s };
vm.runInNewContext(block('  function fpScore(', '  async function fpStart(') + block('  function fpResultCard(', '  function fpHistoryCard(') + block('  function fpHistoryCard(', '  $("#fingerprint").addEventListener') + '\nthis.fpResultCard=fpResultCard;this.fpHistoryCard=fpHistoryCard;this.fingerActualModel=fingerActualModel;this.fpSetActualFromRecord=fpSetActualFromRecord;', ctx);
const combined = { model: 'gpt-6-astra', display_name: 'gpt-6-astra/6.1-sol', score: 2.3456789, probability: 0.9999999 };
const record = { at: 123, providerId: 'magpie', account: '', modelId: 'group/ir-all', modelName: 'IR 全能', rounds: 2, decision: 'ambiguous', results: [combined], samples: [] };
assert.equal(ctx.fpScore(combined), '相似度 100%');
assert.equal(ctx.fpScore({ probability: 0.123456789 }), '相似度 12.3457%');
assert.equal(ctx.fpScore({ probability: 0.5 }), '相似度 50%');
assert.equal(ctx.fpScore({ probability: 0 }), '相似度 0%');
for (const probability of [undefined, NaN, Infinity, -1, 2]) assert.equal(ctx.fpScore({ score: 1, probability }), '相似度不可用');
for (const decision of ['unknown', 'ambiguous', 'unscorable', 'partial', 'not_model', 'scored']) assert.ok(!ctx.fpDecisionName(decision).includes('未知判定'));
assert.ok(ctx.fpDecisionName('future-decision').includes('future-decision'));
for (const candidate of [combined, { model: 'a | b' }, { model: 'a / b' }, { model: 'a', models: ['a', 'b'] }, { model: 'a', combined: true }, { model: 'a', ambiguous: true }]) assert.equal(ctx.fpCombinedCandidate(candidate), true);
assert.equal(ctx.fpCombinedCandidate({ model: 'provider/model' }), false);
let card = ctx.fpResultCard(record);
assert.ok(card.includes('不可区分的组合候选'));
assert.ok(card.includes('并非同时检测到两个模型'));
assert.equal(card.includes('设置为实际模型'), false, '匹配不到 magpie 模型时不显示按钮');
assert.equal(card.includes('实际模型：'), false, '匹配不到 magpie 模型时不显示实际模型行');
assert.equal(ctx.fingerActualModel({ providerId: 'magpie', modelId: 'group/ir-all' }), '-', '无 rows 时实际模型为 -');

// 匹配到 magpie 已启用模型：显示实际模型行与可点击的设置按钮。
ctx.state.data.rows = [{ providerId: 'magpie', key: 'magpie|a', account: 'a', models: [{ id: 'ir-all', apiId: 'group/ir-all', name: 'IR 全能', realModel: { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }, realModelCandidates: ['deepseek-v4.1-flash'] }] }];
ctx.state.data.modelLibraryEntries = [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }];
assert.equal(ctx.fingerActualModel({ providerId: 'magpie', modelId: 'group/ir-all' }), 'DeepSeek V4.1 Flash');
assert.equal(ctx.fingerActualModel({ providerId: 'nobody', modelId: 'group/ir-all' }), '-', 'provider 对不上时为 -');
card = ctx.fpResultCard(record);
assert.ok(card.includes('实际模型：DeepSeek V4.1 Flash'), '匹配到的记录显示实际模型');
assert.ok(card.includes('data-fp-set-actual="magpie||group/ir-all"'), '按钮带 magpie 映射键');
assert.ok(card.includes('设置为实际模型'), '未映射时显示设置为实际模型');
assert.ok(!/data-fp-set-actual[^>]*disabled/.test(card), '未映射时按钮可点');

// 点击设置：写 state.actualModels 的正式键并清 legacy 键。
assert.equal(ctx.fpSetActualFromRecord(record), true);
assert.deepEqual(Object.keys(ctx.state.actualModels), ['magpie||group/ir-all']);
assert.equal(ctx.state.actualModels['magpie||group/ir-all'].name, 'DeepSeek V4.1 Flash');
card = ctx.fpResultCard(record);
assert.ok(card.includes('已是实际模型'), '当前映射已等于实际模型时禁用按钮');
assert.ok(/data-fp-set-actual[^>]*disabled/.test(card), '已是实际模型按钮禁用');

// DSH id 带 provider 前缀与下划线时也能匹配到 magpie 同名模型。
ctx.state.data.rows = [{ providerId: 'freepi', key: 'freepi|a', account: 'a', models: [{ id: 'deepseek-v4.1-flash', apiId: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', actual: { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' } }] }];
const prefixed = { ...record, providerId: 'freepi-plugin', modelId: 'FREEPi_DeepSeek_V4.1_Flash' };
assert.equal(ctx.fingerActualModel(prefixed), 'DeepSeek V4.1 Flash', 'provider 前缀与大小写不敏感');
assert.ok(ctx.fpResultCard(prefixed).includes('实际模型：DeepSeek V4.1 Flash'));

const history = ctx.fpHistoryCard([record]);
assert.ok(history.includes('型号不可区分'));
assert.ok(app.includes('测试内容：') && app.includes('测试结果：'), '题面与回答分开显示');
assert.ok(app.includes('id="fpEffort"'), '页面提供思考档位选择');
console.log('PASS fingerprint percentage, decision wording, candidate naming, actual-model row and separated prompt/answer');
