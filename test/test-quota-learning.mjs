import assert from "node:assert/strict";
import { emptyQuotaLearning, recordQuotaSnapshot, learnQuotaIntervals, quotaUsageCounters, pruneQuotaLearning } from "../lib/quota-learning.mjs";
import { attribute, usageInWindow, collect, emptyIndex } from "../lib/endurance.mjs";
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
// Real provider readAt changes, not host refreshes, generate new observations.
const reads=emptyQuotaLearning();
const readOne=t+10000,readTwo=t+20000;
const observationIx={version:3,recentFloor:null,untimed:[],all:{"p|a|B":{reqs:3,in:600,out:0,cr:0,cw:0,last:readTwo}},recent:[[readOne,"p|a|B",100,0,0,0],[readOne+5000,"p|a|B",200,0,0,0],[readTwo,"p|a|B",300,0,0,0]]};
const firstRequests=quotaUsageCounters(observationIx,"p","a",readOne);
const nextRequests=quotaUsageCounters(observationIx,"p","a",readTwo);
assert.equal(recordQuotaSnapshot(reads,snapshot(readOne,100,firstRequests,{usageAt:readTwo+1000})),true);
assert.equal(recordQuotaSnapshot(reads,snapshot(readOne,100,firstRequests,{usageAt:readTwo+2000})),false,"same native readAt must not append another sample");
assert.equal(recordQuotaSnapshot(reads,snapshot(readTwo,95,nextRequests,{usageAt:readTwo+3000})),true);
const observed=learnQuotaIntervals(reads);
assert.equal(observed.length,1);assert.equal(observed[0].tokens,500);assert.equal(observed[0].credits,5);assert.equal(observed[0].reqs,2);
// No request credits: interval learning must reach the table spend and measured rate.
ctx.nowMs=readTwo+3000;ctx.quotaLearningSamples=observed;
ctx.ix.days["2026-12-19"]={"p|a|B":{in:600,out:0,cr:0,cw:0,reqs:3,hitReqs:0}};
const intervalOnly=collect(ctx).rows[0].models[0];
assert.equal(intervalOnly.tokens,600,"table consumption is actual request tokens, not invented from credits");
assert.equal(intervalOnly.spend,5,"observed quota decrease enters table spend");
assert.equal(intervalOnly.perUnit,100);assert.equal(intervalOnly.perUnitSource,"measured");
// Direct request credits outrank overlapping interval observations; never add both.
ctx.ix.days["2026-12-19"]={"p|a|B":partial};
const overlap=collect(ctx).rows[0].models[0];
assert.equal(overlap.tokens,10100);assert.equal(overlap.spend,10);assert.equal(overlap.perUnit,10);
// Two active models between quota reads cannot be divided proportionally.
const mixed=emptyQuotaLearning();
recordQuotaSnapshot(mixed,snapshot(readOne,100,{A:usage(0,0,readOne),B:usage(0,0,readOne)}));
recordQuotaSnapshot(mixed,snapshot(readTwo,90,{A:usage(1,100,readTwo),B:usage(1,300,readTwo)}));
assert.equal(learnQuotaIntervals(mixed).length,0,"multi-model balance decrease has no unique attribution");

// 保留月数裁剪：原地删除过旧快照，不改变现有 record/learn 的签名与结果。
{
  const now = Date.parse("2026-12-20T00:00:00Z");
  const pruned = { version: 1, snapshots: [
    { at: now - 100 * 86400000, identity: "old" },
    { at: now - 60 * 86400000, identity: "keep" },
    { at: now - 1000, identity: "new" },
  ] };
  assert.equal(pruneQuotaLearning(pruned, 3, now), 1);
  assert.deepEqual(pruned.snapshots.map(s => s.identity), ["keep", "new"]);
  assert.equal(pruneQuotaLearning(pruned, 3, now), 0);
  assert.equal(pruneQuotaLearning({ version: 1, snapshots: [] }, 3, now), 0);
  assert.equal(pruneQuotaLearning(null, 3, now), 0);
}
console.log("quota snapshot, readAt alignment, table sample and partial-credit learning regression passed");
