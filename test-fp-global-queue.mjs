// Offline cross-round scheduling regressions: no network or billable requests.
import assert from 'node:assert/strict';
import {claimRun, createRun, memoryStore, newOwner, progressOf, runFingerprintRun, MAX_CONCURRENCY} from './lib/fp-run.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
let serial=0;
async function setup(rounds=3){
  const owner=newOwner(8000+(++serial)),store=memoryStore();
  const challenges=Array.from({length:rounds},(_,r)=>Array.from({length:3},(_,i)=>({prompt:(r+1)+':'+i,expected_count:2})));
  const claimed=await claimRun(store,{token:9000000000+serial,owner,challenges,meta:{providerId:'p',modelId:'m'}});
  return {owner,store,run:claimed.run};
}
const answer=(round,index)=>({ok:true,text:round+':'+index,numbers:2,response_model:'p/m'});
assert.equal(MAX_CONCURRENCY,9);
// All nine requests enter the transport before any of them completes.
{
  const context=await setup(),started=deferred(),gate=deferred(),seen=[],analyses=[];
  const pending=runFingerprintRun({...context,concurrency:9,tries:1,
    ask:async({round,index})=>{seen.push(round+':'+index);if(seen.length===9)started.resolve();await gate.promise;return answer(round,index);},
    analyze:(outputs,round)=>{assert.deepEqual(outputs.map(o=>o.text),[0,1,2].map(i=>round.index+':'+i));analyses.push(round.index);return {used_outputs:3,results:[]};}});
  await started.promise;assert.equal(new Set(seen).size,9);gate.resolve();
  const out=await pending;assert.equal(out.samples.filter(s=>s.ok).length,9);assert.deepEqual(analyses,[1,2,3]);
}
// A slow first-round request must not prevent the second round using a free slot.
{
  const context=await setup(2),slow=deferred(),later=deferred();let active=0,max=0;
  const pending=runFingerprintRun({...context,concurrency:2,tries:1,
    ask:async({round,index})=>{active++;max=Math.max(max,active);if(round===1&&index===0)await slow.promise;if(round===2)later.resolve();active--;return answer(round,index);},
    analyze:outputs=>({used_outputs:outputs.length,results:[]})});
  await later.promise;assert.equal(max,2);assert.equal(context.run.rounds[0].samples[0].state,'running');slow.resolve();assert.equal((await pending).samples.every(s=>s.ok),true);
}
// Clamp an excessive supplied limit to nine, across more than nine fixture items.
{
  const context=await setup(4),gate=deferred(),started=deferred();let active=0,max=0;
  const pending=runFingerprintRun({...context,concurrency:100,tries:1,
    ask:async({round,index})=>{active++;max=Math.max(max,active);if(active===9)started.resolve();await gate.promise;active--;return answer(round,index);},analyze:()=>({results:[]})});
  await started.promise;assert.equal(max,9);gate.resolve();await pending;assert.equal(max,9);
}
// First unfinished round remains the progress anchor, even with later completions.
{
  const run=createRun({token:1,challenges:[[{}, {}, {}],[{}, {}, {}],[{}, {}, {}]]});
  run.rounds[0].samples[0].state='done';run.rounds[1].samples.forEach(s=>s.state='done');
  assert.deepEqual(progressOf(run),{round:1,total:3,requestsDone:4,requestsTotal:9,roundDone:1,roundTotal:3,failed:0});
  run.rounds[0].samples.forEach(s=>s.state='done');assert.equal(progressOf(run).round,3);
}
// Cancellation settles all rounds, including never-sent queued requests.
{
  const context=await setup(),ac=new AbortController(),started=deferred();let asks=0,analyzed=0;
  const pending=runFingerprintRun({...context,concurrency:4,signal:ac.signal,
    ask:()=>{if(++asks===4)started.resolve();return new Promise(()=>{});},analyze:()=>{analyzed++;}});
  await started.promise;ac.abort();const out=await pending;assert.equal(out.cancelled,true);assert.equal(asks,4);assert.equal(analyzed,0);
  assert.equal((await context.store.read()).rounds.flatMap(r=>r.samples).every(s=>s.state==='cancelled'),true);
}
// Resume only pending samples, retaining already scored rounds and completed answers.
{
  const context=await setup(2);context.run.rounds[0].samples.forEach((s,i)=>Object.assign(s,{state:'done',text:'1:'+i}));context.run.rounds[0].analysis={results:[],used_outputs:3};
  Object.assign(context.run.rounds[1].samples[0],{state:'done',text:'2:0'});await context.store.write(context.run);const asks=[],analyses=[];
  const out=await runFingerprintRun({...context,concurrency:9,tries:1,ask:async({round,index})=>{asks.push(round+':'+index);return answer(round,index);},analyze:(outputs,round)=>{analyses.push(round.index);return {results:[],used_outputs:outputs.length};}});
  assert.deepEqual(asks,['2:1','2:2']);assert.deepEqual(analyses,[2]);assert.equal(out.analyses.length,2);
}
console.log('cross-round global scheduling ok');