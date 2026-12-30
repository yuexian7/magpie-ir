import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {deleteIRGroups,createIRGroup,assertIRGroupIds,assertGroupSettingsPatch,isIRGroupId} from "../lib/group-policy.mjs";
const original={providers:[{id:"keep"}],groups:[{id:"foreign",members:["keep/m"]},{id:"ir-new2",members:[]}],groupOrder:["foreign","ir-new2"]};
const clean=deleteIRGroups(original,["ir-new2"]);assert.equal(clean.groups.length,1);assert.deepEqual(clean.providers,original.providers);assert.deepEqual(clean.groups[0],original.groups[0]);assert.deepEqual(clean.groupOrder,["foreign"]);assert.equal(original.groups.length,2);
assert.throws(()=>deleteIRGroups(original,["foreign"]),/ir-/);assert.throws(()=>deleteIRGroups(original,[]),/没有/);assert.throws(()=>deleteIRGroups(original,["ir-missing"]),/删除/);
assert.throws(()=>deleteIRGroups({groups:[{id:"ir-compact",note:"IR 插件：上下文压缩模型（自动维护）"}]},["ir-compact"]),/压缩/);
for(const field of ["members","placed","off","fast","ultra","compact"]){const config=structuredClone(original);config.groups[0][field]=["group/ir-new2:high"];assert.throws(()=>deleteIRGroups(config,["ir-new2"]),/引用/);}
for(const ref of ["magpie/group/ir-new2","  group/ir-new2  "," magpie/group/ir-new2:high "]){const config=structuredClone(original);config.groups[0].members=[ref];assert.throws(()=>deleteIRGroups(config,["ir-new2"]),/引用/);}
const host=readFileSync("host.js","utf8"),app=readFileSync("page/app.js","utf8");
let text=JSON.stringify(original),saved={groupModelSelections:{"ir-new2":["m"]},groupModelOwnership:{"ir-new2":{}},groupModelFilters:{"ir-new2":{}},groupModelProviders:{"ir-new2":{}}},job,writes=0,backups=0;
const ctx={num:Number,loadState:async()=>saved,updateJob:async(_k,p)=>{job={...job,...p};},join:(...p)=>p.join("/"),readFile:async()=>text,writeAtomic:async(_f,v)=>{writes++;text=v;},mkdir:async()=>{},writeFile:async()=>{backups++;},mutateState:async fn=>fn(saved),clearFileCache:()=>{},DIR:"owned",DATA_DIR:"owned",assertIRGroupIds,assertGroupSettingsPatch,createIRGroup,deleteIRGroups,isIRGroupId,GROUP_EDIT_FIELDS:[],groupModelsBusy:false,compressBusy:false,groupEditBusy:false};
vm.runInNewContext(host.slice(host.indexOf("async function manageGroupEdit("),host.indexOf("// ---------------------------------------------------------------- 模型指纹"))+";this.manage=manageGroupEdit",ctx);
await ctx.manage({configDir:"fixture",irGroupEdit:{token:1,delete:true,ids:["ir-new2"],patch:{}}},async()=>{});
assert.equal(job.phase,"done");assert.equal(JSON.stringify(job.deletedIds),JSON.stringify(["ir-new2"]));assert.equal(writes,1);assert.equal(backups,1);for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders"])assert.equal(Object.hasOwn(saved[key],"ir-new2"),false);
await ctx.manage({configDir:"fixture",irGroupEdit:{token:1,delete:true,ids:["ir-new2"],patch:{}}},async()=>{});assert.equal(writes,1);
await ctx.manage({configDir:"fixture",irGroupEdit:{token:2,delete:true,ids:["foreign"],patch:{}}},async()=>{});assert.equal(job.phase,"error");assert.equal(writes,1);assert.equal(job.deletedIds.length,0);
const notices=[],pendingJobs=new Map();let confirm=false,flushes=0;
const ui={state:{options:{},data:{currentGroups:original.groups},jobs:{}},pendingJobs,isManagedGroup:g=>isIRGroupId(g.id),isIRGroupId,confirmAction:async()=>confirm,toast:(...a)=>notices.push(a),markPending:(k,t)=>pendingJobs.set(k,{token:t}),renderGroups:()=>{},flushSave:async()=>{flushes++;return true;},pollJobs:()=>{}};
vm.runInNewContext(app.slice(app.indexOf("  async function deleteRouteGroups("),app.indexOf("  function savePlanDraft("))+";this.remove=deleteRouteGroups",ui);
await ui.remove(["ir-new2"]);assert.equal(flushes,0,"cancel has no save");
confirm=true;await ui.remove(["foreign"]);assert.equal(flushes,0);await ui.remove(["ir-new2"]);assert.equal(flushes,1);assert.equal(ui.state.options.irGroupEdit.delete,true);await ui.remove(["ir-new2"]);assert.equal(flushes,1,"duplicate is blocked");
pendingJobs.clear();Object.assign(ui,{seenNotice:()=>false,groupSettingDrafts:new Map([["ir-new2",{}]]),groupModelDrafts:new Map(),groupProviderDrafts:new Map(),groupFilterDrafts:new Map(),groupMemberRefsDrafts:new Map(),pullData:async()=>{assert.equal(ui.state.data.currentGroups.some(g=>g.id==="ir-new2"),false);ui.state.data.currentGroups=structuredClone(original.groups);}});
ui.state.tab="groups";ui.state.jobs.groupsEdit={phase:"done",token:3,deletedIds:["ir-new2"]};
const block=app.slice(app.indexOf("      const ge = state.jobs?.groupsEdit, get ="),app.indexOf("      // 指纹测试：跑的时候"));await vm.runInNewContext("(async()=>{"+block+"})()",ui);
assert.equal(ui.state.data.currentGroups.some(g=>g.id==="ir-new2"),false,"old hash cannot revive deleted group");assert.equal(ui.groupSettingDrafts.has("ir-new2"),false);assert.match(notices.at(-1)[0],/已删除/);
// Failed saves keep the group visible, clear pending and expose retry feedback.
pendingJobs.clear();ui.state.data.currentGroups=structuredClone(original.groups);ui.flushSave=async()=>false;
await ui.remove(["ir-new2"]);assert.equal(pendingJobs.size,0);assert.equal(ui.state.data.currentGroups.some(g=>g.id==="ir-new2"),true);assert.match(notices.at(-1)[0],/保存失败/);
// Batch deletion is atomic: selecting dependent groups together is allowed, foreign targets rejected.
const dependent=structuredClone(original);dependent.groups.push({id:"ir-parent",members:["group/ir-new2"]});
assert.equal(deleteIRGroups(dependent,["ir-new2","ir-parent"]).groups.length,1);
assert.throws(()=>deleteIRGroups(dependent,["ir-new2","foreign"]),/ir-/);
// Concurrent providers edits refuse before backup and write.
text=JSON.stringify(original);let reads=0;ctx.readFile=async()=>++reads===1?text:text+" ";
await ctx.manage({configDir:"fixture",irGroupEdit:{token:4,delete:true,ids:["ir-new2"],patch:{}}},async()=>{});assert.equal(job.phase,"error");assert.match(job.error,/变化/);assert.equal(writes,1);
// Execute the real card renderer: only visible managed groups get delete controls.
const box={innerHTML:""};Object.assign(ui,{groupSettingsOpen:new Set(),groupMemberRefsDrafts:new Map(),esc:String,groupSettingValue:(g,k)=>g[k],groupChanged:()=>false,groupSchema:()=>[],groupSettingField:()=>"",groupDraftView:g=>({id:g.id,chips:[],list:[],stale:[],refs:[],filters:{},byRef:new Map()})});
vm.runInNewContext(app.slice(app.indexOf("  function renderExistingGroups("),app.indexOf("  function groupModelReleasedAt("))+";this.render=renderExistingGroups",ui);ui.render(box);
assert.ok(box.innerHTML.includes('data-group-delete="ir-new2"'));assert.ok(!box.innerHTML.includes('data-group-delete="foreign"'));
assert.ok(app.includes("data-batch-delete"));
vm.runInNewContext(app.slice(app.indexOf("  function applyConfirmedGroupDeletes("),app.indexOf("  // 把新数据并进来"))+";this.cleanConfirmed=applyConfirmedGroupDeletes",ui);
ui.state.jobs.groupsEdit={phase:"done",deletedIds:["ir-new2"]};ui.state.data.currentGroups=structuredClone(original.groups);ui.cleanConfirmed();assert.equal(ui.state.data.currentGroups.some(g=>g.id==="ir-new2"),false,"reopened page cleans completed delete without notification");
// 只匹配逻辑、不匹配换行：page/app.js 在 Windows 上是 CRLF，按 \n 写死
// 会永远匹配不上（这个断言在 0.20.3 的干净 HEAD 上就已经失败了）。
const flat = app.replace(/\r\n/g, "\n");
assert.ok(flat.includes("state.data = d;\n    applyConfirmedGroupDeletes();"));assert.ok(flat.includes("state.jobs = merged;\n      applyConfirmedGroupDeletes();"));
console.log("group delete: persistence, backup, IR isolation, dependency/compact protection, state cleanup, token dedupe, cancel/duplicate and stale-data feedback PASS");
