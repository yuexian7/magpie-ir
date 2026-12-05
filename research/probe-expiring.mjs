// 临时探针：看看每行的「最快过期/重置」是从哪来的、为什么很多是空的。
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
const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "—");
console.log("rows", data.rows.length);
for (const r of data.rows) {
  const pick = r.quotas.find((q) => q.id === r.quotaPick) || null;
  console.log(
    r.providerName.padEnd(24),
    "unit=" + r.unit,
    "| pick=" + (pick ? pick.name + " left=" + pick.left + " at=" + fmt(pick.at) : "none"),
    "| expAt=" + fmt(r.expiringAt),
    "expLeft=" + r.expiringLeft,
    "| timed=" + r.timedChoices.length,
    "| 5h=" + r.fiveHourLeft,
    "7d=" + r.sevenDayLeft,
  );
}
