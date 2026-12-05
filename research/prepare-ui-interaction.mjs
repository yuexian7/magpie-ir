import fs from "node:fs";
import { BUILTIN, RULE_COLUMNS, TYPE_NAMES } from "../lib/schemes.mjs";
import { previewGroups } from "../lib/route-preview.mjs";

const source = process.argv[2] || "page";
const out = process.argv[3] || "research/ui-preview-interaction";
fs.mkdirSync(out, { recursive: true });
for (const f of ["app.js", "app.css"]) fs.copyFileSync(source + "/" + f, out + "/" + f);

const NOW = Date.now();
const HOUR = 3_600_000, DAY = 86_400_000;
const NEXT_DAY_AT = (() => { const d = new Date(NOW + DAY); d.setHours(23, 59, 0, 0); return d.getTime(); })();
const event = (amount, at, raw, unit = "积分") => ({ kind: "expiry", amount, at, unit, raw, amountRaw: String(amount), timeRaw: raw, source: "panel" });
const timedEvent = event(300, NOW + 2 * HOUR, "300积分将于2小时后到期");
const generalEvent = event(900, NEXT_DAY_AT, "900积分将于次日到期");
const quota = (id, name, left, total, used, scope, at = null, events = []) => ({
  id, name, left, total, used, unit: "积分", scope, at,
  display: left + " / " + total + " 积分", isAgg: false, hasLimit: true,
  expiringLeft: events.length ? events[0].amount : null,
  expiryAmount: events.length ? events[0].amount : null,
  expiryRemaining: events.length > 0,
  expiryLabel: events[0]?.raw || null,
  events,
});
const model = (id, name, over = {}) => ({
  id, apiId: id, name, rate: 1, free: false,
  type: "paid", typeAuto: "paid", typeOverride: null,
  scope: "general", scopeWindows: null,
  spend: 0, tokens: 0, cacheHit: null,
  perUnit: null, perUnitMix: null, perUnitMixFactor: null, perUnitSource: "none",
  confidence: { level: "poor", reqs: 0, hitReqs: 0, min: 5, missing: 5 },
  quotaLeft: 1000, totalLeft: 1000,
  expiringLeft: 300, expiringAt: NOW + 2 * HOUR, expiringEvents: [timedEvent],
  expiringLabel: timedEvent.raw, expiringSource: "panel", expiringBasis: "remaining",
  expiringTokens: null, totalTokens: null,
  ...over,
});
const row = (index, over = {}) => {
  const providerId = "p" + index, account = "a" + index;
  const models = over.models || [model("m1", "模型 " + index, { perUnit: 1000, perUnitMix: 1000, perUnitMixFactor: 1, perUnitSource: "measured", tokens: 1000, spend: 1, totalTokens: 1_000_000, expiringTokens: 300_000, confidence: { level: "good", reqs: 10, hitReqs: 1, min: 5, missing: 0 }, cacheHit: 0.1 })];
  const quotas = over.quotas || [quota("q-general", "通用", 1000, 1200, 200, "general", NEXT_DAY_AT, [generalEvent])];
  return {
    key: providerId + "|" + account, providerId, providerName: "供应商 " + index, account,
    plan: "订阅", unit: "积分", models, modelCount: models.length,
    totalSpend: models.reduce((sum, m) => sum + (m.spend || 0), 0),
    totalTokens: models.reduce((sum, m) => sum + (m.tokens || 0), 0),
    cacheHit: 0.1, hasSpend: models.some((m) => m.spend > 0), reqs: 10,
    fromDay: "2026-12-01", toDay: "2026-12-03",
    quotas, quotaPick: quotas[0]?.id || null, quotaAuto: quotas[0]?.id || null, quotaLock: null,
    totalLeft: quotas[0]?.left ?? null, totalQuota: quotas[0]?.total ?? null, totalUsed: quotas[0]?.used ?? null,
    totalAt: quotas[0]?.at ?? null,
    expiringLeft: 300, expiringAt: NOW + 2 * HOUR, expiringEvents: [timedEvent],
    timedChoices: over.timedChoices || [], limitedChoices: over.limitedChoices || [],
    ...over,
  };
};

const timedQuota = quota("q-timed", "限时", 300, 300, 0, "timed", NOW + 2 * HOUR, [timedEvent]);
const limitedQuota = quota("q-limited", "专属", 99, 99, 0, "limited");
const rows = [
  row(1, {
    quotas: [quota("q-general", "通用", 1000, 1200, 200, "general", NOW + DAY, [generalEvent]), timedQuota, limitedQuota],
    timedChoices: [timedQuota], limitedChoices: [limitedQuota],
    models: [
      model("m-fast", "快速模型", { rate: 0.5, perUnit: 100, perUnitMix: 100, perUnitMixFactor: 1, perUnitSource: "measured", spend: 10, tokens: 1000, totalTokens: 100_000, expiringTokens: 30_000, confidence: { level: "good", reqs: 10, hitReqs: 1, min: 5, missing: 0 }, cacheHit: 0.1 }),
      model("m-slow", "折算模型", { rate: 1, perUnit: 50, perUnitMix: 50, perUnitMixFactor: 1, perUnitSource: "inferred", perUnitFrom: { id: "m-fast", rate: 0.5, perUnit: 100 }, totalTokens: 50_000, expiringTokens: 15_000 }),
      model("m-free", "免费模型", { rate: 0, free: true, type: "free", typeAuto: "free", expiringAt: null, expiringLeft: null, expiringEvents: [], expiringLabel: null }),
      model("m-unknown", "未知模型", { rate: 2, expiringAt: null, expiringLeft: null, expiringEvents: [], expiringLabel: null }),
      model("m-real", "真实样本模型", { rate: 2, type: "plan", typeAuto: "plan", perUnit: 5, perUnitMix: 5, perUnitMixFactor: 1, perUnitSource: "measured", spend: 20, tokens: 100, totalTokens: 5000, expiringTokens: 1500, confidence: { level: "good", reqs: 8, hitReqs: 0, min: 5, missing: 0 } }),
      model("m-shared", "共享样本模型", { rate: 1, perUnit: 80, perUnitMix: 80, perUnitMixFactor: 1, perUnitSource: "shared", spend: 2, tokens: 200, totalTokens: 80_000, expiringTokens: 24_000 }),
      model("m-switch", "计费切换模型", { rate: 1, type: "plan", typeAuto: "plan", perUnit: 10, perUnitMix: 10, perUnitMixFactor: 1, perUnitSource: "measured", spend: 1, tokens: 10, totalTokens: 10_000, expiringTokens: 3000 }),
    ],
  }),
  row(2, {
    quotas: [quota("q-general", "通用", 500, 500, 0, "general")],
    models: [model("m-a", "待补模型 A", { rate: 2 }), model("m-b", "待补模型 B", { rate: 1 })],
  }),
  row(3), row(4), row(5), row(6), row(7), row(8), row(9, { models: [model("m-empty", "无指标模型", { rate: 1, expiringAt: null, expiringLeft: null, expiringEvents: [], expiringLabel: null })] }),
  // 真实配置有四十多个供应商；补足长列表，表格才有滚动余量来验证
  // 「展开某行时该行不跳」的滚动补偿。
  row(10), row(11), row(12), row(13), row(14), row(15), row(16),
];

const rawGroups = [
  { id: "g1", name: "第一路由组", routing: "IR/endurance", affinity: "session", context: 272000, placed: ["p1/m-fast", "p1/m-slow", "p2/m-a", "p3/m1"], members: [] },
  { id: "outer", name: "嵌套路由组", routing: "order", affinity: "turn", context: 128000, placed: ["group/inner"], members: ["group/peer"] },
  { id: "inner", name: "内层组", routing: "order", affinity: "", context: 0, placed: ["p1/m-slow", "p1/m-fast"], members: [] },
  { id: "peer", name: "平级组", routing: "rotate", affinity: "", context: 0, placed: ["p4/m1"], members: [] },
  { id: "fallback", name: "兜底组", routing: "order", affinity: "", context: 0, placed: ["p9/m-empty"], members: [] },
  { id: "hidden", name: "隐藏组", hidden: true, routing: "order", placed: ["p5/m1"], members: [] },
  { id: "disabled", name: "停用组", enabled: false, routing: "order", placed: ["p6/m1"], members: [] },
];
const currentGroups = rawGroups.map((g) => ({ ...g, match: g.match || [], levels: g.levels || [], unlists: g.unlists !== true }));

const infoFor = (r, m) => ({
  type: m.type, account: r.account, model: m.apiId || m.id, apiId: m.apiId || m.id, id: m.id,
  rate: m.rate, perUnit: m.perUnit, totalTokens: m.totalTokens,
  expireAt: m.expiringAt, expireLeft: m.expiringLeft, expireTokens: m.expiringTokens,
  left: m.totalTokens, context: 272000, price: m.type === "free" ? 0 : 0.1,
  intelligence: 80, ttft: 100,
});
const modelInfo = {};
for (const r of rows) for (const m of r.models) {
  const info = infoFor(r, m);
  modelInfo[r.providerId + "|" + (m.apiId || m.id)] = info;
  if (m.id !== (m.apiId || m.id)) modelInfo[r.providerId + "|" + m.id] = info;
}
const providers = {};
for (const r of rows) providers[r.providerId] = infoFor(r, r.models[0]);
const pools = {};
for (const g of rawGroups) {
  const bag = {};
  for (const placed of g.placed || []) {
    if (String(placed).startsWith("group/")) continue;
    const [pid, mid] = String(placed).split("/");
    const info = modelInfo[pid + "|" + mid];
    if (info) bag[pid] = info;
  }
  if (Object.keys(bag).length) pools["group/" + g.id] = bag;
}

const data = {
  v: "0.5.2", units: { chinese: true, currency: "cny" }, archiveOn: true,
  reqCap: 100, minReq: 5, staleDays: 30,
  schemes: [BUILTIN], main: {}, sub: {}, typeNames: TYPE_NAMES, ruleColumns: RULE_COLUMNS,
  typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {}, groupPlans: [],
  currentGroups, previewGroups: previewGroups(rawGroups),
  routingData: { pools, providers, schemes: [BUILTIN], modelInfo, guard: { enabled: false, keywords: [], limit: 100 }, avoid: {} },
  modelLibrary: { fetchedAt: NOW - DAY, count: 521, dataDate: "2026-12-01", updatedAt: NOW - DAY },
  rows, logFile: "fixture.log",
};
fs.writeFileSync(out + "/data.js", "window.__IR_DATA__ = " + JSON.stringify(data) + ";\n");
fs.writeFileSync(out + "/data-version.js", [
  'window.__IR_DATA_V__ = "fixture-v1";',
  'window.__IR_DATA_AT__ = ' + JSON.stringify(new Date(NOW).toISOString()) + ";",
  "window.__IR_DATA_CHECKED__ = " + NOW + ";",
  "window.__IR_DATA_N__ = " + rows.length + ";",
  "window.__IR_DATA_OK__ = true;",
  'window.__IR_DATA_REASON__ = "boot";',
  "window.__IR_DATA_MS__ = 1;",
  'window.__LOG_FILE__ = "fixture.log";',
  "",
].join("\n"));
fs.writeFileSync(out + "/jobs.js", 'window.__IR_JOBS__ = {"library":{"phase":"ready","receivedBytes":2207050,"totalBytes":2207050,"updatedAt":' + NOW + ',"error":"","hasCache":true,"fetchedAt":' + (NOW - DAY) + ',"count":521,"downloaded":false},"groups":{"phase":"done","token":0,"error":"","updatedAt":' + NOW + ',"count":0}};\n');

// 保留一份 0.4 老格式 options，覆盖真实机器升级时的迁移路径。
// 旧排序标识只在“已保存配置”的输入里出现；模型 ID 与当前库保持一致。
const legacySchemes = [{
  builtin: true, enabled: true, id: "builtin-endurance", name: "IR按模型续航", slug: "ir-endurance",
  steps: [
    { main: "free", sub: null }, { main: "freePlan", sub: "soon24h" }, { main: "plan", sub: "soon24h" },
    { main: "freePlan", sub: "soon7d" }, { main: "plan", sub: "soon3d" }, { main: "freePlan", sub: null },
    { main: "plan", sub: null }, { main: "paid", sub: "durable" },
  ],
}];
const bridge = [
  "const clone = (value) => JSON.parse(JSON.stringify(value));",
  "window.__UI_WRITES__ = [];",
  "window.__UI_OPTIONS__ = { schemes: " + JSON.stringify(legacySchemes) + ", groupPlans: [], typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {}, irConfigChangedAt: 0, settings: {} };",
  "window.magpie = {",
  "  ready: Promise.resolve(), visible: true,",
  "  options: {",
  "    async get() { return clone(window.__UI_OPTIONS__); },",
  "    async set(value) { window.__UI_WRITES__.push(clone(value)); window.__UI_OPTIONS__ = clone(value); return clone(value); }",
  "  }",
  "};",
  "",
].join("\n");
fs.writeFileSync(out + "/_magpie-bridge.js", bridge);

let html = fs.readFileSync(source + "/index.html", "utf8");
html = html.replace('  <script src="_magpie/bridge.js"></script>\n', "");
html = html.replace('  <script src="data.js"></script>\n', '  <script src="data.js"></script>\n  <script src="_magpie-bridge.js"></script>\n');
fs.writeFileSync(out + "/index.html", html);
console.log("fixture rows:", rows.length, "visible preview groups:", data.previewGroups.length);
console.log(html.match(/<script[^>]*>/g).join("\n"));
