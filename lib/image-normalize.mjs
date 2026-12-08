// IR 的请求前图片规范化。
//
// 整合自 magpie-image-normalize 插件的 image-normalize.hooks.mjs（协议与行为一致），
// 改成 IR 自己的独立模块由根代理在请求钩子里调用：先标准化当前请求里的内联图片，
// 再交给图片去重（lib/image-dedupe.mjs），去重才能按标准化后的真实字节算散列。
//
// 修的故障：某些网页 / 缩略图服务导出的 JPEG，色度通道采样因子不一致
// （例如 Y 2x2 / Cb 1x1 / Cr 1x2）。大多数解码器都能读，严格的 upstream 校验会直接回
// 400「a parameter specified in the request is not valid」。这里只把这类采样异常的
// JPEG 解码、重编码成采样一致的 baseline JPEG，其它图片原样放行。
//
// 约束：
//   * 只处理内联 data URI 图片；http(s) 图片、multipart 上传不经手。
//   * 只重编码 JPEG；PNG/GIF/WebP 原样放行（上游接受这些格式）。
//   * 默认只修 JPEG 的采样异常；fixAll / fixUnknown 可显式打开。
//   * 不动 model / stream / tools / tool_choice，也不动其它任何字段。
//   * 内部异常一律原图放行；而且是「先收集、后写入」两阶段提交，
//     中途出错不会留下改了一半的 body。
//   * 结果按原始字节的 SHA-256 缓存（有上限），同一张图多轮重复发送只解码一次；
//     编码是确定的，同一份原始字节永远得到同一份输出字节，去重才算得准。
//   * enabled=false 时零修改：不扫 body、不碰缓存（开关由根代理从 settings.imageNormalize 映射）。
//
// 编解码用 vendor/jpeg-js（纯 JS、BSD-3-Clause，见 vendor/jpeg-js/LICENSE），
// 无原生依赖、无网络。
//
// API：
//   createImageNormalizer(defaultOptions = {}) → { request(body, protocol, overrides = {}) }
//   request 同步执行，只在真的改了图片时返回 body，否则返回 undefined。
//   protocol: "chat" | "responses" | "anthropic" | "gemini"；其它值一律不动。
//   overrides 按次覆盖实例默认值（enabled / fixAll / fixUnknown / maxFixBytes /
//   maxSide / jpegQuality / cacheSize）；overrides.signal.aborted 为真时直接放行。

import { createHash } from "node:crypto";
import jpegJs from "../vendor/jpeg-js/index.cjs";

const decodeJpeg = jpegJs.decode;
const encodeJpeg = jpegJs.encode;

export const DEFAULTS = Object.freeze({
  enabled: true,                  // 根代理把 settings.imageNormalize 映射到这里；false 时零修改
  fixAll: false,                  // true 时所有 JPEG 都重编码，而不只是采样异常的
  fixUnknown: false,              // 嗅探不出格式、但仍能当 JPEG 解码的数据也尝试修
  maxFixBytes: 26 * 1024 * 1024,  // 超过这个大小直接放行，别在请求钩子里做重活
  maxSide: 0,                     // 重编码时把最长边缩到这个像素；0 表示保持原尺寸
  jpegQuality: 90,
  cacheSize: 256,                 // 规范化结果缓存条数；0 表示不缓存
});

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// data:image/jpeg;base64,....
export function parseDataUri(value) {
  if (typeof value !== "string") return null;
  const comma = value.indexOf(",");
  if (comma < 0 || !/^data:/i.test(value)) return null;
  const head = value.slice(5, comma);
  if (!/;base64$/i.test(head)) return null;
  return { mime: head.replace(/;base64$/i, "") || "image/jpeg", data: value.slice(comma + 1) };
}

export function sniff(buf) {
  if (!buf || typeof buf.length !== "number") return "unknown";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpeg";
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length > 6 && buf.subarray(0, 3).toString("latin1") === "GIF") return "gif";
  if (buf.length > 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return "unknown";
}

// 只走 JPEG 的段结构读帧头采样因子，不解码像素：知道各通道采样是否一致就够。
export function jpegFrame(buf) {
  if (!buf || buf.length < 4) return null;
  let p = 2;
  while (p + 3 < buf.length) {
    if (buf[p] !== 0xff) return null;
    const marker = buf[p + 1];
    if (marker === 0xd8) { p += 2; continue; }
    if (marker === 0xd9 || marker === 0xda || (marker >= 0xd0 && marker <= 0xd7)) return null;
    const len = buf.readUInt16BE(p + 2);
    if (len < 2 || p + 2 + len > buf.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      const nf = buf[p + 9];
      if (nf < 1 || p + 10 + nf * 3 > buf.length) return null;
      const comps = [];
      for (let k = 0; k < nf; k++) {
        const o = p + 10 + k * 3;
        comps.push({ h: buf[o + 1] >> 4, v: buf[o + 1] & 15 });
      }
      return { progressive: marker === 0xc2 || marker === 0xc3, comps };
    }
    p += 2 + len;
  }
  return null;
}

// 色度必须各通道一致、为方、且能整除亮度的因子，否则 MCU 布局不是严格解码器期待的形状。
export function needsReencode(frame) {
  if (!frame || !Array.isArray(frame.comps) || frame.comps.length < 3) return false;
  const comps = frame.comps;
  const lum = comps[0];
  const h = comps[1].h;
  const v = comps[1].v;
  for (let i = 1; i < comps.length; i++) if (comps[i].h !== h || comps[i].v !== v) return true;
  if (!h || !v) return true;
  if (lum.h % h !== 0 || lum.v % v !== 0) return true;
  return false;
}

export function shouldFix(format, frame, opts) {
  if (format === "jpeg") return !!(opts.fixAll || needsReencode(frame));
  if (format === "unknown") return !!opts.fixUnknown;
  return false;
}

export function downscale(rgb, maxSide) {
  if (!maxSide || maxSide <= 0) return rgb;
  const longest = Math.max(rgb.width, rgb.height);
  if (longest <= maxSide) return rgb;
  const scale = maxSide / longest;
  const w = Math.max(1, Math.round(rgb.width * scale));
  const h = Math.max(1, Math.round(rgb.height * scale));
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y / scale);
    const sy1 = Math.min(rgb.height - 1, Math.ceil((y + 1) / scale) - 1);
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor(x / scale);
      const sx1 = Math.min(rgb.width - 1, Math.ceil((x + 1) / scale) - 1);
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          const o = (sy * rgb.width + sx) * 4;
          r += rgb.data[o]; g += rgb.data[o + 1]; b += rgb.data[o + 2]; a += rgb.data[o + 3]; n++;
        }
      }
      if (!n) continue;
      const o2 = (y * w + x) * 4;
      out[o2] = Math.round(r / n); out[o2 + 1] = Math.round(g / n);
      out[o2 + 2] = Math.round(b / n); out[o2 + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, data: out };
}

const CACHE_MAX_BYTES = 48 * 1024 * 1024;
const MAX_BYTES_CAP = 512 * 1024 * 1024;
const MAX_SIDE_CAP = 16384;
const MAX_CACHE_CAP = 4096;

function boolOf(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value === false || value === 0 || value === "false" || value === "0" || value === "off") return false;
  return true;
}

function numOf(value, fallback, min, max) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

// 只认已知选项，其它键（例如 overrides.signal）忽略；数值夹到安全区间。
export function resolveOptions(defaultOptions, overrides) {
  const o = { ...DEFAULTS };
  for (const src of [defaultOptions, overrides]) {
    if (!src || typeof src !== "object") continue;
    if (src.enabled !== undefined) o.enabled = boolOf(src.enabled, o.enabled);
    if (src.fixAll !== undefined) o.fixAll = boolOf(src.fixAll, o.fixAll);
    if (src.fixUnknown !== undefined) o.fixUnknown = boolOf(src.fixUnknown, o.fixUnknown);
    if (src.maxFixBytes !== undefined) o.maxFixBytes = numOf(src.maxFixBytes, o.maxFixBytes, 0, MAX_BYTES_CAP);
    if (src.maxSide !== undefined) o.maxSide = numOf(src.maxSide, o.maxSide, 0, MAX_SIDE_CAP);
    if (src.jpegQuality !== undefined) o.jpegQuality = numOf(src.jpegQuality, o.jpegQuality, 1, 100);
    if (src.cacheSize !== undefined) o.cacheSize = numOf(src.cacheSize, o.cacheSize, 0, MAX_CACHE_CAP);
  }
  return o;
}

// 纯函数：解码 →（可选）缩放 → 重编码。不缓存，异常一律返回 null（原图放行）。
export function normalizeJpeg(bytes, opts) {
  if (!bytes || !bytes.length) return null;
  if (bytes.length > opts.maxFixBytes) return null;
  let decoded;
  try {
    decoded = decodeJpeg(bytes, { maxMemoryUsageInMB: 1024, useTArray: false });
  } catch {
    return null; // 解不出来就保持原图，宁可不修，也不要把图丢掉
  }
  if (!decoded || !decoded.width || !decoded.height || !decoded.data) return null;
  const framed = downscale(decoded, opts.maxSide);
  let out;
  try {
    out = encodeJpeg({ data: framed.data, width: framed.width, height: framed.height }, opts.jpegQuality);
  } catch {
    return null;
  }
  if (!out || !out.data || !out.data.length) return null;
  const base64 = Buffer.from(out.data).toString("base64");
  const dataUri = "data:image/jpeg;base64," + base64;
  return { dataUri, bytes: Buffer.byteLength(dataUri) };
}

// 有上限的 LRU：命中就提到最新，超限删最旧的；limit <= 0 表示完全不缓存。
// 条数之外再压一个固定字节预算，避免缓存 256 张 20 MB 图把共用的宿主进程撑爆。
export function cachePut(cache, key, value, limit, maxBytes = CACHE_MAX_BYTES) {
  if (!(limit > 0)) return;
  cache.delete(key);
  cache.set(key, value);
  let total = 0;
  for (const item of cache.values()) total += (item && item.bytes) || 0;
  while (cache.size > 1 && (cache.size > limit || total > maxBytes)) {
    const oldest = cache.keys().next().value;
    total -= (cache.get(oldest) && cache.get(oldest).bytes) || 0;
    cache.delete(oldest);
  }
}

function urlOf(value) {
  if (typeof value === "string") return value;
  return value && typeof value.url === "string" ? value.url : "";
}

// 一个可改写的图片位置：get 读当前 data URI，set 写回新 URI，restore 还原到收集时的样子。
// set 保持客户端原来的形状：字符串还是字符串，对象还是对象（有的上游只读 .url）。
function addUrlSlot(part, key, slots) {
  const current = part[key];
  const uri = urlOf(current);
  if (!uri.startsWith("data:")) return;
  slots.push({
    get: () => urlOf(part[key]),
    set: (next) => { part[key] = typeof part[key] === "string" ? next : { ...(part[key] || {}), url: next }; },
    restore: () => { part[key] = current; },
  });
}

// inlineData / inline_data、source 这类 { [mimeKey], data } 的 base64 容器。
function addInlineSlot(holder, dataKey, mimeKey, slots) {
  if (!holder || typeof holder[dataKey] !== "string") return;
  const currentData = holder[dataKey];
  const currentMime = holder[mimeKey];
  slots.push({
    get: () => "data:" + (holder[mimeKey] || "image/jpeg") + ";base64," + holder[dataKey],
    set: (next) => {
      const parsed = parseDataUri(next);
      if (!parsed) return;
      holder[mimeKey] = parsed.mime;
      holder[dataKey] = parsed.data;
    },
    restore: () => {
      if (currentMime === undefined) delete holder[mimeKey]; else holder[mimeKey] = currentMime;
      holder[dataKey] = currentData;
    },
  });
}

// 按协议找出请求里所有内联图片的位置。只收 data: 开头的位置，http(s) 图片不进列表。
export function slotsFor(protocol, body) {
  const slots = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return slots;

  if (protocol === "chat" || protocol === "responses" || protocol === "anthropic") {
    for (const msg of Array.isArray(body.messages) ? body.messages : []) {
      if (!msg || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "image_url" || part.type === "input_image") addUrlSlot(part, "image_url", slots);
        else if (part.type === "image" && part.source && part.source.type === "base64") addInlineSlot(part.source, "data", "media_type", slots);
      }
    }
  }

  if (protocol === "responses") {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (!item || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type !== "input_image" && part.type !== "image") continue;
        // responses 的 input_image 正常是 image_url；少数客户端用 url。谁在用就改谁，别加新字段。
        if (part.image_url !== undefined) addUrlSlot(part, "image_url", slots);
        else addUrlSlot(part, "url", slots);
      }
    }
  }

  if (protocol === "gemini") {
    for (const content of Array.isArray(body.contents) ? body.contents : []) {
      if (!content || !Array.isArray(content.parts)) continue;
      for (const part of content.parts) {
        if (!part || typeof part !== "object") continue;
        // Gemini REST 用 inlineData/mimeType；有些转发层用 snake_case，两边都认。
        if (part.inlineData) addInlineSlot(part.inlineData, "data", "mimeType", slots);
        else if (part.inline_data) addInlineSlot(part.inline_data, "data", "mime_type", slots);
      }
    }
  }

  return slots;
}

function normalizeCached(bytes, opts, cache) {
  const key = sha256(bytes);
  const hit = cache.get(key);
  if (hit) {
    cachePut(cache, key, hit, opts.cacheSize); // 命中即提到最新
    return hit;
  }
  const fixed = normalizeJpeg(bytes, opts);
  if (!fixed) return null;
  cachePut(cache, key, fixed, opts.cacheSize);
  return fixed;
}

export function createImageNormalizer(defaultOptions = {}) {
  const base = resolveOptions(defaultOptions, null);
  const cache = new Map();

  function request(body, protocol, overrides = {}) {
    const opts = resolveOptions(base, overrides);
    if (!opts.enabled) return undefined; // 开关关掉时零修改、零扫描
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    if (overrides && overrides.signal && overrides.signal.aborted) return undefined;

    // 第一段：只收集要改的位置，不改 body；任何异常都在这里丢掉整次修改。
    let planned = null;
    try {
      for (const slot of slotsFor(protocol, body)) {
        const src = parseDataUri(slot.get());
        if (!src || !/^image\//i.test(src.mime)) continue;
        // 只看开头一小段 base64 就能认出格式：PNG / WebP 这类不归我们管的图不必解整串
        // （agent 的截图请求里 PNG 常常是几 MB，每轮都全解一次纯属浪费）。128 个字符足够
        // 覆盖换行等空白，解出来至少几十字节，够认前 14 个魔数字节。
        const format = sniff(Buffer.from(src.data.slice(0, 128), "base64"));
        if (format !== "jpeg" && !(format === "unknown" && opts.fixUnknown)) continue;
        const bytes = Buffer.from(src.data, "base64");
        // 体积上限是策略，不是只省成本：缓存命中也要守，否则按次收紧的 overrides 会没效果。
        if (bytes.length > opts.maxFixBytes) continue;
        const frame = format === "jpeg" ? jpegFrame(bytes) : null;
        if (!shouldFix(format, frame, opts)) continue;
        const fixed = normalizeCached(bytes, opts, cache);
        if (!fixed) continue;
        (planned || (planned = [])).push({ slot, uri: fixed.dataUri });
      }
    } catch {
      return undefined;
    }
    if (!planned || !planned.length) return undefined;

    // 第二段：真的写入。写入阶段出错就把已经改过的位置还原，仍然算「原图放行」。
    const applied = [];
    try {
      for (const item of planned) {
        applied.push(item);
        item.slot.set(item.uri);
      }
    } catch {
      for (let i = applied.length - 1; i >= 0; i--) {
        try { applied[i].slot.restore(); } catch {}
      }
      return undefined;
    }
    return body;
  }

  return { request };
}

// 给测试和排查用；不属于稳定 API。
export const __internals = {
  DEFAULTS,
  parseDataUri,
  sniff,
  jpegFrame,
  needsReencode,
  shouldFix,
  downscale,
  normalizeJpeg,
  resolveOptions,
  cachePut,
  slotsFor,
  sha256,
};
