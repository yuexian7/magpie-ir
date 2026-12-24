import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { resolve } from "node:path";
import * as C from "../lib/classification.mjs";
import { make } from "../routing-core.mjs";
import { previewGroupPlan, commitGroupPlans } from "../lib/group-plans.mjs";
import { enrichClassificationRows } from "../lib/classification-models.mjs";
import { syncAbilityScores } from "../lib/ability.mjs";
import { modelMetrics } from "../lib/model-library.mjs";
import { rankModelLibrary } from "../lib/ability-ranks.mjs";
import { auditTree } from "../lib/middleware-audit.mjs";
const defaults = C.normalizeClassification();
assert.deepEqual(defaults, {strong:15,weak:40,pricey:0.2,cheap:0.03,abilityMode:"rank",profiles:{rank:{strong:15,weak:40,strongEqual:true,weakEqual:false},score:{strong:85,weak:70,strongEqual:true,weakEqual:false}},strongEqual:true,weakEqual:false,priceyEqual:true,cheapEqual:true,priceySource:"cacheRead",cheapSource:"cacheRead"});
const ranked20={...defaults,strong:20};
const browser = new Function("window", readFileSync("page/classification.js", "utf8") + ";return window.IRClassification;")({});
for (const score of [0,6.99,20,20.01,40,40.01,100,null,NaN]) for (const strongEqual of [true,false]) for (const weakEqual of [true,false]) {
  const c={...defaults,strongEqual,weakEqual}; const x={abilityRank:score};
  assert.equal(C.abilityTier(x,c),browser.abilityTier(x,c));
}
assert.equal(C.abilityTier({abilityRank:15}),"strong");
assert.equal(C.abilityTier({abilityRank:16}),"mid");
assert.equal(C.abilityTier({abilityRank:40}),"mid");
assert.equal(C.abilityTier({abilityRank:41}),"weak");
assert.equal(C.abilityTier({abilityRank:20},ranked20),"strong");
assert.equal(C.abilityTier({abilityRank:20},{...ranked20,strongEqual:false}),"mid");
assert.equal(C.abilityTier({abilityRank:40},{...defaults,weakEqual:true}),"weak");
assert.equal(C.abilityTier({abilityRank:0}),null,"rank zero is missing, never strong");
assert.equal(C.abilityTier({intelligence:100}),null,"legacy ability score never classifies");
assert.equal(C.normalizeClassification({strong:80,weak:70}).strong,15,"legacy score settings migrate to rank defaults");
assert.equal(C.normalizeClassification({strong:80,weak:70}).weak,40);
assert.equal(C.normalizeClassification({strong:5,weak:10,abilityMode:"rank"}).strong,5);
assert.equal(C.normalizeClassification({strong:5.5,weak:10,abilityMode:"rank"}).strong,15);
for (const price of [0,0.03,0.03001,0.19999,0.2,1,null,NaN]) for (const priceyEqual of [true,false]) for (const cheapEqual of [true,false]) {
  const c={...defaults,priceyEqual,cheapEqual}; const x={type:"paid",price};
  assert.equal(C.priceTier(x,c),browser.priceTier(x,c));
}
assert.equal(C.priceTier({type:"free"}),"cheap");
assert.equal(C.priceTier({price:0.2}),"pricey");
assert.equal(C.priceTier({price:0.03}),"cheap");
assert.equal(C.priceTier({price:0.2},{...defaults,priceyEqual:false}),"mid");
assert.equal(C.priceTier({price:0.03},{...defaults,cheapEqual:false}),"mid");
const custom={...defaults,strong:15,weak:60,priceySource:"input",cheapSource:"output",pricey:2,cheap:0.5};
const infos=[{type:"paid",price:0.01,inputPrice:3,outputPrice:1,intelligence:80,abilityRanks:{abilityIndex:65}},{type:"paid",price:3,inputPrice:1,outputPrice:0.4,intelligence:95,abilityRanks:{abilityIndex:15}},{type:"paid",price:0.1,intelligence:40,abilityRanks:{abilityIndex:40}}];
assert.deepEqual(infos.map(x=>C.priceTier(x,custom)),["pricey","cheap",null]);
assert.equal(C.validateClassification({...defaults,strong:60}),"强与弱的分界不能重叠");
assert.ok(C.validateClassification({...defaults,strong:null}));
assert.ok(C.validateClassification({...defaults,strong:0}),"rank thresholds must be positive integers");
assert.ok(C.validateClassification({...defaults,strong:20.5}));
assert.ok(C.validateClassification({...defaults,strong:"20"}));
assert.ok(C.validateClassification({...defaults,cheap:1}));
assert.equal(C.validateClassification(custom),"");
const seats=infos.map((_,i)=>({key:"p"+i})),bag=Object.fromEntries(infos.map((x,i)=>["p"+i,x]));
const steps=[{billing:"any",account:"keepPricey",filter:"any",sort:"order"},{billing:"any",account:"keepStrong",filter:"any",sort:"order"}];
const fn=make({classification:custom,pools:{g:bag},schemes:[{slug:"s",enabled:true,steps}]}).s;
assert.deepEqual(fn.explain("g",seats).rules.map(x=>x.selected),[[0],[1]]);
const rows=[{providerId:"p",models:infos.map((x,i)=>({...x,id:"m"+i}))}];
const classificationLibrary=rankModelLibrary({models:Array.from({length:65},(_,i)=>({id:i===64?"m0":i===14?"m1":i===39?"m2":"unavailable-"+i,abilityIndex:100-i}))});
assert.deepEqual(previewGroupPlan({id:"x",mode:"price",config:{}},{rows,classification:custom}).map(g=>[g.name,g.placed]),[["高价格模型",["p/m0"]],["低价格模型",["p/m1"]],["价格未知模型",["p/m2"]]]);
assert.deepEqual(previewGroupPlan({id:"x",mode:"ability",config:{}},{rows,library:classificationLibrary,classification:custom}).map(g=>[g.name,g.placed]),[["强能力模型",["p/m1"]],["中能力模型",["p/m2"]],["弱能力模型",["p/m0"]]]);
const metrics=modelMetrics({cost:{input:2,output:4}},{prices:{usd:{input:9,output:10,cacheRead:0.1}}});
assert.equal(metrics.inputPrice,2); assert.equal(metrics.outputPrice,4); assert.equal(metrics.price,0.1);
const mappedLibrary=rankModelLibrary({models:[{id:"raw",name:"Raw",abilityIndex:50,prices:{usd:{cacheRead:0.01,input:0.1,output:0.2}}},{id:"actual",name:"Actual",abilityIndex:90,prices:{usd:{cacheRead:0.5,input:4,output:8}}}]});
const mappedOptions={actualModels:{"p||raw":{id:"actual",name:"Actual"}},abilityScores:{"p|raw":{value:85}},settings:{classification:defaults}};
const rawRows=[{providerId:"p",key:"p|account",models:[{id:"raw",apiId:"raw",name:"Raw",type:"paid",cost:{cache:{read:0.01},input:0.1,output:0.2}}]}];
const previewRows=enrichClassificationRows(structuredClone(rawRows),mappedOptions,mappedLibrary,syncAbilityScores(mappedOptions.abilityScores,mappedLibrary).scores);
const commitRows=enrichClassificationRows(structuredClone(rawRows),mappedOptions,mappedLibrary);
assert.equal(previewRows[0].models[0].intelligence,85,"manual index remains available for display");
assert.equal(previewRows[0].models[0].abilityRanks.abilityIndex,1,"actual model library rank drives classification");
assert.equal(previewRows[0].models[0].abilitySource,"manual");
assert.equal(previewRows[0].models[0].price,0.5,"actual model library price overrides original model cost");
assert.equal(previewRows[0].models[0].inputPrice,4); assert.equal(previewRows[0].models[0].outputPrice,8);
for (const mode of ["ability","price"]) {
  const plan={id:"mapped",mode,config:{}};
  const preview=previewGroupPlan(plan,{rows:previewRows,library:mappedLibrary,classification:defaults});
  const committed=commitGroupPlans({groups:[]},[plan],{},{rows:commitRows,library:mappedLibrary,classification:defaults});
  assert.deepEqual(committed.snapshots.mapped,preview,"actual model and manual ability classify identically at preview and commit");
  assert.equal(preview[0].name,mode==="ability"?"强能力模型":"高价格模型");
}
const app=readFileSync("page/app.js","utf8");
const feedbackSrc=app.slice(app.indexOf("  function applyRealModelFeedback()"),app.indexOf("  function chooseRealModel("));
const feedbackLibrary={models:[{id:"original",name:"Original",abilityIndex:75,prices:{usd:{cacheRead:0.01,input:0.1,output:0.2}}},{id:"manual",name:"Manual",abilityIndex:90,prices:{usd:{cacheRead:0.02,input:0.3,output:0.4}}}]};
const feedbackModel={id:"original",apiId:"original",name:"Original",type:"paid",cost:{cache:{read:0.5},input:2,output:4},realModelAutomatic:{id:"original"},realModelCandidates:["original"]};
const feedbackState={data:{modelLibraryEntries:feedbackLibrary.models,rows:[{providerId:"p",key:"p|a",models:[structuredClone(feedbackModel)]}]},actualModels:{},abilityScores:{}};
const feedbackContext={state:feedbackState,finite:Number.isFinite,realModelKey:(r,m)=>r.providerId+"||"+m.apiId,modelKeyOf:()=>"p|original",callLimitKeyOf:()=>"p|original"};
vm.runInNewContext(feedbackSrc+";this.feedback=applyRealModelFeedback;",feedbackContext);
const prices=x=>[x.price,x.inputPrice,x.outputPrice];
const compareFeedback=(label,expected)=>{
  feedbackContext.feedback();
  const hostRows=enrichClassificationRows([{providerId:"p",key:"p|a",models:[structuredClone(feedbackModel)]}],{actualModels:feedbackState.actualModels},feedbackLibrary);
  assert.deepEqual(prices(feedbackState.data.rows[0].models[0]),prices(hostRows[0].models[0]),label+" browser/host prices");
  assert.deepEqual(prices(feedbackState.data.rows[0].models[0]),expected,label);
  assert.equal(C.priceTier(feedbackState.data.rows[0].models[0]),C.priceTier(hostRows[0].models[0]),label+" price classification");
};
compareFeedback("automatic provider .5/2/4 wins over library .01/.1/.2",[0.5,2,4]);
feedbackState.actualModels={"p||original":{id:"manual",name:"Manual"}};
compareFeedback("manual selection uses library and ignores provider",[0.02,0.3,0.4]);
feedbackState.actualModels={};
compareFeedback("reset clears stale manual price and restores provider",[0.5,2,4]);
for (const fixture of [
  {cost:{cache:{read:0},input:0,output:0},entry:feedbackLibrary.models[0],expected:[0.01,0,0]},
  {cost:{cache:{read:0}},entry:{...feedbackLibrary.models[0],prices:{usd:{cacheRead:0,input:null,output:null}}},expected:[null,null,null]},
  {cost:{cache:{read:0.5},input:2,output:4},entry:null,expected:[0.5,2,4]},
  {cost:{},entry:null,expected:[null,null,null]},
  {cost:{cache:{read:0.5},input:2,output:4},entry:feedbackLibrary.models[0],type:"free",expected:[0,0,0]},
]) {
  const m={...feedbackModel,type:fixture.type||"paid",free:fixture.type==="free",cost:fixture.cost,realModelAutomatic:fixture.entry?{id:"original"}:null,realModelCandidates:fixture.entry?["original"]:[]};
  const rows=[{providerId:"p",key:"p|a",models:[structuredClone(m)]}], library={models:fixture.entry?[fixture.entry]:[]};
  feedbackState.data={rows,modelLibraryEntries:library.models};
  feedbackContext.feedback();
  const host=enrichClassificationRows([{providerId:"p",key:"p|a",models:[structuredClone(m)]}],{},library)[0].models[0];
  assert.deepEqual(prices(rows[0].models[0]),fixture.expected,"zero/unknown/free UI semantics");
  assert.deepEqual(prices(rows[0].models[0]),prices(host),"zero/unknown/free host parity");
}
const body=app.slice(app.indexOf("  function classificationInput("),app.indexOf("\n  function balanceSettingsColumns("));
let classificationDraft=null; const elements={"[data-classification-save]":{hidden:true},"#classificationSummary":{textContent:""}};
const draftApi = new Function("$","classificationConfig","sameValue", "classificationDraft", "classificationSaving",body+";return { input:classificationInput, draft:()=>classificationDraft };")(s=>elements[s],()=>defaults,(a,b)=>JSON.stringify(a)===JSON.stringify(b),null,null);
const input=(key,value)=>draftApi.input({target:{closest:()=>({dataset:{classification:key},value})}});
input("strong","14"); assert.equal(draftApi.draft().strong,14); assert.equal(defaults.strong,15); assert.equal(elements["[data-classification-save]"].hidden,false);
input("strong","15"); assert.equal(elements["[data-classification-save]"].hidden,true);
const markupSrc=app.slice(app.indexOf("  function classificationSettingsHtml("),app.indexOf("\n  function classificationInput("));
let uiDraft=null, uiSaving=null;
const uiApi=new Function("classificationConfig","sameValue","esc","classificationDraft","classificationSaving",markupSrc+";return { html:classificationSettingsHtml, setDraft:v=>{uiDraft=v} };")(()=>defaults,(a,b)=>JSON.stringify(a)===JSON.stringify(b),String,uiDraft,uiSaving);
const cleanMarkup=uiApi.html();
assert.ok(cleanMarkup.includes('data-classification-save hidden'),"clean classification settings hide the save button");
assert.ok(cleanMarkup.includes('value="15"')&&cleanMarkup.includes('value="40"')&&cleanMarkup.includes('value="0.2"')&&cleanMarkup.includes('value="0.03"'),"rank defaults are visible in the classification settings");
assert.ok(cleanMarkup.includes('缓存读取价')&&cleanMarkup.includes('输入价')&&cleanMarkup.includes('输出价'),"both price sources are selectable");
uiDraft={...defaults,strong:14};
const dirtyMarkup=new Function("classificationConfig","sameValue","esc","classificationDraft","classificationSaving",markupSrc+";return classificationSettingsHtml();")(()=>defaults,(a,b)=>JSON.stringify(a)===JSON.stringify(b),String,uiDraft,null);
assert.ok(dirtyMarkup.includes('value="14"')&&dirtyMarkup.includes('未保存'));
assert.equal(/data-classification-save hidden/.test(dirtyMarkup),false,"draft shows the save button");
assert.ok(app.includes('if(e.target.closest("[data-classification-save]"))')&&app.includes('state.settings = { ...state.settings, classification: next };'),"save button persists the draft through options.set");
const snapshot=app.slice(app.indexOf("  function optionsSnapshot("),app.indexOf("\n  // reason 是"));
const state={options:{},settings:{classification:defaults},schemes:[],refreshAt:0};
const snapshotApi=new Function("state","classificationSaving","clone","cleanGroupPlans",snapshot+";return optionsSnapshot;")(state,null,x=>JSON.parse(JSON.stringify(x)),()=>[]);
assert.deepEqual(snapshotApi().settings.classification,defaults,"unrelated saves never publish classification draft");
const savingApi=new Function("state","classificationSaving","clone","cleanGroupPlans",snapshot+";return optionsSnapshot;")(state,custom,x=>JSON.parse(JSON.stringify(x)),()=>[]);
assert.deepEqual(savingApi().settings.classification,custom,"explicit save includes classification");
assert.ok(readFileSync("page/index.html","utf8").indexOf("classification.js") < readFileSync("page/index.html","utf8").indexOf("app.js"));
assert.deepEqual(await auditTree({root:resolve("."),entry:resolve("routing-core.mjs"),readFile:file=>readFileSync(file,"utf8")}),[]);
console.log("classification boundaries, source selection, middleware/browser parity, drafts/persistence and audit ok");
