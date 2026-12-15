import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { previewGroups, flattenGroup, buildChatOnlyByGroup } from "./lib/route-preview.mjs";
import { reconcileSelectedModels } from "./lib/group-models.mjs";

// 真实根因回归（2026-12-16，0.11.0）：
// 用户反复看到「只有第一个路由组有模型数，后面全是 0」。宿主 0.7.4 起就用
// members ∪ placed ∪ match 解析出真实成员写进 previewGroups/modelCount；0.10 原生编辑
// 重写时页面只数 members ∪ placed，match 组全部变成 0。这里同时钉住：
//   1) 共享解析对 match / 嵌套组 / placed 旧数据 / 别名 / free: / re: 的结果；
//   2) 页面组卡片直接用宿主解析结果计数，过滤规则只拦「新增」，保存不把匹配成员写进 members。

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
assert.deepEqual(count("select"), ["p1/flash", "p1/chat", "p1/vision", "p1/free-model", "p2/gpt-5"], "match:* 解析全部目录模型；placed 里的过期条目不算成员");
assert.deepEqual(byId.get("select").models.map((m) => m.source), ["named", "match", "match", "match", "match"], "点名的在前，匹配的按目录顺序在后");
assert.equal(byId.get("select").models[0].covered, true, "点名模型也被 * 覆盖：页面不能靠删 members 去停用它");
assert.deepEqual(count("easy"), ["p1/flash", "p1/free-model"], "glob 匹配");
assert.deepEqual(count("regex"), ["p1/free-model", "p2/gpt-5"], "re: 与 free: 规则（matched 按目录顺序）");
assert.equal(count("vision").length, 5, "同名组 match:* 全部模型");
assert.deepEqual(count("outer"), ["p1/flash", "p2/gpt-5"], "嵌套组成员展开，placed 决定外层顺序");
assert.deepEqual(byId.get("outer").models.map((m) => m.source), ["named", "group"], "嵌套组展开的模型来源是 group");
assert.equal(byId.get("outer").models[0].via, null);
assert.equal(byId.get("outer").models[1].via, "内层组", "记住从哪个子组进来");
assert.deepEqual(count("legacy"), ["p1/flash", "p2/gpt-5"], "旧数据只用 placed 表达成员仍能解析");
// 内部 id 与 apiId 指向同一个模型时只出现一次。
const aliasGroups = [{ id: "a", members: ["p1/flash-id"], match: ["p1/flash"] }];
assert.deepEqual(previewGroups(aliasGroups, rows)[0].models.map((m) => m.placed), ["p1/flash"], "别名归一化不重复");
// 嵌套循环引用不会无限展开。
const cyc = [{ id: "x", members: ["group/y"] }, { id: "y", members: ["group/x", "p1/flash"] }];
assert.deepEqual(previewGroups(cyc, rows).map((g) => g.models.length), [1, 1], "循环引用被当前递归栈截断");
// 失效点名成员单独报告，不当 0，也不自动删。
const staleGroup = [{ id: "s", name: "有失效成员", members: ["gone/removed", "p1/flash"], match: [] }];
const staleView = previewGroups(staleGroup, rows)[0];
assert.deepEqual(staleView.models.map((m) => m.placed), ["p1/flash"]);
assert.deepEqual(staleView.staleMembers, ["gone/removed"], "失效成员单独报告");
// 严格模式（聊天工具组）不把 placed 当成员，off 生效。
const catalog = [
  { placed: "p1/flash", provider: "p1", model: "flash", aliases: ["flash", "flash-id"], free: false },
  { placed: "p1/chat", provider: "p1", model: "chat", aliases: ["chat", "chat-id"], free: false },
  { placed: "p1/vision", provider: "p1", model: "vision", aliases: ["vision", "vision-id"], free: false },
  { placed: "p1/free-model", provider: "p1", model: "free-model", aliases: ["free-model", "free-id"], free: true },
  { placed: "p2/gpt-5", provider: "p2", model: "gpt-5", aliases: ["gpt-5", "gpt-id"], free: false },
];
const strictMap = new Map(groups.map((g) => [g.id, g]));
assert.deepEqual(flattenGroup("legacy", strictMap, null, new Set(), catalog, { strict: true }), [], "严格模式 placed 不成成员");
const offGroup = { id: "off", members: ["p1/flash", "p1/chat"], off: ["p1/flash"], routing: "order" };
assert.deepEqual(flattenGroup("off", new Map([["off", offGroup]]), null, new Set(), catalog, { strict: true }).map((e) => e.placed), ["p1/chat"], "off 成员在严格模式被排除");
assert.deepEqual(buildChatOnlyByGroup([offGroup], rows, { "p1|chat": { limit: "chat" } }), { off: ["p1|chat"] }, "聊天工具组名单仍按严格成员");

// ── 2. 页面：组卡片直接用宿主解析结果计数（vm 里跑真实源码）
const app = readFileSync("page/app.js", "utf8");
const block = app.slice(app.indexOf("  function groupResolvedView("), app.indexOf("  function groupChanged("));
assert.ok(block.includes("groupKeptRefs"), "页面源码块包含保存保留逻辑");
const groupModelDrafts = new Map(), groupFilterDrafts = new Map(), groupNativeRemoved = new Map();
const pageState = { data: { rows, currentGroups: [], previewGroups: resolved, groupModelSelections: {}, groupModelOwnership: {}, groupModelFilters: {} }, schemes: [] };
const ctx = { state: pageState, groupModelDrafts, groupFilterDrafts, groupNativeRemoved, console };
vm.runInNewContext(block + ";this.draft=groupDraftView;this.kept=groupKeptRefs;", ctx);
const draft = (g) => ctx.draft(g);
const viewById = new Map(groups.filter((g) => !g.hidden).map((g) => [g.id, draft(g)]));
assert.equal(viewById.get("select").refs.length, 5, "select 不再只数 placed(2)→5");
assert.equal(viewById.get("easy").refs.length, 2, "match 组不再是 0");
assert.equal(viewById.get("vision").refs.length, 5);
assert.equal(viewById.get("outer").refs.length, 2, "嵌套组模型数");
const chipOf = (view, ref) => view.chips.find((c) => c.ref === ref);
assert.equal(chipOf(viewById.get("select"), "p1/flash").native, true);
assert.equal(chipOf(viewById.get("select"), "p1/flash").covered, true);
assert.equal(chipOf(viewById.get("select"), "p1/chat").source, "match");
assert.equal(chipOf(viewById.get("outer"), "p2/gpt-5").source, "group");

// 过滤规则：只拦本次新增勾选，不藏、不删 magpie 自己的现有 members/match/嵌套成员。
const filterState = { ...pageState, data: { ...pageState.data, groupModelFilters: { vision: { noChat: true }, select: { imageOnly: true } } } };
const fctx = { state: filterState, groupModelDrafts, groupFilterDrafts, groupNativeRemoved, console };
vm.runInNewContext(block + ";this.draft=groupDraftView;", fctx);
assert.deepEqual([...fctx.draft(groups.find((g) => g.id === "vision")).refs], ["p1/flash", "p1/chat", "p1/vision", "p1/free-model", "p2/gpt-5"], "禁止添加仅聊天不隐藏现有 match 成员，真实组数保持不变");
const namedChat = fctx.draft(groups.find((g) => g.id === "namedChat"));
assert.ok(namedChat.refs.includes("p1/chat"), "点名成员是 magpie 自己的配置：仅聊天也照常显示，不被过滤规则藏掉");
assert.equal(chipOf(namedChat, "p1/chat").native, true);
const selectFiltered = fctx.draft(groups.find((g) => g.id === "select"));
assert.ok(selectFiltered.refs.includes("p1/flash") && selectFiltered.refs.includes("p2/gpt-5"), "只显示图片输入时不收起点名成员");
assert.equal(selectFiltered.refs.includes("p1/free-model"), true, "imageOnly 不隐藏现有 match 成员");
assert.equal(chipOf(selectFiltered, "p1/flash").native, true, "被规则覆盖也仍是点名成员");

// 新增 picked 仍受过滤：空组勾选仅聊天/图片/纯文本模型，只预览合格新增项。
pageState.data.previewGroups.push({id:"new",models:[]});
groupModelDrafts.set("new",["lib-chat","lib-vision","lib-gpt","lib-free"]);
groupFilterDrafts.set("new",{noChat:true,imageOnly:true});
assert.deepEqual([...ctx.draft({id:"new",members:[]}).refs],["p1/vision","p2/gpt-5"],"过滤只限制新增 picked");
groupFilterDrafts.set("new",{});
assert.equal(ctx.draft({id:"new",members:[]}).refs.length,4,"取消过滤立即恢复新增项，不使用旧 excluded");

// 保存：match 成员绝不写进 members；嵌套组引用保留；插件加入的模型按勾选保留。
const outerGroup = groups.find((g) => g.id === "outer");
const keptOuter = ctx.kept(outerGroup, new Set(), new Set(), new Set());
assert.deepEqual([...keptOuter.members], ["group/inner", "p1/flash-id"], "嵌套组引用原位保留，内部 id 不被改写");
assert.deepEqual([...keptOuter.placed], ["p1/flash-id", "group/inner"]);
const selectGroup = groups.find((g) => g.id === "select");
const keptSelect = ctx.kept(selectGroup, new Set(), new Set(), new Set());
assert.deepEqual([...keptSelect.members], [], "select 的 members 本来就是空，保存不会把 3 个匹配成员写进来");
assert.deepEqual([...keptSelect.placed], ["p1/flash", "gone/stale-model"], "placed 原样保留（过期条目也不擅自删）");
const ownedGroup = { id: "o", members: ["keep/native", "p1/flash", "p1/chat"] };
assert.deepEqual([...ctx.kept(ownedGroup, new Set(["p1/flash", "p1/chat"]), new Set(), new Set(["p1/flash"])).members], ["keep/native", "p1/flash"], "插件加的模型取消勾选后删除，magpie 原生成员留着");
assert.deepEqual([...ctx.kept(ownedGroup, new Set(["p1/flash", "p1/chat"]), new Set(["keep/native"]), new Set(["p1/flash"])).members], ["p1/flash"], "✕ 掉的成员移除；插件加入但已取消勾选的也移除");
assert.deepEqual([...ctx.kept(ownedGroup, new Set(), new Set(), new Set(["p1/flash"])).members], ["keep/native", "p1/flash", "p1/chat"], "匹配成员不在保留逻辑里被写成手写成员");

// 删除按钮存 canonical ref，但 members/placed 可能是内部 id 或 effort ref；删除比较要 canonical，写回保持 raw。
const aliasRemove={id:"aliasRemove",members:["p1/flash-id:high","group/inner","p2/gpt-id"],placed:["p1/flash-id","group/inner","p2/gpt-id"]};
const removedAlias=ctx.kept(aliasRemove,new Set(),new Set(["p1/flash"]),new Set());
assert.deepEqual([...removedAlias.members],["group/inner","p2/gpt-id"],"canonical 删除 raw alias:effort，嵌套组不删除");
assert.deepEqual([...removedAlias.placed],["group/inner","p2/gpt-id"],"canonical 删除 placed raw alias");
assert.deepEqual([...ctx.kept(aliasRemove,new Set(["p1/flash"]),new Set(),new Set()).members],["group/inner","p2/gpt-id"],"canonical ownership 取消勾选删除 raw alias");
assert.deepEqual([...ctx.kept(aliasRemove,new Set(["p1/flash-id"]),new Set(),new Set(["p1/flash"])).members],["p1/flash-id:high","group/inner","p2/gpt-id"],"raw ownership+canonical picked 保留 raw ref 不覆写");

// ── 3. 宿主 reconcile：过滤开关不能删 magpie 原生成员，也不注入匹配成员
const reconcileBase = { groups: [
  { id: "g", members: ["p1/flash", "p1/chat", "p1/vision"], placed: ["p1/flash", "p1/chat", "p1/vision"] },
] };
const filtered = reconcileSelectedModels(reconcileBase, { g: [] }, rows, {}, { g: { noChat: true, imageOnly: true } }, ["g"]);
assert.deepEqual(filtered.config.groups[0].members, ["p1/flash", "p1/chat", "p1/vision"], "过滤开关只限制添加，不删除 magpie 的原生成员");
const picked = reconcileSelectedModels(reconcileBase, { g: ["lib-gpt", "lib-vision"] }, rows, {}, { g: { noChat: true } }, ["g"]);
assert.deepEqual(picked.config.groups[0].members, ["p1/flash", "p1/chat", "p1/vision", "p2/gpt-5"], "勾选的图片模型加进来，仅聊天勾选被过滤；匹配出来的 chat/free 不因过滤规则之外的原因被删");
assert.deepEqual(picked.ownership.g, ["p2/gpt-5"], "所有权只记插件加入的模型");

// ── 4. 宿主不再把过滤结果写进持久排除表（否则取消勾选也回不来）
const host = readFileSync("host.js", "utf8");
assert.equal(/savedFilters\[id\]=\{[^}]*excluded/.test(host), false, "host 组保存不再写自动 excluded");
assert.ok(host.includes("不能把被过滤的模型写进持久排除表"), "host 记录过滤规则语义");
assert.ok(app.includes("match 匹配出来的模型绝不写进 members/placed"), "页面保存注释点明不污染 members");
assert.ok(app.includes("groupResolvedView") && app.includes("previewGroups"), "页面组卡片用宿主解析结果");

console.log("route group counts: match / nested / placed legacy / filters / save provenance PASS");