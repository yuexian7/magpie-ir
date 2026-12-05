
import fs from "node:fs";
const j = JSON.parse(fs.readFileSync("page/data.js","utf8").match(/__IR_DATA__ = (\{[\s\S]*\});/)[1]);
const rows = j.rows || [];
const bad = [];
for (const r of rows) {
  const tag = r.providerName + "/" + String(r.account).slice(0,12);
  // 1) 模型级：耗额 × 每单位 应 ≈ token
  for (const m of r.models) {
    if (m.perUnit == null || !(m.spend > 0) || !(m.tokens > 0)) continue;
    const calc = m.perUnit * m.spend;
    const dev = Math.abs(calc / m.tokens - 1);
    if (dev > 0.02) bad.push([tag, m.id, "反算偏差 " + (dev*100).toFixed(1) + "%", "耗额=" + m.spend + " ×每单位=" + m.perUnit + " =" + Math.round(calc) + " 但token=" + m.tokens]);
  }
  // 2) 行级
  if (r.totalSpend > 0 && r.totalTokens > 0) {
    const rp = r.totalTokens / r.totalSpend;
    const sumM = r.models.reduce((s,m)=>s+(m.spend||0),0);
    if (Math.abs(sumM/r.totalSpend - 1) > 0.02) bad.push([tag, "-", "模型耗额和 ≠ 行耗额", "模型和=" + sumM.toFixed(2) + " 行=" + r.totalSpend]);
    const sumT = r.models.reduce((s,m)=>s+(m.tokens||0),0);
    if (Math.abs(sumT/r.totalTokens - 1) > 0.02) bad.push([tag, "-", "模型token和 ≠ 行token", "模型和=" + sumT + " 行=" + r.totalTokens]);
  }
  // 3) 封顶
  for (const [k, raw] of [["5小时", ["fiveHourLeft","fiveHourRaw"]], ["7天", ["sevenDayLeft","sevenDayRaw"]], ["最快过期", ["expiringLeft","expiringRaw"]]]) {
    const v = r[raw[0]], rv = r[raw[1]];
    if (v != null && r.totalLeft != null && v > r.totalLeft + 0.01) bad.push([tag, "-", k + " 超过总剩余", k + "=" + v + " 总=" + r.totalLeft]);
    if (v != null && rv != null && v > rv + 0.01) bad.push([tag, "-", k + " 超过自身原始值", v + " > " + rv]);
  }
  // 4) 总剩余不应超过总量
  if (r.totalLeft != null && r.totalQuota != null && r.totalLeft > r.totalQuota + 0.01) bad.push([tag,"-","剩余超过总量","剩="+r.totalLeft+" 总="+r.totalQuota]);
  if (r.totalLeft != null && r.totalLeft < -0.01) bad.push([tag,"-","剩余为负",String(r.totalLeft)]);
}
console.log("行数 " + rows.length + "，模型数 " + rows.reduce((s,r)=>s+r.models.length,0));
if (!bad.length) console.log("全部自洽");
else { console.log("问题 " + bad.length + " 条:"); for (const b of bad.slice(0,40)) console.log("  [" + b[0] + "] " + b[1] + " — " + b[2] + "  (" + b[3] + ")"); }
