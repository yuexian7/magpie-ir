import assert from "node:assert/strict";
import { createRetryRouter, restoreRetryAsked } from "./lib/upstream-retry.mjs";

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("ok", name); };
const pools = {
  "group/select": {
    alpha: { apiId: "m-a" },
    beta: { apiId: "m-b" },
    gamma: { apiId: "m-c" },
  },
};
const cfg = () => ({ enabled: true, windowMs: 300000, pools, avoid: {} });
const body = (text) => ({ model: "group/select", messages: [{ role: "user", content: text }] });
const ctxFor = (provider, model) => ({ state: { irProvider: { id: provider, model }, irAccount: {} } });
const errorReply = { error: { message: "模型不可见" } };

ok("首次请求不改写模型", () => {
  const r = createRetryRouter(cfg());
  assert.equal(r.onRequest(body("你好"), {}), undefined);
});

ok("错误回复后，原样重发被改到同组另一个模型", () => {
  const r = createRetryRouter(cfg());
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("继续写代码"), ctx);
  r.onResponse(errorReply, ctx);
  // guard 已经识别了错误包装，retries 据此记录失败
  ctx.state.irErrorHit = "error";
  r.onResponse(errorReply, ctx);
  const resent = body("继续写代码"), resCtx = {};
  const out = r.onRequest(resent, resCtx);
  assert.equal(out.model, "beta/m-b");
  assert.equal(resCtx.state.irRerouteAsked, "group/select");
  const ev = restoreRetryAsked({ model: "beta/m-b", message: { model: "beta/m-b" } }, resCtx);
  assert.equal(ev.model, "group/select");
  assert.equal(ev.message.model, "group/select");
});

ok("没有错误标记时不记录失败", () => {
  const r = createRetryRouter(cfg());
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("第二次"), ctx);
  r.onResponse({ choices: [] }, ctx);
  const out = r.onRequest(body("第二次"), {});
  assert.equal(out, undefined);
});

ok("换了新消息就不是重发，不改模型", () => {
  const r = createRetryRouter(cfg());
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("第一次对话"), ctx);
  ctx.state.irErrorHit = "error";
  r.onResponse(errorReply, ctx);
  assert.equal(r.onRequest(body("另一条消息"), {}), undefined);
  // 但组里确实还有失败记录，下一条新消息仍保持原样
  assert.equal(r.onRequest(body("再一条消息"), {}), undefined);
});

ok("只有一个候选时不改模型", () => {
  const r = createRetryRouter({ enabled: true, pools: { "group/solo": { alpha: { apiId: "m-a" } } }, avoid: {} });
  const ctx = ctxFor("alpha", "m-a");
  const only = () => ({ model: "group/solo", messages: [{ role: "user", content: "x" }] });
  r.onRequest(only(), ctx);
  ctx.state.irErrorHit = "error";
  r.onResponse(errorReply, ctx);
  assert.equal(r.onRequest(only(), {}), undefined);
});

ok("全部候选都报过错时不再改道", () => {
  const r = createRetryRouter(cfg());
  const b = () => body("反复重试");
  const c1 = ctxFor("alpha", "m-a"); r.onRequest(b(), c1); c1.state.irErrorHit = "e"; r.onResponse(errorReply, c1);
  const c2 = ctxFor("beta", "m-b"); r.onRequest(b(), c2); c2.state.irErrorHit = "e"; r.onResponse(errorReply, c2);
  const c3 = ctxFor("gamma", "m-c"); r.onRequest(b(), c3); c3.state.irErrorHit = "e"; r.onResponse(errorReply, c3);
  // 供应商顺序里第一个不再报错的候选不存在了
  const ctx = {};
  const out = r.onRequest(body("反复重试"), ctx);
  assert.equal(out, undefined);
});

ok("非路由组请求不参与改道", () => {
  const r = createRetryRouter(cfg());
  const direct = () => ({ model: "alpha/m-a", messages: [{ role: "user", content: "直发" }] });
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(direct(), ctx);
  ctx.state.irErrorHit = "e";
  r.onResponse(errorReply, ctx);
  assert.equal(r.onRequest(direct(), {}), undefined);
});

ok("超过窗口后失败记录失效", () => {
  const r = createRetryRouter({ enabled: true, windowMs: 1, pools, avoid: {} });
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("窗口"), ctx);
  ctx.state.irErrorHit = "e";
  r.onResponse(errorReply, ctx);
  const start = Date.now; // 时间由内部 Date.now 决定，用 busy wait 越过 1ms 窗口
  const until = Date.now() + 5; while (Date.now() < until) {}
  assert.equal(r.onRequest(body("窗口"), {}), undefined);
});

ok("关闭开关时完全不读写", () => {
  const r = createRetryRouter({ enabled: false, pools, avoid: {} });
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("关闭"), ctx);
  ctx.state.irErrorHit = "e";
  r.onResponse(errorReply, ctx);
  assert.equal(r.onRequest(body("关闭"), {}), undefined);
});

ok("正文命中但没有工具调用才记失败", () => {
  const r = createRetryRouter(cfg());
  const ctx = ctxFor("alpha", "m-a");
  r.onRequest(body("正文异常"), ctx);
  ctx.state.irUpstreamHit = "模型不可见";
  ctx.state.irToolCall = true;
  r.onResponse({}, ctx);
  assert.equal(r.onRequest(body("正文异常"), {}), undefined);
  const ctx2 = ctxFor("alpha", "m-a");
  r.onRequest(body("正文异常"), ctx2);   // 仍然不是重发改道：上一步没记失败
  ctx2.state.irUpstreamHit = "模型不可见";
  r.onResponse({}, ctx2);
  const out = r.onRequest(body("正文异常"), {});
  assert.equal(out.model, "beta/m-b");
});

console.log("retry-route ok:", pass, "pass");
