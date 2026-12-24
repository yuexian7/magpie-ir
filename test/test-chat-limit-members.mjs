import assert from "node:assert/strict";
import { buildChatOnlyByGroup, previewGroups } from "../lib/route-preview.mjs";

const rows = [
  { providerId: "p", models: [{ id: "internal", apiId: "chat", free: true }, { id: "other" }, { id: "gone", off: true }] },
  { providerId: "q", models: [{ id: "chat", type: "free", free: false }] },
];
const limits = { "p|internal": { limit: "chat" }, "q|chat": { limit: "chat" }, "p|gone": { limit: "chat" } };
const groups = [
  { id: "select", members: [], match: ["*"], routing: "magpie-intelligent-routing/Smart" },
  { id: "direct", members: ["magpie/p/internal:high", "p/chat", "p/gone"] },
  { id: "inner", match: ["p/*"] },
  { id: "outer", members: ["group/inner", "p/chat", "group/outer"] },
  { id: "placed-only", placed: ["p/chat"] },
  { id: "free", match: ["free:*"], routing: "IR/Smart" },
  { id: "off", match: ["*"], off: ["p/internal"] },
  { id: "hidden", match: ["*"], hidden: true },
  { id: "disabled", match: ["*"], disabled: true },
  { id: "hidden-child", members: ["group/hidden", "group/disabled"] },
  { id: "manual", members: ["p/chat", "q/chat"], routing: "manual", pick: "q/chat" },
  { id: "bad", match: ["re:["] },
];
const before = JSON.stringify({ rows, groups, limits });
const result = buildChatOnlyByGroup(groups, rows, limits);
assert.deepEqual(result.select, ["p|internal", "q|chat"]);
assert.deepEqual(result.direct, ["p|internal"]);
assert.deepEqual(result.inner, ["p|internal"]);
assert.deepEqual(result.outer, ["p|internal"]);
assert.deepEqual(result.free, ["p|internal"]);
assert.deepEqual(result.off, ["q|chat"]);
assert.deepEqual(result.manual, ["q|chat"]);
for (const id of ["placed-only", "hidden", "disabled", "hidden-child", "bad"]) assert.equal(result[id], undefined, id);
assert.deepEqual(buildChatOnlyByGroup(groups, rows, limits, "ir"), { select: ["p|internal", "q|chat"], free: ["p|internal"] });
assert.deepEqual(buildChatOnlyByGroup(groups, [], limits), {});
assert.deepEqual(buildChatOnlyByGroup(null, null, null), {});
assert.equal(JSON.stringify({ rows, groups, limits }), before);
assert.equal(previewGroups([{ id: "legacy", placed: ["p/chat"] }], rows)[0].models.length, 1, "legacy preview compatibility");
const chain = Array.from({ length: 12 }, (_, i) => ({ id: "g" + i, members: i === 11 ? ["p/chat"] : ["group/g" + (i + 1)] }));
assert.equal(buildChatOnlyByGroup(chain, rows, limits).g0, undefined, "bounded nesting");
const special = buildChatOnlyByGroup([{ id: "__proto__", match: ["p/*"] }], rows, limits);
assert.equal(Object.getPrototypeOf(special), Object.prototype);
assert.deepEqual(special.__proto__, ["p|internal"]);
console.log("chat-limit member configuration regression passed; not an execution-order test");
