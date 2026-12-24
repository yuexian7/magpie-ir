import assert from "node:assert/strict";
import { createBridgeResponse } from "../lib/bridge-response.mjs";
import { receipt, publicConfig } from "../lib/bridge-protocol.mjs";
const id = "a".repeat(32), session = "session-1";
function run(config, events, target = {id:"供应商",model:"模型"}) {
 const g = createBridgeResponse(config), ctx = {state:{},provider:target,status:200};
 const request={model:"group/g",metadata:{test:"kept",__irBridge:{requestId:id,sessionId:session}}};
 assert.equal(g.onRequest(request,ctx),request); assert.equal(request.metadata.__irBridge,undefined); assert.equal(request.metadata.test,"kept");
 g.onProvider(request,ctx);
 let last; for (const e of events) last = g.onEvent(e,ctx) || last;
 return receipt(last);
}
let r=run({enabled:true,keywords:["API不可调用"],messageEnabled:false},[
 {choices:[{delta:{content:"API不"}}]}, {choices:[{delta:{content:"可调用"}}]}, {choices:[{finish_reason:"stop"}]}]);
assert.equal(r.provider,"供应商");assert.equal(r.model,"模型");assert.equal(r.reason,"api不可调用");assert.equal(r.source,"content");assert.equal(r.eligible,true);
r=run({enabled:true,keywords:["API不可调用"],messageEnabled:false},[{choices:[{delta:{content:"API不可调用",tool_calls:[{id:"t"}]}}]},{choices:[{finish_reason:"tool_calls"}]}]);assert.equal(r.eligible,false);
r=run({enabled:false,messageEnabled:false},[{type:"error",error:{message:"bad"}}]);assert.equal(r.eligible,false);
r=run({enabled:false,messageEnabled:true},[{type:"error",error:{message:"quota exceeded"}}]);assert.equal(r.eligible,true);assert.equal(r.source,"message");
r=run({enabled:true,keywords:["API不可调用"],messageEnabled:true},[{choices:[{delta:{content:"normal"}}]},{choices:[{finish_reason:"stop"}]}]);assert.equal(r.eligible,false);
const config=publicConfig({messageGuard:true,upstreamGuard:true});
// magpie 自己会换下一个候选的状态（408/429/5xx）不再进白名单：插件只在
// 「上游 200 包里塞错误」或「magpie 直接把错误交给智能体」时才处理。
assert.deepEqual(config.upstreamMessage.statuses,[400,401,402,403,404,406,409,422]);
assert.ok(config.upstreamMessage.keywords.includes("quota exceeded"));assert.deepEqual(config.upstreamContent.keywords,["API不可调用"]);
assert.equal(publicConfig({upstreamGuard:true}).upstreamMessage.enabled,false);
console.log("bridge-response exact marker, Unicode receipts, terminal eligibility and independent defaults OK");
