// Isolated request-model-hint prototype tests. All request/config data is fake.
// No host instance, real config, accounts, network, fixture files or cleanup.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { routingSource } from "../lib/routing-source.mjs";
import { auditTree, importSpecifiers } from "../lib/middleware-audit.mjs";
import { clearChatOnly, markChatOnly } from "../routing-core.mjs";

const ROOT_URL = new URL("../", import.meta.url);
const data = {
  schemes: [{ slug: "s", name: "Fake order", enabled: true, steps: [{ billing: "any", sort: "order", filter: "any", account: "any" }] }],
  pools: {}, providers: {}, avoid: {}, aliases: [],
  guard: { enabled: false, messageEnabled: false, keywords: [], messageKeywords: [] },
  retry: { enabled: false },
  compact: { enabled: false, group: "compact", groupRules: ["ruled"],
    groups: { g: "g", Alpha: "g", alpha: "g", compact: "compact", ruled: "ruled", Later: "later", later: "later" } },
  chatOnly: { g: ["p|api/a", "q|plain"], compact: ["c|compact/model"], ruled: ["r|rule/model"], later: ["l|later/model"] },
};
let sequence = 0;
async function load(patch = {}) {
  const source = routingSource({ ...data, ...patch });
  // Only rewrite static import specifiers for data: ESM resolution. Hook code
  // stays intact: tests execute the actual generator's onRequest, not a regex copy.
  let moduleSource = source;
  for (const specifier of importSpecifiers(source)) {
    moduleSource = moduleSource.split(JSON.stringify(specifier)).join(JSON.stringify(new URL(specifier, ROOT_URL).href));
  }
  moduleSource += "\n// independent fixture " + (++sequence);
  return { source, module: await import("data:text/javascript;charset=utf-8," + encodeURIComponent(moduleSource)) };
}
const generated = await load();
const hooks = generated.module;
assert.equal(hooks.requestModelHints, true);
assert.ok(generated.source.includes("export const requestModelHints = true;"));
assert.ok(!generated.source.includes("markChatOnly") && !generated.source.includes("clearChatOnly"));
assert.deepEqual(await auditTree({ root: fileURLToPath(new URL("../", import.meta.url)),
  entry: fileURLToPath(new URL("../routing.mjs", import.meta.url)), source: generated.source,
  readFile: (file) => readFile(file, "utf8") }), []);
let checks = 5;

function invoke(module, body, extra = {}) {
  const before = JSON.stringify(body), calls = [];
  const ctx = { state: {}, deferModel(...args) { calls.push(args); }, ...extra };
  const returned = module.onRequest(body, ctx);
  return { body, before, calls, ctx, returned };
}
function unmodified(result, expected = []) {
  assert.equal(result.returned, undefined, "hint-only onRequest keeps undefined return");
  assert.equal(JSON.stringify(result.body), result.before, "no private body fields or rewrite");
  assert.deepEqual(result.calls, expected);
  assert.ok(result.calls.every((args) => args.length === 3 && args.every((value) => typeof value === "string")));
  checks += 4;
}
const pair = [];
// Interleaved requests, a reused ctx and separate module instances cannot share marks.
for (const request of [
  { model: "group/g", tools: [{}] },
  { model: "group/g", messages: [{ role: "user", content: "hello" }] },
  { model: "Alpha", tool_choice: { type: "function", function: { name: "f" } } },
  { model: "group/g", tools: [], tool_choice: "none" },
  { model: "magpie/group/g:high[1m]", functions: [{ name: "f" }] },
  { model: "alpha", tools: [{}] },
]) unmodified(invoke(hooks, request), request.tools?.length || request.functions?.length || request.tool_choice && request.tool_choice !== "none" ? pair : []);
const reused = { state: {} }, reusedCalls = [];
reused.deferModel = (...args) => reusedCalls.push(args);
hooks.onRequest({ model: "group/g", tools: [{}] }, reused);
hooks.onRequest({ model: "group/g" }, reused);
assert.deepEqual(reusedCalls, pair); checks++;
unmodified(invoke((await load()).module, { model: "group/g" }));

// All three tool signals agree with the archive scanner. Empty/non-array signals don't match.
for (const shape of [{ tools: [{}] }, { functions: [{}] }, { tool_choice: "auto" }, { tool_choice: "required" }, { tools: [], tool_choice: "auto" }]) {
  unmodified(invoke(hooks, { model: "group/g", ...shape }), pair);
}
for (const shape of [{}, { tools: [] }, { tools: null }, { tools: "f" }, { functions: [] }, { functions: {} }, { tool_choice: null }, { tool_choice: "none" }]) {
  unmodified(invoke(hooks, { model: "group/g", ...shape }));
}
for (const model of ["p/api/a", "missing", "group/missing", "magpie/p/api/a", "group/g:invalid", "group/"]) {
  unmodified(invoke(hooks, { model, tools: [{}] }));
}
// No group alias guessing: ambiguous/unregistered names must be absent from the host map.
unmodified(invoke(hooks, { model: "Ambiguous", tools: [{}] }));
unmodified(invoke(hooks, { model: "group/g", tools: [{}] }, { deferModel: undefined }));
unmodified(invoke(hooks, { model: "group/g", tools: [{}] }, { deferModel: true }));
const absentCtxBody = { model: "group/g", tools: [{}] }, absentBefore = JSON.stringify(absentCtxBody);
assert.equal(hooks.onRequest(absentCtxBody), undefined);
assert.equal(JSON.stringify(absentCtxBody), absentBefore); checks += 2;

for (const chatOnly of [undefined, {}, { g: [] }]) {
  const empty = await load({ chatOnly });
  assert.equal(empty.module.requestModelHints, false); checks++;
  unmodified(invoke(empty.module, { model: "group/g", tools: [{}] }));
}
const partial = (await load({ chatOnly: { g: [null, 1, {}, "bad", "|bad", "p|", "p|api/a"] } })).module;
unmodified(invoke(partial, { model: "group/g", tools: [{}] }), []);
const throwsBody = { model: "group/g", tools: [{}] }, throwsBefore = JSON.stringify(throwsBody);
assert.equal(hooks.onRequest(throwsBody, { deferModel() { throw new Error("fake failure"); } }), undefined);
assert.equal(JSON.stringify(throwsBody), throwsBefore); checks += 2;

// Compaction changes the model for its preexisting reason, then registers ONLY that final group.
const compressed = (await load({ compact: { ...data.compact, enabled: true } })).module;
const compact = invoke(compressed, { model: "Alpha", tools: [{}], system: "You are a context summarization agent." });
assert.equal(compact.returned, compact.body);
assert.equal(compact.body.model, "group/compact");
assert.equal(compact.ctx.state.irCompactAsked, "Alpha");
assert.deepEqual(compact.calls, []);
assert.deepEqual(Object.keys(compact.body).sort(), ["model", "system", "tools"]);
assert.equal(compressed.onEvent({ model: "group/compact" }, compact.ctx).model, "Alpha"); checks += 6;
const plainCompact = invoke(compressed, { model: "Alpha", system: "You are a context summarization agent." });
assert.equal(plainCompact.returned, plainCompact.body);
assert.equal(plainCompact.body.model, "group/compact");
assert.deepEqual(plainCompact.calls, []); checks += 3;
const oldCompact = invoke(compressed, { model: "Alpha", tools: [{}], system: "You are a context summarization agent." }, { deferModel: undefined });
assert.equal(oldCompact.body.model, "group/compact");
assert.equal(oldCompact.returned, oldCompact.body); checks += 2;
unmodified(invoke(compressed, { model: "group/ruled", tools: [{}], system: "You are a context summarization agent." }), []);
unmodified(invoke(compressed, { model: "group/compact", tools: [{}], system: "You are a context summarization agent." }), []);
const absentCompact = (await load({ compact: { ...data.compact, enabled: true }, chatOnly: { g: data.chatOnly.g } })).module;
assert.deepEqual(invoke(absentCompact, { model: "group/g", tools: [{}], system: "You are a context summarization agent." }).calls, []); checks++;

// Earlier middleware rewrite is observed; later rewrite leaves a group-bound hint.
unmodified(invoke(hooks, { model: "Later", tools: [{}] }), []);
const later = invoke(hooks, { model: "group/g", tools: [{}] });
later.body.model = "group/later";
assert.ok(later.calls.every(([group]) => group === "g"));
// Test the stated native equality boundary, not a claim that JS performs Go routing.
assert.deepEqual(later.calls.filter(([group]) => group === later.body.model.slice(6)), []); checks += 2;

// Bridge input marker removal and response guard behavior remain independent.
const bridge = invoke(hooks, { model: "group/g", tools: [{}], metadata: { __irBridge: { requestId: "a".repeat(32), sessionId: "fake-session" } } });
assert.equal(bridge.returned, bridge.body);
assert.equal(bridge.body.metadata, undefined);
assert.equal(bridge.ctx.state.irBridge.sessionId, "fake-session");
assert.deepEqual(bridge.calls, pair); checks += 4;
const guarded = (await load({ guard: { enabled: true, messageEnabled: false, keywords: ["FAKE-DENIED"], limit: 100 } })).module;
const guardCtx = { state: {}, provider: { id: "fake-guard", model: "fake-model" } };
const reply = { choices: [{ message: { content: "FAKE-DENIED" } }] };
assert.equal(guarded.onProvider({ model: "group/g" }, guardCtx), undefined);
guarded.onResponse(reply, guardCtx);
assert.ok(guardCtx.state.irUpstreamHit); checks += 2;
assert.equal(typeof guarded.onAccount, "function");
assert.equal(typeof guarded.onUsage, "function"); checks += 2;

// Strategies have no request-level marks. Legacy cache imports are harmless noops.
const seats = [{ key: "p", model: "api/a" }, { key: "q", model: "plain" }];
const first = hooks.strategies.s("group/g", seats);
assert.deepEqual(first, [0, 1]);
hooks.onRequest({ model: "group/g", tools: [{}] }, { deferModel() {} });
assert.deepEqual(hooks.strategies.s("group/g", seats), first);
markChatOnly("p", "api/a");
assert.deepEqual(hooks.strategies.s("group/g", seats), first);
clearChatOnly();
assert.deepEqual(hooks.strategies.s("group/g", seats), first); checks += 4;
console.log("chat-limit generated onRequest prototype checks passed", checks);

// New production boundary: original gateway consumes a real group rewrite, no experimental defer API.
const grouped=(await load({chatToolTargets:{g:"ir-tools-g"}})).module;
for(const request of [{model:"Alpha",tools:[{}]},{model:"group/g",functions:[{}]},{model:"magpie/group/g:high[1m]",tool_choice:"auto"}]){
 const result=invoke(grouped,request,{deferModel:undefined}); assert.equal(result.body.model,"group/ir-tools-g");assert.equal(result.returned,result.body);assert.deepEqual(result.calls,[]);
}
const ordinary=invoke(grouped,{model:"group/g"});unmodified(ordinary);
unmodified(invoke(grouped,{model:"p/api/a",tools:[{}]}));
console.log("tool-group rewrite and ordinary request isolation passed");