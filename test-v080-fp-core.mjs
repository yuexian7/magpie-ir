// 0.8.0 指纹核心回归（全部离线）：
//   * 并发 2 时最多两个请求在飞，第三个等槽位且最终完成；
//   * 可重试的 HTTP 503 只重试一次，成功即止；
//   * 401 不重试；
//   * abort 后晚到的成功不能写回 done；
//   * 取消把 queued/running 全部收敛为 cancelled，且只留一个终局；
//   * preflight 的 signal 与 8 秒超时合并，取消不会被报成普通错误。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { claimRun, memoryStore, newOwner, runFingerprintRun } from "./lib/fp-run.mjs";
import { preflightFingerprint, runFingerprint } from "./lib/fingerprint.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const timeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error("超时：" + label)), ms)),
]);

let serial = 0;
async function makeRun(count = 3, tokenOffset = 0) {
  const token = 7_800_000_000 + (++serial) + tokenOffset;
  const owner = newOwner(9000 + serial);
  const challenges = [[
    ...Array.from({ length: count }, (_, i) => ({ prompt: "第 " + (i + 1) + " 题", expected_count: 3 })),
  ]];
  const store = memoryStore();
  const claimed = await claimRun(store, {
    token, owner, challenges,
    meta: { providerId: "p", modelId: "m", accountPin: "p/a" },
  });
  return { store, run: claimed.run, owner, token };
}

const okOutcome = (index) => ({
  ok: true, text: "答案是 42 和 7。", numbers: 2, ms: 10, response_model: "p/m", index,
});
const analyze = (outputs) => ({
  decision: "scored", used_outputs: outputs.length,
  results: [{ model: "m", display_name: "M", score: 1 }],
});

// ---------- 1. 并发上限 2：最大在飞 2，三条都完成 ----------
{
  const { store, run, owner } = await makeRun(3);
  let active = 0, maxActive = 0, asks = 0;
  const events = [];
  const out = await runFingerprintRun({
    store, run, owner, concurrency: 2, tries: 2, analyze,
    ask: async ({ index }) => {
      asks++;
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(35);
      active--;
      return okOutcome(index);
    },
    onProgress: (event) => events.push(event),
  });
  assert.equal(asks, 3);
  assert.equal(maxActive, 2, "并发 2 时不能同时发第三条");
  assert.equal(out.samples.every((sample) => sample.ok), true);
  assert.equal(out.analyses.length, 1);
  assert.equal(out.analyses[0].used_outputs, 3);
  const doneEvents = events.filter((event) => event.event === "attempt-done");
  assert.equal(doneEvents.length, 3, "每个样本完成都要立即发事件");
  assert.equal(new Set(doneEvents.map((event) => event.sampleIndex)).size, 3);
  assert.equal((await store.read()).phase, "done");
  console.log("ok concurrency=2 caps in-flight at 2 and completes queued sample");
}

// ---------- 2. 503 后成功：只重试一次 ----------
{
  const { store, run, owner } = await makeRun(1);
  let asks = 0;
  const events = [];
  const out = await runFingerprintRun({
    store, run, owner, concurrency: 1, tries: 2, analyze,
    retryBaseMs: 2, retryMaxMs: 8,
    ask: async ({ index }) => {
      asks++;
      if (asks === 1) return {
        ok: false, error: "HTTP 503：上游忙", httpStatus: 503, retryable: true, retryAfterMs: 1, ms: 2, index,
      };
      return okOutcome(index);
    },
    onProgress: (event) => events.push(event),
  });
  assert.equal(asks, 2, "503 只能重试一次");
  assert.equal(out.samples[0].ok, true);
  assert.equal(out.samples[0].attempts, 2);
  const saved = (await store.read()).rounds[0].samples[0];
  assert.equal(saved.state, "done");
  assert.equal(saved.tries, 2);
  assert.equal(events.filter((event) => event.event === "attempt-retry").length, 1);
  assert.equal(events.filter((event) => event.event === "attempt-done").length, 1);
  console.log("ok 503 retries exactly once and succeeds");
}

// ---------- 3. 401 不重试 ----------
{
  const { store, run, owner } = await makeRun(1);
  let asks = 0;
  const out = await runFingerprintRun({
    store, run, owner, concurrency: 1, tries: 2, analyze,
    retryBaseMs: 2, retryMaxMs: 8,
    ask: async ({ index }) => {
      asks++;
      return { ok: false, error: "HTTP 401：未授权", httpStatus: 401, retryable: false, ms: 1, index };
    },
  });
  assert.equal(asks, 1, "401 不能重试");
  assert.equal(out.samples[0].ok, false);
  assert.equal(out.samples[0].attempts, 1);
  const saved = (await store.read()).rounds[0].samples[0];
  assert.equal(saved.state, "failed");
  assert.equal(saved.retryable, false);
  assert.ok(out.error.includes("401"));
  console.log("ok 401 is not retried");
}

// ---------- 4. abort 后晚到的成功不能写 done ----------
{
  const { store, run, owner } = await makeRun(1);
  const ac = new AbortController();
  let resolveLate;
  let askStarted = false;
  let analyzed = 0;
  const events = [];
  const late = new Promise((resolve) => { resolveLate = resolve; });
  const started = Date.now();
  const pending = runFingerprintRun({
    store, run, owner, concurrency: 1, tries: 2, signal: ac.signal,
    ask: async () => { askStarted = true; return late; },
    analyze: (outputs) => { analyzed++; return analyze(outputs); },
    onProgress: (event) => events.push(event),
  });
  while (!askStarted) await sleep(5);
  ac.abort();
  const out = await timeout(pending, 1000, "取消后运行器应解除等待");
  const elapsed = Date.now() - started;
  assert.equal(out.cancelled, true);
  assert.ok(elapsed < 500, "请求不理会 abort 时也不能拖住取消");
  resolveLate(okOutcome(0));
  await sleep(30);
  const saved = await store.read();
  assert.equal(saved.phase, "cancelled");
  assert.equal(saved.rounds[0].samples[0].state, "cancelled");
  assert.equal(out.samples[0].ok, false);
  assert.equal(analyzed, 0);
  assert.equal(events.some((event) => event.event === "attempt-done"), false, "晚到成功不能发 done 事件");
  console.log("ok late success after abort is dropped");
}

// ---------- 5. 取消时 queued/running 全部收敛，且只有一个终局 ----------
{
  const { store, run, owner } = await makeRun(3);
  const ac = new AbortController();
  let firstStarted = false;
  let analyzed = 0;
  const events = [];
  const pending = runFingerprintRun({
    store, run, owner, concurrency: 1, tries: 2, signal: ac.signal,
    ask: async () => { firstStarted = true; return new Promise(() => {}); },
    analyze: (outputs) => { analyzed++; return analyze(outputs); },
    onProgress: (event) => events.push(event),
  });
  while (!firstStarted) await sleep(5);
  ac.abort();
  ac.abort();
  const out = await timeout(pending, 1000, "取消 queued 样本");
  assert.equal(out.cancelled, true);
  const saved = await store.read();
  assert.equal(saved.phase, "cancelled");
  assert.deepEqual(saved.rounds[0].samples.map((sample) => sample.state), ["cancelled", "cancelled", "cancelled"]);
  assert.equal(analyzed, 0);
  assert.equal(out.samples.every((sample) => !sample.ok), true);
  const cancelledEvents = events.filter((event) => event.event === "cancelled");
  assert.equal(cancelledEvents.length, 3, "每条被取消的样本都要立即发事件");
  assert.equal(cancelledEvents.every((event) => event.sampleState === "cancelled"), true);
  console.log("ok cancellation settles every queued/running sample exactly once");
}

// ---------- 6. preflight 的取消优先于超时 ----------
{
  const sockets = new Set();
  const server = createServer((req, res) => {
    sockets.add(req.socket);
    // 故意不回：让请求停在 fetch 里，只能靠 signal 结束。
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const ac = new AbortController();
  const pending = preflightFingerprint({
    url, providerId: "p", modelApiId: "m", timeoutMs: 5000, signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 20);
  const out = await timeout(pending, 1000, "preflight 取消");
  assert.equal(out.ok, false);
  assert.equal(out.cancelled, true);
  assert.equal(out.code, "cancelled");
  assert.equal(out.error, "已取消");
  server.closeAllConnections?.();
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  console.log("ok preflight cancellation wins over timeout");
}

// ---------- 7. runFingerprint 接受 concurrency，不写死 ROUND_SIZE ----------
{
  let active = 0, maxActive = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ model: "p/m", choices: [{ delta: { content: "42, 7" }, finish_reason: "stop" }] }) + "\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
        active--;
      }, 35);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const detector = { analyze: (outputs) => ({ decision: "scored", used_outputs: outputs.length, results: [{ model: "m", score: 1 }] }) };
  const out = await runFingerprint({ url, model: "p/m", rounds: 1, detector, concurrency: 2, tries: 1 });
  assert.equal(out.samples.length, 3);
  assert.equal(out.samples.every((sample) => sample.ok), true);
  assert.equal(maxActive, 2, "runFingerprint 必须把 concurrency=2 传到核心");
  server.close();
  console.log("ok runFingerprint threads concurrency into the worker pool");
}

console.log("fingerprint v0.8.0 core ok");
