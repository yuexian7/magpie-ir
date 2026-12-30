import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {normalizeModelRefs} from "../lib/model-refs.mjs";
import {previewGroups,modelCatalog,resolveGroupEntries} from "../lib/route-preview.mjs";
import {advanceProviderSelections,reconcileSelectedModels,planGroupModelSync,pruneChatOnlyMembers,restoreChatOnlyAutoOff} from "../lib/group-models.mjs";
// 专项回归：路由组「添加模型」按发布供应商分组勾选、供应商全选/取消、
// 「自动添加新发布模型」开关跨刷新快照，以及现有过滤规则不被破坏。
const provider=(id,name)=>({providerId:id,providerName:name});
const entriesAtEnable=[{id:"pub-a/old",...provider("pub-a","Pub A")},{id:"pub-b/x",...provider("pub-b","Pub B")}];
const entriesLater=[...entriesAtEnable,
 {id:"pub-a/new",...provider("pub-a","Pub A")},
 {id:"pub-a/chat",...provider("pub-a","Pub A")},
 {id:"pub-a/vision",...provider("pub-a","Pub A")},
 {id:"pub-b/later",...provider("pub-b","Pub B")}];
const selections={"ir-g1":["pub-a/old"],"ir-g2":["pub-a/old"]};
const providers={"ir-g1":{"pub-a":{enabled:true,known:["pub-a/old"]}},"ir-g2":{"pub-a":{enabled:false,known:["pub-a/old"]}}};
const frozen=JSON.stringify({selections,providers});
let out=advanceProviderSelections(selections,providers,entriesAtEnable);
assert.deepEqual(out.selections["ir-g1"],["pub-a/old"],"启用时不补历史模型，只记录快照");
assert.deepEqual(out.providers["ir-g1"]["pub-a"].known,["pub-a/old"]);
assert.equal(JSON.stringify({selections,providers}),frozen,"不改写入参");
out=advanceProviderSelections(out.selections,out.providers,entriesLater);
assert.deepEqual(out.selections["ir-g1"],["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"刷新补入本次新增发布模型");
assert.deepEqual(out.providers["ir-g1"]["pub-a"].known,["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"快照持久化，取消勾选不再被加回");
assert.deepEqual(out.selections["ir-g2"],["pub-a/old"],"开关关闭的供应商不自动添加");
const again=advanceProviderSelections(out.selections,out.providers,entriesLater);
assert.deepEqual(again.selections,out.selections,"第二轮幂等");
assert.deepEqual(again.providers,out.providers,"快照第二轮不变");
const unchecked=advanceProviderSelections({"ir-g1":["pub-a/old"]},{"ir-g1":{"pub-a":{enabled:true,known:["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"]}}},entriesLater);
assert.deepEqual(unchecked.selections["ir-g1"],["pub-a/old"],"用户取消勾选的模型不被加回");
// 供应商启用自动添加但当前一个模型都没选：后续新发布模型仍然要补进来。
const emptySelection=advanceProviderSelections({"ir-g1":[]},{"ir-g1":{"pub-a":{enabled:true,known:["pub-a/old"]}}},entriesLater);
assert.deepEqual(emptySelection.selections["ir-g1"],["pub-a/new","pub-a/chat","pub-a/vision"],"零选择供应商也能自动补入新发布模型");
assert.deepEqual(emptySelection.providers["ir-g1"]["pub-a"].known,["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"零选择供应商的新模型写入快照");
// 供应商启用时连一个现有模型都没有：之后出现的模型全部视为新发布。
const emptyProvider=advanceProviderSelections({"ir-g1":[]},{"ir-g1":{"pub-a":{enabled:true,known:[]}}},entriesLater);
assert.deepEqual(emptyProvider.selections["ir-g1"],["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"供应商原先零模型也可接住之后发布的模型");
// 选中真实模型 ID 后，映射所有本地账号里对应的原始 ref，并遵循过滤规则。
const rows=[{providerId:"acc-a",models:[
 {id:"orig-old",realModel:{id:"pub-a/old"}},
 {id:"orig-new",realModel:{id:"pub-a/new"}},
 {id:"orig-chat",callLimit:"chat",realModel:{id:"pub-a/chat"}},
 {id:"orig-img",input:["image"],realModel:{id:"pub-a/vision"}}
]},{providerId:"acc-b",models:[{id:"orig-x",realModel:{id:"pub-b/x"}}]}];
const native={id:"g1",members:["keep/native","acc-a/orig-gone"],placed:["keep/native"],match:["*"],rules:[{use:"keep/native"}]};
const base={groups:[{id:"ir-g1",members:["keep/native","acc-a/orig-gone"],placed:["keep/native","acc-a/orig-gone"],hidden:false},{id:"ir-g2",members:["keep/native"],placed:["keep/native"],hidden:false},native],groupOrder:["ir-g1","ir-g2","g1"]};
const ownership={"ir-g1":["acc-a/orig-gone"],"ir-g2":[]};
const reconciledSelections={...out.selections,"ir-g2":["pub-a/old","pub-a/vision"]};
let rec=reconcileSelectedModels(base,reconciledSelections,rows,ownership,{"ir-g1":{noChat:true},"ir-g2":{imageOnly:true}});
assert.equal(rec.added,4,"g1 加三个非聊天模型、g2 加一个图片模型");
assert.ok(!rec.config.groups[0].members.includes("acc-a/orig-chat"),"禁止添加仅聊天模型仍生效");
assert.ok(rec.config.groups[0].members.includes("acc-a/orig-img"),"图片模型可加入非图片专属组");
assert.ok(rec.config.groups[1].members.includes("acc-a/orig-img"));
assert.ok(!rec.config.groups[1].members.includes("acc-a/orig-old"),"仅图片组不加纯文本模型");
assert.equal(rec.config.groups[0].members.includes("acc-a/orig-gone"),false,"取消勾选的原有自动模型被移除");
assert.equal(rec.config.groups[0].members.includes("keep/native"),false,"IR 刷新清理目录已不存在的外部原生成员");
assert.deepEqual(rec.ownership["ir-g1"],["acc-a/orig-old","acc-a/orig-new","acc-a/orig-img"],"记录统一选择的实际成员");
assert.deepEqual(rec.config.groups[2],native,"非 IR 组完整保留");
const rerun=reconcileSelectedModels(rec.config,reconciledSelections,rows,rec.ownership,{"ir-g1":{noChat:true},"ir-g2":{imageOnly:true}});
assert.deepEqual(rerun.config,rec.config,"再次刷新不重复写配置");
assert.equal(rerun.added,0);
// 供应商全选/取消与开关快照的页面纯函数（与选择框共用同一实现）。
const app=readFileSync("page/app.js","utf8"),hostText=readFileSync("host.js","utf8"),css=readFileSync("page/app.css","utf8"),lib=readFileSync("lib/group-models.mjs","utf8");
const block=(a,b)=>app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
const page={};vm.runInNewContext(block("  function groupSelectProvider(","  function openGroupModelPicker(")+";this.select=groupSelectProvider;this.toggle=groupProviderToggle;",page);
const providerModels=[{id:"pub-a/old"},{id:"pub-a/new"}];
assert.deepEqual([...page.select(new Set(["pub-b/x"]),providerModels,true)].sort(),["pub-a/new","pub-a/old","pub-b/x"],"供应商全选只影响该供应商");
assert.deepEqual([...page.select(new Set(["pub-a/old","pub-a/new","pub-b/x"]),providerModels,false)].sort(),["pub-b/x"],"取消全选只清该供应商");
const toggled=page.toggle({},("pub-a"),true,providerModels);
assert.deepEqual(JSON.parse(JSON.stringify(toggled)),{"pub-a":{enabled:true,known:["pub-a/old","pub-a/new"]}},"开关记录当前快照");
assert.equal(page.toggle(toggled,"pub-a",false,providerModels)["pub-a"].enabled,false,"开关可关闭，快照保留");
assert.ok(app.includes("group-provider-row")&&app.includes("check.indeterminate")&&app.includes("自动添加新发布模型"));
assert.ok(app.includes("groupProviderDrafts.delete(id)"),"保存成功后清理供应商草稿");
assert.ok(app.includes("...(providers?{providers}:{})")&&app.includes("providers=memberChanged?{[id]:groupProviderDrafts.get(id)"),"保存时提交供应商开关状态");
assert.ok(hostText.includes("groupModelProviders")&&hostText.includes("advanceProviderSelections"),"宿主持久化并推进供应商快照");
assert.ok(!hostText.includes("if(!current.length)continue;"),"零现有模型的供应商订阅不被丢弃");
assert.ok(hostText.includes("if(result && await syncGroupModels(requestOptions, run))result=await refresh"),"刷新后按最新本地模型应用新发布模型");
assert.ok(hostText.includes("模型库尚未就绪，请先更新模型库"),"模型库缺失时不误删勾选");
assert.ok(css.includes(".group-provider-row")&&css.includes(".group-provider-auto"),"选择框样式就位");
assert.ok(lib.includes("advanceProviderSelections"));
// Minimal DOM exercises the actual picker event handlers without network/accounts.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.handlers={};this.className="";this.classList={add:()=>{}};this.value="";}
  append(...items){this.children.push(...items);}
   replaceChildren(...items){this.children=[...items];this.scrollTop=0;}
  addEventListener(event,fn){this.handlers[event]=fn;}
  setAttribute(key,value){this[key]=value;}
  focus(){}
}
const menu=new Element("menu"),drafts=new Map(),providerDrafts=new Map(),filterDrafts=new Map();let saveUpdates=0;
const recent=new Date().toISOString();
const domEntries=[{id:"pub-a/old",name:"Old",providerId:"pub-a",providerName:"Pub A",releaseDate:"2000-01-01"},{id:"pub-a/new",name:"New",providerId:"pub-a",providerName:"Pub A",releaseDate:recent},{id:"pub-b/x",name:"Other",providerId:"pub-b",providerName:"Pub B",releaseDate:recent}];
const dom={isIRGroupId:id=>id.startsWith("ir-"),isManagedGroup:g=>!!(g&&g.id&&g.id.startsWith("ir-")),groupBaseSelection:()=>[],document:{createElement:tag=>new Element(tag),createTextNode:text=>({text})},$:()=>menu,openMenu:()=>menu.replaceChildren(),positionMenu:()=>{},positionPersistentMenu:()=>{},closeMenu:()=>{},renderGroups:()=>{},updateGroupSave:()=>saveUpdates++,state:{data:{modelLibraryEntries:domEntries,currentGroups:[{id:"ir-g"}],groupModelFilters:{"ir-g":{filter:true,months:6},"ir-g2":{filter:true,months:6}}}},groupModelDrafts:drafts,groupProviderDrafts:providerDrafts,groupFilterDrafts:filterDrafts,newestModelFirst:()=>0};
vm.runInNewContext(block("  function groupModelReleasedAt(","  function updateGroupSave(")+block("  function groupSelectProvider(","  async function saveGroupPatch(")+";this.open=openGroupModelPicker;",dom);
dom.open({},"ir-g");
const list=menu.children[1];
assert.equal(list.children.length,2,"默认先显示发布供应商");
assert.equal(list.children[0].children.length,1,"默认折叠单模型");
const providerRow=()=>list.children[0].children[0];
providerRow().children[0].checked=true;providerRow().children[0].handlers.change();
assert.deepEqual([...drafts.get("ir-g")].sort(),["pub-a/new"],"供应商全选只含过滤后模型，不影响其他供应商");
assert.equal(providerRow().children[1].textContent,"▸ Pub A · 1/1","供应商计数只含过滤后模型");
providerRow().children[1].handlers.click();
assert.equal(list.children[0].children.length,2,"点击供应商只展开过滤后模型");
list.scrollTop=180;menu.style={top:"90px",left:"20px"};
list.children[1].children[0].children[1].handlers.click();
assert.equal(list.scrollTop,180,"展开另一个供应商保留滚动位置");
assert.equal(menu.style.top,"90px","展开时菜单不突然重新定位");
assert.equal(list.children[0].children.length,2,"前面供应商仍展开");
assert.equal(list.children[1].children.length,2,"新的供应商正常展开");
const one=list.children[0].children[1].children[1].children[0];one.checked=false;one.handlers.change();
assert.equal(providerRow().children[0].checked,false,"单模型取消更新供应商未选状态");
const autoInput=providerRow().children[2].children[0];autoInput.checked=true;autoInput.handlers.change();
assert.equal(providerDrafts.get("ir-g")["pub-a"].enabled,true,"开关进入待保存草稿");
assert.deepEqual([...providerDrafts.get("ir-g")["pub-a"].known].sort(),["pub-a/new","pub-a/old"],"开关记录当前厂商全部模型");
providerRow().children[0].checked=false;providerRow().children[0].handlers.change();
assert.equal(drafts.get("ir-g").length,0,"供应商取消勾选取消全部单模型");
assert.ok(saveUpdates>=4,"修改模型或开关均出现保存入口");
// Header: search + 过滤N个月前的模型 + 全选 + 完成；默认 6，范围 1–100。
const head=menu.children[0];
assert.equal(head.children.length,4,"搜索框与完成按钮之间有两个勾选项");
const filterLabel=head.children[1],allLabel=head.children[2],monthsInput=filterLabel.children[2];
assert.equal(filterLabel.children[0].checked,true,"默认启用最近模型过滤");
assert.equal(monthsInput.value,"6");assert.equal(monthsInput.min,"1");assert.equal(monthsInput.max,"100");assert.equal(monthsInput.step,"1");
assert.equal(allLabel.children[1].text,"全选");
// 全选：勾的是整份模型库（不只是当前过滤结果），并自动勾选所有相关供应商的自动添加；取消即全不选。
dom.state.data.currentGroups.push({id:"ir-g2"});drafts.clear();providerDrafts.clear();
dom.open({},"ir-g2");
const head2=menu.children[0],allCheck=head2.children[2].children[0],filterCheck=head2.children[1].children[0];
allCheck.checked=true;allCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g2")].sort(),["pub-a/new","pub-a/old","pub-b/x"],"全选选的是整份模型库，不只是当前过滤结果");
assert.equal(providerDrafts.get("ir-g2")["pub-a"].enabled,true,"全选自动勾选供应商自动添加");
assert.equal(providerDrafts.get("ir-g2")["pub-b"].enabled,true);
assert.ok(providerDrafts.get("ir-g2")["pub-a"].known.includes("pub-a/old"),"自动添加快照仍记录该供应商全部现有模型");
menu.children[1].children[0].children[0].children[1].handlers.click();
assert.equal(menu.children[1].children[0].children[1].children[1].children[1].textContent.includes("pub-a/old"),false,"被过滤的旧模型仍不显示（过滤只管可见，不管勾选）");
allCheck.checked=false;allCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g2")],["pub-a/old"],"取消全选取消当前可见结果；被过滤隐藏的已选模型按原规则保留");
assert.equal(providerDrafts.get("ir-g2")["pub-a"].enabled,false,"取消全选同时取消自动添加");
// 供应商勾选会联动自动添加，取消供应商勾选也会取消自动添加。
const row2=menu.children[1].children[0].children[0];
row2.children[0].checked=true;row2.children[0].handlers.change();
assert.equal(providerDrafts.get("ir-g2")["pub-a"].enabled,true,"供应商勾选自动勾选自动添加");
assert.deepEqual([...drafts.get("ir-g2")].sort(),["pub-a/new","pub-a/old"],"供应商勾选只补当前可见模型；旧模型已由顶部全选勾上，仍保留");
const row2b=menu.children[1].children[0].children[0];
row2b.children[0].checked=false;row2b.children[0].handlers.change();
assert.equal(providerDrafts.get("ir-g2")["pub-a"].enabled,false,"供应商取消勾选自动取消自动添加");
// 关闭过滤后旧模型重新出现。
filterCheck.checked=false;filterCheck.handlers.change();
assert.equal(menu.children[1].children[0].children[0].children[1].textContent.includes("/2"),true,"关闭过滤显示供应商全部模型");
// 搜索过滤、隐藏选择、空结果与自动添加的勾选状态彼此独立。
const search=head2.children[0];
allCheck.checked=true;allCheck.handlers.change();
search.value="Other";search.handlers.input();
assert.equal(menu.children[1].children.length,1,"搜索不塞回隐藏的已选模型");
allCheck.checked=false;allCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g2")].sort(),["pub-a/new","pub-a/old"],"取消搜索结果全选保留隐藏选择");
assert.equal(providerDrafts.get("ir-g2")["pub-a"].enabled,true,"不改隐藏供应商自动添加");
assert.equal(allCheck.indeterminate,false,"隐藏选择不影响当前全选半选");
search.value="missing";search.handlers.input();
assert.equal(allCheck.disabled,true,"空结果禁用全选");
allCheck.checked=true;allCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g2")].sort(),["pub-a/new","pub-a/old"],"空结果操作不修改选择");
search.value="Pub A";search.handlers.input();
assert.equal(allCheck.checked,true,"当前结果全选不依赖自动添加开关");
const currentAuto=menu.children[1].children[0].children[0].children[2].children[0];
currentAuto.checked=false;currentAuto.handlers.change();
assert.equal(allCheck.checked,true,"关闭自动添加不改变全选状态");
filterCheck.checked=true;filterCheck.handlers.change();
assert.equal(menu.children[1].children[0].children[0].children[1].textContent.includes("1/1"),true,"隐藏已选旧模型不计入供应商数量");
allCheck.checked=false;allCheck.handlers.change();
assert.deepEqual([...drafts.get("ir-g2")],["pub-a/old"],"取消过滤结果不清除隐藏旧模型");
search.value="";search.handlers.input();
assert.equal(allCheck.indeterminate,false,"仅隐藏模型选中不产生半选");
filterCheck.checked=false;filterCheck.handlers.change();
assert.equal(menu.children[1].children[0].children[0].children[0].indeterminate,true,"恢复全库后供应商半选正确");
assert.equal(allCheck.indeterminate,true,"恢复全库后全选半选正确");
// Closing/reopening keeps drafts; a page reload restores only saved configuration.
const months2=head2.children[1].children[2];months2.value="18";months2.handlers.change();
dom.open({},"ir-g2");
assert.equal(menu.children[0].children[1].children[2].value,"18","重开保留月份草稿");
assert.equal(menu.children[0].children[1].children[0].checked,false,"重开保留过滤开关草稿");
dom.state.data.groupModelFilters["ir-g2"]=JSON.parse(JSON.stringify(filterDrafts.get("ir-g2")));
dom.state.data.groupModelSelections={"ir-g2":[...drafts.get("ir-g2")]};
dom.groupBaseSelection=g=>dom.state.data.groupModelSelections?.[g.id]||[];
dom.state.data.groupModelProviders={"ir-g2":JSON.parse(JSON.stringify(providerDrafts.get("ir-g2")))};
drafts.clear();providerDrafts.clear();filterDrafts.clear();dom.open({},"ir-g2");
assert.equal(menu.children[0].children[1].children[2].value,"18","页面重载读取保存月份而不是6");
assert.equal(menu.children[0].children[1].children[0].checked,false);
assert.equal(menu.children[1].children[0].children[0].children[0].indeterminate,true,"重载保留模型半选");
assert.equal(menu.children[1].children[0].children[0].children[2].children[0].checked,false,"重载保留关闭自动添加");
dom.state.data.currentGroups.push({id:"ir-legacy"});dom.open({},"ir-legacy");
assert.equal(menu.children[0].children[1].children[0].checked,false,"旧组不重复套用新建默认");
assert.equal(menu.children[0].children[1].children[2].value,"","旧组缺少月份时不显示创建默认6");
const legacyFilter=menu.children[0].children[1].children[0];legacyFilter.checked=true;legacyFilter.handlers.change();
assert.equal(menu.children[0].children[1].children[2].value,"6","旧组用户主动开启空月份时归一输入值");
assert.equal(filterDrafts.get("ir-legacy").months,6);
// Execute host sync with in-memory files to verify persisted state/config and no-op refresh.
let stored={groupModelSelections:{"ir-g":["pub-a/old"]},groupModelProviders:{"ir-g":{"pub-a":{enabled:true,known:["pub-a/old"]}}},groupModelOwnership:{"ir-g":[]},groupModelFilters:{"ir-g":{noChat:true}}};
let configText=JSON.stringify({providers:[{id:"local",models:["old","new","chat","decision-only"]},{id:"qoder-old",models:["retired-model"]}],groups:[{id:"ir-g",members:["native/keep"],placed:["native/keep"]}]});
let configWrites=0;
const hostRows={rows:[{providerId:"local",models:[{id:"old",realModel:{id:"pub-a/old"}},{id:"new",realModel:{id:"pub-a/new"}},{id:"chat",callLimit:"chat",realModel:{id:"pub-a/chat"}}]}]};
const sandbox={previewGroups,modelCatalog,resolveGroupEntries,groupEditBusy:false,compressBusy:false,isIRGroupId:id=>id.startsWith("ir-"),advanceProviderSelections,reconcileSelectedModels,planGroupModelSync,pruneChatOnlyMembers,restoreChatOnlyAutoOff,normalizeModelRefs,JSON,Date,structuredClone,num:x=>Number(x)||0,loadState:async()=>stored,mutateState:async fn=>fn(stored),join:(...parts)=>parts.join("/"),DIR:"plugin",DATA_DIR:"plugin",DATA_JS:"page/data.js",MODEL_LIBRARY:"library",readFile:async path=>path==="page/data.js"?"window.__IR_DATA__ = "+JSON.stringify(hostRows)+";":configText,readModelLibrary:async()=>({models:entriesLater}),mkdir:async()=>{},writeFile:async()=>{},writeAtomic:async(path,text)=>{configText=text;configWrites++;},clearFileCache:()=>{},updateJob:async()=>{},log:{warn:()=>{},op:()=>{}}};
const syncStart=hostText.indexOf("let groupModelsBusy=false;");
vm.runInNewContext(hostText.slice(syncStart,hostText.indexOf("async function manageGroupEdit(",syncStart))+";this.sync=syncGroupModels;",sandbox);
assert.equal(await sandbox.sync({configDir:"cfg"},async()=>{}),true,"刷新同步写入新模型");
assert.deepEqual(JSON.parse(configText).groups[0].members,["local/old","local/new"],"清理不存在外部 refs 并遵循禁止聊天规则");
assert.ok(stored.groupModelSelections["ir-g"].includes("pub-a/new"),"自动新 ID 保存到状态");
assert.ok(stored.groupModelProviders["ir-g"]["pub-a"].known.includes("pub-a/new"),"新 ID 保存到快照");
assert.deepEqual([...stored.groupModelOwnership["ir-g"]],["local/old","local/new"],"ownership 跨刷新保存");
assert.equal(await sandbox.sync({configDir:"cfg"},async()=>{}),false,"第二次刷新不写入");
assert.equal(configWrites,1,"幂等只写一次配置");
configText=JSON.stringify({providers:[{id:"local",models:["new"]},{id:"hidden",hidden:true,models:["missing"]},{id:"none",noModels:true,models:["missing"]}],groups:[{id:"ir-g",members:["local/new"],placed:["local/new"]}]});
sandbox.providerSigOf=async()=>"fresh";
sandbox.readFile=async path=>path==="page/data.js"?'window.__IR_DATA__ = {"providerSig":"stale","rows":[{"providerId":"local","models":[{"id":"old","realModel":{"id":"pub-a/old"}}]}]};':configText;
const beforeWrites=configWrites;await sandbox.sync({configDir:"cfg"},async()=>{});assert.equal(configWrites,beforeWrites,"stale/missing current model snapshot never writes");
sandbox.readFile=async path=>path==="page/data.js"?'window.__IR_DATA__ = {"rows":[{"providerId":"local","models":[{"id":"internal","apiId":"new","realModel":{"id":"pub-a/new"}}]}]};':configText;
stored.groupModelSelections={"ir-g":["pub-a/new"]};stored.groupModelProviders={};
assert.equal(await sandbox.sync({configDir:"cfg"},async()=>{}),true,"string models, hidden/noModels exclusion and apiId normalization permit valid sync");
assert.equal(JSON.parse(configText).groups[0].members[0],"local/new","native alias representation remains intact while canonical identity deduplicates");
// Changes between the snapshot read, backup and final write must never overwrite native edits.
const stableConfig=JSON.stringify({groups:[{id:"ir-g",members:["missing/external"],placed:["missing/external"]}]});
const readyData='window.__IR_DATA__ = {"providerSig":"fresh","rows":[{"providerId":"local","models":[{"id":"internal","apiId":"new","realModel":{"id":"pub-a/new"}}]}]};';
for(const changeAt of [2,3]){
  configText=stableConfig;let reads=0,backups=0;const writesBefore=configWrites;
  sandbox.readFile=async path=>path==="page/data.js"?readyData:(++reads>=changeAt?stableConfig+" ":stableConfig);
  sandbox.writeFile=async()=>{backups++;};
  await sandbox.sync({configDir:"cfg"},async()=>{});
  assert.equal(configWrites,writesBefore,"concurrent native edits never overwritten at read "+changeAt);
  assert.equal(backups,changeAt===2?0:1,"backup precedes only the final safety read");
}
configText=stableConfig;sandbox.readFile=async path=>path==="page/data.js"?readyData:configText;
sandbox.writeFile=async()=>{throw new Error("backup denied");};
const backupWrites=configWrites;await sandbox.sync({configDir:"cfg"},async()=>{});
assert.equal(configWrites,backupWrites,"failed backup prevents configuration write");
console.log("group publisher picker, select-all, auto-add snapshot and filters PASS");
