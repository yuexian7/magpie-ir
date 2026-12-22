// 轻量日志：异步追加，最多保留 10000 行；到顶时一次裁掉最旧 5000 行。
// 正常路径只 append + stat，不每写一条就重写整个文件；用户操作走 op()，
// 不会被普通调试日志的队列上限挤掉。写日志永远不能拖垮宿主。
// 字节上限只是兜底，防止异常巨行/旧文件把磁盘写满；正常日志按行数轮转。

import { appendFile, readFile, rename, stat, mkdir, writeFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LINES = 10000;
const ROTATE_LINES = 5000;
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

// 只认以换行结束的完整记录：文件末尾那一小截经常是进程崩溃留下的半行，
// 丢掉它再追加，日志里就不会出现「半行 + 下一条时间戳」粘在一起。
function completeLines(text) {
  if (!text) return [];
  const rows = text.split("\n");
  // 正常文件最后是空串；异常文件最后是半行。两种情况都不算完整记录。
  rows.pop();
  return rows;
}

export function makeLogger(file, { mirror = true, maxBytes = MAX_BYTES, maxLines = MAX_LINES, rotateLines = ROTATE_LINES } = {}) {
  let dirReady = false;
  let queue = Promise.resolve();
  let pending = 0;
  // 行数缓存只在首次写/外部改动/轮转失败后重读；正常追加不扫全文件。
  let lineCount = null;
  let expectedSize = -1;
  let needBreak = false;
  let tmpSeq = 0;
  const limit = Math.max(1024, Number(maxBytes) || MAX_BYTES);
  const lineLimit = Math.max(2, Math.floor(Number(maxLines) || MAX_LINES));
  const batch = Math.max(1, Math.min(lineLimit - 1, Math.floor(Number(rotateLines) || ROTATE_LINES)));
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rowOf = (line) => (line.endsWith("\n") ? line.slice(0, -1) : line);

  // 按字节上限丢掉最旧完整行；最新一行如果自己就超过上限，调用方早已整条丢弃。
  function fitBytes(rows) {
    let bytes = 0;
    for (const row of rows) bytes += Buffer.byteLength(row, "utf8") + 1;
    let start = 0;
    while (start < rows.length - 1 && bytes > limit) {
      bytes -= Buffer.byteLength(rows[start], "utf8") + 1;
      start++;
    }
    return rows.slice(start);
  }

  async function ensureDir() {
    if (dirReady) return;
    try { await mkdir(dirname(file), { recursive: true }); } catch {}
    dirReady = true;
  }

  // 原子替换：先写同目录临时文件再 rename。Windows 上 AV/索引器偶发占用会让
  // rename 短暂 EPERM/EACCES，这里重试几次；仍失败就交给调用方退回复写。
  async function writeAtomic(text) {
    const tmp = file + "." + process.pid + "." + Date.now() + "." + (++tmpSeq) + ".tmp";
    try {
      await writeFile(tmp, text, "utf8");
    } catch {
      try { await unlink(tmp); } catch {}
      return false;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file);
        return true;
      } catch (err) {
        const code = err && err.code;
        const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "ENOTEMPTY";
        if (!transient || attempt >= 3) {
          try { await unlink(tmp); } catch {}
          return false;
        }
        await delay(10 * (attempt + 1));
      }
    }
  }

  // 重新从磁盘数行并修正尾部半行；只在首次写、外部改动或写失败后调用。
  async function syncState() {
    let text = "";
    try { text = await readFile(file, "utf8"); } catch {}
    const rows = completeLines(text);
    lineCount = rows.length;
    expectedSize = Buffer.byteLength(text, "utf8");
    needBreak = !!(text && !text.endsWith("\n"));
    if (needBreak) {
      // 先尝试原子清掉半行；清不掉就在下一条 append 前补换行，至少不再粘行。
      const repaired = rows.length ? rows.join("\n") + "\n" : "";
      if (await writeAtomic(repaired)) {
        needBreak = false;
        expectedSize = Buffer.byteLength(repaired, "utf8");
      }
    }
  }

  // 重写文件：rotate 时一次只留最新 5000 行；否则只按字节上限兜底。
  async function rewriteWith(line, rotate) {
    let previous = "";
    try { previous = await readFile(file, "utf8"); } catch {}
    const rows = completeLines(previous);
    needBreak = !!(previous && !previous.endsWith("\n"));
    const all = rows.concat([rowOf(line)]);
    const keepCount = rotate ? Math.max(1, lineLimit - batch) : lineLimit;
    let keep = all.slice(Math.max(0, all.length - keepCount));
    keep = fitBytes(keep);
    const text = keep.length ? keep.join("\n") + "\n" : "";
    if (!(await writeAtomic(text))) return false;
    lineCount = keep.length;
    expectedSize = Buffer.byteLength(text, "utf8");
    needBreak = false;
    return true;
  }

  // 原子替换失败时的最后退路：整行追加。宁可暂时超过行数上限，也不丢事件、
  // 不写半行；缓存置空，下一条写入会重新数行并再次尝试轮转。
  async function appendFallback(line) {
    try {
      const payload = (needBreak ? "\n" : "") + line;
      await appendFile(file, payload, "utf8");
      needBreak = false;
    } catch {}
    lineCount = null;
    expectedSize = -1;
  }

  async function safeAppend(line) {
    let dirty = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const payload = (needBreak ? "\n" : "") + line;
      try {
        await appendFile(file, payload, "utf8");
        if (dirty) {
          lineCount = null;
          expectedSize = -1;
        } else {
          // 补过换行的旧半行也算一条完整行；这样下一条不会又把它算成新的。
          if (needBreak) lineCount += 1;
          lineCount += 1;
          expectedSize += Buffer.byteLength(payload, "utf8");
          needBreak = false;
        }
        return true;
      } catch {
        dirty = true;
        await syncState();
        if (attempt < 2) await delay(15 * (attempt + 1));
      }
    }
    return false;
  }

  async function writeLine(line) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    // 单条就超过字节兜底上限：整条丢弃，绝不截成半行（jsonOf 已限制常规数据长度）。
    if (lineBytes > limit) return;
    await ensureDir();
    const size = await stat(file).then((s) => s.size).catch(() => 0);
    if (lineCount === null || size !== expectedSize) await syncState();
    if (lineCount === null) lineCount = 0;
    // 达到行数上限时整批轮转：保留最新 5000 行（含本条），而不是每超一条删一条。
    if (lineCount + 1 >= lineLimit) {
      if (!(await rewriteWith(line, true))) await appendFallback(line);
      return;
    }
    if (expectedSize + lineBytes > limit) {
      if (!(await rewriteWith(line, false))) await appendFallback(line);
      return;
    }
    if (!(await safeAppend(line))) {
      if (!(await rewriteWith(line, false))) await appendFallback(line);
    }
  }

  function enqueue(line, audit) {
    if (!audit && pending > MAX_QUEUE) return;
    pending++;
    queue = queue.then(async () => {
      try { await writeLine(line); } catch {}
      pending--;
    }).catch(() => {});
  }
  function emit(level, msg, data) {
    try {
      const line = new Date().toISOString() + " [" + level + "] " + msg + (data === undefined ? "" : " " + jsonOf(data)) + "\n";
      if (mirror) { try { console.error("[ir]", level, msg, data === undefined ? "" : jsonOf(data)); } catch {} }
      enqueue(line, level === "op");
    } catch {}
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
