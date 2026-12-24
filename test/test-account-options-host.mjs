import assert from "node:assert/strict";
import { collect } from "../lib/endurance.mjs";
import { enrichGroupFilterRows, callLimitKeyOf } from "../lib/group-filter-enrich.mjs";
import { buildChatOnlyByGroup } from "../lib/route-preview.mjs";

const nowMs = Date.parse("2026-12-17T00:00:00Z");
const model = id => ({ id, apiId: "api-" + id, rate: 1, cost: { input: 1, output: 1 } });
const fixture = (ids, options = {}) => collect({
  providersJson: { providers: [{ id: "p", models: ids }] },
  pluginProviders: [{ id: "p", models: ids.map(model), accounts: [{ accountId: "a" }, { accountId: "b" }] }],
  quota: {}, quotaHistory: {}, creditsDaily: {}, settings: {}, ix: { days: {}, all: {} }, nowMs,
  ...options,
}).rows;
const find = (rows, account, id) => rows.find(r => r.account === account).models.find(m => m.id === id);
const defaults = {
  typeOverrides: { "p|a|@account": { type: "plan" } },
  scopes: { "p|a|@account": { scope: "timed", windows: ["w0"] } },
};
let rows = fixture(["existing"], defaults);
assert.equal(find(rows, "a", "existing").type, "plan");
assert.equal(find(rows, "a", "existing").typeOverride, "plan");
assert.equal(find(rows, "a", "existing").scope, "timed");
assert.deepEqual(find(rows, "a", "existing").scopeWindows, ["w0"]);
assert.equal(find(rows, "b", "existing").type, "paid");
assert.equal(find(rows, "b", "existing").typeOverride, null);
assert.equal(find(rows, "b", "existing").scope, "general");
rows = fixture(["existing", "future"], defaults);
assert.equal(find(rows, "a", "future").type, "plan", "newly enabled models inherit without a per-model write");
assert.equal(find(rows, "a", "future").scope, "timed");
assert.deepEqual(find(rows, "a", "future").scopeWindows, ["w0"]);
// 实际 collect fixture 完全替换启用模型，再重新启用原模型；默认键不依赖模型集合。
for (const ids of [["renamed", "future-v2"], ["existing"], ["future-v2", "re-enabled"]]) {
  const replaced = fixture(ids, JSON.parse(JSON.stringify(defaults)));
  for (const id of ids) {
    assert.equal(find(replaced, "a", id).type, "plan");
    assert.equal(find(replaced, "a", id).scope, "timed");
    assert.deepEqual(find(replaced, "a", id).scopeWindows, ["w0"]);
    assert.equal(find(replaced, "b", id).type, "paid", "模型库变化不串账号");
  }
}
const overrides = {
  typeOverrides: { ...defaults.typeOverrides, "p|a|existing": { type: "free" }, "p|a|future": { type: "auto" } },
  scopes: { ...defaults.scopes, "p|a|existing": { scope: "limited", windows: ["w1"] }, "p|a|future": { scope: "general" } },
};
rows = fixture(["existing", "future"], overrides);
assert.equal(find(rows, "a", "existing").type, "free");
assert.equal(find(rows, "a", "existing").scope, "limited");
assert.deepEqual(find(rows, "a", "existing").scopeWindows, ["w1"]);
assert.equal(find(rows, "a", "future").type, find(rows, "a", "future").typeAuto);
assert.equal(find(rows, "a", "future").typeOverride, null, "auto blocks account type but remains automatic, not manual");
assert.equal(find(rows, "a", "future").scope, "general", "general blocks account scope");
assert.equal(find(rows, "a", "future").scopeWindows, null);
rows = fixture(["existing"], { typeOverrides: { "p|a|@account": { type: "auto" }, "p|b|existing": { type: "paid" } } });
assert.equal(find(rows, "a", "existing").typeOverride, null);
assert.equal(find(rows, "a", "existing").type, "paid");
assert.equal(find(rows, "b", "existing").typeOverride, "paid", "a concrete type equal to detected type remains manual");

const limits = {
  "p|a|@account": { limit: "chat" },
  "p|a|existing": { limit: "none" },
  "p|api-existing": { limit: "chat" },
  "p|api-future": { limit: "none" },
};
rows = fixture(["existing", "future"]);
enrichGroupFilterRows(rows, { callLimits: limits });
assert.equal(callLimitKeyOf(rows[0], rows[0].models[0]), "p|a|existing");
assert.equal(find(rows, "a", "existing").callLimit, "", "model none blocks account and old shared chat");
assert.equal(find(rows, "a", "future").callLimit, "chat", "account defaults beat legacy shared values for future models");
assert.equal(find(rows, "b", "existing").callLimit, "chat", "another account retains old shared limit");
assert.equal(find(rows, "b", "future").callLimit, "");
const generalRows = fixture(["existing", "future"]);
const accountResetLimits = { ...limits, "p|a|@account": { limit: "none" } };
delete accountResetLimits["p|a|existing"];
enrichGroupFilterRows(generalRows, { callLimits: accountResetLimits });
assert.equal(find(generalRows, "a", "existing").callLimit, "", "account none alone blocks legacy shared chat");
assert.equal(find(generalRows, "a", "future").callLimit, "", "account none blocks legacy shared chat or none");
assert.equal(find(generalRows, "b", "existing").callLimit, "chat");
const legacyRows = [{ providerId: "p", key: "p|b", models: [{ id: "internal", apiId: "api" }, { id: "string" }] }];
enrichGroupFilterRows(legacyRows, { callLimits: { "p|internal": { limit: "chat" }, "p|string": "chat" } });
assert.deepEqual(legacyRows[0].models.map(m => m.callLimit), ["chat", "chat"], "legacy internal alias and string values still work");
const emptyAccount = [{ providerId: "p", account: "", models: [{ id: "empty" }] }];
enrichGroupFilterRows(emptyAccount, { callLimits: { "p||@account": { limit: "chat" } } });
assert.equal(emptyAccount[0].models[0].callLimit, "chat");
const groups = [{ id: "g", match: ["p/*"] }];
assert.deepEqual(buildChatOnlyByGroup(groups, rows.filter(r => r.account === "a"), limits), { g: ["p|future"] }, "resolved empty callLimit wins over legacy chat in group membership");
assert.deepEqual(buildChatOnlyByGroup(groups, generalRows.filter(r => r.account === "a"), limits), {}, "account none cannot be revived by shared keys");
assert.deepEqual(buildChatOnlyByGroup(groups, [{ providerId: "p", models: [model("existing")] }], limits), { g: ["p|existing"] }, "un-enriched legacy snapshots remain compatible");
const mixed=[{providerId:"p",account:"a",models:[{id:"m",callLimit:""}]},{providerId:"p",account:"b",models:[{id:"m",callLimit:"chat"}]}];
assert.deepEqual(buildChatOnlyByGroup(groups,mixed,{}),{});assert.deepEqual(buildChatOnlyByGroup(groups,mixed.slice().reverse(),{}),{},"混合账号顺序不影响组名单");
mixed[0].models[0].callLimit="chat";assert.deepEqual(buildChatOnlyByGroup(groups,mixed,{}),{g:["p|m"]},"所有账号chat才整体置后");
mixed.push({providerId:"p",account:"disabled",models:[{id:"m",disabled:true,callLimit:""}]});assert.deepEqual(buildChatOnlyByGroup(groups,mixed,{}),{g:["p|m"]},"禁用模型不参与可用账号聚合");
console.log("account options host: inheritance, account isolation, explicit resets, legacy limits and order-independent group consumer PASS");
