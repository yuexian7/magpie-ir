// 本次页面改动（仅断言变更部分）：
//   * 续航表「1 额度约耗 token」「能力指数」两列边界线与表头纵向对齐；
//   * 适用额度文字相对控件居中、选项单行；
//   * 预览所有规则与最终顺序都用六列：窄序号、供应商/账户/模型、账号额度、
//     1 额度约耗 token、最快过期、模型能力（分数/排名，如 90/排名1），速度贴模型名；
//   * 上游异常处理、图片预处理各一节，无总开关，两个独立子开关带分隔线；
//   * 上游节的本机 DSH 状态灯、离线安装提示、测试连通性按钮。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { make } from "./routing-core.mjs";
import * as IRClassification from "./lib/classification.mjs";

const html = readFileSync("page/index.html", "utf8");
const app = readFileSync("page/app.js", "utf8");
const css = readFileSync("page/app.css", "utf8");

// ---------- 0. 页面文本没有编码损坏 ----------
for (const [name, text] of [["index.html", html], ["app.js", app], ["app.css", css]]) {
  assert.equal(text.includes("\uFFFD"), false, name + " 含替换字符");
}

// ---------- 1. 表头两列占满两行，并与表体共用同一条竖向分界线 ----------
assert.ok(html.includes('class="h h-num h-perunit group-start"'), "1 额度约合 token 表头缺少专属类");
assert.ok(html.includes('class="h h-num h-ability group-start"'), "能力评分表头缺少专属类");
assert.ok(css.includes(".thead .h-perunit { grid-column: 4; grid-row: 1 / span 2 !important; }"), "1 额度约合 token 表头必须纵向占满两行");
assert.ok(css.includes(".thead .h-ability { grid-column: 5; grid-row: 1 / span 2 !important; }"), "能力评分表头必须纵向占满两行");
assert.ok(css.includes(".row > :nth-child(4), .row > :nth-child(5) { box-shadow: inset 1px 0 0 var(--line-2); }"), "表体第 4、5 列要有与表头同位的分界线");
assert.ok(css.includes(".thead .h-perunit") && css.includes(".thead .h-ability"), "表头两列不能落回第二行");

// ---------- 2. 适用额度：文字居中、所有选项单行 ----------
assert.ok(css.includes(".num .scope { position: relative; width: 100%; padding-inline: 10px; text-align: center; justify-content: center; }"), "适用额度按钮要撑满单元格并把文字居中");
assert.ok(css.includes(".num .scope .dot { position: absolute; left: 4px; }"), "状态点必须脱离文本流，否则文字偏左");
assert.ok(/\.scope \{[^}]*white-space: nowrap/.test(css), "适用额度文字不得折行");
assert.ok(/\.menu \.it \{[^}]*white-space: nowrap/.test(css), "额度选项菜单必须单行");

// ---------- 3. 预览：所有规则与最终顺序统一六列 ----------
const head = app.slice(app.indexOf("const headFor = () =>"), app.indexOf("const stageNames"));
assert.ok(head.includes("<th>#</th><th>供应商 / 账户/模型</th><th>账号额度</th><th>1 额度约合 token</th><th>最快过期</th><th>") && head.includes("ABILITY_SOURCE_LABELS[abilitySource]"), "预览六列保留，能力列显示当前路由组的比较来源");
assert.equal(app.includes("规则指标"), false, "规则指标列已由模型能力列取代");
assert.equal(app.includes("<th>1额度约合</th>"), false);
assert.ok(app.includes('<col class="rp-i">'), "序号列必须用 colgroup 固定成窄列");
assert.ok(css.includes(".rp-table col.rp-i { width: 3%; }"), "序号列宽度必须固定");
assert.ok(app.includes("class=\"rp-ability\">") && app.includes('scoreText + "/排名" + rank'), "模型能力列同时显示分数和全库名次");
assert.ok(app.includes("groupAbilityScore(info, abilitySource)") && app.includes("groupAbilityValue(info, abilitySource)"), "分数与名次都按本组能力来源取");
assert.equal(app.includes("function previewMetric"), false, "预览不再需要规则指标列");
assert.ok(app.includes("class=\"rp-speed\"> ' + Math.round(model.info.tps) + 'tok/s"), "有速度时在模型名旁标 tok/s");
assert.ok(app.includes("fallback.length") && app.includes("4 · 最终排序"), "剩余顺序与每规则最终排序必须保留");
assert.equal(app.includes("rp-final"), false, "不再重复绘制最下面的最终模型列表");
assert.ok(app.includes("preview.stages?.[rule.index]") && app.includes("rp-stage"), "每条规则要显示逐阶段候选");
assert.ok(css.includes(".rp-speed") && css.includes(".rp-ability"), "速度与能力列要有样式");
assert.ok(css.includes(".rp-pn, .rp-acct, .rp-model { display: block; }"), "供应商/账户/模型必须分行，不能粘连");
assert.ok(app.includes("label.account !== label.provider"), "账户与供应商同名时不重复一行");
assert.ok(css.includes(".rp-q, .rp-u, .rp-e, .rp-ability { white-space: normal; overflow-wrap: anywhere; }"), "预览数值列允许换行但不溢出");
assert.equal(css.includes(".rp-table { min-width: 520px; }"), false, "窄屏预览不再强制横向滚动");

// ---------- 4. 两个分节：无总开关、两个独立子开关、带分隔线 ----------
assert.ok(app.includes('<h2>上游异常处理</h2></div>'), "上游异常处理节不能有总开关");
assert.equal(/<h2>上游异常处理<\/h2><button/.test(app), false);
assert.ok(app.includes('<h2>图片预处理</h2></div>'), "图片预处理节不能有总开关");
assert.equal(/<h2>图片预处理<\/h2><button/.test(app), false);
assert.ok(app.includes("<h3>上游回复（content）异常时跳过</h3>") && app.includes("<h3>上游错误（message）处理</h3>"), "两个上游子开关必须保留原标题");
assert.ok(app.includes("<h3>图片重复请求</h3>") && app.includes("<h3>JPEG 标准化</h3>"), "两个图片子开关必须同名同形");
assert.ok(app.includes('class="set-subsection"') && css.includes(".set-subsection { border-top: 1px solid var(--line-2); }"), "子开关之间要有分隔线");
assert.ok(css.includes(".set-subhead h3"), "子标题需要独立样式");
assert.equal(app.includes("guardMigrated"), false, "渲染时不得偷偷改写用户设置");
assert.ok(app.includes("const messageOn=st.messageGuard===true;"), "messageGuard缺省关闭，不继承正文开关");
assert.equal(app.includes('k === "messageGuard" && state.settings[k] === undefined'), false, "切换只取反本项，不继承正文开关");

// ---------- 5. 本机 DSH：状态灯、离线提示、测试连通性 ----------
assert.ok(app.includes("state.jobs?.bridge"), "连通状态来自 state.jobs.bridge");
assert.ok(app.includes('class="bridge-lamp') && css.includes(".bridge-lamp.online") && css.includes(".bridge-lamp.error"), "状态灯要有三态");
assert.ok(app.includes("未检测到「上游异常自动继续」DSH 插件。请先在本机 DSH 安装并启用它，再点「测试连通性」。"), "离线安装提示文案");
assert.ok(app.includes("data-bridge-test"), "测试连通性按钮");
assert.ok(app.includes("state.options={...state.options,irBridgeTestAt:token}"), "按钮只写 irBridgeTestAt");
assert.ok(app.includes('markPending("bridge",token)'), "按钮要进入待回音状态");
assert.ok(app.includes('kind === "bridge" ? "testing"'), "等待期间按钮转圈并禁用");
assert.equal(/data-bridge-test[^]*?state\.settings=/.test(app.slice(app.indexOf("data-bridge-test"), app.indexOf("data-bridge-test") + 400)), false, "测试连通性不得改设置");
assert.ok(app.includes("测试仅检查本机服务，不请求模型、不消耗账号额度"), "说明探测不消耗额度");


// 只在设置页可见时低频读轻量jobs；过期心跳绝不能永久显示绿色。
const bridgeStart = app.indexOf("  const BRIDGE_POLL_MS =");
const bridgeEnd = app.indexOf("  // ── 路由范围配置与最近观察记录", bridgeStart);
const bridgeCode = app.slice(bridgeStart, bridgeEnd);
assert.ok(bridgeCode.includes('state.tab === "settings" && !document.hidden'));
assert.equal(/loadData|loadVersion|flushSave|renderSettings/.test(bridgeCode), false);
assert.ok(bridgeCode.includes('document.addEventListener("visibilitychange", syncBridgePolling)'));
assert.ok(bridgeCode.includes('addEventListener("pagehide"'));
const handlers = {}, timers = new Map(), pendingBridge = new Map();
const fakeState = { tab: "settings", jobs: {} };
const fakeDocument = { hidden: false, getElementById: () => ({ set innerHTML(value) { lastBridgeMarkup = value; } }), addEventListener: (name, fn) => { handlers[name] = fn; } };
let lastBridgeMarkup = "", clock = 100000, nextTimer = 0, jobsReads = 0, nextBridge = null;
const bridgeApi = new Function("state", "document", "Date", "readJobsSnapshot", "pendingJobs", "setTimeout", "clearTimeout", "addEventListener", "esc", "fmtTime",
  bridgeCode + "\nreturn { markup:bridgeStatusMarkup, sync:syncBridgePolling };"
)(fakeState, fakeDocument, { now: () => clock }, async () => { jobsReads++; return { bridge: nextBridge }; }, pendingBridge,
  (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; }, (id) => timers.delete(id),
  (name, fn) => { handlers[name] = fn; }, String, String);
const flushBridge = async () => { await Promise.resolve(); await Promise.resolve(); };
nextBridge = { phase: "connected", connected: true, checkedAt: clock, token: 1 };
fakeState.jobs.bridge = nextBridge;
assert.ok(bridgeApi.markup().includes('bridge-lamp online'));
fakeState.jobs.bridge.linkTest = { from: "dsh-upstream-auto-continue", phase: "verified", at: clock, verifiedAt: clock };
assert.ok(bridgeApi.markup().includes("DSH 发起") && bridgeApi.markup().includes("已通过"));
fakeState.jobs.bridge.linkTest = { from: "magpie-ir", phase: "testing", at: clock, verifiedAt: 0 };
assert.ok(bridgeApi.markup().includes("IR 发起") && bridgeApi.markup().includes("正在验证"));
fakeState.jobs.bridge.linkTest.phase = "expired";
assert.ok(bridgeApi.markup().includes("未通过（已过期）"));
clock += 45000;
assert.equal(bridgeApi.markup().includes('bridge-lamp online'), false);
assert.ok(bridgeApi.markup().includes('未确认（状态已过期）'));
fakeState.jobs.bridge = { ...nextBridge, expiresAt: clock + 1000 };
assert.ok(bridgeApi.markup().includes('bridge-lamp online'), "显式expiresAt优先");
clock += 1000;
assert.equal(bridgeApi.markup().includes('bridge-lamp online'), false);
nextBridge = { phase: "connected", connected: true, checkedAt: clock };
bridgeApi.sync(); await flushBridge();
assert.equal(jobsReads, 1); assert.equal(timers.size, 1);
assert.equal([...timers.values()][0].ms, 5000);
assert.ok(lastBridgeMarkup.includes('bridge-lamp online'));
nextBridge = { phase: "disconnected", connected: false, checkedAt: clock };
const tick = [...timers.values()][0]; timers.clear(); await tick.fn();
assert.equal(jobsReads, 2); assert.equal(lastBridgeMarkup.includes('bridge-lamp online'), false);
fakeDocument.hidden = true; handlers.visibilitychange(); await flushBridge();
assert.equal(timers.size, 0); assert.equal(jobsReads, 2);
fakeDocument.hidden = false; handlers.visibilitychange(); await flushBridge();
assert.equal(jobsReads, 3); assert.equal(timers.size, 1);
fakeState.tab = "endurance"; bridgeApi.sync(); await flushBridge();
assert.equal(timers.size, 0); assert.equal(jobsReads, 3);
console.log("bridge visible-only jobs polling, expiry and lifecycle ok");

// ---------- 6. 静态内嵌指纹接线 ----------
assert.ok(html.indexOf('src="fp-launch.js"') > 0 && html.indexOf('src="fp-launch.js"') < html.indexOf('src="app.js"'), "fp-launch.js 必须在 app.js 之前");
assert.ok(app.includes("window.IRFingerprintPage.launch({") && app.includes("setOptions: async (request)"), "确认后通过官方options发起测试");
assert.ok(app.includes("window.IRFingerprintPage.progress(fpToken") && app.includes('inject(src, "ir-fp-progress")'), "轮询同token静态进度");
assert.ok(app.includes('id="fpDialogue"') && app.includes('renderDialogue(document.getElementById("fpDialogue"), job, dialogueModelName)'), "内嵌题答容器委托安全渲染并传递当前实际模型");
assert.ok(app.includes("window.IRFingerprintPage?.cancel();") && app.includes("irFingerprintCancel:"), "取消保留官方options意图");
assert.equal(app.includes('inject(src, "ir-fp-service")'), false, "不再导航到独立页面服务");

// ---------- 7. 预览算法与 routing-core 同源 ----------
const start = app.indexOf("  function computeGroupPreview(");
const end = app.indexOf("\n  function previewGroupContext(", start);
assert.ok(start > 0 && end > start);
const src = app.slice(start, end);
const factory = new Function("previewModelInfo", "previewRowFor", "previewModelFor", "modelKeyOf", "usablePerUnit", "tokenUnit", "SAMPLE_SOURCES", "DEFAULT_PER_UNIT", "finite", "hasOwn", "window",
  src + "\nreturn computeGroupPreview;");
const computeGroupPreview = factory(
  (entry, group, routingData) => (routingData.modelInfo || {})[entry.placed] || null,
  () => null,
  () => null,
  () => "",
  () => null,
  () => false,
  ["measured", "cached", "inferred"],
  30000,
  (v) => typeof v === "number" && Number.isFinite(v),
  (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k),
  { IRClassification },
);

const now = Date.now();
const H = 3600000, D = 86400000;
const infos = [
  { type: "free", price: 0, intelligence: 90, abilityRanks: { abilityIndex: 10 }, account: "a" },
  { type: "free", price: 0, intelligence: 60, abilityRanks: { abilityIndex: 60 }, account: "b" },
  { type: "freePlan", price: 0.02, intelligence: 80, abilityRanks: { abilityIndex: 20 }, expireAt: now + H, expireLeft: 10, expireTokens: 1000, totalTokens: 5000, account: "c" },
  { type: "plan", price: 0.2, intelligence: 75, abilityRanks: { abilityIndex: 30 }, expireAt: now + 2 * D, expireLeft: 20, expireTokens: 2000, totalTokens: 4000, account: "d" },
  { type: "paid", price: 0.5, intelligence: 65, abilityRanks: { abilityIndex: 50 }, totalTokens: 300, perUnit: 500, account: "e" },
  { type: "paid", price: null, intelligence: null, totalTokens: null, perUnit: null, account: "f" },
  { type: "paid", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100, expireAt: now + H, expireLeft: 1, account: "g" },
  { type: "paid", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100, account: "h" },
  { type: "paid", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100, expireAt: now + 2 * H, expireLeft: 1, account: "i" },
];
const models = infos.map((info, i) => ({ placed: "p/m" + i, provider: "p" + i, model: "m" + i, entryModel: "m" + i, info }));
const pool = Object.fromEntries(infos.map((x, i) => ["p" + i, x]));
const modelInfo = Object.fromEntries(models.map((m) => [m.placed, m.info]));
const seats = models.map((m) => ({ key: m.provider, provider: m.provider, model: m.model }));
const step = (billing = "any", account = "any", filter = "any", sort = "order") => ({ billing, account, filter, sort });
const billings = ["any", "free", "freeAndFreePlan", "freePlan", "freePlanAndPlan", "plan", "paid"];
const accounts = ["any", "dropPricey", "keepPricey", "dropStrong", "keepWeak", "accountPriciest", "accountSmartest"];
const filters = ["any", "expiring", "expiring24h", "expiring3d", "expiring7d", "contextOver272k", "contextMax272k"];
const sorts = ["order", "soonest", "expiringEnduranceMost", "expiringEnduranceLeast", "totalEnduranceMost", "totalEnduranceLeast", "pricey", "cheap", "smartest", "speed", "durable"];

let checked = 0;
for (const billing of billings) for (const account of accounts) for (const filter of filters) for (const sort of sorts) {
  const steps = [step(billing, account, filter, sort), step()];
  const page = computeGroupPreview({ id: "g", models, routingData: { modelInfo }, nowMs: now }, { steps });
  const core = make({ pools: { g: pool }, schemes: [{ slug: "s", enabled: true, steps }] }).s;
  const ex = core.explain("g", seats);
  const got = JSON.stringify({ order: page.order, steps: page.steps, stages: page.stages, fallback: page.fallback });
  const want = JSON.stringify({ order: ex.seq, steps: ex.steps, stages: ex.stages, fallback: ex.fallback });
  assert.equal(got, want, "页面预览与 routing-core 不一致：" + [billing, account, filter, sort].join(" / "));
  checked++;
}
assert.ok(checked >= 3000, "组合覆盖不足");

// 旧实现会错、新实现必须对的边界。
const one = (info, steps) => computeGroupPreview({ id: "g", models: [{ placed: "p/m", provider: "p", model: "m", entryModel: "m", info }], routingData: { modelInfo: { "p/m": info } }, nowMs: now }, { steps: steps || [step()] });
const freePlanOnly = one({ type: "freePlan", price: 0.02, totalTokens: 10, account: "x" }, [step("freeAndFreePlan"), step()]);
assert.equal(freePlanOnly.order.length, 1, "组合计费 freeAndFreePlan 必须匹配免费套餐");
const freeExpiring = one({ type: "free", price: 0, account: "x" }, [step("any", "any", "expiring7d"), step()]);
assert.equal(freeExpiring.order.length, 1, "免费模型也算有额度，应命中即将过期筛选");
const dropMissing = one({ type: "paid", price: null, account: "x" }, [step("any", "dropPricey"), step()]);
assert.equal(dropMissing.rules[0].selected.length, 0, "缺价格时 drop 不能把模型放过去");
const keepMissing = one({ type: "paid", price: null, account: "x" }, [step("any", "keepPricey"), step()]);
assert.equal(keepMissing.rules[0].selected.length, 0, "缺价格时 keep 也不能把模型放过去");
const repByDate = one({ type: "plan", price: 0.1, intelligence: null, releasedAt: now - D, account: "x" }, [step("any", "accountSmartest"), step()]);
assert.equal(repByDate.order.length, 1, "账户代表缺能力时仍要留下一个模型");
const stableA = one({ type: "paid", price: null, account: "x" });
const stableB = one({ type: "paid", price: null, account: "x" });
assert.deepEqual(stableA.order, stableB.order, "缺指标的选择必须稳定");
const twoMissing = computeGroupPreview({ id: "g", models: [
  { placed: "p/a", provider: "p", model: "a", entryModel: "a", info: { type: "paid", price: null, account: "1" } },
  { placed: "p/b", provider: "p", model: "b", entryModel: "b", info: { type: "paid", price: null, account: "2", expireAt: now + H, expireLeft: 5 } },
], routingData: { modelInfo: { "p/a": { type: "paid", price: null, account: "1" }, "p/b": { type: "paid", price: null, account: "2", expireAt: now + H, expireLeft: 5 } } }, nowMs: now }, { steps: [step("any", "any", "any", "cheap"), step()] });
assert.deepEqual(twoMissing.order, [0, 1], "缺主指标不借到期时间重排，保持原顺序在末尾");
const staged = one({ type: "plan", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, account: "x" }, [step("plan", "any", "any", "smartest"), step()]);
assert.equal(staged.stages.length, 2, "每条规则都要有逐阶段数据");
assert.deepEqual(Object.keys(staged.stages[0]).sort(), ["account", "billing", "filter", "final", "index", "input", "sort"]);
assert.ok(staged.stages[0].final.every((idx) => staged.stages[0].sort.includes(idx)), "阶段最终顺序必须是本规则候选的子集");

console.log("layout/preview/settings UI ok:", checked, "combinations");
