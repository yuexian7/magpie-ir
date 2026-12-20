// Host lifecycle acceptance for static page intents and private detached worker.
// Pure resume/ownership/retry tests remain in fp-run core suites.
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runPageWorker} from './lib/fp-service.mjs';
import {prepare,dir,putOnce,finish,terminal} from './lib/fp-mailbox.mjs';
import {fakeGateway,tempRoot,request,until,sleep,history,json} from './research/fp-test-support.mjs';
const gw=await fakeGateway({hold:true});const root=tempRoot('ir-v073-mailbox-');const cfg=join(root,'cfg');mkdirSync(cfg);
cpSync('host.js',join(root,'host.js'));cpSync('routing-core.mjs',join(root,'routing-core.mjs'));
for(const f of ['providers.json','quotas.json','quota-history.json','credits-daily.json','settings.json'])writeFileSync(join(cfg,f),JSON.stringify(f==='providers.json'?{providers:[{id:'p',models:['m']}],groups:[]}:{}));
writeFileSync(join(cfg,'plugin-providers.json'),JSON.stringify([{id:'p',name:'P',accounts:[{accountId:'a'}],models:[{id:'m',name:'M',rate:1}]}]));writeFileSync(join(cfg,'usage.jsonl'),'');
let active=request(7100000002),options={disableModelLibrary:true,manualPollMs:20,quotaPollMs:60000,irRefreshAt:0,fingerprintGateway:gw.url,irFingerprint:active,schemes:[],settings:{}};
const save=()=>writeFileSync(join(cfg,'plugins.json'),JSON.stringify({plugins:[{spec:root,options}]}));
const host=(await import(pathToFileURL(join(root,'host.js')).href)).default;
const plugins=[];// 新宿主在 options 写入之后才被 magpie 拉起（留 20ms 让文件时间与实例创建时间可区分）。
const launch=async()=>{save();await sleep(20);const p=host({directory:cfg},options);plugins.push(p);return p;};
const jobs=()=>json(join(root,'.ir-jobs.json'))||{};
try {
 // Bank cancellation must complete without waiting for the loader, and late
 // loader completion cannot open the gateway or publish a result.
 const bankRoot=tempRoot(),token=7100000001;prepare(bankRoot,token);putOnce(join(dir(bankRoot,token),'request.json'),{target:request(token),gateway:gw.url,at:Date.now()});
 let release;const barrier=new Promise(r=>release=r);
 const pending=runPageWorker({root:bankRoot,token,preflight:async()=>({ok:true,pin:'fixture-pin',model:'p/m',account:'a'}),detectorLoader:()=>barrier});
 await until('bank',()=>json(join(dir(bankRoot,token),'status.json'))?.stage==='bank');finish(bankRoot,{token,phase:'cancelled'});await pending;
 release({detector:{analyze(){throw new Error('not called');}}});await sleep(100);assert.equal(gw.seen.chats,0);assert.equal(terminal(bankRoot,token).job.phase,'cancelled');assert.equal(history(bankRoot).length,0);
 console.log('ok bank cancellation has no requests or late history');
 // Real host starts worker once; dispose/reload leaves its existing sockets
 // alive and does not dispatch a second set of potentially billable samples.
  // 旧宿主（先于这次 options 写入创建）在保护窗口内不启动计费工作进程；
  // 写入之后才起来的替换宿主（没有别的活实例）可以立刻接管，不必等满窗口。
  const outgoing=host({directory:cfg},options);save();await sleep(150);
  assert.equal(gw.seen.chats,0);
  assert.equal(json(join(dir(root,active.token),'request.json')),null);
  await outgoing.dispose();
  const restartedAt=Date.now();const first=await launch();await until('one serial request',()=>gw.seen.chats===1,20000);assert.ok(Date.now()-restartedAt<4000,'替换后的新宿主不必等满启动窗口');const pid=json(join(dir(root,active.token),'worker.json')).pid;
 assert.equal(gw.seen.pins.every(p=>p==='fixture-pin-0'),true);await first.dispose();const second=await launch();await sleep(150);
 assert.equal(gw.seen.chats,1);assert.equal(gw.seen.aborted,0);assert.equal(json(join(dir(root,active.token),'worker.json')).pid,pid);
 gw.release();await until('host harvest',()=>jobs().fingerprint?.phase==='done');assert.equal(gw.seen.chats,3);assert.equal(history(root).length,1);assert.equal(history(root)[0].samples.length,3);await until('terminal cursor committed',()=>json(join(root,'.ir-state.json'))?.lastFingerprint===active.token);assert.equal(json(join(root,'.ir-state.json')).lastFingerprint,active.token);
 console.log('ok host restart preserves worker and fixed-account requests without replay');
 // Explicit page cancel token gets relayed by the current host, truly aborts
 // sockets, never publishes a late result, and new token immediately retests.
 gw.hold();active=request(active.token+1);options={...options,irFingerprint:active};save();await until('next serial request',()=>gw.seen.chats===4);
 options={...options,irFingerprintCancel:{token:active.token+1,of:active.token}};save();await until('cancelled job',()=>jobs().fingerprint?.token===active.token&&jobs().fingerprint.phase==='cancelled');await until('upstream aborted',()=>gw.seen.aborted===1);
 gw.release();await sleep(100);assert.equal(history(root).length,1);
 active=request(active.token+1);options={...options,irFingerprint:active};delete options.irFingerprintCancel;save();await until('retest done',()=>jobs().fingerprint?.token===active.token&&jobs().fingerprint.phase==='done');assert.equal(gw.seen.chats,7);assert.equal(history(root).length,2);
 const progress=readFileSync(join(root,'page','fp-progress.js'),'utf8');assert.equal(progress.includes('fixture-pin'),false);assert.equal(progress.includes('NO_RAW_UPSTREAM_TEXT'),false);assert.equal(progress.includes('dialogue'),true);
  await second.dispose();console.log('ok explicit cancellation interrupts upstream; immediate new token retests once');
  // 旧宿主（写入前就在）仍在启动保护窗口里：此时取消，不启动工作进程、不发题。
  active=request(active.token+1);options={...options,irFingerprint:active};delete options.irFingerprintCancel;const cancelling=host({directory:cfg},options);save();await sleep(150);
  options={...options,irFingerprintCancel:{token:active.token+1,of:active.token}};save();await until('cancel pending startup',()=>jobs().fingerprint?.token===active.token&&jobs().fingerprint.phase==='cancelled');
  await sleep(6300);assert.equal(gw.seen.chats,7);
  assert.equal(json(join(dir(root,active.token),'request.json')),null);await cancelling.dispose();
  console.log('ok outgoing host spawns zero workers; pending cancel emits zero questions');
}finally{for(const p of plugins)await p.dispose();const {managePageFingerprint}=await import('./lib/fp-host.mjs');await managePageFingerprint({root,request:active,cancel:{of:active.token},gateway:gw.url});await gw.close();}
console.log('fingerprint static-page lifecycle ok');