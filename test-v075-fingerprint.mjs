// 0.7.5 指纹回归（全部离线，用本地假网关）：
//   * 发题前查 /v1/magpie/accounts，按「能请求该模型」的账号取 pin；
//   * 请求必须带 X-Magpie-Account，没有 pin 时不发请求；
//   * 响应 model 与请求不一致立即判 reroute，整轮停止；
//   * 同进程新宿主可以立即接手，不再等 12 秒 stale；
//   * 半截答案阈值与 lmfpd 对齐（max(80, ceil(expected × 0.55))）。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { preflightFingerprint, askSample } from "./lib/fingerprint.mjs";
import { claimRun, createRun, memoryStore, newOwner, runFingerprintRun } from "./lib/fp-run.mjs";

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, url: "http://127.0.0.1:" + server.address().port }));
  });
}
const json = (res, status, value) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};
const accounts = {
  data: [
    { provider: "p", id: "a1", pin: "p/a1", label: "一号", user: "one", on: true, models: [{ id: "p/m1" }] },
    { provider: "p", id: "a2", pin: "p/a2", label: "二号", user: "two", on: false, models: [{ id: "p/m1" }, { id: "p/m2" }] },
    { provider: "other", id: "x", pin: "other/x", label: "x", on: true, models: [{ id: "other/m" }] },
  ],
};

// ---------- 1. preflight ----------
{
  const seen = [];
  const { server, url } = await listen((req, res) => {
    seen.push(req.url);
    json(res, 200, accounts);
  });
  const pre = await preflightFingerprint({ url, providerId: "p", modelApiId: "m2" });
  assert.equal(pre.ok, true);
  assert.equal(pre.pin, "p/a2", "只能选能请求 m2 的账号");
  assert.equal(pre.model, "p/m2");
  assert.ok(seen[0].includes("/v1/magpie/accounts?provider=p"));
  assert.ok(seen[0].includes("models=full"));

  const prefer = await preflightFingerprint({ url, providerId: "p", modelApiId: "m1", account: "一号" });
  assert.equal(prefer.ok, true);
  assert.equal(prefer.pin, "p/a1", "指定的账号能测时优先用它");

  const partialLabel = await preflightFingerprint({ url, providerId: "p", modelApiId: "m1", account: "一" });
  assert.equal(partialLabel.ok, false, "账号片段不能误钉到另一个账号");
  accounts.data.push({provider:'p',id:'a3',pin:'p/a3',label:'一号',on:true,models:['p/m1']});
  const ambiguous = await preflightFingerprint({url,providerId:'p',modelApiId:'m1',account:'一号'});
  assert.equal(ambiguous.ok,false,"同名启用账号必须明确定位后才能发题");accounts.data.pop();

  const moved = await preflightFingerprint({ url, providerId: "p", modelApiId: "m2", account: "一号" });
  assert.equal(moved.ok, false, "指定账号测不了该模型时不能偷偷换号");
  assert.ok(/不能请求 p\/m2/.test(moved.error));
  assert.ok(/二号/.test(moved.error), "错误里要给出可用账号");

  const off = await preflightFingerprint({ url, providerId: "p", modelApiId: "m2", account: "二号" });
  assert.equal(off.ok, false, "明确选中的账号已停用也不能换号");
  assert.ok(/已停用/.test(off.error));

  const missing = await preflightFingerprint({ url, providerId: "p", modelApiId: "nope" });
  assert.equal(missing.ok, false);
  assert.ok(/没有能请求/.test(missing.error));

  const wrongProvider = await preflightFingerprint({ url, providerId: "ghost", modelApiId: "m" });
  assert.equal(wrongProvider.ok, false);
  server.close();
}
{
  const { server, url } = await listen((req, res) => json(res, 404, { error: "not found" }));
  const pre = await preflightFingerprint({ url, providerId: "p", modelApiId: "m" });
  assert.equal(pre.ok, false);
  assert.ok(/升级 magpie/.test(pre.error));
  server.close();
}

// ---------- 2. 无 pin 不发请求 ----------
{
  let hits = 0;
  const { server, url } = await listen((req, res) => { hits++; json(res, 200, {}); });
  const out = await askSample({ url, model: "p/m1", requirePin: true, challenge: { prompt: "x", expected_count: 3 }, timeoutMs: 3000 });
  assert.equal(out.ok, false);
  assert.ok(/pin/.test(out.error));
  assert.equal(hits, 0);
  server.close();
}

// ---------- 3. pin 头、usage、模型回显 ----------
{
  let pin = "", body = null;
  const { server, url } = await listen((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      pin = req.headers["x-magpie-account"];
      body = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ model: "p/m1-1017", choices: [{ delta: { content: "1, 2, 3" } }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 4 } }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const out = await askSample({ url, model: "p/m1", accountPin: "p/a1", requirePin: true, challenge: { prompt: "x", expected_count: 3 }, timeoutMs: 3000 });
  assert.equal(out.ok, true);
  assert.equal(pin, "p%2Fa1", "pin 必须按 magpie 文档做 URL 编码");
  assert.equal(body.model, "p/m1");
  assert.equal(out.response_model, "p/m1-1017");
  assert.deepEqual(out.usage, { prompt_tokens: 11, completion_tokens: 4 });
  server.close();
}

// ---------- 4. 响应模型不一致：判 reroute ----------
{
  const { server, url } = await listen((req, res) => {
    req.resume(); req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ model: "opencode-zen-free/kimi-k3", choices: [{ delta: { content: "1, 2, 3" } }] }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const out = await askSample({ url, model: "opc/kimi-k3", accountPin: "opc/a", requirePin: true, challenge: { prompt: "x", expected_count: 3 }, timeoutMs: 3000 });
  assert.equal(out.ok, false);
  assert.equal(out.reroute, true);
  assert.ok(/不是请求的/.test(out.error));
  server.close();
}

// ---------- 5. 半截答案阈值 ----------
{
  const nums = (n) => Array.from({ length: n }, (_, i) => (i % 355) + 1).join(", ");
  const { server, url } = await listen((req, res) => {
    const cut = String(req.url || "").includes("cut");
    req.resume(); req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ model: "p/m", choices: [{ delta: { content: nums(cut ? 100 : 200) }, finish_reason: "length" }] }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const bad = await askSample({ url: url + "/cut", model: "p/m", challenge: { prompt: "x", expected_count: 292 }, timeoutMs: 3000 });
  assert.equal(bad.ok, false, "100 / 292 低于 55% 阈值");
  const good = await askSample({ url, model: "p/m", challenge: { prompt: "x", expected_count: 292 }, timeoutMs: 3000 });
  assert.equal(good.ok, true);
  assert.ok(good.numbers >= 200);
  server.close();
}

// ---------- 6. 整轮遇到 reroute 立即停 ----------
{
  const store = memoryStore();
  const owner = newOwner(1001);
  const challenges = [[{ prompt: "1", expected_count: 3 }, { prompt: "2", expected_count: 3 }, { prompt: "3", expected_count: 3 }]];
  const claimed = await claimRun(store, { token: 7_500_000_001, owner, meta: { providerId: "p", modelId: "m1", accountPin: "p/a1" }, challenges });
  let asked = 0;
  const out = await runFingerprintRun({
    store, run: claimed.run, owner, tries: 1,
    ask: async ({ index, signal }) => {
      asked++;
      if (index === 0) return { ok: false, reroute: true, response_model: "other/m", error: "响应里的 model 不是请求的模型" };
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        if (timer.unref) timer.unref();
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { ok: false, error: "已取消" };
    },
    analyze: () => ({ decision: "scored", used_outputs: 1, results: [] }),
  });
  assert.equal(out.cancelled, false, "reroute 不能伪装成用户取消");
  assert.ok(/别的模型/.test(out.error), out.error);
  assert.ok(asked <= 3);
  const run = await store.read();
  assert.equal(run.phase, "error");
  assert.ok(run.rounds[0].samples.some((s) => s.reroute === true));
}

// ---------- 7. 同进程新宿主立即接手 ----------
{
  const store = memoryStore();
  const now = Date.now();
  const run = createRun({ token: 7_500_000_002, providerId: "p", modelId: "m1", accountPin: "p/a1", challenges: [[{ prompt: "x", expected_count: 3 }]] });
  run.owner = { id: "old", pid: 4242, at: now };
  await store.write(run);
  const same = await claimRun(store, { token: 7_500_000_002, owner: { id: "new", pid: 4242, at: now + 10 } });
  assert.equal(same.owned, true, "同 pid 的新宿主应立即接手");
  assert.equal(same.run.accountPin, "p/a1", "pin 要跨宿主重启保留");

  await store.write(run);
  const other = await claimRun(store, { token: 7_500_000_002, owner: { id: "far", pid: 9999, at: now + 10 } });
  assert.equal(other.owned, false, "另一个进程仍要等 stale");
}

console.log("fingerprint v0.7.5 ok");
