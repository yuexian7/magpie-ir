import assert from "node:assert/strict";
import {copyFile, mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
import vm from "node:vm";
import {downloadModelLibrary, ensureModelLibrary, readModelLibrary} from "../lib/model-library.mjs";
import {acceptLibraryJob, newerLibraryJob, terminalLibraryJob} from "../lib/library-job.mjs";

const evidence = "x".repeat(23000);
const models = Array.from({length:549}, (_, i) => ({
  id: "model-" + i,
  canonicalModelId: "vendor/model-" + i,
  name: "Model " + i,
  providerId: "vendor",
  providerName: "Vendor",
  context: 100000,
  input: ["text"],
  prices: {usd: {input: 0.1, output: 0.2, cacheRead: 0.01}, cny: {}},
  abilityIndex: 60 + (i % 30),
  // 源响应真的会带全量证据；slim 归一化必须扔掉它，否则缓存会膨胀。
  capabilityEvidence: evidence,
}));
const body = JSON.stringify({updatedAt: "2026-12-15T16:07:48.486Z", dataDate: "2026-12-15", exchangeRate: {pair: "USD/CNY", rate: 6.7}, models});
const bytes = Buffer.byteLength(body);
assert.ok(bytes > 12_500_000 && bytes < 16 * 1024 * 1024, "fixture must be ~12.5 MB, got " + bytes);

const server = createServer((req, res) => {
  if (!/^\/(big|slow)/.test(req.url || "")) { res.writeHead(404); res.end(); return; }
  const slow = req.url.startsWith("/slow");
  res.writeHead(200, {"content-type": "application/json", "content-length": Buffer.byteLength(body)});
  if (!slow) { res.end(body); return; }
  let offset = 0;
  const tick = () => {
    if (offset >= body.length) { res.end(); return; }
    const end = Math.min(offset + 64 * 1024, body.length);
    res.write(body.slice(offset, end)); offset = end;
    setTimeout(tick, 20);
  };
  tick();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;
const root = await mkdtemp(join(tmpdir(), "ir-library-cancel-"));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readJSON = async (file) => { try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; } };
const waitFor = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await wait(30); }
  throw new Error("waitFor timeout");
};
const startWorker = (token, url, extra = {}) => spawn(process.execPath, [join(root, "lib", "library-worker.mjs"), String(token), "manual"], {
  cwd: root, stdio: "ignore", env: {...process.env, IR_MODEL_LIBRARY_URL: url, ...extra},
});
const exited = (child, ms = 15000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("worker did not exit")), ms);
  child.once("error", reject);
  child.once("exit", (code, signal) => { clearTimeout(timer); resolve({code, signal}); });
});
try {
  await mkdir(join(root, "lib"), {recursive: true});
  await mkdir(join(root, "page"), {recursive: true});
  for (const name of ["model-library.mjs", "ability-sources.mjs", "ability-ranks.mjs", "library-job.mjs", "library-worker.mjs"]) await copyFile(join("lib", name), join(root, "lib", name));
  const cache = join(root, ".ir-model-library.json");
  const oldText = JSON.stringify({v: 1, updatedAt: "2026-12-13T16:07:48.517Z", dataDate: "2026-12-13", fetchedAt: 1000, count: 1, models: [{id: "old-model", name: "Old", prices: {usd: {}, cny: {}}, dimensions: {intellect: {}, production: {}}}]});
  await writeFile(cache, oldText, "utf8");
  const fixed = new Date("2026-12-14T00:00:00Z");
  await utimes(cache, fixed, fixed);
  const before = await stat(cache);

  // 1) 真实独立 worker：12.5MB 慢流中途取消，不写缓存、不覆盖旧时间。
  const child = startWorker(111, base + "/slow");
  const active = await waitFor(async () => {
    const job = await readJSON(join(root, ".ir-library-job.json"));
    return job && job.token === 111 && job.phase === "downloading" && job.receivedBytes > 0 ? job : null;
  });
  assert.ok(active.receivedBytes > 0);
  await writeFile(join(root, ".ir-library-cancel.json"), JSON.stringify({token: 111, at: Date.now()}), "utf8");
  await exited(child);
  const cancelled = await readJSON(join(root, ".ir-library-job.json"));
  assert.equal(cancelled.phase, "cancelled");
  assert.match(cancelled.error, /已取消/);
  const progress = await readFile(join(root, "page", "library-progress.js"), "utf8");
  assert.match(progress, /"phase":"cancelled"/);
  assert.match(progress, /"token":111/);
  assert.equal(await readFile(cache, "utf8"), oldText, "cancel must keep the old cache byte-for-byte");
  const afterCancel = await stat(cache);
  assert.equal(afterCancel.size, before.size);
  assert.equal(afterCancel.mtimeMs, before.mtimeMs);
  await assert.rejects(readFile(join(root, ".ir-library-job.lock"), "utf8"), /ENOENT/);

  // 2) 同一 12.5MB 全量成功：slim 归一化后 549 条、dataDate 原样、证据字段不落盘。
  await rm(join(root, ".ir-library-cancel.json"), {force: true});
  const child2 = startWorker(222, base + "/big");
  await exited(child2);
  const ready = await readJSON(join(root, ".ir-library-job.json"));
  assert.equal(ready.phase, "ready");
  assert.ok(ready.fetchedAt > 0);
  assert.equal(ready.count, 549);
  assert.equal(ready.dataDate, "2026-12-15");
  const library = await readModelLibrary(cache);
  assert.equal(library.count, 549);
  assert.equal(library.dataDate, "2026-12-15");
  assert.equal(library.models.length, 549);
  assert.equal(library.models[0].capabilityEvidence, undefined);
  assert.ok((await stat(cache)).size < 2_000_000, "slim cache should stay small");

  // 3) 多 token：终态不能被迟到的 downloading 顶掉；新 token 可以开启下一轮。
  assert.equal(acceptLibraryJob({token: 8, phase: "downloading", updatedAt: 100}, {token: 8, phase: "downloading", updatedAt: 200}), true);
  assert.equal(acceptLibraryJob({token: 8, phase: "cancelled", updatedAt: 300}, {token: 8, phase: "ready", updatedAt: 400}), false);
  assert.equal(acceptLibraryJob({token: 8, phase: "error", updatedAt: 300}, {token: 8, phase: "downloading", updatedAt: 400}), false);
  assert.equal(acceptLibraryJob({token: 8, phase: "cancelled", updatedAt: 300}, {token: 9, phase: "downloading", updatedAt: 400}), true);
  assert.equal(acceptLibraryJob({token: 9, phase: "downloading", updatedAt: 400}, {token: 8, phase: "ready", updatedAt: 500}), false);
  assert.equal(newerLibraryJob({token: 8, phase: "downloading", updatedAt: 100}, {token: 8, phase: "error", updatedAt: 200}).phase, "error");
  assert.equal(newerLibraryJob({token: 8, phase: "error", updatedAt: 200}, {token: 8, phase: "downloading", updatedAt: 100}).phase, "error");
  // 安装目录里的真实数字：权威 job 已是 error，但页面进度脚本还停在 45 分钟前的 downloading。
  assert.equal(newerLibraryJob(
    {token: 1797344135146, phase: "error", receivedBytes: 10878976, updatedAt: 1797350886144},
    {token: 1797344135146, phase: "downloading", receivedBytes: 10878976, updatedAt: 1797344142890},
  ).phase, "error");
  assert.equal(terminalLibraryJob({token: 8, phase: "downloading", updatedAt: 100}, "cancelled").updatedAt > 100, true);

  // 4) 宿主锁：别的 token 正在跑时新 worker 必须退出，不重复下载。
  await rm(join(root, ".ir-library-job.lock"), {force: true});
  await writeFile(join(root, ".ir-library-job.lock"), JSON.stringify({token: 999, pid: process.pid, beatAt: Date.now()}), "utf8");
  const beforeLockCache = await readFile(cache, "utf8");
  const child3 = startWorker(333, base + "/big");
  await exited(child3);
  assert.equal(await readFile(cache, "utf8"), beforeLockCache);
  await rm(join(root, ".ir-library-job.lock"), {force: true});

  // 5) 页面选择：旧的 downloading 不能盖掉更新的 error；取消终态优先。
  const app = await readFile("page/app.js", "utf8");
  const start = app.indexOf("  function newerLibraryDisplayJob(");
  const end = app.indexOf("  function renderSettings(", start);
  assert.ok(start > 0 && end > start);
  const ctx = {};
  vm.runInNewContext(app.slice(start, end), ctx);
  assert.equal(ctx.newerLibraryDisplayJob({token: 1, phase: "downloading", updatedAt: 100}, {token: 1, phase: "error", updatedAt: 200}).phase, "error");
  assert.equal(ctx.newerLibraryDisplayJob({token: 1, phase: "error", updatedAt: 200}, {token: 1, phase: "downloading", updatedAt: 100}).phase, "error");
  assert.equal(ctx.newerLibraryDisplayJob({token: 2, phase: "cancelled", updatedAt: 300}, {token: 2, phase: "downloading", updatedAt: 300}).phase, "cancelled");
  assert.equal(ctx.newerLibraryDisplayJob(
    {token: 1797344135146, phase: "downloading", updatedAt: 1797344142890},
    {token: 1797344135146, phase: "error", updatedAt: 1797350886144},
  ).phase, "error");
  assert.ok(app.includes("data-library-cancel"));
  assert.ok(app.includes("已取消，继续使用原有数据"));
  // 实际 loadJobs 管道：abandoned token 过滤不能再把立即取消的本地终态删掉。
  const localCancel = {token: 44, phase: "cancelled", cancelAt: 500, updatedAt: 500};
  const loadCtx = {
    state: {options: {irLibraryRefreshAt: 44}, jobs: {library: localCancel}},
    pendingJobs: new Map(), abandonedJobs: new Map([["library", 44]]),
    PENDING_MS: 25000, window: {__IR_LIBRARY_PROGRESS__: {token: 44, phase: "downloading", updatedAt: 100}},
    readJobsSnapshot: async () => ({library: {token: 44, phase: "downloading", updatedAt: 100}}),
    inject: async () => {}, newerLibraryDisplayJob: ctx.newerLibraryDisplayJob,
  };
  const loadStart = app.indexOf("  async function loadJobs()");
  const loadEnd = app.indexOf("  // 主动拉一次最新数据", loadStart);
  vm.runInNewContext(app.slice(loadStart, loadEnd), loadCtx);
  await loadCtx.loadJobs();
  assert.equal(loadCtx.state.jobs.library.phase, "cancelled");
  loadCtx.state.options.irLibraryRefreshAt = 45;
  loadCtx.state.jobs.library = {token: 45, phase: "downloading"};
  loadCtx.readJobsSnapshot = async () => ({library: {token: 45, phase: "downloading", updatedAt: 600}});
  await loadCtx.loadJobs();
  assert.equal(loadCtx.state.jobs.library.token, 45);
  assert.equal(loadCtx.state.jobs.library.phase, "downloading");

  // 6) 有界超时：请求一直不返回也必须结束，不能永远 updating。
  const stalled = await downloadModelLibrary({
    timeoutMs: 120, stallMs: 1000,
    fetchImpl: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), {name: "AbortError"})))),
  }).then(() => null, (err) => err);
  assert.ok(stalled && /超时/.test(stalled.message), "expected timeout, got " + stalled?.message);

  console.log("library cancel: real 12.5MB worker cancel/stale-lock/slim/ready + multi-token + page merge PASS");
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(root, {recursive: true, force: true});
}
