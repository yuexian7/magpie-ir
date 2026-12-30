import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {orderNativeGroups} from "../lib/group-order.mjs";
import {ABILITY_SOURCES} from '../lib/ability-sources.mjs';
import {GROUP_SETTINGS} from '../lib/group-settings.mjs';
import {GROUP_MEMBER_FIELDS,assertIRGroupIds,assertGroupSettingsPatch,createIRGroup,deleteIRGroups,isIRGroupId} from '../lib/group-policy.mjs';
import {renameIRGroup,renameGroupState} from '../lib/group-id.mjs';
const host=readFileSync(new URL('../host.js', import.meta.url),'utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const base={providers:[{id:'keep'}],groups:[{id:'foreign',abilitySource:'native',members:['keep/m']},{id:'ir-one',name:'one',members:[]},{id:'ir-two',members:[]},{id:'ir-hidden',hidden:true,members:[]}]};
function fixture(state={groupAbilitySources:{'ir-one':'coding','ir-other':'reasoning'}}){
  const f={text:JSON.stringify(base),state:structuredClone(state),job:{},backups:[],writes:0,refreshes:0};
  const ctx={ABILITY_SOURCES,num:Number,loadState:async()=>structuredClone(f.state),updateJob:async(_k,p)=>{f.job={...f.job,...p};},join:(...p)=>p.join('/'),readFile:async()=>f.text,writeAtomic:async(_file,text)=>{f.writes++;f.text=text;},mkdir:async()=>{},writeFile:async(_file,text)=>{f.backups.push(text);},mutateState:async fn=>{const state=structuredClone(f.state);await fn(state);f.state=state;},clearFileCache:()=>{},DIR:'owned',DATA_DIR:'owned',assertIRGroupIds,assertGroupSettingsPatch,createIRGroup,deleteIRGroups,isIRGroupId,renameIRGroup,renameGroupState,groupModelsBusy:false,compressBusy:false,groupEditBusy:false,log:{warn:()=>{}}};
  const fields=host.slice(host.indexOf('const GROUP_EDIT_FIELDS = ['),host.indexOf('let groupModelsBusy',host.indexOf('const GROUP_EDIT_FIELDS = [')));
  vm.runInNewContext(fields+host.slice(host.indexOf('async function manageGroupEdit('),host.indexOf('// ---------------------------------------------------------------- 模型指纹'))+';this.manage=manageGroupEdit',ctx);
  f.ctx=ctx;f.edit=async req=>ctx.manage({configDir:'fixture',irGroupEdit:req},async(reason,options)=>{assert.equal(reason,'manual');assert.equal(options.forceSave,true);f.refreshes++;});return f;
}
assert.equal(Object.keys(ABILITY_SOURCES).length,15);
assert.equal(GROUP_SETTINGS.some(spec=>spec.key==='abilitySource'),false,'virtual source must not enter native schema');
let f=fixture();
const patch={abilitySource:'visual'};
await f.edit({token:1,ids:['ir-one','ir-two'],patch});
assert.equal(f.job.phase,'done');assert.equal(f.writes,1);assert.equal(f.backups.length,1);assert.equal(f.backups[0],JSON.stringify(base));assert.equal(f.refreshes,1);
assert.equal(f.state.groupAbilitySources['ir-one'],'visual');assert.equal(f.state.groupAbilitySources['ir-two'],'visual');assert.equal(f.state.groupAbilitySources['ir-other'],'reasoning');
assert.deepEqual(JSON.parse(f.text),base,'source-only save must preserve every native field');assert.deepEqual(patch,{abilitySource:'visual'},'do not strip caller patch in place');
await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'coding'}});assert.equal(f.writes,1,'dedupe token');
for(const [i,source] of Object.keys(ABILITY_SOURCES).entries()){await f.edit({token:i+2,ids:['ir-one'],patch:{abilitySource:source}});assert.equal(f.job.phase,'done');assert.equal(f.state.groupAbilitySources['ir-one'],source);}
for(const source of [undefined,null,'','wrong','toString','__proto__',{},0,false,['coding']]){
  const bad=fixture();await bad.edit({token:1,ids:['ir-one'],patch:{abilitySource:source}});assert.equal(bad.job.phase,'error');assert.match(bad.job.error,/能力来源/);assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['ir-one'],'coding');
}
for(const ids of [['foreign'],['ir-hidden'],['ir-missing'],['ir-one','foreign']]){const bad=fixture();await bad.edit({token:1,ids,patch:{abilitySource:'visual'}});assert.equal(bad.job.phase,'error');assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['ir-one'],'coding');}
for(const req of [{create:true,ids:[]},{delete:true,ids:['ir-one']}]){const bad=fixture();await bad.edit({token:1,...req,patch:{abilitySource:'visual'}});assert.equal(bad.job.phase,'error');assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['ir-one'],'coding');}
f=fixture();await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual',context:128000},renameTo:'ir-renamed'});assert.equal(f.job.phase,'done');assert.equal(f.job.renamedGroup.group.abilitySource,'visual','rename completion job publishes the saved source for immediate UI use');assert.equal(f.state.groupAbilitySources['ir-one'],undefined);assert.equal(f.state.groupAbilitySources['ir-renamed'],'visual');assert.equal(JSON.parse(f.text).groups[1].context,128000);assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined,'native renamed group must not contain a virtual source');
await f.edit({token:2,ids:['ir-renamed'],patch:{},renameTo:'ir-again'});assert.equal(f.state.groupAbilitySources['ir-again'],'visual');assert.equal(f.state.groupAbilitySources['ir-renamed'],undefined);assert.equal(f.job.renamedGroup.group.abilitySource,'visual','plain rename inherits and publishes the migrated source');assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined);
f=fixture();await f.edit({token:1,ids:['ir-one'],patch:{},renameTo:'ir-plain'});assert.equal(f.job.renamedGroup.group.abilitySource,'coding','rename without a source patch publishes existing source');assert.equal(f.state.groupAbilitySources['ir-plain'],'coding');assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined);
f=fixture({groupAbilitySources:{'ir-one':'invalid','ir-two':'coding'}});await f.edit({token:1,ids:['ir-one'],patch:{},renameTo:'ir-default'});assert.equal(f.job.renamedGroup.group.abilitySource,'abilityIndex','invalid persisted source falls back to total in job');
f=fixture();await f.edit({token:1,ids:['ir-two'],patch:{},renameTo:'ir-two'});assert.equal(f.job.renamedGroup.group.abilitySource,'abilityIndex','unset source is published as total');
f=fixture({groupAbilitySources:{'ir-one':'visual'}});await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'deepResearch'},renameTo:'ir-one'});assert.equal(f.job.renamedGroup.group.abilitySource,'deepResearch','same-ID rename publishes the newly supplied source');
f=fixture();await f.edit({token:1,create:true,ids:[],patch:{}});assert.equal(f.job.phase,'done');assert.equal(f.job.createdGroup.abilitySource,'abilityIndex','created group job defaults to total');assert.equal(Object.hasOwn(JSON.parse(f.text).groups.find(g=>g.id===f.job.createdGroup.id),'abilitySource'),false,'created native group has no virtual source');assert.equal(Object.hasOwn(f.state.groupAbilitySources,f.job.createdGroup.id),false,'creating a group persists no source until edited');
f=fixture({groupAbilitySources:{'ir-two':'visual','ir-other':'reasoning'}});await f.edit({token:1,ids:['ir-two'],patch:{},delete:true});assert.equal(f.job.phase,'done');assert.equal(f.state.groupAbilitySources['ir-two'],undefined);assert.equal(f.state.groupAbilitySources['ir-other'],'reasoning');
f=fixture();await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual'},renameTo:'ir-two'});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['ir-one'],'coding');assert.equal(f.writes,0);
f=fixture();f.ctx.readModelLibrary=async()=>({models:[{id:'known'}]});f.ctx.MODEL_LIBRARY='library';await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual'},selections:{'ir-one':['unknown']}});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['ir-one'],'coding');assert.equal(f.writes,0);
for(const failAt of [2,3]){f=fixture();let reads=0;f.ctx.readFile=async()=>++reads===failAt?f.text+' ':f.text;await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual'}});assert.equal(f.job.phase,'error');assert.match(f.job.error,/变化/);assert.equal(f.state.groupAbilitySources['ir-one'],'coding');assert.equal(f.writes,0);assert.equal(f.backups.length,failAt===3?1:0);}
for(const step of ['writeFile','writeAtomic']){f=fixture();f.ctx[step]=async()=>{throw new Error('disk failure');};await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual'}});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['ir-one'],'coding');}
f=fixture();f.ctx.groupModelsBusy=true;await f.edit({token:1,ids:['ir-one'],patch:{abilitySource:'visual'}});assert.equal(f.writes,0);assert.equal(f.state.groupAbilitySources['ir-one'],'coding');
const groups=[...base.groups,{id:'ir-compress',note:'IR 插件：上下文压缩模型（自动维护）'},{id:'ir-chat',note:'ir-chat-tools-managed'},{id:'ir-invalid'}];
const dataCtx={orderNativeGroups,ABILITY_SOURCES,isIRGroupId,providersJson:{groups},st:{groupAbilitySources:{'ir-one':'visual','ir-two':'__proto__',foreign:'coding','ir-hidden':'coding','ir-deleted':'coding','ir-invalid':1}},previewGroups:()=>[],data:{rows:[]},buildChatOnlyByGroup:()=>({}),stored:{},callLimits:{}};
vm.runInNewContext(host.slice(host.indexOf('  const visibleGroups ='),host.indexOf('  const toolView='))+';this.sources=groupAbilitySources;this.publicGroups=publicGroups',dataCtx);
assert.deepEqual(plain(dataCtx.sources),{'group/ir-one':'visual','group/ir-two':'abilityIndex','group/ir-compress':'abilityIndex','group/ir-invalid':'abilityIndex'});
assert.equal(dataCtx.publicGroups.find(g=>g.id==='foreign').abilitySource,'abilityIndex','foreign state source never leaks');assert.equal(dataCtx.publicGroups.find(g=>g.id==='ir-one').abilitySource,'visual');
const schemaLine=host.slice(host.indexOf('    groupSettingsSchema:'),host.indexOf('    // 压缩模型是',host.indexOf('    groupSettingsSchema:')));
const schema=vm.runInNewContext('({'+schemaLine+'}).groupSettingsSchema',{GROUP_SETTINGS,GROUP_MEMBER_FIELDS,ABILITY_SOURCES});const virtual=schema.find(spec=>spec.key==='abilitySource');assert.equal(virtual.type,'segments');assert.deepEqual(plain(virtual.choices),Object.entries(ABILITY_SOURCES).map(([value,source])=>({value,label:source.name})));
const builder={VERSION:'test'};vm.runInNewContext(host.slice(host.indexOf('function buildRoutingData('),host.indexOf('function enrichProviderMetadata('))+';this.build=buildRoutingData',builder);
const schemes=[{slug:'a',enabled:true,abilitySource:'coding',steps:[]},{slug:'b',enabled:true,abilitySource:'visual',steps:[]}];
const routing=builder.build(schemes,{},{});assert.deepEqual(plain(routing.groupAbilitySources),{});assert.equal(routing.schemes.some(s=>Object.hasOwn(s,'abilitySource')),false);
const withMap=builder.build(schemes,{}, {},null,null,null,null,null,null,null,dataCtx.sources);assert.deepEqual(plain(withMap.groupAbilitySources),plain(dataCtx.sources));
const hash=value=>createHash('sha1').update(JSON.stringify(value)).digest('hex');assert.notEqual(hash(routing),hash(withMap),'routing map is part of published hash input');
assert.ok(host.includes('}, chatOnly, groupAbilitySources, avoidInfo, groupLayout)'));assert.deepEqual(plain(routing.avoidInfo),{},'避让原因不改变默认路由数据');assert.deepEqual(plain(routing.groupLayout),{},'没有组布局时默认空对象');assert.ok(host.includes('const bodyJson = JSON.stringify(body)'));assert.ok(host.includes('routingData,'));
console.log('group ability host: 15 sources, native isolation, batch/save/default, rename/delete, virtual create/rename job views, validation, concurrency/backup/write failures, map/schema/hash PASS');
