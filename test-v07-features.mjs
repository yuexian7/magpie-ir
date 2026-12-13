// 0.7 需求的行为测试：额度 0 的口径、决策模型排除、近似档与估算缓存、
// 隐藏/停用过滤、路由组批量编辑、指纹测试链路（全部离线，不碰 magpie）。
import { createServer } from "node:http";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collect, emptyIndex, APPROX_DEFAULT, ESTIMATE_TTL_DAYS, decisionModel, decisionProvider } from "./lib/endurance.mjs";
import { fingerprintRecord, FP_TOP, FP_HISTORY, ROUND_SIZE } from "./lib/fingerprint.mjs";
import { createModelIndex, modelMetrics } from "./lib/model-library.mjs";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}

const NOW = Date.parse("2026-12-05T06:00:00Z");
const TODAY = new Date(NOW).toISOString().slice(0, 10);

// ---------- 1. 决策模型与近似档的常量口径 ----------
eq("默认近似档是 3 万", APPROX_DEFAULT, 30000);
eq("估算缓存有效期 30 天", ESTIMATE_TTL_DAYS, 30);
ok("decide 供应商被认出", decisionProvider(null, { decide: true }));
ok("decides 模型被认出", decisionModel({ id: "p" }, { decide: true }, { id: "jev-classifier", decides: true }));
ok("jev- 前缀被认出", decisionModel({ id: "p" }, { decide: true }, { id: "jev-1.13-free" }));
// jev / decision 这类模型本身就是 System One 的，供应商有没有打标记都不该被路由。
ok("供应商没打标记时 jev 模型仍被排除", decisionModel({ id: "p" }, {}, { id: "jev-1.13-free" }) === true);
// magpie 的 providers.json 把 decide 写成 decide 服务地址，不是 true。
ok("decide 是地址时也算决策供应商", decisionProvider(null, { decide: "https://opencode.ai/zen/v1" }));
ok("地址型决策供应商下的 jev 模型被排除", decisionModel(null, { decide: "https://opencode.ai/zen/v1" }, { id: "jev-1.13-free" }));
ok("同一供应商下的正规模型不受影响", decisionModel(null, { decide: "https://opencode.ai/zen/v1" }, { id: "deepseek-v4.1-flash-free" }) === false);
ok("没打标记的 jev 路由模型也排除", decisionModel({}, {}, { id: "typesafe/jev-router" }));
ok("名字带 decision 的分类模型排除", decisionModel({ decide: true }, {}, { id: "intern-decision-4b", name: "intern-decision-4b" }));
ok("Cloudflare 的 clef 分类模型排除", decisionModel({ decide: true }, {}, { id: "@cf/cloudflare/clef" }));
ok("正规模型不被误伤", decisionModel({}, {}, { id: "models/gemini-4-hydrogen" }) === false);

// ---------- 2. 行构建：0 额度、隐藏、决策模型、近似档、缓存 ----------
const model = (id, over = {}) => ({ id, apiId: id, name: id.toUpperCase(), rate: 1, cost: { input: 1, output: 2 }, ...over });
function ctxOf(over = {}) {
  const ix = emptyIndex();
  return {
    nowMs: NOW,
    providersJson: { providers: [{ id: "p", models: ["m", "m2"], decide: true }], groups: [] },
    pluginProviders: [{
      id: "p", name: "P", decide: true,
      accounts: [{ accountId: "a" }],
      models: [model("m"), model("m2", { decides: true }), model("hidden-one"), model("jev-classifier", { decides: true })],
    }],
    quota: { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 1000, display: "已用 1000 / 1000 积分" }] } } },
    quotaHistory: {}, creditsDaily: {}, settings: {}, ix, typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {},
    ...over,
  };
}
const rowOf = (data, key = "p|a") => data.rows.find((r) => r.key === key) || null;
const modelOf = (row, id) => (row?.models || []).find((m) => m.id === id) || null;

// 隐藏供应商：off / hidden 都不该出现。
{
  const data = collect(ctxOf({ providersJson: { providers: [{ id: "p", models: ["m"], off: true }], groups: [] } }));
  eq("停用的供应商不出现在续航里", data.rows.length, 0);
  const data2 = collect(ctxOf({ providersJson: { providers: [{ id: "p", models: ["m"], hidden: true }], groups: [] } }));
  eq("隐藏的供应商不出现在续航里", data2.rows.length, 0);
}

{
  const data = collect(ctxOf());
  const row = rowOf(data);
  ok("有行", !!row);
  eq("决策模型不进续航行", (row?.models || []).map((m) => m.id), ["m"]);
  ok("未启用的模型（不在 providers.json.models 里）不进续航行", !(row?.models || []).some((m) => m.id === "hidden-one"));
  const m = modelOf(row, "m");
  ok("无样本时走近似档", m && m.perUnitSource === "approx");
  eq("近似档按 3 万 token / 额度", m && m.perUnit, APPROX_DEFAULT);
  eq("近似档下 0 余额的续航是 0", m && m.totalTokens, 0);
  eq("没有到期事件时到期续航仍为未知", m && m.expiringTokens, null);
  eq("collect 报出默认近似档", data.approxDefault, APPROX_DEFAULT);
}

// 有样本时优先样本，不用近似档。
{
  const ix = emptyIndex();
  ix.days[TODAY] = { "p|a|m": { in: 1000, out: 500, cr: 0, cw: 0, reqs: 40, hitReqs: 40, credits: 10, creditReqs: 40, ms: 0, ttft: 0, last: NOW } };
  const data = collect(ctxOf({ ix }));
  const m = modelOf(rowOf(data), "m");
  ok("样本可用时不走近似档", m && m.perUnitSource !== "approx");
  ok("样本换算率是正数", m && m.perUnit > 0);
}

// 估算缓存：样本没了也要能用上次算出来的换算率。
{
  const cache = { models: { "p|a|m": { perUnit: 12345, mix: 12345, factor: 1, source: "measured", rate: 1, at: NOW - 86400_000 } } };
  const m = modelOf(rowOf(collect(ctxOf({ estimateCache: cache }))), "m");
  ok("缓存命中被认出", m && m.perUnitSource === "cached");
  eq("缓存换算率被沿用", m && m.perUnit, 12345);
  const stale = { models: { "p|a|m": { perUnit: 12345, rate: 1, at: NOW - (ESTIMATE_TTL_DAYS + 1) * 86400_000 } } };
  const m2 = modelOf(rowOf(collect(ctxOf({ estimateCache: stale }))), "m");
  ok("过期缓存不沿用", m2 && m2.perUnitSource !== "cached");
  const rateMismatch = { models: { "p|a|m": { perUnit: 12345, rate: 99, at: NOW } } };
  const m3 = modelOf(rowOf(collect(ctxOf({ estimateCache: rateMismatch }))), "m");
  ok("倍率变了缓存不沿用", m3 && m3.perUnitSource !== "cached");
}

// 手动近似值优先于近似档；旧版偷偷写进去的 1 万不再当成手选。
{
  const m = modelOf(rowOf(collect(ctxOf({ perUnitDefaults: { "p|a": 500000 } }))), "m");
  ok("手选近似值被采用", m && m.perUnit === 500000);
  ok("手选近似值不标成样本", m && m.perUnitSource !== "measured");
}

// ---------- 3. 指纹记录与多轮合并（本地假网关，不出网） ----------
eq("每轮并发 3 个请求", ROUND_SIZE, 3);
eq("候选只留前 10", FP_TOP, 10);
eq("历史只留 100 条", FP_HISTORY, 100);
{
  const rec = fingerprintRecord({ providerId: "p", account: "a", modelId: "m", rounds: 2, decision: "scored", prediction: "x", results: Array.from({ length: 14 }, (_, i) => ({ model: "m" + i })), samples: Array.from({ length: 20 }, () => ({ ok: true })) });
  eq("记录裁到前 10 个候选", rec.results.length, FP_TOP);
  eq("记录裁到 12 条样本", rec.samples.length, 12);
  eq("记录带账号与模型", [rec.providerId, rec.account, rec.modelId, rec.rounds], ["p", "a", "m", 2]);
  ok("记录有时间戳", Number.isFinite(rec.at));
}

// 假网关：每个请求回一段带数字的回答，验证并发、轮次与合并。
{
  let hits = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      hits++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "答案是 42 和 7，总共 49。" } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/v1/chat/completions";
  const { runFingerprint } = await import("./lib/fingerprint.mjs");
  const calls = [];
  const detector = {
    analyze(outputs) {
      calls.push(outputs.length);
      return {
        decision: "scored",
        used_outputs: outputs.length,
        results: [
          { model: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", family: "deepseek", score: 0.8, probability: 0.8 },
          { model: "other-model", display_name: "Other", family: "other", score: 0.2, probability: 0.2 },
        ],
      };
    },
  };
  const out = await runFingerprint({ url, model: "p/m", account: "a", rounds: 2, detector });
  eq("两轮各发 3 个请求", calls, [3, 3]);
  eq("网关收到 6 次请求", hits, 6);
  eq("合并后取第一名为预测", out.prediction, "deepseek-v4.1-flash");
  eq("合并后候选按平均分排序", out.results.map((r) => r.model), ["deepseek-v4.1-flash", "other-model"]);
  eq("合并记录轮次覆盖", out.results[0].rounds, 2);
  ok("样本被记录", out.samples.length === 6 && out.samples.every((s) => s.ok));
  eq("总轮次报回", out.rounds, 2);
  server.close();
}

// 取消：先由真实 HTTP 完整请求建立第一轮 barrier，再 abort。
// 120ms 不保证 fetch 已到服务端；不以 sleep 推断请求/迟响应是否完成。
{
  let hits = 0, analyzed = 0;
  const held = [], sockets = new Set(), events = [];
  let arrived;
  const firstRound = new Promise((resolve) => { arrived = resolve; });
  // 上界只用于失败诊断，绝不作为“没有下一轮”的成功判据。
  async function bounded(promise, stage) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(stage + " 超时：hits=" + hits + " held=" + held.length + " analyzed=" + analyzed)), 8000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const server = createServer((req, res) => {
    const entry = { res, closed: new Promise((resolve) => res.once("close", resolve)) };
    held.push(entry);
    req.on("data", () => {});
    req.on("end", () => {
      hits++;
      if (hits === ROUND_SIZE) arrived();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const ac = new AbortController();
  let pending;
  try {
    await bounded(new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)), "监听");
    const url = "http://127.0.0.1:" + server.address().port + "/v1/chat/completions";
    const { runFingerprint } = await import("./lib/fingerprint.mjs");
    const detector = { analyze() { analyzed++; return { decision: "scored", used_outputs: 3, results: [{ model: "x", score: 1 }] }; } };
    pending = runFingerprint({ url, model: "p/m", account: "a", rounds: 3, detector, signal: ac.signal,
      onProgress: (event) => events.push(event) });
    await bounded(firstRound, "第一轮三个真实 HTTP 请求到达");
    eq("abort 前完整收到第一轮", hits, ROUND_SIZE);
    eq("abort 前没有比对", analyzed, 0);
    ac.abort();
    const out = await bounded(pending, "取消终局");
    const snapshot = JSON.stringify(out);
    eq("取消后标记 cancelled", out.cancelled, true);
    eq("取消后不进行比对", analyzed, 0);
    eq("取消后只发了第一轮的 3 个请求", hits, 3);
    ok("取消后没有成功样本", out.samples.length > 0 && out.samples.every((s) => !s.ok));
    eq("取消后候选为空", out.results.length, 0);
    eq("只有第一轮启动过三个 attempt", events.filter((e) => e.event === "attempt-start").map((e) => e.roundIndex), [1, 1, 1]);
    // 终局后才释放全部迟响应；逐连接收集 close，不能用 800ms 后退出代替。
    const late = held.slice();
    for (const { res } of late) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "答案是 42。" } }] }));
    }
    await bounded(Promise.all(late.map((e) => e.closed)), "迟响应连接收尾");
    eq("迟响应后仍没有后续 HTTP 请求", hits, 3);
    eq("全部迟响应已收集", held.length, 3);
    eq("迟响应后 detector 仍未调用", analyzed, 0);
    eq("迟响应没有改写取消终局", JSON.stringify(out), snapshot);
    eq("迟响应后没有新 attempt", events.filter((e) => e.event === "attempt-start").length, 3);
  } finally {
    ac.abort();
    for (const { res } of held) res.destroy();
    const closed = server.listening ? new Promise((resolve) => server.close(resolve)) : Promise.resolve();
    for (const socket of sockets) socket.destroy();
    await bounded(Promise.all([closed, pending?.catch(() => {})]), "HTTP 清理");
  }
}

// 参考库更新：先写临时文件，成功才替换；失败不动旧缓存。
{
  const { refreshFpBank } = await import("./lib/fingerprint.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ir-bank-"));
  const cache = join(dir, "data.bin");
  writeFileSync(cache, "OLD");
  const stages = [];
  const good = await refreshFpBank(cache, {
    onProgress: (p) => stages.push(p.stage),
    loader: async ({ cache: target }) => { writeFileSync(target, "NEW"); return { builtAt: "2027-01-01T00:00:00.000Z" }; },
  });
  eq("更新成功", good.ok, true);
  eq("返回新库构建时间", good.builtAt, "2027-01-01T00:00:00.000Z");
  eq("新库已替换旧缓存", readFileSync(cache, "utf8"), "NEW");
  ok("更新过程有进度", stages[0] === "download" && stages.includes("swap"));
  const bad = await refreshFpBank(cache, {
    loader: async ({ cache: target }) => { writeFileSync(target, "HALF"); throw new Error("network down"); },
  });
  eq("下载失败不报成功", bad.ok, false);
  ok("失败原因带回", /network down/.test(bad.error));
  eq("失败不覆盖旧缓存", readFileSync(cache, "utf8"), "NEW");
  ok("失败不留临时文件", !existsSync(cache + ".next"));
}

// ---------- 4. 宿主：批量编辑路由组、估算缓存落盘、指纹历史发布 ----------
const SRC = dirname(fileURLToPath(import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "ir-v07-"));
const CFG = join(WORK, "cfg");
mkdirSync(CFG);
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
// 复制过来的 page/ 带着上一轮的产物（data.js / data-version.js / jobs.js）。
// 留着它们，宿主会以为「这轮已经刷过了」直接跳过，测到的就是旧数据。
for (const f of ["data.js", "data-version.js", "jobs.js", "fingerprints.js"]) {
  const p = join(WORK, "page", f);
  if (existsSync(p)) renameSync(p, p + ".fixture-retained");
}
const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
write("providers.json", {
  providers: [{ id: "p", models: ["m"] }],
  groups: [
    { id: "g1", name: "组一", routing: "IR/smart", placed: ["p/m"], members: [] },
    { id: "g2", name: "组二", routing: "IR/smart", placed: [], members: [] },
    { id: "g3", name: "隐藏组", hidden: true, routing: "IR/smart", placed: [], members: [] },
  ],
  groupOrder: ["g1", "g2", "g3"],
});
write("plugin-providers.json", [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] }]);
write("quotas.json", { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 1000, display: "已用 1000 / 1000 积分" }] } } });
write("quota-history.json", {});
write("credits-daily.json", {});
write("settings.json", {});
// 两条真实样本：宿主刷新时才能算出换算率并落盘估算缓存。
writeFileSync(join(CFG, "usage.jsonl"), [0, 1].map((i) => JSON.stringify({
  provider: "p", providerAccount: "a", served: "m",
  t: new Date(NOW - i * 60000).toISOString(),
  in: 1200 + i, out: 300, cache_read: 0, cache_write: 0, ms: 900, ttft_ms: 400, credits: 1.5,
}) + "\n").join(""), "utf8");
let options = {
  disableModelLibrary: true,
  manualPollMs: 20,
  slowMs: 100000,
  irRefreshAt: 0,
  schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }],
  perUnitDefaults: { "p|a": 10000 },
  actualModels: { "p|a|m": { id: "m-actual", name: "M 实际", at: 1700000000000 } },
  settings: {},
};
function publish() {
  const tmp = join(CFG, "plugins.tmp");
  writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  // Windows 上宿主进程可能正读着 plugins.json，重命名会短暂 EPERM，重试几次就好。
  const dest = join(CFG, "plugins.json");
  for (let i = 0; ; i++) {
    try { renameSync(tmp, dest); return; } catch (e) {
      if (i >= 40 || (e.code !== "EPERM" && e.code !== "EACCES" && e.code !== "EBUSY")) throw e;
      const until = Date.now() + 25; while (Date.now() < until) {}
    }
  }
}
publish();
const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default({ directory: CFG }, options);
async function waitFor(fn, name, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    let value = null;
    try { value = fn(); } catch { value = null; }
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  fail++; console.log("FAIL 超时", name);
  return null;
}
const dataOf = () => JSON.parse(readFileSync(join(WORK, "page", "data.js"), "utf8").replace(/^window\.__IR_DATA__\s*=\s*/, "").replace(/;\s*$/, ""));

const data = await waitFor(() => (existsSync(join(WORK, "page", "data.js")) ? dataOf() : null), "首轮数据");
// data.js 先落盘，估算缓存与指纹脚本随后写；等它们出现再断言，免得测到写盘顺序。
await waitFor(() => (existsSync(join(WORK, "page", "fingerprints.js")) ? true : null), "指纹脚本");
await waitFor(() => (existsSync(join(WORK, ".ir-estimates.json")) ? true : null), "估算缓存");
ok("旧版 1 万的默认值被丢掉", data && !(data.perUnitDefaults || {})["p|a"]);
ok("隐藏路由组不进页面数据", data && !(data.groups || []).some((g) => g.id === "g3"));
ok("指纹历史脚本已发布", existsSync(join(WORK, "page", "fingerprints.js")));
// 指定过实际模型的行，页面数据里要带着它，界面才能标出来。
const actualModel = data && data.rows[0] && data.rows[0].models[0] && data.rows[0].models[0].actual;
eq("实际模型带到了页面数据", actualModel && actualModel.id, "m-actual");
// 指定了实际模型后，能力与价格要按实际模型去模型库比对，不是原 ID。
const libFixture = {
  updatedAt: "2026-01-01",
  models: [
    { id: "m", name: "M 原厂", prices: { usd: { cacheRead: 1 } }, abilityIndex: 10 },
    { id: "m-actual", name: "M 实际", prices: { usd: { cacheRead: 9 } }, abilityIndex: 90 },
  ],
};
const libIndex = createModelIndex(libFixture);
eq("原 ID 按原厂价格", modelMetrics({ id: "m" }, libIndex.lookup({ id: "m" })).price, 1);
const probeRow = { id: "m", name: "M" };
const withActual = { ...probeRow, id: "m-actual", apiId: "m-actual", name: "M 实际" };
const metricsActual = modelMetrics(withActual, libIndex.lookup(withActual));
eq("实际模型换成它自己的价格", metricsActual.price, 9);
eq("实际模型换成它自己的能力分（abilityIndex）", metricsActual.intelligence, 90);

ok("估算缓存已落盘", existsSync(join(WORK, ".ir-estimates.json")) && Object.keys(JSON.parse(readFileSync(join(WORK, ".ir-estimates.json"), "utf8")).models || {}).length > 0);

// 批量编辑：一次改多个组的上下文窗口与路由方式。
{
  const token = Date.now();
  options = { ...options, irGroupEdit: { token, ids: ["g1", "g2"], patch: {
    context: 128000, routing: "IR/cheap", affinity: "off",
    note: "批量说明", family: "gpt", effort: "high", classifier: "group/code", pick: "p/m",
    sink: true, noSink: false, firstToken: 1200, patience: 2, compact: 90000,
    classifyImage: true, unlists: false, levels: ["low", "high"], match: ["*flash*"],
    off: ["p/hidden-one"], fast: ["p/m"], ultra: ["p/m2"],
    classifierMore: ["group/extra"], classifyPrompt: "分类说明", disabled: false,
    redact: "secret", template: "tpl", rules: [{ when: "x", group: "g" }],
    weights: { quality: 1 }, effortMaps: { high: "p/m" },
  } } };
  publish();
  await new Promise((r) => setTimeout(r, 1600));
  const providers = JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
  const g1 = providers.groups.find((g) => g.id === "g1");
  const g2 = providers.groups.find((g) => g.id === "g2");
  const g3 = providers.groups.find((g) => g.id === "g3");
  eq("批量编辑写入路由方式", g1?.routing, "IR/cheap");
  eq("批量编辑写入上下文窗口", g1?.context, 128000);
  eq("批量编辑写入会话保持", g1?.affinity, "off");
  eq("批量编辑写入说明", g1?.note, "批量说明");
  eq("批量编辑写入家族", g1?.family, "gpt");
  eq("批量编辑写入推理强度", g1?.effort, "high");
  eq("批量编辑写入分类器", g1?.classifier, "group/code");
  eq("批量编辑写入首选模型", g1?.pick, "p/m");
  eq("批量编辑写入承接压缩", g1?.sink, true);
  eq("批量编辑清除不接压缩", g1?.noSink, false);
  eq("批量编辑写入首字等待", g1?.firstToken, 1200);
  eq("批量编辑写入耐心", g1?.patience, 2);
  eq("批量编辑写入压缩阈值", g1?.compact, 90000);
  eq("批量编辑写入图片分类", g1?.classifyImage, true);
  eq("批量编辑写入模型列表显示", g1?.unlists, false);
  eq("批量编辑写入推理档位", g1?.levels?.join(","), "low,high");
  eq("批量编辑写入匹配规则", g1?.match?.join(","), "*flash*");
  eq("批量编辑写入停用成员", g1?.off?.join(","), "p/hidden-one");
  eq("批量编辑写入快速成员", g1?.fast?.join(","), "p/m");
  eq("批量编辑写入极速成员", g1?.ultra?.join(","), "p/m2");
  eq("批量编辑写入分类器追加", g1?.classifierMore?.join(","), "group/extra");
  eq("批量编辑写入分类提示", g1?.classifyPrompt, "分类说明");
  eq("批量编辑写入停用状态", g1?.disabled, false);
  eq("批量编辑写入脱敏", g1?.redact, "secret");
  eq("批量编辑写入模板", g1?.template, "tpl");
  eq("批量编辑写入规则 JSON", g1?.rules?.[0]?.when, "x");
  eq("批量编辑写入权重 JSON", g1?.weights?.quality, 1);
  eq("批量编辑写入档位映射 JSON", g1?.effortMaps?.high, "p/m");
  eq("第二个组同样被改", g2?.context, 128000);
  eq("隐藏组不在批量范围内", g3?.context, undefined);
  ok("改前有备份", existsSync(join(WORK, "backups")) && readdirSync(join(WORK, "backups")).some((f) => f.startsWith("providers-")));
  const done = await waitFor(() => {
    const j = JSON.parse(readFileSync(join(WORK, "page", "jobs.js"), "utf8").replace(/^window\.__IR_JOBS__\s*=\s*/, "").replace(/;\s*$/, ""));
    return j?.groupsEdit && j.groupsEdit.token === token ? j.groupsEdit : null;
  }, "批量编辑任务回执");
  ok("批量编辑有回执", !!done);
  ok("回执报告改了两个组", done && done.count === 2 && done.phase === "done");
}

// 0.9.8 single-group editor: empty values clear old settings, switch shares disabled.
{
  const token=Date.now();options={...options,irGroupEdit:{token,ids:["g1"],patch:{name:"已修改名称",note:"",affinity:"",off:[],match:[],disabled:true,context:0}}};publish();
  await waitFor(()=>{const j=JSON.parse(readFileSync(join(WORK,"page","jobs.js"),"utf8").replace(/^window\.__IR_JOBS__\s*=\s*/,"").replace(/;\s*$/, ""));return j.groupsEdit?.token===token&&j.groupsEdit.phase==="done";},"单组编辑回执");
  const g=JSON.parse(readFileSync(join(CFG,"providers.json"),"utf8")).groups.find(g=>g.id==="g1");
  eq("单组名称保存",g.name,"已修改名称");eq("说明允许清空",g.note,"");eq("会话保持恢复自动",g.affinity,"");eq("成员停用允许清空",g.off,[]);eq("匹配规则允许清空",g.match,[]);eq("开关修改原生disabled",g.disabled,true);eq("窗口允许归零",g.context,0);
}
await plugin.dispose?.();
// 保留隔离临时工作树供失败诊断；不永久删除夹具。

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);