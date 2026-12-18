// Native group members use configured provider IDs and catalog model IDs.
// apiId belongs to the plugin transport, not Magpie's exposed model key.
export const modelRef = (row, model) => String(row.providerId) + "/" + String(model.id || model.apiId);
export function registeredProviderCatalog(catalog = [], plugins = null) {
  if (!Array.isArray(plugins?.plugins)) return catalog;
  const on = new Set(plugins.plugins.filter(p => p.off !== true).map(p => p.spec));
  return catalog.map(p => p.spec ? { ...p, __irPluginDisabled: !on.has(p.spec) } : p);
}
// A leftover config is not a live registration. Exact registrations are independent.
export function isProviderEnabled(provider, config = {}, catalog = []) {
  const id = String(provider?.id || "");
  if (!id || provider.off === true || provider.hidden === true || provider.noModels === true) return false;
  const list = Array.isArray(catalog) ? catalog : catalog?.providers || [];
  const exact = list.find(p => String(p?.id) === id);
  if (exact) return exact.__irPluginDisabled !== true;
  // A custom API can legitimately share a historical plugin-shaped ID.
  if (["chat", "responses", "anthropic", "gemini", "baseAPI", "preset"].some(k => typeof provider[k] === "string" && provider[k].trim())) return true;
  if (!id.endsWith("-plugin")) return true;
  const base = id.slice(0, -7);
  return !list.some(p => String(p?.id) === base) &&
    !(config?.providers || []).some(p => String(p?.id) === base);
}
export function providerCatalog(provider, catalog = []) {
  const id = String(provider?.id || "");
  const list = Array.isArray(catalog) ? catalog : catalog?.providers || [];
  return list.find(p => String(p.id) === id) ||
    list.find(p => String(p.id) === id.replace(/-plugin$/, "")) ||
    list.find(p => String(p.id) === id + "-plugin") || null;
}
export function liveModelRows(config, catalog = []) {
  const rows = [];
  for (const p of config?.providers || []) {
    if (!isProviderEnabled(p, config, catalog)) continue;
    const models = [], pp = providerCatalog(p, catalog);
    for (const raw of Array.isArray(p.models) ? p.models : []) {
      const selected = String(typeof raw === "string" ? raw : raw?.id || "");
      if (!selected) continue;
      // Exact catalog IDs win over another model's colliding apiId.
      const m = pp?.models?.find(m => String(m.id) === selected) || pp?.models?.find(m => String(m.apiId) === selected);
      models.push({ id: String(m?.id || selected), apiId: String(m?.apiId || selected) });
    }
    if (models.length) rows.push({ providerId: String(p.id), models });
  }
  return rows;
}
export function normalizeModelRefs(values, rows = []) {
  const exact = new Map(), aliases = new Map();
  for (const row of rows) for (const m of row.models || []) {
    const ref = modelRef(row, m);
    exact.set(ref, ref);
    const alias = row.providerId + "/" + (m.apiId || m.id);
    if (!aliases.has(alias)) aliases.set(alias, ref);
    else if (aliases.get(alias) !== ref) aliases.set(alias, null);
  }
  return [...new Set(values.map(ref => exact.get(ref) || aliases.get(ref) || ref))];
}
