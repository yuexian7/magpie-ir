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
