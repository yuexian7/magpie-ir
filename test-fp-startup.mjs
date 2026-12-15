// Offline startup diagnostics: no real account or paid model requests.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {runPageWorker} from './lib/fp-service.mjs';
import {createChatTransport} from './lib/fp-chat.mjs';
import {prepare,putOnce,dir} from './lib/fp-mailbox.mjs';
import {tempRoot,request,json,until,fakeGateway} from './research/fp-test-support.mjs';
async function caseWith(options={}) {
  const root=tempRoot('ir-startup-'),token=Date.now();prepare(root,token);
  putOnce(join(dir(root,token),'request.json'),{target:request(token),gateway:'http://127.0.0.1:3425',at:Date.now()});
  await runPageWorker({root,token,preflight:async()=>({ok:true,pin:'private-pin',model:'p/m',account:'a'}),detectorLoader:async()=>({detector:{}}),...options});
  return json(join(dir(root,token),'terminal.json')).job;
}
let created=0;
const preflight=await caseWith({preflight:async()=>({ok:false,error:'magpie 没有提供账号列表接口（/v1/magpie/accounts），无法钉死账号；请升级 magpie 后再测。'}),chatTransport:async()=>{created++;}});
assert.equal(created,0);assert.equal(preflight.stage,'preflight');assert.match(preflight.error,/升级 magpie/);assert.match(preflight.error,/没有发出任何题目/);
const bank=await caseWith({detectorLoader:async()=>{throw new Error('Bearer secret-bank');}});
assert.equal(bank.stage,'bank');assert.match(bank.error,/参考数据读取失败/);assert.equal(JSON.stringify(bank).includes('secret-bank'),false);
for(const startupStage of ['browser','cdp','page','catalog']) {
  const job=await caseWith({chatTransport:async({onProgress})=>{onProgress({startupStage,detail:'safe progress'});const err=new Error('Bearer private-pin');err.startupStage=startupStage;err.httpStatus=503;throw err;}});
  assert.equal(job.stage,'chat');assert.equal(job.startupStage,startupStage);assert.equal(job.failureCode,'startup');assert.equal(job.httpStatus,503);assert.equal(job.requestsDone,0);
  assert.match(job.error,/没有发送题目/);assert.equal(JSON.stringify(job).includes('private-pin'),false);
}
console.log('ok authored preflight diagnostics, separate bank/chat stages, safe startup codes and HTTP status');
const gw=await fakeGateway({hold:true}),ac=new AbortController();let transport;
try {
  const stages=[];const began=Date.now();
  transport=await createChatTransport({url:gw.url,model:'p/m',accountPin:'fixture-pin-0',signal:ac.signal,onProgress:e=>stages.push(e)});
  assert.deepEqual(stages.map(e=>e.startupStage),['browser','cdp','page','catalog','ready']);
  assert.equal(gw.seen.chats,0);assert.equal(stages.every(e=>e.detail.includes('尚未发送题目')||e.startupStage==='ready'),true);
  const pending=transport.ask({challenge:{prompt:'synthetic number selection',expected_count:310},signal:ac.signal});
  await until('one held sample',()=>gw.seen.chats===1);
  const released=Date.now();gw.release();const result=await pending;
  assert.equal(result.ok,true);assert.equal(gw.seen.chats,1);
  assert.ok(Date.now()-released<1500,'completed response should not wait a fixed 2 seconds');
  console.log('ok real isolated startup stages (no POST before ready), serial one-shot response observed quickly; startup '+(released-began)+'ms');
}finally{ac.abort();await transport?.close();await gw.close();}
// Failed/hanging directory reads must stop before any billable POST.
for(const hang of [false,true]) {
  let posts=0,catalogs=0;
  const server=createServer((req,res)=>{
    if(req.method==='POST'){posts++;res.writeHead(500).end();return;}
    if(req.url==='/deepseek-chat/models'){catalogs++;if(!hang)res.writeHead(503).end('Bearer directory-secret');return;}
    if(req.url==='/deepseek-chat/'){res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>magpie chat</title><script src="page.js"></script>');return;}
    res.writeHead(200,{'content-type':'text/javascript'}).end('/* fixture */');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const at=Date.now();
    await assert.rejects(()=>createChatTransport({url:'http://127.0.0.1:'+server.address().port,model:'p/m',accountPin:'private-pin',startupMs:3000}),e=>{
      assert.equal(e.startupStage,'catalog');assert.equal(e.code,'startup');assert.equal(String(e).includes('directory-secret'),false);
      assert.equal(e.httpStatus,hang?undefined:503);return true;
    });
    assert.ok(Date.now()-at<6500,'startup directory read must be bounded');assert.equal(posts,0);assert.equal(catalogs,1);
  } finally {server.closeAllConnections();await new Promise(r=>server.close(r));}
}
console.log('ok actual HTTP 503 and hanging model catalog stop once before POST with safe diagnostics');
const source=readFileSync('lib/fp-chat.mjs','utf8');
assert.ok(source.includes('signal:ac.signal'));assert.ok(source.includes('Math.min(5000,deadline-Date.now())'));
console.log('ok model-directory GET has browser abort and bounded startup budget');