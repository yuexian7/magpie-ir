import assert from "node:assert/strict";
import { createRetryRouter, restoreRetryAsked } from "../lib/upstream-retry.mjs";
// 安全回归：包括旧配置 enabled=true，不再依据共享 runtime 的文本历史改道。
for (const enabled of [true, false]) {
  const router = createRetryRouter({ enabled, pools: { "group/g": { p: { apiId: "m" }, q: { apiId: "n" } } } });
  for (const session of ["a", "b", "a"]) {
    const body = { model: "group/g:high", messages: [{ role: "user", content: "相同文字" }] };
    const before = JSON.stringify(body);
    const ctx = { session, state: { irErrorHit: "error", irUpstreamHit: "bad", irRetryGroup: "group/g" } };
    assert.equal(router.onRequest(body, ctx), undefined);
    assert.equal(router.onEvent({ error: "bad" }, ctx), undefined);
    assert.equal(router.onResponse({ error: "bad" }, ctx), undefined);
    assert.equal(JSON.stringify(body), before);
    const reply = { model: "p/m" };
    assert.equal(restoreRetryAsked(reply, ctx), reply);
    assert.equal(reply.model, "p/m");
  }
}
console.log("retry-route safety: no cross-session request rewriting");
