// deepsuck 模型库：宿主侧每 7 天获取一次，失败保留旧缓存。
import { readFile, writeFile, rename, unlink, stat as statFile, open as openFile } from "node:fs/promises";
import { libraryAbilityScores } from "./ability-sources.mjs";
import { rankModelLibrary, isRankingVariant } from "./ability-ranks.mjs";

export const MODEL_LIBRARY_URL = "https://deepsuck.icu/api/llm-ranking/models";
export const MODEL_LIBRARY_TTL = 7 * 24 * 60 * 60 * 1000;
// 2026-12-20 新版公共契约：date 必传（30/all），main 必有，info/index 独立选传。
// 插件只需要两类数据：info（供应商、上下文、输入方式、价格、发布日）和 index
// （15 个分数，用于本插件自行过滤变种、按 canonical 去重后的最近一年排名）。
// 不请求 bench、原始证据等与本插件无关的数据，避免把整库全量资料搬回来。
export const MODEL_LIBRARY_QUERY = "date=all&info=1&index=1";
export const MODEL_LIBRARY_FORMAT = "deepsuck-models-main-info-index-v1";
// 上限只是防御异常响应，不再卡在旧接口的 16 MB。新版按需响应通常 <1 MB；
// 响应再大也不会因为 16 MB 这个旧阈值而误判失败。
export const MODEL_LIBRARY_MAX_BYTES = 64 * 1024 * 1024;
export const MODEL_LIBRARY_TIMEOUT_MS = 120000;
export const MODEL_LIBRARY_STALL_MS = 30000;
const number = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;

// 进度通知是「副作用」，不是下载的一部分：宿主/worker 写状态失败（Windows
// 的 EPERM/EBUSY 很常见）绝不能反过来把一次成功下载判成失败。同步异常和
// Promise 拒绝都在这里吞掉，调用方自己负责把失败写进日志。
function notifyProgress(onProgress, payload) {
  if (typeof onProgress !== "function") return;
  try {
    const result = onProgress(payload);
    if (result && typeof result.then === "function") result.catch(() => {});
  } catch {}
}
// 用户能看懂的错误只保留消息与错误码；不回传响应正文、URL 查询参数等任意内容。
export function modelLibraryErrorText(error) {
  const message = String(error?.message || error || "");
  const code = String(error?.cause?.code || error?.code || "");
  return [message, code && !message.includes(code) ? code : ""].filter(Boolean).join(" · ");
}

// 统一把接口地址变成插件实际需要的取数请求。环境变量覆盖的测试地址同样适用。
export function modelLibraryRequestUrl(url = MODEL_LIBRARY_URL) {
  try {
    const target = new URL(String(url));
    target.searchParams.delete("model");
    target.searchParams.set("date", "all");
    target.searchParams.set("info", "1");
    target.searchParams.set("index", "1");
    return target.toString();
  } catch {
    const raw = String(url);
    return raw + (raw.includes("?") ? "&" : "?") + MODEL_LIBRARY_QUERY;
  }
}

export class ModelLibraryCancelledError extends Error {
  constructor() {
    super("模型库更新已取消");
    this.name = "ModelLibraryCancelledError";
    this.code = "LIBRARY_CANCELLED";
  }
}
export function isModelLibraryCancelled(error) {
  return error?.code === "LIBRARY_CANCELLED" || error?.name === "ModelLibraryCancelledError";
}
function abortRequested(signal, shouldCancel) {
  if (signal?.aborted) return true;
  try { return shouldCancel?.() === true; } catch { return true; }
}
function throwIfCancelled(signal, shouldCancel) {
  if (abortRequested(signal, shouldCancel)) throw new ModelLibraryCancelledError();
}

const INTELLECT_SOURCES = { coding: ["Coding", "coding"], reasoning: ["Reasoning", "reasoning"], agentic: ["Agentic", "agentic"], knowledge: ["Knowledge", "knowledge"], safety: ["Safety", "safety"], multimodal: ["Multimodal", "multimodal"] };
// API 1.10 uses visualDesign/agentWorkflow/creativeContent for scores even though
// dimensionNames retains visual/agent/content. Keep IR config/cache keys stable.
const PRODUCTION_SOURCES = { software: ["software"], visual: ["visualDesign", "visual"], agentWorkflow: ["agentWorkflow", "agent"], dataAnalysis: ["analysis", "dataAnalysis"], deepResearch: ["research", "deepResearch"], contentCreation: ["creativeContent", "content", "contentCreation"] };
function firstNumber(...values) { for (const value of values) { const hit = number(value); if (hit != null) return hit; } return null; }
function readDimension(flat, legacy, keys) {
  for (const key of keys) {
    const hit = firstNumber(flat?.[key], legacy?.[key]);
    if (hit != null) return hit;
  }
  return null;
}
// 新版模型项是同级 {main, info, index}；同时兼容旧缓存/旧夹具的扁平模型。
function slimModel(entry) {
  const outer = entry && typeof entry === "object" ? entry : {};
  const main = outer.main && typeof outer.main === "object" ? outer.main : outer;
  const info = outer.info && typeof outer.info === "object" ? outer.info : outer;
  const index = outer.index && typeof outer.index === "object" ? outer.index : outer;
  const flat = index.dimensions && typeof index.dimensions === "object" ? index.dimensions : (outer.dimensions || {});
  const intellect = flat.intellect || {};
  const production = flat.production || {};
  const id = String(info.id || main.id || outer.id || "");
  const name = String(main.name || info.name || outer.name || id);
  return {
    id, canonicalModelId: String(info.canonicalModelId || outer.canonicalModelId || ""), sourceKey: String(info.sourceKey || outer.sourceKey || ""),
    name, providerId: String(info.providerId || outer.providerId || ""), providerName: String(info.providerName || outer.providerName || ""),
    context: number(info.context) ?? number(outer.context), input: Array.isArray(info.input) ? info.input.slice() : Array.isArray(outer.input) ? outer.input.slice() : [],
    releaseDate: String(main.releaseDate || info.releaseDate || outer.releaseDate || ""),
    prices: { usd: { ...(info.prices?.usd || outer.prices?.usd) }, cny: { ...(info.prices?.cny || outer.prices?.cny) } },
    abilityIndex: firstNumber(index.abilityIndex, outer.abilityIndex), intelligenceScore: firstNumber(index.intelligenceScore, outer.intelligenceScore), productivityScore: firstNumber(index.productivityScore, outer.productivityScore),
    dimensions: {
      intellect: Object.fromEntries(Object.entries(INTELLECT_SOURCES).map(([key, names]) => [key, readDimension(flat, intellect, names)])),
      production: Object.fromEntries(Object.entries(PRODUCTION_SOURCES).map(([key, names]) => [key, readDimension(flat, production, names)])),
    },
  };
}
export function normalizeModelLibrary(payload, fetchedAt = Date.now()) {
  if (!payload || !Array.isArray(payload.models)) throw new Error("模型库响应缺少 models 数组");
  const models = payload.models.map(slimModel).filter((m) => m.id || m.canonicalModelId);
  if (!models.length) throw new Error("模型库响应没有模型");
  const text = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
  // dataDate 只认源字段，绝不从 updatedAt 推断：数据截止日与抓取时间不是一回事。
  const latest = (...values) => values.map(text).filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
  return rankModelLibrary({ v: 1, format: MODEL_LIBRARY_FORMAT, sourceUrl: modelLibraryRequestUrl(),
    updatedAt: text(payload.updatedAt) || latest(payload.modelUpdatedAt, payload.scoreUpdatedAt), dataDate: text(payload.dataDate) || latest(payload.modelDataDate, payload.scoreDataDate),
    modelDataDate: text(payload.modelDataDate), modelUpdatedAt: text(payload.modelUpdatedAt), scoreDataDate: text(payload.scoreDataDate), scoreUpdatedAt: text(payload.scoreUpdatedAt),
    algorithmVersion: text(payload.algorithmVersion), method: text(payload.method),
    exchangeRate: payload.exchangeRate || null, fetchedAt, count: models.length, models });
}
export async function readModelLibrary(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value && Array.isArray(value.models) ? rankModelLibrary(value) : null;
  } catch { return null; }
}
async function writeAtomic(file, text, beforeCommit = null) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    await writeFile(tmp, text, "utf8");
    for (let attempt = 0; ; attempt++) {
      try { beforeCommit?.(); await rename(tmp, file); break; }
      catch (err) {
        if (!["EPERM", "EBUSY"].includes(err?.code) || attempt >= 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, 10 * (2 ** attempt)));
      }
    }
  }
  catch (err) { try { await unlink(tmp); } catch {} throw err; }
}

// 连接层失败（DNS 解析不了、连不上、连接被重置）和「接口真的坏了」不是一回事：
// 一次 10 秒的连接超时不该让用户等半小时。worker 只负责一次「成功或失败」，
// 所以在这层内部重试两轮（2s/5s）比让用户再点一次刷新便宜得多。
// 只在还没收到任何字节时重试：已经拿到部分正文就重来不稳妥，交给上层处理。
const LIBRARY_RETRYABLE_CODES = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH"]);
const LIBRARY_RETRY_DELAYS_MS = [2000, 5000];
export async function downloadModelLibrary({
  fetchImpl = fetch, onProgress, timeoutMs = MODEL_LIBRARY_TIMEOUT_MS,
  stallMs = MODEL_LIBRARY_STALL_MS, fetchedAt = Date.now(), signal = null,
  shouldCancel = null, url = MODEL_LIBRARY_URL, maxBytes = MODEL_LIBRARY_MAX_BYTES,
} = {}) {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt++) {
  const ac = new AbortController();
  let abortReason = "";
  let stopped = false;
  const stop = (reason) => {
    if (stopped) return;
    stopped = true;
    abortReason = reason;
    ac.abort();
  };
  // 总预算跨重试共享：重试不能用掉用户没答应的额外时间。
  const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
  const timer = setTimeout(() => stop("timeout"), remainingMs);
  let stallTimer = setTimeout(() => stop("stall"), Math.max(1, stallMs));
  const bumpStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stop("stall"), Math.max(1, stallMs));
  };
  const onAbort = () => stop("cancel");
  signal?.addEventListener?.("abort", onAbort, { once: true });
  let receivedBytes = 0;
  try {
    notifyProgress(onProgress, { phase: "downloading", receivedBytes: 0, totalBytes: null });
    throwIfCancelled(signal, shouldCancel);
    const res = await fetchImpl(modelLibraryRequestUrl(url), { headers: { accept: "application/json" }, signal: ac.signal, timeout: false });
    throwIfCancelled(signal, shouldCancel);
    if (!res.ok) throw new Error("模型库 HTTP " + res.status);
    const total = Number(res.headers.get("content-length")) || null;
    const maxLabel = Math.max(1, Math.round(maxBytes / 1024 / 1024)) + " MB";
    if (total != null && total > maxBytes) throw new Error("模型库响应超过 " + maxLabel);
    let text = "";
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        throwIfCancelled(signal, shouldCancel);
        const { done, value } = await reader.read();
        if (done) break;
        bumpStall();
        receivedBytes += value.byteLength;
        if (receivedBytes > maxBytes) throw new Error("模型库响应超过 " + maxLabel);
        text += decoder.decode(value, { stream: true });
        notifyProgress(onProgress, { phase: "downloading", receivedBytes, totalBytes: total });
      }
      text += decoder.decode();
    } else {
      text = await res.text();
      receivedBytes = new TextEncoder().encode(text).byteLength;
      if (receivedBytes > maxBytes) throw new Error("模型库响应超过 " + maxLabel);
    }
    throwIfCancelled(signal, shouldCancel);
    notifyProgress(onProgress, { phase: "parsing", receivedBytes, totalBytes: total });
    const data = normalizeModelLibrary(JSON.parse(text), fetchedAt);
    data.sourceUrl = modelLibraryRequestUrl(url);
    throwIfCancelled(signal, shouldCancel);
    notifyProgress(onProgress, { phase: "done", receivedBytes, totalBytes: receivedBytes, count: data.count, fetchedAt: data.fetchedAt });
    return data;
  } catch (err) {
    if (isModelLibraryCancelled(err) || abortReason === "cancel" || signal?.aborted) throw new ModelLibraryCancelledError();
    if (abortReason === "timeout") throw new Error("模型库下载超时（" + Math.round(timeoutMs / 1000) + " 秒）");
    if (abortReason === "stall") throw new Error("模型库下载停滞（" + Math.round(stallMs / 1000) + " 秒没有数据）");
    const code = String(err?.cause?.code || err?.code || "");
    const transient = receivedBytes === 0 && !abortReason
      && (LIBRARY_RETRYABLE_CODES.has(code) || /fetch failed|network|socket|connect/i.test(String(err?.message || "")));
    if (transient && attempt < LIBRARY_RETRY_DELAYS_MS.length) {
      // 让页面看得出「在重试」而不是「卡住」：进度归零但仍是 downloading。
      notifyProgress(onProgress, { phase: "downloading", receivedBytes: 0, totalBytes: null, attempt: attempt + 2, retried: true, reason: code || "network" });
      await new Promise((resolve) => setTimeout(resolve, LIBRARY_RETRY_DELAYS_MS[attempt]));
      continue;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(stallTimer);
    signal?.removeEventListener?.("abort", onAbort);
  }
  }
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
      // Our compact cache writes metadata before models. Parse only that prefix;
      // old caches remain readable without trusting a timestamp inferred from IO.
      let source = {};
      const boundary = head.indexOf('"models"');
      if (boundary > 0) { try { source = JSON.parse(head.slice(0, boundary).replace(/,\s*$/, "") + "}"); } catch {} }
      // mtimeMs 是浮点；取整后跨进程、经 JSON 往返仍能严格比较。
      return { fetchedAt, count: pick("count"), mtimeMs: Math.floor(st.mtimeMs), size: st.size,
        ...Object.fromEntries(["dataDate", "updatedAt", "format", "sourceUrl", "modelDataDate", "modelUpdatedAt", "scoreDataDate", "scoreUpdatedAt", "algorithmVersion"].map(key => [key, typeof source[key] === "string" ? source[key] : null])) };
    } finally { await fh.close(); }
  } catch { return null; }
}

export async function ensureModelLibrary({
  file, force = false, now = Date.now(), fetchImpl, onProgress, known = null,
  signal = null, shouldCancel = null, timeoutMs = MODEL_LIBRARY_TIMEOUT_MS, stallMs = MODEL_LIBRARY_STALL_MS,
  url = MODEL_LIBRARY_URL, commitGuard = null,
} = {}) {
  let previous = null;
  if (!force) {
    const meta = await readModelLibraryMeta(file);
    if (meta && now - meta.fetchedAt >= 0 && now - meta.fetchedAt < MODEL_LIBRARY_TTL) {
      // 文件与上次记录一致：连正文都不用解析，直接给元数据。
      if (known && known.size === meta.size && known.mtimeMs === meta.mtimeMs) {
        notifyProgress(onProgress, { phase: "ready", fetchedAt: meta.fetchedAt, count: meta.count });
        return { data: null, downloaded: false, error: null, meta };
      }
      previous = await readModelLibrary(file);
      if (previous) return { data: previous, downloaded: false, error: null, meta };
    }
  }
  previous = await readModelLibrary(file);
  try {
    throwIfCancelled(signal, shouldCancel);
    const data = await downloadModelLibrary({ fetchImpl, onProgress, fetchedAt: now, signal, shouldCancel, timeoutMs, stallMs, url });
    data.previousCount = Number.isFinite(previous?.count) ? previous.count : previous?.models?.length ?? null;
    data.countDelta = data.previousCount == null ? null : data.count - data.previousCount;
    // 解析完成后、写盘前最后确认一次：取消绝不产生新缓存。
    throwIfCancelled(signal, shouldCancel);
    const commit=()=>writeAtomic(file, JSON.stringify(data), () => throwIfCancelled(signal, shouldCancel));
    if(commitGuard)await commitGuard(commit);else await commit();
    const meta = await readModelLibraryMeta(file);
    return { data, downloaded: true, error: null, meta };
  } catch (err) {
    if (isModelLibraryCancelled(err) || signal?.aborted) {
      notifyProgress(onProgress, { phase: "cancelled" });
      return { data: previous, cancelled: true, downloaded: false, error: null };
    }
    const error = modelLibraryErrorText(err);
    notifyProgress(onProgress, { phase: "error", error, hasCache: !!previous });
    return { data: previous, downloaded: false, error };
  }
}

// 归一化按 token 处理：字母/中文和数字分开，数字之间的点保留为一个版本号。
// 因此 gpt-5.4 与 gpt-54 不同，qwen3.8-max 与 qwen3-8-max 不同；
// preview/max/pro 等后缀也都是普通 token，不会被吞掉。
const TOKEN_RE = /[a-z]+|[\u4e00-\u9fff]+|\d+(?:\.\d+)+|\d+/g;
function tokensOf(value) {
  const text = String(value || "").normalize("NFKC").toLowerCase();
  return text.match(TOKEN_RE) || [];
}
export function modelKey(value) {
  return tokensOf(value).join("-");
}
function withoutProviderPrefixes(value) {
  const raw = String(value || "").trim();
  const cuts = [raw.indexOf("/"), raw.lastIndexOf("/")];
  const out = [];
  for (const i of cuts) if (i >= 0 && raw.slice(i + 1)) out.push(raw.slice(i + 1));
  return out;
}
function withoutTrailingFree(value) {
  const tokens = tokensOf(value);
  if (tokens[tokens.length - 1] === "free") tokens.pop();
  return tokens.join("-");
}
// full 是模型库里的原 ID 键；loose 只包含允许的容错变体：
// 去掉供应商前缀、去掉尾部 free，或两者同时去掉。版本和后缀始终保留。
function modelVariants(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const full = modelKey(raw);
  if (!full) return null;
  const bases = [raw, ...withoutProviderPrefixes(raw)];
  const keys = [];
  for (const base of bases) {
    keys.push(modelKey(base));
    keys.push(withoutTrailingFree(base));
  }
  return { full, loose: [...new Set(keys.filter((key) => key && key !== full))] };
}
const ID_FIELDS = ["id", "apiId", "canonicalModelId", "sourceKey"];
const NAME_FIELDS = ["name"];
function fieldStrings(source, fields) {
  const out = [];
  for (const field of fields) {
    const value = String(source?.[field] || "").trim();
    if (value) out.push(value);
  }
  return out;
}
function addKey(map, key, model) {
  if (!key) return;
  let bucket = map.get(key);
  if (!bucket) map.set(key, bucket = new Set());
  bucket.add(model);
}
function addToIndexes(exact, loose, value, model) {
  const variants = modelVariants(value);
  if (!variants) return;
  addKey(exact, variants.full, model);
  for (const key of variants.loose) addKey(loose, key, model);
}
function resolve(maps, keys) {
  const candidates = new Set();
  for (const key of keys) {
    for (const map of maps) {
      const bucket = map.get(key);
      if (!bucket) continue;
      for (const model of bucket) candidates.add(model);
    }
  }
  // 命中多个条目就是歧义。返回 null，绝不随机挑一个。
  if (!candidates.size) return { hit: false, model: null };
  return { hit: true, model: candidates.size === 1 ? candidates.values().next().value : null };
}
// 通用 ID（不含任何版本号）按「同族最新」解析：deepseek-flash 指的就是
// 模型库最新的那代 deepseek flash。模型库里没有发布日字段，就按 ID 里的
// 版本号与日期段比大小（v4.1 > v4，-1017 > -0731 > -0423），这比随机挑
// 一个可靠，也比"未知"有用：价格、上下文、能力值都能对上。
const VERSION_TOKEN = /^v?\d/;
function isVersionToken(token) { return token !== "v" && VERSION_TOKEN.test(token); }
function familyKeyOf(value) {
  // tokenizer 把 v4.1 拆成 ["v","4.1"]，那个落单的 "v" 也是版本号的一部分。
  const kept = tokensOf(value).filter((token) => token !== "v" && !isVersionToken(token));
  return kept.length ? kept.join("-") : null;
}
function hasVersionToken(value) {
  return tokensOf(value).some(isVersionToken);
}
// 只取数字段；保留原始顺序，交给按位比较。
function recencyOf(value) {
  return tokensOf(value).filter((token) => /^\d/.test(token)).map(Number);
}
function isNewer(a, b) {
  const span = Math.max(a.length, b.length);
  for (let i = 0; i < span; i++) {
    if (a[i] === undefined) return false;
    if (b[i] === undefined) return true;
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}
// 同一族里挑最新的一个；版本号完全相同才回退到"有价格的优先"。
function newestOf(bucket) {
  let best = null;
  for (const model of bucket) {
    if (!best) { best = model; continue; }
    const a = recencyOf(String(model.id || model.sourceKey || ""));
    const b = recencyOf(String(best.id || best.sourceKey || ""));
    if (isNewer(a, b)) { best = model; continue; }
    if (!isNewer(b, a) && number(model?.prices?.usd?.input) != null && number(best?.prices?.usd?.input) == null) best = model;
  }
  return best;
}
export function createModelIndex(library) {
  // ID 与名称分开建索引：同名的另一个条目不能把精确 ID 顶成 null。
  const idExact = new Map(), idLoose = new Map();
  const nameExact = new Map(), nameLoose = new Map();
  const families = new Map();
  for (const model of library?.models || []) {
    for (const value of fieldStrings(model, ID_FIELDS)) addToIndexes(idExact, idLoose, value, model);
    for (const value of fieldStrings(model, NAME_FIELDS)) addToIndexes(nameExact, nameLoose, value, model);
    // 族索引只按 ID 建：名称里的"1017"这类编号不该影响族归属。
    for (const value of fieldStrings(model, ID_FIELDS)) {
      const key = familyKeyOf(value);
      if (!key) continue;
      let bucket = families.get(key);
      if (!bucket) families.set(key, bucket = []);
      if (!bucket.includes(model)) bucket.push(model);
    }
  }
  return {
    lookup(model) {
      const source = typeof model === "string" ? { id: model } : (model || {});
      const ids = fieldStrings(source, ID_FIELDS).map(modelVariants).filter(Boolean);
      const names = fieldStrings(source, NAME_FIELDS).map(modelVariants).filter(Boolean);
      const idExactKeys = [...new Set(ids.map((v) => v.full))];
      const idAllKeys = [...new Set(ids.flatMap((v) => [v.full, ...v.loose]))];

      // 1) 原始完整 ID 优先；2) 才允许供应商前缀和尾部 free 的容错变体。
      let found = resolve([idExact], idExactKeys);
      if (found.hit) return found.model;
      found = resolve([idExact, idLoose], idAllKeys);
      if (found.hit) return found.model;

      // 3) ID 全都没命中时才查名称；名称同样分完整键和容错键。
      const nameExactKeys = [...new Set(names.map((v) => v.full))];
      const nameAllKeys = [...new Set(names.flatMap((v) => [v.full, ...v.loose]))];
      found = resolve([nameExact], nameExactKeys);
      if (found.hit) return found.model;
      found = resolve([nameExact, nameLoose], nameAllKeys);
      if (found.hit) return found.model;

      // 4) 最后一级：不带版本号的通用 ID 当「同族最新」的别名。
      //    只有查询本身没有任何版本号时才走这里，带版本号的必须精确命中，
      //    否则 deepseek-v4-flash 会被悄悄解析成 v4.1 的价格。
      for (const variants of ids) {
        if (hasVersionToken(variants.full)) continue;
        const bucket = families.get(familyKeyOf(variants.full));
        if (!bucket || !bucket.length) continue;
        return newestOf(bucket);
      }
      return null;
    },
    size: idExact.size + idLoose.size + nameExact.size + nameLoose.size + families.size,
  };
}
export function providerCacheReadPrice(model) {
  const value = number(model?.cost?.cache?.read);
  return value != null ? value : null;
}
function releaseTimestamp(value) {
  if (value == null || value === "") return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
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
    inputPrice: model?.free === true ? 0 : number(model?.cost?.input) ?? number(libraryEntry?.prices?.usd?.input),
    outputPrice: model?.free === true ? 0 : number(model?.cost?.output) ?? number(libraryEntry?.prices?.usd?.output),
    intelligence: number(libraryEntry?.abilityIndex),
    abilityScores: libraryAbilityScores(libraryEntry),
    abilityRanks: isRankingVariant(model) ? {} : libraryEntry?.abilityRanks || {},
    context: number(model?.context) ?? number(libraryEntry?.context),
    libraryId: libraryEntry?.id || null,
    releaseDate: libraryEntry?.releaseDate || "",
    releasedAt: releaseTimestamp(libraryEntry?.releaseDate),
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

// Ranked reference mapping is a comparison surrogate, never an identity proof.
const referenceIndexes = new WeakMap();
function referenceIndex(library) {
  if(!library || typeof library!=="object")return createModelIndex(library);
  if(!referenceIndexes.has(library))referenceIndexes.set(library,createModelIndex(library));
  return referenceIndexes.get(library);
}
export function rankModelMatches(source, library, limit = 5) {
  const models = library?.models || [];
  const exact = referenceIndex(library).lookup(source);
  const words = new Set(tokensOf([source?.id, source?.apiId, source?.name].filter(Boolean).join(" ")));
  const abilities=models.map(m=>number(m.abilityIndex)).filter(x=>x!=null).sort((a,b)=>a-b);
  const baseline=number(source?.intelligence ?? source?.abilityIndex) ?? abilities[Math.floor(abilities.length/2)] ?? 65;
  const score = m => {
    if (m === exact) return 10000;
    const other = new Set(tokensOf([m.id,m.canonicalModelId,m.name,m.providerId,m.providerName].join(" ")));
    let s = 0; for (const w of words) if (other.has(w)) s += /^\d/.test(w) ? 12 : 20;
    if (number(source?.intelligence ?? source?.abilityIndex) != null && number(m.abilityIndex) != null) s += 15 - Math.abs((source.intelligence ?? source.abilityIndex)-m.abilityIndex)/5;
    if (number(source?.context)>0 && number(m.context)>0) s += 8/(1+Math.abs(Math.log2(source.context/m.context)));
    if(number(m.abilityIndex)!=null)s += 6/(1+Math.abs(baseline-m.abilityIndex));
    if(number(m.prices?.usd?.cacheRead)!=null)s += 1;
    return s;
  };
  return models.map(m=>({model:m,score:score(m)})).sort((a,b)=>b.score-a.score || String(a.model.id).localeCompare(String(b.model.id))).slice(0,Math.max(1,limit));
}
export function resolveRealModel(source, library, override) {
  const models = library?.models || [];
  const manual = override?.id ? models.find(m=>m.id===override.id || m.canonicalModelId===override.id) || referenceIndex(library).lookup(override) : null;
  const candidates = rankModelMatches(source,library);
  return {model:manual || candidates[0]?.model || null, automatic:candidates[0]?.model || null, manual:!!manual, candidates:candidates.map(x=>x.model.id)};
}
