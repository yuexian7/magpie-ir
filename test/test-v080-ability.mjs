import assert from "node:assert/strict";
import { abilityKey, syncAbilityScores, setAbilityScore, scoreOf, normalizeAbilityScores } from "../lib/ability.mjs";

const lib = (models) => ({ models });
const base = lib([
  { id: "a", sourceKey: "vendor/a", abilityIndex: 60 },
  { id: "b", sourceKey: "vendor/b", abilityIndex: 59 },
  { id: "c", sourceKey: "vendor/c", abilityIndex: 20 },
]);
const provider = "p";
const model = "a";
const key = abilityKey(provider, model);
assert.equal(key, "p|a");

let set = setAbilityScore({}, provider, model, 60, base, 1000);
assert.equal(set.scores[key].value, 60);
assert.equal(set.scores[key].depKey, "vendor/b");
assert.equal(set.scores[key].depScore, 59);
assert.equal(scoreOf(provider, model, set.scores), 60);

// 示例：A=60，依赖 B=59；B 更新为 57 -> A=58，并重新选择依赖。
const changed = syncAbilityScores(set.scores, lib([
  { id: "a", sourceKey: "vendor/a", abilityIndex: 60 },
  { id: "b", sourceKey: "vendor/b", abilityIndex: 57 },
  { id: "c", sourceKey: "vendor/c", abilityIndex: 20 },
]), 2000);
assert.equal(changed.changed, true);
assert.equal(changed.scores[key].value, 58);
assert.equal(changed.scores[key].depKey, "vendor/b");
assert.equal(changed.scores[key].depScore, 57);

// 同一分数下重复刷新不再变化，预览不会跳动。
const stable = syncAbilityScores(changed.scores, lib([
  { id: "a", sourceKey: "vendor/a", abilityIndex: 60 },
  { id: "b", sourceKey: "vendor/b", abilityIndex: 57 },
  { id: "c", sourceKey: "vendor/c", abilityIndex: 20 },
]), 3000);
assert.equal(stable.changed, false);
assert.equal(stable.scores[key].value, 58);

// 依赖消失：保留人工值，重新选当前最接近的模型；不会删记录。
const missingDep = lib([
  { id: "a", sourceKey: "vendor/a", abilityIndex: 60 },
  { id: "c", sourceKey: "vendor/c", abilityIndex: 20 },
]);
const repicked = syncAbilityScores(changed.scores, missingDep, 4000);
assert.equal(repicked.scores[key].value, 58);
// 同模型库条目不能当自己的依赖（否则依赖分数就是本模型分数，会形成循环）。
assert.equal(repicked.scores[key].depKey, "vendor/c");
assert.equal(repicked.scores[key].depScore, 20);

// 0 是合法人工值；缺依赖不会把它变成空。
const zero = setAbilityScore({}, provider, model, 0, base, 5000);
assert.equal(zero.scores[key].value, 0);
assert.equal(normalizeAbilityScores({ [key]: { value: -2 } })[key].value, 0);
assert.equal(normalizeAbilityScores({ [key]: { value: 120 } })[key].value, 100);

// 清空恢复模型库显示；未知 key 安全。
assert.equal(setAbilityScore(zero.scores, provider, model, "", base).scores[key], undefined);
assert.equal(scoreOf("", "", zero.scores), null);
assert.deepEqual(syncAbilityScores(null, base).scores, {});
console.log("ability v0.8.0 ok");
