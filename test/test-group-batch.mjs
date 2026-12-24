import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {GROUP_SETTINGS} from "../lib/group-settings.mjs";
import {GROUP_MEMBER_FIELDS} from "../lib/group-policy.mjs";

const app=readFileSync(new URL("../page/app.js", import.meta.url),"utf8");
const start=app.indexOf("  function groupBatchPatch("),end=app.indexOf("  async function applyBatchEdit()",start);
assert.ok(start>=0&&end>start,"batch patch helper must exist");
const ctx={groupMemberFields:new Set(["members","placed","match","off","fast","ultra","pick","review","weights","effortMaps","rules","classifier","classifierMore"])};
vm.runInNewContext(app.slice(start,end)+";this.groupBatchPatch=groupBatchPatch",ctx);
const schema=GROUP_SETTINGS.filter(s=>s.key==="id"||!GROUP_MEMBER_FIELDS.has(s.key));
const inputs={};
for(const spec of schema){
  if(spec.type==="readonly")continue;
  if(spec.key==="sinkMode")inputs[spec.key]="sink";
  else if(spec.type==="multi")inputs[spec.key]=[];
  else if(["firstToken","patience"].includes(spec.key))inputs[spec.key]=-1;
  else if(spec.type==="number")inputs[spec.key]="0";
  else if(spec.choices?.length)inputs[spec.key]=spec.choices[0].value;
  else inputs[spec.key]="";
}
const patch=ctx.groupBatchPatch(inputs,schema);
for(const spec of schema){
  if(spec.type==="readonly")continue;
  if(spec.key==="sinkMode"){assert.equal(patch.sink,true);assert.equal(patch.noSink,false);continue;}
  assert.ok(Object.hasOwn(patch,spec.key),"missing schema field from batch patch: "+spec.key);
}
assert.equal(patch.firstToken,-1);
assert.equal(patch.patience,-1);
assert.equal(patch.routing,"","explicit empty select choice is preserved");
assert.equal(patch.affinity,"","explicit empty select choice is preserved");
assert.equal(patch.effort,"","explicit empty select choice is preserved");
assert.equal(JSON.stringify(patch.levels),"[]");
assert.equal(patch.unlists,false);
assert.equal(JSON.stringify(ctx.groupBatchPatch({},schema)),"{}");
assert.throws(()=>ctx.groupBatchPatch({firstToken:"-2"},schema),/有效数值/);
assert.ok(app.includes("__ir_no_change__"),"select controls use a dedicated no-change sentinel");
assert.ok(app.includes("JSON.parse(field.value)"),"select values retain their type including empty strings");
const renderStart=app.indexOf("  function renderCurrentGroups("),renderEnd=app.indexOf("  function groupBatchPatch(",renderStart);
Object.assign(ctx,{state:{data:{currentGroups:[{id:"ir-new1"},{id:"foreign"}],routingPrefix:"magpie-intelligent-routing"},groupSelected:new Set(),batchEdit:{routing:"",noReroute:false},schemes:[{slug:"smart",name:"Smart",enabled:true}]},schemeRoutingId:s=>"magpie-intelligent-routing/"+s,isIRGroupId:id=>id.startsWith("ir-"),isManagedGroup:g=>g&&g.id&&g.id.startsWith("ir-")&&g.hidden!==true,groupSchema:()=>schema,esc:s=>String(s).replaceAll('"','&quot;'),routeDisplay:()=>"",affinityLabel:()=>""});
vm.runInNewContext(app.slice(renderStart,renderEnd)+";this.render=renderCurrentGroups",ctx);
const box={innerHTML:""};ctx.render(box);
assert.ok(!box.innerHTML.includes('data-group-pick="foreign"'));
assert.ok(box.innerHTML.includes('data-batch="name"'));
assert.ok(box.innerHTML.includes('value="&quot;&quot;" selected'),"explicit default choice is selected separately from sentinel");
assert.ok(box.innerHTML.includes('value="false" selected'),"false remains selected");
assert.ok(box.innerHTML.includes("magpie-intelligent-routing/smart"),"plugin routing choices are included");
const changeStart=app.indexOf('  $("#groupPlans").addEventListener("change",',app.indexOf("// 当前路由组：勾选、批量设置与应用")),changeEnd=app.indexOf('  $("#groupPlans").addEventListener("click",',changeStart);
let handler;Object.assign(ctx,{$:()=>({addEventListener:(_type,fn)=>{handler=fn;}}),renderGroups:()=>{}});
vm.runInNewContext(app.slice(changeStart,changeEnd),ctx);
const change=value=>handler({target:{closest:selector=>selector==="[data-batch]"?{dataset:{batch:"routing"},tagName:"SELECT",value}:null}});
change('""');assert.equal(ctx.state.batchEdit.routing,"");
change("__ir_no_change__");assert.equal(Object.hasOwn(ctx.state.batchEdit,"routing"),false);
console.log("IR group batch schema mapping, sinkMode, -1, empty and no-change tests passed");
