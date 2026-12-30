import assert from 'node:assert/strict';
import { buildPools } from '../lib/host-pools.mjs';
import { computeRoutePreview } from '../lib/route-preview.mjs';
import { make } from '../routing-core.mjs';

// 回归：运行时 smart 必须按「成员模型」排序，而不是按供应商代表模型的指标
// 让同供应商的多个模型并列后回退成成员表顺序。Magpie 交给策略的 seat 只带
// 供应商/账号 rest key，没有模型名；组布局记录了成员的顺序与账号展开数。
const now = Date.now();
const step = (billing, account, filter, sort) => ({ billing, account, filter, sort });
const schemes = [{ slug: 'smart', name: 'smart', enabled: true, steps: [step('any', 'any', 'any', 'smartest')] }];
const rowFor = (providerId, account, totalLeft, smartRank, buddyRank) => ({
  providerId, account, totalLeft,
  models: [
    { id: 'smart', apiId: 'smart', type: 'freePlan', totalTokens: 100, abilityRanks: { abilityIndex: smartRank } },
    { id: 'buddy', apiId: 'buddy', type: 'freePlan', totalTokens: 500, abilityRanks: { abilityIndex: buddyRank } },
  ],
});
const providers = [{ id: 'p', models: ['smart', 'buddy'] }];

// Case A：非代表模型更弱。旧的供应商级信息让两个 seat 都拿到代表 buddy
// （capacity 500）的指标，并列后按成员表顺序先排 smart；逐模型排序应让 buddy 在前。
const rowsA = [rowFor('p', 'a1', 500, 60, 30)];
const group = { id: 'g', name: 'G', routing: 'ir/smart', members: ['p/smart', 'p/buddy'], placed: ['p/buddy', 'p/smart'] };
const builtA = buildPools({ providers, groups: [group] }, rowsA);
assert.deepEqual(builtA.groupLayout['group/g'].map(e => [e.m, e.n]), [['smart', 1], ['buddy', 1]], '运行时布局按成员表顺序，placed 只用于显示');
const dataA = {
  pools: builtA.pools, providers: builtA.provs, modelInfo: builtA.modelInfo,
  groupLayout: builtA.groupLayout, schemes, avoid: {}, groupAbilitySources: {},
};
const seatsA = [{ key: 'p' }, { key: 'p' }];
const stratA = make(dataA);
// 输出以 seat 下标表示：seat 0 = smart，seat 1 = buddy。
assert.deepEqual(stratA.smart('group/g', seatsA), [1, 0], '运行时按逐模型能力排序：buddy 先于 smart，不退回 seat 顺序');

// 组带 match 时，magpie 的 withMatches 会用 placedIn(members+matched, placed) 重排；
// 运行时布局必须跟它一致，不能一律忽略 placed。
const builtMatch = buildPools({ providers, groups: [
  { id: 'm', name: 'M', routing: 'ir/smart', members: ['p/smart'], match: ['p/*'], placed: ['p/buddy', 'p/smart'] },
] }, rowsA);
assert.deepEqual(builtMatch.groupLayout['group/m'].map(e => e.m), ['buddy', 'smart'], '有 match 的组按 placedIn 顺序');

// Case B：非代表模型更强，且只有它的模型级避让生效。旧的避让匹配用代表
// 模型名，p|smart 永远匹配不上；逐模型 seat 映射后它应被排到队尾。
const rowsB = [rowFor('p', 'a1', 500, 5, 30)];
const builtB = buildPools({ providers, groups: [group] }, rowsB);
const dataB = {
  pools: builtB.pools, providers: builtB.provs, modelInfo: builtB.modelInfo,
  groupLayout: builtB.groupLayout, schemes, avoid: { 'p|smart': now + 3600000 }, groupAbilitySources: {},
};
const stratB = make(dataB);
assert.deepEqual(stratB.smart('group/g', seatsA), [1, 0], '模型级避让按真实模型名匹配，非代表模型也被排到队尾');

// 同一服务器模型多个账号：n 是账号展开数，seat 数 = sum(n)。
// 成员顺序 [smart, buddy]，每个成员各 2 个账号 → seat 顺序 [smart,smart,buddy,buddy]。
const rowsB2 = [rowFor('p', 'a1', 500, 5, 30), rowFor('p', 'a2', 500, 5, 30)];
const builtB2 = buildPools({ providers, groups: [group] }, rowsB2);
assert.deepEqual(builtB2.groupLayout['group/g'].map(e => [e.m, e.n]), [['smart', 2], ['buddy', 2]]);
const stratB2 = make({ ...dataB, pools: builtB2.pools, providers: builtB2.provs, modelInfo: builtB2.modelInfo, groupLayout: builtB2.groupLayout, avoid: {} });
assert.deepEqual(stratB2.smart('group/g', [{ key: 'p' }, { key: 'p' }, { key: 'p' }, { key: 'p' }]), [0, 1, 2, 3], '账号展开后同一模型的 seat 相邻且先于更弱模型');

// 预览与运行时现在使用同一份逐模型信息：Case A 的预览模型顺序（buddy, smart）
// 必须与运行时实际派发顺序一致，而不是像修复前那样给出完全不同的名单。
const categories = computeRoutePreview({
  routingData: { ...dataA, pools: builtA.pools, schemes },
  groups: [group], schemes, groupId: 'g', rows: rowsA,
});
const previewNames = categories.orders.smart.map(i => categories.models[i].placed);
assert.deepEqual(previewNames, ['p/buddy', 'p/smart'], '预览排序与运行时一致');

console.log('runtime model seats: per-model ranking, model-level avoid, account expansion and preview agree PASS');
