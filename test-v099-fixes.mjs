import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {join} from 'node:path';
import {make} from './routing-core.mjs';
import {runPageWorker} from './lib/fp-service.mjs';
import {pageChatRequest} from './lib/fp-chat.mjs';
import {prepare,putOnce,dir} from './lib/fp-mailbox.mjs';
import {fakeGateway,tempRoot,request,json} from './research/fp-test-support.mjs';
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
const ranks=[50,41,40,39,21,20,null];
for(const [tier,expected] of [['Weak',[0,1]],['MidAbility',[2,3,4]],['Strong',[5]]]){
 const seats=scores.map((_,i)=>({key:'p'+i}));
 const pool=Object.fromEntries(scores.map((intelligence,i)=>['p'+i,{type:'paid',intelligence,abilityRanks:{abilityIndex:ranks[i]}}]));
 const fn=make({pools:{g:pool},schemes:[{slug:'s',enabled:true,steps:[{billing:'any',account:'keep'+tier,filter:'any',sort:'order'}]}]}).s;
 assert.deepEqual(fn.explain('g',seats).rules[0].selected,expected);
}
assert.ok(css.includes('.settings { width: 100%; max-width: none;'));
assert.ok(css.includes('height:1.4em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap'));
assert.ok(app.includes('on:m.id===autoId'));assert.ok(css.includes('real-model-picker .tick { color:var(--good)'));
let closed=0;const menu={el:{contains:x=>x==='inside'}};const listeners={};
vm.runInNewContext(block('  addEventListener("scroll", (event)', '  // ── 配置持久化'),{addEventListener:(type,fn)=>listeners[type]=fn,menu,closeMenu:()=>closed++});
listeners.scroll({target:'inside'});assert.equal(closed,0);listeners.scroll({target:'outside'});assert.equal(closed,1);
for(const sse of [false,true]){
 const page={location:{pathname:'/deepseek-chat/'},document:{cookie:''},localStorage:{getItem:()=> 'fixture'},AbortController,setTimeout,clearTimeout,TextDecoder,fetch:async()=>sse?new Response('event: error\ndata: '+JSON.stringify({type:'error',error:{status:499,message:'the agent canceled the request'}})+'\n\n',{headers:{'content-type':'text/event-stream'}}):new Response('fixture',{status:499})};
 const out=await vm.runInNewContext('('+pageChatRequest.toString()+')({model:"p/m",pin:"fixture",prompt:"test",timeoutMs:1000})',page);
 assert.equal(out.retryable,false);assert.equal(out.code,'hostrestart');assert.equal(out.httpStatus,499);
}
// Real isolated Chromium, real worker, fake loopback gateway only; no billable accounts.
for(const statuses of [[499,200],[499,499],[401]]){
 const gw=await fakeGateway({chatStatus:statuses});const root=tempRoot(),token=Date.now();
 prepare(root,token);putOnce(join(dir(root,token),'request.json'),{target:request(token),gateway:gw.url,at:Date.now()});
 try{
  await runPageWorker({root,token,detectorLoader:async()=>({builtAt:'fixture',detector:{analyze:outputs=>({decision:'scored',used_outputs:outputs.length,results:[{model:'fixture',score:0.9}]})}})});
  const job=json(join(dir(root,token),'terminal.json')).job;
  assert.equal(job.phase,'error',JSON.stringify({job,seen:gw.seen}));
  assert.equal(gw.seen.chats,1);
  assert.equal(new Set(gw.seen.models).size,1);assert.equal(new Set(gw.seen.pins).size,1);
  if(statuses[0]===499)assert.equal(job.httpStatus,499);
  if(job.phase==='done'){assert.equal(job.requestsDone,3);assert.equal(job.failed,0);assert.equal(job.httpStatus,null);}
 }finally{await gw.close();}
}
console.log('v0.9.9 recent/search picker, scrolling, ellipsis, rank 20/21/39/40/41/50 boundaries, HTTP/SSE 499 and serial Chromium retry PASS');
