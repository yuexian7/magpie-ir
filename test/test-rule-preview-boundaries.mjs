import assert from "node:assert/strict";
import { make } from "../routing-core.mjs";
import { computeRoutePreview } from "../lib/route-preview.mjs";
const now = Date.now(), H = 3600000;
const step = (billing="any", account="any", filter="any", sort="order") => ({billing,account,filter,sort});
const fixture = (infos, steps, avoid={}) => {
 const seats=infos.map((_,i)=>({key:"p"+i,provider:"p"+i,model:"m"+i}));
 const bag=Object.fromEntries(infos.map((x,i)=>["p"+i,x]));
 const fn=make({pools:{g:bag},avoid,schemes:[{slug:"s",enabled:true,steps}]}).s;
 return {seats,fn,explain:()=>fn.explain("g",seats)};
};
// Missing primary metric must never acquire a secondary expiry ordering.
for (const sort of ["soonest","expiringEnduranceMost","expiringEnduranceLeast","totalEnduranceMost","totalEnduranceLeast","pricey","cheap","smartest","speed","durable"]) {
 const missing = [{type:"paid"},{type:"paid",expireAt:now+H,expireLeft:1}];
 if(sort==="soonest") missing[1]={type:"free",expireAt:now+H,expireLeft:1};
 const f=fixture(missing,[step("any","any","any",sort),step()]);
 assert.deepEqual(f.fn("g",f.seats),[0,1],sort+" missing stable");
 assert.deepEqual(f.explain().rules[0].selected,[0,1],sort+" keeps missing in rule");
 const known={type:"paid",expireAt:now+2*H,expireLeft:1,expireTokens:100,totalTokens:100,price:1,intelligence:80,abilityRanks:{abilityIndex:20},ttft:100,perUnit:100};
 const mixed=fixture([missing[0],known,missing[1]],[step("any","any","any",sort)]);
 assert.deepEqual(mixed.fn("g",mixed.seats),[1,0,2],sort+" known first then stable missing");
}
// Free is included by every quota filter, but cannot escape rule 1 or 2.
for(const filter of ["expiring","expiring24h","expiring3d","expiring7d"]) {
 const infos=[{type:"free",intelligence:80,abilityRanks:{abilityIndex:20}},{type:"freePlan",intelligence:80,abilityRanks:{abilityIndex:20},expireAt:now+H,expireLeft:1},{type:"plan",intelligence:80,abilityRanks:{abilityIndex:20},expireAt:now+H,expireLeft:1}];
 for(const [billing,want] of [["any",[1,2,0]],["freePlan",[1]],["freePlanAndPlan",[1,2]],["freeAndFreePlan",[1,0]]]) {
  const f=fixture(infos,[step(billing,"any",filter,"soonest")]);
  assert.deepEqual(f.explain().rules[0].selected,want,filter+" "+billing);
  assert.deepEqual(f.explain().seq,f.fn("g",f.seats));
 }
 const f=fixture(infos,[step("freePlan","keepWeak",filter,"soonest")]);
 assert.deepEqual(f.explain().rules[0].selected,[],filter+" cannot reintroduce filtered models");
}
// Apply columns in 1→2→3→4 order; quota filtering cannot elect another account representative.
{
 const f=fixture([{type:"paid",account:"same",price:9},{type:"paid",account:"same",price:1,expireAt:now+H,expireLeft:1}],[step("paid","accountPriciest","expiring24h","soonest")]);
 assert.deepEqual(f.explain().rules[0].selected,[],"rule 3 cannot replace rule 2 representative");
}
// Actual middleware-shaped seats: no provider/model; pool info supplies representative.
{
 const seats=[{key:"p#key1",account:false,resting:false},{key:"q",account:true,resting:false}];
 const data={pools:{g:{p:{type:"paid",model:"bad",intelligence:90,abilityRanks:{abilityIndex:10}},q:{type:"paid",model:"good",intelligence:80,abilityRanks:{abilityIndex:20}}}},avoid:{"p|bad":now+H},schemes:[{slug:"s",enabled:true,steps:[step("any","any","any","smartest")]}]};
 const fn=make(data).s, ex=fn.explain("g",seats);
 assert.deepEqual(fn("g",seats),[1,0],"model avoidance from representative pool info");
 assert.deepEqual(ex.seq,[1,0]);
 assert.deepEqual(ex.stages[0],{index:0,input:[0,1],billing:[0,1],account:[0,1],filter:[0,1],sort:[0,1],final:[1,0]});
 assert.deepEqual(ex.fallback,[]);
 const accountSeats=[{key:"p@account1",account:true,resting:false},{key:"q@account2",account:true,resting:false}];
 assert.deepEqual(fn("g",accountSeats),[1,0],"account rest key resolves provider and representative model avoidance");
 const providerAvoid=make({...data,avoid:{p:now+H}}).s;
 assert.deepEqual(providerAvoid("g",accountSeats),[1,0],"account rest key provider avoidance");
 const exact=make({...data,pools:{g:{...data.pools.g,"p@account1":{type:"paid",model:"good",intelligence:100,abilityRanks:{abilityIndex:1}}}}}).s;
 assert.deepEqual(exact("g",accountSeats),[0,1],"exact account info takes precedence over provider representative");
 const sameKey=[{key:"p#key1"},{key:"p#key1"},{key:"q"}];
 assert.deepEqual(fn("g",sameKey),[2,0,1],"same-key models cannot be distinguished by middleware API");
}
// Stage lineage only narrows; consumed candidates stay out of following stages.
{
 const f=fixture([{type:"free",intelligence:80,abilityRanks:{abilityIndex:20}},{type:"freePlan",intelligence:80,abilityRanks:{abilityIndex:20},expireAt:now+H,expireLeft:1},{type:"paid",intelligence:40,abilityRanks:{abilityIndex:70}}],[step("freePlan","keepStrong","expiring24h","soonest"),step("free")]);
 const ex=f.explain();
 assert.deepEqual(ex.seq,f.fn("g",f.seats));
 assert.deepEqual(ex.stages[0],{index:0,input:[0,1,2],billing:[1],account:[1],filter:[1],sort:[1],final:[1]});
 assert.deepEqual(ex.stages[1].input,[0,2]);
 assert.deepEqual(ex.fallback,[2]);
 for(const stage of ex.stages) {
  for(const [left,right] of [["input","billing"],["billing","account"],["account","filter"],["filter","sort"]]) assert.ok(stage[right].every(i=>stage[left].includes(i)));
  assert.deepEqual(stage.final,ex.seq.filter(i=>stage.sort.includes(i)));
 }
 const models=Object.fromEntries([{type:"free"},{type:"freePlan",expireAt:now+H,expireLeft:1}].map((x,i)=>["p|m"+i,{...x,model:"m"+i}]));
 const preview=computeRoutePreview({routingData:{modelInfo:models},groups:[{id:"g",placed:["p/m0","p/m1"]}],schemes:[{slug:"s",enabled:true,steps:[step("any","any","expiring24h","soonest")]}],groupId:"g"});
 assert.equal(preview.granularity,"model-simulation");
 assert.deepEqual(preview.stages.s[0].sort,[1,0]);
 assert.deepEqual(preview.stages.s[0].final,preview.orders.s);
 assert.equal(preview.randomized.s,false);
}
console.log("rule-preview boundaries ok");
