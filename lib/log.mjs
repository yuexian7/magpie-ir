// 轻量日志：异步追加，单文件最多 1 MiB；超限时从最旧完整行开始丢弃。
// 用户操作走 op()，不会被普通调试日志的队列上限挤掉。写日志永远不能拖垮宿主。

import { appendFile, readFile, rename, stat, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 1024 * 1024;
const MAX_QUEUE = 200;

function jsonOf(v) {
  if (v === undefined || v === null) return "";
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v, (k, x) => {
      if (x instanceof Error) return { name: x.name, message: x.message, stack: String(x.stack || "").split("\n").slice(0, 4).join(" | ") };
      if (typeof x === "bigint") return String(x);
      return x;
    });
    return s && s.length > 2000 ? s.slice(0, 2000) + "…" : s;
  } catch {
    try { return String(v).slice(0, 1000); } catch { return ""; }
  }
}

// 读回最近的某类操作记录（真实事件时间最新在前）。设置页最多显示 5 条观察记录，
// 只有日志里写过的事实才算数：调用方写不进去，页面就显示没有记录。
export async function readOps(file, action, limit = 5) {
  const want = String(action || "");
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 5)));
  let text = "";
  try { text = await readFile(file, "utf8"); } catch { return []; }
  const lines = text.split("\n");
  const out = [];
  const seen = new Set();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const at = line.indexOf(" [op] ");
    if (at < 0) continue;
    const rest = line.slice(at + 6);
    const sp = rest.indexOf(" ");
    if (sp <= 0) continue;
    if (rest.slice(0, sp) !== want) continue;
    let payload = null;
    try { payload = JSON.parse(rest.slice(sp + 1)); } catch { continue; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    // 归档补采的日志写入时间不是请求时间；明确的 0 也必须保留为未知时间。
    const eventAt = Object.prototype.hasOwnProperty.call(payload, "at")
      ? numOf(payload.at) : (Date.parse(line.slice(0, at)) || 0);
    const row = { ...payload, at: eventAt };
    // 同一归档同类事件只显示一次；实时记录没有 ref 时按完整事实去重。
    const key = JSON.stringify([row.ref || "", row.at, row.provider || "", row.model || "", row.kind || "", row.detail || ""]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  // 必须先读完再排序/截断，否则迟到的旧归档会挤掉真正的新事件。
  return out.sort((a, b) => b.at - a.at).slice(0, max);
}

function numOf(v) {
  if (v == null || v === "" || typeof v === "boolean") return 0;
  const n = typeof v === "string" && !Number.isFinite(Number(v)) ? Date.parse(v) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function makeLogger(file, { mirror = true, maxBytes = MAX_BYTES } = {}) {
  let dirReady = false;
  let queue = Promise.resolve();
  let pending = 0;
  const limit = Math.max(1024, Number(maxBytes) || MAX_BYTES);

  async function ensureDir() {
    if (dirReady) return;
    try { await mkdir(dirname(file), { recursive: true }); } catch {}
    dirReady = true;
  }
  async function writeTrimmed(line) {
    const previous = await readFile(file, "utf8").catch(() => "");
    const lines = (previous + line).split("\n");
    // split 最后留下一个空串；保留完整行，绝不让下一行接上半个时间戳。
    let text = lines.join("\n");
    while (Buffer.byteLength(text, "utf8") > limit && lines.length > 2) {
      lines.shift();
      text = lines.join("\n");
    }
    if (Buffer.byteLength(text, "utf8") > limit) text = line.slice(-limit);
    const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
    await writeFile(tmp, text, "utf8");
    try { await rename(tmp, file); }
    catch (err) {
      // Windows 偶发 AV / 其它读者占用：退回复读追加，下一次写入再裁行。
      try { await appendFile(file, line, "utf8"); } catch {}
      try { const { unlink } = await import("node:fs/promises"); await unlink(tmp); } catch {}
      if (!err) throw err;
    }
  }
  function enqueue(line, audit) {
    if (!audit && pending > MAX_QUEUE) return;
    pending++;
    queue = queue.then(async () => {
      try {
        await ensureDir();
        const current = await stat(file).then((s) => s.size).catch(() => 0);
        if (current + Buffer.byteLength(line, "utf8") > limit) await writeTrimmed(line);
        else await appendFile(file, line, "utf8");
      } catch {}
      pending--;
    }).catch(() => {});
  }
  function emit(level, msg, data) {
    const line = new Date().toISOString() + " [" + level + "] " + msg + (data === undefined ? "" : " " + jsonOf(data)) + "\n";
    if (mirror) { try { console.error("[ir]", level, msg, data === undefined ? "" : jsonOf(data)); } catch {} }
    enqueue(line, level === "op");
  }
  return {
    file,
    debug: (m, d) => emit("debug", m, d),
    info: (m, d) => emit("info", m, d),
    warn: (m, d) => emit("warn", m, d),
    error: (m, d) => emit("error", m, d),
    op: (action, d) => emit("op", String(action || "user.operation"), d),
    flush: () => queue,
  };
}
