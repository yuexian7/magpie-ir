import assert from "node:assert/strict";
import { make } from "../routing-core.mjs";
import { BILLING, FILTER, BUILTIN } from "../lib/schemes.mjs";

const H = 3_600_000, D = 86_400_000, now = Date.now();
const step = (billing = "any", account = "any", filter = "any", sort = "order") => ({ billing, account, filter, sort });
const strategy = (pools, steps) => make({
  providers: {}, pools, schemes: [{ slug: "s", name: "测试", enabled: true, steps }],
}).s;

assert.equal(BILLING.freeAndFreePlan.name, "免费+免费套餐");
assert.equal(BILLING.freePlanAndPlan.name, "免费套餐+订阅套餐");
for (const key of ["expiring", "expiring24h", "expiring3d", "expiring7d"]) assert.match(FILTER[key].name, /包括免费/);
assert.equal(BUILTIN.steps.length, 6);

// 规则 1：组合计费只匹配它列出的两种 type。
{
  const infos = {
    a: { type: "free", account: "a" },
    b: { type: "freePlan", account: "b", expireAt: now + H, expireLeft: 1 },
    c: { type: "plan", account: "c", expireAt: now + H, expireLeft: 1 },
  };
  const run = strategy({ g: infos }, [step("freeAndFreePlan"), step()]);
  assert.deepEqual(run("g", [{ key: "a" }, { key: "b" }, { key: "c" }]), [0, 1, 2]);
  const run2 = strategy({ g: infos }, [step("freePlanAndPlan"), step()]);
  assert.deepEqual(run2("g", [{ key: "a" }, { key: "b" }, { key: "c" }]), [1, 2, 0]);
}

// 规则 4：五个指标并列时，先最快到期/重置；没有到期或免费的最后。
{
  const infos = {
    a: { type: "paid", account: "a", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100, expireAt: now + H, expireLeft: 1 },
    b: { type: "paid", account: "b", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100 },
    c: { type: "paid", account: "c", price: 0.1, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 100, perUnit: 100, expireAt: now + 2 * H, expireLeft: 1 },
  };
  const seats = [{ key: "a" }, { key: "b" }, { key: "c" }];
  for (const sort of ["pricey", "cheap", "smartest", "speed", "durable"]) {
    assert.deepEqual(strategy({ g: infos }, [step("any", "any", "any", sort)])("g", seats), [0, 2, 1], sort);
  }
  // 免费即使上游给了最早的 expireAt，也视为不过期，排在付费到期模型之后。
  const freeFirst = {
    a: { type: "free", account: "a", price: 0, expireAt: now + 1000, expireLeft: 5 },
    b: { type: "paid", account: "b", price: 0, expireAt: now + H, expireLeft: 1 },
  };
  assert.deepEqual(strategy({ g: freeFirst }, [step("any", "any", "any", "soonest")])("g", [{ key: "a" }, { key: "b" }]), [1, 0]);
}

// 规则 3：四条额度筛选都包括免费；免费没有到期时间也匹配。
{
  for (const filter of ["expiring", "expiring24h", "expiring3d", "expiring7d"]) {
    const infos = {
      a: { type: "free", account: "a" },
      b: { type: "paid", account: "b", expireAt: now + 30 * D, expireLeft: 1 },
    };
    const want = filter === "expiring" ? [1, 0] : [0, 1];
    assert.deepEqual(strategy({ g: infos }, [step("any", "any", filter, "soonest")])("g", [{ key: "a" }, { key: "b" }]), want, filter);
  }
}

// 规则 2：价格/能力缺失的模型必须被过滤，而不是从“去掉某档”漏出去。
{
  const infos = {
    a: { type: "paid", account: "a", price: 0.01, intelligence: 80, abilityRanks: { abilityIndex: 20 } },
    b: { type: "paid", account: "b" },
  };
  const pick = (rule) => {
    const fn = strategy({ g: infos }, [step("any", rule, "any", "order")]);
    return fn.explain("g", [{ key: "a" }, { key: "b" }]).rules[0].candidates.slice().sort();
  };
  assert.deepEqual(pick("dropPricey"), [0]);
  assert.deepEqual(pick("dropStrong"), []);
  assert.deepEqual(pick("keepPricey"), []);
  assert.deepEqual(pick("keepWeak"), []);
}

// 各账户只留一个：价格缺失用倍率，能力缺失用发布日期，最后才稳定随机。
{
  const priceInfos = {
    a0: { type: "paid", account: "ax", rate: 5 },
    a1: { type: "paid", account: "ax", rate: 2 },
    a2: { type: "paid", account: "ay" },
    a3: { type: "paid", account: "ay" },
  };
  const priceSeats = ["a0", "a1", "a2", "a3"].map((k) => ({ key: k }));
  const price = strategy({ g: priceInfos }, [step("any", "accountPriciest")]);
  const priceOut = price.explain("g", priceSeats).rules[0].selected;
  assert.equal(priceOut.length, 2);
  assert.deepEqual(priceOut.map((i) => priceSeats[i].key).sort(), ["a0", "a2"]);

  const abilityInfos = {
    b0: { type: "paid", account: "bx", releasedAt: 1000 },
    b1: { type: "paid", account: "bx", releasedAt: 2000 },
    b2: { type: "paid", account: "by", intelligence: 80, abilityRanks: { abilityIndex: 20 } },
    b3: { type: "paid", account: "by", intelligence: 90, abilityRanks: { abilityIndex: 10 } },
  };
  const abilitySeats = ["b0", "b1", "b2", "b3"].map((k) => ({ key: k }));
  const ability = strategy({ g: abilityInfos }, [step("any", "accountSmartest")]);
  const abilityOut = ability.explain("g", abilitySeats).rules[0].selected;
  assert.equal(abilityOut.length, 2);
  assert.deepEqual(abilityOut.map((i) => abilitySeats[i].key).sort(), ["b1", "b3"]);
}

console.log("routing v0.8.0 ok");
