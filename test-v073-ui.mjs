import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const app = readFileSync("page/app.js", "utf8");
const css = readFileSync("page/app.css", "utf8");
const host = readFileSync("host.js", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

// 执行页面里的真实标签函数：旧版会把 entry.model 字符串覆盖成 null，返回未知模型。
const begin = app.indexOf("  function previewModelLabel(model)");
const end = app.indexOf("  function previewModelCell(model)", begin);
assert.ok(begin >= 0 && end > begin);
const previewModelLabel = new Function(app.slice(begin, end) + "\nreturn previewModelLabel;")();
assert.equal(previewModelLabel({ entryModel: "known-model", model: null, row: null, info: {} }).name, "known-model");
assert.equal(previewModelLabel({ entryModel: "fallback-id", model: { name: "Matched" }, row: {}, info: {} }).name, "Matched");
assert.ok(app.includes('n + " 个模型"'));
assert.equal(app.includes('n ? n + " 个模型" : "无模型"'), false);

assert.equal(app.includes("可能过时"), false);
assert.equal(app.includes("过时阈值"), false);
assert.ok(/const poor = m\.type !== "free" && !\(per > 0\)/.test(app));
assert.ok(app.includes("m.tokens / per"));
assert.ok(app.includes('data-metric="perUnit"]'));
assert.ok(app.includes("cellNum(perUnitControl(r) || null"));

assert.ok(app.includes("state.data?.routingData?.modelInfo"));
assert.equal(app.includes("x.m.ttft"), false);
assert.ok(app.includes('Math.round(x.tps) + " token/s"'), "压缩列表必须显示 token/s");
assert.equal(app.includes('"首字 " + Math.round(ttft)'), false);
assert.ok(app.includes("compress-ident") && app.includes("compress-figures"));
assert.ok(css.includes(".compress-ident") && css.includes(".compress-figures"));

// 路由预览只在点开组时计算，并先显示转圈。
assert.ok(app.includes("previewState.loading") && app.includes("正在按当前额度"));
assert.ok(css.includes(".rp-spin") && css.includes(".rp-progress"));
assert.ok(app.includes("Number.isFinite(g.modelCount) ? g.modelCount : (g.models || []).length"));
// 批量编辑补齐 magpie 组设置。
for (const key of ["note", "family", "effort", "classifier", "classifierMore", "classifyPrompt", "pick", "review", "firstToken", "patience", "compact", "off", "fast", "ultra", "levels", "match", "redact", "template", "rules", "weights", "effortMaps"]) {
  assert.ok(app.includes('data-batch="' + key + '"'), "批量编辑缺少 " + key);
}
for (const key of ["routing", "affinity", "unlists", "hidden", "sink", "noSink", "classifyImage", "disabled"]) {
  assert.ok(app.includes('select("' + key + '"'), "批量编辑缺少 " + key);
}
assert.ok(host.includes('"rules", "weights", "effortMaps"') && host.includes("GROUP_JSON_FIELDS"));
assert.ok(app.includes("更多设置（推理档位、匹配规则"));
assert.ok(host.includes('"sink", "noSink", "firstToken", "patience", "classifyImage", "compact"'));
assert.ok(host.includes('"redact", "template"') && host.includes('"classifierMore", "classifyPrompt"'));
assert.equal(css.includes("minmax(90px, 1.2fr)"), false);
assert.equal(css.includes(".stale {"), false);

const start = app.indexOf("  async function fpStart()");
const cancel = app.indexOf("  function fpCancel()", start);
const fpStart = app.slice(start, cancel);
const cancelBody = app.slice(cancel, app.indexOf("  async function fpBankRefresh()", cancel));
assert.ok(cancel > start, "找不到 fpCancel");
assert.ok(cancelBody.includes('abandonedJobs.set("fingerprint", token)'), "取消要立即丢弃本地运行态");
assert.ok(cancelBody.includes("delete next.fingerprint"), "取消要立即移除运行中的任务");
assert.equal(cancelBody.includes("fpState.cancelling = true"), false, "取消不能等宿主回音");
assert.ok(fpStart.indexOf('markPending("fingerprint", token)') < fpStart.indexOf("await flushSave(false)"));
assert.ok(fpStart.indexOf("renderFingerprint()") < fpStart.indexOf("await flushSave(false)"));
assert.ok(app.includes("普通测试不会联网更新参考库"));
assert.ok(app.includes("最多 1 MB，超出自动删除最早记录"));

assert.equal(app.includes("imageRewrite"), false);
assert.equal(app.includes("imageDescModel"), false);
assert.equal(app.includes("data-img-scan"), false);
assert.equal(app.includes("识别模型"), false);
assert.ok(app.includes('data-set="imageDedupe"'));
assert.equal(host.includes("describeImage"), false);
assert.equal(host.includes("manageImageScan"), false);
assert.equal(host.includes("图片内容（此前已识别"), false);
assert.equal(pkg.magpie.hooks, "hooks.mjs");
console.log("ui v0.7.3 regressions ok");
