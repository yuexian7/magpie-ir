// 性能回归：索引第二次读不重新解析、collect 不退化。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readJSON, readUsageIndex, collect, resetUsageIndexCache } from "../lib/endurance.mjs";

const CFG = process.env.IR_CFG || join(homedir(), ".config", "magpie");
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-perf-"));
const IX = join(WORK, "index.json");
copyFileSync(join(SRC, ".ir-usage-index.json"), IX);

const providersJson = readJSON(join(CFG, "providers.json")) || { providers: [], groups: [] };
const pluginProviders = readJSON(join(CFG, "plugin-providers.json")) || [];
const quota = readJSON(join(CFG, "quotas.json")) || {};
const quotaHistory = readJSON(join(CFG, "quota-history.json")) || {};
const creditsDaily = readJSON(join(CFG, "credits-daily.json")) || {};
const settings = readJSON(join(CFG, "settings.json")) || {};
const accountOf = (pid) => (pluginProviders.find((x) => x.id === pid)?.accounts?.[0]?.accountId) || "";

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

resetUsageIndexCache();
const t0 = process.hrtime.bigint();
const ix = await readUsageIndex(IX, join(CFG, "usage.jsonl"), accountOf, { forceSave: true });
const first = Number(process.hrtime.bigint() - t0) / 1e6;

const t1 = process.hrtime.bigint();
const ix2 = await readUsageIndex(IX, join(CFG, "usage.jsonl"), accountOf);
const cached = Number(process.hrtime.bigint() - t1) / 1e6;

const t2 = process.hrtime.bigint();
const data = collect({ providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix, typeOverrides: {}, scopes: {}, quotaPicks: {} });
const collectMs = Number(process.hrtime.bigint() - t2) / 1e6;

console.log("readUsageIndex first:", first.toFixed(1), "ms · cached:", cached.toFixed(1), "ms · collect:", collectMs.toFixed(1), "ms · rows:", data.rows.length);
eq("same index object", ix2 === ix, true);
eq("cached read < 50ms", cached < 50, true);
eq("collect < 500ms", collectMs < 500, true);
eq("has rows", data.rows.length > 0, true);

rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
