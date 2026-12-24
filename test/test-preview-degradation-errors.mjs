import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeAvoidReason, recordAvoid, readAvoidInfo, compactAvoid } from "../lib/avoid-journal.mjs";
import * as IRClassification from "../lib/classification.mjs";

const app = readFileSync("page/app.js", "utf8");
const source = app.slice(app.indexOf("  function samePreviewModel("), app.indexOf("  function previewGroupContext("));
const finite = v => typeof v === "number" && Number.isFinite(v);
const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const compute = new Function("finite", "hasOwn", "window", source + ";return computeGroupPreview;")(finite, hasOwn, { IRClassification });
const now = Date.parse("2026-12-24T05:00:00Z"), minute = 60_000;
function preview(avoid, avoidInfo = {}, resting = false) {
  return compute({ id: "g", nowMs: now, models: [
    { provider: "p", model: "m", placed: "p/m", resting },
    { provider: "q", model: "n", placed: "q/n" },
  ], routingData: { avoid, avoidInfo } }, { steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] });
}
const expiry = until => new Date(until).toLocaleString("zh-CN", { hour12: false });
const malicious = "Authorization: Bearer sk-secret <script>token</script> https://user:pass@example.test/?api_key=secret";
let result = preview({ "p|m": now + minute }, { "p|m": { source: "plugin", reason: malicious, until: now + 9 * minute } });
assert.deepEqual(result.order, [1, 0]);
assert.equal(result.deferredWhy[0], "插件判定上游异常；本次队尾保留至：" + expiry(now + minute), "用生效 avoid 截止，不用过时 metadata 的 until");
assert.ok(!result.deferredWhy[0].includes("secret"));
for (const status of [400, 401, 403, 404, 422, 429, 500, 503]) {
  result = preview({ p: now + minute }, { p: { source: "magpie", status, hard: true, reason: malicious } });
  assert.ok(result.deferredWhy[0].includes(String(status)));
  assert.ok(result.deferredWhy[0].includes(expiry(now + minute)));
  assert.ok(!result.deferredWhy[0].includes("secret"));
}
result = preview({ p: now + minute }, { p: { source: "magpie", status: 0 } });
assert.ok(result.deferredWhy[0].includes("连接失败"));
result = preview({ p: now + minute }, { p: { source: "magpie", status: 999999 } });
assert.ok(!result.deferredWhy[0].includes("999999"));
const safe = "插件判定上游异常";
result = preview({ "p|m": now + minute }, { "p|m": { source: "plugin", reason: safe } });
assert.ok(result.deferredWhy[0].startsWith(safe));
result = preview({ "p|m": now + minute, p: now + 2 * minute }, {
  "p|m": { source: "plugin", reason: safe }, p: { source: "magpie", status: 429 },
});
assert.ok(result.deferredWhy[0].startsWith("magpie 记录到 429 限流"), "两级并存采用更晚的有效避让及其原因");
assert.ok(result.deferredWhy[0].endsWith(expiry(now + 2 * minute)));
for (const until of [now - 1, now]) {
  result = preview({ "p|m": until }, { "p|m": { source: "plugin", reason: safe } });
  assert.deepEqual(result.deferred, []);
  assert.deepEqual(result.order, [0, 1]);
}
result = preview({}, {}, true);
assert.equal(result.deferredWhy[0], "在 magpie 里暂停使用", "手动暂停不伪造截止时间");
assert.equal(safeAvoidReason(safe), safe);
assert.equal(safeAvoidReason(malicious), "插件判定上游异常");
assert.equal(safeAvoidReason(safe + " " + malicious), "插件判定上游异常");

const dir = await mkdtemp(join(tmpdir(), "ir-preview-errors-"));
try {
  const file = join(dir, "avoid.jsonl");
  await recordAvoid(file, "p", "m", now + minute, malicious);
  assert.ok(!(await readFile(file, "utf8")).includes("secret"), "新记录落盘前去掉任意正文");
  await writeFile(file, JSON.stringify({ key: "p|m", until: now + minute, reason: malicious }) + String.fromCharCode(10));
  assert.equal((await readAvoidInfo(file, now))["p|m"].reason, "插件判定上游异常", "旧记录进入 host payload 前净化");
  await compactAvoid(file, now);
  assert.ok(!(await readFile(file, "utf8")).includes("secret"), "压缩不保留旧敏感原因");
} finally { await rm(dir, { recursive: true, force: true }); }
console.log("preview degradation errors: safe reason, effective expiry, dual scope, expired recovery, journal privacy ok");
