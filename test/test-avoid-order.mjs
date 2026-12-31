import assert from 'node:assert/strict';
import { make, noteUsage, markAvoid } from '../routing-core.mjs';

const now = Date.now();
const info = (type, totalTokens) => ({ type, totalTokens, expireAt: now + 3600000, expireLeft: totalTokens, left: totalTokens, price: 0.01, rate: 1, releasedAt: now - 1000, abilityRanks: { abilityIndex: 10 } });
const DATA = {
  pools: { 'group/letters': {} },
  providers: {},
  groupLayout: { 'group/letters': [
    { t: 'm', p: 'p', m: 'm1', n: 1 },
    { t: 'm', p: 'p', m: 'm2', n: 1 },
    { t: 'm', p: 'q', m: 'm3', n: 1 },
  ] },
  modelInfo: { 'p|m1': info('freePlan', 500), 'p|m2': info('freePlan', 100), 'q|m3': info('freePlan', 300) },
  schemes: [
    { slug: 'rank', enabled: true, steps: [{ billing: 'any', account: 'dropWeak', filter: 'any', sort: 'totalEnduranceMost' }] },
    { slug: 'listed', enabled: true, steps: [{ billing: 'any', account: 'any', filter: 'any', sort: 'order' }] },
  ],
};
const seats = [{ key: 'p' }, { key: 'p' }, { key: 'q' }];
const plain = make(DATA);
assert.deepEqual(plain.rank('group/letters', seats), [0, 2, 1], 'normal seats keep the IR metric order');
assert.deepEqual(plain.listed('group/letters', seats), [0, 1, 2], 'ordinary seats preserved');

// A sleeping seat is always deferred; all other seats retain the IR order.
const resting = make(DATA);
assert.deepEqual(resting.rank('group/letters', [{ key: 'p', resting: true }, { key: 'p' }, { key: 'q' }]), [2, 1, 0], 'resting seat deferred after metric order');
assert.deepEqual(resting.listed('group/letters', [{ key: 'p', resting: true }, { key: 'p' }, { key: 'q' }]), [1, 2, 0], 'resting seat deferred in listed strategy');

// Persisted model-level avoidance affects only that model, not its same-provider sibling.
assert.deepEqual(make({ ...DATA, avoid: { 'p|m1': now + 3600000 } }).rank('group/letters', seats), [2, 1, 0], 'model-level avoidance keeps metric order for other seats');
assert.deepEqual(make({ ...DATA, avoid: { 'p': now + 3600000 } }).rank('group/letters', seats), [2, 0, 1], 'provider avoidance defers all p seats');

// Runtime 403 note writes model avoidance into the same strategy runtime.
const runtime = make(DATA);
noteUsage({ provider: 'p', model: 'm1', status: 403, err_type: '40302' });
assert.deepEqual(runtime.rank('group/letters', seats), [2, 1, 0], '403-avoided model is deferred');
markAvoid('q', 3600000);
assert.deepEqual(runtime.rank('group/letters', seats), [1, 0, 2], 'provider avoid is not inverted');

// A child route group is never promoted ahead of direct models, even when a
// direct model is resting or avoided. Direct models retain their IR order.
const nested = make({
  pools: { 'group/nested': {} },
  providers: {},
  groupLayout: { 'group/nested': [
    { t: 'm', p: 'p', m: 'm1', n: 1 },
    { t: 'g', ps: ['r', 's'] },
    { t: 'm', p: 'q', m: 'm3', n: 1 },
  ] },
  modelInfo: { 'p|m1': info('freePlan', 100), 'q|m3': info('freePlan', 500) },
  avoid: { 'p|m1': now + 3600000, 'q|m3': now + 3600000 },
  schemes: [{ slug: 'rank', enabled: true, steps: [{ billing: 'any', account: 'dropWeak', filter: 'any', sort: 'totalEnduranceMost' }] }],
});
assert.deepEqual(nested.rank('group/nested', [{ key: 'p' }, { key: 'r' }, { key: 'q' }]), [0, 2, 1], 'avoided direct models stay ahead of nested group in IR order');

console.log('IR avoidance and order regression PASS');
