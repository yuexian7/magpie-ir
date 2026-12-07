// 0.7.5 UI 回归（静态 + 真实函数执行，全部离线）：
//   * 勾选压缩模型不再整页重画，也不写 options（不会重启宿主）；
//   * 操作行只显示数量与固定顺序说明，不列模型名；
//   * 加载时从 magpie 现有 compact 规则预勾选；
//   * 设置页重画保留滚动位置；
//   * 启动时不给旧任务补弹提示；
//   * 指纹测试钉账号，并允许选账号；
//   * 宿主监视 providers.json，跳过纯用量供应商。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync("page/app.js", "utf8");
const host = readFileSync("host.js", "utf8");
const endurance = readFileSync("lib/endurance.mjs", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

assert.equal(pkg.version, "0.7.5");
assert.ok(host.includes('const VERSION = "0.7.5";'));

// ---------- 1. 预勾选逻辑：直接执行页面里的真实函数 ----------
const begin = app.indexOf("  function compressKeyOfRule(value)");
const end = app.indexOf("  function renderSettings(focusKey)");
assert.ok(begin >= 0 && end > begin, "找不到压缩预勾选函数");
const helpers = new Function("state", "store", app.slice(begin, end) + "\nreturn { compressKeyOfRule, prefillCompressFromRules, pruneCompressModels, compressSummaryText };");

const writes = [];
const state = {
  compressPrefilled: false,
  compressModels: ["p|a|m1"],
  data: {
    rows: [
      { providerId: "p", account: "a", models: [{ id: "m1", apiId: "m1-api" }] },
      { providerId: "q", account: "b", models: [{ id: "m2", apiId: "m2" }] },
    ],
    currentGroups: [
      { id: "g1", rules: [
        { compact: true, use: "p/m1-api", more: ["q/m2", "magpie/q/m2", "q/m2:high"] },
        { compact: true, use: "gone/x" },
        { use: "q/m2" },
      ] },
      { id: "g2", hidden: true, rules: [{ compact: true, use: "q/m2" }] },
    ],
  },
};
const store = { set: (k, v) => writes.push([k, v]) };
const h = helpers(state, store);
assert.equal(h.compressKeyOfRule("p/m1-api"), "p|a|m1");
assert.equal(h.compressKeyOfRule("magpie/q/m2:high"), "q|b|m2");
assert.equal(h.compressKeyOfRule("gone/x"), null);
assert.equal(h.compressKeyOfRule("group/code"), null);

h.prefillCompressFromRules();
assert.deepEqual([...state.compressModels].sort(), ["p|a|m1", "q|b|m2"]);
assert.equal(state.compressPrefill.added, 1);
assert.equal(state.compressPrefill.groups, 1, "隐藏组不参与预勾选");
assert.deepEqual(writes, [["compressModels", ["p|a|m1", "q|b|m2"]]]);
// 第二次加载同一个页面会话不能再覆盖用户随后的取消。
state.compressModels = ["p|a|m1"];
h.prefillCompressFromRules();
assert.deepEqual(state.compressModels, ["p|a|m1"]);
assert.equal(writes.length, 1);

// 供应商/模型被停用后，本地残留的键在加载时剪掉，计数不会虚高。
state.compressModels = ["p|a|m1", "gone|x|y"];
h.pruneCompressModels();
assert.deepEqual(state.compressModels, ["p|a|m1"]);
assert.equal(writes.at(-1)[0], "compressModels");

assert.equal(h.compressSummaryText(), "已勾选 1 个模型 · 写入时按续航从多到少添加");
state.compressModels = [];
assert.equal(h.compressSummaryText(), "还没勾选模型 · 写入时按续航从多到少添加");

// ---------- 2. 勾选不再重画 / 不再写 options ----------
const changeStart = app.indexOf('$("#settings").addEventListener("change"');
const changeEnd = app.indexOf('const inp=e.target.closest("input[data-set]")', changeStart);
assert.ok(changeStart >= 0 && changeEnd > changeStart);
const changeBlock = app.slice(changeStart, changeEnd);
assert.ok(changeBlock.includes("updateCompressSummary()"));
assert.equal(changeBlock.includes("renderSettings()"), false, "勾选压缩模型不能整页重画");
assert.equal(changeBlock.includes("touchConfig()"), false, "勾选压缩模型不能写 options 触发宿主重启");
assert.ok(app.includes('id="compressSummary"'));
assert.equal(app.includes("compressOrder"), false, "操作行不再拼模型名");
assert.ok(app.includes("写入时按续航从多到少添加"));

// ---------- 3. 滚动位置与旧提示 ----------
assert.ok(app.includes("const scrollTop = pageEl ? pageEl.scrollTop : 0;"));
assert.ok(app.includes("pageEl.scrollTop = scrollTop"));
assert.ok(app.includes("requestAnimationFrame(() => { if (pageEl.scrollTop === 0 && scrollTop > 0) pageEl.scrollTop = scrollTop; })"));
assert.ok(app.includes("function primeSeenNotices()"));
assert.ok(app.includes("primeSeenNotices();"));
assert.ok(app.includes("settingsBefore"), "设置页只跟压缩/模型库任务重画");
assert.ok(app.includes('renderSettings(k)'), "开关重画后焦点回到原开关");

// ---------- 4. 指纹：账号 pin + 可选账号 ----------
const fpStart = app.slice(app.indexOf("  async function fpStart()"), app.indexOf("  function fpCancel()", app.indexOf("  async function fpStart()")));
assert.ok(fpStart.includes("fpState.account"));
assert.ok(fpStart.includes("account: String(row.account || \"\")"), "指纹必须把选中的账号传给宿主");
assert.equal(fpStart.includes('account: ""'), false);
assert.ok(app.includes('id="fpAccount"'));
assert.ok(app.includes("const accountField = accounts.length > 1"));
assert.ok(app.includes("请求钉死在这个账号上"));
assert.ok(host.includes("preflightFingerprint"));
assert.ok(host.includes("accountPin: pin"));
assert.ok(host.includes("requirePin: true"));
assert.ok(host.includes("fingerprint target pinned"));

// ---------- 5. 启用目录：providers.json 监视 + 纯用量供应商 ----------
assert.ok(host.includes("PROVIDERS_POLL_MS"));
assert.ok(host.includes("providerWatch"));
assert.ok(host.includes('for (const f of ["providers.json", "plugin-providers.json"])'));
assert.ok(host.includes("p.off === true || p.hidden === true"));
assert.ok(host.includes("if (p.noModels === true) continue;"));
assert.ok(endurance.includes("if (pj.noModels === true) continue;"));
assert.ok(app.includes("这里只计算已启用供应商的已启用 LLM 模型"));
assert.ok(app.includes("已从 magpie 当前"));

console.log("ui v0.7.5 regressions ok");
