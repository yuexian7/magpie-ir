// 本次页面改动（仅断言变更部分）：
//   * 续航表「1 额度约耗 token」「能力指数」两列边界线与表头纵向对齐；
//   * 适用额度文字相对控件居中、选项单行；
//   * 预览所有规则与最终顺序都用六列：窄序号、供应商/账户/模型、账号额度、
//     1 额度约耗 token、最快过期、模型能力（分数/排名，如 90/排名1），速度贴模型名；
//   * 上游异常处理、图片预处理各一节，无总开关，两个独立子开关带分隔线；
//   * 上游节的本机 DSH 状态灯、离线安装提示、测试连通性按钮。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { make } from "../routing-core.mjs";
import * as IRClassification from "../lib/classification.mjs";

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

// ---------- 2. 适用额度：占满列宽、文字贴左、所有选项单行 ----------
assert.ok(css.includes(".num .scope { width: 100%; box-sizing: border-box; padding-inline: 6px 4px; text-align: left; justify-content: flex-start; }"), "适用额度按钮要撑满单元格列宽并把文字贴左");
assert.ok(css.includes(".num .scope .dot { flex: none; }"), "状态点要留在文本流里，文字从最左开始");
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

// ---------- 5a. 续航页排版：左边距、固定行高、等宽列、单行截断、表头文案 ----------
assert.ok(html.includes('aria-label="供应商账号">供应商账号'), "第一列表头改为供应商账号");
assert.equal(html.includes("(账号/模型)"), false, "供应商副标题（账号/模型）已去掉");
assert.ok(html.includes('aria-label="剩余额度、续航tokens"') && html.includes('<span class="h-sub">续航tokens</span>'), "第 2 列主文案剩余额度 + 副文案续航tokens");
assert.ok(html.includes('aria-label="tokens/1额度"') && html.includes(">tokens/1额度</span>"), "第 4 列改名为 tokens/1额度");
assert.equal(html.includes("模型可用量 · token"), false, "模型可用量副标题已去掉");
assert.equal(html.includes("1 额度约合 token"), false, "旧表头文案已去掉");
assert.ok(css.includes(".page { position: absolute; inset: 0; min-height: 0; overflow: auto; padding: 12px 0 20px; display: none; }"), "页面左右不再叠加宿主内缩");
assert.ok(css.includes("padding: 0 12px 0 0;"), "顶栏左内缩归零，和卡片同左线");
assert.ok(css.includes(".prow, .mrow { --row-surface: var(--card); background: var(--row-surface);") && css.includes(".prow { min-height: 48px; }") && css.includes(".mrow { height: 32px; }"), "供应商行 1.5 行高、模型行固定 32px");
assert.ok(css.includes(".thead .h, .h-group { display: flex; align-items: center; padding: 5px 8px; line-height: 1.35; white-space: nowrap; }"), "表头紧凑两行");
assert.ok(css.includes("--name-width: 160px;") && css.includes("--perunit-width: 134px;") && css.includes("--expiry-width: 122px;"), "列宽按内容定，默认窗口能看清百分比与额度");
// 0.20.0 的 1120px 覆盖块会把这些列压回更窄的值，正是默认窗口截断的来源；不能复活。
assert.equal(css.includes("--perunit-width: 104px;"), false, "默认窗口不再单独压窄列宽");
assert.ok(css.includes(".endurance-grid .row > * { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }"), "单元格一律单行截断");
assert.ok(css.includes(".endurance-grid .thead .h-name { padding-inline-start:20px; }"), "表头供应商名与箭头后的名称左对齐");
assert.ok(css.includes(".p-toggle { display: flex; align-items: center; gap: 4px; width: 100%; height: 100%; min-height: 100%; padding: 0 8px 0 2px; text-align: left; }"), "展开箭头贴住左边缘");
assert.ok(css.includes(".pname .nm.nm-s4 { font-size: 11px; }") && app.includes("providerLabelFit(r.providerName, accountLabel)"), "供应商名按像素宽度分级缩字号");
assert.ok(app.includes("const multiAccount") && app.includes("accountLabel.slice(0, 2)") && app.includes("accountLabel.slice(-2)"), "仅多账号显示账号名，至少保留前 2 位和后 2 位");
assert.ok(app.includes("perUnitSample") && app.includes("按基准模型样本 × 倍率换算"), "样本两列用 perUnitSample，inferred 说明来历");
assert.ok(app.includes('title="没有可用的样本数据">—</span>'), "没有样本时样本列显示破折号");
assert.equal(app.includes("fixedPerUnit"), false, "token 单位固定 1:1 已删除");
assert.equal(app.includes("tokenUnit"), false, "tokenUnit 已删除");
assert.equal(css.includes(".num .scope { position: relative;"), false, "适用额度不再居中");
assert.ok(css.includes(".group-head-row > h3 { margin:0; font-size:14px; font-weight:600; line-height:1.4; }"), "路由组名清掉默认 margin 与按钮同中线");
assert.ok(css.includes(".fp-turn summary *, .fp-dialogue summary * { cursor: pointer; }"), "指纹展开项子元素也是手型光标");
assert.equal(/function renderEndurance\(\)[\s\S]*?hideEmpty/.test(app.slice(app.indexOf("function renderEndurance"), app.indexOf("function withScrollAnchor"))), false, "hideEmpty 不再过滤渲染");
console.log("endurance layout assertions ok");

// ---------- 5. IR连接（DIC）：独立设置节、状态灯、安装提示与一键测试 ----------
assert.ok(app.includes("<h2>IR连接（DIC）</h2>"), "IR连接（DIC）独立成节");
assert.ok(app.indexOf("<h2>模型库数据</h2>") < app.indexOf("<h2>IR连接（DIC）</h2>"), "IR连接（DIC）排在模型库数据之后");
assert.ok(/href="https:\/\/github\.com\/yuexian7\/dsh-ir-connect" target="_blank" rel="noopener noreferrer"/.test(app), "名称链接到 DIC 仓库并新窗口打开");
assert.equal(app.includes('id="bridgeInfo"'), false, "旧的 #bridgeInfo 区块已删除");
assert.ok(app.includes('id="bridgeStatus"'), "连通状态有独立容器");
assert.ok(app.includes("state.jobs?.bridge"), "连通状态只来自 state.jobs.bridge");
assert.ok(app.includes('class="bridge-lamp') && css.includes(".bridge-lamp.online") && css.includes(".bridge-lamp.error"), "状态灯要有三态");
assert.ok(app.includes("需在本机 DSH 安装并启用 DIC 插件（点名称打开仓库）"), "未连通安装提示文案");
assert.ok(app.includes("data-bridge-test"), "测试连通性按钮");
assert.ok(app.includes("state.options={...state.options,irBridgeTestAt:token}"), "按钮只写 irBridgeTestAt");
assert.ok(app.includes('markPending("bridge",token)'), "按钮要进入待回音状态");
assert.ok(app.includes("void pollBridgeStatus(token)"), "测试后 bounded 轮询结果");
assert.ok(app.includes("测试仅检查本机服务，不请求模型、不消耗账号额度"), "说明探测不消耗额度");
const bridgeStart = app.indexOf("  let bridgeReadSeq = 0;");
const bridgeEnd = app.indexOf("  // ── 路由范围配置与最近观察记录", bridgeStart);
assert.ok(bridgeStart > 0 && bridgeEnd > bridgeStart, "找不到连通状态区块");
const bridgeCode = app.slice(bridgeStart, bridgeEnd);
assert.ok(!/BRIDGE_STALE_MS|BRIDGE_POLL_MS|expiresAt/.test(bridgeCode), "不再用 45 秒过期判断让灯自己掉线");
assert.ok(!/setInterval/.test(bridgeCode), "没有常驻定时器");
assert.ok(bridgeCode.includes("await readJobsSnapshot()") && bridgeCode.includes("10"), "点按钮后最多轮询 10 秒");
assert.ok(bridgeCode.includes('state.tab !== "settings"'), "离开设置页不重画");

let lastBridgeMarkup = "", clock = 100000, jobsReads = 0, toasts = [], nextBridge = null;
const pendingBridge = new Map();
const fakeState = { tab: "settings", jobs: {} };
const fakeDocument = { getElementById: () => ({ set innerHTML(value) { lastBridgeMarkup = value; } }) };
const bridgeApi = new Function("state", "document", "Date", "readJobsSnapshot", "pendingJobs", "setTimeout", "toast", "esc", "fmtTime",
  bridgeCode + "\nreturn { markup: bridgeStatusMarkup, poll: pollBridgeStatus, readOnce: readBridgeOnce };"
)(fakeState, fakeDocument, { now: () => clock }, async () => { jobsReads++; return { bridge: nextBridge }; }, pendingBridge,
  (fn, ms) => { clock += ms; setTimeout(fn, 0); return 1; }, (t) => toasts.push(t), String, (ms) => ms ? "2026-12-22 15:00" : "");

nextBridge = { phase: "connected", connected: true, checkedAt: clock, peer: "dsh@local", token: 1 };
fakeState.jobs.bridge = nextBridge;
assert.ok(bridgeApi.markup().includes('bridge-lamp online'));
assert.ok(bridgeApi.markup().includes("已连接") && bridgeApi.markup().includes("dsh@local") && bridgeApi.markup().includes("检查时间"), "已连接显示 peer 与检查时间");
assert.ok(bridgeApi.markup().includes("https://github.com/yuexian7/dsh-ir-connect"), "已连接也保留仓库链接");
// 旧实现过 45 秒就把灯熄灭；新方案只看宿主最后写下的 phase/connected。
clock += 45 * 24 * 3600 * 1000;
assert.ok(bridgeApi.markup().includes('bridge-lamp online'), "时间流逝不会让灯自己掉线");
fakeState.jobs.bridge = { phase: "testing", connected: false, token: 2 };
assert.ok(bridgeApi.markup().includes("正在测试"));
assert.ok(!bridgeApi.markup().includes('bridge-lamp online'));
fakeState.jobs.bridge = { phase: "disconnected", connected: false, error: "未连接" };
assert.ok(bridgeApi.markup().includes("未连接") && bridgeApi.markup().includes("需在本机 DSH 安装并启用 DIC 插件（点名称打开仓库）"));
assert.equal(bridgeApi.markup().split("未连接").length - 1, 1, "正常未连通不重复显示「未连接」告警");
fakeState.jobs.bridge = { phase: "error", connected: false, error: "桥接服务启动失败" };
assert.ok(bridgeApi.markup().includes("连接异常") && bridgeApi.markup().includes("桥接服务启动失败"));

// 进入设置页只读一次 jobs。
nextBridge = { phase: "connected", connected: true, checkedAt: clock, peer: "p" };
jobsReads = 0; lastBridgeMarkup = "";
await bridgeApi.readOnce();
assert.equal(jobsReads, 1, "进入设置页读一次快照");
assert.ok(lastBridgeMarkup.includes('bridge-lamp online'));
fakeState.tab = "endurance";
await bridgeApi.readOnce();
assert.equal(jobsReads, 1, "离开设置页不在后台读快照");

// 点按钮后的轮询：同一 token 的终态落地即停并重画。
fakeState.tab = "settings"; jobsReads = 0; toasts = []; pendingBridge.set("bridge", { token: 7, at: Date.now() });
nextBridge = { phase: "testing", token: 7 };
const connectedLater = { phase: "connected", connected: true, checkedAt: clock, peer: "p", token: 7 };
const bridgeRead = async () => { jobsReads++; return { bridge: jobsReads >= 2 ? connectedLater : nextBridge }; };
const pollApi = new Function("state", "document", "Date", "readJobsSnapshot", "pendingJobs", "setTimeout", "toast", "esc", "fmtTime",
  bridgeCode + "\nreturn { poll: pollBridgeStatus };"
)(fakeState, fakeDocument, { now: () => clock }, bridgeRead, pendingBridge,
  (fn, ms) => { clock += ms; setTimeout(fn, 0); return 1; }, (t) => toasts.push(t), String, (ms) => ms ? "2026-12-22 15:00" : "");
await pollApi.poll(7);
assert.equal(jobsReads, 2, "看到终态就停止轮询");
assert.equal(pendingBridge.has("bridge"), false, "终态清掉待回音");
assert.ok(lastBridgeMarkup.includes('bridge-lamp online'));
assert.equal(toasts.length, 0, "正常结果不弹超时");

// 宿主一直不回话：最多 10 秒后给明确结论，不让按钮永远停在测试中。
pendingBridge.set("bridge", { token: 8, at: Date.now() });
nextBridge = { phase: "testing", token: 8 };
toasts = []; jobsReads = 0;
const stuckApi = new Function("state", "document", "Date", "readJobsSnapshot", "pendingJobs", "setTimeout", "toast", "esc", "fmtTime",
  bridgeCode + "\nreturn { poll: pollBridgeStatus };"
)(fakeState, fakeDocument, { now: () => clock }, async () => { jobsReads++; return { bridge: nextBridge }; }, pendingBridge,
  (fn, ms) => { clock += ms; setTimeout(fn, 0); return 1; }, (t) => toasts.push(t), String, (ms) => ms ? "2026-12-22 15:00" : "");
await stuckApi.poll(8);
assert.ok(jobsReads <= 11, "轮询次数受 10 秒预算限制");
assert.equal(pendingBridge.has("bridge"), false, "超时也要清掉待回音");
assert.ok(lastBridgeMarkup.includes("连接异常") && lastBridgeMarkup.includes("超时"), "超时给连接异常结论");
assert.equal(toasts.length, 1, "超时提示一次");
console.log("IR连接（DIC）one-shot read, bounded test poll and lamp states ok");
// ---------- 6. 指纹接线：题目与回答经本机 DSH 的 DIC 会话 ----------
assert.ok(html.indexOf('src="fp-launch.js"') < 0, "旧的浏览器发题脚本已移除");
assert.ok(app.includes('id="fpModel"') && app.includes('id="fpEffort"') && app.includes('id="fpRounds"'), "页面选择请求模型、思考档位与轮数");
assert.ok(app.includes("state.options = { ...state.options, irFingerprint: { token, ...model, rounds } }"), "确认后通过官方options发起测试");
assert.ok(app.includes("state.options = { ...state.options, irFingerprintCancel: { token: Date.now(), of: token } }"), "取消保留官方options意图");
assert.ok(app.includes('id="fpDialogue"') === false, "题答不再由独立脚本渲染");
assert.ok(app.includes("<b>测试内容：</b>") && app.includes("<b>测试结果：</b>"), "测试内容与测试结果分字段显示");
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
