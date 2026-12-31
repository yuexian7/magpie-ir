import assert from 'node:assert/strict';
import { computeRoutePreview, ruleTargetShadowing } from '../lib/route-preview.mjs';

// Magpie 在父组里展开 members 时按「先遇到的组」去重共享模型（provider/group.go
// membersFound 的 m.Also）：后面的子组不再拥有该模型的 Path/At，planLevel 不会
// 递归该子组，规则 use 该子组时 ruleFirst 只能按该子组的成员列表顺序排。
// 这里用一个 ir-all + ir-easy 形状的夹具核对检测结果。
const now = Date.now();
const row = (providerId, models) => ({ providerId, account: providerId, totalLeft: 1000, models });
const model = (id, extra = {}) => ({ id, apiId: id, type: 'freePlan', price: 0.006, totalTokens: 1000, expireAt: now + 86400000, ...extra });
const rows = [
  row('pa', [model('am')]),
  row('pb', [model('bm')]),
  row('pc', [model('cm', { type: 'free', price: 0 })]),
  row('pd', [model('dm')]),
];
const groups = [
  { id: 'all', name: 'All', routing: 'ir/smart', members: ['pa/am', 'pb/bm', 'pc/cm'] },
  { id: 'easy', name: 'Easy', routing: 'ir/cheap', members: ['pb/bm', 'pc/cm'] },
  { id: 'plus', name: 'Plus', routing: 'ir/cheap', members: ['pb/bm', 'pd/dm'] },
  {
    id: 'parent', name: 'General', routing: 'order',
    members: ['group/all', 'group/easy', 'group/plus'],
    rules: [
      { use: 'group/easy', intent: '轻量任务' },
      { use: 'group/plus', intent: '其它' },
      { use: 'pa/am', intent: '直接模型' },
      { use: 'group/all', intent: '全部' },
    ],
  },
  { id: 'first-plus', name: 'FirstPlus', routing: 'order', members: ['group/plus', 'group/all'], rules: [{ use: 'group/all', intent: '全部' }] },
];

const shadow = ruleTargetShadowing(groups, rows);
const by = (id, rule) => shadow.find((x) => x.id === id && x.rule === rule);

// ir-easy 的成员全部已在更早的 ir-all 里：规则 1 指向 group/easy 时，两个模型都被遮蔽。
const easy = by('parent', 1);
assert.ok(easy, '父组规则 use 共享子组时必须报出遮蔽');
assert.equal(easy.target, 'easy');
assert.deepEqual(easy.shadowed, ['pb/bm', 'pc/cm']);
assert.deepEqual(easy.members, ['pb/bm', 'pc/cm']);

// group/plus 只有 pb/bm 与更早的 group/all 共享，pd/dm 归 plus 自己所有。
const plus = by('parent', 2);
assert.ok(plus);
assert.deepEqual(plus.shadowed, ['pb/bm']);
assert.deepEqual(plus.members, ['pb/bm', 'pd/dm']);

// 规则指向直接模型：不涉及子组路由，不报。
assert.equal(by('parent', 3), undefined);
// group/all 是父组第一个成员，模型都规划在它自己的路由下，不报。
assert.equal(by('parent', 4), undefined);
// 另一个父组把 plus 放前面：all 的 pb/bm 被 plus 抢先拥有，am 归 all 自己。
const firstPlus = by('first-plus', 1);
assert.ok(firstPlus);
assert.deepEqual(firstPlus.shadowed, ['pb/bm']);
assert.deepEqual(firstPlus.members, ['pa/am', 'pb/bm', 'pc/cm']);

// 没有规则、规则不指向子组、或没有共享时都不报。
assert.deepEqual(ruleTargetShadowing([{ id: 'x', members: ['pa/am'], routing: 'order' }], rows), []);
assert.deepEqual(ruleTargetShadowing([{ id: 'x', members: ['pa/am'], routing: 'order', rules: [{ use: 'pa/am' }] }], rows), []);
assert.deepEqual(ruleTargetShadowing([
  { id: 'all', members: ['pa/am'] },
  { id: 'only', members: ['pb/bm'] },
  { id: 'p', members: ['group/all', 'group/only'], routing: 'order', rules: [{ use: 'group/only' }] },
], rows), [], '子组模型不与前面兄弟组共享时，Magpie 会真正调用子组自己的路由，不报');

// 子组自身的 IR 预览顺序仍然正确：cheap 从免费模型开始（真实 Magpie 直调
// group/easy 时会走它；只有经父组规则进入共享模型时才被 Magpie 忽略）。
const schemes = [
  { slug: 'cheap', name: 'cheap', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'cheap' }] },
  { slug: 'smart', name: 'smart', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'smartest' }] },
  { slug: 'top', name: 'top', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'smartest' }] },
];
const routingData = {
  modelInfo: {
    'pa|am': { type: 'freePlan', price: 0.006, model: 'am', totalTokens: 1000, intelligence: 80, abilityRanks: { abilityIndex: 1 } },
    'pb|bm': { type: 'freePlan', price: 0.006, model: 'bm', totalTokens: 1000, intelligence: 60, abilityRanks: { abilityIndex: 5 } },
    'pc|cm': { type: 'free', price: 0, model: 'cm', totalTokens: 1000, intelligence: 50, abilityRanks: { abilityIndex: 9 } },
    'pd|dm': { type: 'freePlan', price: 0.006, model: 'dm', totalTokens: 1000, intelligence: 70, abilityRanks: { abilityIndex: 3 } },
  },
  pools: {}, providers: {}, schemes,
};
const preview = computeRoutePreview({ routingData, groups, schemes, groupId: 'easy', rows });
assert.deepEqual(preview.orders.cheap.map((i) => preview.models[i].placed), ['pc/cm', 'pb/bm'], 'child cheap 预览应从免费模型开始');
assert.equal(preview.orders.smart[0] === preview.orders.top[0], true);
assert.equal(preview.models[preview.orders.smart[0]].placed, 'pb/bm', 'smart/top 按能力排在共享子组自己的预览里同样生效');

console.log('rule target shadowing: parent order+rules use child reports shared models; direct child IR preview keeps cheap/smart/top order PASS');
