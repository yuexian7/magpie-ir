// deepsuck 模型库：宿主侧每 7 天获取一次，失败保留旧缓存。
import { readFile, writeFile, rename, unlink, stat as statFile, open as openFile } from "node:fs/promises";

export const MODEL_LIBRARY_URL = "https://deepsuck.icu/api/llm-ranking/models";
export const MODEL_LIBRARY_TTL = 7 * 24 * 60 * 60 * 1000;
const number = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;

function slimModel(m) {
  return {
    id: String(m?.id || ""), canonicalModelId: String(m?.canonicalModelId || ""), sourceKey: String(m?.sourceKey || ""),
    name: String(m?.name || m?.id || ""), providerId: String(m?.providerId || ""), providerName: String(m?.providerName || ""),
    context: number(m?.context), input: Array.isArray(m?.input) ? m.input.slice() : [],
    prices: { usd: { ...m?.prices?.usd }, cny: { ...m?.prices?.cny } },
    abilityIndex: number(m?.abilityIndex), intelligenceScore: number(m?.intelligenceScore), productivityScore: number(m?.productivityScore),
    dimensions: { intellect: { ...m?.dimensions?.intellect }, production: { ...m?.dimensions?.production } },
  };
}
export function normalizeModelLibrary(payload, fetchedAt = Date.now()) {
  if (!payload || !Array.isArray(payload.models)) throw new Error("模型库响应缺少 models 数组");
  const models = payload.models.filter((m) => m && (m.id || m.canonicalModelId)).map(slimModel);
  if (!models.length) throw new Error("模型库响应没有模型");
  return { v: 1, updatedAt: payload.updatedAt || null, dataDate: payload.dataDate || null,
    exchangeRate: payload.exchangeRate || null, fetchedAt, count: models.length, models };
}
export async function readModelLibrary(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value && Array.isArray(value.models) ? value : null;
  } catch { return null; }
}
async function writeAtomic(file, text) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    await writeFile(tmp, text, "utf8");
    for (let attempt = 0; ; attempt++) {
      try { await rename(tmp, file); break; }
      catch (err) {
        if (!["EPERM", "EBUSY"].includes(err?.code) || attempt >= 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, 10 * (2 ** attempt)));
      }
    }
  }
  catch (err) { try { await unlink(tmp); } catch {} throw err; }
}

export async function downloadModelLibrary({ fetchImpl = fetch, onProgress, timeoutMs = 60000, fetchedAt = Date.now() } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    onProgress?.({ phase: "downloading", receivedBytes: 0, totalBytes: null });
    const res = await fetchImpl(MODEL_LIBRARY_URL, { headers: { accept: "application/json" }, signal: ac.signal });
    if (!res.ok) throw new Error("模型库 HTTP " + res.status);
    const total = Number(res.headers.get("content-length")) || null;
    let text = "", receivedBytes = 0;
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
        onProgress?.({ phase: "downloading", receivedBytes, totalBytes: total });
      }
      text += decoder.decode();
    } else {
      text = await res.text();
      receivedBytes = new TextEncoder().encode(text).byteLength;
    }
    onProgress?.({ phase: "parsing", receivedBytes, totalBytes: total });
    const data = normalizeModelLibrary(JSON.parse(text), fetchedAt);
    onProgress?.({ phase: "done", receivedBytes, totalBytes: receivedBytes, count: data.count, fetchedAt: data.fetchedAt });
    return data;
  } finally { clearTimeout(timer); }
}

// 只读文件头部拿元数据：短命宿主每次 boot 都解析整个 400KB 模型库会拖慢
// magpie 的请求（插件宿主是同步调用通道）。头部就够判断 TTL 和文件是否变过。
export async function readModelLibraryMeta(file) {
  let st;
  try { st = await statFile(file); } catch { return null; }
  try {
    const fh = await openFile(file, "r");
    try {
      const buf = Buffer.alloc(1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      const pick = (k) => { const m = head.match(new RegExp('"' + k + '"\\s*:\\s*(\\d+)')); return m ? Number(m[1]) : null; };
      const fetchedAt = pick("fetchedAt");
      if (fetchedAt == null) return null;
      // mtimeMs 是浮点；取整后跨进程、经 JSON 往返仍能严格比较。
      return { fetchedAt, count: pick("count"), mtimeMs: Math.floor(st.mtimeMs), size: st.size };
    } finally { await fh.close(); }
  } catch { return null; }
}

export async function ensureModelLibrary({ file, force = false, now = Date.now(), fetchImpl, onProgress, known = null }) {
  if (!force) {
    const meta = await readModelLibraryMeta(file);
    if (meta && now - meta.fetchedAt >= 0 && now - meta.fetchedAt < MODEL_LIBRARY_TTL) {
      // 文件与上次记录一致：连正文都不用解析，直接给元数据。
      if (known && known.size === meta.size && known.mtimeMs === meta.mtimeMs) {
        onProgress?.({ phase: "ready", fetchedAt: meta.fetchedAt, count: meta.count });
        return { data: null, downloaded: false, error: null, meta };
      }
      const previous = await readModelLibrary(file);
      if (previous) return { data: previous, downloaded: false, error: null, meta };
    }
  }
  const previous = await readModelLibrary(file);
  try {
    const data = await downloadModelLibrary({ fetchImpl, onProgress, fetchedAt: now });
    await writeAtomic(file, JSON.stringify(data));
    const meta = await readModelLibraryMeta(file);
    return { data, downloaded: true, error: null, meta };
  } catch (err) {
    onProgress?.({ phase: "error", error: err?.message || String(err), hasCache: !!previous });
    return { data: previous, downloaded: false, error: err?.message || String(err) };
  }
}

// 归一化只做索引，不用模糊猜分。ID、名称、去掉供应商前缀三种精确键均支持。
export function modelKey(value) {
  return String(value || "").toLowerCase().trim().replace(/[（）()\[\]【】]/g, " ").replace(/[_\s./:-]+/g, "").replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}
function aliases(m) {
  const out = [];
  for (const v of [m?.id, m?.apiId, m?.canonicalModelId, m?.sourceKey, m?.name]) {
    const s = String(v || "").trim();
    if (!s) continue;
    out.push(s);
    if (s.includes("/")) out.push(s.slice(s.lastIndexOf("/") + 1));
  }
  return out;
}
export function createModelIndex(library) {
  const map = new Map();
  for (const m of library?.models || []) {
    for (const alias of aliases(m)) {
      const key = modelKey(alias);
      if (!key) continue;
      // 同一个键有冲突就标成 null，绝不随机选一个模型库条目。
      if (map.has(key) && map.get(key)?.id !== m.id) map.set(key, null);
      else map.set(key, m);
    }
  }
  return {
    lookup(model) {
      const seen = new Set();
      for (const alias of aliases(model)) {
        const key = modelKey(alias);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (map.has(key)) return map.get(key);
      }
      return null;
    },
    size: map.size,
  };
}
export function providerCacheReadPrice(model) {
  const value = number(model?.cost?.cache?.read);
  return value != null ? value : null;
}
export function modelMetrics(model, libraryEntry) {
  const providerPrice = providerCacheReadPrice(model);
  const libraryPrice = number(libraryEntry?.prices?.usd?.cacheRead);
  // 供应商把缓存价写成 0 通常等于「没给」；非免费模型不能因此被当成 0 元，
  // 否则「贵 / 便宜」档位和最低价 1 倍都会被误判。
  const price = model?.free === true ? 0
    : providerPrice != null && providerPrice > 0 ? providerPrice
      : libraryPrice != null && libraryPrice > 0 ? libraryPrice : null;
  return {
    price,
    intelligence: number(libraryEntry?.abilityIndex),
    context: number(model?.context) ?? number(libraryEntry?.context),
    libraryId: libraryEntry?.id || null,
  };
}

// 供应商自己给的倍率，或能从 token 单价（输入/输出）反出来的倍率。
// 与 endurance.mjs 的 rateOfModel 同一口径：有 rate 用 rate，
// 否则输出价 + 输入价 × 0.25。
function costRate(model) {
  const r = number(model?.rate);
  if (r != null && r > 0) return r;
  const c = model?.cost;
  if (!c) return 0;
  const out = number(c.output) ?? 0;
  const inn = number(c.input) ?? 0;
  if (out > 0 || inn > 0) return out + inn * 0.25;
  return 0;
}

// 模型倍率兜底：供应商既没给 rate 也反不出 token 单价时，用模型库缓存读取价
// 推一个可比倍率，同一个供应商内价格最低的记 1 倍（和用户的换算习惯一致）；
// 价格也全缺时记 1 倍。这样「模型倍率」列不会出现空白，
// 按倍率反比折算「1 额度约耗 token」也才有依据。
export function applyLibraryRates(providers, library) {
  const index = createModelIndex(library);
  const changed = [];
  for (const p of providers || []) {
    const models = Array.isArray(p?.models) ? p.models : [];
    const priceOf = new Map();
    for (const m of models) {
      const price = number(modelMetrics(m, index.lookup(m)).price);
      if (price != null && price > 0) priceOf.set(m, price);
    }
    let minPrice = null;
    for (const v of priceOf.values()) if (minPrice == null || v < minPrice) minPrice = v;
    for (const m of models) {
      if (costRate(m) > 0) continue;
      const price = priceOf.get(m);
      const rate = minPrice != null && price != null && price > 0 ? price / minPrice : 1;
      m.rate = Number(rate.toPrecision(4));
      m.rateSource = "library";
      changed.push(m);
    }
  }
  return changed;
}
