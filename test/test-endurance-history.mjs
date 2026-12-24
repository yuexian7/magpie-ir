import assert from "node:assert/strict";
import { collect, emptyIndex, perUnitFromRate, spendOf } from "../lib/endurance.mjs";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const OLD = "2026-11-01", TODAY = "2026-12-19";
const model = (id, rate = 1, extra = {}) => ({ id, apiId: id, name: id, rate, ...extra });
const cell = (tokens, reqs, credits = 0) => ({ in: tokens, out: 0, cr: 0, cw: 0, reqs, hitReqs: 0, credits, creditReqs: credits > 0 ? reqs : 0, last: NOW });
function context({ old = cell(1000, 10), oldKey = "p|a|vendor/old", current = cell(100, 101), rate = 2, cache, credits = { "p|a|Total": { days: { [OLD]: 10 } } }, models, picked = ["new"], accounts } = {}) {
  const ix = emptyIndex();
  if (old) ix.days[OLD] = { [oldKey]: old };
  if (current) ix.days[TODAY] = { "p|a|new": current };
  return { nowMs: NOW, ix, providersJson: { providers: [{ id: "p", models: picked }] },
    pluginProviders: [{ id: "p", accounts: accounts || [{ accountId: "a" }], models: models || [model("old", 1), model("new", rate)] }],
    quota: { "p/a": { quota: { windows: [{ name: "Total", balance: 100, unit: "积分" }] } } },
    creditsDaily: credits, quotaHistory: {}, estimateCache: cache, settings: {} };
}
const row = (data, account = "a") => data.rows.find(r => r.account === account);
const own = data => row(data).models.find(m => m.id === "new");

// 关闭模型历史日在 100 请求窗口外，目录 apiId/served 别名仍可追溯。
const result = collect(context());
assert.deepEqual(row(result).models.map(m => m.id), ["new"]);
assert.equal(own(result).perUnit, 50);
assert.equal(own(result).perUnitSource, "inferred");
assert.equal(own(result).perUnitFrom.id, "old");
assert.equal(own(result).perUnitFrom.historical, true);
assert.equal(own(result).perUnitFrom.source, "measured");
assert.equal(own(result).spend, 0);
assert.deepEqual(own(result).perUnitSample, { tokens: 1000, spend: 10, from: "old" });
assert.equal(own(result).confidence.reqs, 101);
assert.equal(row(result).totalSpend, 0);
assert.equal(row(result).totalTokens, 100);
assert.equal(result.estimates["p|a|new"].from.id, "old");

// 没有日账但旧模型完整逐请求 credits 仍可作为真实基准。
assert.equal(own(collect(context({ old: cell(1000, 10, 10), credits: {} }))).perUnit, 50);
// 多模型日账不能唯一归属，必须跳过，不得用倍率/token占比分摊。
const sharedCtx = context({ models: [model("old", 1), model("old-two", 1), model("new", 2)] });
sharedCtx.ix.days[OLD]["p|a|old-two"] = cell(1000, 10);
const shared = own(collect(sharedCtx));
assert.equal(shared.perUnit, 15000);
assert.equal(shared.perUnitSource, "approx");
assert.equal(shared.perUnitFrom, undefined);
// 当前模型直接样本永远不被历史基准覆盖。
const direct = own(collect(context({ current: cell(200, 101, 10) })));
assert.equal(direct.perUnit, 20);
assert.equal(direct.perUnitSource, "measured");
// 无倍率仍只走既有近似档，不假称推算；旧模型无倍率也不能作基准。
const unpriced = own(collect(context({ rate: 0 })));
assert.equal(unpriced.perUnitSource, "approx");
assert.equal(unpriced.perUnitFrom, undefined);
assert.equal(own(collect(context({ models: [model("old", 0), model("new", 2)] }))).perUnitSource, "approx");

// 禁止跨账号/供应商借样本和账本（即使当前账号完全没有请求）。
for (const oldKey of ["p|b|old", "other|a|old"]) {
  const m = own(collect(context({ oldKey, current: null })));
  assert.equal(m.perUnitSource, "approx");
  assert.equal(m.confidence.reqs, 0);
}
assert.equal(spendOf({ "p|b|Total": { days: { [OLD]: 9 } } }, "p", "a").size, 0);
assert.equal(spendOf({ "p|A|Total": { days: { [OLD]: 9 } }, "p|b|Total": { days: { [OLD]: 1 } } }, "p", "a").get("Total").get(OLD), 9);
assert.equal(own(collect(context({ credits: { "p|b|Total": { days: { [OLD]: 10 } } } }))).perUnitSource, "approx");

const identity = own(result);
const hit = (source = "measured", extra = {}) => ({ unit: identity.unit, type: identity.type, scope: identity.scope, quotaPool: identity.quotaPool, perUnit: 80, mix: 160, factor: 2, rate: 2, source, at: NOW - 1000, tokens: 80, spend: 1, ...extra });
// 自身实测缓存优先于旧模型倍率推算，且保留原始时间和来源。
const cached = own(collect(context({ cache: { models: { "p|a|new": hit() } } })));
assert.equal(cached.perUnit, 80);
assert.equal(cached.perUnitSource, "cached");
assert.equal(cached.perUnitCachedSource, "measured");
assert.deepEqual(cached.perUnitSample, { tokens: 80, spend: 1, from: "self", at: NOW - 1000 });
// 缓存保存/恢复 inferred 出处，不丢成实测。
const replay = collect(context({ old: null, current: null, credits: {}, cache: { models: result.estimates } }));
assert.equal(own(replay).perUnitSource, "cached");
assert.equal(own(replay).perUnitCachedSource, "inferred");
assert.deepEqual(own(replay).perUnitFrom, own(result).perUnitFrom);
assert.deepEqual(replay.estimates["p|a|new"].from, result.estimates["p|a|new"].from);
// 关闭模型有效实测缓存可用；过期/变倍率/推算缓存不能作基准。
for (const [extra, expected] of [[{}, "inferred"], [{ at: NOW - 31 * 86400000 }, "approx"], [{ rate: 99 }, "approx"], [{ source: "inferred" }, "approx"], [{ source: "approx" }, "approx"], [{ source: "manual" }, "approx"], [{ at: undefined }, "approx"]]) {
  const m = own(collect(context({ old: null, current: null, credits: {}, cache: { models: { "p|a|old": hit("measured", { rate: 1, ...extra }) } } })));
  assert.equal(m.perUnitSource, expected);
}
// 不把本轮推算结果或旧推算缓存继续作为换算基准。
for (const ref of [{ perUnitSource: "inferred" }, { perUnitSource: "cached", perUnitCachedSource: "inferred" }, { perUnitSource: "cached", perUnitCachedSource: "approx" }, { perUnitSource: "cached", perUnitCachedSource: "manual" }, { perUnitSource: "manual" }, { perUnitSource: "approx" }]) {
  assert.equal(perUnitFromRate([{ id: "old", perUnit: 100, rate: 1, type: "plan", scope: "general", ...ref }], { id: "new", rate: 2, type: "plan", scope: "general" }), null);
}
// 目录中的免费、决策、非文本模型不参与历史基准。
for (const extra of [{ free: true }, { decides: true }, { outputModalities: ["image"] }]) {
  assert.equal(own(collect(context({ models: [model("old", 1, extra), model("new", 2)] }))).perUnitSource, "approx");
}
// 缓存身份必须完整且与当前币种/计费/额度池相同，旧schema安全失效。
for (const change of [{ unit: undefined }, { unit: "USD" }, { type: "plan" }, { scope: "limited" }, { quotaPool: "other" }]) {
  const m = own(collect(context({ old: null, current: null, credits: {}, cache: { models: { "p|a|new": hit("measured", change) } } })));
  assert.equal(m.perUnitSource, "approx");
}
const crossCurrency = context({ current: null, credits: { "p|a|USD": { days: { [OLD]: 10 } } } });
crossCurrency.quota["p/a"].quota.windows = [{ name: "CNY balance", balance: 100, unit: "CNY" }];
assert.equal(own(collect(crossCurrency)).perUnitSource, "approx");
const usdCache = context({ old: null, current: null, credits: {}, cache: { models: { "p|a|new": hit("measured", { unit: "USD" }) } } });
usdCache.quota["p/a"].quota.windows = [{ name: "CNY balance", balance: 100, unit: "CNY" }];
assert.equal(own(collect(usdCache)).perUnitSource, "approx");
const ref = { id: "old", perUnit: 100, rate: 1, type: "paid", scope: "general", unit: "积分", quotaPool: "pool", perUnitSource: "measured", perUnitSample: { tokens: 100, spend: 1, from: "self" } };
const target = { id: "new", rate: 2, type: "paid", scope: "general", unit: "积分", quotaPool: "pool" };
assert.equal(perUnitFromRate([ref], target).perUnit, 50);
for (const change of [{ type: "plan" }, { scope: "limited" }, { unit: "USD" }, { quotaPool: "other" }]) assert.equal(perUnitFromRate([{ ...ref, ...change }], target), null);
for (const config of [{ typeOverrides: { "p|a|old": { type: "plan" } } }, { scopes: { "p|a|old": { scope: "limited" } } }]) {
  assert.equal(own(collect({ ...context(), ...config })).perUnitSource, "approx");
}
// 推算缓存的基准倍率或真实池配置变化也必须失效。
const changedBase = context({ old: null, current: null, credits: {}, cache: { models: result.estimates }, models: [model("old", 99), model("new", 2)] });
assert.equal(own(collect(changedBase)).perUnitSource, "approx");
const changedScope = { ...context({ old: null, current: null, credits: {}, cache: { models: result.estimates } }), scopes: { "p|a|old": { scope: "limited" } } };
assert.equal(own(collect(changedScope)).perUnitSource, "approx");
// 用第29天的真实缓存推算不延长它的30天寿命。
const originalAt = NOW - 29 * 86400000;
const derived = collect(context({ old: null, current: null, credits: {}, cache: { models: { "p|a|old": hit("measured", { rate: 1, at: originalAt }) } } }));
assert.equal(derived.estimates["p|a|new"].at, originalAt);
const expired = { ...context({ old: null, current: null, credits: {}, cache: { models: derived.estimates } }), nowMs: NOW + 2 * 86400000 };
assert.equal(own(collect(expired)).perUnitSource, "approx");
// 同scope但选中不同专属窗口也不能折算。
const scoped = context();
scoped.quota["p/a"].quota.windows.push({ name: "one", balance: 20, unit: "积分" }, { name: "two", balance: 20, unit: "积分" });
scoped.quota["p/a"].spans = [{}, { models: ["old", "new"] }, { models: ["old", "new"] }];
scoped.scopes = { "p|a|old": { scope: "limited", windows: ["w1"] }, "p|a|new": { scope: "limited", windows: ["w2"] } };
assert.equal(own(collect(scoped)).perUnitSource, "approx");
// 即使scope/window完全相同，主额度账本也不能冒充专属池扣费基准。
scoped.scopes["p|a|new"].windows = ["w1"];
assert.equal(own(collect(scoped)).perUnitSource, "approx");
console.log("endurance historical usage and billing identity regression passed");
