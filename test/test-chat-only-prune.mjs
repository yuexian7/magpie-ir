import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { enrichGroupFilterRows } from "../lib/group-filter-enrich.mjs";
import { pruneChatOnlyMembers, restoreChatOnlyAutoOff, planGroupModelSync } from "../lib/group-models.mjs";
import { previewGroups, modelCatalog, resolveGroupEntries } from "../lib/route-preview.mjs";
import { normalizeModelRefs } from "../lib/model-refs.mjs";

const rows = [
  { providerId: "p", account: "a", models: [
    { id: "chat", apiId: "api-chat", realModel: { id: "lib/chat" } },
    { id: "plain", apiId: "api-plain", realModel: { id: "lib/plain" } },
  ] },
  { providerId: "p", account: "b", models: [
    { id: "chat", apiId: "api-chat", realModel: { id: "lib/chat" } },
    { id: "plain", apiId: "api-plain", realModel: { id: "lib/plain" } },
  ] },
];
enrichGroupFilterRows(rows, { callLimits: { "p|a|chat": { limit: "chat" }, "p|b|@account": { limit: "none" } } });
assert.equal(rows[0].models[0].callLimit, "chat");
assert.equal(rows[1].models[0].callLimit, "", "account default overrides another account's model-level chat setting");
assert.equal(rows[0].models[1].callLimit, "");

const base = { groups: [
  { id: "ir-main", members: ["p/chat", "p/plain", "group/child"], placed: ["p/chat", "p/plain", "group/child"], match: ["p/*"] },
  { id: "ir-manual", members: ["p/chat", "p/plain"], placed: ["p/chat", "p/plain"], off: ["p/plain"] },
  { id: "native", members: ["p/chat"], placed: ["p/chat"] },
  { id: "ir-hidden", hidden: true, members: ["p/chat"], placed: ["p/chat"] },
  { id: "child", members: ["p/plain"], placed: ["p/plain"] },
] };
const filters = { "ir-main": { noChat: true }, "ir-manual": { noChat: true }, "ir-hidden": { noChat: true } };
const matchRefs = { "ir-main": ["p/chat"] };
const out = pruneChatOnlyMembers(base, rows, filters, {}, matchRefs);
assert.deepEqual(out.config.groups[0].members, ["p/plain", "group/child"]);
assert.deepEqual(out.config.groups[0].placed, ["p/plain", "group/child"]);
assert.deepEqual(out.config.groups[0].off, ["p/chat"], "match rule is preserved and chat ref is automatically off");
assert.deepEqual(out.config.groups[1].members, ["p/plain"], "manual off remains untouched");
assert.deepEqual(out.config.groups[2], base.groups[2], "native group is untouched");
assert.deepEqual(out.config.groups[3].members, [], "hidden IR groups are still pruned when noChat is enabled");
assert.deepEqual(out.config.groups[3].placed, []);
assert.deepEqual(out.autoOff, { "ir-main": ["p/chat"] });

const restored = restoreChatOnlyAutoOff(out.config, rows, { "ir-main": { noChat: false } }, out.autoOff, matchRefs);
assert.deepEqual(restored.config.groups[0].off, [], "turning noChat off removes only automatic off");
assert.deepEqual(restored.autoOff, {});
const withoutMarker = JSON.parse(JSON.stringify(out.config));
withoutMarker.groups[0].off = [];
const reasserted = pruneChatOnlyMembers(withoutMarker, rows, filters, out.autoOff, matchRefs);
assert.deepEqual(reasserted.config.groups[0].off, ["p/chat"], "auto exclusion cannot be lost while the model is still chat-only");
const clearedRows = rows.map(row => ({ ...row, models: row.models.map(m => ({ ...m, callLimit: "" })) }));
const cleared = restoreChatOnlyAutoOff(out.config, clearedRows, filters, out.autoOff, matchRefs);
assert.deepEqual(cleared.config.groups[0].off, [], "clearing chat-only also removes the automatic exclusion");
assert.deepEqual(cleared.autoOff, {});

const plan = planGroupModelSync({
  config: { groups: [{ id: "ir-selected", members: ["p/chat", "p/plain"], placed: ["p/chat", "p/plain"] }] },
  selections: { "ir-selected": ["lib/chat", "lib/plain"] },
  ownership: { "ir-selected": ["p/chat", "p/plain"] },
  rows, entries: [{ id: "lib/chat", providerId: "lib" }, { id: "lib/plain", providerId: "lib" }],
  filters: { "ir-selected": { noChat: true } }, rowsComplete: true
});
assert.ok(plan.selections["ir-selected"].includes("lib/chat"), "filtered model selection intent is retained");
assert.ok(!plan.config.groups[0].members.includes("p/chat"));

// Exercise the actual host synchronization against in-memory providers.json.
const host = readFileSync(new URL("../host.js", import.meta.url), "utf8");
const hostConfig = { groups: [
  { id: "ir-live", members: ["p/chat", "p/plain"], placed: ["p/chat", "p/plain"], match: ["p/*"] },
  { id: "ir-hidden", hidden: true, members: ["p/chat"], placed: ["p/chat"], match: ["p/*"] },
  { id: "native", members: ["p/chat"], placed: ["p/chat"], match: ["p/*"] },
] };
let configText = JSON.stringify(hostConfig), writes = 0, backups = 0;
const stored = { groupModelFilters: { "ir-live": { noChat: true }, "ir-hidden": { noChat: true } }, groupModelSelections: {}, groupModelOwnership: {} };
const hostRows = { rows: [{ providerId: "p", models: [
  { id: "chat", callLimit: "chat", realModel: { id: "lib/chat" } },
  { id: "plain", callLimit: "", realModel: { id: "lib/plain" } },
] }] };
const sandbox = {
  groupEditBusy: false, compressBusy: false, previewGroups, modelCatalog, resolveGroupEntries, normalizeModelRefs, planGroupModelSync,
  pruneChatOnlyMembers, restoreChatOnlyAutoOff, isIRGroupId: id => /^ir-[a-z0-9]/.test(id),
  loadState: async () => stored, mutateState: async fn => fn(stored),
  join: (...parts) => parts.join("/"), DIR: "plugin", DATA_DIR: "plugin", DATA_JS: "data", MODEL_LIBRARY: "library",
  readFile: async path => path === "data" ? "window.__IR_DATA__ = " + JSON.stringify(hostRows) + ";" : configText,
  readModelLibrary: async () => ({ models: [{ id: "lib/chat", providerId: "lib" }, { id: "lib/plain", providerId: "lib" }] }),
  mkdir: async () => {}, writeFile: async () => { backups++; },
  writeAtomic: async (_path, text) => { configText = text; writes++; }, clearFileCache: () => {},
  updateJob: async () => {}, log: { warn: () => {}, op: () => {} }, num: x => Number(x) || 0,
  JSON, Date, structuredClone,
};
const syncStart = host.indexOf("let groupModelsBusy=false;");
const syncEnd = host.indexOf("async function manageGroupEdit(", syncStart);
vm.runInNewContext(host.slice(syncStart, syncEnd) + ";this.sync=syncGroupModels;", sandbox);
assert.equal(await sandbox.sync({ configDir: "cfg" }, async () => {}), true, "host sync persists chat-only removal");
const saved = JSON.parse(configText);
assert.deepEqual(saved.groups[0].members, ["p/plain"]);
assert.deepEqual(saved.groups[0].off, ["p/chat"], "match remains but chat-only member is excluded");
assert.deepEqual(saved.groups[1].members, [], "hidden IR members are pruned too");
assert.deepEqual(saved.groups[1].off, ["p/chat"], "hidden match groups receive tracked exclusions");
assert.deepEqual(saved.groups[2], hostConfig.groups[2], "non-IR group remains untouched");
assert.deepEqual(stored.groupModelChatOff, { "ir-live": ["p/chat"], "ir-hidden": ["p/chat"] });
assert.equal(backups, 1);
const writesBefore = writes;
assert.equal(await sandbox.sync({ configDir: "cfg" }, async () => {}), false, "repeat sync is idempotent");
assert.equal(writes, writesBefore, "idempotent sync does not rewrite providers.json");
console.log("chat-only prune: model/account limits, IR-only removal, match auto-off, manual/native/hidden protection, reversible filters and host persistence PASS");
