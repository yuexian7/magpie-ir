// Real bridge HTTP + real DSH client/engine + gateway hook; only synthetic upstream.
// This is a two-project acceptance test. Without the companion checkout it skips
// loudly instead of failing a standalone IR clone.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createBridgeService} from '../lib/bridge-service.mjs';
import {createBridgeRuntime} from '../lib/bridge-runtime.mjs';
import {createBridgeResponse} from '../lib/bridge-response.mjs';
import {testBridge, bridgeStatus} from '../lib/bridge-host.mjs';
const candidates=[process.env.IR_TEST_DSH,'D:/WorkSpace/DSH插件/dsh-ir-connect','D:/WorkSpace/DSH插件/dsh-upstream-auto-continue'].filter(Boolean);
const dsh=candidates.find(p=>existsSync(join(p,'lib','bridge.js')) && existsSync(join(p,'test','helpers','harness.js'))) || candidates[0];
if(!existsSync(join(dsh,'lib','bridge.js')) || !existsSync(join(dsh,'test','helpers','harness.js'))){
  console.log('SKIP cross-project acceptance: companion DSH checkout not found; set IR_TEST_DSH to run it');
  process.exit(0);
}
const {BridgeClient,discoverBridge,validateReceipt,validateAck}=await import(pathToFileURL(join(dsh,'lib/bridge.js')));
const {harness,beginTurn,dispatch,failTurn}=await import(pathToFileURL(join(dsh,'test/helpers/harness.js')));
const root=await mkdtemp(join(tmpdir(),'ir-cross-')),cfg=join(root,'cfg');await mkdir(cfg);await mkdir(join(root,'page'));
const group={id:'g',name:'g',routing:'order',affinity:'off',members:['p/bad','p/good'],placed:['p/bad','p/good'],match:[]};
const doc={providers:[{id:'p',chat:'http://127.0.0.1:9999',models:['bad','good']}],groups:[group]};
const data={rows:[{providerId:'p',models:[{id:'bad'},{id:'good'}]}],currentGroups:[group],previewGroups:[{id:'g',routing:'order',models:[{placed:'p/bad',provider:'p',model:'bad'},{placed:'p/good',provider:'p',model:'good'}]}],routingData:{modelInfo:{'p|bad':{model:'bad',type:'paid',intelligence:90},'p|good':{model:'good',type:'paid',intelligence:60}}}};
const saveData=()=>writeFile(join(root,'page','data.js'),'window.__IR_DATA__ = '+JSON.stringify(data)+';');
await writeFile(join(cfg,'providers.json'),JSON.stringify(doc));await saveData();
await writeFile(join(root,'.ir-bridge-state.json'),JSON.stringify({configDir:cfg,settings:{messageGuard:true,upstreamGuard:true},terminalKeywords:[]}));
const before=await readFile(join(cfg,'providers.json'),'utf8');let seen=[];
const hook=createBridgeResponse({enabled:true,keywords:['API不可调用'],messageEnabled:true});
const gateway=createServer(async(req,res)=>{
 if(req.url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:['group/g','p/bad','p/good'].map(id=>({id}))}));return;}
 const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks));
 seen.push({model:body.model,auth:req.headers.authorization,privateHeader:req.headers['x-ir-bridge-token']});
 const ctx={state:{},provider:{id:'p',model:body.model==='p/good'?'good':'bad'},status:body.model==='p/good'?200:502};
 hook.onRequest(body,ctx);assert.equal(body.metadata?.__irBridge,undefined);hook.onProvider(body,ctx);
 const reply=ctx.status===200?{choices:[{message:{content:'ok'},finish_reason:'stop'}]}:{error:{message:'quota exceeded'}};
 hook.onResponse(reply,ctx);res.writeHead(ctx.status,{'content-type':'application/json'});res.end(JSON.stringify(reply));
});await new Promise(r=>gateway.listen(0,'127.0.0.1',r));
const service=createBridgeService({pluginDir:root,port:0,magpieUrl:'http://127.0.0.1:'+gateway.address().port,...createBridgeRuntime(root)});await service.start();
try {
 const conn=await discoverBridge(root);const client=new BridgeClient(conn);await client.heartbeat();await client.heartbeat();
 assert.equal((await client.health()).roundtrip,true);
 // The IR host's test needs its own exact challenge to be echoed by the DSH client.
 const h=harness({selection:{provider:'magpie',model:'group/g'}});h.engine.discover=async()=>conn;h.engine.clientFactory=()=>client;
 const checking=testBridge({pluginDir:root});const heartbeat=setInterval(()=>void h.engine.connect(),200);
 try{assert.equal((await checking).connected,true);}finally{clearInterval(heartbeat);}
 await h.engine.connect();
 for(const by of ['magpie-ir','dsh-ir-connect']) {
   if(by==='dsh-ir-connect') assert.equal(await h.engine.connect(true),true);
   const ir=await bridgeStatus({pluginDir:root}), dshStatus=h.engine.status();
   assert.equal(ir.connected,true);assert.deepEqual(dshStatus.lamps,{dshToIr:'green',irToDsh:'green'});
   assert.equal(ir.linkTest.from,by);assert.equal(ir.linkTest.phase,'verified');
   assert.deepEqual(dshStatus.linkTest,ir.linkTest,'both sides must show the same explicit test, time and result');
   assert.equal(h.sent.length,0,'connectivity tests cannot send a message');
 }
 const a=beginTurn(h);const issued=await dispatch(h,{model:'group/g',baseURL:conn.providerBaseURL});assert.ok(issued.requestId);
 const send=async(headers,model='group/g')=>{
  const res=await fetch(conn.providerBaseURL+'/chat/completions',{method:'POST',headers:{...Object.fromEntries(headers),'authorization':'Bearer fixture-magpie','content-type':'application/json'},body:JSON.stringify({model,messages:[{role:'user',content:'synthetic'}]})});return {status:res.status,text:await res.text()};
 };
 const original=await send(issued.headers);assert.equal(original.status,502);assert.equal(original.text.includes('__irBridgeReceipt'),false);
 const env=await client.receipt(issued.requestId);assert.equal(validateReceipt(env,{requestId:issued.requestId,sessionId:'s-1'},Date.now()).ok,true);
  await h.engine.connect();
  assert.equal(h.engine.actualModel('s-1')?.provider,'p');assert.equal(h.engine.actualModel('s-1')?.model,'bad','must show real leaf, not requested group/g');
  await failTurn(h,{a});await Promise.allSettled([...h.engine.pending]);assert.equal(h.sent.length,1,h.engine.sessions.get('s-1').state.lastDecision.code);
 assert.equal(h.sent[0].message.content[0].text,'继续');assert.equal(await readFile(join(cfg,'providers.json'),'utf8'),before);
 const ack=(await client.receipt(issued.requestId)).deferred;assert.equal(validateAck({ok:true,...ack},env.receipt,Date.now()).ok,true);assert.deepEqual(ack.ordered,['p/good','p/bad']);
 const message=h.sent[0].message;
 h.emit('session/event',a.session,{type:'turn/start',data:{turn:2}});h.emit('session/event',a.session,{type:'step/start',data:{turn:2,step:1}});
 h.emit('agent/inbox/claimed',{agent:a,message,turn:2});h.emit('agent/assistant-stream',{agent:a,frame:{type:'start',attemptId:'a2',turn:2,step:1,revision:2}});
 const retry=await dispatch(h,{model:'group/g',baseURL:conn.providerBaseURL});assert.equal(retry.headers.get('x-ir-bridge-resume-id'),issued.requestId);
 const recovered=await send(retry.headers);assert.equal(recovered.status,200,recovered.text);assert.equal(seen.at(-1).model,'p/good');assert.equal(seen.at(-1).privateHeader,undefined);assert.equal(seen.at(-1).auth,'Bearer fixture-magpie');
  await h.engine.connect();assert.equal(h.engine.actualModel('s-1')?.model,'good','actual model follows the latest real attempt');
 const duplicate=new Headers(retry.headers);duplicate.set('x-ir-bridge-request-id','b'.repeat(32));assert.equal((await send(duplicate)).status,409);
 await h.engine.dispose();
 // A changed provider snapshot makes a previously acknowledged sequence unusable.
 const requestId='c'.repeat(32);const header=new Headers({'x-ir-bridge-token':conn.token,'x-ir-bridge-session-id':'s-change','x-ir-bridge-request-id':requestId});await send(header);
 const receipt=(await client.receipt(requestId)).receipt;const accepted=await client.defer(receipt);assert.equal(accepted.applied,true);
 doc.groups[0].note='changed after ack';await writeFile(join(cfg,'providers.json'),JSON.stringify(doc));
 header.set('x-ir-bridge-resume-id',requestId);header.set('x-ir-bridge-request-id','d'.repeat(32));assert.equal((await send(header)).status,409);
 console.log('cross-plugin HTTP, real DSH engine, exact terminal receipt, verified sequence, same-session continue, one-shot leaf, config-change refusal OK');
} finally {await service.stop();await new Promise(r=>gateway.close(r));}
