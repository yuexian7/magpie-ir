// 宿主按需桥接的契约：DIC 连通后停止请求、模型列表落盘缓存、页面 token 才刷新、
// 打开日志文件夹、手动刷新时才问 magpie 全量额度。用假桥接进程计数验证。
//
// 与真实 DIC 的唯一区别：假服务用计数头证明「发了几次请求」，其余都走真实代码。
import { writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };
const ok = (n, v, extra) => { v ? pass++ : (fail++, console.log("FAIL", n, extra ?? "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch {} await sleep(50); }
  return null;
}

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-bridge-cache-"));
ok("work dir created", existsSync(WORK));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) {
  const { cpSync } = await import("node:fs");
  cpSync(join(SRC, f), join(WORK, f));
}
const { cpSync } = await import("node:fs");
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
for (const f of [".ir-state.json", ".ir-usage-index.json", ".ir-log.txt", ".ir-jobs.json"]) { try { unlinkSync(join(WORK, f)); } catch {} }

// ── 假桥接服务：计数每次真实请求，catalog 内容可控 ──────────────
const MARK = "x-ir-test-counts";
// 版本必须和宿主一致，否则 ensureBridge 会认为要重启常驻服务。
const HOST_VERSION = readFileSync(join(SRC, "host.js"), "utf8").match(/const VERSION = "([^"]+)"/)[1];
const counts = { health: 0, status: 0, catalog: 0, test: 0, start: 0 };
let catalogProviders = [];
let bridgeAlive = true;
const fake = createServer(async (req, res) => {
  const reply = (code, obj) => {
    const h = { "content-type": "application/json" };
    if (req.url.includes("fp/catalog") || req.url === "/v1/health") h[MARK] = JSON.stringify(counts);
    res.writeHead(code, h);
    res.end(JSON.stringify(obj));
  };
  if (req.url === "/v1/health") counts.health += 1;   // 掉线期间也要计数，才能看出重试节奏
  if (!bridgeAlive) { res.writeHead(503); res.end(JSON.stringify({ ok: false })); return; }
  if (req.url === "/v1/health") { reply(200, { ok: true, name: "magpie-ir-bridge", protocol: 1, owner: WORK, version: HOST_VERSION, connected: true, roundtrip: true, proofAt: Date.now(), verifiedAt: Date.now(), peer: { agent: "dsh-ir-connect" }, lastSeen: Date.now(), linkTest: { from: "magpie-ir", phase: "verified", at: Date.now(), verifiedAt: Date.now() } }); return; }
  if (req.url === "/v1/fp/catalog") { counts.catalog += 1; reply(200, { ok: true, at: 7000, providers: catalogProviders }); return; }
  if (req.url === "/v1/test") { counts.test += 1; reply(200, { ok: true, challenge: "ab".repeat(16) }); return; }
  if (req.url === "/v1/fp/start") { counts.start += 1; reply(200, { ok: true, job: {} }); return; }
  reply(200, { ok: true });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const fakeUrl = "http://127.0.0.1:" + fake.address().port;

// magpie 假网关：计数全量额度请求，而且会把 quotas.json 写成新快照。
let quotaHits = 0;
const gw = createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  if (req.url === "/v1/magpie/quotas") {
    quotaHits += 1;
    try { writeFileSync(join(WORK, "cfg", "quotas.json"), JSON.stringify({ "p1/a1": { quota: { readAt: new Date().toISOString(), windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } })); } catch {}
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return;
  }
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({}));
});
await new Promise((r) => gw.listen(0, "127.0.0.1", r));
const gwPort = gw.address().port;

// ── 本地配置（跟 test-refresh.mjs 一致）────────────────────────
const CFG = join(WORK, "cfg");
mkdirSync(CFG, { recursive: true });
writeFileSync(join(CFG, "settings.json"), JSON.stringify({ chineseUnits: true, currency: "cny" }));
writeFileSync(join(CFG, "providers.json"), JSON.stringify({ providers: [{ id: "p1", models: ["m1"] }], groups: [{ id: "g1", placed: ["p1/m1"] }] }));
writeFileSync(join(CFG, "plugin-providers.json"), JSON.stringify([{ id: "p1", name: "P1", models: [{ id: "m1", name: "M1", rate: 1 }], accounts: [{ accountId: "a1", key: "k1" }] }]));
writeFileSync(join(CFG, "quotas.json"), "{}");
writeFileSync(join(CFG, "quota-history.json"), "{}");
writeFileSync(join(CFG, "credits-daily.json"), "{}");
writeFileSync(join(CFG, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:" + gwPort }));
writeFileSync(join(CFG, "usage.jsonl"), JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: "2026-01-02T10:00:00Z", in: 100, out: 50, ms: 100, ttft_ms: 50 }) + "\n");
const PLUGINS = join(CFG, "plugins.json");
const writePlugins = (options) => writeFileSync(PLUGINS, JSON.stringify({ plugins: [{ spec: WORK, options }] }));

// ── 预先写入桥接发现文件，让宿主连到假服务 ────────────────────
const token = "test-bridge-token-" + Date.now();
writeFileSync(join(WORK, ".ir-bridge-token"), token);
writeFileSync(join(WORK, ".ir-bridge-info.json"), JSON.stringify({ url: fakeUrl, pid: process.pid, version: "0.19.1" }));
writeFileSync(join(CFG, "ir-bridge.json"), JSON.stringify({ v: 1, url: fakeUrl, token }));

const LOG = join(WORK, ".ir-log.txt");
const readLog = () => { try { return readFileSync(LOG, "utf8"); } catch { return ""; } };
const readJobs = () => { try { return JSON.parse(readFileSync(join(WORK, ".ir-jobs.json"), "utf8")); } catch { return {}; } };
const readState = () => { try { return JSON.parse(readFileSync(join(WORK, ".ir-state.json"), "utf8")); } catch { return {}; } };
function parseData() {
  const s = readFileSync(join(WORK, "page", "data.js"), "utf8");
  const i = s.indexOf("window.__IR_DATA__ = ");
  return JSON.parse(s.slice(i + "window.__IR_DATA__ = ".length, s.lastIndexOf("};") + 1));
}

// ── 1) 本地 catalog 缓存纯函数 ────────────────────────────────
const catMod = await import(pathToFileURL(join(WORK, "lib", "fp-catalog.mjs")).href);
eq("normalize strips extra fields", catMod.normalizeCatalog([{ id: "p", name: "名", junk: 1, models: [{ id: "m", name: "M", efforts: ["low"], junk: 2 }] }]),
  [{ id: "p", name: "名", models: [{ id: "m", name: "M", efforts: [{ id: "low", name: "low" }], defaultEffort: "" }] }]);
eq("empty list stays empty", catMod.normalizeCatalog("nope"), []);
eq("empty providers write nothing", await catMod.writeFpCatalog(WORK, { at: 1, providers: [] }), null);
eq("no cache file yet", existsSync(join(WORK, ".ir-fp-catalog.json")), false);
eq("read unset cache is empty view", await catMod.readFpCatalog(WORK), { at: 0, providers: [] });
const saved = await catMod.writeFpCatalog(WORK, { at: 4242, providers: [{ id: "p9", name: "P9", models: [{ id: "m9", efforts: [{ id: "high", name: "高" }] }] }] }, 5000);
eq("effort objects survive the cache", saved.providers[0].models[0].efforts, [{ id: "high", name: "高" }]);
ok("write returns saved view", saved && saved.at === 4242 && saved.savedAt === 5000 && saved.providers[0].id === "p9");
const cachedView = await catMod.readFpCatalog(WORK);
eq("cache roundtrip", [cachedView.at, cachedView.providers[0].models[0].defaultEffort], [4242, ""]);
const onDisk = JSON.parse(readFileSync(join(WORK, ".ir-fp-catalog.json"), "utf8"));
eq("atomic file shape", Object.keys(onDisk).sort(), ["at", "providers", "savedAt"]);
// 临时文件不应残留
const { readdirSync } = await import("node:fs");
eq("no tmp left", readdirSync(WORK).filter((n) => n.includes(".tmp")).length, 0);
// 坏文件退回空视图
writeFileSync(join(WORK, ".ir-fp-catalog.json"), "{broken");
eq("broken cache is empty", await catMod.readFpCatalog(WORK), { at: 0, providers: [] });

// ── 2) 连通性判定 helper ──────────────────────────────────────
const bh = await import(pathToFileURL(join(WORK, "lib", "bridge-host.mjs")).href);
eq("unavailable is connection failure", bh.bridgeConnectionFailed({ ok: false, error: "bridge-unavailable" }), true);
eq("unreachable is connection failure", bh.bridgeConnectionFailed({ ok: false, error: "bridge-unreachable" }), true);
eq("5xx is connection failure", bh.bridgeConnectionFailed({ ok: false, error: "bridge-http-502" }), true);
eq("404 is not connection failure", bh.bridgeConnectionFailed({ ok: false, error: "bridge-http-404" }), false);
eq("busy is not connection failure", bh.bridgeConnectionFailed({ ok: false, error: "fingerprint_busy" }), false);
eq("ok is not failure", bh.bridgeConnectionFailed({ ok: true }), false);

// ── 3) 宿主实例：启动→连通后停请求→token 才刷新 ─────────────
process.env.IR_OPEN_DIR_DRYRUN = "1";
const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
let live = { irRefreshAt: 1, schemes: [], manualPollMs: 150, slowMs: 60000, quotaPollMs: 60000, disableModelLibrary: true };
writePlugins(live);
const p1 = plugin({ directory: CFG }, live);

// boot 之后应完成一次真实连通探测并知道已连通
const bridgeJob = await waitFor(() => { const j = readJobs().bridge; return j && j.connected === true ? j : null; });
ok("bridge becomes connected once", !!bridgeJob);
const healthAfterBoot = counts.health;
ok("boot probed health at least once", healthAfterBoot >= 1);

// 等着多拍 watcher：连上后不该再发任何健康请求
await sleep(2600);
eq("no more health after connected", counts.health, healthAfterBoot);

// 模型列表：先给页面写新 token（catalog 还是空）→ 1 秒重试直到非空
live = { ...live, irFpCatalogAt: 1000 };
writePlugins(live);
await waitFor(() => counts.catalog >= 2 && counts.catalog <= 30, 4000);
ok("empty catalog retried", counts.catalog >= 2);
const catalogCountBeforeFill = counts.catalog;
catalogProviders = [{ id: "p1", name: "P1", models: [{ id: "m1", name: "M1", efforts: ["low"], defaultEffort: "low" }] }];
await waitFor(() => { const j = readJobs().fpCatalog; return j && j.at === 7000 && j.providers.length === 1 ? j : null; }, 6000);
ok("catalog published to jobs after filled", !!readJobs().fpCatalog?.at);
const data = await waitFor(() => { try { const d = parseData(); return d.fpCatalog?.at === 7000 ? d : null; } catch { return null; } }, 6000);
ok("payload fpCatalog comes from cache", !!(data && data.fpCatalog && data.fpCatalog.providers[0].id === "p1"));
// 拿到非空列表后停止重复请求
const catalogCountSettled = counts.catalog;
await sleep(2200);
eq("catalog stops after success", counts.catalog, catalogCountSettled);

// 同一个 token 再跑一遍（宿主已处理）→ 不再请求
writePlugins(live);
await sleep(1300);
eq("same catalog token does not refetch", counts.catalog, catalogCountSettled);

// 新 token 才刷新
catalogProviders = [{ id: "p2", name: "P2", models: [] }];
live = { ...live, irFpCatalogAt: 2000 };
writePlugins(live);
await waitFor(() => counts.catalog > catalogCountSettled, 4000);
ok("new catalog token refetches", counts.catalog > catalogCountSettled);
await waitFor(() => readJobs().fpCatalog?.providers?.[0]?.id === "p2", 4000);
ok("jobs fpCatalog updated", readJobs().fpCatalog.providers[0].id === "p2");

eq("consumed catalog token persisted", readState().lastFpCatalogToken, 2000);

// ── 4) 连通失败 → 改回未连通并重新开始 1 秒重试 ─────────────────
eq("connection failure classified", bh.bridgeConnectionFailed({ ok: false, error: "bridge-http-503" }), true);
eq("404 is not a connection failure", bh.bridgeConnectionFailed({ ok: false, error: "bridge-http-404" }), false);
bridgeAlive = false;                       // 假服务改回 503：下一次真实请求就会失败
live = { ...live, irFpCatalogAt: 3000 };   // 新 token 触发一次真实请求
writePlugins(live);
await waitFor(() => readJobs().bridge && readJobs().bridge.connected === false, 5000);
eq("real request failure flips bridge offline", readJobs().bridge.connected, false);
// 掉线后每 1 秒重试：2.5 秒里健康请求至少又来两次
const hOff0 = counts.health;
await sleep(2500);
ok("offline retries about every second (not a storm)", counts.health - hOff0 >= 2 && counts.health - hOff0 <= 10, counts.health - hOff0);
// 恢复：下一次重试连上，状态回来，并且没拿到的列表 token 会补一次
catalogProviders = [{ id: "p3", name: "P3", models: [] }];
bridgeAlive = true;
await waitFor(() => readJobs().bridge && readJobs().bridge.connected === true, 5000);
eq("bridge connected again after recovery", readJobs().bridge.connected, true);
await waitFor(() => readJobs().fpCatalog?.providers?.[0]?.id === "p3", 5000);
eq("failed catalog token retried after reconnect", readJobs().fpCatalog.providers[0].id, "p3");
const hOn = counts.health;
await sleep(2200);
eq("health stops after reconnect", counts.health, hOn);

// ── 5) 打开日志文件夹：同 token 只开一次、不抛 ─────────────────
live = { ...live, irOpenLogDir: 9000 };
writePlugins(live);
await waitFor(() => readLog().includes("[op] log.dir.open"), 4000);
const before = readLog().split("[op] log.dir.open").length - 1;
ok("first log dir open ok", before >= 1);
await sleep(1600);
eq("same log-dir token opens once", readLog().split("[op] log.dir.open").length - 1, before);
ok("log-dir token persisted", (readState().lastLogDirToken || 0) >= 9000 || readLog().includes("9000"));
// 0.20.0 的 windowsHide:true 会让资源管理器窗口真的创建出来但永远不可见
// （Shell 窗口列表里能看到隐藏窗口），所以这里锁住「可见启动 + 绝对路径 + /select」。
const hostSrc = readFileSync("host.js", "utf8");
ok("资源管理器用绝对路径", /const exe = join\(sysRoot, "explorer\.exe"\)/.test(hostSrc));
ok("打开时定位到日志文件", hostSrc.includes('"/select," + LOG_FILE'));
ok("启动资源管理器不隐藏窗口", /windowsHide: false/.test(hostSrc));
ok("没有残留的隐藏启动", !/explorer\.exe"\], \{ detached: true, stdio: "ignore", windowsHide: true/.test(hostSrc));

// ── 6) magpieAutoRefresh 只在手动且开启时调用 ────────────────
const quotaHits0 = quotaHits;
live = { ...live, settings: { magpieAutoRefresh: false } };
writePlugins(live);
live = { ...live, irRefreshAt: 2 };
writePlugins(live);
await sleep(1200);
eq("quota refresh skipped when off", quotaHits, quotaHits0);
live = { ...live, settings: { magpieAutoRefresh: true } };
writePlugins(live);
live = { ...live, irRefreshAt: 3 };
writePlugins(live);
await waitFor(() => quotaHits > quotaHits0, 6000);
ok("quota refresh runs on manual when on", quotaHits > quotaHits0);
// boot 不触发（上面几次 boot 只走 manual 才加）

await p1.dispose();
fake.close(); gw.close();
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
