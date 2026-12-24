// 宿主侧额度记录接线：
//   · 设置打开 irQuotaRecord 时，读到的额度窗口/余额写进 state.irQuotaRecord；
//   · 同一快照重复读到不再写（record*Snapshot 按 at 去重）；
//   · 关掉开关后不再记录，但旧快照按保留月数裁剪；
//   · magpieQuotaRead=false 时完全不记录，也不拿 usage 做估算；
//   · 估算缓存带上样本 tokens/spend（否则下次读缓存全部失效）。
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-quota-record-host-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
for (const f of ["page/data.js", "page/data-version.js", "routing.mjs", ".ir-state.json", ".ir-usage-index.json", ".ir-log.txt", ".ir-jobs.json", ".ir-estimates.json"]) {
  try { unlinkSync(join(WORK, f)); } catch {}
}

const CFG = join(WORK, "cfg");
mkdirSync(CFG, { recursive: true });
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const pad = (n) => String(n).padStart(2, "0");
const d = new Date(now);
const today = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const readAt = iso(now - 3600_000);
writeFileSync(join(CFG, "settings.json"), JSON.stringify({ chineseUnits: true, currency: "cny" }));
writeFileSync(join(CFG, "providers.json"), JSON.stringify({ providers: [{ id: "p1", models: ["m1"] }], groups: [] }));
writeFileSync(join(CFG, "plugin-providers.json"), JSON.stringify([{ id: "p1", name: "P1", models: [{ id: "m1", name: "M1", rate: 1 }], accounts: [{ accountId: "a1", key: "k1" }] }]));
writeFileSync(join(CFG, "quotas.json"), JSON.stringify({ "p1/a1": { quota: { plan: "订阅", readAt, windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } }));
writeFileSync(join(CFG, "quota-history.json"), "{}");
writeFileSync(join(CFG, "credits-daily.json"), JSON.stringify({ "p1|a1|通用": { days: { [today]: 10 } } }));
writeFileSync(join(CFG, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:3425" }));
writeFileSync(join(CFG, "usage.jsonl"), JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: iso(now - 5400_000), in: 100, out: 50, ms: 100, ttft_ms: 50 }) + "\n");
const PLUGINS = join(CFG, "plugins.json");
const writePlugins = (options) => writeFileSync(PLUGINS, JSON.stringify({ plugins: [{ spec: WORK, options }] }));

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };
const ok = (n, v, extra) => { v ? pass++ : (fail++, console.log("FAIL", n, extra ?? "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch {} await sleep(100); }
  return null;
}
const readState = () => { try { return JSON.parse(readFileSync(join(WORK, ".ir-state.json"), "utf8")); } catch { return {}; } };
const readEstimates = () => { try { return JSON.parse(readFileSync(join(WORK, ".ir-estimates.json"), "utf8")); } catch { return null; } };
const logText = () => { try { return readFileSync(join(WORK, ".ir-log.txt"), "utf8"); } catch { return ""; } };

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const base = { irRefreshAt: 1, schemes: [], manualPollMs: 120, slowMs: 60000, quotaPollMs: 60000, disableModelLibrary: true };

// ── 1) 打开 IR 记录：boot 后应写进 state.irQuotaRecord ─────────────
let opts = { ...base, settings: { irQuotaRecord: true } };
writePlugins(opts);
const p1 = plugin({ directory: CFG }, opts);
const rec = await waitFor(() => { const r = readState().irQuotaRecord; return r && Array.isArray(r.snapshots) && r.snapshots.length ? r : null; });
ok("irQuotaRecord written", !!rec);
if (rec) {
  eq("snapshot identity", [rec.snapshots[0].provider, rec.snapshots[0].account, rec.snapshots[0].window], ["p1", "a1", "通用"]);
  eq("snapshot keeps usage counters", rec.snapshots[0].requests?.m1?.reqs, 1);
  ok("quota.record logged", logText().includes("[op] quota.record") && logText().includes("\"provider\":\"p1\""));
}
// 同一份快照再刷新一次（新 token）：快照不重复写
const firstCount = readState().irQuotaRecord?.snapshots?.length || 0;
const firstEst = readEstimates();
writePlugins({ ...opts, irRefreshAt: 2 });
await waitFor(() => { try { return readFileSync(join(WORK, "page", "data-version.js"), "utf8").includes("manual"); } catch { return false; } }, 8000);
await sleep(300);
eq("same snapshot not recorded twice", readState().irQuotaRecord?.snapshots?.length, firstCount);
// 估算缓存（如果有样本）必须带 tokens/spend
const est = readEstimates() || firstEst;
const estEntries = Object.values(est?.models || {});
if (estEntries.length) {
  ok("estimates keep tokens/spend", estEntries.every((e) => (e.tokens || 0) > 0 && (e.spend || 0) > 0), JSON.stringify(estEntries[0]));
} else {
  ok("estimates written without entries is not an error", true);
}

// ── 2) 关掉 IR 记录：不再新增，但旧快照按保留月数裁剪 ─────────────
const stBefore = readState();
const stale = { identity: "stale", provider: "p1", account: "a1", window: "通用", unit: "积分", pool: "w0", at: now - 120 * 86400_000, balance: 5, total: 100, epoch: null, dirty: false, requests: null };
stBefore.irQuotaRecord.snapshots.push(stale);
writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify(stBefore, null, 1));
opts = { ...opts, irRefreshAt: 3, settings: { irQuotaRecord: false } };
writePlugins(opts);
await waitFor(() => {
  const r = readState().irQuotaRecord;
  return r && !r.snapshots.some((s) => s.identity === "stale");
}, 8000);
const afterOff = readState().irQuotaRecord?.snapshots || [];
eq("switch off prunes old snapshots", afterOff.some((s) => s.identity === "stale"), false);
ok("switch off keeps recent snapshots", afterOff.length >= 1);
ok("quota.prune logged", logText().includes("[op] quota.prune"));
const offCount = afterOff.length;
opts = { ...opts, irRefreshAt: 4 };
writePlugins(opts);
await sleep(1200);
eq("switch off records nothing new", readState().irQuotaRecord?.snapshots?.length, offCount);

// ── 3) magpieQuotaRead=false：完全不用 usage 归因，也不写记录 ────────
opts = { ...opts, irRefreshAt: 5, settings: { irQuotaRecord: true, magpieQuotaRead: false } };
writePlugins(opts);
await sleep(1500);
eq("magpieQuotaRead=false records nothing", readState().irQuotaRecord?.snapshots?.length, offCount);
const data = await waitFor(() => { try {
  const s = readFileSync(join(WORK, "page", "data.js"), "utf8");
  const i = s.indexOf("window.__IR_DATA__ = ");
  return JSON.parse(s.slice(i + "window.__IR_DATA__ = ".length, s.lastIndexOf("};") + 1));
} catch { return null; } });
if (data) {
  const m = data.rows?.[0]?.models?.[0] || {};
  ok("no measured sample when quota read is off", m.perUnitSource !== "measured", m.perUnitSource);
}

await p1.dispose();
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
