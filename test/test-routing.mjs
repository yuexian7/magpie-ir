import { make } from "../routing-core.mjs";

const HOUR = 3_600_000, DAY = 86_400_000;
const now = Date.now();
let pass = 0, fail = 0;
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "\n  got ", JSON.stringify(got), "\n  want", JSON.stringify(want)); }
}
const step = (billing = "any", account = "any", filter = "any", sort = "order") => ({ billing, account, filter, sort });

// 两个供应商：A 免费且总续航多，B 按量付费但 1 小时后到期。
const DATA = {
  providers: {},
  pools: {
    "group/g1": {
      pa: { type: "free", rate: 0, price: 0, perUnit: null, totalTokens: 5000, expireAt: null, left: 5000 },
      pb: { type: "paid", rate: 1, price: 1, perUnit: 100, totalTokens: 100, expireAt: now + HOUR, expireLeft: 100, expireTokens: 10000, left: 100 },
    },
  },
  schemes: [
    { slug: "t-free", enabled: true, steps: [step("free"), step()] },
    { slug: "t-soon", enabled: true, steps: [step("any", "any", "expiring24h", "soonest"), step()] },
    { slug: "t-total", enabled: true, steps: [step("any", "any", "any", "totalEnduranceMost"), step()] },
    { slug: "t-off", enabled: false, steps: [step()] },
    { slug: "t-paid", enabled: true, steps: [step("paid"), step()] },
    { slug: "t-cheap", enabled: true, steps: [step("any", "any", "any", "cheap"), step()] },
    { slug: "t-pricey", enabled: true, steps: [step("any", "any", "any", "pricey"), step()] },
    { slug: "t-durable", enabled: true, steps: [step("any", "any", "any", "durable"), step()] },
  ],
};
const S = make(DATA);
const entries = [{ key: "pa" }, { key: "pb" }];
const pool = "group/g1";

eq("disabled scheme not registered", Object.keys(S).sort(), ["ircompact", "t-cheap", "t-durable", "t-free", "t-paid", "t-pricey", "t-soon", "t-total"]);
eq("free first", S["t-free"](pool, entries), [0, 1]);
eq("24h soonest", S["t-soon"](pool, entries), [1, 0]);
eq("total endurance most", S["t-total"](pool, entries), [0, 1]);
eq("paid only", S["t-paid"](pool, entries), [1, 0]);
eq("cheap", S["t-cheap"](pool, entries), [0, 1]);
eq("pricey", S["t-pricey"](pool, entries), [1, 0]);
eq("durable keeps known metric first", S["t-durable"](pool, entries), [1, 0]);

for (const key of Object.keys(S)) {
  eq("permutation " + key, S[key](pool, entries).slice().sort((a, b) => a - b), [0, 1]);
}
eq("single entry", S["t-free"](pool, [{ key: "pa" }]), [0]);
eq("empty", S["t-free"](pool, []), []);
eq("unknown pool", S["t-total"](pool, [{ key: "zz" }, { key: "pa" }]).slice().sort((a, b) => a - b), [0, 1]);
eq("peek pool uses the same data", S["t-free"]("\x00peek\x00" + pool, entries), [0, 1]);
eq("key suffix", S["t-free"](pool, [{ key: "pa#k1" }, { key: "pb#k2" }]), [0, 1]);

// 没有指标时跳过当前排序，落到下一条顺序规则。
const noSignal = make({ providers: {}, pools: { "group/g2": { pa: { type: "paid", rate: 0, totalTokens: null, expireAt: null, left: null } } }, schemes: [
  { slug: "t-nosig", enabled: true, steps: [step("any", "any", "any", "totalEnduranceMost"), step()] },
] });
eq("no signal falls through", noSignal["t-nosig"]("group/g2", [{ key: "pa" }]), [0]);

const far = make({ providers: {}, pools: { "group/g3": {
  pa: { type: "paid", rate: 1, totalTokens: 1, expireAt: now + 3 * DAY, expireLeft: 1, left: 1 },
  pb: { type: "paid", rate: 2, totalTokens: 2, expireAt: now + 5 * DAY, expireLeft: 2, left: 2 },
} }, schemes: [
  { slug: "s24", enabled: true, steps: [step("any", "any", "expiring24h", "soonest"), step()] },
  { slug: "s3d", enabled: true, steps: [step("any", "any", "expiring3d", "soonest"), step()] },
  { slug: "sAny", enabled: true, steps: [step("any", "any", "expiring", "soonest"), step()] },
] });
eq("24h skips when all far", far.s24("group/g3", [{ key: "pa" }, { key: "pb" }]), [0, 1]);
eq("3d picks earliest", far.s3d("group/g3", [{ key: "pa" }, { key: "pb" }]), [0, 1]);
eq("any expiry picks earliest", far.sAny("group/g3", [{ key: "pa" }, { key: "pb" }]), [0, 1]);

const billingOnly = make({ providers: {}, pools: { "group/g4": { pa: { type: "free", rate: 0 } } }, schemes: [
  { slug: "onlypaid", enabled: true, steps: [step("paid"), step()] },
] });
eq("main rule skips", billingOnly.onlypaid("group/g4", [{ key: "pa" }]), [0]);

const exhausted = make({ providers: {}, pools: { "group/g5": {
  pa: { type: "paid", expireAt: now + HOUR, expireLeft: 0 },
  pb: { type: "paid", expireAt: now + 2 * HOUR, expireLeft: 50 },
} }, schemes: [{ slug: "q", enabled: true, steps: [step("any", "any", "expiring24h", "soonest")] }] });
eq("exhausted expiry is skipped", exhausted.q("group/g5", [{ key: "pa" }, { key: "pb" }]), [1, 0]);

const many = [0, 1, 2, 3, 4].map((i) => ({ key: "p" + i }));
const manyPool = make({ providers: {}, pools: { "group/g6": {} }, schemes: [{ slug: "m", enabled: true, steps: [step()] }] });
eq("five entries stay complete", manyPool.m("group/g6", many).length, 5);

console.log("\npass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
