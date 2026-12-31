import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ruleTargetShadowing, ruleShadowNotices } from "../lib/route-preview.mjs";

const now = Date.now();
const row = (providerId, models) => ({ providerId, account: providerId, totalLeft: 1000, models });
const model = (id) => ({ id, apiId: id, type: "freePlan", price: 0.006, totalTokens: 1000, expireAt: now + 86400000 });
const rows = [row("pa", [model("am")]), row("pb", [model("bm")]), row("pc", [model("cm")])];
const groups = [
  { id: "all", name: "All", routing: "ir/smart", members: ["pa/am", "pb/bm", "pc/cm"] },
  { id: "easy", name: "Easy", routing: "ir/cheap", members: ["pb/bm", "pc/cm"] },
  { id: "parent", name: "General", routing: "order", members: ["group/all", "group/easy"], rules: [{ use: "group/easy", intent: "轻量" }] },
];
const shadow = ruleTargetShadowing(groups, rows);
const notices = ruleShadowNotices(shadow, (id) => (groups.find((g) => g.id === id) || {}).name || id);
assert.equal(notices.parent.length, 1);
assert.ok(notices.parent[0].includes("第 1 条规则") && notices.parent[0].includes("Easy") && notices.parent[0].includes("2 个模型") && notices.parent[0].includes("成员列表顺序"), notices.parent[0]);
assert.equal(notices.easy.length, 1);
assert.ok(notices.easy[0].includes("General") && notices.easy[0].includes("第 1 条规则") && notices.easy[0].includes("2 个模型") && notices.easy[0].includes("预览"), notices.easy[0]);
assert.deepEqual(notices.all, undefined, "unrelated group has no notice");
assert.deepEqual(ruleShadowNotices(null), {});
assert.deepEqual(ruleShadowNotices([{ id: "x", target: "y", rule: 1, shadowed: [] }]), {}, "nothing shadowed yields no notice");
const fallback = ruleShadowNotices(shadow, () => { throw new Error("boom"); });
assert.ok(fallback.parent[0].includes("easy") && fallback.parent[0].includes("all") === false, "name lookup failure falls back to group ids");

const app = readFileSync("page/app.js", "utf8"), css = readFileSync("page/app.css", "utf8"), host = readFileSync("host.js", "utf8");
assert.ok(host.includes("ruleTargetShadowing, ruleShadowNotices"), "host imports both diagnostics");
assert.ok(host.includes("const shadowNotices = ruleShadowNotices(ruleShadowing, shadowGroupName);"), "host builds notices");
assert.ok(host.includes("ruleShadowing,") && host.includes("ruleShadowNotices: shadowNotices,"), "payload carries diagnostics");
assert.ok(host.includes("ruleShadowNotices: shadowNotices[g.id] || []") && host.includes("previewGroups: resolvedPreview.map") && host.includes("currentGroups: publicGroups.map"), "groups carry their notices");
assert.ok(app.includes("raw.ruleShadowNotices") && app.includes("g.ruleShadowNotices") && app.includes("ruleShadowNotices||[]"), "native preview, group preview and group cards all show notices");
assert.ok(!app.includes("function ruleShadowNotes"), "page must not depend on helpers outside sliced render functions");
assert.ok(css.includes(".rp-warn") && css.includes(".group-rule-warn"), "warning styles must exist");
console.log("rule subgroup shadow UI: parent/target notices, fallback names, host payload wiring and styles PASS");