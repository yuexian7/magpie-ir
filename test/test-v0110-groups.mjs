import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { previewGroups, flattenGroup, buildChatOnlyByGroup } from "../lib/route-preview.mjs";
import { reconcileSelectedModels } from "../lib/group-models.mjs";

// 真实根因回归（2026-12-16，0.11.0）：
// 用户反复看到「只有第一个路由组有模型数，后面全是 0」。宿主 0.7.4 起就用
// members ∪ placed ∪ match 解析出真实成员写进 previewGroups/modelCount；0.10 原生编辑
// 重写时页面只数 members ∪ placed，match 组全部变成 0。这里同时钉住：
//   1) 共享解析对 match / 嵌套组 / placed 旧数据 / 别名 / free: / re: 的结果；
//   2) 页面反推统一真实模型选择；ir- 保存重置 refs，非 IR 配置完全不改。

const row = (pid, models) => ({ providerId: pid, providerName: pid.toUpperCase(), models });
const rows = [
  row("p1", [
    { id: "flash-id", apiId: "flash", realModel: { id: "lib-flash", input: ["text"] } },
    { id: "chat-id", apiId: "chat", callLimit: "chat", realModel: { id: "lib-chat", input: ["text"] } },
    { id: "vision-id", apiId: "vision", realModel: { id: "lib-vision", input: ["text", "image"] } },
    { id: "free-id", apiId: "free-model", type: "free", realModel: { id: "lib-free", input: ["text"] } },
  ]),
  row("p2", [
    { id: "gpt-id", apiId: "gpt-5", realModel: { id: "lib-gpt", input: ["text", "image"] } },
  ]),
];

// ── 1. 共享解析：match / 嵌套 / placed 旧数据 / 别名 / free: / re:
const groups = [
  { id: "select", name: "All Models", match: ["*"], placed: ["p1/flash", "gone/stale-model"] },
  { id: "easy", name: "小任务", match: ["*flash*", "*free*"] },
  { id: "vision", name: "识图", match: ["*"] },
  { id: "regex", name: "正则", match: ["re:p2/.*", "free:p1/*"] },
  { id: "inner", name: "内层组", match: ["*gpt*"] },
  { id: "outer", name: "外层组", members: ["group/inner", "p1/flash-id"], placed: ["p1/flash-id", "group/inner"] },
  { id: "legacy", name: "旧 placed 组", placed: ["p1/flash", "p2/gpt-5"] },
  { id: "namedChat", name: "点名的仅聊天成员", members: ["p1/chat"], match: ["*"] },
  { id: "hidden", name: "隐藏", hidden: true, match: ["*"] },
];
const resolved = previewGroups(groups, rows);
const byId = new Map(resolved.map((g) => [g.id, g]));
const count = (id) => byId.get(id).models.map((m) => m.placed);
assert.equal(byId.has("hidden"), false, "隐藏组不出现在 previewGroups");
assert.deepEqual(count("select"), ["p1/flash-id", "p1/chat-id", "p1/vision-id", "p1/free-id", "p2/gpt-id"], "match:* 解析全部目录模型；placed 里的过期条目不算成员");
assert.deepEqual(byId.get("select").models.map((m) => m.source), ["named", "match", "match", "match", "match"], "点名的在前，匹配的按目录顺序在后");
assert.equal(byId.get("select").models[0].covered, true, "点名模型也被 * 覆盖：页面不能靠删 members 去停用它");
assert.deepEqual(count("easy"), ["p1/flash-id", "p1/free-id"], "glob 匹配");
assert.deepEqual(count("regex"), ["p1/free-id", "p2/gpt-id"], "re: 与 free: 规则（matched 按目录顺序）");
assert.equal(count("vision").length, 5, "同名组 match:* 全部模型");
assert.deepEqual(count("outer"), ["p1/flash-id", "p2/gpt-id"], "嵌套组成员展开，placed 决定外层顺序");
assert.deepEqual(byId.get("outer").models.map((m) => m.source), ["named", "group"], "嵌套组展开的模型来源是 group");
assert.equal(byId.get("outer").models[0].via, null);
assert.equal(byId.get("outer").models[1].via, "内层组", "记住从哪个子组进来");
assert.deepEqual(count("legacy"), ["p1/flash-id", "p2/gpt-id"], "旧数据只用 placed 表达成员仍能解析");
// 内部 id 与 apiId 指向同一个模型时只出现一次。
const aliasGroups = [{ id: "a", members: ["p1/flash-id"], match: ["p1/flash"] }];
assert.deepEqual(previewGroups(aliasGroups, rows)[0].models.map((m) => m.placed), ["p1/flash-id"], "别名归一化不重复");
// 嵌套循环引用不会无限展开。
const cyc = [{ id: "x", members: ["group/y"] }, { id: "y", members: ["group/x", "p1/flash"] }];
assert.deepEqual(previewGroups(cyc, rows).map((g) => g.models.length), [1, 1], "循环引用被当前递归栈截断");
// 失效点名成员单独报告，不当 0，也不自动删。
const staleGroup = [{ id: "s", name: "有失效成员", members: ["gone/removed", "p1/flash"], match: [] }];
const staleView = previewGroups(staleGroup, rows)[0];
assert.deepEqual(staleView.models.map((m) => m.placed), ["p1/flash-id"]);
assert.deepEqual(staleView.staleMembers, ["gone/removed"], "失效成员单独报告");
// 严格模式（聊天工具组）不把 placed 当成员，off 生效。
const catalog = [
  { placed: "p1/flash-id", provider: "p1", model: "flash-id", aliases: ["flash-id", "flash"], free: false },
  { placed: "p1/chat-id", provider: "p1", model: "chat-id", aliases: ["chat-id", "chat"], free: false },
  { placed: "p1/vision-id", provider: "p1", model: "vision-id", aliases: ["vision-id", "vision"], free: false },
  { placed: "p1/free-id", provider: "p1", model: "free-id", aliases: ["free-id", "free-model"], free: true },
  { placed: "p2/gpt-id", provider: "p2", model: "gpt-id", aliases: ["gpt-id", "gpt-5"], free: false },
];
const strictMap = new Map(groups.map((g) => [g.id, g]));
assert.deepEqual(flattenGroup("legacy", strictMap, null, new Set(), catalog, { strict: true }), [], "严格模式 placed 不成成员");
const offGroup = { id: "off", members: ["p1/flash", "p1/chat"], off: ["p1/flash"], routing: "order" };
assert.deepEqual(flattenGroup("off", new Map([["off", offGroup]]), null, new Set(), catalog, { strict: true }).map((e) => e.placed), ["p1/chat-id"], "off 成员在严格模式被排除");
assert.deepEqual(buildChatOnlyByGroup([offGroup], rows, { "p1|chat": { limit: "chat" } }), { off: ["p1|chat-id"] }, "聊天工具组名单仍按严格成员");

// ── 2. 页面：统一真实模型选择，所有原始供应商引用随同一勾选变化。
const app = readFileSync("page/app.js", "utf8");
const block = app.slice(app.indexOf("  function groupResolvedView("), app.indexOf("  function groupChanged("));
const baseBlock = app.slice(app.indexOf("  function groupBaseSelection("), app.indexOf("  const groupMemberFields"));
assert.equal(block.includes("groupKeptRefs"), false, "不再维护单独原生成员保留/删除路径");
const groupModelDrafts = new Map(), groupFilterDrafts = new Map();
const pageState = { data: { rows, currentGroups: [], previewGroups: resolved, groupModelSelections: {}, groupModelFilters: {} }, schemes: [] };
const ctx = { state: pageState, groupModelDrafts, groupFilterDrafts, groupMemberRefsDrafts: new Map(), console };
const labelBlock = app.slice(app.indexOf("  function providerModelLabel("), app.indexOf("  async function loadFingerprints("));
vm.runInNewContext(labelBlock + baseBlock + block + ";this.draft=groupDraftView;this.canonical=groupCanonicalRef;", ctx);
const draft = (g) => ctx.draft(g);
const viewById = new Map(groups.filter((g) => !g.hidden).map((g) => [g.id, draft(g)]));
assert.equal(viewById.get("select").refs.length, 5, "首次由宿主解析结果反推全部真实模型");
assert.equal(viewById.get("easy").refs.length, 2, "match 组反推真实模型不再是 0");
assert.equal(viewById.get("outer").refs.length, 2, "嵌套组反推统一选择");
assert.ok(viewById.get("select").chips.every(c=>c.source==="external"), "原生成员标记外部，只有IR新增才归IR拥有");
assert.equal(ctx.canonical("p1/flash:high"), "p1/flash-id", "旧 API ID / effort 引用仍可解析成内部 ID");

// 过滤作用于全部统一选择，不让原生/match 成员绕过限制。
groupFilterDrafts.set("vision", {noChat:true});
assert.deepEqual([...draft(groups.find(g=>g.id==="vision")).refs], ["p1/flash-id","p1/chat-id","p1/vision-id","p1/free-id","p2/gpt-id"],"过滤仅影响IR新加成员，不清理外部聊天模型");
rows[0].models.find(m=>m.id==="vision-id").magpieSupportsImage=true;
rows[1].models[0].magpieSupportsImage=true;
groupModelDrafts.set("ir-new",["lib-chat","lib-vision","lib-gpt","lib-free"]);
groupFilterDrafts.set("ir-new",{noChat:true,imageOnly:true});
assert.deepEqual([...draft({id:"ir-new",members:[]}).refs],["p1/vision-id","p2/gpt-id"],"只接受 magpie 图片能力，不借模型库输入能力");
groupFilterDrafts.set("ir-new",{});
assert.equal(draft({id:"ir-new",members:[]}).refs.length,4,"取消过滤立即恢复选择，不使用旧 excluded");
groupModelDrafts.set("select",[]);
assert.equal(draft(groups[0]).refs.length,5,"取消IR勾选不删除原生match成员");

// ── 3. reconcile：严格 ir- 组统一重置；非 IR 原样保留。
const reconcileBase = { groups: [
  { id: "ir-g", members: ["p1/flash-id:high","group/inner","gone/stale"], placed: ["p1/chat"], match:["*"], off:["p1/vision"], fast:["p1/flash"], ultra:["p1/chat"], rules:[{compact:true,use:"p1/chat"}] },
  { id: "g", members:["p1/chat"], placed:["gone/stale"], match:["*"], rules:[{use:"p1/chat"}] },
] };
const frozen=JSON.stringify(reconcileBase);
const filtered = reconcileSelectedModels(reconcileBase, { "ir-g": [] }, rows, {}, { "ir-g": { noChat: true, imageOnly: true } }, ["ir-g"]);
assert.deepEqual(filtered.config.groups[0].members, ["p1/flash-id:high","group/inner"], "空IR选择保留有效外部成员并清理已不存在成员");
assert.deepEqual(filtered.config.groups[0].placed, reconcileBase.groups[0].placed);
for(const key of ["match","off","fast","ultra"]) assert.deepEqual(filtered.config.groups[0][key],reconcileBase.groups[0][key], key+"保留原生配置");
assert.deepEqual(filtered.config.groups[1],reconcileBase.groups[1],"非 IR 组完整不改");
const picked = reconcileSelectedModels(reconcileBase, { "ir-g": ["lib-gpt","lib-vision","lib-chat"] }, rows, {}, { "ir-g": { noChat: true } }, ["ir-g"]);
assert.deepEqual(picked.config.groups[0].members,["p1/flash-id:high","group/inner","p2/gpt-id"],"清理已不存在成员且只新增未被原生off排除的 refs");
assert.deepEqual(picked.config.groups[0].placed,[...reconcileBase.groups[0].placed,"p2/gpt-id"]);
assert.deepEqual(picked.ownership["ir-g"],["p2/gpt-id"],"所有权只记录IR新增引用");
assert.deepEqual(picked.config.groups[0].rules,reconcileBase.groups[0].rules,"无关规则覆盖保留");
assert.equal(JSON.stringify(reconcileBase),frozen,"输入配置不改写");
const skipped=reconcileSelectedModels(reconcileBase,{g:["lib-gpt"]},rows,{}, {}, ["g"]);
assert.deepEqual(skipped.config,reconcileBase,"显式指定非 IR 组也不能写入");

// ── 4. 过滤没有持久自动排除；卡片由统一 refs 计数。
const host = readFileSync("host.js", "utf8");
assert.equal(/savedFilters\[id\]=\{[^}]*excluded/.test(host),false,"不写自动 excluded");
assert.ok(host.includes("不能把被过滤的模型写进持久排除表"));
assert.ok(app.includes("groupResolvedView") && app.includes("previewGroups"));
assert.ok(app.includes(".filter(isManagedGroup)"),"编辑卡片仅含严格 ir- 组");
console.log("route group resolver and strict IR real-model selections PASS");
