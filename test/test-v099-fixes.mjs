import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {join} from 'node:path';
import {make} from '../routing-core.mjs';
const app=readFileSync('page/app.js','utf8'),css=readFileSync('page/app.css','utf8');
const block=(a,b)=>app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
const ctx={};vm.runInNewContext(block('  function groupModelReleasedAt(', '  function groupProviderBuckets(')+';this.pick=groupPickerModels;this.months=groupPickerMonths;',ctx);
const now=new Date('2026-12-13T12:00:00Z').getTime();
const models=[{id:'new',releaseDate:'2026-12-01'},{id:'boundary',releasedAt:new Date('2026-08-13T12:00:00Z').getTime()},{id:'old',releaseDate:'2026-08-12'},{id:'unknown'},{id:'future',releaseDate:'2027-01-01'}];
assert.equal(ctx.pick(models,'',now).map(x=>x.id).join(','),'new,boundary,old');
assert.equal(ctx.pick(models,'',now,{filter:true,months:4}).map(x=>x.id).join(','),'new,boundary');
assert.equal(ctx.pick(models,'',now,{filter:true,months:1}).map(x=>x.id).join(','),'new');
assert.equal(ctx.pick(models,'unknown',now).length,0);
assert.equal(ctx.pick(models,'unknown',now,{filter:false})[0].id,'unknown');
assert.equal(ctx.pick(models,'future',now,{filter:false})[0].id,'future');
assert.equal(ctx.months('6'),6);assert.equal(ctx.months('100'),100);assert.equal(ctx.months('1.5'),1);assert.equal(ctx.months('6.5'),6);assert.equal(ctx.months(0),1);assert.equal(ctx.months(101),100);assert.equal(ctx.months(''),6);
const scores=[69.99,70,75,79.99,80,90,null];
const ranks=[50,41,40,39,16,15,null];
for(const [tier,expected] of [['Weak',[0,1]],['MidAbility',[2,3,4]],['Strong',[5]]]){
 const seats=scores.map((_,i)=>({key:'p'+i}));
 const pool=Object.fromEntries(scores.map((intelligence,i)=>['p'+i,{type:'paid',intelligence,abilityRanks:{abilityIndex:ranks[i]}}]));
 const fn=make({pools:{g:pool},schemes:[{slug:'s',enabled:true,steps:[{billing:'any',account:'keep'+tier,filter:'any',sort:'order'}]}]}).s;
 assert.deepEqual(fn.explain('g',seats).rules[0].selected,expected);
}
assert.ok(css.includes('.settings { width: 100%; max-width: none;'));
assert.ok(css.includes('.real-model-chip .nm,.real-model-chip .id') && css.includes('overflow:hidden; text-overflow:ellipsis; white-space:nowrap'));
assert.ok(app.includes('on:m.id===autoId'));assert.ok(css.includes('real-model-picker .tick { color:var(--good)'));
let closed=0;const menu={el:{contains:x=>x==='inside'}};const listeners={};
vm.runInNewContext(block('  addEventListener("scroll", (event)', '  // ── 配置持久化'),{addEventListener:(type,fn)=>listeners[type]=fn,menu,closeMenu:()=>closed++});
listeners.scroll({target:'inside'});assert.equal(closed,0);listeners.scroll({target:'outside'});assert.equal(closed,1);
// 浏览器发题方式已废弃：页面只通过官方 options 发起测试。
assert.ok(app.includes('state.options = { ...state.options, irFingerprint:')); 
assert.ok(app.includes('irFingerprintCancel:'), '取消仍走官方 options'); 
console.log('v0.9.9 recent/search picker, scrolling, ellipsis, rank boundaries PASS');
