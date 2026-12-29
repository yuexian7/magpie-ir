import assert from 'node:assert/strict';
import { buildPools } from '../lib/host-pools.mjs';
import { make } from '../routing-core.mjs';

const now = Date.now();
const row = (providerId, id, totalTokens, extra = {}) => ({
  providerId,
  account: providerId,
  totalLeft: totalTokens,
  models: [{ id, apiId: id, type: 'freePlan', totalTokens, expireAt: now + 86400000, ...extra }],
});
const rows = [row('p', 'pm', 100), row('q', 'qm', 200), row('r', 'rm', 300), row('s', 'sm', 400), row('t', 'tm', 500)];
const config = {
  providers: [
    { id: 'p', models: ['pm'] }, { id: 'q', models: ['qm'] }, { id: 'r', models: ['rm'] },
    { id: 's', models: ['sm'] }, { id: 't', models: ['tm'] },
  ],
  groups: [
    { id: 'outer', name: 'Outer', routing: 'ir/smart', members: ['p/pm', 'group/child', 'q/qm'] },
    { id: 'child', name: 'Child', routing: 'ir/smart', members: ['r/rm', 'group/grand', 's/sm'] },
    { id: 'grand', name: 'Grand', routing: 'ir/top', members: ['t/tm'] },
    { id: 'only-children', name: 'Only children', routing: 'ir/smart', members: ['group/child', 'group/grand'] },
  ],
};

const built = buildPools(config, rows);
assert.deepEqual(Object.keys(built.pools['group/outer']).sort(), ['p', 'q'], '父组池只放直接模型，子组不能借父组指标插队');
assert.deepEqual(Object.keys(built.pools['group/child']).sort(), ['r', 's']);
assert.deepEqual(built.groupLayout['group/outer'], [
  { t: 'm', p: 'p', m: 'pm', n: 1 },
  { t: 'g', ps: ['r', 't', 's'] },
  { t: 'm', p: 'q', m: 'qm', n: 1 },
]);
assert.deepEqual(built.groupLayout['group/child'], [
  { t: 'm', p: 'r', m: 'rm', n: 1 },
  { t: 'g', ps: ['t'] },
  { t: 'm', p: 's', m: 'sm', n: 1 },
]);
assert.equal(built.groupLayout['group/only-children'][0].t, 'g');

const infos = {
  p: { type: 'freePlan', totalTokens: 100, abilityRanks: { abilityIndex: 5 }, releasedAt: now - 5000 },
  q: { type: 'freePlan', totalTokens: 200, abilityRanks: { abilityIndex: 3 }, releasedAt: now - 1000 },
  r: { type: 'freePlan', totalTokens: 300, abilityRanks: { abilityIndex: 1 }, releasedAt: now },
  s: { type: 'freePlan', totalTokens: 400, abilityRanks: { abilityIndex: 2 }, releasedAt: now - 2000 },
  t: { type: 'freePlan', totalTokens: 500, abilityRanks: { abilityIndex: 4 }, releasedAt: now - 3000 },
};
const schemes = [
  { slug: 'order', name: 'order', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'order' }] },
  { slug: 'smart', name: 'smart', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'smartest' }] },
];
const strategies = make({
  pools: built.pools,
  providers: built.provs,
  schemes,
  groupLayout: built.groupLayout,
  groupAbilitySources: {},
});

// 父组：p、q 是直接模型，child 的整体座位是 r。无论 q 比 p 聪明、r 又最强，
// 直接模型都必须排在子组之前；子组内部自己的 IR 顺序由 Magpie 再问一次。
assert.deepEqual(strategies.order('group/outer', [{ key: 'p' }, { key: 'r' }, { key: 'q' }]), [0, 2, 1]);
assert.deepEqual(strategies.smart('group/outer', [{ key: 'p' }, { key: 'r' }, { key: 'q' }]), [0, 2, 1]);
assert.deepEqual(strategies.smart.explain('group/outer', [{ key: 'p' }, { key: 'r' }, { key: 'q' }]).seq, [0, 2, 1]);

// 父组全是子组时没有直接模型可排，保持 Magpie 列出的子组顺序；各子组内部仍按自己的 IR 排。
const only = strategies.smart('group/only-children', [{ key: 'r' }, { key: 't' }]);
assert.deepEqual(only, [0, 1]);

// 子组里的孙组也必须排在子组自己的直接模型之后。
assert.deepEqual(strategies.smart('group/child', [{ key: 'r' }, { key: 't' }, { key: 's' }]), [0, 2, 1]);

// 直接模型和子组碰巧来自同一供应商时，不能把直接模型的座位误移走。
const same = make({
  pools: { 'group/same': { p: infos.p, q: infos.q } },
  providers: { p: infos.p, q: infos.q },
  schemes,
  groupLayout: { 'group/same': [{ t: 'm', p: 'p', n: 1 }, { t: 'g', ps: ['p'] }, { t: 'm', p: 'q', n: 1 }] },
});
assert.deepEqual(same.order('group/same', [{ key: 'p' }, { key: 'p' }, { key: 'q' }]), [0, 2, 1]);

console.log('nested group routing: parent pool excludes children, direct models first, child and grandchild groups deferred, same-provider seats preserved PASS');
