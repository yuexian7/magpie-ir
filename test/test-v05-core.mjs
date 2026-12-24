import { collect, emptyIndex, parseExpiryText, windowsOf, resolveExpiringLeft, spendOf, attribute, attributeDaily, requestWindowFrom, dayOf, dayOfNow } from "../lib/endurance.mjs";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
function near(name, got, want, tolerance = 1e-6) {
  const same = Number.isFinite(got) && Math.abs(got - want) <= tolerance * Math.max(1, Math.abs(want));
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", got, "want", want); }
}

const NOW = Date.parse("2026-12-03T12:00:00Z");
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const YESTERDAY = "2026-12-02";
const DAY2 = "2026-12-01";
const DAY3 = "2026-11-30";
eq("带时区 usage 时间与日账同用当地日（Z）", dayOf("2026-12-04T23:30:00Z"), dayOfNow(new Date("2026-12-04T23:30:00Z")));
eq("带时区 usage 时间与日账同用当地日（+08:00）", dayOf("2026-12-05T00:34:05+08:00"), dayOfNow(new Date("2026-12-05T00:34:05+08:00")));
const cell = (over = {}) => ({
  in: 0, out: 0, cr: 0, cw: 0, reqs: 0, hitReqs: 0, credits: 0, creditReqs: 0, ms: 0, ttft: 0, last: NOW, ...over,
});
const indexWith = (cells) => {
  const ix = emptyIndex();
  ix.days[TODAY] = cells;
  ix.all = cells;
  return ix;
};
const context = (over = {}) => ({
  nowMs: NOW,
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", name: "测试供应商", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] }],
  quota: { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 0, display: "通用 1000 积分" }] } } },
  quotaHistory: {}, creditsDaily: {}, settings: {}, ix: emptyIndex(), typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {},
  ...over,
});

// parseExpiryText remains a legacy helper; windowsOf now uses the structured event parser.
eq("Raccoon 明确到期量", parseExpiryText("300积分将于23:59过期", "积分"), { amount: 300, unit: "积分", remaining: false });
eq("BlueNeo 小数剩额", parseExpiryText("还有499.03积分到期", "积分"), { amount: 499.03, unit: "积分", remaining: true });
eq("时长不是货币量", parseExpiryText("2小时后过期", "积分"), null);
eq("英文小数到期", parseExpiryText("499.03 credits remaining before expiry", "credits"), { amount: 499.03, unit: "积分", remaining: true });

const eventEntry = {
  quota: {
    readAt: new Date(NOW).toISOString(),
    windows: [{
      name: "总积分", limit: 1788, amount: 0,
      display: "已消耗 0 / 1,788 积分；300积分将于23:59过期",
      resetsAt: NOW + 3600_000,
    }],
  },
};
const w = windowsOf(eventEntry, NOW)[0];
eq("总额不冒充到期额", w.expiryAmount, 300);
eq("事件解析保留明确金额", w.events.find((e) => e.kind === "expiry")?.amount, 300);
ok("事件解析保留原始文字", String(w.events.find((e) => e.kind === "expiry")?.raw || w.events.find((e) => e.kind === "expiry")?.labelRaw || "").includes("300积分将于23:59过期"));
eq("事件解析标记来源", w.expirySource, "panel");
eq("已明确包量则扣当天消耗", resolveExpiringLeft(w, { todaySpend: 100, spendReliable: true }), 200);
eq("到期包耗尽后省略", resolveExpiringLeft(w, { todaySpend: 300, spendReliable: true }), null);
eq("无可靠消耗不猜扣减", resolveExpiringLeft(w, { todaySpend: null, spendReliable: false }), 300);
const rem = { ...w, expiryAmount: 499.03, expiryRemaining: true, left: 500 };
eq("显式剩余值优先", resolveExpiringLeft(rem, { todaySpend: 100, spendReliable: true }), 499.03);
const duration = windowsOf({
  quota: { readAt: new Date(NOW).toISOString(), windows: [{ name: "周额度", limit: 100, amount: 0, display: "2小时后过期", resetsAt: NOW + 7200_000 }] },
}, NOW)[0];
eq("没有显式金额时回退到窗口剩额", duration.expiryAmount, 100);
eq("回退剩额标记为 remaining", duration.expiryRemaining, true);
eq("整个窗口兜底剩额", resolveExpiringLeft(duration), 100);

const statusOnly = windowsOf({
  quota: { windows: [{ name: "运行状态", display: "服务正常", left: null, total: null, used: null }] },
}, NOW);
eq("无计数无事件的状态窗口被丢弃", statusOnly.length, 0);
const structuredStatus = windowsOf({
  quota: { windows: [{ name: "运行状态", display: "服务正常", left: null, total: null, used: null, resetsAt: NOW + 3600_000 }] },
}, NOW);
eq("无计数但有结构化重置事件仍保留", structuredStatus.length, 1);
ok("结构化重置事件存在", structuredStatus[0]?.events?.some((e) => e.kind === "reset" && e.at === NOW + 3600_000));

const day = (model, over) => [model, cell(over)];
const oneDay = (...entries) => new Map([[TODAY, new Map(entries)]]);
let got = attribute({ days: oneDay(day("a", { reqs: 2, in: 1000 }), day("b", { reqs: 1, in: 500 })), spend: new Map([[TODAY, 10]]), inWindow: () => true });
eq("多模型日总额不凭猜测归属", got.size, 0);
got = attribute({ days: oneDay(day("a", { reqs: 1, in: 1000, credits: 2, creditReqs: 1 }), day("b", { reqs: 1, in: 500 })), spend: new Map([[TODAY, 10]]), inWindow: () => true });
eq("多模型只保留完整逐请求额度", [...got.keys()], ["a"]);
eq("完整逐请求额度值", got.get("a").pSpend, 2);
got = attribute({ days: oneDay(day("a", { reqs: 2, in: 1000, credits: 2, creditReqs: 1 })), spend: new Map(), inWindow: () => true });
eq("部分 credits 不分摊", got.size, 0);
got = attribute({ days: oneDay(day("a", { reqs: 1, in: 1000 })), spend: new Map([[TODAY, 2]]), inWindow: () => true });
eq("单模型日总额可唯一归属", got.get("a").pSpend, 2);

const daily = attributeDaily({
  days: oneDay(day("a", { reqs: 1, in: 100 }), day("b", { reqs: 1, in: 300 })),
  spend: new Map([[TODAY, 10]]),
});
eq("多模型日总额不能唯一归属，不分摊伪造样本", daily.size, 0);

// credits-daily 既支持 {days:{...}}，也支持直接日期映射；碎片窗口归并到正式窗口名。
const directSpend = spendOf({ "p|a|通用": { [TODAY]: 4, [YESTERDAY]: 3 } }, "p", "a");
eq("直接日期映射被读取", directSpend.get("通用")?.get(TODAY), 4);
eq("直接日期映射保留前一天", directSpend.get("通用")?.get(YESTERDAY), 3);
const fragmentedSpend = spendOf({
  "p|a|通用": { days: { [TODAY]: 4 } },
  "p|a|通用 · 剩 960": { days: { [TODAY]: 999, [YESTERDAY]: 3 } },
}, "p", "a");
eq("碎片窗口归并到正式窗口", [...fragmentedSpend.keys()], ["通用"]);
eq("正式窗口同日优先", fragmentedSpend.get("通用")?.get(TODAY), 4);
eq("碎片只补缺失日期", fragmentedSpend.get("通用")?.get(YESTERDAY), 3);

const direct = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 100, amount: 0, display: "100 积分" }] } } },
  creditsDaily: { "p|a|通用": { [TODAY]: 4 } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 400 }) }),
}));
eq("直接日期映射参与实测归因", direct.rows[0].models[0].perUnitSource, "measured");
eq("直接日期映射换算率", direct.rows[0].models[0].perUnit, 100);

const fragmented = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 100, amount: 0, display: "100 积分" }] } } },
  creditsDaily: { "p|a|通用 · 剩 96": { days: { [TODAY]: 4 } } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 400 }) }),
}));
eq("碎片窗口参与实测归因", fragmented.rows[0].models[0].perUnitSource, "measured");
eq("碎片窗口换算率", fragmented.rows[0].models[0].perUnit, 100);

// 新规则：不再按 100 次请求截断，索引内全部日期都参与估算（索引只保留 180 天）。
const window = requestWindowFrom({ reqsByDay: new Map([[TODAY, 40], [YESTERDAY, 50], [DAY2, 60], [DAY3, 10]]) });
eq("取样窗口覆盖全部日期", [...window.days].sort(), [DAY3, DAY2, YESTERDAY, TODAY]);
eq("全部日期的请求数都计入", window.reqs, 160);
eq("取样窗口起点是最早一天", window.fromDay, DAY3);
eq("取样窗口终点", window.toDay, TODAY);
const crossingIx = emptyIndex();
crossingIx.days[TODAY] = { "p|a|m": cell({ reqs: 40, in: 4000 }) };
crossingIx.days[YESTERDAY] = { "p|a|m": cell({ reqs: 50, in: 5000 }) };
crossingIx.days[DAY2] = { "p|a|m": cell({ reqs: 60, in: 6000 }) };
crossingIx.days[DAY3] = { "p|a|m": cell({ reqs: 10, in: 1000 }) };
const crossing = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } },
  creditsDaily: { "p|a|通用": { days: { [TODAY]: 40, [YESTERDAY]: 50, [DAY2]: 60, [DAY3]: 10 } } },
  ix: crossingIx,
}));
eq("全部日期的完整日消耗", crossing.rows[0].totalSpend, 160);
eq("最早一天也记消耗", crossing.rows[0].models[0].spend, 160);
eq("完整日消耗参与换算", crossing.rows[0].models[0].perUnit, 100);

// Loomy 型账本：没有 days，只有 last.used 的绝对累计用量。
const lastOnly = spendOf({ "p|a|积分合计": { since: "2026-11-13", last: { used: 100, total: 1000, at: new Date(NOW).toISOString() } } }, "p", "a");
eq("单次累计last.used不能冒充当天消耗", lastOnly.size, 0);
eq("last.used 不冒充百分比", spendOf({ "p|a|积分合计": { last: { used: 100, total: 100, at: new Date(NOW).toISOString() } } }, "p", "a").size, 0);
eq("多份碎片账本不猜 last.used", spendOf({
  "p|a|积分合计": { last: { used: 100, total: 1000, at: new Date(NOW).toISOString() } },
  "p|a|每日额度 · 剩 900": { last: { used: 10, total: 1000, at: new Date(NOW).toISOString() } },
}, "p", "a").size, 0);
const loomyLike = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "积分合计", limit: 1000, amount: 0, display: "1000 积分" }] } } },
  creditsDaily: { "p|a|积分合计": { since: "2026-11-13", last: { used: 100, total: 1000, at: new Date(NOW).toISOString() } } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 10000 }) }),
}));
eq("只有累计读数不能唯一归属，回退默认", loomyLike.rows[0].models[0].perUnit, 30000);
eq("Loomy累计账本等待区间学习", loomyLike.rows[0].models[0].perUnitSource, "approx");

// 手动基线是倍率 1 的每单位 token；其它倍率按 default / rate 派生。
const manual = collect(context({
  providersJson: { providers: [{ id: "p", models: ["half", "one", "two", "zero", "free"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [
    { id: "half", rate: 0.5 }, { id: "one", rate: 1 }, { id: "two", rate: 2 }, { id: "zero", rate: 0 }, { id: "free", rate: 1, free: true },
  ] }],
  perUnitDefaults: { "p|a": 100 },
}));
const manualModels = Object.fromEntries(manual.rows[0].models.map((m) => [m.id, m]));
eq("手动基线倍率 0.5", manualModels.half.perUnit, 200);
eq("手动基线倍率 1", manualModels.one.perUnit, 100);
eq("手动基线倍率 2", manualModels.two.perUnit, 50);
eq("缺少倍率使用基线", manualModels.zero.perUnit, 100);
ok("手动值全部标记来源", ["half", "one", "two", "zero"].every((id) => manualModels[id].perUnitSource === "manual"));
ok("手动值没有折算出处", ["half", "one", "two", "zero"].every((id) => manualModels[id].perUnitFrom == null));
eq("手动值立即参与续航", manualModels.two.totalTokens, 50000);
eq("免费模型不补换算率", manualModels.free.perUnit, null);
eq("免费模型不标记手动", manualModels.free.perUnitSource, "none");

// 极小正数续航不能被整数四舍五入吞掉：0.05 credits × 0.05 token/credit = 0.0025 token。
const tiny = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "USD", limit: 0.05, amount: 0, display: "0.05 USD", resetsAt: NOW + 3600_000 }] } } },
  perUnitDefaults: { "p|a": 0.05 },
}));
const tinyModel = tiny.rows[0].models[0];
eq("极小额度乘极小换算率", tinyModel.totalTokens, 0.0025);
ok("极小续航仍为有限正数", Number.isFinite(tinyModel.totalTokens) && tinyModel.totalTokens > 0);
eq("极小到期续航同样保留", tinyModel.expiringTokens, 0.0025);

// 实测/共享样本优先于页面手动近似；手动值只补没有样本的模型或倍率折算值。
const precedence = collect(context({
  providersJson: { providers: [{ id: "p", models: ["fast", "slow", "real"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [
    { id: "fast", rate: 0.5 }, { id: "slow", rate: 1 }, { id: "real", rate: 2 },
  ] }],
  quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } },
  creditsDaily: { "p|a|通用": { days: { [TODAY]: 30 }, last: { total: 1000 } } },
  ix: indexWith({
    "p|a|fast": cell({ reqs: 1, in: 1000, credits: 10, creditReqs: 1 }),
    "p|a|real": cell({ reqs: 1, in: 100, credits: 20, creditReqs: 1 }),
  }),
  perUnitDefaults: { "p|a": 100 },
}));
const precedenceModels = Object.fromEntries(precedence.rows[0].models.map((m) => [m.id, m]));
eq("实测样本不被手动基线覆盖", precedenceModels.fast.perUnit, 100);
eq("实测来源保留", precedenceModels.fast.perUnitSource, "measured");
eq("实测最终来源仍是 measured", precedenceModels.fast.perUnitFinalSource, "measured");
eq("实测样本列有真实 tokens/spend", precedenceModels.fast.perUnitSample, { tokens: 1000, spend: 10, from: "self" });
eq("第二个实测样本保留", precedenceModels.real.perUnit, 5);
eq("第二个实测最终来源也是 measured", precedenceModels.real.perUnitFinalSource, "measured");
eq("第二个实测样本列也有真实样本", precedenceModels.real.perUnitSample, { tokens: 100, spend: 20, from: "self" });
eq("没有样本的模型按倍率折算", precedenceModels.slow.perUnit, 22.3607);
eq("倍率折算来源", precedenceModels.slow.perUnitSource, "inferred");
eq("倍率折算最终来源", precedenceModels.slow.perUnitFinalSource, "inferred");
eq("样本值参与续航", precedenceModels.fast.totalTokens, 100000);
eq("无样本倍率折算值参与续航", precedenceModels.slow.totalTokens, 22360.7);

const noMoney = collect(context({
  providersJson: { providers: [{ id: "p", models: ["a", "b"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "a", rate: 1 }, { id: "b", rate: 2 }] }],
  ix: indexWith({ "p|a|a": cell({ reqs: 1, in: 1000 }) }),
}));
eq("没有样本时后台按近似档折算", noMoney.rows[0].models.map((m) => m.perUnit), [30000, 15000]);
eq("没有金额不编实测值", noMoney.rows[0].models.every((m) => m.perUnitSource !== "measured" && m.perUnitSource !== "shared"), true);
eq("没有金额也按近似档给出续航", noMoney.rows[0].models.map((m) => m.totalTokens), [30000000, 15000000]);
eq("近似档标记来源", noMoney.rows[0].models.every((m) => m.perUnitSource === "approx" && m.perUnitFinalSource === "approx"), true);

// 行内有任何可用模型样本即可给缺数据模型做倍率折算，即使该样本耗额四舍五入后行合计为 0。
const rowSample = collect(context({
  providersJson: { providers: [{ id: "p", models: ["a", "b"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "a", rate: 1 }, { id: "b", rate: 2 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "通用", limit: 100, amount: 0, display: "100 USD", unit: "USD" }] } } },
  creditsDaily: { "p|a|通用": { days: { [TODAY]: 1e-8 }, last: { total: 100 } } },
  ix: indexWith({ "p|a|a": cell({ reqs: 1, in: 1, credits: 1e-8, creditReqs: 1 }) }),
}));
eq("极小样本行合计可为 0", rowSample.rows[0].hasSpend, false);
eq("极小样本行仍允许折算", rowSample.rows[0].models.find((m) => m.id === "b").perUnitSource, "inferred");
near("折算值来自行内样本", rowSample.rows[0].models.find((m) => m.id === "b").perUnit, 5e7, 1e-9);

// 没有 plugin-providers 条目时，providers.json 的每个已启用模型仍要有一行；
// 只丢非文本输出模型，不因「支持 vision 输入」丢掉通用文本模型。
const syntheticProvider = collect({
  ...context(), pluginProviders: [], quota: {}, creditsDaily: {},
  providersJson: { providers: [{ id: "p", models: ["text", "image", "video", "draw", "tts", "embedding", "vision-chat"] }] },
  ix: emptyIndex(),
});
eq("无 plugin 条目也有供应商行", syntheticProvider.rows.length, 1);
eq("无 plugin 条目合成一个账号", syntheticProvider.rows[0].account, "");
eq("只保留文本模型", syntheticProvider.rows[0].models.map((m) => m.id), ["text", "vision-chat"]);

// R7：按量付费不再强制 1 额度 = 1 token，和套餐一样走实测样本；只有额度
// 单位本身就是 token 时才固定 1:1。
const paidSpecial = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "余额", balance: 50, display: "50 USD" }] } } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 1000, credits: 10, creditReqs: 1 }) }),
  typeOverrides: { "p|a|m": { type: "paid" } },
  perUnitDefaults: { "p|a": 100 },
}));
const paidModel = paidSpecial.rows[0].models[0];
eq("按量付费先按实测样本", paidModel.perUnit, 100);
eq("按量付费实测来源", paidModel.perUnitSource, "measured");
eq("按量付费最终来源是 measured", paidModel.perUnitFinalSource, "measured");
eq("按量付费用自身额度续航", paidModel.totalTokens, 5000);

const tokenUnit = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: { windows: [{ name: "token 额度", limit: 100, amount: 0, unit: "tokens", display: "100 tokens" }] } } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 1000, credits: 10, creditReqs: 1 }) }),
  perUnitDefaults: { "p|a": 100 },
}));
const tokenModel = tokenUnit.rows[0].models[0];
eq("token 单位用真实样本而不是强制 1", tokenModel.perUnit, 100);
eq("token 单位来源是实测", tokenModel.perUnitSource, "measured");
eq("token 单位最终来源不再是 special", tokenModel.perUnitFinalSource, "measured");
eq("token 单位的样本列照常填写", tokenModel.perUnitSample, { tokens: 1000, spend: 10, from: "self" });
eq("token 单位按实测换算率算续航", tokenModel.totalTokens, 10000);

// 专属额度必须用自己的额度，不能拿通用额度做续航分子。
const exclusive = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1 }] }],
  quota: { "p/a": { quota: {
    readAt: new Date(NOW).toISOString(),
    windows: [
      { name: "通用", limit: 1000, amount: 0, display: "1000 积分" },
      { name: "专属", limit: 20, amount: 0, display: "20 积分", resetsAt: NOW + 3600_000 },
    ],
    spans: [{}, { span: 3600_000_000_000, models: ["m"] }],
  } } },
  ix: indexWith({ "p|a|m": cell({ reqs: 1, in: 1000, credits: 10, creditReqs: 1 }) }),
  scopes: { "p|a|m": { scope: "limited" } },
}));
const exclusiveModel = exclusive.rows[0].models[0];
eq("专属额度取自己的剩额", exclusiveModel.quotaLeft, 20);
eq("专属额度续航不用通用额度", exclusiveModel.totalTokens, 2000);
eq("专属额度到期续航用自身剩额", exclusiveModel.expiringTokens, 2000);
eq("专属额度有自己的到期时间", exclusiveModel.expiringAt > NOW, true);

// 免费模型没有数值额度用途：即使有余额或手动近似，也不补 perUnit / 续航。
const freeModelCase = collect(context({
  providersJson: { providers: [{ id: "p", models: ["m"] }], groups: [] },
  pluginProviders: [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", rate: 1, free: true }] }],
  quota: { "p/a": { quota: { windows: [{ name: "余额", balance: 50, display: "50 USD" }] } } },
  perUnitDefaults: { "p|a": 100 },
}));
eq("免费模型不补换算率", freeModelCase.rows[0].models[0].perUnit, null);
eq("免费模型不补续航", freeModelCase.rows[0].models[0].totalTokens, null);

// 内部未知值始终为 null；5h/7d 字段已从行与模型移除。
// 样本缺失时后台按默认近似档（3 万 token / 额度）折算，页面仍显示「请选择近似值」。
const unknown = collect(context());
eq("未知换算率按默认近似档计算", unknown.rows[0].models[0].perUnit, 30000);
eq("未知续航按默认近似档折算", unknown.rows[0].models[0].totalTokens, 30000000);
eq("默认近似档来源", unknown.rows[0].models[0].perUnitSource, "approx");
for (const key of ["fiveHourLeft", "sevenDayLeft", "fiveHourRaw", "sevenDayRaw", "fiveHourAt", "sevenDayAt"]) {
  eq("行不再暴露 " + key, Object.hasOwn(unknown.rows[0], key), false);
}
for (const key of ["fiveHourTokens", "sevenDayTokens"]) {
  eq("模型不再暴露 " + key, Object.hasOwn(unknown.rows[0].models[0], key), false);
}

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
