import assert from "node:assert/strict";
import { emptyQuotaLearning, recordQuotaSnapshot, learnQuotaIntervals, quotaUsageCounters } from "./lib/quota-learning.mjs";
import { attribute, usageInWindow, collect, emptyIndex } from "./lib/endurance.mjs";
const t = Date.parse("2026-12-19T12:00:00Z");
const usage = (reqs, tokens, last=t) => ({ reqs, in:tokens, out:0, cr:0, cw:0, last });
const snapshot = (at, balance, requests, extra={}) => ({ provider:"p", account:"a", window:"Total", pool:"w0", unit:"积分", at, usageAt:at, balance, total:100, epoch:"e", requests, ...extra });
const state = emptyQuotaLearning();
assert.equal(recordQuotaSnapshot(state, snapshot(t,100,{ B:usage(0,0) })),true);
assert.equal(recordQuotaSnapshot(state, snapshot(t,90,{ B:usage(1,100) })),false);
assert.equal(recordQuotaSnapshot(state, snapshot(t+1000,90,{ B:usage(1,100,t+1000) })),true);
assert.equal(learnQuotaIntervals(state)[0].tokens,100);
assert.equal(learnQuotaIntervals(state)[0].credits,10);
for (const changes of [{balance:110},{total:200},{epoch:"new"},{dirty:true},{requests:{B:usage(1,100,t+1000),A:usage(1,100,t+1000)}}]) {
  const s=emptyQuotaLearning(); recordQuotaSnapshot(s,snapshot(t,100,{B:usage(0,0)}));
  recordQuotaSnapshot(s,snapshot(t+1000,90,{B:usage(1,100,t+1000)},changes));
  assert.equal(learnQuotaIntervals(s).length,0);
}
assert.equal(recordQuotaSnapshot(emptyQuotaLearning(),snapshot(t,100,{B:usage(1,100,t+1)})),false);
assert.equal(recordQuotaSnapshot(emptyQuotaLearning(),snapshot(t,100,{}, {usageAt:t-1})),false);
const outliers=emptyQuotaLearning();
for(let i=0;i<5;i++) recordQuotaSnapshot(outliers,snapshot(t+i*1000,100-i,{B:usage(i,i===4?10000:i*100,t+i*1000)}));
assert.equal(learnQuotaIntervals(outliers).length,3);
const alignedIx={version:3,recentFloor:null,untimed:[],all:{"p|a|B":{reqs:3,in:250,out:0,cr:0,cw:0,last:t+2000},"p|b|B":{reqs:1,in:999,out:0,cr:0,cw:0,last:t}},"recent":[[t,"p|a|B",50,0,0,0],[t+1000,"p|a|B",100,0,0,0],[t+2000,"p|a|B",100,0,0,0],[t,"p|b|B",999,0,0,0]]};
assert.deepEqual(quotaUsageCounters(alignedIx,"p","a",t+1500),{B:{reqs:2,in:150,out:0,cr:0,cw:0,last:t+1000}});
assert.deepEqual(quotaUsageCounters(alignedIx,"p","a",t),{B:{reqs:1,in:50,out:0,cr:0,cw:0,last:t}});
assert.deepEqual(quotaUsageCounters(alignedIx,"p","b",t),{B:{reqs:1,in:999,out:0,cr:0,cw:0,last:t}});
assert.equal(quotaUsageCounters({...alignedIx,recentFloor:t+2000},"p","a",t+1999),null);
assert.equal(quotaUsageCounters({...alignedIx,recentFloor:t+2000},"p","a",t+2000).B.reqs,3);
assert.equal(quotaUsageCounters({...alignedIx,untimed:["p|a|C"]},"p","a",t+3000),null);
assert.equal(quotaUsageCounters({...alignedIx,recent:[[t+2500,"p|a|B",1,0,0]]},"p","a",t+2000),null);
// Null-counter raw snapshots persist but never bridge learning across the gap.
const raw=emptyQuotaLearning();
assert.equal(recordQuotaSnapshot(raw,snapshot(t,100,null)),true);
assert.equal(raw.snapshots[0].requests,null);
assert.equal(recordQuotaSnapshot(raw,snapshot(t+1000,90,{B:usage(1,100,t+1000)})),true);
assert.equal(learnQuotaIntervals(raw).length,0);
assert.equal(recordQuotaSnapshot(raw,snapshot(t+2000,80,{B:usage(2,200,t+2000)})),true);
assert.equal(learnQuotaIntervals(raw).length,1);
assert.equal(learnQuotaIntervals(raw)[0].credits,10);
assert.equal(recordQuotaSnapshot(emptyQuotaLearning(),snapshot(t,100,undefined)),false);
assert.equal(recordQuotaSnapshot(emptyQuotaLearning(),snapshot(t,100,[])),false);
// Partial credits: two unlike requests, only first 100 tokens paid 10 credits.
const partial={ in:10100,out:0,cr:0,cw:0,reqs:2,credits:10,creditReqs:1,creditIn:100,creditOut:0,creditCr:0,creditCw:0 };
const days=new Map([["2026-12-19",new Map([["B",partial]])]]);
const a=attribute({days,spend:new Map(),inWindow:()=>true}).get("B");
assert.equal(a.tokens,100); assert.equal(a.spend,10); assert.equal(a.reqs,1);
const u=usageInWindow({days,inWindow:()=>true}).get("b");
assert.equal(u.creditIn,100); assert.equal(u.tokens,10100);
const ctx={ nowMs:t+2000, ix:emptyIndex(), providersJson:{providers:[{id:"p",models:["A"]}]},
 pluginProviders:[{id:"p",accounts:[{accountId:"a"}],models:[{id:"A",rate:2},{id:"B",rate:1}]}],
 quota:{"p/a":{quota:{windows:[{name:"Total",balance:90,unit:"积分"}]}}},creditsDaily:{},quotaHistory:{},settings:{},quotaLearningSamples:learnQuotaIntervals(state) };
const model=collect(ctx).rows[0].models[0];
assert.equal(model.perUnit,5); assert.equal(model.perUnitSource,"inferred"); assert.equal(model.spend,0);
ctx.providersJson.providers[0].models=["B"];
assert.equal(collect(ctx).rows[0].models[0].perUnit,10);
// Direct request coverage does not extrapolate credits to the other 10000 tokens.
ctx.quotaLearningSamples=[]; ctx.ix.days["2026-12-19"]={"p|a|B":partial};
const direct=collect(ctx).rows[0].models[0];
assert.equal(direct.perUnit,10); assert.equal(direct.spend,10);
console.log("quota snapshot and partial-credit learning regression passed");
