// Read-only fingerprint lane limit. Native evidence: provider.go:252-270 and
// provider/concurrency.go:95-120 in research/soft-defer-lab/baseline:
// accountConcurrency overrides maxConcurrency; 0 means unlimited per account.
// maxAccounts is NOT the number of requests on the pinned account.
import {readFile} from "node:fs/promises";
import {homedir} from "node:os";
import {dirname, join} from "node:path";

const text = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const object = value => value && typeof value === "object" && !Array.isArray(value);
const limit = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function questionCap(target) {
  const n = Number(target?.rounds);
  const rounds = Number.isFinite(n) ? Math.max(1, Math.min(3, Math.floor(n) || 1)) : 1;
  return rounds * 3;
}

// Returns only an integer, never config contents, account identifiers or keys.
// gateway is deliberately unused: no network, account lookup or config writes.
export async function resolveFingerprintConcurrency({gateway, pinned, target, configFile, pluginConfigFile} = {}) {
  void gateway;
  const cap = questionCap(target);
  const providerId = text(target?.providerId);
  const pin = text(pinned?.pin);
  if (!providerId || !pin || pinned?.ok === false) return 1;
  // A fully qualified pin cannot silently select another provider.
  const slash = pin.indexOf("/");
  if (slash >= 0 && pin.slice(0, slash) !== providerId) return 1;
  const refs = new Set([pinned?.accountId, pinned?.id, pinned?.pin, pinned?.user,
    pinned?.label, pinned?.account].map(text).filter(Boolean));
  if (slash >= 0 && pin.slice(slash + 1)) refs.add(pin.slice(slash + 1));
  let config;
  const file = configFile ?? join(homedir(), ".config", "magpie", "providers.json");
  try {
    config = JSON.parse(await readFile(file, "utf8"));
  } catch { return 1; }
  const providers = Array.isArray(config?.providers) ? config.providers.filter(p => object(p) && text(p.id) === providerId) : [];
  if (providers.length !== 1) return 1;
  const provider = providers[0];
  const overrides = [];
  if (object(provider.accountConcurrency)) {
    for (const [ref, value] of Object.entries(provider.accountConcurrency)) {
      if (!refs.has(text(ref))) continue;
      // Conflicting aliases use the most conservative bound; malformed matched
      // overrides do not fall through to a potentially larger provider bound.
      const n = limit(value);
      overrides.push(n == null ? 1 : n === 0 ? cap : Math.min(cap, n));
    }
  }
  if (overrides.length) return Math.max(1, Math.min(...overrides));
  let value = provider.maxConcurrency;
  // Native Concurrency() falls back to PluginConcurrency() when the user has
  // no explicit bound (nil / omitted). The live auth-hook declarations are
  // cached as an array in plugin-providers.json, not in providers.json.
  if (value == null) {
    try {
      const plugins = JSON.parse(await readFile(pluginConfigFile ?? join(dirname(file), "plugin-providers.json"), "utf8"));
      const matches = Array.isArray(plugins) ? plugins.filter(p => object(p) && text(p.id) === providerId) : [];
      if (matches.length !== 1) return 1;
      value = matches[0].maxConcurrency;
    } catch { return 1; }
  }
  const n = limit(value);
  return n == null ? 1 : n === 0 ? cap : Math.max(1, Math.min(cap, n));
}
