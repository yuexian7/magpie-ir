import assert from "node:assert/strict";
import { make } from "../routing-core.mjs";
import { ABILITY_SOURCES } from "../lib/ability-sources.mjs";
import { normalizeScheme, normalizeSchemes, validateScheme, BUILTIN } from "../lib/schemes.mjs";
import { computeRoutePreview } from "../lib/route-preview.mjs";

const step = (account = "any", sort = "smartest") => ({ billing: "any", account, filter: "any", sort });
const scheme = (slug, oldSource, account = "any") => ({ slug, name: slug, enabled: true, abilitySource: oldSource, steps: [step(account)] });
const infos = {
  a: { model: "a", account: "shared", intelligence: 1000, abilityScores: { coding: 1000, reasoning: 0 }, abilityRanks: { abilityIndex: 1, coding: 41, reasoning: 15 } },
  b: { model: "b", account: "shared", intelligence: 0, abilityScores: { coding: 0, reasoning: 1000 }, abilityRanks: { abilityIndex: 41, coding: 15, reasoning: 41 } },
  c: { model: "c", account: "other", intelligence: 999, abilityRanks: { abilityIndex: 21, coding: 21, reasoning: 40 } },
  missing: { model: "missing", account: "unknown", intelligence: 9999, abilityScores: { coding: 9999 }, abilityRanks: { abilityIndex: 2 } },
  variant: { model: "model-fast", account: "variant", intelligence: 99999, abilityScores: { coding: 99999 }, abilityRanks: {} },
};
const seats = Object.keys(infos).map(key => ({ key, model: infos[key].model }));
const schemes = [scheme("first", "abilityIndex"), scheme("second", "reasoning")];
const data = { pools: { "group/foo": infos, "group/bar": infos, "group/default": infos }, groupAbilitySources: { "group/foo": "coding", "group/bar": "reasoning" }, schemes };
const frozen = JSON.stringify({ infos, seats, schemes });
const codingOrder = [1, 2, 0, 3, 4], reasoningOrder = [0, 2, 1, 3, 4], totalOrder = [0, 3, 2, 1, 4];
const routes = make(data);
for (const slug of ["first", "second"]) {
  for (const pool of ["group/foo", "/group/foo", "///group/foo", "\u0000peek\u0000group/foo", "\u0000peek\u0000/group/foo"]) {
    assert.deepEqual(routes[slug](pool, seats), codingOrder, "normalized pool selects both source and model information: " + JSON.stringify(pool));
    assert.deepEqual(routes[slug].explain(pool, seats).seq, codingOrder);
  }
  assert.deepEqual(routes[slug]("group/bar", seats), reasoningOrder, "same strategy, different group dimension");
  assert.deepEqual(routes[slug]("group/default", seats), totalOrder, "missing group source defaults to total rank");
}
// All strategies observe the same changed group source, including already-created functions.
data.groupAbilitySources["group/foo"] = "reasoning";
for (const slug of ["first", "second"]) assert.deepEqual(routes[slug]("group/foo", seats), reasoningOrder);
data.groupAbilitySources["group/foo"] = "coding";
assert.equal(JSON.stringify({ infos, seats, schemes }), frozen, "projection does not mutate shared ranks, scores, seats or old scheme fields");
for (const invalid of [undefined, null, "", "invalid", "toString", "__proto__", [], ["coding"], {}, false, 0]) {
  const sourceData = { ...data, groupAbilitySources: { "group/foo": invalid } };
  const sourceRoutes = make(sourceData);
  for (const slug of ["first", "second"]) assert.deepEqual(sourceRoutes[slug]("group/foo", seats), totalOrder, "invalid group source: " + JSON.stringify(invalid));
}

const selected = {
  coding: { keepStrong: [1], dropStrong: [2, 0], keepMidAbility: [2], dropMidAbility: [1, 0], keepWeak: [0], dropWeak: [1, 2] },
  reasoning: { keepStrong: [0], dropStrong: [2, 1], keepMidAbility: [2], dropMidAbility: [0, 1], keepWeak: [1], dropWeak: [0, 2] },
};
for (const [source, rules] of Object.entries(selected)) {
  for (const [rule, expected] of Object.entries(rules)) {
    const fn = make({ ...data, groupAbilitySources: { "group/foo": source }, schemes: [scheme("test", "bogus", rule)] }).test;
    const report = fn.explain("/group/foo", seats);
    assert.deepEqual(report.rules[0].selected, expected, source + " " + rule);
    assert.deepEqual(fn("group/foo", seats), report.seq);
    assert.deepEqual(report.fallback, seats.map((_, index) => index).filter(index => !expected.includes(index)), "unselected models remain fallback");
    assert.ok(report.fallback.includes(3) && report.fallback.includes(4), "missing dimension and variant never pass keep or drop");
    assert.equal(new Set(report.seq).size, seats.length, "fallback preserves the entire pool");
  }
}
for (const [source, representative, order] of [["coding", [1, 2, 3, 4], [1, 2, 3, 4, 0]], ["reasoning", [0, 2, 3, 4], [0, 2, 3, 4, 1]]]) {
  const fn = make({ ...data, groupAbilitySources: { "group/foo": source }, schemes: [scheme("account", "abilityIndex", "accountSmartest")] }).account;
  assert.deepEqual(fn.explain("group/foo", seats).rules[0].selected, representative, "accountSmartest uses group source");
  assert.deepEqual(fn("group/foo", seats), order);
}
const noRanks = { a: { intelligence: 9999, account: "same", releasedAt: 1 }, b: { intelligence: 0, account: "same", releasedAt: 2 } };
const unknownFn = make({ pools: { "group/unknown": noRanks }, groupAbilitySources: { "group/unknown": "coding" }, schemes: [scheme("test", "abilityIndex", "accountSmartest")] }).test;
assert.deepEqual(unknownFn("group/unknown", [{ key: "a" }, { key: "b" }]), [1, 0], "unknown group rank representative uses release date, never manual index");
assert.deepEqual(infos.variant.abilityRanks, {});
assert.equal(Object.hasOwn(infos.missing.abilityRanks, "coding"), false);

// Exercise every supported group source with total/manual/dimension scores deliberately reversed.
for (const source of Object.keys(ABILITY_SOURCES)) {
  const bag = { a: { intelligence: 999, abilityScores: { [source]: 999 }, abilityRanks: { abilityIndex: 1, [source]: 2 } }, b: { intelligence: 0, abilityScores: { [source]: 0 }, abilityRanks: { abilityIndex: 2, [source]: 1 } } };
  const fn = make({ pools: { "group/all": bag }, groupAbilitySources: { "group/all": source }, schemes: [scheme("test", "invalid")] }).test;
  assert.deepEqual(fn("group/all", [{ key: "a" }, { key: "b" }]), [1, 0], "global rank only: " + source);
}
for (const source of ["coding", "invalid", ["reasoning"], undefined]) {
  const old = { id: "old", name: "old", abilitySource: source, steps: [step()] };
  assert.equal(Object.hasOwn(normalizeScheme(old), "abilitySource"), false);
  assert.ok(normalizeSchemes([old, { ...BUILTIN, abilitySource: source }]).every(s => !Object.hasOwn(s, "abilitySource")));
  assert.deepEqual(validateScheme(old), [], "old source is not a scheme validation concern");
}
assert.equal(Object.hasOwn(BUILTIN, "abilitySource"), false, "new builtin has no serialized source field");

// Synthetic preview pools must bind the selected group source instead of inheriting scheme fields.
const group = { id: "foo", members: ["p/a", "q/b", "r/c", "s/missing", "t/variant"] };
const modelInfo = Object.fromEntries(Object.values(infos).map((info, index) => ["pqrst"[index] + "|" + ["a", "b", "c", "missing", "variant"][index], info]));
const previewData = { ...data, modelInfo };
for (const [source, order] of [["coding", codingOrder], ["reasoning", reasoningOrder], ["invalid", totalOrder]]) {
  const result = computeRoutePreview({ routingData: previewData, groups: [{ ...group, abilitySource: source }], groupId: "foo" });
  for (const slug of ["first", "second"]) assert.deepEqual(result.orders[slug], order, "preview direct group source: " + source);
}
const inherited = computeRoutePreview({ routingData: previewData, groups: [group], groupId: "foo" });
for (const slug of ["first", "second"]) assert.deepEqual(inherited.orders[slug], codingOrder, "preview inherits DATA group source");
const missing = computeRoutePreview({ routingData: { ...previewData, groupAbilitySources: {} }, groups: [group], groupId: "foo" });
for (const slug of ["first", "second"]) assert.deepEqual(missing.orders[slug], totalOrder, "preview missing source defaults to total");
assert.equal(JSON.stringify({ infos, seats, schemes }), frozen);
console.log("group ability routing: shared schemes, 15 dimensions, keep/drop boundaries, account representatives, live source changes, normalized/peek pools, invalid defaults, missing/variant ranks, manual isolation and preview PASS");
