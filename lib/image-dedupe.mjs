import { createHash } from "node:crypto";

// 只按内联图片的实际字节去重：媒体类型 / data URL 写法不同，只要字节相同就是同一张。
// http(s) URL 可能换内容，绝不当成稳定的图片身份。
function inlineHash(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;
  try { return createHash("sha256").update(s, "base64").digest("hex"); }
  catch { return null; }
}
function dataUrlHash(url) {
  if (typeof url !== "string" || !/^data:image[/]/i.test(url)) return null;
  const comma = url.indexOf(",");
  if (comma < 0 || !/;base64/i.test(url.slice(0, comma))) return null;
  return inlineHash(url.slice(comma + 1).replace(/\s+/g, ""));
}
function imageHash(part, protocol) {
  if (!part || typeof part !== "object") return null;
  if (protocol === "gemini") {
    const inline = part.inlineData || part.inline_data;
    return /^image\//i.test(String(inline?.mimeType || inline?.mime_type || "")) ? inlineHash(inline?.data) : null;
  }
  if (part.type === "image" && part.source?.type === "base64") return inlineHash(part.source.data);
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
  if (url) return dataUrlHash(url);
  return null;
}
function containers(body, protocol) {
  const out = [];
  const add = (parts) => { if (Array.isArray(parts)) out.push(parts); };
  if (protocol === "gemini") {
    for (const item of Array.isArray(body?.contents) ? body.contents : []) add(item?.parts);
    return out;
  }
  if (protocol === "responses") {
    for (const item of Array.isArray(body?.input) ? body.input : []) add(item?.content);
    return out;
  }
  for (const item of Array.isArray(body?.messages) ? body.messages : []) add(item?.content);
  return out;
}

// Bun 宿主在多次请求之间复用这个对象。只在 onResponse 后提交已见图片，
// 避免首轮失败 / 被取消后，下一轮把从未成功处理的图片删掉。
export function createImageDeduper({ maxSessions = 128, maxHashes = 512 } = {}) {
  const sessions = new Map();
  const touch = (session, entry) => { sessions.delete(session); sessions.set(session, entry); };
  const trim = (entry) => {
    while (entry.seen.size > maxHashes) entry.seen.delete(entry.seen.keys().next().value);
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
  };
  const request = (body, session) => {
    const sid = String(session || "").trim();
    if (!sid || !body || typeof body !== "object") return undefined;
    const protocol = Array.isArray(body.contents) ? "gemini" : Array.isArray(body.input) ? "responses" : "chat";
    const boxes = containers(body, protocol);
    const refs = [];
    for (const parts of boxes) for (const part of parts) {
      const hash = imageHash(part, protocol);
      if (hash) refs.push({ part, hash });
    }
    const entry = sessions.get(sid) || { seen: new Map(), pending: new Set(), active: 0, ambiguous: false };
    // 通知没有请求 ID：并发整批不提交，漏通知时保持 fail-open，不能串账。
    entry.active++;
    if (entry.active > 1) entry.ambiguous = true;
    entry.pending = new Set();
    touch(sid, entry);
    trim(entry);
    if (!refs.length || entry.ambiguous) return undefined;
    const lastAt = new Map();
    refs.forEach((ref, i) => lastAt.set(ref.hash, i));
    const drop = new Set();
    const pending = new Set();
    refs.forEach((ref, i) => {
      // 新图在一次请求里重复出现时保留最后一次；历史已完成的同图全部移除。
      if (entry.seen.has(ref.hash) || lastAt.get(ref.hash) !== i) drop.add(ref.part);
      pending.add(ref.hash);
    });
    entry.pending = pending;
    touch(sid, entry);
    trim(entry);
    if (!drop.size) return undefined;
    for (const parts of boxes) {
      const kept = parts.filter((part) => !drop.has(part));
      if (kept.length === parts.length) continue;
      parts.splice(0, parts.length, ...kept);
    }
    return body;
  };
  const response = (session, { success = true } = {}) => {
    const sid = String(session || "").trim();
    const entry = sessions.get(sid);
    if (!entry || !entry.active) return;
    entry.active--;
    if (!success || entry.ambiguous) {
      entry.pending = new Set();
      if (!entry.active) entry.ambiguous = false;
      return;
    }
    for (const hash of entry.pending) {
      entry.seen.delete(hash);
      entry.seen.set(hash, Date.now());
    }
    entry.pending = new Set();
    touch(sid, entry);
    trim(entry);
  };
  return { request, response };
}
