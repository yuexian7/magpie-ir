// 路由组页：标题栏两行 + 模型列表常显全部启用模型并分色（0.18.7）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const app = readFileSync("page/app.js", "utf8");
const css = readFileSync("page/app.css", "utf8");
const block = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return app.slice(i, j); };
const rows = [{ providerId: "p", providerName: "P", models: [
  { id: "blue", name: "Blue", libraryId: "L1", realModel: { id: "L1" }, magpieSupportsImage: true },
  { id: "yellow", name: "Yellow", libraryId: "L2", realModel: { id: "L2" }, magpieSupportsImage: true, off: true },
  { id: "chat", name: "Chat", libraryId: "L3", realModel: { id: "L3" }, magpieSupportsImage: true, callLimit: "chat" },
  { id: "noimg", name: "NoImg", libraryId: "L4", realModel: { id: "L4" }, magpieSupportsImage: false },
  { id: "idle", name: "Idle", libraryId: "L5", realModel: { id: "L5" }, magpieSupportsImage: true },
  { id: "ext", name: "Ext", libraryId: "L6", realModel: { id: "L6" }, magpieSupportsImage: true },
] }];
const g = { id: "ir-g", name: "G", off: ["p/yellow"] };
const state = { data: { rows, groupModelOwnership: {}, groupModelFilters: {}, groupModelSelections: {}, modelLibraryEntries: [] } };
const ctx = {
  state, groupModelDrafts: new Map([["ir-g", ["L1", "L2", "L3", "L4"]]]),
  groupFilterDrafts: new Map([["ir-g", { noChat: true, imageOnly: true }]]),
  groupMemberRefsDrafts: new Map(), groupBaseSelection: () => ["L1", "L5"],
  providerModelLabel: (m) => m.name, groupPickerModels: () => [],
  groupCanonicalRef: (x) => String(x),
  groupResolvedView: () => ({ models: [{ placed: "p/ext" }], staleMembers: ["p/ghost"] }),
};
vm.runInNewContext(block("  function groupDraftView(g) {", "  // 路由组页的「预览路由顺序」：组和路由方式都已确定，只画这个组的详情。") + ";this.view=groupDraftView;this.changed=groupChanged;", ctx);
const v = ctx.view(g);
assert.equal(JSON.stringify(v.list.map((c) => c.ref + ":" + c.state)), JSON.stringify([
  "p/blue:picked", "p/ext:external", "p/idle:idle", "p/chat:filtered", "p/noimg:filtered",
]), "本组添加蓝 → magpie 添加蓝 → 没添加 → 过滤最后，停用与不存在不显示");
assert.equal(JSON.stringify(Array.from(v.refs)), JSON.stringify(["p/ext", "p/blue"]), "只显示有效已添加模型，已不存在的 magpie 成员不显示");
assert.ok(v.chips.every((c) => c.source === "external" || c.source === "picked"));
assert.ok(!v.list.some(c=>c.ref==="p/yellow"||c.ref==="p/ghost"),"停用和不存在成员不显示");
assert.ok(!app.includes("成员当前不可用")&&!css.includes(".group-chip.unavailable"),"不再渲染黄色态或不可用计数");
ctx.groupFilterDrafts.set("ir-g", { noChat: false, imageOnly: true });
const relaxed = ctx.view(g);
assert.equal(relaxed.list.find((c) => c.ref === "p/chat").state, "picked", "取消禁止仅聊天后，已勾选的仅聊天模型回到已添加");
assert.equal(relaxed.list.find((c) => c.ref === "p/noimg").state, "filtered");
// 标题栏两行 + 预览入口 + 列表高度不变。
assert.ok(app.includes("group-head-row group-head-tools") && app.includes("data-group-preview=") && app.includes("预览路由顺序</button>"));
const head = app.slice(app.indexOf("const head='<div class=\"card-head group-head\">"), app.indexOf("return '<section class=\"card existing-group\""));
for (const part of ["添加模型", "data-group-model-save", "data-group-clear-models", "data-group-delete", "data-group-enable", "data-group-filter=\"noChat\"", "data-group-filter=\"imageOnly\"", "data-group-preview"]) assert.ok(head.includes(part) || part === "data-group-clear-models" && app.includes("clearModels="), part + " 缺失");
assert.ok(app.includes("class=\"group-chip '+c.state+'\""), "胶囊按状态带类名");
for (const sel of [".group-chip.picked, .group-chip.external", ".group-chip.filtered", ".group-chip.idle", ".existing-group .group-head { flex-direction:column", ".dialog.rp-locked .rp-list { display: none; }"]) assert.ok(css.includes(sel), sel + " 样式缺失");
assert.ok(css.includes(".group-preview { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; max-height: 180px; overflow: auto; }"), "模型列表高度保持 180px");
assert.ok(app.includes("function openGroupRoutePreview(id)") && app.includes("openRoutePreview(scheme, { group: id, draft: {") && app.includes("previewState.locked = o.group != null"), "路由组页预览锁定当前组");
console.log("group models UI: all enabled models listed, colored order, two-row header, locked preview entry PASS");