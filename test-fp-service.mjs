// Offline cold-process acceptance. The real worker loads a synthetic local SDK
// bank and calls only a fake loopback gateway. There is no browser API server.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import vm from 'node:vm';
import {managePageFingerprint,mutateHistory} from './lib/fp-host.mjs';
import {dir,prepare,finish,harvest,localGateway} from './lib/fp-mailbox.mjs';
import {runPageWorker} from './lib/fp-service.mjs';
import {fakeGateway,tempRoot,request,until,sleep,history,json} from './research/fp-test-support.mjs';
const gw=await fakeGateway({hold:true}), root=tempRoot();
let active=request(1790000000123);
const tick=()=>managePageFingerprint({root,request:active,gateway:gw.url});
try {
 assert.equal(await managePageFingerprint({root,gateway:gw.url}),null);
 assert.equal(gw.seen.accounts,0);assert.equal(gw.seen.chats,0);
 const started=await tick();assert.equal(started.phase,'running');
 await until('one serial pinned request',()=>gw.seen.chats===1);
 const s=json(join(dir(root,active.token),'status.json'));
 assert.equal(s.dialogue.length,1);assert.equal(s.dialogue.every(d=>d.question.length>50&&d.state==='running'),true);
 // repeated host reload/polls are idempotent, not extra gateway samples.
 await Promise.all([tick(),tick(),tick()]);assert.equal(gw.seen.chats,1);
 assert.deepEqual(gw.seen.pins,['fixture-pin-0']);
 assert.equal(gw.seen.auth.every(x=>x==='Bearer magpie-deepseek-chat'),true);
 assert.equal(gw.seen.ordinary,0);assert.equal(gw.seen.pages,1);
 const cancel=await managePageFingerprint({root,request:active,cancel:{of:active.token},gateway:gw.url});assert.equal(cancel.phase,'cancelled');
 await until('abort closes gateway socket',()=>gw.seen.aborted===1);gw.release();await sleep(150);
 assert.equal((await tick()).phase,'cancelled');assert.equal(history(root).length,0);
 // New generation can start immediately after cancellation without waiting on
 // abandoned response callbacks; late old polling cannot replace new progress.
 active=request(active.token+1);await tick();
 await until('new generation terminal',async()=>['done','error'].includes((await tick())?.phase));
 assert.equal((await tick()).phase,'done');assert.equal(gw.seen.chats,4);assert.equal(history(root).length,1);
 const progress=readFileSync(join(root,'page','fp-progress.js'),'utf8');
 assert.equal(progress.includes('fixture-pin'),false);assert.equal(progress.includes('Bearer'),false);assert.equal(progress.includes('NO_RAW_UPSTREAM_TEXT'),false);assert.equal(progress.includes('sk-offlineSentinel'),false);
 const completed=json(join(dir(root,active.token),'terminal.json'));assert.equal(completed.job.dialogue.length,3);assert.equal(completed.job.dialogue.every(d=>d.answer.length>300&&d.state==='done'),true);
 const latest=active.token;
 await managePageFingerprint({root,request:request(latest-1),gateway:gw.url});
 assert.equal(readFileSync(join(root,'page','fp-progress.js'),'utf8'),progress);
 // Deleted completed result stays deleted: terminal harvesting is receipted.
 await mutateHistory(root,()=>[]);await Promise.all([tick(),tick()]);assert.equal(history(root).length,0);
 console.log('ok cold worker pinned SSE, dialogue, real cancel, late discard, immediate retest, no replay or credentials');
 // Pure browser adapter executes no network/navigation and tolerates unavailable
 // progress while preserving token identity; text is rendered by textContent.
 const context={window:{},Date,Number,Object,Error,document:{createElement:()=>({append(){},textContent:''})}};
 vm.runInNewContext(readFileSync('page/fp-launch.js','utf8'),context);
 let saved;await context.window.IRFingerprintPage.launch({request:active,setOptions:r=>saved=r});assert.equal(saved.intent,'sample-v1');
 assert.equal(await context.window.IRFingerprintPage.progress(latest,async()=>{throw new Error('not yet');}),null);
 context.window.__IR_FP_PROGRESS__={token:latest-1};assert.equal(await context.window.IRFingerprintPage.progress(latest,async()=>{}),null);
 context.window.__IR_FP_PROGRESS__={token:latest};assert.equal((await context.window.IRFingerprintPage.progress(latest,async()=>{})).token,latest);
 context.window.IRFingerprintPage.cancel(latest);assert.equal(await context.window.IRFingerprintPage.progress(latest,async()=>{}),null);
 console.log('ok static page adapter uses only options and same-token scripts');
 // Concurrent terminal harvests and user edits all use the same root lock.
 const other=tempRoot();prepare(other,1);prepare(other,2);
 finish(other,{token:1,phase:'done'},{at:1,prediction:'one'});finish(other,{token:2,phase:'done'},{at:2,prediction:'two'});
 await Promise.all([harvest(other,1),harvest(other,2),harvest(other,1),harvest(other,2)]);
 assert.deepEqual(history(other).map(r=>r.requestToken).sort(),[1,2]);
 await Promise.all([mutateHistory(other,rs=>rs.filter(r=>r.requestToken!==1)),harvest(other,1)]);
 assert.deepEqual(history(other).map(r=>r.requestToken),[2]);
 console.log('ok concurrent history harvest/deletion stays exactly once');
 // The previous host could die after the canonical history rename and before
 // releasing its lock/receipt. A clear must win and the old record stay gone.
 const interrupted=tempRoot();prepare(interrupted,17);const dead=spawnSync(process.execPath,['-e','process.exit(0)']);assert.equal(dead.status,0);
 const ib=join(interrupted,'.ir-fp-mailbox');writeFileSync(join(ib,'history.lock'),JSON.stringify({pid:dead.pid,id:randomUUID()}));
 finish(interrupted,{token:17,phase:'done'},{at:17,prediction:'completed'});
 writeFileSync(join(interrupted,'.ir-fingerprints.json'),JSON.stringify({v:1,records:[{at:17,requestToken:17}],receipt:17}));
 await mutateHistory(interrupted,()=>[]);await harvest(interrupted,17);assert.equal(history(interrupted).length,0);
 writeFileSync(join(interrupted,'.ir-fingerprints.json'),'{damaged');await assert.rejects(()=>mutateHistory(interrupted,()=>[]),/保留原文件/);assert.equal(readFileSync(join(interrupted,'.ir-fingerprints.json'),'utf8'),'{damaged');
 console.log('ok dead host lock recovers, committed receipt survives clear; corrupt history preserved');
 // No reference-loader test option exists in real dispatcher. Dependency
 // injection below tests bank cancellation with the same worker implementation.
 const bankRoot=tempRoot();const token=123;
 const {putOnce}=await import('./lib/fp-mailbox.mjs');prepare(bankRoot,token);putOnce(join(dir(bankRoot,token),'request.json'),{target:request(token),gateway:gw.url,at:Date.now()});
 let release;const barrier=new Promise(r=>release=r);
 const worker=runPageWorker({root:bankRoot,token,preflight:async()=>({ok:true,pin:'fixture-pin-0',model:'p/m',account:'a'}),detectorLoader:()=>barrier});
 await until('bank phase',()=>json(join(dir(bankRoot,token),'status.json'))?.stage==='bank');finish(bankRoot,{token,phase:'cancelled'});await worker;
 release({detector:{analyze(){throw new Error('must not score');}}});await sleep(25);assert.equal(json(join(dir(bankRoot,token),'terminal.json')).job.phase,'cancelled');
 console.log('ok bank cancellation returns before uncooperative loader and ignores late completion');
 // Deterministic ranking with the real preflight/SSE/SDK run and record path;
 // only the reference detector is substituted (never a production option).
 const scoreRoot=tempRoot(),sid=701;prepare(scoreRoot,sid);putOnce(join(dir(scoreRoot,sid),'request.json'),{target:request(sid),gateway:gw.url,at:Date.now()});
 let compared=0;
 await runPageWorker({root:scoreRoot,token:sid,detectorLoader:async()=>({builtAt:'fixture-bank',detector:{analyze(outputs){compared+=outputs.length;return {decision:'scored',used_outputs:outputs.length,results:[{model:'reference-x',display_name:'Reference X',score:0.91}]};}}})});
 await harvest(scoreRoot,sid);const [scored]=history(scoreRoot);assert.equal(compared,3);assert.equal(scored.decision,'scored');assert.equal(scored.prediction,'reference-x');assert.equal(scored.bankAt,'fixture-bank');assert.equal(scored.samples.length,3);assert.equal(scored.account,'a');
 console.log('ok real three gateway SSE outputs drive detector, ranking and selected-account history');
 for(const bad of ['https://api.example.com','http://user:pass@127.0.0.1','http://127.0.0.1/?key=1','http://10.0.0.1','http://127.0.0.1/api'])assert.throws(()=>localGateway(bad));
 console.log('ok gateway boundary refuses remote origins, credentials and arbitrary paths');
}finally{
 await managePageFingerprint({root,request:active,cancel:{of:active.token},gateway:gw.url});await gw.close();
}
