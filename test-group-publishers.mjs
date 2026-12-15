import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {advanceProviderSelections,reconcileSelectedModels} from "./lib/group-models.mjs";
// 专项回归：路由组「添加模型」按发布供应商分组勾选、供应商全选/取消、
// 「自动添加新发布模型」开关跨刷新快照，以及现有过滤规则不被破坏。
const provider=(id,name)=>({providerId:id,providerName:name});
const entriesAtEnable=[{id:"pub-a/old",...provider("pub-a","Pub A")},{id:"pub-b/x",...provider("pub-b","Pub B")}];
const entriesLater=[...entriesAtEnable,
 {id:"pub-a/new",...provider("pub-a","Pub A")},
 {id:"pub-a/chat",...provider("pub-a","Pub A")},
 {id:"pub-a/vision",...provider("pub-a","Pub A")},
 {id:"pub-b/later",...provider("pub-b","Pub B")}];
const selections={g1:["pub-a/old"],g2:["pub-a/old"]};
const providers={g1:{"pub-a":{enabled:true,known:["pub-a/old"]}},g2:{"pub-a":{enabled:false,known:["pub-a/old"]}}};
const frozen=JSON.stringify({selections,providers});
let out=advanceProviderSelections(selections,providers,entriesAtEnable);
assert.deepEqual(out.selections.g1,["pub-a/old"],"启用时不补历史模型，只记录快照");
assert.deepEqual(out.providers.g1["pub-a"].known,["pub-a/old"]);
assert.equal(JSON.stringify({selections,providers}),frozen,"不改写入参");
out=advanceProviderSelections(out.selections,out.providers,entriesLater);
assert.deepEqual(out.selections.g1,["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"刷新补入本次新增发布模型");
assert.deepEqual(out.providers.g1["pub-a"].known,["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"],"快照持久化，取消勾选不再被加回");
assert.deepEqual(out.selections.g2,["pub-a/old"],"开关关闭的供应商不自动添加");
const again=advanceProviderSelections(out.selections,out.providers,entriesLater);
assert.deepEqual(again.selections,out.selections,"第二轮幂等");
assert.deepEqual(again.providers,out.providers,"快照第二轮不变");
const unchecked=advanceProviderSelections({g1:["pub-a/old"]},{g1:{"pub-a":{enabled:true,known:["pub-a/old","pub-a/new","pub-a/chat","pub-a/vision"]}}},entriesLater);
assert.deepEqual(unchecked.selections.g1,["pub-a/old"],"用户取消勾选的模型不被加回");
// 选中真实模型 ID 后，映射所有本地账号里对应的原始 ref，并保留过滤规则。
const rows=[{providerId:"acc-a",models:[
 {id:"orig-old",realModel:{id:"pub-a/old"}},
 {id:"orig-new",realModel:{id:"pub-a/new"}},
 {id:"orig-chat",callLimit:"chat",realModel:{id:"pub-a/chat"}},
 {id:"orig-img",input:["image"],realModel:{id:"pub-a/vision"}}
]},{providerId:"acc-b",models:[{id:"orig-x",realModel:{id:"pub-b/x"}}]}];
const base={groups:[{id:"g1",members:["keep/native","acc-a/orig-gone"],placed:["keep/native","acc-a/orig-gone"],hidden:false},{id:"g2",members:["keep/native"],placed:["keep/native"],hidden:false}],groupOrder:["g1","g2"]};
const ownership={g1:["acc-a/orig-gone"],g2:[]};
const reconciledSelections={...out.selections,g2:["pub-a/old","pub-a/vision"]};
let rec=reconcileSelectedModels(base,reconciledSelections,rows,ownership,{g1:{noChat:true},g2:{imageOnly:true}});
assert.equal(rec.added,4,"g1 加三个非聊天模型、g2 加一个图片模型");
assert.ok(!rec.config.groups[0].members.includes("acc-a/orig-chat"),"禁止添加仅聊天模型仍生效");
assert.ok(rec.config.groups[0].members.includes("acc-a/orig-img"),"图片模型可加入非图片专属组");
assert.ok(rec.config.groups[1].members.includes("acc-a/orig-img"));
assert.ok(!rec.config.groups[1].members.includes("acc-a/orig-old"),"仅图片组不加纯文本模型");
assert.equal(rec.config.groups[0].members.includes("acc-a/orig-gone"),false,"取消勾选的原有自动模型被移除");
assert.ok(rec.config.groups[0].members.includes("keep/native"),"原生成员保留");
assert.deepEqual(rec.ownership.g1,["acc-a/orig-old","acc-a/orig-new","acc-a/orig-img"],"仅记录插件加入的成员");
const rerun=reconcileSelectedModels(rec.config,reconciledSelections,rows,rec.ownership,{g1:{noChat:true},g2:{imageOnly:true}});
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
assert.ok(app.includes("...(providers?{providers}:{})")&&app.includes("const providers={[id]:groupProviderDrafts.get(id)"),"保存时提交供应商开关状态");
assert.ok(hostText.includes("groupModelProviders")&&hostText.includes("advanceProviderSelections"),"宿主持久化并推进供应商快照");
assert.ok(hostText.includes("if(result && await syncGroupModels(requestOptions, run))result=await refresh"),"刷新后按最新本地模型应用新发布模型");
assert.ok(hostText.includes("模型库尚未就绪，请先更新模型库"),"模型库缺失时不误删勾选");
assert.ok(css.includes(".group-provider-row")&&css.includes(".group-provider-auto"),"选择框样式就位");
assert.ok(lib.includes("advanceProviderSelections"));
// Minimal DOM exercises the actual picker event handlers without network/accounts.
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.handlers={};this.className="";this.classList={add:()=>{}};this.value="";}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=[...items];}
  addEventListener(event,fn){this.handlers[event]=fn;}
  setAttribute(key,value){this[key]=value;}
  focus(){}
}
const menu=new Element("menu"),drafts=new Map(),providerDrafts=new Map();let saveUpdates=0;
const recent=new Date().toISOString();
const domEntries=[{id:"pub-a/old",name:"Old",providerId:"pub-a",providerName:"Pub A",releaseDate:"2000-01-01"},{id:"pub-a/new",name:"New",providerId:"pub-a",providerName:"Pub A",releaseDate:recent},{id:"pub-b/x",name:"Other",providerId:"pub-b",providerName:"Pub B",releaseDate:recent}];
const dom={document:{createElement:tag=>new Element(tag),createTextNode:text=>({text})},$:()=>menu,openMenu:()=>menu.replaceChildren(),positionMenu:()=>{},closeMenu:()=>{},renderGroups:()=>{},updateGroupSave:()=>saveUpdates++,state:{data:{modelLibraryEntries:domEntries}},groupModelDrafts:drafts,groupProviderDrafts:providerDrafts,newestModelFirst:()=>0};
vm.runInNewContext(block("  function groupModelReleasedAt(","  function updateGroupSave(")+block("  function groupSelectProvider(","  async function saveGroupPatch(")+";this.open=openGroupModelPicker;",dom);
dom.open({},"g");
const list=menu.children[1];
assert.equal(list.children.length,2,"默认先显示发布供应商");
assert.equal(list.children[0].children.length,1,"默认折叠单模型");
const providerRow=()=>list.children[0].children[0];
providerRow().children[0].checked=true;providerRow().children[0].handlers.change();
assert.deepEqual([...drafts.get("g")].sort(),["pub-a/new","pub-a/old"],"供应商全选包含旧模型，不影响其他供应商");
providerRow().children[1].handlers.click();
assert.equal(list.children[0].children.length,3,"点击供应商展开单模型（已选旧模型继续可见）");
const one=list.children[0].children[1].children[0];one.checked=false;one.handlers.change();
assert.equal(providerRow().children[0].indeterminate,true,"单模型取消更新供应商半选状态");
const autoInput=providerRow().children[2].children[0];autoInput.checked=true;autoInput.handlers.change();
assert.equal(providerDrafts.get("g")["pub-a"].enabled,true,"开关进入待保存草稿");
assert.deepEqual([...providerDrafts.get("g")["pub-a"].known].sort(),["pub-a/new","pub-a/old"],"开关记录当前厂商全部模型");
providerRow().children[0].checked=false;providerRow().children[0].handlers.change();
assert.equal(drafts.get("g").length,0,"供应商取消勾选取消全部单模型");
assert.ok(saveUpdates>=4,"修改模型或开关均出现保存入口");
// Execute host sync with in-memory files to verify persisted state/config and no-op refresh.
let stored={groupModelSelections:{g:["pub-a/old"]},groupModelProviders:{g:{"pub-a":{enabled:true,known:["pub-a/old"]}}},groupModelOwnership:{g:[]},groupModelFilters:{g:{noChat:true}}};
let configText=JSON.stringify({groups:[{id:"g",members:["native/keep"],placed:["native/keep"]}]});
let configWrites=0;
const hostRows={rows:[{providerId:"local",models:[{id:"old",realModel:{id:"pub-a/old"}},{id:"new",realModel:{id:"pub-a/new"}},{id:"chat",callLimit:"chat",realModel:{id:"pub-a/chat"}}]}]};
const sandbox={advanceProviderSelections,reconcileSelectedModels,JSON,Date,num:x=>Number(x)||0,loadState:async()=>stored,mutateState:async fn=>fn(stored),join:(...parts)=>parts.join("/"),DIR:"plugin",DATA_JS:"page/data.js",MODEL_LIBRARY:"library",readFile:async path=>path==="page/data.js"?"window.__IR_DATA__ = "+JSON.stringify(hostRows)+";":configText,readModelLibrary:async()=>({models:entriesLater}),mkdir:async()=>{},writeFile:async()=>{},writeAtomic:async(path,text)=>{configText=text;configWrites++;},clearFileCache:()=>{},updateJob:async()=>{},log:{warn:()=>{}}};
const syncStart=hostText.indexOf("let groupModelsBusy=false;");
vm.runInNewContext(hostText.slice(syncStart,hostText.indexOf("async function manageGroupEdit(",syncStart))+";this.sync=syncGroupModels;",sandbox);
assert.equal(await sandbox.sync({configDir:"cfg"},async()=>{}),true,"刷新同步写入新模型");
assert.deepEqual(JSON.parse(configText).groups[0].members,["native/keep","local/old","local/new"],"映射本地供应商并遵循禁止聊天规则");
assert.ok(stored.groupModelSelections.g.includes("pub-a/new"),"自动新 ID 保存到状态");
assert.ok(stored.groupModelProviders.g["pub-a"].known.includes("pub-a/new"),"新 ID 保存到快照");
assert.deepEqual([...stored.groupModelOwnership.g],["local/old","local/new"],"ownership 跨刷新保存");
assert.equal(await sandbox.sync({configDir:"cfg"},async()=>{}),false,"第二次刷新不写入");
assert.equal(configWrites,1,"幂等只写一次配置");
console.log("group publisher picker, select-all, auto-add snapshot and filters PASS");
