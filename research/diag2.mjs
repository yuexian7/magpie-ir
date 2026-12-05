
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
const cfg = path.join(os.homedir(), ".config", "magpie");
const qh = JSON.parse(fs.readFileSync(path.join(cfg,"quota-history.json"),"utf8"));
const j = JSON.parse(fs.readFileSync("page/data.js","utf8").match(/__IR_DATA__ = (\{[\s\S]*\});/)[1]);

// A) 累计耗额 是否超过供应商自己报的「已消耗」
console.log("=== 累计耗额 vs 供应商报的已消耗 ===");
let over=0;
for (const r of j.rows) {
  if (r.totalSpend==null || r.totalUsed==null) continue;
  if (r.totalSpend > r.totalUsed + 0.01) { over++; console.log("  超出: "+r.providerName.padEnd(24)+" 我算="+r.totalSpend+" 它报="+r.totalUsed); }
}
console.log("  超出条数:", over);

// B) 动态窗口名把历史打碎的程度：按供应商统计「只有1个点的窗口」占比
console.log("\n=== 窗口历史碎片化（名称含余额 → 每次轮询新建窗口）===");
const stat = new Map();
for (const [k,bag] of Object.entries(qh)) {
  const prov = k.split("|")[0];
  let tot=0, single=0, dyn=0;
  for (const [w,arr] of Object.entries(bag)) {
    tot++; const n = Array.isArray(arr)?arr.length:0; if (n<2) single++;
    if (/\d/.test(w) && /剩|余额|left/i.test(w)) dyn++;
  }
  if (tot>=5 && single/tot > 0.5) stat.set(prov,{tot,single,dyn});
}
[...stat.entries()].sort((a,b)=>b[1].tot-a[1].tot).slice(0,10)
  .forEach(([p,v])=>console.log("  "+p.padEnd(20)+" 窗口="+String(v.tot).padStart(4)+" 仅1点="+String(v.single).padStart(4)+" 名称含余额="+v.dyn));
