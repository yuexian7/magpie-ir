import assert from "node:assert/strict";
import {migrateLegacyIRGroupIds,renameGroupState,assertEditableGroupId} from "../lib/group-id.mjs";
import {isIRGroupId,createIRGroup} from "../lib/group-policy.mjs";
import {planGroupModelSync} from "../lib/group-models.mjs";
assert.equal(isIRGroupId("ir-new1"),true);
assert.equal(isIRGroupId("ir-compress"),true);
for(const id of ["IR-new1","IR-compress","foreign",null])assert.equal(isIRGroupId(id),false);
assert.doesNotThrow(()=>assertEditableGroupId("ir-new1"));
for(const id of ["IR-new1","ir-New1","ir-","ir-a/b"])assert.throws(()=>assertEditableGroupId(id));
assert.equal(createIRGroup({groups:[{id:"IR-new7"},{id:"ir-new2"}]}).id,"ir-new8");
const maps=["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupAbilitySources","groupModelAbilitySources"];
const config={providers:[{id:"native",settings:{keep:true}}],groups:[
  {id:"IR-New1",name:"Original",members:["p/one"],placed:["group/IR-compress:high"],rules:[{target:"magpie/group/IR-New1:low",text:"IR-New1"}]},
  {id:"IR-compress",members:["p/compress"],note:"IR 插件：上下文压缩模型（自动维护）"},
  {id:"foreign",name:"IR-New1",members:[" group/IR-New1:high "],rules:[{"group/IR-compress":{target:"group/IR-New1",unrelated:"IR-New1"}}],context:123}
],groupOrder:["foreign","IR-New1","IR-compress","ir-new1"]};
const state={compressGroup:"IR-compress",unrelated:{"IR-New1":"keep"}};
for(const key of maps)state[key]={"IR-New1":key.includes("Ability")?"coding":["p/one"],foreign:["keep"]};
const original=JSON.stringify({config,state}),result=migrateLegacyIRGroupIds(config,state);
assert.equal(JSON.stringify({config,state}),original,"pure: no input mutation");
assert.equal(result.changed,true);assert.equal(result.config.groups.length,3);
assert.deepEqual(result.config.groups.map(g=>g.id),["ir-new1","ir-compress","foreign"]);
assert.deepEqual(result.config.groupOrder,["foreign","ir-new1","ir-compress"]);
assert.deepEqual(result.config.providers,config.providers);
assert.equal(result.config.groups[0].placed[0],"group/ir-compress:high");
assert.equal(result.config.groups[0].rules[0].target,"magpie/group/ir-new1:low");
assert.equal(result.config.groups[0].rules[0].text,"IR-New1");
assert.equal(result.config.groups[2].members[0]," group/ir-new1:high ");
assert.deepEqual(result.config.groups[2].rules,[{"group/ir-compress":{target:"group/ir-new1",unrelated:"IR-New1"}}]);
assert.equal(result.config.groups[2].name,"IR-New1");assert.equal(result.config.groups[2].context,123);
for(const key of maps){assert.deepEqual(result.state[key]["ir-new1"],state[key]["IR-New1"]);assert.equal(Object.hasOwn(result.state[key],"IR-New1"),false);assert.deepEqual(result.state[key].foreign,state[key].foreign);}
assert.equal(result.state.compressGroup,"ir-compress");assert.deepEqual(result.state.unrelated,state.unrelated);
assert.equal(migrateLegacyIRGroupIds(result.config,result.state).changed,false,"idempotent");
const foreignOnly={groups:[{id:"foreign",name:"leave alone"}],groupOrder:["foreign","foreign"]};
assert.deepEqual(migrateLegacyIRGroupIds(foreignOnly,{}).config,foreignOnly);assert.equal(migrateLegacyIRGroupIds(foreignOnly,{}).changed,false);
const native={id:"ir-code",name:"Native edited",members:[],placed:["native/added"],off:["p/old"],rules:[{keep:true}],context:65536,hidden:true};
const collision=migrateLegacyIRGroupIds({groups:[{id:"IR-Code",name:"Stale",members:["p/old"]},native],groupOrder:["IR-Code","ir-code"]},{
  groupModelSelections:{"IR-Code":["old"],"ir-code":[]},groupModelOwnership:{"IR-Code":["p/old"],"ir-code":[]},
  groupModelFilters:{"IR-Code":{noChat:true,months:6},"ir-code":{noChat:false}},
  groupModelProviders:{"IR-Code":{p:{enabled:true,known:["old"]},q:{enabled:true}},"ir-code":{p:{enabled:false,known:[]}}},
  groupAbilitySources:{"IR-Code":"coding","ir-code":"visual"},compressGroup:"IR-Code"
});
assert.deepEqual(collision.config.groups,[native],"native lowercase group is authoritative; no stale member/settings merge");
assert.deepEqual(collision.config.groupOrder,["ir-code"]);
assert.deepEqual(collision.state.groupModelSelections["ir-code"],[]);assert.deepEqual(collision.state.groupModelOwnership["ir-code"],[]);
assert.deepEqual(collision.state.groupModelFilters["ir-code"],{noChat:false,months:6});
assert.deepEqual(collision.state.groupModelProviders["ir-code"],{p:{enabled:false,known:[]},q:{enabled:true}});
assert.equal(collision.state.groupAbilitySources["ir-code"],"visual");assert.equal(collision.state.compressGroup,"ir-code");assert.ok(collision.conflicts.length);
const referenceOnly=migrateLegacyIRGroupIds({groups:[{id:"ir-live",members:["group/IR-Live:high"]},{id:"foreign",rules:[{target:"group/IR-Missing"}]}]},{});
assert.equal(referenceOnly.config.groups[0].members[0],"group/ir-live:high");assert.equal(referenceOnly.config.groups[1].rules[0].target,"group/ir-missing");
const renamed={};for(const key of maps)renamed[key]={"ir-old":"value"};renameGroupState(renamed,"ir-old","ir-new");for(const key of maps)assert.deepEqual(renamed[key],{"ir-new":"value"});
const sync=planGroupModelSync({config:{groups:[{id:"ir-new1",members:["p/native"]},{id:"IR-foreign",members:["p/keep"]}]},selections:{"ir-new1":[],"IR-foreign":[]},rows:[],entries:[{id:"m"}],rowsComplete:true});
assert.deepEqual(sync.ids,["ir-new1"]);assert.deepEqual(sync.config.groups[1],{id:"IR-foreign",members:["p/keep"]});
console.log("lowercase IDs and legacy migration: pure, idempotent, native authority, references, maps, compress PASS");
