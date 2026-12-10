// 上游异常避让的落盘记录。
//
// 为什么需要它：routing-core.mjs 的 markGuardHit 只改进程内存，而 magpie 的
// 插件宿主是短命进程，网关也可能重启。一旦重启，刚判定出的「这个模型坏了」
// 就没了，下一次「继续」又会先撞同一个模型——正是用户要求必须避免的情况。
//
// 分寸：
//   * 只记 provider + model + 截止时间，不记请求正文、不记关键词命中内容；
//   * 记录自带 TTL，读的时候过期就丢，模型不会被永久钉死；
//   * 文件只在插件目录里，不碰 magpie 的配置文件（写那里会重启宿主）。
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";

export const AVOID_FILE = ".ir-avoid.jsonl";
const MAX_LINES = 400;

export function avoidKey(provider, model) {
  const p = String(provider || "").trim();
  const m = String(model || "").trim();
  if (!p || !m) return "";
  return p + "|" + m;
}

// 追加一条避让记录。仅 Node 桥接服务/宿主调用；moejs 中间件不能导入本文件。
export async function recordAvoid(file, provider, model, untilMs) {
  const key = avoidKey(provider, model);
  const until = Number(untilMs) || 0;
  if (!key || !(until > 0)) return false;
  try {
    await appendFile(file, JSON.stringify({ key, until }) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

// 读回还没过期的避让表。文件不存在或全过期时返回 {}。
export async function readAvoid(file, nowMs) {
  const now = Number(nowMs) || Date.now();
  let text;
  try { text = await readFile(file, "utf8"); } catch { return {}; }
  const live = new Map();
  for (const line of text.split("\n")) {
    if (!line || line.charCodeAt(0) !== 123) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const key = String(o?.key || "");
    const until = Number(o?.until) || 0;
    if (!key || !(until > now)) continue;
    // 后写的覆盖先写的：同一个模型反复命中时以最后一次为准。
    live.set(key, Math.max(until, live.get(key) || 0));
  }
  return Object.fromEntries(live);
}

// 压缩：只留还没过期的记录，避免文件无限增长。
export async function compactAvoid(file, nowMs) {
  const live = await readAvoid(file, nowMs);
  const lines = Object.entries(live).slice(-MAX_LINES).map(([key, until]) => JSON.stringify({ key, until }));
  const tmp = file + ".tmp";
  try {
    await writeFile(tmp, lines.length ? lines.join("\n") + "\n" : "", "utf8");
    await rename(tmp, file);
    return Object.keys(live).length;
  } catch {
    return 0;
  }
}
