import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const app = readFileSync("page/app.js", "utf8");
const block = (a, b) => app.slice(app.indexOf(a), app.indexOf(b, app.indexOf(a)));
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.className = ""; this.classList = { add() {} }; this.value = ""; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = [...items]; this.scrollTop = 0; }
  addEventListener(event, fn) { this.handlers[event] = fn; }
  setAttribute(key, value) { this[key] = value; }
  focus() {}
}
const menu = new Element("menu");
let positioned = 0;
const drafts = new Map(), providerDrafts = new Map(), filterDrafts = new Map();
const entries = [
  { id: "claude-opus-47", name: "Claude Opus 4.7", providerId: "pub", providerName: "Pub", releaseDate: "2026-01-01", prices: { usd: { output: 30 } } },
  { id: "claude-opus-48", name: "Claude Opus 4.8", providerId: "pub", providerName: "Pub", releaseDate: "2026-02-01", prices: { usd: { output: 20 } } },
  { id: "claude-sonnet-47", name: "Claude Sonnet 4.7", providerId: "pub", providerName: "Pub", releaseDate: "2026-01-15", prices: { usd: { output: 50 } } },
  { id: "gemini-flash-2", name: "Gemini 2.5 Flash", providerId: "pub", providerName: "Pub", releaseDate: "2026-01-20", prices: { usd: { output: 5 } } },
 ];
const ctx = {
  isIRGroupId: (id) => id.startsWith("ir-"),
  isManagedGroup: (g) => !!(g && g.id && g.id.startsWith("ir-")),
  groupBaseSelection: () => [],
  document: { createElement: (tag) => new Element(tag), createTextNode: (text) => ({ text }) },
  $: () => menu, openMenu: () => menu.replaceChildren(), positionMenu() {}, positionPersistentMenu() { positioned++; }, closeMenu() {}, renderGroups() {}, updateGroupSave() {},
  state: { data: { modelLibraryEntries: entries, currentGroups: [{ id: "ir-g" }], groupModelFilters: { "ir-g": {} } } },
  groupModelDrafts: drafts, groupProviderDrafts: providerDrafts, groupFilterDrafts: filterDrafts,
  newestModelFirst: (a, b) => (Date.parse(b.releaseDate || "") || 0) - (Date.parse(a.releaseDate || "") || 0),
 };
vm.runInNewContext(block("  function groupModelReleasedAt(", "  function updateGroupSave(") + block("  function groupSelectProvider(", "  async function saveGroupPatch(") + ";this.open=openGroupModelPicker;", ctx);
ctx.open({}, "ir-g");
const list = menu.children[1];
const providerSection = () => list.children[0];
assert.equal(providerSection().children.length, 1, "供应商默认收起");
assert.equal(positioned, 1, "仅在首次打开时定位一次");
list.scrollTop = 180;
providerSection().children[0].children[1].handlers.click();
assert.equal(providerSection().children.length, 4, "展开供应商后显示三个系列组");
assert.equal(list.scrollTop, 180, "展开供应商不移动列表视角");
assert.equal(positioned, 1, "展开不重算菜单位置");
const seriesSections = providerSection().children.slice(1);
const seriesToggleText = (section) => section.children[0].children[1].textContent;
assert.deepEqual(seriesSections.map(seriesToggleText), ["▾ Sonnet系列 · 0/1", "▾ Opus系列 · 0/2", "▾ Flash系列 · 0/1"], "系列按最新发布模型输出价从贵到便宜");
assert.deepEqual(seriesSections.map((section) => section.children.length), [2, 3, 2], "系列默认展开");
assert.deepEqual(seriesSections[1].children.slice(1).map((row) => row.children[1].textContent), ["Claude Opus 4.8 · claude-opus-48", "Claude Opus 4.7 · claude-opus-47"], "系列内按发布时间从新到旧");
const opusCheck = seriesSections[1].children[0].children[0];
opusCheck.checked = true; opusCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g")].sort(), ["claude-opus-47", "claude-opus-48"]);
assert.equal(providerDrafts.get("ir-g")["pub|opus"].enabled, true, "系列全选联动系列自动添加");
assert.deepEqual(providerDrafts.get("ir-g")["pub|opus"].known.sort(), ["claude-opus-47", "claude-opus-48"]);
const opusAuto = providerSection().children[2].children[0].children[2].children[0];
assert.equal(opusAuto.checked, true);
opusAuto.checked = false; opusAuto.handlers.change();
assert.equal(providerDrafts.get("ir-g")["pub|opus"].enabled, false, "系列自动添加可单独关闭");
assert.deepEqual([...drafts.get("ir-g")].sort(), ["claude-opus-47", "claude-opus-48"], "关闭自动添加不清除已选模型");
list.scrollTop = 140;
providerSection().children[1].children[0].children[0].checked = true; providerSection().children[1].children[0].children[0].handlers.change();
assert.equal(list.scrollTop, 140, "全选和自动添加也不重置视角");
providerSection().children[2].children[0].children[1].handlers.click();
assert.equal(providerSection().children[2].children.length, 1, "系列可折叠");
assert.equal(list.scrollTop, 140, "折叠系列不移动列表视角");
assert.equal(positioned, 1, "系列展开或选择都不重新定位面板");
const pickerSource = app.slice(app.indexOf("  function openGroupModelPicker("), app.indexOf("  async function saveGroupPatch("));
assert.equal(pickerSource.includes("positionMenu("), false, "重绘不重新按触发按钮计算菜单坐标");
assert.ok(pickerSource.includes("list.replaceChildren(...staging.children)") && !pickerSource.includes("list.replaceChildren();"), "先构建完整列表再一次换入，避免清空触发顶部滚动夹取");
assert.ok(pickerSource.includes("list.scrollTop=scrollTop"), "勾选搜索与展开沿用同一列表视角");
assert.ok(pickerSource.includes('toggle.addEventListener("mousedown",e=>e.preventDefault())'), "鼠标展开不把焦点滚动带到新节点");
console.log("group series picker: collapsed provider, expanded series, price order, select-all and auto-add PASS");
