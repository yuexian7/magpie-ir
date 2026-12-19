import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as IRClassification from './lib/classification.mjs';
import {ABILITY_SOURCES,abilityRankValue} from './lib/ability-sources.mjs';
import {make} from './routing-core.mjs';
import {enrichClassificationRows} from './lib/classification-models.mjs';
const app=readFileSync('page/app.js','utf8');
const block=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert.ok(i>=0&&j>i);return app.slice(i,j);};
const state={data:{ruleColumns:[]},schemes:[],unsavedSchemes:new Set()};
const ctx={state,esc:String,finite:Number.isFinite,window:{IRClassification},DEFAULT_PER_UNIT:30000,hasOwn:(x,k)=>Object.prototype.hasOwnProperty.call(x,k)};
vm.runInNewContext(block('  const ABILITY_SOURCE_LABELS =','  const BUILTIN_STEPS =')+block('  function samePreviewModel(', '  function previewGroupContext(')+';this.control=abilitySourceControl;this.source=schemeAbilitySource;this.value=schemeAbilityValue;this.preview=computeGroupPreview;',ctx);
const scheme={id:'x',abilitySource:'software',steps:[{billing:'any',account:'any',filter:'any',sort:'smartest'}]};
// Library ranks drive routing; intelligence stays the endurance-page exponent and must not affect order.
const info=[{type:'paid',account:'a',model:'m1',intelligence:95,abilityScores:{software:50,coding:90},abilityRanks:{abilityIndex:2,software:2,coding:1}},{type:'paid',account:'a',model:'m2',intelligence:70,abilityScores:{software:95,coding:40},abilityRanks:{abilityIndex:3,software:1,coding:2}},{type:'paid',account:'b',model:'m3',intelligence:99,abilityScores:{software:null,coding:0},abilityRanks:{abilityIndex:1,coding:3}}];
const group={id:'g',nowMs:1,routingData:{modelInfo:Object.fromEntries(info.map((x,i)=>['p'+i+'|'+x.model,x]))},models:info.map((modelInfo,i)=>({provider:'p'+i,model:modelInfo.model,modelInfo}))};
for(const source of Object.keys(ABILITY_SOURCES)) for(const account of ['any','accountSmartest','keepStrong','dropStrong','keepMidAbility','dropMidAbility','keepWeak','dropWeak']){const sc={...scheme,slug:'s',enabled:true,abilitySource:source,steps:[{billing:'any',account,filter:'any',sort:'smartest'}]};const data={pools:{g:Object.fromEntries(info.map((x,i)=>['p'+i,x]))},modelInfo:group.routingData.modelInfo,schemes:[sc]};const seats=info.map((x,i)=>({key:'p'+i,model:x.model}));const real=make(data).s.explain('g',seats);const pv=ctx.preview(group,sc);assert.deepEqual(Array.from(pv.order),real.seq,source+' '+account+' order');assert.deepEqual(Array.from(pv.rules[0].selected),real.rules[0].selected,source+' '+account+' selected');}
const out=ctx.preview(group,scheme);assert.deepEqual(Array.from(out.order),[1,0,2]);
assert.deepEqual(Array.from(ctx.preview(group,{...scheme,abilitySource:'coding'}).order),[0,1,2]);
assert.deepEqual(Array.from(ctx.preview(group,{...scheme,abilitySource:'abilityIndex'}).order),[2,0,1]);
assert.equal(info[0].intelligence,95);assert.equal(ctx.source({abilitySource:'bad'}),'abilityIndex');assert.equal(ctx.source({abilitySource:['coding']}),'abilityIndex');assert.equal(ctx.value(info[2],'software'),null);assert.equal(ctx.value(info[2],'coding'),3);
const strong=ctx.preview(group,{...scheme,steps:[{billing:'any',account:'keepStrong',filter:'any',sort:'smartest'}]});assert.deepEqual(Array.from(strong.rules[0].selected).sort(),[0,1]);
const representative=ctx.preview(group,{...scheme,steps:[{billing:'any',account:'accountSmartest',filter:'any',sort:'order'}]});assert.deepEqual(Array.from(representative.rules[0].selected),[1,2]);
for(const key of Object.keys(ABILITY_SOURCES)){assert.equal(ctx.value(info[0],key),abilityRankValue(info[0],key));assert.ok(ctx.control(scheme).includes('>'+ABILITY_SOURCES[key].name.replace(/排名$/, '')+'排名</option>'));}
const markup=ctx.control(scheme);assert.equal((markup.match(/<option /g)||[]).length,15);assert.ok(markup.includes('value="software" selected')&&markup.includes('代码工程'));
const cards={};let rendered=0,touched=0;const current={id:'x',abilitySource:'abilityIndex'},other={id:'y',abilitySource:'coding'};
const handlerCtx={schemeOf:id=>id==='x'?current:other,schemeAbilitySource:ctx.source,markScheme:()=>touched++,renderRules:()=>rendered++,previewState:{scheme:null},renderRoutePreviewBody:()=>{}};
vm.runInNewContext(block('  function changeSchemeAbilitySource(', '  $("#cards").addEventListener("change"')+';this.change=changeSchemeAbilitySource;',handlerCtx);
handlerCtx.change({target:{closest:()=>({value:'software',closest:()=>({dataset:{card:'x'}})})}});assert.equal(current.abilitySource,'software');assert.equal(other.abilitySource,'coding');assert.equal(touched,1);assert.equal(rendered,1);
const feedbackState={data:{modelLibraryEntries:[{id:'actual',abilityIndex:80,intelligenceScore:81,productivityScore:82,dimensions:{intellect:{coding:0},production:{software:95}},abilityRanks:{abilityIndex:4,intelligenceScore:5,coding:6,software:7}}],rows:[{providerId:'p',key:'p|a',models:[{id:'raw',apiId:'raw',realModelAutomatic:{id:'actual'}}]}]},actualModels:{},abilityScores:{'p|raw':{value:99}}};
const feedbackCtx={state:feedbackState,finite:Number.isFinite,realModelKey:()=>'',modelKeyOf:()=> 'p|raw',callLimitKeyOf:()=> 'p|raw'};
vm.runInNewContext(block('  function applyRealModelFeedback()', '  function chooseRealModel(')+';this.feedback=applyRealModelFeedback;',feedbackCtx);feedbackCtx.feedback();const m=feedbackState.data.rows[0].models[0];assert.equal(m.intelligence,99);assert.equal(m.abilityScores.software,95);assert.equal(m.abilityScores.coding,0);assert.equal(m.abilityScores.reasoning,null);assert.equal(Object.keys(m.abilityScores).length,15);assert.equal(m.abilityRanks.abilityIndex,4);assert.equal(m.abilityRanks.software,7);
feedbackState.data.modelLibraryEntries=[];feedbackCtx.feedback();assert.equal(m.abilityScores.software,null);assert.equal(m.intelligence,99);assert.equal(Object.keys(m.abilityRanks).length,0);
feedbackState.data.modelLibraryEntries=[{id:'selected',abilityIndex:10,abilityRanks:{abilityIndex:300,software:400}}];feedbackState.actualModels={'':{id:'selected'}};feedbackCtx.feedback();assert.equal(m.intelligence,99);assert.equal(m.abilityRanks.abilityIndex,300);assert.equal(ctx.value(m,'software'),400);
// A library-external variant must not inherit a normal model rank through automatic candidate fallback.
feedbackState.data.modelLibraryEntries=[{id:'gpt-5',name:'GPT 5',abilityIndex:80,abilityRanks:{abilityIndex:2,software:3},prices:{usd:{cacheRead:.2}}}];
feedbackState.abilityScores={};feedbackState.actualModels={};m.id='gpt-5-fast';m.apiId='gpt-5-fast';m.name='GPT 5 Fast';m.realModelAutomatic={id:'gpt-5'};feedbackCtx.feedback();
assert.equal(Object.keys(m.abilityRanks).length,0);assert.equal(ctx.value(m,'abilityIndex'),null);assert.equal(m.intelligence,80);assert.equal(m.price,.2);
feedbackState.actualModels={'':{id:'gpt-5'}};feedbackCtx.feedback();assert.equal(m.abilityRanks.abilityIndex,2);assert.equal(m.abilityRanks.software,3);assert.equal(m.intelligence,80);
// Invalid manual mapping must revert to provider prices/context, identical to host enrichment.
feedbackState.data.modelLibraryEntries[0].prices={usd:{cacheRead:.2,input:1,output:2}};feedbackState.data.modelLibraryEntries[0].context=200000;
m.cost={cache:{read:.5},input:3,output:4};m.providerContext=50000;m.context=50000;
const providerModel=structuredClone(m),invalidManual={id:'deleted-model'};
feedbackState.actualModels={'':invalidManual};feedbackCtx.feedback();assert.equal(Object.keys(m.abilityRanks).length,0);
const hostRow={providerId:'p',key:'p|a',models:[providerModel]};
const hostModel=enrichClassificationRows([hostRow],{actualModels:{'p||gpt-5-fast':invalidManual}},{models:feedbackState.data.modelLibraryEntries})[0].models[0];
const metrics=x=>[x.price,x.inputPrice,x.outputPrice,x.context];
assert.deepEqual(metrics(m),[.5,3,4,50000],'invalid manual restores provider metrics instead of library .2/1/2/200000');
assert.deepEqual(metrics(m),metrics(hostModel),'invalid manual UI prices/context equal host');
feedbackState.actualModels={};for(const field of ['name','id','apiId']){m.name='GPT 5';m.id='gpt-5';m.apiId='gpt-5';m[field]='gpt-5-fast';feedbackCtx.feedback();assert.equal(Object.keys(m.abilityRanks).length,0,field+' raw variant gate');}
m.name='GPT 5';m.id='gpt-5';m.apiId='gpt-5';m.realModelAutomatic={id:'gpt-5',name:'fast candidate metadata'};feedbackCtx.feedback();assert.equal(m.abilityRanks.abilityIndex,2,'automatic metadata does not redefine the original identity');
assert.ok(app.includes('abilitySource: schemeAbilitySource(s)')&&app.includes('abilitySource: "abilityIndex", slug: name'));assert.ok(app.includes('m.abilityRanks = entry?.abilityRanks'));
assert.ok(app.includes('schemeAbilityValue(model.info, schemeAbilitySource(s))'));
console.log('Ability source UI: 15 options, draft isolation, zero/missing, total manual, feedback and preview PASS');
