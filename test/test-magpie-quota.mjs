// magpie 额度估算新口径：全量日期、按天平均、样本字段、开关与缓存安全失效。
import assert from "node:assert/strict";
import { collect, emptyIndex, attribute, perUnitFromRate } from "../lib/endurance.mjs";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const D1 = "2026-12-17", D2 = "2026-12-18", D3 = "2026-12-19";
const cell = (over = {}) => ({ in: 0, out: 0, cr: 0, cw: 0, reqs: 0, hitReqs: 0, credits: 0, creditReqs: 0, last: NOW, ...over });
const quotaWindow = (over = {}) => ({ name: "通用", limit: 1000, amount: 0, display: "1000 积分", ...over });
const model = (id, rate = 1, over = {}) => ({ id, apiId: id, name: id, rate, ...over });
function makeCtx({ models = [model("m")], picked, days, credits, ...over } = {}) {
  const ix = emptyIndex();
  if (days) Object.assign(ix.days, days);
  return {
    nowMs: NOW, ix,
    providersJson: { providers: [{ id: "p", models: picked || models.map((m) => m.id) }] },
    pluginProviders: [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models }],
    quota: { "p/a": { quota: { plan: "订阅", windows: [quotaWindow()] } } },
    quotaHistory: {}, creditsDaily: credits ? { "p|a|通用": { days: credits } } : {},
    settings: {}, typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {},
    ...over,
  };
}
const rowOf = (data) => data.rows[0];
const modelOf = (data, id = "m") => rowOf(data).models.find((m) => m.id === id);

// 1) 没有 5 次门槛：1 条请求 + 当天唯一模型 + 当天有额度消耗，就能算出实测值。
{
  const data = collect(makeCtx({ days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }) } }, credits: { [D3]: 10 } }));
  const m = modelOf(data);
  assert.equal(m.perUnit, 10);
  assert.equal(m.perUnitSource, "measured");
  assert.equal(m.perUnitFinalSource, "measured");
  assert.deepEqual(m.perUnitSample, { tokens: 100, spend: 10, from: "self" });
  assert.equal(m.confidence.reqs, 1);
  assert.equal(m.confidence.level, "good");
  assert.equal(m.tokens, 100);
  assert.equal(m.spend, 10);
  assert.equal(rowOf(data).totalTokens, 100);
  assert.equal(rowOf(data).totalSpend, 10);
  assert.equal(rowOf(data).reqs, 1);
  assert.equal(Object.hasOwn(data, "reqCap"), false);
  assert.equal(Object.hasOwn(data, "minReq"), false);
}

// 2) 按天平均：两天比值 10 与 25 取算术平均 17.5，而不是总量比 600/30=20。
{
  const days = new Map([
    [D1, new Map([["m", cell({ reqs: 1, in: 100 })]])],
    [D2, new Map([["m", cell({ reqs: 1, in: 500 })]])],
  ]);
  const attr = attribute({ days, spend: new Map([[D1, 10], [D2, 20]]), inWindow: () => true }).get("m");
  assert.equal(attr.perUnit, 17.5);
  assert.equal(attr.perUnitBasis, "daily");
  assert.equal(attr.sampleTokens, 600);
  assert.equal(attr.sampleSpend, 30);
  const m = modelOf(collect(makeCtx({ days: { [D1]: { "p|a|m": cell({ reqs: 1, in: 100 }) }, [D2]: { "p|a|m": cell({ reqs: 1, in: 500 }) } }, credits: { [D1]: 10, [D2]: 20 } })));
  assert.equal(m.perUnit, 17.5);
  assert.equal(m.perUnitSource, "measured");
  assert.deepEqual(m.perUnitSample, { tokens: 600, spend: 30, from: "self" });
}

// 3) 逐请求自带 credits 仍最优先，保持旧口径（总 token / 总 credits）。
{
  const data = collect(makeCtx({
    days: {
      [D1]: { "p|a|m": cell({ reqs: 1, in: 100, credits: 10, creditReqs: 1 }) },
      [D2]: { "p|a|m": cell({ reqs: 1, in: 500, credits: 20, creditReqs: 1 }) },
    },
    credits: { [D1]: 10, [D2]: 20 },
  }));
  const m = modelOf(data);
  assert.equal(m.perUnit, 20);
  assert.equal(m.perUnitSource, "measured");
  assert.deepEqual(m.perUnitSample, { tokens: 600, spend: 30, from: "self" });
}

// 4) 当天有多个模型消耗时无法唯一归属，整天跳过。
{
  const data = collect(makeCtx({
    models: [model("m", 1), model("n", 2)],
    days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }), "p|a|n": cell({ reqs: 1, in: 300 }) } },
    credits: { [D3]: 10 },
  }));
  for (const id of ["m", "n"]) {
    const m = modelOf(data, id);
    assert.equal(m.perUnitSource, "approx");
    assert.equal(m.perUnitSample, null);
    assert.equal(m.spend, 0);
  }
  assert.equal(modelOf(data, "m").tokens, 100);
  assert.equal(modelOf(data, "n").tokens, 300);
  assert.equal(rowOf(data).totalTokens, 400);
  assert.equal(rowOf(data).totalSpend, 0);
}

// 5) 决策模型排除在「当天唯一模型」判断之外。
{
  const data = collect(makeCtx({
    models: [model("m", 1), model("d", 1, { decides: true })],
    picked: ["m", "d"],
    days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }), "p|a|d": cell({ reqs: 1, in: 500 }) } },
    credits: { [D3]: 10 },
  }));
  assert.deepEqual(rowOf(data).models.map((m) => m.id), ["m"]);
  const m = modelOf(data);
  assert.equal(m.perUnit, 10);
  assert.equal(m.perUnitSource, "measured");
  assert.equal(rowOf(data).totalTokens, 100);
}

// 6) 额度单位是 token 也不再强制 1：无样本时走手动/近似，有样本时按样本。
{
  const tokenQuota = { "p/a": { quota: { windows: [{ name: "token 额度", limit: 100, amount: 0, unit: "tokens", display: "100 tokens" }] } } };
  const manual = modelOf(collect(makeCtx({ quota: tokenQuota, perUnitDefaults: { "p|a": 100 } })));
  assert.equal(manual.perUnit, 100);
  assert.equal(manual.perUnitSource, "manual");
  assert.equal(manual.perUnitFinalSource, "manual");
  assert.equal(manual.perUnitSample, null);
  assert.equal(manual.totalTokens, 10000);
  const measured = modelOf(collect(makeCtx({ quota: tokenQuota, days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 1000, credits: 10, creditReqs: 1 }) } } })));
  assert.equal(measured.perUnit, 100);
  assert.equal(measured.perUnitSource, "measured");
  assert.equal(measured.perUnitFinalSource, "measured");
  assert.deepEqual(measured.perUnitSample, { tokens: 1000, spend: 10, from: "self" });
  assert.equal(measured.totalTokens, 10000);
  const approx = modelOf(collect(makeCtx({ quota: tokenQuota })));
  assert.equal(approx.perUnit, 30000);
  assert.equal(approx.perUnitSource, "approx");
  assert.equal(approx.perUnitFinalSource, "approx");
  assert.equal(approx.perUnitSample, null);
}

// 7) 倍率推算用基准模型自己的真实样本；inferred 的 perUnitSample 不伪造本模型用量。
const twoModels = [model("a", 1), model("b", 2)];
const first = collect(makeCtx({
  models: twoModels,
  days: { [D3]: { "p|a|a": cell({ reqs: 1, in: 100 }) } },
  credits: { [D3]: 10 },
}));
{
  const a = modelOf(first, "a"), b = modelOf(first, "b");
  assert.equal(a.perUnit, 10);
  assert.equal(a.perUnitSource, "measured");
  assert.equal(b.perUnit, 5);
  assert.equal(b.perUnitSource, "inferred");
  assert.equal(b.perUnitFinalSource, "inferred");
  assert.deepEqual(b.perUnitSample, { tokens: 100, spend: 10, from: "a" });
  assert.equal(b.perUnitFrom.tokens, 100);
  assert.equal(b.perUnitFrom.spend, 10);
  assert.equal(b.tokens, 0);
  assert.equal(b.spend, 0);
  assert.equal(rowOf(first).totalTokens, 100);
  assert.equal(rowOf(first).totalSpend, 10);
  for (const key of ["p|a|a", "p|a|b"]) {
    assert.ok(first.estimates[key].tokens > 0);
    assert.ok(first.estimates[key].spend > 0);
  }
}

// 8) 估算缓存带样本；cached 优先于倍率推算，且沿用样本与出处。
{
  const replay = collect(makeCtx({ models: twoModels, estimateCache: { models: first.estimates }, perUnitDefaults: { "p|a": 100 } }));
  const a = modelOf(replay, "a"), b = modelOf(replay, "b");
  assert.equal(a.perUnitSource, "cached");
  assert.equal(a.perUnit, 10);
  assert.deepEqual(a.perUnitSample, { tokens: 100, spend: 10, from: "self", at: NOW });
  assert.equal(b.perUnitSource, "cached");
  assert.equal(b.perUnitCachedSource, "inferred");
  assert.equal(b.perUnit, 5);
  assert.deepEqual(b.perUnitSample, { tokens: 100, spend: 10, from: "a", at: NOW });
}

// 9) 旧缓存缺 tokens/spend 时安全失效，不能以「无样本非近似值」出现。
{
  const legacy = { models: {} };
  for (const [key, value] of Object.entries(first.estimates)) {
    const copy = { ...value }; delete copy.tokens; delete copy.spend; legacy.models[key] = copy;
  }
  const data = collect(makeCtx({ models: twoModels, estimateCache: legacy, perUnitDefaults: { "p|a": 100 } }));
  for (const id of ["a", "b"]) {
    const m = modelOf(data, id);
    assert.equal(m.perUnitSource, "manual");
    assert.equal(m.perUnitFinalSource, "manual");
    assert.equal(m.perUnitSample, null);
  }
  const partial = { models: { "p|a|a": { ...first.estimates["p|a|a"], spend: undefined } } };
  const p = modelOf(collect(makeCtx({ models: [model("a")], estimateCache: partial })), "a");
  assert.equal(p.perUnitSource, "approx");
  assert.equal(p.perUnitSample, null);
}

// 10) IR 自动记录只在 magpie 无值且开关都打开时兜底，样本来自 ir，不重复计入行汇总。
const irSample = { provider: "p", account: "a", window: "通用", unit: "积分", pool: "w0", model: "m", tokens: 500, credits: 20, at: NOW - 1000, source: "ir-record" };
{
  const data = collect(makeCtx({ irQuotaRecord: true, irQuotaSamples: [irSample], perUnitDefaults: { "p|a": 100 } }));
  const m = modelOf(data);
  assert.equal(m.perUnit, 25);
  assert.equal(m.perUnitSource, "ir");
  assert.equal(m.perUnitFinalSource, "ir");
  assert.deepEqual(m.perUnitSample, { tokens: 500, spend: 20, from: "ir", at: NOW - 1000 });
  assert.equal(m.tokens, 0);
  assert.equal(m.spend, 0);
  assert.equal(m.totalTokens, 25000);
  assert.equal(rowOf(data).totalTokens, 0);
  assert.equal(rowOf(data).totalSpend, 0);
  assert.equal(rowOf(data).reqs, 0);
}
{
  const data = collect(makeCtx({
    irQuotaRecord: true, irQuotaSamples: [irSample],
    days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }) } }, credits: { [D3]: 10 },
  }));
  const m = modelOf(data);
  assert.equal(m.perUnit, 10);
  assert.equal(m.perUnitSource, "measured");
  assert.deepEqual(m.perUnitSample, { tokens: 100, spend: 10, from: "self" });
}
{
  const off = modelOf(collect(makeCtx({ irQuotaSamples: [irSample], perUnitDefaults: { "p|a": 100 } })));
  assert.equal(off.perUnitSource, "manual");
  assert.equal(off.perUnitSample, null);
  const off2 = modelOf(collect(makeCtx({ irQuotaRecord: false, irQuotaSamples: [irSample], perUnitDefaults: { "p|a": 100 } })));
  assert.equal(off2.perUnitSource, "manual");
  const old = modelOf(collect(makeCtx({ irQuotaRecord: true, irQuotaRecordMonths: 3, irQuotaSamples: [{ ...irSample, at: NOW - 100 * 86400000 }], perUnitDefaults: { "p|a": 100 } })));
  assert.equal(old.perUnitSource, "manual");
  assert.equal(old.perUnitSample, null);
}

// 11) magpieQuotaRead=false：不读 usage/额度样本/缓存/IR，perUnit 只来自 manual/approx。
{
  const resetQuota = { "p/a": { quota: { plan: "订阅", readAt: new Date(NOW).toISOString(), windows: [quotaWindow({ resetSecs: 3600 })] } } };
  const withRead = collect(makeCtx({ quota: resetQuota, days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }) } }, credits: { [D3]: 10 }, perUnitDefaults: { "p|a": 100 } }));
  const data = collect(makeCtx({ quota: resetQuota, magpieQuotaRead: false, irQuotaRecord: true, irQuotaSamples: [irSample],
    days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }) } }, credits: { [D3]: 10 }, perUnitDefaults: { "p|a": 100 }, estimateCache: { models: first.estimates } }));
  const m = modelOf(data);
  assert.equal(m.perUnit, 100);
  assert.equal(m.perUnitSource, "manual");
  assert.equal(m.perUnitFinalSource, "manual");
  assert.equal(m.perUnitSample, null);
  assert.equal(m.tokens, 0);
  assert.equal(m.spend, 0);
  assert.equal(m.confidence.reqs, 0);
  assert.equal(rowOf(data).totalTokens, 0);
  assert.equal(rowOf(data).totalSpend, 0);
  assert.equal(rowOf(data).reqs, 0);
  assert.equal(rowOf(data).fromDay, null);
  assert.equal(rowOf(data).toDay, null);
  assert.equal(m.quotaLeft, modelOf(withRead).quotaLeft);
  assert.equal(m.rate, modelOf(withRead).rate);
  assert.equal(m.unit, modelOf(withRead).unit);
  assert.ok(m.expiringAt != null);
  assert.equal(m.expiringAt, modelOf(withRead).expiringAt);
  const approx = modelOf(collect(makeCtx({ magpieQuotaRead: false, days: { [D3]: { "p|a|m": cell({ reqs: 1, in: 100 }) } }, credits: { [D3]: 10 } })));
  assert.equal(approx.perUnit, 30000);
  assert.equal(approx.perUnitSource, "approx");
  assert.equal(approx.perUnitSample, null);
}

// 12) 倍率推算的基准必须有真实样本。
{
  const base = { id: "x", perUnit: 100, rate: 1, type: "plan", scope: "general", unit: "积分", quotaPool: "p", perUnitSource: "measured" };
  assert.equal(perUnitFromRate([base], { id: "y", rate: 2, type: "plan", scope: "general", unit: "积分", quotaPool: "p" }), null);
}

console.log("magpie quota daily average, samples, cache and switches PASS");
