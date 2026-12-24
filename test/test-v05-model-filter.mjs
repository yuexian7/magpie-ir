// 规则 2「模型筛选」：运行时策略与页面预览必须对价格档 / 能力档给出同样的结论。
import { make, markGuardHit, markModelAvoid, modelAvoidUntil, avoidUntil } from "../routing-core.mjs";
import { MODEL_FILTER, RULE_COLUMNS } from "../lib/schemes.mjs";

let pass = 0, fail = 0;
const ok = (n, v) => { if (v) pass++; else { fail++; console.log("FAIL", n); } };
const eq = (n, g, w) => { const same = JSON.stringify(g) === JSON.stringify(w); if (same) pass++; else { fail++; console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w)); } };

eq("规则 2 改名", RULE_COLUMNS.find((c) => c.key === "account").label, "模型筛选（规则 2）");
eq("选项顺序", Object.keys(MODEL_FILTER), [
  "any", "dropPricey", "keepPricey", "dropMidPrice", "keepMidPrice", "dropCheap", "keepCheap",
  "dropStrong", "keepStrong", "dropMidAbility", "keepMidAbility", "dropWeak", "keepWeak",
  "accountPriciest", "accountSmartest",
]);
ok("不含「账户取舍」旧文案", !Object.values(MODEL_FILTER).some((o) => /账户取舍/.test(o.name)));
eq("accountPriciest 名称", MODEL_FILTER.accountPriciest.name, "各账户只留最贵的模型");
eq("accountSmartest 名称", MODEL_FILTER.accountSmartest.name, "各账户只留最强的模型");

// 序号：0 便宜且强、1 中等、2 昂贵且弱、3 完全没有价格和能力数据。
const infos = {
  m0: { type: "freePlan", price: 0.01, intelligence: 80, abilityRanks: { abilityIndex: 15 } },
  m1: { type: "freePlan", price: 0.1, intelligence: 75, abilityRanks: { abilityIndex: 16 } },
  m2: { type: "freePlan", price: 0.6, intelligence: 50, abilityRanks: { abilityIndex: 41 } },
  m3: { type: "freePlan" },
};
const keys = ["m0", "m1", "m2", "m3"];
const seats = keys.map((k) => ({ key: k, provider: "p", model: k, account: k }));
const pools = { p: {} };
for (const k of keys) pools.p[k] = infos[k];
const base = { pools, providers: {}, modelInfo: {}, avoid: {}, seats: {} };

// 用「最便宜」排序，规则 2 过滤后第一个被选中的模型即可暴露过滤结果。
const pick = (account) => {
  const strategies = make({ ...base, schemes: [{ id: "s", slug: "sf", name: "筛选测试", enabled: true, steps: [{ billing: "any", account, filter: "any", sort: "cheap" }] }] });
  const fn = strategies.sf;
  const seq = fn("p", seats);
  const explained = fn.explain("p", seats);
  return { seq, first: seq[0], candidates: explained.rules[0] ? explained.rules[0].candidates.slice().sort() : [] };
};
const cands = (rule) => pick(rule).candidates;

eq("不限制保留全部", cands("any"), [0, 1, 2, 3]);
// 缺价格/能力的 m3 必须被所有价格/能力规则过滤，不能因为“不属于这一档”留下。
eq("去掉贵模型", cands("dropPricey"), [0, 1]);
eq("只留贵模型", cands("keepPricey"), [2]);
eq("去掉中等价格模型", cands("dropMidPrice"), [0, 2]);
eq("只留中等价格模型", cands("keepMidPrice"), [1]);
eq("去掉便宜模型", cands("dropCheap"), [1, 2]);
eq("只留便宜模型（缺价格不算便宜）", cands("keepCheap"), [0]);
eq("去掉强模型", cands("dropStrong"), [1, 2]);
eq("只留强模型", cands("keepStrong"), [0]);
eq("去掉中等能力模型", cands("dropMidAbility"), [0, 2]);
eq("只留中等能力模型", cands("keepMidAbility"), [1]);
eq("只留弱模型", cands("keepWeak"), [2]);
eq("缺数据仍进入最终兜底顺序", pick("keepPricey").seq.includes(3), true);
eq("只留贵模型时最贵就是第一个", pick("keepPricey").first, 2);
eq("去掉贵模型时最便宜仍在最前", pick("dropPricey").first, 0);

// 规则 2「各账户只留」：同一账户只出一个代表（最贵 / 最强），其余模型不在
// 本规则出现，但不会被丢弃，仍进入后面的优先级和最终兜底。
// acctA：a0 便宜弱、a1 贵弱；acctB：a2 便宜强、a3 中等偏强。
const acctKeys = ["a0", "a1", "a2", "a3"];
const acctInfos = {
  a0: { type: "paid", price: 0.1, intelligence: 50, abilityRanks: { abilityIndex: 41 } },
  a1: { type: "paid", price: 0.9, intelligence: 50, abilityRanks: { abilityIndex: 41 } },
  a2: { type: "paid", price: 0.2, intelligence: 90, abilityRanks: { abilityIndex: 1 } },
  a3: { type: "paid", price: 0.7, intelligence: 40, abilityRanks: { abilityIndex: 42 } },
};
const acctOfSeat = { a0: "acctA", a1: "acctA", a2: "acctB", a3: "acctB" };
const acctSeats = acctKeys.map((k) => ({ key: k, provider: "p", model: k, account: acctOfSeat[k] }));
const acctPools = { p: {} };
for (const k of acctKeys) acctPools.p[k] = acctInfos[k];
const acctPick = (rule) => {
  const strategies = make({ pools: acctPools, providers: {}, modelInfo: {}, avoid: {}, seats: {},
    schemes: [{ id: "s", slug: "sa", name: "账户测试", enabled: true, steps: [{ billing: "any", account: rule, filter: "any", sort: "order" }] }] });
  const explained = strategies.sa.explain("p", acctSeats);
  return { seq: strategies.sa("p", acctSeats), candidates: explained.rules[0].candidates.slice(), selected: explained.rules[0].selected.slice() };
};
eq("各账户只留最贵：规则候选只剩每账户最贵代表", acctPick("accountPriciest").candidates, [1, 3]);
eq("各账户只留最贵：代表在前、其余兜底", acctPick("accountPriciest").seq, [1, 3, 0, 2]);
eq("各账户只留最强：规则候选只剩每账户最强代表", acctPick("accountSmartest").candidates, [0, 2]);
eq("各账户只留最强：能力并列按原顺序", acctPick("accountSmartest").seq, [0, 2, 1, 3]);
ok("账户筛选不丢模型", acctPick("accountPriciest").seq.slice().sort().join() === "0,1,2,3");
// accountCheapest 旧词汇仍可用（不在页面选项里，但运行时兼容）。
eq("accountCheapest 旧值仍按最便宜去重", acctPick("accountCheapest").candidates, [0, 2]);

// 模型级避让：只把命中的那个模型排到队尾，同供应商其它模型不受影响。
const qseats = keys.map((k) => ({ key: k, provider: "q", model: k, account: k }));
const qpick = () => make({ pools: { q: pools.p }, providers: {}, modelInfo: {}, avoid: {}, seats: {},
  schemes: [{ id: "s", slug: "sq", name: "避让测试", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] }] }).sq("q", qseats);
markModelAvoid("q", "m1", 60000);
ok("被标记的模型有避让到期时间", modelAvoidUntil("q", "m1") > Date.now());
ok("其它模型不受影响", modelAvoidUntil("q", "m0") === 0);
const avoided = qpick();
eq("被避让模型排到队尾", avoided[avoided.length - 1], 1);
eq("避让不丢模型", avoided.slice().sort(), [0, 1, 2, 3]);
eq("同供应商其它模型顺序不变", avoided.slice(0, 3), [0, 2, 3]);
// magpie 真跑时 seat 往往只有供应商，没有模型名：模型信息要从池子里回退。
const barePools = { q: {} };
for (const k of keys) barePools.q[k] = { ...infos[k], model: k };
const bareSeats = keys.map((k) => ({ key: k, provider: "q" }));
const barePick = make({ pools: barePools, providers: {}, modelInfo: {}, avoid: {}, seats: {},
  schemes: [{ id: "s", slug: "sq", name: "避让测试", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] }] }).sq("q", bareSeats);
eq("seat 无模型名时仍按池子模型避让", barePick[barePick.length - 1], 1);

// 上游正文命中且无工具调用：只避让命中的模型，不牵连同供应商其它模型。
markGuardHit("r", "m2", 60000);
ok("关键词命中不牵连整个供应商", avoidUntil("r") === 0);
ok("关键词命中标记具体模型", modelAvoidUntil("r", "m2") > Date.now());

console.log("pass:", pass, "fail:", fail);
if (fail) process.exit(1);
