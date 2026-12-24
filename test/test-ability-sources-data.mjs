import assert from "node:assert/strict";
import { ABILITY_SOURCES, normalizeAbilitySource, abilityValue, libraryAbilityScores } from "../lib/ability-sources.mjs";
import { normalizeModelLibrary, modelMetrics } from "../lib/model-library.mjs";
import { enrichClassificationRows } from "../lib/classification-models.mjs";

const keys = ["abilityIndex", "intelligenceScore", "productivityScore", "coding", "reasoning", "agentic", "knowledge", "safety", "multimodal", "software", "visual", "agentWorkflow", "dataAnalysis", "deepResearch", "contentCreation"];
assert.deepEqual(Object.keys(ABILITY_SOURCES), keys);
assert.deepEqual(keys.map(key => ABILITY_SOURCES[key].name), [
  "能力指数", "智力 · 综合分", "生产 · 综合分", "编程", "推理", "智能体", "知识",
  "安全与校准", "多模态", "软件工程", "视觉设计", "Agent 工作流", "数据分析", "深度研究", "创意内容",
], "model library i18n labels and composite sort labels, verbatim");
for (const key of keys) assert.equal(normalizeAbilitySource(key), key);
for (const invalid of [undefined, null, "", "wrong", "toString", "__proto__", {}, [], ["coding"], 0, false]) assert.equal(normalizeAbilitySource(invalid), "abilityIndex", "invalid group ability source defaults to total");

function entry(id, base) {
  const dimensions = { intellect: {}, production: {} };
  keys.slice(3, 9).forEach((key, i) => { dimensions.intellect[key] = base + i + 3; });
  keys.slice(9).forEach((key, i) => { dimensions.production[key] = base + i + 9; });
  return { id, name: id, abilityIndex: base, intelligenceScore: base + 1, productivityScore: base + 2, dimensions };
}
const first = entry("real-a", 20), second = entry("real-b", 50);
const library = normalizeModelLibrary({ models: [first, second] }, 1);
const expected = Object.fromEntries(keys.map((key, i) => [key, 20 + i]));
assert.deepEqual(libraryAbilityScores(library.models[0]), expected, "all fifteen original source fields survive slimming");
assert.deepEqual(modelMetrics({}, library.models[0]).abilityScores, expected);
assert.equal(modelMetrics({}, library.models[0]).intelligence, 20);
assert.deepEqual(Object.keys(libraryAbilityScores(null)), keys);
assert.ok(Object.values(libraryAbilityScores(null)).every(value => value === null));

for (const key of keys) {
  const zero = entry("zero", 0);
  if (keys.indexOf(key) < 3) zero[key] = 0;
  else zero.dimensions[keys.indexOf(key) < 9 ? "intellect" : "production"][key] = 0;
  assert.equal(libraryAbilityScores(zero)[key], 0, key + " preserves zero");
  for (const invalid of [undefined, null, "42", NaN, Infinity, -Infinity, {}, false]) {
    if (keys.indexOf(key) < 3) zero[key] = invalid;
    else zero.dimensions[keys.indexOf(key) < 9 ? "intellect" : "production"][key] = invalid;
    assert.equal(libraryAbilityScores(zero)[key], null, key + " rejects non-finite/non-number");
  }
}
const info = { intelligence: 87, abilityScores: expected };
assert.equal(abilityValue(info), 87);
assert.equal(abilityValue(info, "abilityIndex"), 87);
for (const key of keys.slice(1)) assert.equal(abilityValue(info, key), expected[key]);
assert.equal(abilityValue({ abilityScores: expected }, "abilityIndex"), null, "missing total never substitutes library score");
assert.equal(abilityValue({ intelligence: 99, abilityScores: {} }, "coding"), null, "missing dimension never substitutes total");
assert.equal(abilityValue({ intelligence: 99, abilityScores: { coding: 0 } }, "coding"), 0);
assert.equal(abilityValue(null, "coding"), null);

const rows = [{ providerId: "supplier", key: "account", models: [{ id: "internal", apiId: "api-model", intelligence: 99, abilityScores: { coding: 99 } }] }];
const scores = { "supplier|api-model": { value: 87, providerId: "supplier", modelId: "api-model" } };
const options = { actualModels: { "supplier||api-model": { id: "real-a" } } };
enrichClassificationRows(rows, options, library, scores);
const model = rows[0].models[0];
assert.equal(model.realModel.id, "real-a");
assert.equal(model.intelligence, 87);
assert.equal(model.abilitySource, "manual");
assert.equal(model.libraryAbility, 20);
assert.deepEqual(model.abilityScores, expected);
options.actualModels["supplier||api-model"] = { id: "real-b" };
enrichClassificationRows(rows, options, library, scores);
assert.equal(model.realModel.id, "real-b");
assert.equal(model.intelligence, 87, "real-model mapping leaves manual total unchanged");
assert.equal(model.libraryAbility, 50);
assert.deepEqual(model.abilityScores, libraryAbilityScores(second), "all dimensions follow changed real model");
assert.equal(abilityValue(model, "coding"), 53);
assert.equal(abilityValue(model, "abilityIndex"), 87);
enrichClassificationRows(rows, options, library, { "supplier|api-model": { value: 0 } });
assert.equal(model.intelligence, 0, "manual zero survives classification");
assert.equal(abilityValue(model), 0);
assert.equal(model.abilityScores.abilityIndex, 50);
enrichClassificationRows(rows, options, library, {});
assert.equal(model.intelligence, 50);
assert.equal(model.abilitySource, "library");
const sparse = normalizeModelLibrary({ models: [{ id: "real-b", abilityIndex: 66, dimensions: { intellect: { coding: 0 } } }] });
enrichClassificationRows(rows, options, sparse, scores);
assert.equal(model.intelligence, 87);
assert.equal(model.abilityScores.coding, 0);
assert.equal(model.abilityScores.reasoning, null, "refresh clears stale dimensions without guessing");
assert.equal(model.abilityScores.productivityScore, null);
console.log("ability sources data: fifteen fields / finite or null / zero / manual isolation / real-model remapping PASS");
