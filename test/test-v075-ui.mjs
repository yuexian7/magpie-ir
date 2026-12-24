// 0.7.6 UI 回归（静态 + 真实函数执行，全部离线）：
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

// 不把具体版本号写进测试：每次发版都要改一遍是噪音，还可能漏改。
// 真正要守的是「package.json 与 host.js 两处必须一致」。
assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-preview\.[1-9]\d*)?$/);
assert.ok(host.includes('const VERSION = "' + pkg.version + '";'), "host.js 的 VERSION 必须与 package.json 一致");

// ---------- 1. 勾选清单：从宿主保存值加载，不再从路由组规则预勾选 ----------
const begin = app.indexOf("  function compressChoices()");
const end = app.indexOf("  // ── 设置 ──");
assert.ok(begin >= 0 && end > begin, "找不到压缩模型清单函数");
const helpers = new Function("state", app.slice(begin, end) + "\nreturn { compressChoices, compressDirty, compressSummaryText };\n");

const state = {
  compressModels: ["p/m1"],
  compressSaved: { on: true, models: ["p/m1"], group: true },
  settings: { compressOn: true },
  data: {
    rows: [
      { providerId: "p", account: "a", providerName: "P", totalLeft: 10, unit: "元", models: [{ id: "m1", apiId: "m1-api", name: "M1", type: "paid", totalTokens: 100 }] },
      { providerId: "p", account: "b", providerName: "P", totalLeft: 20, unit: "元", models: [{ id: "m1", apiId: "m1-api", name: "M1", type: "paid", totalTokens: 200 }] },
      { providerId: "q", account: "c", providerName: "Q", totalLeft: 5, unit: "元", models: [{ id: "m2", apiId: "m2", name: "M2", type: "paid", totalTokens: 50 }] },
    ],
    routingData: { modelInfo: { "p|m1-api": { tps: 42 }, "q|m2": { tps: 10 } } },
  },
};
const h = helpers(state);
const choices = h.compressChoices();
assert.equal(choices.length, 2, "同一模型多账号只列一次");
const m1 = choices.find((x) => x.ref === "p/m1");
assert.deepEqual(m1.accounts, ["a", "b"]);
assert.equal(m1.tps, 42);
assert.equal(m1.r.account, "b", "展示额度更宽的代表行");
assert.equal(h.compressDirty(), false);
state.compressModels = ["p/m1", "q/m2"];
assert.equal(h.compressDirty(), true);
assert.ok(h.compressSummaryText().includes("未保存"));
assert.ok(h.compressSummaryText().includes("按可用量从多到少尝试"));
state.compressModels = ["p/m1"];
state.settings.compressOn = false;
assert.equal(h.compressDirty(), true, "开关变化也是未保存");
state.compressSaved = { on: false, models: ["p/m1"], group: false };
assert.equal(h.compressDirty(), false, "关闭时不需要插件组");

// ---------- 2. 勾选只改草稿；保存按钮才写宿主 ----------
const changeStart = app.indexOf('$("#settings").addEventListener("change"');
const changeEnd = app.indexOf('const inp=e.target.closest("input[data-set]")', changeStart);
assert.ok(changeStart >= 0 && changeEnd > changeStart);
// 只圈压缩勾选那一段：同一 change 监听里前面的额度时效下拉会写 settings，
// 不能把它们算进「勾选压缩模型」的断言里。
const pickStart = app.indexOf('const pick=e.target.closest("[data-compress]")', changeStart);
assert.ok(pickStart >= changeStart && pickStart < changeEnd, "找不到压缩勾选处理段");
const changeBlock = app.slice(pickStart, changeEnd);
assert.ok(changeBlock.includes("updateCompressSummary()"));
assert.equal(changeBlock.includes("renderSettings()"), false, "勾选压缩模型不能整页重画");
assert.equal(changeBlock.includes("touchConfig()"), false, "勾选压缩模型不能写 options 触发宿主重启");
assert.ok(app.includes('id="compressSummary"'));
assert.ok(app.includes("compressDirtyNow"));
assert.ok(app.includes('data-compress-apply'));
assert.ok(app.includes('>\'+(compressBusy?"保存中…":"保存")'));
assert.equal(app.includes("prefillCompressFromRules"), false, "不再从路由组压缩规则预勾选");
assert.equal(app.includes("compressPrefill"), false);
assert.ok(app.includes("d.compressSaved"));
assert.ok(app.includes("compressLoaded"));
assert.ok(app.includes("按可用量从多到少依次尝试"));

// ---------- 3. 滚动位置与旧提示 ----------
assert.ok(app.includes("const scrollTop = pageEl ? pageEl.scrollTop : 0;"));
assert.ok(app.includes("pageEl.scrollTop = scrollTop"));
assert.ok(app.includes("requestAnimationFrame(() => { if (pageEl.scrollTop === 0 && scrollTop > 0) pageEl.scrollTop = scrollTop; })"));
assert.ok(app.includes("function primeSeenNotices()"));
assert.ok(app.includes("primeSeenNotices();"));
assert.ok(app.includes("settingsBefore"), "设置页只跟压缩/模型库任务重画");
assert.ok(app.includes('renderSettings(k)'), "开关重画后焦点回到原开关");

// ---------- 4. 指纹：请求模型 + 思考档位交给本机 DIC 会话 ----------
const fpStart = app.slice(app.indexOf("  async function fpStart()"), app.indexOf("  async function fpRetry()", app.indexOf("  async function fpStart()")));
assert.ok(fpStart.includes("fpState.rounds"), "指纹必须把所选轮数传给宿主");
assert.ok(fpStart.includes("provider: row.provider, model: row.model"), "指纹必须把请求模型传给宿主");
assert.ok(fpStart.includes("reasoningEffort: effort"), "指纹必须把思考档位传给宿主");
assert.ok(app.includes('id="fpModel"'));
assert.ok(app.includes('id="fpEffort"'));
assert.equal(app.includes('id="fpAccount"'), false, "不再按 magpie 账号选择");
assert.ok(host.includes("runFingerprintJob"), "宿主跟进常驻 bridge 里的测试任务");
assert.ok(host.includes("mod.fpStart("), "宿主把请求交给本机桥接服务");
assert.ok(host.includes("mod.fpCancel("), "宿主可以取消这次测试");
assert.ok(host.includes("loadFpDetector") === false, "参考库由 bridge 进程加载");

// ---------- 5. 启用目录：providers.json 监视 + 纯用量供应商 ----------
assert.ok(host.includes("PROVIDERS_POLL_MS"));
assert.ok(host.includes("providerWatch"));
assert.ok(host.includes("providerSigOf(cfg)"));
assert.ok(host.includes("isProviderEnabled(p, providersJson, pluginProviders)"));
assert.ok(host.includes("if (p.noModels === true) continue;"));
assert.ok(endurance.includes("if (pj.noModels === true) continue;"));
assert.ok(app.includes("这里只计算已启用供应商的已启用 LLM 模型"));

console.log("ui v0.7.6 regressions ok");
