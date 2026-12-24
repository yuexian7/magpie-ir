// v0.8.0 额度核心回归：等额模糊比例、方向反转、默认选额度、按量付费换算率、
// 最快过期必须覆盖全部额度的全部未来事件。
//
// 只用 lib/ 里的纯函数与 collect，不碰页面和宿主。
import { parseQuotaWindow } from "../lib/quota-parse.mjs";
import {
  windowsOf, quotaChoices, pickQuota, collect, emptyIndex, APPROX_DEFAULT,
} from "../lib/endurance.mjs";

let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
function ok(name, v) {
  if (v) pass++;
  else { fail++; console.log("FAIL", name); }
}
function near(name, got, want, tol = 1e-6) {
  const good = typeof got === "number" && Math.abs(got - want) <= tol;
  if (good) pass++;
  else { fail++; console.log("FAIL", name, "got", got, "want", want); }
}

const HOUR = 3600_000;
const DAY = 86400_000;
const NOW = Date.parse("2026-12-02T12:00:00Z");
const READ_AT = new Date(NOW).toISOString();
const parse = (w, opts = {}) => parseQuotaWindow(w, { nowMs: NOW, readAt: READ_AT, ...opts });

// ── 1. 等额模糊比例：200/200 保留两份读法 ─────────────────────────────
{
  const p = parse({ name: "Credits", display: "200 / 200", unit: "积分" });
  ok("200/200 被标成等额模糊比例", !!p.ambiguousRatio);
  eq("模糊比例保留原文", p.ambiguousRatio.raw, "200 / 200");
  eq("模糊比例默认按已用兜底", p.ambiguousRatio.defaultBasis, "used");
  eq("模糊比例导出两份读法：剩余", [p.ambiguousRatio.leftIfRemaining, p.ambiguousRatio.usedIfRemaining], [200, 0]);
  eq("模糊比例导出两份读法：已用", [p.ambiguousRatio.leftIfConsumed, p.ambiguousRatio.usedIfConsumed], [0, 200]);
  eq("默认读数仍是已用兜底", [p.left, p.used, p.total], [0, 200, 200]);
  ok("hovered 也带模糊元数据", !!p.hovered.ambiguousRatio && p.hovered.ratio === true);
}

// 有结构化数字（limit/amount/used/balance）就是证据，不算模糊，不能误判。
{
  const byAmount = parse({ name: "Credits", display: "200 / 200", amount: 200, limit: 200 });
  ok("amount/limit 推出 100% 时不标模糊", byAmount.ambiguousRatio == null);
  eq("amount/limit 按已用读", [byAmount.left, byAmount.used], [0, 200]);

  const byPct = parse({ name: "Credits", display: "200 / 200", used: 100 });
  ok("used 百分比推出 100% 时不标模糊", byPct.ambiguousRatio == null);

  const byBalance = parse({ name: "Credits", display: "200 / 200", balance: 200 });
  ok("显式 balance 时不标模糊", byBalance.ambiguousRatio == null);
  eq("显式 balance 按剩余读", [byBalance.left, byBalance.used], [200, 0]);

  ok("显式「剩余」方向不标模糊", parse({ name: "Credits", display: "剩 200 / 200" }).ambiguousRatio == null);
  ok("显式「已用」方向不标模糊", parse({ name: "Credits", display: "已用 200 / 200" }).ambiguousRatio == null);
  ok("非等额无方向比例不标模糊", parse({ name: "Credits", display: "400 / 500" }).ambiguousRatio == null);
}

// ratioBasis / flipRatio 只互换 left/used，total 不变，事件金额跟着走。
{
  const left = parse({ name: "Credits", display: "200 / 200", unit: "积分" }, { ratioBasis: "left" });
  eq("ratioBasis=left 换方向", [left.left, left.used, left.total], [200, 0, 200]);
  eq("ratioBasis=left 保留模糊元数据与所选基准", [!!left.ambiguousRatio, left.ambiguousRatio.basis], [true, "left"]);

  const flipped = parse({ name: "Credits", display: "剩 100 / 500", amount: 400, limit: 500, unit: "积分" }, { flipRatio: true });
  eq("flipRatio 互换 left/used", [flipped.left, flipped.used, flipped.total], [400, 100, 500]);
  ok("flipRatio 记下已反转", flipped.flipped === true);

  const ev = parse({ name: "Credits", display: "200 / 200 · 2小时后重置", unit: "积分" }, { ratioBasis: "left" });
  const evDefault = parse({ name: "Credits", display: "200 / 200 · 2小时后重置", unit: "积分" });
  near("按剩余读时重置事件报 200", ev.events[0]?.amount, 200);
  near("按已用兜底时重置事件报 0", evDefault.events[0]?.amount, 0);
}

// ── 2. 账号级自动消歧 + ctx.quotaFlips ────────────────────────────────
const entryWithSibling = {
  quota: {
    readAt: READ_AT,
    windows: [
      { name: "等额", display: "200 / 200", unit: "积分" },
      { name: "Total", display: "800 / 1000", amount: 800, limit: 1000, unit: "积分" },
    ],
  },
};
const entryAlone = {
  quota: { readAt: READ_AT, windows: [{ name: "等额", display: "200 / 200", unit: "积分" }] },
};
const opts = { providerId: "p", accountId: "a" };

{
  const ws = windowsOf(entryWithSibling, NOW, opts);
  const amb = ws.find((w) => w.name === "等额");
  eq("同账号有非满额度时按「剩余/总量」读", [amb.left, amb.used, amb.total], [200, 0, 200]);
  eq("导出自动反转状态", [amb.flipActive, amb.quotaFlip.reversed, amb.quotaFlip.reason], [false, true, "auto"]);
  eq("反转状态的自动基准", amb.quotaFlip.autoBasis, "left");

  const alone = windowsOf(entryAlone, NOW, opts).find((w) => w.name === "等额");
  eq("没有非满额度时维持已用兜底", [alone.left, alone.used], [0, 200]);
  eq("兜底时不标反转", [alone.quotaFlip.reversed, alone.quotaFlip.reason], [false, null]);

  const compat = windowsOf(entryWithSibling, NOW);
  eq("不传 opts 仍能解析（向后兼容）", compat.map((w) => w.name), ["等额", "Total"]);
}

{
  const flipWithSibling = windowsOf(entryWithSibling, NOW, { ...opts, quotaFlips: { "p|a|w0": true } });
  const amb = flipWithSibling.find((w) => w.name === "等额");
  eq("quotaFlips 真值时反转（有非满额度 → 已用）", [amb.left, amb.used], [0, 200]);
  eq("手动反转状态", [amb.flipActive, amb.flipReason, amb.quotaFlip.basisSource], [true, "manual", "manual"]);

  const flipAlone = windowsOf(entryAlone, NOW, { ...opts, quotaFlips: { "p|a|w0": true } });
  eq("quotaFlips 真值时反转（无证据 → 剩余）", [flipAlone[0].left, flipAlone[0].used], [200, 0]);

  const falsy = windowsOf(entryAlone, NOW, { ...opts, quotaFlips: { "p|a|w0": false } });
  eq("quotaFlips 假值不反转", [falsy[0].left, falsy[0].quotaFlip.requested], [0, false]);

  const otherKey = windowsOf(entryAlone, NOW, { ...opts, quotaFlips: { "p|a|w1": true } });
  eq("别的额度 id 不串味", [otherKey[0].left, otherKey[0].flipActive], [0, false]);
}

// 有明确方向的额度也能被用户翻过来（left<->used，total 不变）。
{
  const entry = {
    quota: { readAt: READ_AT, windows: [{ name: "Credits", display: "剩 100 / 500", amount: 400, limit: 500, unit: "积分", resetSecs: 1800 }] },
  };
  const natural = windowsOf(entry, NOW, opts)[0];
  eq("显式剩余方向不被自动改动", [natural.left, natural.used], [100, 400]);
  const flipped = windowsOf(entry, NOW, { ...opts, quotaFlips: { "p|a|w0": true } })[0];
  eq("手动反转显式方向", [flipped.left, flipped.used, flipped.total], [400, 100, 500]);
  eq("显式方向也导出可反转状态", [flipped.flipAvailable, flipped.flipActive], [true, true]);
}

// ── 3. quotaChoice / 行数据导出 UI 需要的字段 ─────────────────────────
{
  const choices = quotaChoices(windowsOf(entryWithSibling, NOW, opts), "");
  const amb = choices.find((c) => c.name === "等额");
  eq("quotaChoice 导出等额模糊标记", [amb.ratioAmbiguous, amb.ratioRaw], [true, "200 / 200"]);
  eq("quotaChoice 导出反向读数", [amb.swapLeft, amb.swapUsed], [0, 200]);
  eq("quotaChoice 导出可反转与当前状态", [amb.flipAvailable, amb.flipActive, amb.flipReason], [true, false, "auto"]);
  ok("quotaChoice 导出 quotaFlip 状态", amb.quotaFlip && amb.quotaFlip.siblingEvidence === true);
}

const mkModel = (id, over = {}) => ({ id, apiId: id, name: id, rate: 1, cost: { input: 1, output: 2 }, ...over });
function ctxOf(over = {}) {
  return {
    nowMs: NOW,
    providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
    pluginProviders: [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [mkModel("m")] }],
    quota: { "p/a": entryWithSibling },
    quotaHistory: {}, creditsDaily: {}, settings: {}, ix: emptyIndex(),
    typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {},
    ...over,
  };
}
const rowOf = (data) => data.rows[0];

{
  const data = collect(ctxOf());
  const row = rowOf(data);
  const amb = row.quotas.find((q) => q.name === "等额");
  eq("行数据带 flipKey", amb.flipKey, "p|a|w0");
  eq("行数据带 quotaFlip 状态", [amb.quotaFlip && amb.quotaFlip.ambiguous, amb.flipActive], [true, false]);
  eq("行数据带模糊比例原文", [amb.ratioAmbiguous, amb.ratioRaw], [true, "200 / 200"]);
  ok("行级导出被选额度的方向状态", row.quotaFlip != null && row.quotaFlipped === false && row.quotaAmbiguous === false);

  const twice = collect(ctxOf());
  eq("同样的输入两次 collect 完全一致（刷新稳定）", JSON.stringify(twice.rows), JSON.stringify(data.rows));
  eq("同样的输入两次 estimates 完全一致", JSON.stringify(twice.estimates), JSON.stringify(data.estimates));

  const flippedData = rowOf(collect(ctxOf({ quotaFlips: { "p|a|w0": true } })));
  const ambFlipped = flippedData.quotas.find((q) => q.name === "等额");
  eq("ctx.quotaFlips 走到行数据", [ambFlipped.left, ambFlipped.flipActive, ambFlipped.flipReason], [0, true, "manual"]);
}

// ── 4. pickQuota：真实剩余最大优先 ────────────────────────────────────
const q = (o) => ({
  id: "w0", name: "", left: 0, total: null, scope: "general",
  isAgg: false, isEst: false, hasLimit: o.total != null, ...o,
});
{
  const generalSmall = q({ id: "w0", name: "通用", left: 10, total: 1000, scope: "general" });
  const limitedBig = q({ id: "w1", name: "限时", left: 900, total: 100, scope: "limited" });
  eq("剩余多的限时额度胜过 total 大的通用额度", pickQuota([generalSmall, limitedBig]).id, "w1");
  eq("标称 total 不再抢走剩余更多的额度", pickQuota([q({ id: "w0", left: 50, total: 10000 }), q({ id: "w1", left: 500, total: 1000 })]).id, "w1");

  const est = q({ id: "w0", name: "总量 (est.)", left: 90000, isEst: true });
  const real = q({ id: "w1", name: "通用", left: 10 });
  eq("估算候选不抢真实候选", pickQuota([est, real]).id, "w1");
  eq("没有真实候选才用估算候选", pickQuota([est, q({ id: "w2", name: "另一个 (est.)", left: 5, isEst: true })]).id, "w0");

  const depleted = [q({ id: "w0", left: 0, total: 100 }), q({ id: "w1", left: 0, total: 5 })];
  eq("全部耗尽时仍给出候选", pickQuota(depleted)?.id, "w0");
  eq("部分可用时不选耗尽的那条", pickQuota([q({ id: "w0", left: 0, total: 1000 }), q({ id: "w1", left: 0.5, total: 1 })]).id, "w1");

  eq("同 left 时通用优先", pickQuota([q({ id: "w0", left: 100, scope: "limited" }), q({ id: "w1", left: 100 })]).id, "w1");
  eq("同 left 时汇总行优先", pickQuota([q({ id: "w0", left: 100, total: 100 }), q({ id: "w1", left: 100, total: 100, isAgg: true })]).id, "w1");
  eq("同 left 时 total 大的优先", pickQuota([q({ id: "w0", left: 100, total: 100 }), q({ id: "w1", left: 100, total: 200 })]).id, "w1");
  eq("全部相同时按 id 稳定兜底", pickQuota([q({ id: "w9", left: 100, total: 100 }), q({ id: "w1", left: 100, total: 100 })]).id, "w1");
  eq("空清单返回 null", pickQuota([]), null);
}

// ── 5. 按量付费不再强制 perUnit=1 ─────────────────────────────────────
const ixWith = (credits) => {
  const ix = emptyIndex();
  ix.days["2026-12-02"] = {
    "p|a|m": { in: 1000, out: 0, cr: 0, cw: 0, reqs: 10, hitReqs: 0, credits, creditReqs: credits > 0 ? 10 : 0, ms: 0, ttft: 0, last: NOW },
  };
  return ix;
};
const paidCtx = (over = {}) => ctxOf({
  quota: { "p/a": { quota: { windows: [{ name: "USD", balance: 50, display: "50 USD", unit: "USD" }] } } },
  ix: ixWith(10),
  ...over,
});
{
  const measured = rowOf(collect(paidCtx())).models[0];
  eq("按量付费有实测样本时用实测换算率", [measured.perUnit, measured.perUnitSource], [100, "measured"]);
  ok("按量付费不再被标成 special", measured.perUnitFinalSource !== "special");

  const manual = rowOf(collect(paidCtx({ ix: ixWith(0), perUnitDefaults: { "p|a": 100 } }))).models[0];
  eq("按量付费无样本时走手动近似", [manual.perUnit, manual.perUnitSource], [100, "manual"]);

  const approx = rowOf(collect(paidCtx({ ix: ixWith(0) }))).models[0];
  eq("按量付费连近似值都没有时走默认近似", [approx.perUnit, approx.perUnitSource], [APPROX_DEFAULT, "approx"]);

  const paidType = rowOf(collect(paidCtx({ ix: ixWith(0), typeOverrides: { "p|a|m": { type: "paid" } }, perUnitDefaults: { "p|a": 100 } }))).models[0];
  eq("显式按量付费类型同样不强制 1", [paidType.perUnit, paidType.perUnitFinalSource], [100, "manual"]);
}

// 倍率折算仍然先于手动近似（套餐与按量付费同一套）。
{
  const c = ctxOf({
    providersJson: { providers: [{ id: "p", models: ["a", "b"] }], groups: [] },
    pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [mkModel("a", { rate: 1 }), mkModel("b", { rate: 2 })] }],
    quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分", unit: "积分" }] } } },
    creditsDaily: { "p|a|通用": { days: { "2026-12-02": 10 }, last: { total: 1000 } } },
    ix: (() => {
      const ix = emptyIndex();
      ix.days["2026-12-02"] = { "p|a|a": { in: 10000, out: 0, cr: 0, cw: 0, reqs: 1, hitReqs: 0, credits: 10, creditReqs: 1, ms: 0, ttft: 0, last: NOW } };
      return ix;
    })(),
    perUnitDefaults: { "p|a": 100 },
  });
  const models = Object.fromEntries(rowOf(collect(c)).models.map((m) => [m.id, m]));
  eq("行内实测样本不被手动覆盖", [models.a.perUnitSource, models.a.perUnitFinalSource], ["measured", "measured"]);
  eq("实测样本的样本列来自自身", models.a.perUnitSample, { tokens: 10000, spend: 10, from: "self" });
  eq("缺数据模型先按倍率折算", [models.b.perUnitSource, models.b.perUnit], ["inferred", 500]);
}

// 缓存来自真实样本，优先于页面手动近似；token 额度也走同一套实测规则。
{
  const identity = rowOf(collect(paidCtx({ ix: ixWith(0), quota: {} }))).models[0];
  const cache = { models: { "p|a|m": { unit: identity.unit, type: identity.type, scope: identity.scope, quotaPool: identity.quotaPool, perUnit: 12345, mix: 12345, factor: 1, source: "measured", rate: 1, tokens: 123450, spend: 10, at: NOW - DAY } } };
  const cached = rowOf(collect(paidCtx({ ix: ixWith(0), quota: {}, estimateCache: cache, perUnitDefaults: { "p|a": 100 } }))).models[0];
  eq("估算缓存先于手动近似", [cached.perUnit, cached.perUnitSource], [12345, "cached"]);
  eq("缓存命中仍带真实样本", cached.perUnitSample, { tokens: 123450, spend: 10, from: "self", at: NOW - DAY });

  const token = rowOf(collect(ctxOf({
    quota: { "p/a": { quota: { windows: [{ name: "token 额度", limit: 100, amount: 0, unit: "tokens", display: "100 tokens" }] } } },
    ix: ixWith(10),
    perUnitDefaults: { "p|a": 100 },
  }))).models[0];
  eq("token 单位使用真实样本而非 1:1", [token.perUnit, token.perUnitSource, token.perUnitFinalSource], [100, "measured", "measured"]);
  eq("token 单位样本照常填写", token.perUnitSample, { tokens: 1000, spend: 10, from: "self" });
}

// ── 6. 最快过期：全部额度的全部未来事件，5h/7d 不排除 ────────────────
{
  const wal = (name, secs) => ({ name, limit: 1000, amount: 0, display: "1000 积分", unit: "积分", resetSecs: secs });
  const data = collect(ctxOf({
    quota: { "p/a": { quota: { readAt: READ_AT, windows: [
      wal("7 天窗口", 7 * 24 * 3600),
      wal("5 小时窗口", 5 * 3600),
      { name: "Credits", limit: 1000, amount: 0, display: "1000 积分", unit: "积分", resetsAt: new Date(NOW + 10 * DAY).toISOString() },
    ] } } },
  }));
  const row = rowOf(data);
  eq("5h/7d 不进入总额度候选", row.quotas.map((x) => x.name), ["Credits"]);
  near("最快过期取 5h 窗口", row.expiringAt, NOW + 5 * HOUR, 1);
  eq("最快过期候选包含 5h/7d", row.expiryCandidates.map((x) => x.name), ["5 小时窗口", "7 天窗口", "Credits"]);
}

{
  // 同名、同剩余、同总量，但重置时间不同：两条都是真额度，不能去重丢掉早的。
  const w = (secs) => ({ name: "Credits", limit: 500, amount: 400, display: "剩 100 / 500 积分", unit: "积分", resetSecs: secs });
  const row = rowOf(collect(ctxOf({
    quota: { "p/a": { quota: { readAt: READ_AT, windows: [w(7200), w(1800)] } } },
  })));
  eq("同名同剩余但时间不同的额度都保留", row.quotas.map((x) => x.id), ["w0", "w1"]);
  near("最快过期取更早的那条", row.expiringAt, NOW + 1800_000, 1);
}

{
  // 等额比例被按「剩余」读之后，它的重置事件也要报出 200。
  const data = collect(ctxOf({
    quota: { "p/a": { quota: { readAt: READ_AT, windows: [
      { name: "等额", display: "200 / 200 · 2小时后重置", unit: "积分" },
      { name: "Total", display: "800 / 1000", amount: 800, limit: 1000, unit: "积分" },
    ] } } },
  }));
  const row = rowOf(data);
  near("按剩余读的等额额度参与最快过期", row.expiringAt, NOW + 2 * HOUR, 1);
  near("最快过期金额是剩余 200", row.expiringLeft, 200);
  const ev = (row.expiringEvents || []).find((e) => e.kind === "reset");
  near("事件金额跟着方向走", ev?.amount, 200);
}

{
  // 没有非满额度做证据时，等额比例仍按已用兜底，不该报出假到期。
  const row = rowOf(collect(ctxOf({
    quota: { "p/a": { quota: { readAt: READ_AT, windows: [{ name: "等额", display: "200 / 200 · 2小时后重置", unit: "积分" }] } } },
  })));
  eq("已用兜底的等额额度没有到期事件", [row.expiringAt, row.expiringLeft], [null, null]);
  eq("等额额度在候选里仍是 0 剩余", row.quotas.map((x) => [x.left, x.used]), [[0, 200]]);
}

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
