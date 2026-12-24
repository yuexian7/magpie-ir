import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as C from '../lib/classification.mjs';
import {ABILITY_SOURCES} from '../lib/ability-sources.mjs';
import {make} from '../routing-core.mjs';
import {previewGroupPlan,commitGroupPlans} from '../lib/group-plans.mjs';
const app=readFileSync('page/app.js','utf8');
const block=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert.ok(i>=0&&j>i,a);return app.slice(i,j);};
const window={};vm.runInNewContext(readFileSync('page/classification.js','utf8'),{window});
const browser=window.IRClassification, plain=x=>JSON.parse(JSON.stringify(x));
const rank=C.normalizeClassification(), score=C.switchAbilityMode(rank,'score');
assert.deepEqual([score.strong,score.weak,score.strongEqual,score.weakEqual],[85,70,true,false]);
for(const api of [C,browser]){
  const customRank={...rank,strong:12,weak:55,strongEqual:false,weakEqual:true};
  const toScore=api.switchAbilityMode(customRank,'score');
  const editedScore={...toScore,strong:92.5,weak:61.5,strongEqual:false,weakEqual:true};
  const back=api.switchAbilityMode(editedScore,'rank');
  assert.deepEqual([back.strong,back.weak,back.strongEqual,back.weakEqual],[12,55,false,true]);
  const restored=api.switchAbilityMode(plain(back),'score');
  assert.deepEqual([restored.strong,restored.weak,restored.strongEqual,restored.weakEqual],[92.5,61.5,false,true]);
  assert.deepEqual(plain(api.switchAbilityMode(restored,'invalid')),plain(restored));
  assert.deepEqual(plain(api.normalizeClassification(restored)),plain(restored),'normalize preserves saved inactive profile');
}
for(const value of [0,69.99,70,70.01,84.99,85,85.01,100,null,undefined,-1,101,NaN,Infinity,'85']) for(const strongEqual of [false,true]) for(const weakEqual of [false,true]){
  const config={...score,strongEqual,weakEqual};
  const expected=typeof value!=='number'||!Number.isFinite(value)||value<0||value>100?null:(strongEqual?value>=85:value>85)?'strong':(weakEqual?value<=70:value<70)?'weak':'mid';
  for(const api of [C,browser])assert.equal(api.abilityTier({abilityScore:value,abilityRank:1,intelligence:100},config),expected,'score boundary '+String(value));
}
for(const api of [C,browser]){
  assert.equal(api.abilityTier({abilityScore:0},score),'weak','zero is a real score');
  assert.equal(api.abilityTier({intelligence:100,abilityRank:1},score),null,'pure classification requires explicit projection');
  for(const value of [null,undefined,NaN,Infinity,-1,101,'85']){
    const c={...score,strong:value};assert.ok(api.validateClassification(c));
    assert.equal(api.normalizeClassification(c).strong,85,'invalid score normalizes to default');
    assert.equal(api.validateClassification(c),C.validateClassification(c),'UI/core error parity');
  }
  assert.ok(!api.validateClassification({...score,strong:-1}).includes('排名'),'score errors cannot describe ranks');
  assert.equal(api.validateClassification({...score,strong:100,weak:0}),'');
  assert.equal(api.validateClassification({...score,strong:85.5,weak:70.5}),'');
  assert.ok(api.validateClassification({...score,strong:69,weak:70}));
  assert.ok(api.validateClassification({...score,strong:70,weak:70,strongEqual:true,weakEqual:true}));
  assert.equal(api.validateClassification({...score,strong:70,weak:70,strongEqual:true,weakEqual:false}),'');
}
const elements={'[data-classification-save]':{hidden:true},'#classificationSummary':{textContent:''}};
const ctx={window,state:{data:{ruleColumns:[]}},classificationDraft:null,classificationSaving:null,classificationConfig:()=>rank,sameValue:(a,b)=>JSON.stringify(a)===JSON.stringify(b),esc:String,finite:Number.isFinite,hasOwn:(x,k)=>Object.prototype.hasOwnProperty.call(x,k),DEFAULT_PER_UNIT:30000,$:s=>elements[s]};
vm.runInNewContext(block('  const ABILITY_SOURCE_LABELS =','  const BUILTIN_STEPS =')+block('  function samePreviewModel(', '  function previewGroupContext(')+block('  function classificationSettingsHtml(', '\n  function balanceSettingsColumns(')+';this.preview=computeGroupPreview;this.html=classificationSettingsHtml;this.input=classificationInput;',ctx);
const input=(key,value)=>ctx.input({target:{closest:()=>({dataset:{classification:key},value})}});
input('strong','12');assert.equal(ctx.classificationDraft.profiles.rank.strong,12);
ctx.classificationDraft=browser.switchAbilityMode(ctx.classificationDraft,'score');input('strong','93.5');input('weakEqual','true');
assert.equal(ctx.classificationDraft.profiles.score.strong,93.5);
ctx.classificationDraft=browser.switchAbilityMode(ctx.classificationDraft,'rank');assert.equal(ctx.classificationDraft.strong,12);
ctx.classificationDraft=browser.switchAbilityMode(ctx.classificationDraft,'score');assert.equal(ctx.classificationDraft.strong,93.5);assert.equal(ctx.classificationDraft.weakEqual,true);
input('strong','');assert.equal(ctx.classificationDraft.strong,null);assert.ok(C.validateClassification(ctx.classificationDraft));
ctx.classificationDraft=null;input('pricey','0.4');input('pricey','0.2');assert.equal(elements['[data-classification-save]'].hidden,true,'restoring price clears dirty state');
assert.deepEqual(plain(ctx.classificationDraft.profiles),rank.profiles,'price editing cannot pollute mode profiles');
ctx.classificationDraft=score;const scoreHtml=ctx.html();
assert.match(scoreHtml,/data-classification="strong" value="85" min="0" max="100" step="any"/);
assert.match(scoreHtml,/data-classification="weak" value="70" min="0" max="100" step="any"/);
const row=(html,key)=>html.slice(html.indexOf('data-classification="'+key+'Equal"'),html.indexOf('data-classification="'+key+'"'));
assert.ok(row(scoreHtml,'strong').includes('value="true" selected>≥'));assert.ok(row(scoreHtml,'weak').includes('value="false" selected>&lt;'));
ctx.classificationDraft=rank;const rankHtml=ctx.html();assert.ok(row(rankHtml,'strong').includes('value="true" selected>≤'));assert.ok(row(rankHtml,'weak').includes('value="false" selected>&gt;'));
assert.ok(app.includes('classificationDraft = window.IRClassification.switchAbilityMode(classificationDraft || classificationConfig(), modeButton.dataset.classificationMode)'),'mode button uses preservation API');
const step=account=>({billing:'any',account,filter:'any',sort:'order'});
const filters={keepStrong:[0],dropStrong:[1,2],keepMidAbility:[1],dropMidAbility:[0,2],keepWeak:[2],dropWeak:[0,1]};
for(const source of Object.keys(ABILITY_SOURCES)){
  const infos=[85,70,0,null].map((value,i)=>({type:'paid',account:'a'+i,model:'m'+i,intelligence:source==='abilityIndex'?value:100,abilityScores:{[source]:value},abilityRanks:{[source]:i===0?99:1}}));
  const before=JSON.stringify(infos),seats=infos.map((x,i)=>({key:'p'+i,model:x.model}));
  for(const [filter,expected] of Object.entries(filters)){
    const scheme={slug:'s',enabled:true,abilitySource:'bogus',steps:[step(filter)]};
    const data={classification:score,pools:{g:Object.fromEntries(infos.map((x,i)=>['p'+i,x]))},groupAbilitySources:{g:source},schemes:[scheme]};
    const real=make(data).s.explain('g',seats);assert.deepEqual(real.rules[0].selected,expected,source+' '+filter);
    const group={id:'g',abilitySource:source,classification:score,models:infos.map((modelInfo,i)=>({provider:'p'+i,model:modelInfo.model,modelInfo})),routingData:{modelInfo:Object.fromEntries(infos.map((x,i)=>['p'+i+'|'+x.model,x]))},nowMs:1};
    const preview=ctx.preview(group,scheme);assert.deepEqual(Array.from(preview.rules[0].selected),expected,source+' preview '+filter);assert.deepEqual(Array.from(preview.order),real.seq,source+' runtime/preview sequence');
    assert.ok(real.fallback.includes(3),'missing score remains fallback even with rank');
  }
  assert.equal(JSON.stringify(infos),before,'score projection never mutates pool');
}
const totalInfos=[85,70,0,null].map((intelligence,i)=>({id:'m'+i,type:'paid',intelligence,abilityScores:{abilityIndex:100,coding:100},abilityRanks:{abilityIndex:i===0?99:1}}));
const rows=[{providerId:'p',models:totalInfos}],plan={id:'score',mode:'ability',config:{}};
const preview=previewGroupPlan(plan,{rows,classification:score});
assert.deepEqual(preview.map(g=>[g.name,g.placed]),[['强能力模型',['p/m0']],['中能力模型',['p/m1']],['弱能力模型',['p/m2']],['能力未知模型',['p/m3']]],'batch total score honors manual intelligence and zero/missing');
assert.deepEqual(commitGroupPlans({groups:[]},[plan],{},{rows,classification:score}).snapshots.score,preview,'batch preview/commit parity');
for(const [filter,expected] of Object.entries(filters)){
  const fn=make({classification:score,pools:{g:Object.fromEntries(totalInfos.map((x,i)=>['p'+i,x]))},schemes:[{slug:'s',enabled:true,steps:[step(filter)]}]}).s;
  assert.deepEqual(fn.explain('g',totalInfos.map((x,i)=>({key:'p'+i}))).rules[0].selected,expected,'batch/runtime total score '+filter);
}
console.log('Score classification: mode retention, invalid/zero/missing, 15 group dimensions, UI directions, routing/preview/batch parity PASS');