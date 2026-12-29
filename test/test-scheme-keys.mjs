// 方案键名小写化（smart/top/cheap/ircompact）与旧键别名：
//   · routingSource 生成的中间件里旧键都指到小写策略（非枚举）；
//   · 压缩组 routing 写 /ircompact；
//   · routingSource 不把不存在的真键当别名预置。
import assert from "node:assert/strict";
import { routingSource } from "../lib/routing-source.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) pass++; else { fail++; console.log("FAIL", name, extra ?? ""); } };

const base = (aliases = []) => ({
  v: "0", pools: [], providers: [], modelInfo: {},
  guard: { enabled: false, keywords: [], limit: 100 },
  avoid: {}, avoidInfo: {}, aliases, schemes: [],
  compact: { enabled: false, group: "", groupRules: [], groups: {} },
  retry: { enabled: false, windowMs: 300000 }, chatOnly: {}, groupAbilitySources: {},
});

// ── 1) 生成的代码认小写策略，旧键非枚举 ──────────────────────
const src = routingSource(base(["Smart", "endurance", "IRCompact"]));
ok("emitted code uses lowercase smart", src.includes("strategies.smart"));
ok("emitted code uses lowercase ircompact", src.includes('al === "ircompact"'));
ok("no capital Smart strategy reference", !src.includes("strategies.Smart"));
ok("alias defined non-enumerable", src.includes("enumerable: false"));
ok("alias guarded by hasOwnProperty", src.includes("hasOwnProperty.call(strategies, key)"));

// ── 2) make() 真的产出小写键（routing-core 的策略表）─────────
const { make } = await import("../routing-core.mjs");
const built = make({
  ...base([]),
  pools: ["p"], providers: [{ id: "p", models: ["m"] }],
  modelInfo: { "p/m": { model: "m", apiId: "m", type: "free", intelligence: 50 } },
  schemes: [
    { slug: "smart", name: "smart", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] },
    { slug: "top", name: "top", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] },
    { slug: "cheap", name: "cheap", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] },
  ],
});
ok("build exposes lowercase keys", ["smart", "top", "cheap", "ircompact"].every((k) => typeof built[k] === "function"), Object.keys(built).join(","));
// routing-core 自带的 IRCompact 非枚举别名仍指向 ircompact
ok("core keeps IRCompact alias", built.IRCompact === built.ircompact);

// ── 3) host.js 源码：压缩组写小写，不再出现 /IRCompact 写入 ────
import { readFileSync } from "node:fs";
const host = readFileSync(new URL("../host.js", import.meta.url), "utf8");
ok("compress group uses /ircompact", host.includes('ROUTING_PREFIX + "/ircompact"'));
ok("no capital /IRCompact routing write", !host.includes('"/IRCompact"'));
ok("alias scan knows endurance", host.includes('slug === "endurance"'));

console.log(fail ? "FAIL " + fail + " of " + (pass + fail) : "PASS " + pass + " checks");
process.exit(fail ? 1 : 0);
