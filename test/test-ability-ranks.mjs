// Rank routing contract: recent-year library, independent dimensions, canonical dedupe, competition ties.
import assert from "node:assert/strict";
import { rankModelLibrary, isRankingVariant } from "../lib/ability-ranks.mjs";
import { ABILITY_SOURCES, abilityRankValue, abilityValue, libraryAbilityScores } from "../lib/ability-sources.mjs";
import { normalizeClassification, validateClassification, abilityTier } from "../lib/classification.mjs";
import { modelMetrics } from "../lib/model-library.mjs";
import { enrichClassificationRows } from "../lib/classification-models.mjs";
import { previewGroupPlan, commitGroupPlans } from "../lib/group-plans.mjs";
import { make } from "../routing-core.mjs";

const model = (id, fields = {}) => ({ id, name: id, ...fields });
const ranked = rankModelLibrary({ models: [
  model("alpha", { name: "Alpha", canonicalModelId: "canon-alpha", abilityIndex: 100, intelligenceScore: 80, productivityScore: 70, dimensions: { intellect: { coding: 90, reasoning: 70 }, production: { software: 90 } } }),
  model("beta", { name: "Beta", abilityIndex: 90, intelligenceScore: 90, productivityScore: 80, dimensions: { intellect: { coding: 90, reasoning: 60 }, production: { software: 70 } } }),
  // Reseller listing of the same canonical model: consumes no second position.
  model("alpha-copy", { name: "Alpha Reseller", canonicalModelId: "canon-alpha", abilityIndex: 50, dimensions: { intellect: { coding: 10 } } }),
  model("gamma", { name: "Gamma", abilityIndex: 80, intelligenceScore: 70, dimensions: { intellect: { coding: 70, reasoning: 80 }, production: { software: 80 } } }),
  model("zero", { name: "Zero", abilityIndex: 0, intelligenceScore: 0, productivityScore: 0, dimensions: { intellect: { coding: 0 }, production: { software: 0 } } }),
  model("blank", { name: "Blank" }),
] });
const byId = Object.fromEntries(ranked.models.map((m) => [m.id, m]));
const ranks = (id) => byId[id].abilityRanks;
assert.deepEqual(ranks("blank"), {}, "missing every dimension leaves no ranks");
// Only models released in the last 365 days take rank positions. Undated legacy
// cache entries remain rankable; future releases cannot occupy a position yet.
const rankNow = Date.parse("2026-12-24T00:00:00Z");
const windowed = rankModelLibrary({ models: [
  model("recent", { releaseDate: "2026-06-01", abilityIndex: 100 }),
  model("boundary", { releaseDate: "2025-12-24", abilityIndex: 90 }),
  model("old", { releaseDate: "2025-12-23", abilityIndex: 95 }),
  model("future", { releaseDate: "2027-01-01", abilityIndex: 99 }),
  model("undated", { abilityIndex: 80 }),
] }, { now: rankNow });
const windowRanks = Object.fromEntries(windowed.models.map((m) => [m.id, m.abilityRanks.abilityIndex]));
assert.equal(windowRanks.recent, 1, "recent models rank first");
assert.equal(windowRanks.boundary, 2, "the 365-day boundary is included");
assert.equal(Object.hasOwn(windowed.models.find((m) => m.id === "old").abilityRanks, "abilityIndex"), false, "older than one year has no rank");
assert.equal(Object.hasOwn(windowed.models.find((m) => m.id === "future").abilityRanks, "abilityIndex"), false, "future release has no rank");
assert.equal(windowRanks.undated, 3, "undated legacy cache keeps its previous rankability");
for (const source of Object.keys(ABILITY_SOURCES)) {
  for (const [id, m] of Object.entries(byId)) {
    const present = libraryAbilityScores(m)[source] != null;
    if (present) assert.ok(Number.isInteger(m.abilityRanks[source]) && m.abilityRanks[source] >= 1, `${id} ${source}`);
    else assert.equal(Object.prototype.hasOwnProperty.call(m.abilityRanks, source), false, `${id} ${source} missing`);
  }
}
// Complete-library totals: manual/library index scores, including zero, all get positions.
assert.deepEqual(ranks("alpha").abilityIndex, 1);
assert.deepEqual(ranks("alpha-copy").abilityIndex, 1, "canonical reseller shares the original rank");
assert.equal(ranks("beta").abilityIndex, 2);
assert.equal(ranks("gamma").abilityIndex, 3);
assert.equal(ranks("zero").abilityIndex, 4, "zero is a real score and takes a position");
assert.equal(ranks("zero").coding, 4, "zero coding also ranks after higher scores");
// Each dimension is ranked on its own order and missing dimensions are independent.
assert.equal(ranks("gamma").reasoning, 1);
assert.equal(ranks("alpha").reasoning, 2);
assert.equal(ranks("beta").reasoning, 3);
assert.equal(Object.prototype.hasOwnProperty.call(ranks("alpha-copy"), "reasoning"), false);
assert.equal(ranks("alpha").software, 1);
assert.equal(ranks("gamma").software, 2);
assert.equal(ranks("beta").software, 3);
assert.equal(ranks("zero").software, 4);
assert.equal(ranks("beta").productivityScore, 1);
assert.equal(ranks("alpha").productivityScore, 2);
assert.equal(ranks("zero").productivityScore, 3);
assert.equal(Object.prototype.hasOwnProperty.call(ranks("gamma"), "productivityScore"), false);
assert.equal(ranks("alpha").intelligenceScore, 2);
assert.equal(ranks("beta").intelligenceScore, 1);
assert.equal(ranks("gamma").intelligenceScore, 3);
// Competition ranking: equal scores share a rank and skip the consumed positions (1,1,3,4).
assert.equal(ranks("alpha").coding, 1);
assert.equal(ranks("beta").coding, 1);
assert.equal(ranks("alpha-copy").coding, 1, "canonical dedupe uses the best listing for both and does not add a slot");
assert.equal(ranks("gamma").coding, 3, "only one distinct score is above gamma, so it must be rank 3 after the tie");
assert.equal(ranks("zero").coding, 4);

// Every batch dimension group follows its own global rank, not provider order or abilityIndex.
const intellect = ["coding", "reasoning", "agentic", "knowledge", "safety", "multimodal"];
const production = ["software", "visual", "agentWorkflow", "dataAnalysis", "deepResearch", "contentCreation"];
const sources = Object.keys(ABILITY_SOURCES);
const batchModels = Array.from({ length: 3 }, (_, i) => {
  const m = model("batch-" + i, { dimensions: { intellect: {}, production: {} } });
  sources.forEach((source, j) => {
    const value = 30 - ((i + j) % 3) * 10;
    if (intellect.includes(source)) m.dimensions.intellect[source] = value;
    else if (production.includes(source)) m.dimensions.production[source] = value;
    else m[source] = value;
  });
  return m;
});
const batchLibrary = rankModelLibrary({ models: batchModels });
const batchRows = [{ providerId: "batch", models: [2, 0, 1].map(i => ({ id: "batch-" + i, name: "batch-" + i })) }];
for (const [mode, keys] of [["intelligence", ["intelligenceScore", ...intellect]], ["productivity", ["productivityScore", ...production]]]) {
  const groups = previewGroupPlan({ id: "batch", mode, config: {} }, { rows: batchRows, library: batchLibrary });
  assert.equal(groups.length, 7);
  keys.forEach((key, j) => {
    const expected = batchModels.slice().sort((a, b) => a.abilityRanks[key] - b.abilityRanks[key]).map(m => "batch/" + m.id);
    assert.deepEqual(groups[j].placed, expected, "batch group global dimension order: " + key);
  });
}

// Ranking variants are excluded from positions and receive no ranks at all.
const variants = [
  ["fast", "Fast"], ["highspeed", "Highspeed"], ["high-speed", "High-speed"],
  ["ultraspeed", "UltraSpeed"], ["ultra_speed", "Ultra Speed"], ["legal", "Legal"],
  ["healthcare", "Healthcare"], ["mopd", "MOPD"],
];
const variantModels = variants.flatMap(([id, name]) => [
  model("named-" + id, { name, abilityIndex: 100, dimensions: { intellect: { coding: 100 } } }),
  model("id-" + id, { name: "Ordinary " + id, abilityIndex: 99, canonicalModelId: id, dimensions: { intellect: { coding: 99 } } }),
]);
for (const [id, name] of variants) assert.equal(isRankingVariant({ id, name }), true, "variant " + name);
assert.equal(isRankingVariant({ id: "normal", name: "Ordinary", canonicalModelId: "plain" }), false);
const mixed = rankModelLibrary({ models: [
  model("base", { name: "Base", abilityIndex: 95, dimensions: { intellect: { coding: 90 } } }),
  model("runner", { name: "Runner", abilityIndex: 85, dimensions: { intellect: { coding: 80 } } }),
  ...variantModels,
] });
const mixedById = Object.fromEntries(mixed.models.map((m) => [m.id, m]));
for (const [id] of variants) {
  assert.deepEqual(mixedById["named-" + id].abilityRanks, {}, "variant name excluded: " + id);
  assert.deepEqual(mixedById["id-" + id].abilityRanks, {}, "variant id/canonical excluded: " + id);
}
assert.equal(mixedById.base.abilityRanks.abilityIndex, 1);
assert.equal(mixedById.runner.abilityRanks.abilityIndex, 2, "excluded variants do not consume positions");
assert.equal(mixedById.base.abilityRanks.coding, 1);
assert.equal(mixedById.runner.abilityRanks.coding, 2);

// Raw variants automatically matched to a base model must not borrow that base rank.
const variantLibrary = rankModelLibrary({ models: [model("gpt-5", { name: "GPT 5", abilityIndex: 95, intelligenceScore: 90, dimensions: { intellect: { coding: 85 } } })] });
const rawVariantRows = [{ providerId: "p", key: "p|a", models: [{ id: "gpt-5-fast", apiId: "gpt-5-fast", name: "GPT 5 Fast", type: "paid" }] }];
assert.deepEqual(modelMetrics(rawVariantRows[0].models[0], variantLibrary.models[0]).abilityRanks, {});
const automaticRows = enrichClassificationRows(structuredClone(rawVariantRows), {}, variantLibrary);
assert.equal(automaticRows[0].models[0].realModel.id, "gpt-5", "fixture proves automatic base resolution");
assert.deepEqual(automaticRows[0].models[0].abilityRanks, {}, "auto candidate is not ranking permission");
assert.equal(automaticRows[0].models[0].intelligence, 95, "excluded variant retains endurance index");
const explicitRows = enrichClassificationRows(structuredClone(rawVariantRows), { actualModels: { "p||gpt-5-fast": { id: "gpt-5", name: "GPT 5" } } }, variantLibrary);
assert.equal(explicitRows[0].models[0].abilityRanks.abilityIndex, 1);
assert.equal(explicitRows[0].models[0].abilityRanks.coding, 1);
const invalidRows = enrichClassificationRows(structuredClone(rawVariantRows), { actualModels: { "p||gpt-5-fast": { id: "nonexistent", name: "Missing" } } }, variantLibrary);
assert.deepEqual(invalidRows[0].models[0].abilityRanks, {}, "invalid actual-model mapping cannot bypass raw variant gate");
for (const mode of ["ability", "intelligence"]) {
  const plan = { id: "variant-" + mode, mode, config: {} };
  const automatic = previewGroupPlan(plan, { rows: automaticRows, library: variantLibrary });
  const explicit = previewGroupPlan(plan, { rows: explicitRows, library: variantLibrary });
  assert.deepEqual(automatic.map(g => g.name), mode === "ability" ? ["能力未知模型"] : []);
  assert.deepEqual(previewGroupPlan(plan, { rows: invalidRows, library: variantLibrary }).map(g => g.name), mode === "ability" ? ["能力未知模型"] : [], "invalid manual group mapping retains variant exclusion");
  assert.ok(explicit.length > 0, "explicit base actual model enters ranked groups");
  assert.ok(explicit.every(g => g.placed.includes("p/gpt-5-fast")), "preserves original provider ref");
  assert.deepEqual(commitGroupPlans({ groups: [] }, [plan], {}, { rows: explicitRows, library: variantLibrary }).snapshots[plan.id], explicit);
}

// Rank boundaries: <=20 strong, 21..40 mid, >40 weak by default.
const classification = normalizeClassification();
assert.deepEqual([20, 21, 40, 41].map((abilityRank) => abilityTier({ abilityRank }, classification)), ["strong", "mid", "mid", "weak"]);
assert.equal(abilityTier({ abilityRank: 20 }, { ...classification, strong: 20, strongEqual: false }), "mid");
assert.equal(abilityTier({ abilityRank: 40 }, { ...classification, weakEqual: true }), "weak");
assert.equal(abilityTier({ intelligence: 100 }, classification), null, "legacy numeric score is never a rank tier");
assert.equal(abilityTier({ abilityRank: 0 }, classification), null);
assert.equal(abilityTier({ abilityRank: 1.5 }, classification), null);
assert.equal(validateClassification({ strong: 20, weak: 40, pricey: 0.2, cheap: 0.03 }), "", "canonical rank settings validate");
assert.ok(validateClassification({ strong: 0, weak: 40, pricey: 0.2, cheap: 0.03 }));
assert.ok(validateClassification({ strong: 20.5, weak: 40, pricey: 0.2, cheap: 0.03 }));
assert.ok(validateClassification({ abilityMode: "rank", strong: 41, weak: 40, pricey: 0.2, cheap: 0.03 }));
// Saved old-score settings migrate to rank defaults instead of leaking 80/70 into ranks.
assert.deepEqual(normalizeClassification({ strong: 80, weak: 70, strongEqual: false, weakEqual: true }), classification);
assert.equal(normalizeClassification({ ...classification, strong: 15 }).strong, 15, "explicit rank settings survive");

// Routing uses ranks only; manual index and dimension scores stay non-routing data.
const infos = {
  high: { intelligence: 99, abilityScores: { coding: 99 }, abilityRanks: { abilityIndex: 2, coding: 5 }, totalTokens: 50 },
  low: { intelligence: 1, abilityScores: { coding: 1 }, abilityRanks: { abilityIndex: 1, coding: 1 }, totalTokens: 150 },
};
const seats = [{ key: "high" }, { key: "low" }];
const route = (sort, source = "abilityIndex") => make({ pools: { "group/ranks": infos }, groupAbilitySources: { "group/ranks": source }, schemes: [{ slug: "s", enabled: true, abilitySource: "bogus", steps: [{ billing: "any", account: "any", filter: "any", sort }] }] }).s;
assert.deepEqual(route("smartest")("group/ranks", seats), [1, 0], "manual index 99 cannot outrank rank 1");
assert.deepEqual(route("smartest", "coding")("group/ranks", seats), [1, 0], "group dimension score 99 cannot outrank coding rank 1");
assert.equal(abilityValue(infos.high, "abilityIndex"), 99, "manual index is retained for display/endurance");
assert.equal(abilityRankValue(infos.high, "abilityIndex"), 2);
assert.equal(abilityRankValue({ intelligence: 99, abilityRanks: { abilityIndex: 0 } }, "abilityIndex"), null);
assert.equal(abilityRankValue({ intelligence: 99 }, "abilityIndex"), null, "manual index alone cannot route");
// Endurance sort remains driven by remaining tokens, not ability ranks or manual index.
assert.deepEqual(route("totalEnduranceMost", "coding")("group/ranks", seats), [1, 0]);
assert.equal(infos.high.totalTokens, 50);
assert.equal(infos.low.totalTokens, 150);
assert.deepEqual(seats, [{ key: "high" }, { key: "low" }], "routing does not mutate seats or inputs");

// Host propagation: ranked library -> modelMetrics -> serialized page/library data keeps ranks and endurance index.
const metric = modelMetrics({}, ranked.models[0]);
assert.equal(metric.intelligence, 100, "abilityIndex remains available as a separate field");
assert.equal(metric.abilityRanks.abilityIndex, 1);
assert.equal(metric.abilityScores.coding, 90);
const wire = JSON.parse(JSON.stringify({ library: ranked, metric }));
assert.deepEqual(wire.metric.abilityRanks, ranked.models[0].abilityRanks);
assert.equal(wire.library.models[0].abilityIndex, 100);
assert.equal(rankModelLibrary({ models: [{ id: "stale", abilityRanks: { coding: 1, ghost: 9 } }] }).models[0].abilityRanks.ghost, undefined, "ranking recomputes rather than retaining stale fields");
console.log("ability ranks: full library, per-dimension independence, canonical dedupe, competition ties, variants, boundaries, migration, manual-index isolation, endurance and serialization ok");
