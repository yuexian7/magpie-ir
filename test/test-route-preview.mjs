import assert from "node:assert/strict";
import { make } from "../routing-core.mjs";
import { computeRoutePreview, previewGroups } from "../lib/route-preview.mjs";

const DAY = 86_400_000;
const now = Date.now();
const step = (billing = "any", account = "any", filter = "any", sort = "order") => ({ billing, account, filter, sort });

// 两个模型来自同一供应商；另一个供应商提供对照，最后一个模型完全无信息。
const groups = [
  { id: "g1", name: "第一组", routing: "rotate", affinity: "session", context: 272000,
    placed: ["p/m1", "p/m2", "q/m3", "missing/routed"] },
  { id: "hidden", name: "隐藏组", hidden: true, placed: ["h/m"] },
  { id: "disabled", name: "停用组", enabled: false, placed: ["d/m"] },
  { id: "empty", name: "空组", placed: [] },
  { id: "outer", name: "外层组", placed: ["group/inner"], members: ["group/peer"] },
  { id: "inner", name: "内层组", placed: ["p/m2", "p/m1"] },
  { id: "peer", name: "平级组", placed: ["q/m3"] },
  { id: "cycle-a", name: "循环 A", placed: ["group/cycle-b", "p/m1"] },
  { id: "cycle-b", name: "循环 B", placed: ["group/cycle-a", "q/m3"] },
];
const modelInfo = {
  "p|m1": { type: "paid", account: "a1", model: "m1", price: 8, intelligence: 70, abilityRanks: { abilityIndex: 40 }, ttft: 300, left: 100, expireAt: now + DAY },
  "p|m2": { type: "paid", account: "a1", model: "m2", price: 2, intelligence: 90, abilityRanks: { abilityIndex: 10 }, ttft: 200, left: 300, expireAt: now + 2 * DAY },
  "q|m3": { type: "paid", account: "a2", model: "m3", price: 5, intelligence: 80, abilityRanks: { abilityIndex: 20 }, ttft: 100, left: 200, expireAt: now + 3 * DAY },
};
const schemes = [
  { slug: "intel", name: "聪明优先", enabled: true, steps: [step("any", "any", "any", "smartest")] },
  { slug: "price", name: "价格优先", enabled: true, steps: [step("any", "any", "any", "cheap")] },
  { slug: "expiry", name: "最快过期", enabled: true, steps: [step("any", "any", "expiring24h", "soonest")] },
  { slug: "order", name: "顺序", enabled: true, steps: [step()] },
  { slug: "disabled", name: "停用", enabled: false, steps: [step()] },
];
const routingData = {
  pools: {
    "group/g1": {
      // 供应商级旧池不能覆盖 p 的第二个模型，也不能把 missing 模型删掉。
      p: { type: "paid", account: "a1", model: "m1", price: 1, intelligence: 1, left: 1 },
      q: { type: "paid", account: "a2", model: "m3", price: 1, intelligence: 1, left: 1 },
    },
  },
  providers: { p: { type: "paid", account: "a1", model: "representative", price: 4, intelligence: 85, abilityRanks: { abilityIndex: 15 } }, q: modelInfo["q|m3"] },
  modelInfo,
  schemes,
};

// 宿主用的轻量清单：过滤隐藏/停用组，保留全部模型，但不计算顺序。
const lightweight = previewGroups(groups);
assert.deepEqual(lightweight.map((g) => g.id), ["g1", "empty", "outer", "inner", "peer", "cycle-a", "cycle-b"]);
assert.deepEqual(lightweight[0].models.map((m) => [m.placed, m.provider, m.model, m.via]), [
  ["p/m1", "p", "m1", null], ["p/m2", "p", "m2", null],
  ["q/m3", "q", "m3", null], ["missing/routed", "missing", "routed", null],
]);
assert.equal("orders" in lightweight[0], false);
const lightweightOuter = lightweight.find((g) => g.id === "outer");
assert.deepEqual(lightweightOuter.models.map((m) => [m.placed, m.via]), [["p/m2", "内层组"], ["p/m1", "内层组"], ["q/m3", "平级组"]]);
// 可见但没有任何模型的组也要出现在清单里，models 为空数组。
const emptyLight = lightweight.find((g) => g.id === "empty");
assert.ok(emptyLight, "空组出现在 previewGroups");
assert.deepEqual(emptyLight.models, [], "空组模型清单为空");

// 只返回可见描述，不调用策略、不摊平其它组。
const descriptors = computeRoutePreview({ routingData, groups, schemes });
assert.deepEqual(descriptors.map((g) => g.id), ["g1", "empty", "outer", "inner", "peer", "cycle-a", "cycle-b"]);
assert.equal(descriptors[0].name, "第一组");
assert.equal(descriptors[0].routing, "rotate");
assert.equal(descriptors[0].affinity, "session");
assert.equal(descriptors[0].context, 272000);
assert.equal("models" in descriptors[0], false);
assert.equal("orders" in descriptors[0], false);
assert.ok(descriptors.some((g) => g.id === "empty"), "空组出现在描述列表");

// 空组的完整预览：模型为空，各策略仍是空排列、空规则，不报错。
const emptyPreview = computeRoutePreview({ routingData, groups, schemes, groupId: "empty" });
assert.deepEqual(emptyPreview.models, []);
for (const slug of Object.keys(emptyPreview.orders)) {
  assert.deepEqual(emptyPreview.orders[slug], [], slug + " 空组顺序应为空");
  assert.deepEqual(emptyPreview.steps[slug], []);
  assert.deepEqual(emptyPreview.rules[slug], []);
  assert.deepEqual(emptyPreview.ruleOrders[slug], []);
}

const preview = computeRoutePreview({ routingData, groups, schemes, groupId: "g1" });
assert.deepEqual(preview.models.map((m) => m.placed), ["p/m1", "p/m2", "q/m3", "missing/routed"]);
assert.deepEqual(preview.models.map((m) => m.provider), ["p", "p", "q", "missing"]);
assert.deepEqual(preview.models.map((m) => m.model), ["m1", "m2", "m3", "routed"]);
assert.equal(preview.models[0].info, modelInfo["p|m1"]);
assert.equal(preview.models[1].info, modelInfo["p|m2"]);
assert.equal(preview.models[3].info, null);
assert.equal("seats" in preview, false);
assert.equal(JSON.stringify(preview).includes("座位"), false);
assert.deepEqual(Object.keys(preview.orders).sort(), ["expiry", "intel", "order", "price"]);
for (const slug of Object.keys(preview.orders)) {
  assert.deepEqual(preview.orders[slug].slice().sort((a, b) => a - b), [0, 1, 2, 3], slug + " must be a complete permutation");
  assert.equal(preview.steps[slug].length, 4, slug + " step count");
}

// 每个规则都列出全部适用模型；规则 4 只排序不淘汰，过滤后的全部候选都排进
// selected。已知指标排序，缺指标按原顺序垫底。
assert.deepEqual(preview.rules.intel, [
  { index: 0, candidates: [1, 2, 0, 3], remaining: [1, 2, 0, 3], selected: [1, 2, 0, 3] },
]);
assert.deepEqual(preview.ruleOrders.intel, [[1, 2, 0, 3]]);
assert.deepEqual(preview.rules.price, [
  { index: 0, candidates: [1, 2, 0, 3], remaining: [1, 2, 0, 3], selected: [1, 2, 0, 3] },
]);
assert.deepEqual(preview.rules.expiry, [
  { index: 0, candidates: [0], remaining: [0], selected: [0] },
]);
assert.deepEqual(preview.rules.order, [
  { index: 0, candidates: [0, 1, 2, 3], remaining: [0, 1, 2, 3], selected: [0, 1, 2, 3] },
]);
// 单条排序规则把全部候选都排进结果，所以 orders 就是该规则的完整候选序。
assert.deepEqual(preview.orders.intel, [1, 2, 0, 3]);
assert.deepEqual(preview.orders.price, [1, 2, 0, 3]);
assert.equal(preview.orders.order.includes(0) && preview.orders.order.includes(1), true);
// 四个模型都被规则 0 选中，每个位置的规则序号都是 0。
assert.deepEqual(preview.steps.intel, [0, 0, 0, 0]);

// 规则匹配会消耗候选：第一条规则按额度筛掉一批，第二条规则只处理剩下的模型，
// 并把它们全部排进结果（规则 4 不淘汰）。
const stagedSchemes = [
  { slug: "staged", enabled: true, steps: [step("any", "any", "expiring24h", "soonest"), step("any", "any", "any", "cheap")] },
];
const staged = computeRoutePreview({ routingData, groups, schemes: stagedSchemes, groupId: "g1" });
assert.deepEqual(staged.rules.staged, [
  { index: 0, candidates: [0], remaining: [0], selected: [0] },
  { index: 1, candidates: [1, 2, 0, 3], remaining: [1, 2, 3], selected: [1, 2, 3] },
]);
assert.deepEqual(staged.orders.staged, [0, 1, 2, 3]);
assert.deepEqual(staged.steps.staged, [0, 1, 1, 1]);

// 账户取舍规则先缩到每个账户的代表，再按排序规则展示候选。
const accountSchemes = [{ slug: "accounts", enabled: true, steps: [step("any", "accountCheapest", "any", "order")] }];
const accountPreview = computeRoutePreview({ routingData, groups, schemes: accountSchemes, groupId: "g1" });
assert.deepEqual(accountPreview.rules.accounts[0].candidates, [1, 2, 3]);

// 新的「各账户只留」选项在预览里与运行时一致：每个账户只列一个代表。
// g1：a1 账户有 m1(price8)/m2(price2)，a2 账户有 m3(price5)，missing 无账户信息。
const acctPriciest = computeRoutePreview({ routingData, groups, schemes: [{ slug: "ap", enabled: true, steps: [step("any", "accountPriciest", "any", "order")] }], groupId: "g1" });
// 最贵：a1→m1(idx0)、a2→m3(idx2)、missing→idx3。
assert.deepEqual(acctPriciest.rules.ap[0].candidates, [0, 2, 3]);
const acctSmartest = computeRoutePreview({ routingData, groups, schemes: [{ slug: "as", enabled: true, steps: [step("any", "accountSmartest", "any", "order")] }], groupId: "g1" });
// 最强：a1→m2(idx1, 90)、a2→m3(idx2)、missing→idx3。
assert.deepEqual(acctSmartest.rules.as[0].candidates, [1, 2, 3]);
// 预览顺序与核心一致：账户代表在前，其余模型按兜底顺序补齐成完整排列。
assert.deepEqual(acctPriciest.orders.ap.slice().sort((a, b) => a - b), [0, 1, 2, 3]);
assert.deepEqual(acctSmartest.orders.as.slice().sort((a, b) => a - b), [0, 1, 2, 3]);

// 嵌套组完整保留同一供应商的两个模型；循环引用不会无限递归。
const nested = computeRoutePreview({ routingData, groups, schemes, groupId: "outer" });
assert.deepEqual(nested.models.map((m) => [m.placed, m.via]), [
  ["p/m2", "内层组"], ["p/m1", "内层组"], ["q/m3", "平级组"],
]);
assert.deepEqual(nested.orders.intel.slice().sort((a, b) => a - b), [0, 1, 2]);
const cyclic = computeRoutePreview({ routingData, groups, schemes, groupId: "cycle-a" });
assert.deepEqual(cyclic.models.map((m) => m.placed), ["q/m3", "p/m1"]);

// 同一组只在显式传 groupId 时计算；其它组不产生顺序结果。
assert.equal(computeRoutePreview({ routingData, groups, schemes, groupId: "nope" }), null);
const hidden = computeRoutePreview({ routingData, groups, schemes, groupId: "hidden" });
assert.equal(hidden.models[0].placed, "h/m");

// 运行时与预览一致：单条排序规则把全部候选排进结果；explain 给出全部规则候选。
const runtime = make({
  pools: { "group/rt": { p: { type: "paid", intelligence: 10, abilityRanks: { abilityIndex: 90 } }, q: { type: "paid", intelligence: 20, abilityRanks: { abilityIndex: 80 } } } },
  providers: {},
  schemes: [{ slug: "intel", enabled: true, steps: [step("any", "any", "any", "smartest")] }],
});
const runtimeSeats = [{ key: "p" }, { key: "q" }];
assert.deepEqual(runtime.intel("group/rt", runtimeSeats), [1, 0]);
const explanation = runtime.intel.explain("group/rt", runtimeSeats);
assert.deepEqual(explanation.rules, [{ index: 0, candidates: [1, 0], remaining: [1, 0], selected: [1, 0] }]);
assert.deepEqual(explanation.seq, [1, 0]);
assert.deepEqual(explanation.steps, [0, 0]);

// 无指标的运行时模型仍完整保留，不能被排序规则删掉。
const unknownRuntime = make({
  pools: { "group/unknown": { p: { type: "paid" }, q: { type: "paid" } } },
  providers: {},
  schemes: [{ slug: "intel", enabled: true, steps: [step("any", "any", "any", "smartest")] }],
});
const unknownSeats = [{ key: "q" }, { key: "p" }];
assert.deepEqual(unknownRuntime.intel("group/unknown", unknownSeats).slice().sort((a, b) => a - b), [0, 1]);
assert.deepEqual(unknownRuntime.intel.explain("group/unknown", unknownSeats).rules[0].candidates, [0, 1]);

// placed 使用 apiId、modelInfo 使用内部 id 时仍要命中正确的逐模型信息。
const apiAlias = computeRoutePreview({
  routingData: { modelInfo: { "p|internal": { type: "paid", model: "api-model", apiId: "api-model", intelligence: 77, abilityRanks: { abilityIndex: 27 } } } },
  groups: [{ id: "alias", placed: ["p/api-model"] }],
  schemes,
  groupId: "alias",
});
assert.equal(apiAlias.models[0].info.intelligence, 77);
assert.deepEqual(apiAlias.rules.intel[0].selected, [0]);

// 旧 host 快照兼容：无 modelInfo 时，匹配模型才用池数据，其余保留候选。
const legacy = computeRoutePreview({
  routingData: { pools: { "group/legacy": { p: { type: "paid", model: "m1", intelligence: 10, abilityRanks: { abilityIndex: 90 } } } }, providers: { q: { type: "paid", model: "other", intelligence: 20, abilityRanks: { abilityIndex: 80 } } } },
  groups: [{ id: "legacy", placed: ["p/m1", "p/m2", "q/other"] }],
  schemes,
  groupId: "legacy",
});
assert.equal(legacy.models.length, 3);
assert.equal(legacy.models[0].info.model, "m1");
assert.equal(legacy.models[1].info.model, "m1");
assert.equal(legacy.models[2].info.model, "other");
assert.deepEqual(legacy.orders.intel.slice().sort((a, b) => a - b), [0, 1, 2]);

// match 规则按当前模型目录解析：select 组的 "*" 不再只有第一个组有模型。
const catalogRows = [
  { providerId: "p", models: [{ id: "m1", type: "paid" }, { id: "m2", type: "free" }, { id: "m3" }] },
  { providerId: "q", models: [{ id: "m4" }] },
];
const matchGroups = [
  { id: "all", name: "全部", match: ["*"], placed: ["q/m4", "p/m1"] },
  { id: "free", name: "免费", match: ["free:*"] },
  { id: "regex", name: "正则", match: ["re:p/m[23]"] },
  { id: "legacy", name: "旧数据", placed: ["p/m1"] },
];
const resolved = previewGroups(matchGroups, catalogRows);
assert.deepEqual(resolved.map((g) => g.id), ["all", "free", "regex", "legacy"]);
assert.deepEqual(resolved[0].models.map((m) => m.placed), ["q/m4", "p/m1", "p/m2", "p/m3"],
  "match 组要包含全部模型，placed 只决定顺序");
assert.deepEqual(resolved[1].models.map((m) => m.placed), ["p/m2"], "free: 只取目录标记免费的模型");
assert.deepEqual(resolved[2].models.map((m) => m.placed), ["p/m2", "p/m3"], "re: 按完整 id 匹配");
assert.deepEqual(resolved[3].models.map((m) => m.placed), ["p/m1"], "没有 match 时 placed 仍兜底");

// 目录主键是内部 id；旧 apiId 成员与 match 命中同一个模型时归一化，不重复。
const aliasRows = [{ providerId: "p", models: [{ id: "internal", apiId: "api-model" }] }];
const aliasGroups = [{ id: "alias", members: ["p/internal:high", "p/api-model"], match: ["p/*"] }];
assert.deepEqual(previewGroups(aliasGroups, aliasRows).flatMap((g) => g.models).map((m) => m.placed), ["p/internal"],
  "内部 id 与 match 命中同一个模型时只出现一次");

console.log("route-preview ok");
