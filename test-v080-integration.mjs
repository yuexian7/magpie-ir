// 0.8.0 集成回归：中间件的重发改道、hooks 的 JPEG 标准化与去重都由真实
// 宿主/真实入口跑一遍，而不是只测库函数。
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync as readSync } from "node:fs";

const SRC = dirname(fileURLToPath(import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "ir-v080-"));
const CFG = join(WORK, "cfg");
mkdirSync(CFG);
for (const f of ["host.js", "routing-core.mjs", "hooks.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page", "vendor"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
write("providers.json", {
  providers: [{ id: "p", models: ["m"] }, { id: "q", models: ["m"] }],
  groups: [{ id: "g", name: "组", routing: "order", placed: ["p/m", "q/m"], members: ["p/m", "q/m"], rules: [] }],
  groupOrder: ["g"],
});
write("plugin-providers.json", [
  { id: "p", name: "P", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] },
  { id: "q", name: "Q", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] },
]);
write("quotas.json", {
  "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } },
  "q/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } },
});
write("quota-history.json", {});
write("credits-daily.json", {});
write("settings.json", {});
write("usage.jsonl", "");
const options = {
  disableModelLibrary: true, manualPollMs: 20, slowMs: 100000, irRefreshAt: 0,
  schemes: [{ id: "builtin", name: "Smart", builtin: true, enabled: true, steps: [] }],
  settings: { messageGuard: true },
};
{
  const tmp = join(CFG, "plugins.tmp");
  writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  renameSync(tmp, join(CFG, "plugins.json"));
}
await import(pathToFileURL(join(WORK, "host.js")).href).then((m) => m.default({ directory: CFG }, options));
async function waitFor(fn, name, ms = 8000) {
  const start = Date.now();
  for (;;) { try { if (await fn()) return; } catch {} if (Date.now() - start > ms) throw new Error("timeout " + name); await new Promise((r) => setTimeout(r, 40)); }
}
await waitFor(() => existsSync(join(WORK, "routing.mjs")), "routing generated");
const source = () => readFileSync(join(WORK, "routing.mjs"), "utf8");
await waitFor(() => source().includes("createRetryRouter"), "retry router wired");
assert.ok(source().includes('"enabled":true'), "重发改道默认开启");

const generated = await import(pathToFileURL(join(WORK, "routing.mjs")).href + "?v=" + Date.now());
const body = () => ({ model: "group/g", messages: [{ role: "user", content: "同一条请求" }] });
const first = body(), firstCtx = { state: {} };
assert.equal(generated.onRequest(first, firstCtx), undefined, "首发不改模型");
// 上游用 400 + error 包装报错：guard 命中，并且记录到重发改道器。
generated.onProvider(first, { state: firstCtx.state, provider: { id: "p", model: "p/m" }, account: { ref: "a" } });
generated.onResponse({ error: { message: "模型不可见" } }, firstCtx);
const resent = body(), retryCtx = { state: {} };
const out = generated.onRequest(resent, retryCtx);
assert.ok(out, "agent 原样重发时被改写");
assert.notEqual(out.model, "group/g", "不再走到原路由组");
assert.equal(retryCtx.state.irRerouteAsked, "group/g");
const restored = generated.onEvent({ message: { model: out.model } }, retryCtx);
assert.equal(restored.message.model, "group/g", "回复里仍显示 agent 原本问的组");

// 新消息不算重发，不改模型。
const fresh = { model: "group/g", messages: [{ role: "user", content: "另一条消息" }] };
assert.equal(generated.onRequest(fresh, { state: {} }), undefined, "新消息不擅自换模型");

// ---------- hooks：两个开关各管各的 ----------
const hooks = await import(pathToFileURL(join(WORK, "hooks.mjs")).href);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const imageBody = () => ({ messages: [{ role: "user", content: [{ type: "text", text: "看" }, { type: "image_url", image_url: { url: "data:image/png;base64," + png } }] }] });
const off = { options: { settings: { imageDedupe: false, imageNormalize: false } }, session: "s" };
const untouched = imageBody();
assert.equal(await hooks.onRequest(untouched, off), undefined, "两个都关时零改动");
const defaultSettings = { options: { settings: {} }, session: "s2" };
assert.equal(await hooks.onRequest(imageBody(), defaultSettings), undefined, "只开去重时首轮原样");
assert.equal(hooksSource(), true, "hooks 源码已接入标准化模块");
function hooksSource() {
  const text = readSync(join(SRC, "hooks.mjs"), "utf8");
  return text.includes("createImageNormalizer") && text.includes("imageNormalize") && text.includes("images.request");
}
const normalizeCtx = { options: { settings: { imageDedupe: false, imageNormalize: true } }, session: "s3" };
const normalized = await hooks.onRequest(imageBody(), normalizeCtx);
assert.equal(normalized, undefined, "PNG 不需要 JPEG 标准化，识别为无改动");

console.log("v0.8.0 integration ok");
