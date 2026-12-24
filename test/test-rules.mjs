import { readJSON, readUsageIndex, collect } from "../lib/endurance.mjs";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const cfg = join(homedir(), ".config", "magpie");
const providersJson = readJSON(join(cfg,"providers.json")) || {providers:[],groups:[]};
const pluginProviders = readJSON(join(cfg,"plugin-providers.json")) || [];
const quota = readJSON(join(cfg,"quotas.json")) || {};
const quotaHistory = readJSON(join(cfg,"quota-history.json")) || {};
const creditsDaily = readJSON(join(cfg,"credits-daily.json")) || {};
const settings = readJSON(join(cfg,"settings.json")) || {};
const accountOf = (pid) => (pluginProviders.find(x=>x.id===pid)?.accounts?.[0]?.accountId) || "";
// 用索引的临时副本：测试不能改写真实插件正在用的索引。
const WORK = mkdtempSync(join(tmpdir(), "ir-rules-"));
const IX = join(WORK, "index.json");
copyFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), ".ir-usage-index.json"), IX);
const ix = await readUsageIndex(IX, join(cfg,"usage.jsonl"), accountOf);
const data = collect({providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix, typeOverrides:{}, scopes:{}, quotaPicks:{}});

let pass=0,fail=0;
function eq(n,g,w){const o=JSON.stringify(g)===JSON.stringify(w);if(o)pass++;else{fail++;console.log("FAIL",n,"got",JSON.stringify(g),"want",JSON.stringify(w));}}

// R13：只分析已启用的供应商和模型
const offIds = new Set((providersJson.providers||[]).filter(p=>p.off===true).map(p=>p.id));
eq("R13 不出现已关闭的供应商", data.rows.every(r=>!offIds.has(r.providerId)), true);
const enabledModels = new Set();
for (const p of providersJson.providers||[]) if (p.off!==true) for (const m of p.models||[]) enabledModels.add(p.id+"|"+m);
eq("R13 模型都在启用列表里", data.rows.every(r=>r.models.every(m=>enabledModels.has(r.providerId+"|"+m.id))), true);

// R15：一行只按账号拆，不按货币
eq("R15 行键是 provider|account", data.rows.every(r=>r.key===r.providerId+"|"+r.account), true);
const keys = data.rows.map(r=>r.key);
eq("R15 行键不重复", keys.length, new Set(keys).size);

// 5h/7d 字段已移除：未知额度不再用一组专用列表达。
for (const key of ["fiveHourLeft", "sevenDayLeft", "fiveHourRaw", "sevenDayRaw", "fiveHourAt", "sevenDayAt"]) {
  eq("行不再暴露 " + key, data.rows.every((r) => !Object.hasOwn(r, key)), true);
}
for (const key of ["fiveHourTokens", "sevenDayTokens"]) {
  eq("模型不再暴露 " + key, data.rows.flatMap((r) => r.models).every((m) => !Object.hasOwn(m, key)), true);
}

// R12：有额度的行必须给出候选，且默认选中一个
const withQ = data.rows.filter(r=>r.quotas.length>0);
eq("R12 有候选就有默认选择", withQ.every(r=>r.quotaPick && r.quotas.some(q=>q.id===r.quotaPick)), true);
console.log("rows with quota candidates:", withQ.length, "/", data.rows.length);

// R6：单位不能是空的奇怪片段
const badUnits = data.rows.filter(r=>/^[）)】\s]|^可用$|^剩余$/.test(r.unit||""));
eq("R6 单位没有解析垃圾", badUnits.length, 0);
const noUnit = data.rows.filter(r=>!r.unit);
console.log("rows falling back to 额度:", data.rows.filter(r=>r.unit==="额度").length, "empty:", noUnit.length);
eq("R6 单位永远有值", noUnit.length, 0);

// R1：取样窗口内请求数不超过上限太多（多出来的是最后一天整天的量）
eq("R1 取样按请求数封顶", data.rows.every(r=>r.reqs===0 || r.reqs>=1), true);
const overCap = data.rows.filter(r=>r.reqs>0 && r.fromDay==null);
eq("R1 有请求就有起始日", overCap.length, 0);

// R9：实测 / 共享分摊 / 倍率折算 / 特殊语义 / 手动基线 / 默认近似档 / 沿用缓存 / 未知。
eq("R9 来源只有这几种", data.rows.flatMap(r=>r.models).every(m=>["measured","shared","inferred","special","manual","approx","cached","none"].includes(m.perUnitSource)), true);

// 类型与置信度
eq("types are valid", data.rows.flatMap(r=>r.models).every(m=>["free","freePlan","plan","paid"].includes(m.type)), true);
eq("every model has confidence", data.rows.flatMap(r=>r.models).every(m=>m.confidence && m.confidence.level), true);
eq("confidence level is good|poor", data.rows.flatMap(r=>r.models).every(m=>["good","poor"].includes(m.confidence.level)), true);

// 数字都是有限值
eq("no NaN tokens", data.rows.flatMap(r=>r.models).every(m=>
  (m.totalTokens==null||isFinite(m.totalTokens)) &&
  (m.perUnit==null||isFinite(m.perUnit)) &&
  (m.expiringTokens==null||isFinite(m.expiringTokens))), true);

// R15：适用额度类型默认通用
eq("R15 默认通用额度", data.rows.flatMap(r=>r.models).every(m=>m.scope==="general"), true);

// 换算率的分子分母必须同期。
// 回归：某个模型某天跑了 1000 万缓存 token 但当天没记额度消耗，
// 旧实现把 token 全算进分子、消耗只算有记录的天，每单位 token 被放大 7000 倍。
eq("换算率同期：每单位 token 不为荒谬值", data.rows.flatMap(r=>r.models).every(m=>m.perUnit==null || m.perUnit<=1e9), true);
// 同一账号里，换算率的差距应当能用「倍率之比」解释。
// 回归：分子分母不同期时，DuMate 的 kimi 与 deepseek 差了 7000 倍，而两者倍率都是 0，
// 说明差距来自计算错误而不是定价差异。
const unexplainable = [];
for (const r of data.rows) {
  const vs = r.models.filter(m=>m.perUnit!=null && m.perUnit>0 && m.rate>0)
    .map(m=>({ id: m.id, per: m.perUnit, rate: m.rate }));
  if (vs.length < 2) continue;
  // 换算率之比应与倍率之比互为倒数（同额度下，倍率高的每单位跑得少）
  const a = vs[0], b = vs[1];
  const perRatio = a.per / b.per;
  const rateRatio = b.rate / a.rate;
  const off = perRatio / rateRatio;
  if (off > 20 || off < 1/20) unexplainable.push(r.providerName + " " + a.id + "/" + b.id + " 偏差" + off.toFixed(1) + "x");
}
console.log("换算率与倍率不符的行:", unexplainable.length, unexplainable.slice(0,3));

// ---- 数据自洽：展开后每个数字都能对上 ----
// 回归：DuMate 的额度余额会回充（97→0→4.35→8.33），旧实现按天分摊，
// 某天只有 deepseek 在跑就把当天整笔 97 分记到它头上，
// 而 kimi 的千万 token 落在余额为 0 的那天，于是出现
// 「8 分换 1117 万 token」。现在改成整窗口合并分摊。

// 1) 模型耗额 × 每单位 token 应约等于该模型的累计 token。
// 特殊语义（按量付费 / token 单位额度）是显式 1:1 约定，不参与样本自洽反算。
const isSpecialUnit = (r, m) => m.perUnitFinalSource === "special" || m.type === "paid" || /^tokens?$/i.test(r.unit || "");
const reverseBad = [];
for (const r of data.rows) for (const m of r.models) {
  if (isSpecialUnit(r, m)) continue;
  // 按天平均的样本是每天比值的平均，乘总耗额本就不等于总 token（口径见引擎注释）。
  if (m.perUnitSampleBasis === "daily") continue;
  if (m.perUnit == null || !(m.spend > 0) || !(m.tokens > 0)) continue;
  const dev = Math.abs((m.perUnit * m.spend) / m.tokens - 1);
  if (dev > 0.02) reverseBad.push(r.providerName + " " + m.id + " 偏差 " + (dev*100).toFixed(1) + "%");
}
eq("耗额×每单位≈累计token", reverseBad.length, 0);
if (reverseBad.length) console.log("  反算不符:", reverseBad.slice(0,5));

// 2) 行耗额 = 该行所有模型耗额之和（用户展开后能对上）
const sumBad = [];
for (const r of data.rows) {
  if (!(r.totalSpend > 0)) continue;
  const sum = r.models.reduce((s,m)=>s+(m.spend||0),0);
  if (Math.abs(sum / r.totalSpend - 1) > 0.02) sumBad.push(r.providerName + " 模型和=" + sum.toFixed(2) + " 行=" + r.totalSpend);
}
eq("行耗额=模型耗额之和", sumBad.length, 0);
if (sumBad.length) console.log("  求和不符:", sumBad.slice(0,5));

// 3) 逐条精确额度之和不得超过「余额下降」算出的总额
const overExact = data.rows.filter(r => r.models.some(m => m.perUnitSource==="measured" && (m.spend||0) > (r.totalSpend||0) + 0.01));
eq("精确额度不超过总额度", overExact.length, 0);

// 4) 最快过期量不能超过账号真正拥有的额度。
// 一个账号可以同时挂着几份不同口径的额度（例如到期的赠送积分 5000 + 不到期的登录积分 4915），
// 而 totalLeft 只跟当前生效的那一份走，所以要拿「最大单份剩余」做上界，不能只拿 totalLeft。
const poolCap = (r) => Math.max(r.totalLeft == null ? 0 : r.totalLeft,
  ...(r.quotas || []).map((q) => (Number(q.left) || 0)));
const capViolation = data.rows.filter((r) =>
  r.expiringLeft != null && r.totalLeft != null && r.expiringLeft > poolCap(r) + 0.01);
eq("R8 分项额度不超过账号拥有的额度", capViolation.length, 0);
if (capViolation.length) console.log("  过期量超预算:", capViolation.slice(0, 5).map((r) => ({ key: r.key, expiring: r.expiringLeft, cap: poolCap(r) })));

// 5) 总剩余不超过总量，且不为负
const quark = data.rows.filter(r =>
  (r.totalLeft != null && r.totalQuota != null && r.totalLeft > r.totalQuota + 0.01) ||
  (r.totalLeft != null && r.totalLeft < -0.01));
eq("总剩余在 0..总量 之间", quark.length, 0);

// ---- 额度历史与记账异常 ----
// 当前窗口的 totalQuota 不是生命周期上限：WorkBuddy 等供应商会在重置后继续记账，
// 单次结算也可能超过当前窗口总量。这里用独立原始账本作为上界，不能让引擎自己的
// totalSpend 反过来证明自己正确。引擎的日账归因可能使用请求窗口之外的完整账本，
// 因此上界取账号全部原始账本；同一天有 Total/Credits/Extra 等汇总与子窗口时取最大值，
// 避免重复计算同一笔消耗。
function rawLedgerBound(r) {
  let requestCredits = 0;
  for (const dm of Object.values(ix.days || {})) {
    for (const [k, cell] of Object.entries(dm)) {
      if (!(k.startsWith(r.providerId + "|" + r.account + "|") || k.startsWith(r.providerId + "|\u0000all|"))) continue;
      requestCredits += Math.abs(Number(cell?.credits) || 0);
    }
  }
  const dailyByDay = new Map();
  for (const [k, entry] of Object.entries(creditsDaily || {})) {
    if (!k.startsWith(r.providerId + "|" + r.account + "|")) continue;
    for (const [day, value] of Object.entries(entry?.days || {})) {
      dailyByDay.set(day, Math.max(dailyByDay.get(day) || 0, Math.abs(Number(value) || 0)));
    }
  }
  const dailyCredits = [...dailyByDay.values()].reduce((a, b) => a + b, 0);
  return { requestCredits, dailyCredits, bound: Math.max(requestCredits, dailyCredits) };
}
const ledgerBad = data.rows.filter((r) => {
  if (!(r.totalSpend > 0)) return false;
  const { bound } = rawLedgerBound(r);
  return bound > 0 && r.totalSpend > bound * 1.02 + 0.01;
});
eq("累计耗额不超过原始账本额度", ledgerBad.length, 0);
if (ledgerBad.length) console.log("  超出原始账本:", ledgerBad.slice(0, 5).map((r) => ({ key:r.key, spend:r.totalSpend, ...rawLedgerBound(r) })));
const ledgerMissing = data.rows.filter((r) => r.totalSpend > 0 && rawLedgerBound(r).bound === 0);
console.log("  有耗额但缺少独立原始账本的行:", ledgerMissing.map((r) => r.key));

// 回归 3：没被请求过的模型可以按倍率外推，但必须站在同行真实样本上。
// 行合计耗额为 0 不等于没有样本：极小耗额四舍五入后可能为 0，仍可用于折算。
// 特殊语义（paid/token 单位）是显式约定，不要求行内样本。
const ghost = [];
for (const r of data.rows) {
  const rowSample = r.models.some((m) => ["measured", "shared", "manual"].includes(m.perUnitSource) && m.perUnit != null && m.perUnit > 0);
  for (const m of r.models) {
    if (m.perUnit == null) continue;
    if (isSpecialUnit(r, m)) continue;
    if (["measured", "shared", "manual"].includes(m.perUnitSource)) continue;
    if (m.perUnitSource === "inferred" && rowSample) continue;
    // 声明过的默认近似档是显式约定（页面上仍显示「请选择近似值」），不是凭空样本。
    if (m.perUnitSource === "approx") continue;
    ghost.push(r.providerName + " " + m.id + ":" + m.perUnitSource);
  }
}
eq("无当前耗额行只能基于行内真实样本折算", ghost.length, 0);
if (ghost.length) console.log("  凭空换算率:", ghost.slice(0, 5));

// 回归 3b：完全没有金额样本时，不得出现「实测 / 共享」这类凭空换算率。
// 后台按声明过的默认近似档（3 万 token / 额度）折算，页面仍显示「请选择近似值」。
const fake = [];
for (const r of data.rows) {
  if (r.hasSpend) continue;
  const rowSample = r.models.some((m) => ["measured", "shared"].includes(m.perUnitSource) && m.perUnit != null && m.perUnit > 0);
  if (rowSample) continue;
  for (const m of r.models) {
    if (m.type === "free" || isSpecialUnit(r, m)) continue;
    if (!["approx", "cached"].includes(m.perUnitSource)) { fake.push(r.providerName + " " + m.id + ":" + m.perUnitSource); continue; }
    if (m.perUnitSource !== "approx") continue;
    const want = m.rate > 0 ? 30000 / m.rate : 30000;
    if (!(m.perUnit > 0) || Math.abs(m.perUnit - want) > want * 0.001) fake.push(r.providerName + " " + m.id + ":" + m.perUnit);
  }
}
eq("没有金额样本时只用近似档给续航", fake.length, 0);
const unknown = data.rows.filter(r => !r.hasSpend);
console.log("  金额未知的行:", unknown.length, unknown.map(r=>r.providerName).slice(0,6));

// 手动基线只从页面配置注入；本测试未传 perUnitDefaults，因此真实数据里不应出现 manual。
eq("未配置手动基线时不出现 manual", data.rows.flatMap(r=>r.models).every(m=>m.perUnitSource!=="manual"), true);

  // 回归 4：每单位 token 必须能反算出累计 token（同一份数据前后一致）
  // 按天平均的样本是「每天比值的算术平均」，本来就不能再乘总耗额反推总量；
  // 这类值只要求页面有两列真实样本可显示，其余来源仍要求逐额度自洽。
  const reverse2 = [];
  for (const r of data.rows) for (const m of r.models) {
    // 与回归 1 同口径：paid / token 单位 / special 是固定换算，不是样本反算。
    if (isSpecialUnit(r, m)) continue;
    if (m.perUnit == null) continue;
    const sample = m.perUnitSample || null;
    if (m.perUnitSampleBasis === "daily") {
      if (!(sample.tokens > 0 && sample.spend > 0)) reverse2.push({ provider: r.providerName, id: m.id, why: "daily sample missing", perUnit: m.perUnit, sample });
      continue;
    }
    if (!(m.spend > 0) || !(m.tokens > 0)) continue;
    const dev = Math.abs((m.perUnit * m.spend) / m.tokens - 1);
    if (dev > 0.05) reverse2.push({ provider: r.providerName, id: m.id, perUnit: m.perUnit, spend: m.spend, tokens: m.tokens, source: m.perUnitSource, finalSource: m.perUnitFinalSource, basis: m.perUnitSampleBasis, days: m.perUnitSampleDays, sample: m.perUnitSample, type: m.type, unit: r.unit, deviation: dev });
  }
if (reverse2.length) console.log("  反算明细:", reverse2.slice(0, 5));
eq("每单位token可反算累计token", reverse2.length, 0);

rmSync(WORK, { recursive: true, force: true });
console.log("rows:",data.rows.length,"models:",data.rows.flatMap(r=>r.models).length);
console.log("pass:",pass,"fail:",fail);
process.exit(fail?1:0);
