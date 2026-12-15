// Offline acceptance: real isolated Chromium + real default chat transport,
// fake same-origin built-in page and Anthropic SSE. No Magpie paid requests.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createChatTransport,discoverChromium,CHAT_MESSAGES} from './lib/fp-chat.mjs';
import {runPageWorker} from './lib/fp-service.mjs';
import {prepare,putOnce,dir,harvest} from './lib/fp-mailbox.mjs';
import {fakeGateway,tempRoot,request,history,json,until} from './research/fp-test-support.mjs';
assert.equal(typeof WebSocket,'function','test needs native Node WebSocket');
console.log('browser discovered: '+discoverChromium());
assert.equal(discoverChromium({env:{IR_CHROME:'/fixture/chrome'},exists:p=>p==='/fixture/chrome',platform:'linux'}),'/fixture/chrome');
assert.throws(()=>discoverChromium({env:{},exists:()=>false,platform:'win32'}),/没有找到/);
await assert.rejects(()=>createChatTransport({url:'http://127.0.0.1:3425',model:'p/m',accountPin:'x',WebSocketImpl:null}),/原生 WebSocket/);
await assert.rejects(()=>createChatTransport({url:'http://127.0.0.1:3425',model:'p/m'}),/pin/);
await assert.rejects(()=>createChatTransport({url:'https://remote.invalid',model:'p/m',accountPin:'x'}));
console.log('ok explicit browser/runtime/pin/origin prerequisites fail closed');
async function workerCase(options={},extra={}) {
 const gw=await fakeGateway(options),root=tempRoot('ir-v094-'),token=Date.now();
 prepare(root,token);putOnce(join(dir(root,token),'request.json'),{target:request(token,{rounds:3}),gateway:gw.url,at:Date.now()});
 const analyses=[];
 try {
  await runPageWorker({root,token,detectorLoader:async()=>({builtAt:'fixture-v094',detector:{analyze(outputs){analyses.push(outputs);return {decision:'scored',used_outputs:outputs.length,results:[{model:'bank-reference',score:0.93}]};}}}),...extra});
  await harvest(root,token);return {seen:gw.seen,job:json(join(dir(root,token),'terminal.json')).job,record:history(root)[0],analyses,root};
 }finally{await gw.close();}
}
const success=await workerCase({chunked:true});
assert.equal(success.job.phase,'done');assert.equal(success.seen.chats,9);assert.equal(success.seen.ordinary,0);assert.equal(success.seen.pages,1);
assert.equal(success.seen.explicit,0,'listed model must stay on the dedicated chat endpoint');
assert.equal(success.analyses.length,3);assert.equal(success.analyses.every(a=>a.length===3),true);
assert.equal(success.record.prediction,'bank-reference');assert.equal(success.record.bankAt,'fixture-v094');assert.equal(success.record.samples.length,9);
assert.equal(success.seen.pins.every(p=>p==='fixture-pin-0'),true);assert.equal(success.seen.auth.every(a=>a==='Bearer magpie-deepseek-chat'),true);
assert.equal(success.seen.models.every(m=>m==='p/m'),true);assert.equal(success.seen.cookies.every(c=>c.includes('magpie_chat_model=p%2Fm')),true);
assert.equal(success.seen.origins.every(o=>o?.startsWith('http://127.0.0.1:')),true);
const progress=readFileSync(join(success.root,'page','fp-progress.js'),'utf8');
for(const secret of ['fixture-pin','Bearer','sk-offlineSentinel','NO_RAW_UPSTREAM_TEXT'])assert.equal(progress.includes(secret),false);
console.log('ok default real headless transport loads chat once, 3x3 serial samples, account pin/cookie/key, bank comparison and safe dialogue');
for(const options of [{chatStatus:429},{servedModel:'other/m'},{servedModel:''},{omitStop:true}]) {
 const failed=await workerCase(options);assert.equal(failed.job.phase,'error');assert.equal(failed.seen.chats,1);assert.equal(failed.seen.ordinary,0);assert.equal(failed.analyses.length,0);assert.equal(failed.record.samples.filter(s=>s.attempts===1&&!s.ok).length,1);
 assert.equal(failed.job.requestsDone,1);assert.equal(failed.job.requestsTotal,9);assert.equal(failed.job.failed,1);
 assert.equal(failed.job.failureCode,options.chatStatus?'http':'protocol');
 assert.equal(failed.job.httpStatus,options.chatStatus||null);assert.ok(failed.job.error);
 if(options.chatStatus)assert.ok(failed.job.error);
}
console.log('ok HTTP 429, wrong/absent model and missing message_stop stop at truthful 1/9; safe failure code/status; zero retries or replacement questions');
for(const code of ['http','protocol','model','truncated','timeout','network','Bearer sk-diagnosticSecret']) {
 const failure=await workerCase({}, {ask:async()=>({ok:false,code,httpStatus:'sk-diagnosticSecret',error:'Bearer sk-diagnosticSecret',retryable:true})});
 assert.equal(failure.job.requestsDone,1);assert.equal(failure.job.failed,1);assert.equal(failure.job.failureCode,code.startsWith('Bearer')?'protocol':code);assert.equal(failure.job.httpStatus,null);
 assert.equal(failure.job.rawError,'Bearer sk-diagnosticSecret');assert.equal(failure.seen.chats,0);assert.equal(failure.record.samples.filter(s=>s.attempts===1).length,1);
}
const thrown=await workerCase({}, {ask:async()=>{throw new Error('sk-diagnosticSecret');}});
assert.equal(thrown.job.requestsDone,1);assert.equal(thrown.job.failureCode,'network');assert.equal(JSON.stringify(thrown.job).includes('sk-diagnosticSecret'),false);
console.log('ok whitelist rejects untrusted codes/status/errors; thrown transport fails safely at 1/9');
const mock=await workerCase({}, {ask:async({challenge})=>({ok:true,text:Array.from({length:310},(_,i)=>1+i%355).join(', '),numbers:310,response_model:'p/m',expected_count:challenge.expected_count})});
assert.equal(mock.seen.chats,0);assert.equal(mock.seen.pages,0);assert.equal(mock.job.phase,'done');assert.equal(mock.analyses.length,3);
console.log('ok explicit ask injection stays browser-free without changing production default');
const gw=await fakeGateway({hold:true}),ac=new AbortController();let transport;
try {
 transport=await createChatTransport({url:gw.url,model:'p/m',accountPin:'fixture-pin-0',signal:ac.signal});
 const pending=transport.ask({challenge:{prompt:'synthetic number selection',expected_count:310},signal:ac.signal});
 await until('one dedicated held request',()=>gw.seen.chats===1);ac.abort('cancel');
 const result=await pending;assert.equal(result.ok,false);await transport.close();await until('cancel closes socket',()=>gw.seen.aborted===1);
 assert.equal(gw.seen.chats,1);assert.equal(gw.seen.ordinary,0);
} finally {await transport?.close();await gw.close();}
console.log('ok in-flight cancellation closes isolated browser and stream without another request');
assert.equal(CHAT_MESSAGES,'/deepseek-chat/anthropic/v1/messages');
console.log('ok inspected upstream pin evidence: chatInner clones request headers; selected-model SSE is not independent upstream attestation');
