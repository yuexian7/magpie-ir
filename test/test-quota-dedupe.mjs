import assert from "node:assert/strict";
import {emptyQuotaLearning,recordQuotaSnapshot,learnQuotaIntervals} from "../lib/quota-learning.mjs";
import {emptyIrQuotaRecord,recordIrQuotaSnapshot,learnIrQuotaSamples} from "../lib/ir-quota-record.mjs";
// 专项回归：额度快照必须去重，否则状态文件被噪声撑爆、5000 条上限把真历史裁掉。
// 实测（2026-12-22）：5000 条里 4718 条是「余额、计数器、额度、周期全都没变」的重复点，
// 只覆盖最近一天；按 6 个月保留的设置形同虚设。
const t=Date.parse("2026-12-22T10:00:00Z");
const usage=(reqs,input,last=t)=>({B:{reqs,in:input,out:0,cr:0,cw:0,last}});
const snap=(at,balance,requests,extra={})=>({provider:"p",account:"a",window:"W",unit:"credits",at,balance,usageAt:at,requests,...extra});

// 一、完全一样的下一拍不写：Δ额度=0，学不出任何区间。
{
  const s=emptyQuotaLearning();
  assert.equal(recordQuotaSnapshot(s,snap(t,100,usage(1,100))),true,"第一条照常记录");
  assert.equal(recordQuotaSnapshot(s,snap(t+40000,100,usage(1,100))),false,"余额与计数器都没变，不写第二份");
  assert.equal(recordQuotaSnapshot(s,snap(t+80000,100,usage(1,100))),false,"再等一拍仍然不写");
  assert.equal(s.snapshots.length,1,"只有真正发生变化的那一拍的快照");
}

// 二、余额变了要写（区间终点），计数器变了也要写（区间归属）。
{
  const s=emptyQuotaLearning();
  recordQuotaSnapshot(s,snap(t,100,usage(0,0)));
  assert.equal(recordQuotaSnapshot(s,snap(t+40000,90,usage(1,100))),true,"余额下降要写");
  assert.equal(recordQuotaSnapshot(s,snap(t+80000,90,usage(2,300))),true,"只有计数器前进也要写");
  assert.equal(recordQuotaSnapshot(s,snap(t+120000,90,usage(2,300))),false,"之后又不动了，不写");
  assert.equal(learnQuotaIntervals(s).length,1,"有变化的快照仍然能学出区间");
}

// 三、dirty（充值/签到）快照绝不能被去重吃掉：它是下一段区间的起点。
{
  const s=emptyQuotaLearning();
  recordQuotaSnapshot(s,snap(t,100,usage(1,100)));
  assert.equal(recordQuotaSnapshot(s,snap(t+40000,100,usage(1,100),{dirty:true})),true,"充值快照必须保留");
  assert.equal(s.snapshots.at(-1).dirty,true);
}

// 四、额度上限或重置周期变了也不能去重：那代表换了一个区间。
{
  const s=emptyQuotaLearning();
  recordQuotaSnapshot(s,snap(t,100,usage(1,100),{total:1000}));
  assert.equal(recordQuotaSnapshot(s,snap(t+40000,100,usage(1,100),{total:2000})),true,"上限变化要写");
  assert.equal(recordQuotaSnapshot(s,snap(t+80000,100,usage(1,100),{total:2000,epoch:"2026-12-31T00:00:00Z"})),true,"重置周期变化要写");
}

// 五、IR 记录也走同一条去重规则，样本不被噪声挤掉。
{
  const ir=emptyIrQuotaRecord();
  recordIrQuotaSnapshot(ir,snap(t,100,usage(1,100)));
  recordIrQuotaSnapshot(ir,snap(t+40000,100,usage(1,100)));
  recordIrQuotaSnapshot(ir,snap(t+80000,90,usage(1,100,t)));
  assert.equal(ir.snapshots.length,2,"IR 记录同样只留有效快照");
  assert.ok(Array.isArray(learnIrQuotaSamples(ir)));
}

// 六、不同账户/额度窗口互不影响。
{
  const s=emptyQuotaLearning();
  recordQuotaSnapshot(s,snap(t,100,usage(1,100)));
  assert.equal(recordQuotaSnapshot(s,{...snap(t+1000,100,usage(1,100)),account:"b"}),true,"换个账户是另一条记录");
  assert.equal(recordQuotaSnapshot(s,{...snap(t+2000,100,usage(1,100)),window:"W2"}),true,"换个额度窗口是另一条记录");
}

// 七、老版本攒下的重复点可以一次性压缩掉：只删完全重复的相邻点，学习结果不变。
{
  const {compactQuotaSnapshots}=await import("../lib/quota-learning.mjs");
  const s=emptyQuotaLearning();
  s.snapshots=[snap(t,100,usage(1,100)),snap(t+40000,100,usage(1,100)),snap(t+80000,100,usage(1,100)),
    snap(t+120000,90,usage(1,100)),snap(t+160000,90,usage(1,100)),snap(t+200000,90,usage(2,300)),
    snap(t+240000,80,usage(2,300),{dirty:true})];
  const before=learnQuotaIntervals(s).length;
  const removed=compactQuotaSnapshots(s);
  assert.equal(removed,3,"三条纯重复点被删掉");
  assert.equal(s.snapshots.length,4);
  assert.equal(s.snapshots.at(-1).dirty,true,"充值快照保留");
  assert.equal(learnQuotaIntervals(s).length,before,"压缩后学习结果不变");
  assert.equal(compactQuotaSnapshots(s),0,"再压一次是幂等的");
}
console.log("quota snapshot dedupe: identical skips, balance/counter/total/epoch changes kept, dirty kept, IR same rule, one-time compaction PASS");