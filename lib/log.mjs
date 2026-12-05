// 轻量日志：写插件目录里的 .ir-log.txt，异步追加、超过上限就轮转。
//
// 设计原则：日志永远不能拖慢插件，也不能在插件出问题时抛错。
//   * 写入走队列，串行追加，避免并发写坏文件；
//   * 每行都镜像到 stderr，方便在 magpie 的插件日志里直接看到；
//   * 超过 MAX_BYTES 就轮转成 .1，只保留一份历史；
//   * 队列过长就丢弃（宁可少日志，也不让宿主被日志卡住）。

import { appendFile, rename, stat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 512 * 1024;
const MAX_QUEUE = 200;

function jsonOf(v) {
  if (v === undefined || v === null) return "";
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v, (k, x) => {
      if (x instanceof Error) {
        return { name: x.name, message: x.message, stack: String(x.stack || "").split("\n").slice(0, 4).join(" | ") };
      }
      if (typeof x === "bigint") return String(x);
      return x;
    });
    return s && s.length > 2000 ? s.slice(0, 2000) + "…" : s;
  } catch {
    try { return String(v).slice(0, 1000); } catch { return ""; }
  }
}

export function makeLogger(file, { mirror = true } = {}) {
  let size = -1;
  let dirReady = false;
  let queue = Promise.resolve();
  let pending = 0;

  async function ensureDir() {
    if (dirReady) return;
    try { await mkdir(dirname(file), { recursive: true }); } catch {}
    dirReady = true;
  }
  async function ensureSize() {
    if (size >= 0) return;
    try { size = (await stat(file)).size; } catch { size = 0; }
  }
  async function rotate() {
    if (size < MAX_BYTES) return;
    try { await unlink(file + ".1"); } catch {}
    try { await rename(file, file + ".1"); } catch {}
    size = 0;
  }

  function enqueue(line) {
    if (pending > MAX_QUEUE) return;
    pending++;
    queue = queue.then(async () => {
      try {
        await ensureDir();
        await ensureSize();
        await rotate();
        await appendFile(file, line, "utf8");
        size += Buffer.byteLength(line);
      } catch {}
      pending--;
    }).catch(() => {});
  }

  function emit(level, msg, data) {
    const line = new Date().toISOString() + " [" + level + "] " + msg + (data === undefined ? "" : " " + jsonOf(data)) + "\n";
    if (mirror) { try { console.error("[ir]", level, msg, data === undefined ? "" : jsonOf(data)); } catch {} }
    enqueue(line);
  }

  return {
    file,
    debug: (m, d) => emit("debug", m, d),
    info: (m, d) => emit("info", m, d),
    warn: (m, d) => emit("warn", m, d),
    error: (m, d) => emit("error", m, d),
    flush: () => queue,
  };
}
