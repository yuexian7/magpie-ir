// 缓存与刷新契约：
//   · 宿主写出 data.js / data-version.js；
//   · data.js 不含 at，数据没变时不重写；
//   · 手动刷新 token 能让宿主再算一次，并写上 reason=manual。
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-refresh-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
// 清掉复制过来的缓存与生成物：否则测试会先读到旧数据
for (const f of ["page/data.js", "page/data-version.js", "routing.mjs", ".ir-state.json", ".ir-usage-index.json"]) {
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
writeFileSync(join(CFG, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:3425" }));
const nowIso = () => new Date().toISOString();
writeFileSync(join(CFG, "usage.jsonl"), [
  JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: "2026-01-02T10:00:00Z", in: 100, out: 50, ms: 100, ttft_ms: 50 }),
  JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: "2026-01-02T11:00:00Z", in: 200, out: 100, ms: 120, ttft_ms: 60 }),
  // 最近两次 502：应进入 routing.mjs 的 avoid 表（上游异常避让）
  JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: nowIso(), status: 502, err: "ECONNRESET" }),
  JSON.stringify({ provider: "p1", providerAccount: "a1", served: "m1", t: nowIso(), status: 504, err: "timeout" }),
].join("\n") + "\n");
const PLUGINS = join(CFG, "plugins.json");
writeFileSync(PLUGINS, JSON.stringify({ plugins: [{ spec: WORK, options: { irRefreshAt: 1, schemes: [], disableModelLibrary: true } }] }));

const DATA = join(WORK, "page", "data.js");
const VERSION = join(WORK, "page", "data-version.js");
const ROUTING = join(WORK, "routing.mjs");

function readVersion() {
  const s = readFileSync(VERSION, "utf8");
  const raw = (k) => { const i = s.indexOf("__" + k + "__ = "); return i < 0 ? null : s.slice(i + k.length + 7).split(";")[0].trim(); };
  const str = (k) => { const v = raw(k); return v && v.startsWith('"') ? v.slice(1, v.lastIndexOf('"')) : null; };
  const num = (k) => { const v = raw(k); return v == null || v === "" ? null : Number(v); };
  return { hash: str("IR_DATA_V"), at: str("IR_DATA_AT"), checked: num("IR_DATA_CHECKED"), ok: raw("IR_DATA_OK") === "true", reason: str("IR_DATA_REASON") };
}
function parseData(s) {
  const i = s.indexOf("window.__IR_DATA__ = ");
  const j = s.lastIndexOf("};");
  return JSON.parse(s.slice(i + "window.__IR_DATA__ = ".length, j + 1));
}
async function waitFor(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = fn(); if (v) return v; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}
const isHex16 = (s) => typeof s === "string" && s.length === 16 && [...s].every((c) => "0123456789abcdef".includes(c));

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const p = plugin({ directory: CFG }, { irRefreshAt: 1, schemes: [], manualPollMs: 150, slowMs: 60000, quotaPollMs: 300, disableModelLibrary: true });

const v1 = await waitFor(() => { const v = readVersion(); return v.ok && v.reason === "boot" ? v : null; });
eq("boot wrote version", !!v1, true);
if (!v1) { await p.dispose(); rmSync(WORK, { recursive: true, force: true }); process.exit(1); }
const d1 = readFileSync(DATA, "utf8");
const parsed = parseData(d1);
eq("data has rows", parsed.rows.length, 1);
eq("data has no at", "at" in parsed, false);
eq("data has logFile", typeof parsed.logFile, "string");
eq("version hash is 16 hex", isHex16(v1.hash), true);
eq("version has at", !!(v1.at && v1.at.length >= 10), true);
eq("routing generated", existsSync(ROUTING), true);
const routed = await import(pathToFileURL(ROUTING).href + "?t=" + Date.now());
eq("routing exports strategies", !!routed.strategies && Object.keys(routed.strategies).length >= 1, true);
eq("routing exports onUsage", typeof routed.onUsage, "function");
eq("recent failures land in avoid table", /"avoid":\s*\{\s*"p1\|m1"\s*:/.test(readFileSync(ROUTING, "utf8")), true);

// 手动刷新：把 token 写进 plugins.json，宿主应在 manualPollMs 内看到
const pj = JSON.parse(readFileSync(PLUGINS, "utf8"));
pj.plugins[0].options.irRefreshAt = 2;
writeFileSync(PLUGINS, JSON.stringify(pj));
const v2 = await waitFor(() => { const v = readVersion(); return v.reason === "manual" ? v : null; });
eq("manual refresh ran", !!v2, true);
eq("data.js unchanged when data same", readFileSync(DATA, "utf8") === d1, true);

// 额度文件一变（magpie 刷新额度就会重写它），宿主应自己重算，不用等手动刷新。
// 这是路由「看额度选模型」能及时的前提。
writeFileSync(join(CFG, "quotas.json"), JSON.stringify({ "p1/a1": { quota: { windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } }));
const v3 = await waitFor(() => { const v = readVersion(); return v.reason === "quota" ? v : null; }, 20000);
eq("quota change triggers refresh", !!v3, true);
const d3 = parseData(readFileSync(DATA, "utf8"));
eq("quota refresh recomputes total", d3.rows[0] && d3.rows[0].totalLeft, 1000);

await p.dispose();
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
