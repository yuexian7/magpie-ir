// 短命宿主的 boot 契约：
//   · 缓存新鲜 + 路由配置没变 + 没有新的手动 token → 直接跳过，不重算；
//   · 方案变了 → 重算并重写 routing.mjs；
//   · 新的手动 token → 按 manual 重算并写 data-version.js（即使数据没变）。
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-boot-skip-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
for (const f of ["page/data.js", "page/data-version.js", "routing.mjs", ".ir-state.json", ".ir-usage-index.json", ".ir-log.txt"]) {
  try { unlinkSync(join(WORK, f)); } catch {}
}

const CFG = join(WORK, "cfg");
mkdirSync(CFG, { recursive: true });
writeFileSync(join(CFG, "settings.json"), JSON.stringify({ chineseUnits: true, currency: "cny" }));
writeFileSync(join(CFG, "providers.json"), JSON.stringify({ providers: [{ id: "p1", models: ["m1"] }], groups: [{ id: "g1", placed: ["p1/m1"] }] }));
writeFileSync(join(CFG, "plugin-providers.json"), JSON.stringify([{ id: "p1", name: "P1", models: [{ id: "m1", name: "M1", rate: 1 }], accounts: [{ accountId: "a1", key: "k1" }] }]));
writeFileSync(join(CFG, "quotas.json"), "{}");
writeFileSync(join(CFG, "quota-history.json"), "{}");
writeFileSync(join(CFG, "credits-daily.json"), "{}");
writeFileSync(join(CFG, "usage.jsonl"), JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: "2026-01-02T10:00:00Z", in: 100, out: 50, ms: 100, ttft_ms: 50 }) + "\n");

const DATA = join(WORK, "page", "data.js");
const VERSION = join(WORK, "page", "data-version.js");
const ROUTING = join(WORK, "routing.mjs");
const LOG = join(WORK, ".ir-log.txt");

function readVersion() {
  const s = readFileSync(VERSION, "utf8");
  const raw = (k) => { const i = s.indexOf("__" + k + "__ = "); return i < 0 ? null : s.slice(i + k.length + 7).split(";")[0].trim(); };
  const str = (k) => { const v = raw(k); return v && v.startsWith('"') ? v.slice(1, v.lastIndexOf('"')) : null; };
  const num = (k) => { const v = raw(k); return v == null || v === "" ? null : Number(v); };
  return { hash: str("IR_DATA_V"), checked: num("IR_DATA_CHECKED"), ok: raw("IR_DATA_OK") === "true", reason: str("IR_DATA_REASON") };
}
const refreshCount = () => { try { return readFileSync(LOG, "utf8").split("\n").filter((l) => l.includes("] refresh ")).length; } catch { return 0; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = fn(); if (v) return v; } catch {}
    await sleep(100);
  }
  return null;
}

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const base = { irRefreshAt: 1, schemes: [] };
const poll = { manualPollMs: 100000, slowMs: 100000, disableModelLibrary: true };

// 1. 第一次 boot：算，写缓存
const p1 = plugin({ directory: CFG }, { ...base, ...poll });
const v1 = await waitFor(() => { const v = readVersion(); return v.ok && v.reason === "boot" ? v : null; });
eq("first boot computed", !!v1, true);
if (!v1) { await p1.dispose(); rmSync(WORK, { recursive: true, force: true }); process.exit(1); }
await waitFor(() => refreshCount() >= 1);
const d1 = readFileSync(DATA, "utf8");
const r1 = readFileSync(ROUTING, "utf8");
const c1 = refreshCount();
await p1.dispose();

// 2. 同样的 options：短命宿主重新 boot，应跳过，且不写任何大文件
const idxStat1 = statSync(join(WORK, ".ir-usage-index.json")).mtimeMs;
const stateStat1 = statSync(join(WORK, ".ir-state.json")).mtimeMs;
const p2 = plugin({ directory: CFG }, { ...base, ...poll });
await sleep(600);
await p2.dispose();
eq("second boot skipped", refreshCount(), c1);
eq("second boot did not rewrite version", readVersion().checked, v1.checked);
eq("second boot did not rewrite data", readFileSync(DATA, "utf8"), d1);
eq("second boot did not rewrite usage index", statSync(join(WORK, ".ir-usage-index.json")).mtimeMs, idxStat1);
eq("second boot did not rewrite state", statSync(join(WORK, ".ir-state.json")).mtimeMs, stateStat1);

// 3. 方案变了：应重算并重写 routing.mjs
const scheme = [{ id: "s1", name: "省钱", slug: "ir-s-x", enabled: true, builtin: false, steps: [{ main: "order", sub: null }] }];
const p3 = plugin({ directory: CFG }, { irRefreshAt: 1, schemes: scheme, ...poll });
const v3 = await waitFor(() => { const v = readVersion(); return v.ok && v.checked > v1.checked ? v : null; });
eq("scheme change recomputed", !!v3, true);
await waitFor(() => refreshCount() >= c1 + 1);
eq("scheme change rewrote routing", readFileSync(ROUTING, "utf8") !== r1, true);
const c3 = refreshCount();
const v3c = readVersion().checked;
await p3.dispose();

// 4. 新的手动 token：数据没变也要写版本（reason=manual）
const p4 = plugin({ directory: CFG }, { irRefreshAt: 2, schemes: scheme, ...poll });
const v4 = await waitFor(() => { const v = readVersion(); return v.reason === "manual" && v.checked > v3c ? v : null; });
eq("manual token on boot ran", !!v4, true);
await waitFor(() => refreshCount() >= c3 + 1);
const c4 = refreshCount();
const v4c = readVersion().checked;
await p4.dispose();

// 5. token 已消费：再 boot 应跳过
const p5 = plugin({ directory: CFG }, { irRefreshAt: 2, schemes: scheme, ...poll });
await sleep(600);
await p5.dispose();
eq("consumed token skipped", refreshCount(), c4);
eq("consumed token did not rewrite version", readVersion().checked, v4c);

rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
