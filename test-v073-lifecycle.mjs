import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
const roots = [];
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let value = null;
    try { value = await fn(); } catch { value = null; }
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timeout");
};
let hits = 0, delay = 0;
const pins = [];
// 0.7.5：指纹先查 /v1/magpie/accounts 拿账号 pin，再带 X-Magpie-Account
// 发题。只有 POST 才算「发了一道题」；GET 是核对，不计入 hits。
const server = createServer((req, res) => {
  if (req.method === "GET" && String(req.url || "").startsWith("/v1/magpie/accounts")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ provider: "p", id: "a1", pin: "p/a1", label: "a", user: "a", on: true, models: [{ id: "p/m" }] }] }));
    return;
  }
  req.resume(); req.on("end", () => {
    hits++;
    pins.push(req.headers["x-magpie-account"]);
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ model: "p/m", choices: [{ delta: { content: "答案是 42 和 7。" } }] }) + "\n\n");
      res.write("data: [DONE]\n\n"); res.end();
    }, delay);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const gateway = "http://127.0.0.1:" + server.address().port;
const detector = { builtAt: "2027-01-01T00:00:00.000Z", analyze: (outputs) => ({ decision: "scored", used_outputs: outputs.length, results: [{ model: "x", display_name: "X", score: 0.9 }] }) };
function workspace(name) {
  const work = mkdtempSync(join(tmpdir(), name)); roots.push(work);
  const cfg = join(work, "cfg"); mkdirSync(cfg);
  for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(work, f));
  for (const d of ["lib", "page", "vendor"]) cpSync(join(SRC, d), join(work, d), { recursive: true });
  const write = (file, value) => writeFileSync(join(cfg, file), JSON.stringify(value, null, 2));
  write("providers.json", { providers: [{ id: "p", models: ["m"] }], groups: [], groupOrder: [] });
  write("plugin-providers.json", [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] }]);
  write("quotas.json", {}); write("quota-history.json", {}); write("credits-daily.json", {}); write("settings.json", {});
  writeFileSync(join(cfg, "usage.jsonl"), "");
  return { work, cfg };
}
function publisher(cfg) {
  return (options) => {
    const { fpTestDetector, fpTestBankLoader, ...plain } = options;
    const tmp = join(cfg, "plugins.tmp");
    writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: join(cfg, ".."), options: plain }] }));
    renameSync(tmp, join(cfg, "plugins.json"));
  };
}
const base = (token) => ({ disableModelLibrary: true, manualPollMs: 20, quotaPollMs: 60000, irRefreshAt: 0,
  fingerprintGateway: gateway, irFingerprint: { token, providerId: "p", modelId: "m", modelName: "M", rounds: 1 },
  schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }], settings: {} });

try {
  // 参考库准备阶段取消：loader 被人为停住，取消必须直接终局且不能发任何题。
  {
    const { work, cfg } = workspace("ir-v073-bank-");
    const publish = publisher(cfg);
    let release;
    const barrier = new Promise((resolve) => { release = resolve; });
    const token = 7_100_000_001;
    const options = { ...base(token), fpTestBankLoader: () => barrier };
    publish(options);
    const host = (await import(pathToFileURL(join(work, "host.js")).href)).default;
    const plugin = host({ directory: cfg }, options);
    const jobs = () => readJson(join(work, ".ir-jobs.json")) || {};
    await waitFor(() => jobs().fingerprint?.stage === "bank" ? true : null);
    publish({ ...options, irFingerprintCancel: { token: token + 1, of: token } });
    const cancelled = await waitFor(() => jobs().fingerprint?.phase === "cancelled" ? jobs().fingerprint : null, 3000);
    assert.equal(cancelled.token, token);
    assert.equal(hits, 0);
    assert.equal(readJson(join(work, ".ir-state.json")).lastFingerprint, token);
    assert.equal(existsSync(join(work, ".ir-fp-run.json")), false);
    release({ detector, builtAt: detector.builtAt });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(jobs().fingerprint.phase, "cancelled");
    assert.equal(hits, 0);
    await plugin.dispose();
    console.log("ok bank preparation cancellation has no requests or late writes");
  }

  // options.set 重建宿主不是用户取消：dispose 中断旧请求、释放 owner，下一实例立即续跑。
  {
    const { work, cfg } = workspace("ir-v073-restart-");
    const publish = publisher(cfg);
    const token = 7_100_000_002;
    const options = { ...base(token), fpTestDetector: detector };
    publish(options); hits = 0; delay = 2000;
    const host = (await import(pathToFileURL(join(work, "host.js")).href)).default;
    const first = host({ directory: cfg }, options);
    await waitFor(() => hits >= 3 ? true : null);
    // 每个请求都必须带账号 pin（URL 编码后的 “p/a1”），否则 magpie 会自己路由。
    assert.equal(pins.length, 3);
    assert.equal(pins.every((p) => decodeURIComponent(String(p || "")) === "p/a1"), true);
    await first.dispose();
    const handoff = readJson(join(work, ".ir-fp-run.json"));
    assert.equal(handoff.phase, "running");
    assert.equal(handoff.owner.at, 0);
    assert.equal(handoff.rounds[0].samples.some((s) => s.state === "done"), false);
    assert.equal(readJson(join(work, ".ir-state.json")).lastFingerprint || 0, 0);

    hits = 0; delay = 0;
    const second = host({ directory: cfg }, options);
    const jobs = () => readJson(join(work, ".ir-jobs.json")) || {};
    const done = await waitFor(() => jobs().fingerprint?.phase === "done" ? jobs().fingerprint : null, 5000);
    assert.equal(done.token, token);
    assert.equal(hits, 3);
    // 先等终局收尾：job 写 done 之后才清理运行文件，不能在这两步之间检查。
    await waitFor(() => !existsSync(join(work, ".ir-fp-run.json")) ? true : null, 3000);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(jobs().fingerprint.phase, "done");
    await second.dispose();
    console.log("ok restart handoff resumes immediately and late writes stay done");
  }
} finally {
  server.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
console.log("fingerprint v0.7.3 lifecycle ok");
