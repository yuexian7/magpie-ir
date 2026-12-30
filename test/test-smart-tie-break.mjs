import assert from 'node:assert/strict';
import { make } from '../routing-core.mjs';

// 回归：smart 的到期/续航排序在并列时不能退回成员表原顺序。
// 真实场景：通用组 routing=order 的意图规则选中子组 ir-all（smart）。Magpie
// 会保留子组的策略输出；如果 IR 在大量同周期免费模型并列时退回 pos 顺序，
// 整个 smart 子组看起来就像按成员名单逐项排队。
const D = 86_400_000, now = Date.now();
const base = {
  type: 'freePlan', expireAt: now + 2 * D, expireLeft: 48,
  expireTokens: 4000, totalTokens: 4000,
};
const info = (rank, account) => ({ ...base, account, abilityRanks: { abilityIndex: rank } });
const step = (billing, account, filter, sort) => ({ billing, account, filter, sort });

// input 顺序故意设为 [偏弱, 最弱, 最强, 中等]；同到期时间、同临期额度。
// 旧逻辑在 soonest/expiringEnduranceMost 并列时退回 pos，会先输出「偏弱」。
const infos = {
  weaker: info(35, 'a'),
  weak: info(45, 'b'),
  strong: info(10, 'c'),
  mid: info(25, 'd'),
};
const smart = make({
  pools: { 'group/ir-all': infos },
  providers: {},
  schemes: [{
    slug: 'smart', name: 'smart', enabled: true,
    steps: [
      step('any', 'dropWeak', 'expiring24h', 'soonest'),
      step('freePlanAndPlan', 'dropWeak', 'expiring3d', 'expiringEnduranceMost'),
      step('freePlanAndPlan', 'dropWeak', 'expiring7d', 'expiringEnduranceMost'),
      step('any', 'dropWeak', 'any', 'totalEnduranceMost'),
    ],
  }],
  groupLayout: {},
  groupAbilitySources: {},
});
const seats = [{ key: 'weaker' }, { key: 'weak' }, { key: 'strong' }, { key: 'mid' }];
assert.deepEqual(smart.smart('group/ir-all', seats), [2, 3, 0, 1], '同周期并列先强后弱，弱档仍垫底');
const seen = smart.smart.explain('group/ir-all', seats);
assert.deepEqual(seen.seq, [2, 3, 0, 1], '预览序列与真实下发一致');

// 换任意输入顺序，仍以强弱优先，不依赖成员表位置。
assert.deepEqual(smart.smart('group/ir-all', [seats[2], seats[3], seats[0], seats[1]]), [0, 1, 2, 3]);
assert.deepEqual(smart.smart('group/ir-all', [seats[1], seats[0], seats[3], seats[2]]), [3, 2, 1, 0]);

// 单条 totalEnduranceMost 并列：先强弱，能力也并列才保留原位置。
const endurance = make({
  pools: { 'group/tie': infos },
  providers: {},
  schemes: [{ slug: 'e', name: '续航', enabled: true, steps: [step('any', 'any', 'any', 'totalEnduranceMost')] }],
  groupLayout: {},
  groupAbilitySources: {},
});
assert.deepEqual(endurance.e('group/tie', [{ key: 'weaker' }, { key: 'strong' }, { key: 'mid' }]), [1, 2, 0]);
const same = {
  a: info(20, 'a'), b: info(20, 'b'), c: info(20, 'c'),
};
const tied = make({
  pools: { 'group/tie': same },
  providers: {},
  schemes: [{ slug: 'e', name: '续航', enabled: true, steps: [step('any', 'any', 'any', 'totalEnduranceMost')] }],
  groupLayout: {},
  groupAbilitySources: {},
});
assert.deepEqual(tied.e('group/tie', [{ key: 'a' }, { key: 'b' }, { key: 'c' }]), [0, 1, 2], '能力也并列时保持原顺序');

console.log('smart tie-break: stronger models win ties, preview matches dispatch, equal ranks stay stable');