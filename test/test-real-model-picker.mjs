import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync("page/app.js", "utf8");
const block = (a,b) => app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
const entries = Array.from({length:8},(_,i)=>({id:"lib"+i,name:"Library "+i,providerId:"vendor",releaseDate:"2026-12-"+(10+i)}));
const state = {actualModels:{},data:{modelLibraryEntries:entries}};
const row = {providerId:"supplier",key:"account"};
const model = {id:"internal",apiId:"supplier-original",name:"供应商原名",realModel:entries[0],realModelAutomatic:entries[0],realModelCandidates:["gone","lib0","lib0","lib1","lib2","lib3","lib4","lib5"]};
const esc = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const ctx = {state,esc,estTextPx:s=>String(s).length*10,providerNameAvail:()=>240,providerModelLabel:m=>m.name||m.apiId||m.id,accountOptionKey:r=>r.providerId+"|"+(r.account||"")+"|@account",modelDomValue:()=>"row/model"};
vm.runInNewContext(block("  function realModelKey(","  function applyRealModelFeedback(")+";this.chip=realModelChip;this.options=realModelOptions;",ctx);
function checkOutside() {
  const html=ctx.chip(row,model);
  assert.ok(html.includes('<span class="nm">供应商原名</span>'));
  assert.ok(html.includes('<span class="id">supplier-original</span>'));
  assert.equal(html.includes('<span class="nm">Library'),false);
}
checkOutside();
state.actualModels={"supplier||@account":{id:"lib7"}};
assert.equal(ctx.options(row,model).current.id,"lib7","模型变化后继承稳定账号合法库项");
assert.equal(ctx.options(row,model).inherited,true);assert.ok(ctx.chip(row,model).includes(" manual inherited"));
state.actualModels={"supplier||@account":{id:"lib0"}};assert.equal(ctx.chip(row,model).includes(" manual"),false,"账号设置同自动项蓝实线");
state.actualModels={"supplier||@account":{id:"gone"}};assert.equal(ctx.options(row,model).current.id,"lib0","失效账号库项不应用");
state.actualModels={};
assert.equal(ctx.options(row,model).candidates.map(m=>m.id).join(","),"lib0,lib1,lib2,lib3,lib4","去重/过滤无效项后仍取匹配序前五");
for(const key of ["supplier||supplier-original","supplier||internal","account|internal"]) {
  state.actualModels = {[key]:{id:"lib7",name:"旧手动名称"}};
  checkOutside();
  assert.equal(ctx.options(row,model).current.id,"lib7","所有持久键均识别当前真实模型");
}

class Element {
  constructor(){this.children=[];this.listeners={};this.value="";this.classList={add:()=>{}};}
  append(...nodes){this.children.push(...nodes);}
  prepend(node){this.children.unshift(node);}
  replaceChildren(){this.children=[];}
  setAttribute(){}
  addEventListener(type,fn){this.listeners[type]=fn;}
  focus(){}
}
const menu=new Element();let items=[],picked=null,closed=0;
Object.assign(ctx,{$:()=>menu,document:{createElement:()=>new Element()},openMenu:(_anchor,list)=>{items=list;menu.children=list.map(()=>new Element());},positionMenu:()=>{},closeMenu:()=>closed++});
vm.runInNewContext(block('  function newestModelFirst(','  $("#tbody").addEventListener(')+';this.menu=searchableModelMenu;',ctx);
function open() {
  const {candidates,current}=ctx.options(row,model);
  ctx.menu({},candidates,m=>picked=m,()=>{},current?.id,current);
  return items.filter(x=>x.label&&x.label!=="恢复默认（自动匹配）");
}
let choices=open();
assert.equal(choices.length,6,"当前手动项在前五以外仍追加，不减少匹配前五");
assert.equal(choices.filter(x=>x.on).length,1);
assert.ok(choices.find(x=>x.on).label.endsWith("lib7"));
choices.find(x=>x.on).pick();assert.equal(picked.id,"lib7");
state.actualModels={"supplier||supplier-original":{id:"lib2"}};
assert.equal(open().length,5,"当前项在前五内不重复");
state.actualModels={"supplier||supplier-original":{id:"missing",name:"已移除真实模型"}};
choices=open();assert.equal(choices.length,6);assert.ok(choices.find(x=>x.on).label.includes("已移除真实模型"),"失效手动项也保留勾选身份");
state.actualModels={};
choices=open();assert.equal(choices.filter(x=>x.on)[0].label.endsWith("lib0"),true);
const input=menu.children[0],results=menu.children.at(-1);
input.value="lib7";input.listeners.input();
assert.equal(results.children.length,1,"全库搜索不限制在匹配前五");
assert.ok(results.children[0].textContent.endsWith("lib7"));
results.children[0].listeners.click();assert.equal(picked.id,"lib7");assert.equal(closed,1);
input.value="vendor";input.listeners.input();assert.equal(results.children.length,8,"供应商搜索覆盖全库");
input.value="no-such-model";input.listeners.input();assert.equal(results.textContent,"没有匹配的模型");
console.log("real model picker: supplier identity / top-five dedup / current manual + legacy + stale / full-library search PASS");
