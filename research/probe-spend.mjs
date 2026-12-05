// 临时探针：哪些行的「取样消耗额度」其实是用供应商报的累计已用量摊出来的。
import { readJSON, readUsageIndex, collect } from "../lib/endurance.mjs";
import { join } from "node:path";
import { homedir } from "node:os";
const cfg = join(homedir(), ".config", "magpie");
const providersJson = readJSON(join(cfg, "providers.json")) || { providers: [], groups: [] };
const pluginProviders = readJSON(join(cfg, "plugin-providers.json")) || [];
const quota = readJSON(join(cfg, "quotas.json")) || {};
const quotaHistory = readJSON(join(cfg, "quota-history.json")) || {};
const creditsDaily = readJSON(join(cfg, "credits-daily.json")) || {};
const settings = readJSON(join(cfg, "settings.json")) || {};
const accountOf = (pid) => (pluginProviders.find((x) => x.id === pid)?.accounts?.[0]?.accountId) || "";
const ix = await readUsageIndex("./.ir-usage-index.json", join(cfg, "usage.jsonl"), accountOf);
const data = collect({ providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix, typeOverrides: {}, scopes: {}, quotaPicks: {} });
console.log("credits-daily keys:", Object.keys(creditsDaily).length);
for (const r of data.rows) {
  const used = r.totalUsed, spend = r.totalSpend;
  const ratio = used > 0 && spend > 0 ? (spend / used).toFixed(2) : "—";
  console.log(r.providerName.padEnd(24), "spend=" + String(spend).padStart(10), "used=" + String(used).padEnd(10), "total=" + String(r.totalQuota).padEnd(10), "spend/used=" + ratio, r.reqs + "req");
}
