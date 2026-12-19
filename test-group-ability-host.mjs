import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {ABILITY_SOURCES} from './lib/ability-sources.mjs';
import {GROUP_SETTINGS} from './lib/group-settings.mjs';
import {GROUP_MEMBER_FIELDS,assertIRGroupIds,assertGroupSettingsPatch,createIRGroup,deleteIRGroups,isIRGroupId} from './lib/group-policy.mjs';
import {renameIRGroup,renameGroupState} from './lib/group-id.mjs';
const host=readFileSync(new URL('./host.js',import.meta.url),'utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const base={providers:[{id:'keep'}],groups:[{id:'foreign',abilitySource:'native',members:['keep/m']},{id:'IR-one',name:'one',members:[]},{id:'IR-two',members:[]},{id:'IR-hidden',hidden:true,members:[]}]};
function fixture(state={groupAbilitySources:{'IR-one':'coding','IR-other':'reasoning'}}){
  const f={text:JSON.stringify(base),state:structuredClone(state),job:{},backups:[],writes:0,refreshes:0};
  const ctx={ABILITY_SOURCES,num:Number,loadState:async()=>structuredClone(f.state),updateJob:async(_k,p)=>{f.job={...f.job,...p};},join:(...p)=>p.join('/'),readFile:async()=>f.text,writeAtomic:async(_file,text)=>{f.writes++;f.text=text;},mkdir:async()=>{},writeFile:async(_file,text)=>{f.backups.push(text);},mutateState:async fn=>{const state=structuredClone(f.state);await fn(state);f.state=state;},clearFileCache:()=>{},DIR:'owned',assertIRGroupIds,assertGroupSettingsPatch,createIRGroup,deleteIRGroups,isIRGroupId,renameIRGroup,renameGroupState,groupModelsBusy:false,compressBusy:false,groupEditBusy:false,log:{warn:()=>{}}};
  const fields=host.slice(host.indexOf('const GROUP_EDIT_FIELDS = ['),host.indexOf('let groupModelsBusy',host.indexOf('const GROUP_EDIT_FIELDS = [')));
  vm.runInNewContext(fields+host.slice(host.indexOf('async function manageGroupEdit('),host.indexOf('// ---------------------------------------------------------------- 模型指纹'))+';this.manage=manageGroupEdit',ctx);
  f.ctx=ctx;f.edit=async req=>ctx.manage({configDir:'fixture',irGroupEdit:req},async(reason,options)=>{assert.equal(reason,'manual');assert.equal(options.forceSave,true);f.refreshes++;});return f;
}
assert.equal(Object.keys(ABILITY_SOURCES).length,15);
assert.equal(GROUP_SETTINGS.some(spec=>spec.key==='abilitySource'),false,'virtual source must not enter native schema');
let f=fixture();
const patch={abilitySource:'visual'};
await f.edit({token:1,ids:['IR-one','IR-two'],patch});
assert.equal(f.job.phase,'done');assert.equal(f.writes,1);assert.equal(f.backups.length,1);assert.equal(f.backups[0],JSON.stringify(base));assert.equal(f.refreshes,1);
assert.equal(f.state.groupAbilitySources['IR-one'],'visual');assert.equal(f.state.groupAbilitySources['IR-two'],'visual');assert.equal(f.state.groupAbilitySources['IR-other'],'reasoning');
assert.deepEqual(JSON.parse(f.text),base,'source-only save must preserve every native field');assert.deepEqual(patch,{abilitySource:'visual'},'do not strip caller patch in place');
await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'coding'}});assert.equal(f.writes,1,'dedupe token');
for(const [i,source] of Object.keys(ABILITY_SOURCES).entries()){await f.edit({token:i+2,ids:['IR-one'],patch:{abilitySource:source}});assert.equal(f.job.phase,'done');assert.equal(f.state.groupAbilitySources['IR-one'],source);}
for(const source of [undefined,null,'','wrong','toString','__proto__',{},0,false,['coding']]){
  const bad=fixture();await bad.edit({token:1,ids:['IR-one'],patch:{abilitySource:source}});assert.equal(bad.job.phase,'error');assert.match(bad.job.error,/能力来源/);assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['IR-one'],'coding');
}
for(const ids of [['foreign'],['IR-hidden'],['IR-missing'],['IR-one','foreign']]){const bad=fixture();await bad.edit({token:1,ids,patch:{abilitySource:'visual'}});assert.equal(bad.job.phase,'error');assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['IR-one'],'coding');}
for(const req of [{create:true,ids:[]},{delete:true,ids:['IR-one']}]){const bad=fixture();await bad.edit({token:1,...req,patch:{abilitySource:'visual'}});assert.equal(bad.job.phase,'error');assert.equal(bad.writes,0);assert.equal(bad.state.groupAbilitySources['IR-one'],'coding');}
f=fixture();await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual',context:128000},renameTo:'IR-renamed'});assert.equal(f.job.phase,'done');assert.equal(f.job.renamedGroup.group.abilitySource,'visual','rename completion job publishes the saved source for immediate UI use');assert.equal(f.state.groupAbilitySources['IR-one'],undefined);assert.equal(f.state.groupAbilitySources['IR-renamed'],'visual');assert.equal(JSON.parse(f.text).groups[1].context,128000);assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined,'native renamed group must not contain a virtual source');
await f.edit({token:2,ids:['IR-renamed'],patch:{},renameTo:'IR-again'});assert.equal(f.state.groupAbilitySources['IR-again'],'visual');assert.equal(f.state.groupAbilitySources['IR-renamed'],undefined);assert.equal(f.job.renamedGroup.group.abilitySource,'visual','plain rename inherits and publishes the migrated source');assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined);
f=fixture();await f.edit({token:1,ids:['IR-one'],patch:{},renameTo:'IR-plain'});assert.equal(f.job.renamedGroup.group.abilitySource,'coding','rename without a source patch publishes existing source');assert.equal(f.state.groupAbilitySources['IR-plain'],'coding');assert.equal(JSON.parse(f.text).groups[1].abilitySource,undefined);
f=fixture({groupAbilitySources:{'IR-one':'invalid','IR-two':'coding'}});await f.edit({token:1,ids:['IR-one'],patch:{},renameTo:'IR-default'});assert.equal(f.job.renamedGroup.group.abilitySource,'abilityIndex','invalid persisted source falls back to total in job');
f=fixture();await f.edit({token:1,ids:['IR-two'],patch:{},renameTo:'IR-two'});assert.equal(f.job.renamedGroup.group.abilitySource,'abilityIndex','unset source is published as total');
f=fixture({groupAbilitySources:{'IR-one':'visual'}});await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'deepResearch'},renameTo:'IR-one'});assert.equal(f.job.renamedGroup.group.abilitySource,'deepResearch','same-ID rename publishes the newly supplied source');
f=fixture();await f.edit({token:1,create:true,ids:[],patch:{}});assert.equal(f.job.phase,'done');assert.equal(f.job.createdGroup.abilitySource,'abilityIndex','created group job defaults to total');assert.equal(Object.hasOwn(JSON.parse(f.text).groups.find(g=>g.id===f.job.createdGroup.id),'abilitySource'),false,'created native group has no virtual source');assert.equal(Object.hasOwn(f.state.groupAbilitySources,f.job.createdGroup.id),false,'creating a group persists no source until edited');
f=fixture({groupAbilitySources:{'IR-two':'visual','IR-other':'reasoning'}});await f.edit({token:1,ids:['IR-two'],patch:{},delete:true});assert.equal(f.job.phase,'done');assert.equal(f.state.groupAbilitySources['IR-two'],undefined);assert.equal(f.state.groupAbilitySources['IR-other'],'reasoning');
f=fixture();await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual'},renameTo:'IR-two'});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['IR-one'],'coding');assert.equal(f.writes,0);
f=fixture();f.ctx.readModelLibrary=async()=>({models:[{id:'known'}]});f.ctx.MODEL_LIBRARY='library';await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual'},selections:{'IR-one':['unknown']}});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['IR-one'],'coding');assert.equal(f.writes,0);
for(const failAt of [2,3]){f=fixture();let reads=0;f.ctx.readFile=async()=>++reads===failAt?f.text+' ':f.text;await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual'}});assert.equal(f.job.phase,'error');assert.match(f.job.error,/变化/);assert.equal(f.state.groupAbilitySources['IR-one'],'coding');assert.equal(f.writes,0);assert.equal(f.backups.length,failAt===3?1:0);}
for(const step of ['writeFile','writeAtomic']){f=fixture();f.ctx[step]=async()=>{throw new Error('disk failure');};await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual'}});assert.equal(f.job.phase,'error');assert.equal(f.state.groupAbilitySources['IR-one'],'coding');}
f=fixture();f.ctx.groupModelsBusy=true;await f.edit({token:1,ids:['IR-one'],patch:{abilitySource:'visual'}});assert.equal(f.writes,0);assert.equal(f.state.groupAbilitySources['IR-one'],'coding');
const groups=[...base.groups,{id:'IR-compress',note:'IR 插件：上下文压缩模型（自动维护）'},{id:'IR-chat',note:'ir-chat-tools-managed'},{id:'IR-invalid'}];
const dataCtx={ABILITY_SOURCES,isIRGroupId,providersJson:{groups},st:{groupAbilitySources:{'IR-one':'visual','IR-two':'__proto__',foreign:'coding','IR-hidden':'coding','IR-deleted':'coding','IR-invalid':1}},previewGroups:()=>[],data:{rows:[]},buildChatOnlyByGroup:()=>({}),stored:{},callLimits:{}};
vm.runInNewContext(host.slice(host.indexOf('  const visibleGroups ='),host.indexOf('  const toolView='))+';this.sources=groupAbilitySources;this.publicGroups=publicGroups',dataCtx);
assert.deepEqual(plain(dataCtx.sources),{'group/IR-one':'visual','group/IR-two':'abilityIndex','group/IR-compress':'abilityIndex','group/IR-invalid':'abilityIndex'});
assert.equal(dataCtx.publicGroups.find(g=>g.id==='foreign').abilitySource,'abilityIndex','foreign state source never leaks');assert.equal(dataCtx.publicGroups.find(g=>g.id==='IR-one').abilitySource,'visual');
const schemaLine=host.slice(host.indexOf('    groupSettingsSchema:'),host.indexOf('    // 压缩模型是',host.indexOf('    groupSettingsSchema:')));
const schema=vm.runInNewContext('({'+schemaLine+'}).groupSettingsSchema',{GROUP_SETTINGS,GROUP_MEMBER_FIELDS,ABILITY_SOURCES});const virtual=schema.find(spec=>spec.key==='abilitySource');assert.equal(virtual.type,'segments');assert.deepEqual(plain(virtual.choices),Object.entries(ABILITY_SOURCES).map(([value,source])=>({value,label:source.name})));
const builder={VERSION:'test'};vm.runInNewContext(host.slice(host.indexOf('function buildRoutingData('),host.indexOf('// Pure emitter:'))+';this.build=buildRoutingData',builder);
const schemes=[{slug:'a',enabled:true,abilitySource:'coding',steps:[]},{slug:'b',enabled:true,abilitySource:'visual',steps:[]}];
const routing=builder.build(schemes,{},{});assert.deepEqual(plain(routing.groupAbilitySources),{});assert.equal(routing.schemes.some(s=>Object.hasOwn(s,'abilitySource')),false);
const withMap=builder.build(schemes,{}, {},null,null,null,null,null,null,null,dataCtx.sources);assert.deepEqual(plain(withMap.groupAbilitySources),plain(dataCtx.sources));
const hash=value=>createHash('sha1').update(JSON.stringify(value)).digest('hex');assert.notEqual(hash(routing),hash(withMap),'routing map is part of published hash input');
assert.ok(host.includes('}, chatOnly, groupAbilitySources)'));assert.ok(host.includes('const bodyJson = JSON.stringify(body)'));assert.ok(host.includes('routingData,'));
console.log('group ability host: 15 sources, native isolation, batch/save/default, rename/delete, virtual create/rename job views, validation, concurrency/backup/write failures, map/schema/hash PASS');
