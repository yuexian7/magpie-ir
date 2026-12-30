// 从 Magpie 自身配置推导供应商显示名，绝不按 ID 写死映射。
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";

const TTL = 30_000;
const MAX_FILE = 8 * 1024 * 1024;

async function boundedJson(file) {
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_FILE) return null;
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch { return null; }
  finally { await handle.close(); }
}

// 与 host.js 的 providerDisplayName 同源：先查当前 ID，再去掉 -plugin 查新 ID，
// 都没有才退回 providers.json 里的显示名或 ID 本身。
export function providerDisplayName(id, providersJson, pluginProviders) {
  const pid = String(id || "");
  if (!pid) return "";
  const list = Array.isArray(pluginProviders) ? pluginProviders : [];
  const exact = list.find((p) => String(p?.id) === pid);
  if (exact?.name) return String(exact.name).slice(0, 100);
  const base = pid.replace(/-plugin$/, "");
  if (base !== pid) {
    const modern = list.find((p) => String(p?.id) === base);
    if (modern?.name) return String(modern.name).slice(0, 100);
  }
  const builtin = (Array.isArray(providersJson?.providers) ? providersJson.providers : [])
    .find((p) => String(p?.id) === pid || String(p?.id) === base);
  return builtin?.name ? String(builtin.name).slice(0, 100) : pid;
}

export function createProviderNames(pluginDir) {
  let names = new Map();
  let loadedAt = 0;
  let loading = null;
  async function load() {
    try {
      const state = JSON.parse(await readFile(join(pluginDir, ".ir-bridge-state.json"), "utf8"));
      const dir = typeof state?.configDir === "string" ? state.configDir : "";
      if (!dir) return;
      const [pluginProviders, providersJson] = await Promise.all([
        boundedJson(join(dir, "plugin-providers.json")),
        boundedJson(join(dir, "providers.json")),
      ]);
      const pluginList = Array.isArray(pluginProviders) ? pluginProviders : (pluginProviders?.providers || []);
      const map = new Map();
      for (const p of (Array.isArray(providersJson?.providers) ? providersJson.providers : [])) {
        const id = String(p?.id || "");
        if (id) map.set(id, providerDisplayName(id, providersJson, pluginList));
      }
      for (const p of pluginList) {
        const id = String(p?.id || "");
        if (id) map.set(id, String(p?.name || "").slice(0, 100) || id);
      }
      names = map;
    } catch {}
  }
  async function refresh() {
    if (loadedAt && Date.now() - loadedAt < TTL) return;
    loadedAt = Date.now();
    if (!loading) loading = load().finally(() => { loading = null; });
    return loading;
  }
  function nameOf(id, given) {
    if (typeof given === "string" && given.trim()) return given.trim().slice(0, 100);
    return names.get(String(id || "")) || String(id || "");
  }
  return { refresh, nameOf };
}