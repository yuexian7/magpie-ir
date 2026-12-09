// 离线渲染夹具：用真实 page/index.html + app.js + app.css 渲染合成数据，
// 不读写真实 data.js、不连 magpie、不触碰账号与设置。
// 用法：node research/layout-render-fixture.mjs [--port 0]
// 打开打印出的 /page/index.html?tab=settings 或 ?tab=rules 检查布局。
import http from "node:http";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {tempRoot,fakeGateway,readAsset,history} from "./fp-test-support.mjs";
import {managePageFingerprint} from "../lib/fp-host.mjs";

const WORK=tempRoot("ir-fp-browser-layout-");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PAGE = join(ROOT, "page");
const read = (name) => readFileSync(join(PAGE, name), "utf8");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

const now = Date.now();
const H = 3600000, D = 86400000;
const TYPES = { free: "免费", freePlan: "免费套餐", plan: "订阅套餐", paid: "按量付费" };
const FALLBACK_COLUMNS = [
  { key: "billing", label: "计费方式（规则 1）", options: { any: { name: "不限制" }, free: { name: "免费" }, freePlan: { name: "免费套餐" }, plan: { name: "订阅套餐" }, paid: { name: "按量付费" }, freeAndFreePlan: { name: "免费 + 免费套餐" }, freePlanAndPlan: { name: "免费套餐 + 订阅套餐" } } },
  { key: "account", label: "模型筛选（规则 2）", options: { any: { name: "不限制" }, dropPricey: { name: "去掉贵模型" }, keepPricey: { name: "只留贵模型" }, dropStrong: { name: "去掉强模型" }, keepWeak: { name: "只留弱模型" }, accountPriciest: { name: "每个账户留最贵" }, accountSmartest: { name: "每个账户留最强" } } },
  { key: "filter", label: "适用额度（规则 3）", options: { any: { name: "不限制" }, expiring: { name: "即将过期" }, expiring24h: { name: "24 小时内过期" }, expiring3d: { name: "3 天内过期" }, expiring7d: { name: "7 天内过期" }, contextOver272k: { name: "上下文超过 272k" }, contextMax272k: { name: "上下文不超过 272k" } } },
  { key: "sort", label: "排序（规则 4）", options: { order: { name: "组内原顺序" }, soonest: { name: "最快过期优先" }, expiringEnduranceMost: { name: "过期额度续航最多" }, totalEnduranceMost: { name: "总续航最多" }, pricey: { name: "最贵优先" }, cheap: { name: "最便宜优先" }, smartest: { name: "能力最强" }, speed: { name: "首字最快" }, durable: { name: "1 额度最耐用" } } },
];
function columnsFromRealData() {
  try {
    const text = read("data.js");
    const json = JSON.parse(text.replace(/^window\.__IR_DATA__\s*=\s*/, "").replace(/;\s*$/, ""));
    if (Array.isArray(json.ruleColumns) && json.ruleColumns.length) return json.ruleColumns;
  } catch {}
  return FALLBACK_COLUMNS;
}
const RULE_COLUMNS = process.argv.includes("--fingerprint") ? FALLBACK_COLUMNS : columnsFromRealData();

// 合成供应商与模型：长名字、长账号、长单位都在，用来验证换行与不溢出。
function model(id, name, extra = {}) {
  return { id, apiId: id, name, rate: 1, free: false, type: "paid", scope: "general", scopeWindows: null,
    spend: 0, tokens: 120000, cacheHit: 0.42, perUnit: 30000, perUnitMix: 30000, perUnitSource: "measured",
    stale: false, confidence: 0.8, quotaLeft: 1200, totalLeft: 1200, expiringLeft: 400, expiringAt: now + 5 * H,
    expiringTokens: 400 * 30000, totalTokens: 1200 * 30000, perUnitFrom: null, cost: 1, context: 272000,
    account: "", actual: false, price: 0.12, intelligence: 72.4, libraryId: id, ...extra };
}
function quota(id, name, left, at, extra = {}) {
  return { id, name, left, total: left * 2, used: left, unit: "积分", at, display: "", isAgg: false, hasLimit: true,
    expiringLeft: left, expiryAmount: left, expiryRemaining: left, scope: "timed", models: [], events: [],
    expiryLabel: name, expirySource: "provider", expiryBasis: "", expiryAmountRaw: String(left), expiryTimeRaw: "", ...extra };
}
const rows = [
  { key: "north|team@north-shore-laboratory.internal", providerId: "north", providerName: "北岸实验室 North Shore Labs", account: "team@north-shore-laboratory.internal", accountKey: "north-1", plan: "team", unit: "credits (monthly 2.38)",
    models: [
      model("kimi-k3-long-context-preview", "Kimi K3 长上下文预览版", { intelligence: 78.6, tps: 128, ttft: 480, type: "freePlan", rate: 2, perUnit: 15000, perUnitMix: 15000, quotaLeft: 640, totalLeft: 640, totalTokens: 640 * 15000 }),
      model("deepseek-flash", "DeepSeek Flash", { intelligence: 61.2, tps: 96, ttft: 260, perUnit: 30000, quotaLeft: 320 }),
      model("gpt-5-2-codex-max-preview-2026", "gpt-5.2-codex-max-preview-2026-very-long-name", { intelligence: 84.1, tps: 42, ttft: 1200, type: "paid", rate: 3, perUnit: 9000, perUnitMix: 9000, quotaLeft: 90, totalLeft: 90, totalTokens: 90 * 9000 }),
    ],
    modelCount: 3, totalSpend: 312.5, totalTokens: 8640000, cacheHit: 0.51, hasSpend: true, reqs: 210, fromDay: "2026-02-01", toDay: "2026-02-27",
    quotas: [quota("m-1", "今日发放额度", 640, now + 5 * H), quota("m-2", "月度合计额度", 1280, now + 12 * D)],
    quotaPick: "m-1", quotaAuto: "m-1", quotaLock: false, totalLeft: 640, totalQuota: 1280, totalUsed: 640, totalAt: now + 5 * H,
    expiringRaw: "640", expiringLeft: 640, expiringAt: now + 5 * H, expiringEvents: [], expiringLabel: "今日发放额度",
    expiringAmountRaw: "640", expiringTimeRaw: "", expiringSource: "provider", expiringBasis: "",
    timedChoices: [quota("t-1", "限时体验额度（7 天）", 200, now + 6 * D)], limitedChoices: [quota("l-1", "专属模型额度", 50, now + 2 * D)] },
  { key: "baizhi|", providerId: "baizhi", providerName: "baizhi", account: "", accountKey: "baizhi", plan: "", unit: "元",
    models: [
      model("gpt-5-2", "gpt-5.2", { intelligence: 80.3, tps: 55, ttft: 900, type: "plan", rate: 1.5, perUnit: 20000, perUnitMix: 20000, quotaLeft: 480, totalLeft: 480, totalTokens: 480 * 20000 }),
      model("claude-opus-5-1-thinking", "Claude Opus 5.1 Thinking", { intelligence: 88.9, tps: 31, ttft: 1500, type: "paid", rate: 4, perUnit: 7500, perUnitMix: 7500, quotaLeft: 260, totalLeft: 260, totalTokens: 260 * 7500 }),
      model("gemini-3-pro", "Gemini 3 Pro", { intelligence: 76.5, tps: 140, ttft: 300, type: "free", free: true, perUnit: null, perUnitMix: null, perUnitSource: "none", quotaLeft: null, totalLeft: null, totalTokens: null }),
    ],
    modelCount: 3, totalSpend: 88.2, totalTokens: 2400000, cacheHit: 0.33, hasSpend: true, reqs: 74, fromDay: "2026-02-10", toDay: "2026-02-27",
    quotas: [], quotaPick: null, quotaAuto: null, quotaLock: false, totalLeft: 480, totalQuota: null, totalUsed: 0, totalAt: null,
    expiringRaw: "", expiringLeft: null, expiringAt: null, expiringEvents: [], expiringLabel: null,
    expiringAmountRaw: "", expiringTimeRaw: "", expiringSource: "", expiringBasis: "", timedChoices: [], limitedChoices: [] },
  { key: "dumate|", providerId: "dumate", providerName: "dumate", account: "", accountKey: "dumate", plan: "", unit: "积分",
    models: [model("kimi-k31", "kimi-k31", { intelligence: 69.8, tps: 88, ttft: 520, type: "freePlan", rate: 1, perUnit: 25000, perUnitMix: 25000, quotaLeft: 900, totalLeft: 900, totalTokens: 900 * 25000 })],
    modelCount: 1, totalSpend: 12, totalTokens: 900000, cacheHit: 0.2, hasSpend: true, reqs: 30, fromDay: "2026-02-20", toDay: "2026-02-27",
    quotas: [], quotaPick: null, quotaAuto: null, quotaLock: false, totalLeft: 900, totalQuota: null, totalUsed: 0, totalAt: null,
    expiringRaw: "", expiringLeft: null, expiringAt: null, expiringEvents: [], expiringLabel: null,
    expiringAmountRaw: "", expiringTimeRaw: "", expiringSource: "", expiringBasis: "", timedChoices: [], limitedChoices: [] },
];
const previewGroups = [
  { id: "all-models", name: "All Models", routing: "IR/Smart", affinity: "自动", context: "自动",
    models: [
      { placed: "north/kimi-k3-long-context-preview", provider: "north", model: "kimi-k3-long-context-preview", via: null },
      { placed: "north/deepseek-flash", provider: "north", model: "deepseek-flash", via: null },
      { placed: "north/gpt-5-2-codex-max-preview-2026", provider: "north", model: "gpt-5-2-codex-max-preview-2026", via: null },
      { placed: "baizhi/gpt-5-2", provider: "baizhi", model: "gpt-5-2", via: null },
      { placed: "baizhi/claude-opus-5-1-thinking", provider: "baizhi", model: "claude-opus-5-1-thinking", via: null },
      { placed: "baizhi/gemini-3-pro", provider: "baizhi", model: "gemini-3-pro", via: null },
      { placed: "dumate/kimi-k31", provider: "dumate", model: "kimi-k31", via: null },
    ] },
  { id: "select", name: "Select 路由组", routing: "按顺序", affinity: "自动", context: "自动",
    models: [{ placed: "baizhi/gpt-5-2", provider: "baizhi", model: "gpt-5-2", via: null }] },
];
const schemes = [
  { id: "builtin-smart", name: "Smart", builtin: true, enabled: true, slug: "Smart", steps: [
    { billing: "free", account: "dropWeak", filter: "any", sort: "smartest" },
    { billing: "freePlanAndPlan", account: "accountSmartest", filter: "expiring24h", sort: "soonest" },
    { billing: "paid", account: "any", filter: "any", sort: "durable" },
    { billing: "any", account: "any", filter: "any", sort: "order" },
  ] },
  { id: "s-layout", name: "布局核对方案", builtin: false, enabled: true, slug: "layout", steps: [
    { billing: "any", account: "any", filter: "contextMax272k", sort: "totalEnduranceMost" },
    { billing: "any", account: "any", filter: "any", sort: "cheap" },
  ] },
];
const data = {
  v: "0.8.1", units: { chinese: true, currency: "cny" }, archiveOn: true, reqCap: 100, minReq: 5, staleDays: 30,
  schemes, main: [], sub: [], typeNames: TYPES, ruleColumns: RULE_COLUMNS,
  typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {}, actualModels: {},
  groupPlans: [], fpBank: { count: 120, builtAt: now - 3 * D }, currentGroups: [],
  routingData: { modelInfo: {}, avoid: {} }, previewGroups, modelLibrary: { count: 340, fetchedAt: now - 2 * D }, rows, logFile: "C:/ir-test/ir.log",
};
for (const r of rows) for (const m of r.models) data.routingData.modelInfo[r.providerId + "|" + m.apiId] = { tps: m.tps, ttft: m.ttft, intelligence: m.intelligence, price: m.price };

const state = { options: null, bridgeToken: 0, fingerprint:null };
const SYNTHETIC=await fakeGateway({rows,hold:true});
let dispatch=Promise.resolve();
function dispatchFingerprint(){
  dispatch=dispatch.catch(()=>{}).then(async()=>{
    const opts=state.options||{};
    const job=await managePageFingerprint({root:WORK,request:opts.irFingerprint,cancel:opts.irFingerprintCancel,gateway:SYNTHETIC.url});
    if(job)state.fingerprint=job;
  });
  return dispatch;
}
const workerPoll=setInterval(()=>{void dispatchFingerprint().catch(()=>{state.fingerprint={token:state.options?.irFingerprint?.token,phase:"error",error:"合成测试收割失败"};});},200);
function optionsPayload() {
  return {
    schemes, groupPlans: [], settings: { hideEmpty: false, balanceProbe: false, upstreamGuard: true, upstreamKeywords: ["API不可调用"], messageGuard: false, messageKeywords: [], imageDedupe: true, imageNormalize: false, compressOn: false },
    irConfigChangedAt: now, irRefreshAt: 0, typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {}, actualModels: {}, abilityScores: {}, quotaFlips: {},
  };
}
function jobsPayload() {
  const tested = state.bridgeToken > 0;
  return tested
    ? { bridge: { phase: "connected", connected: true, checkedAt: now, peer: "dsh 0.8.1 · 127.0.0.1", error: "", token: state.bridgeToken } }
    : { bridge: { phase: "disconnected", connected: false, checkedAt: now - 60000, peer: "", error: "", token: 0 } };
}
const BRIDGE_STUB = [
  "window.magpie = {",
  "  ready: Promise.resolve(),",
  "  options: {",
  "    get: async () => (await fetch(\"/__options\")).json(),",
  "    set: async (next) => (await fetch(\"/__options\", { method: \"POST\", headers: { \"Content-Type\": \"application/json\" }, body: JSON.stringify(next) })).json(),",
  "  },",
  "};",
].join("\n");
const versionScript = 'window.__IR_DATA_V__ = "fixture-v1"; window.__IR_DATA_AT__ = "' + new Date(now).toISOString() + '"; window.__IR_DATA_CHECKED__ = ' + now + '; window.__IR_DATA_OK__ = true; window.__IR_LOG_FILE__ = "C:/ir-test/ir.log";';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = decodeURIComponent(url.pathname);
  const send = (type, body) => { res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
  if (path === "/__options" && req.method === "GET") { state.options = state.options || optionsPayload(); return send("application/json", JSON.stringify(state.options)); }
  if (path === "/__options" && req.method === "POST") {
    let body = ""; for await (const chunk of req) body += chunk;
    let next = {}; try { next = JSON.parse(body || "{}"); } catch {}
    if (Number(next.irBridgeTestAt) > state.bridgeToken) state.bridgeToken = Number(next.irBridgeTestAt);
    state.options = { ...(state.options || optionsPayload()), ...next };
    await dispatchFingerprint();
    return send("application/json", JSON.stringify(state.options));
  }
  if (path.endsWith("/_magpie/bridge.js")) return send(MIME[".js"], BRIDGE_STUB);
  if (path === "/page/data.js") return send(MIME[".js"], "window.__IR_DATA__ = " + JSON.stringify(data) + ";");
  if (path === "/page/data-version.js") return send(MIME[".js"], versionScript);
  if (path === "/__fp-observation") {const {chats,accounts,aborted,models}=SYNTHETIC.seen;return send("application/json",JSON.stringify({seen:{chats,accounts,aborted,models},job:state.fingerprint,records:history(WORK)}));}
  if (path === "/__fp-release" && req.method === "POST") {SYNTHETIC.release();return send("application/json",JSON.stringify({ok:true}));}
  if (path === "/__fp-hold" && req.method === "POST") {SYNTHETIC.hold();return send("application/json",JSON.stringify({ok:true}));}
  if (path === "/page/jobs.js") return send(MIME[".js"], "window.__IR_JOBS__ = " + JSON.stringify({...jobsPayload(),...(state.fingerprint?{fingerprint:state.fingerprint}:{})}) + ";");
  if (path === "/page/fp-progress.js") return send(MIME[".js"],readAsset(WORK,"fp-progress.js","window.__IR_FP_PROGRESS__ = null;"));
  if (path === "/page/fingerprints.js") return send(MIME[".js"],readAsset(WORK,"fingerprints.js","window.__IR_FINGERPRINTS__ = {records:[]};"));
  const file = path.replace(/^\/page\//, "");
  if (!file || file.includes("..") || file.includes("/")) { res.writeHead(404); return res.end("not found"); }
  try { return send(MIME[extname(file)] || "application/octet-stream", read(file)); } catch { res.writeHead(404); return res.end("not found"); }
});
const portArg = process.argv.indexOf("--port");
server.listen(portArg > 0 ? Number(process.argv[portArg + 1]) : 0, "127.0.0.1", () => {
  const { port } = server.address();
  console.log("FIXTURE http://127.0.0.1:" + port + "/page/index.html");
  console.log("TABS  ?tab=endurance | ?tab=rules | ?tab=settings | ?tab=fingerprint");
  console.log("SYNTHETIC_WORKER "+WORK+" GATEWAY "+SYNTHETIC.url);
});
process.on("SIGINT",async()=>{clearInterval(workerPoll);await dispatch;const opts=state.options||{};await managePageFingerprint({root:WORK,request:opts.irFingerprint,cancel:{of:opts.irFingerprint?.token},gateway:SYNTHETIC.url});await SYNTHETIC.close();server.closeAllConnections();server.close(()=>process.exit(0));});
