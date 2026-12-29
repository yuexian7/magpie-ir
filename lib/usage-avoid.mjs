// 从 host.js 拆出的模块：Magpie 会把插件入口模块导出的每个函数都当成
// 插件函数调用，所以 host.js 只能保留默认导出，辅助函数放到这里给宿主与测试共用。
import { open } from "node:fs/promises";

// 单次失败就要排到队尾的状态：
//   · 400/403/404/422 是上游对这个模型的硬拒绝，重试同一条请求也还是会失败；
//   · 409 常见于「模型繁忙 / 容量不足」（例如 FreePi 的 model_at_capacity），
//     上游明确让稍后再试，而 magpie 只在 429/5xx 自己换候选、409 会直接交给
//     智能体收场，所以单次 409 也要先把该模型排到队尾，不能等到第二次才避让。
// 其它失败（401/402/406、5xx、连接中断）仍要累计两次，避免偶发抖动误伤。
const HARD_STATUSES = [400, 403, 404, 422];
const BUSY_STATUSES = [409];
const MESSAGE_STATUSES = [400, 401, 402, 403, 404, 406, 409, 422];
// 所有异常类型统一：命中的模型在队尾保留 1 小时再恢复（用户要求）。
const AVOID_TTL_MS = 60 * 60_000;
const TTL_HARD_MS = AVOID_TTL_MS;
const TTL_BUSY_MS = AVOID_TTL_MS;
const TTL_SOFT_MS = AVOID_TTL_MS;

function statusSet(list) {
  const out = {};
  for (const value of list) out[Number(value)] = true;
  return out;
}
const HARD = statusSet(HARD_STATUSES);
const BUSY = statusSet(BUSY_STATUSES);

// 最近 65 分钟内报错的供应商和具体模型，连同被 magpie 记录下来的错误状态。
// 只读 usage.jsonl 末尾，所以刷新时多花十几毫秒，不碰主索引；boot 不走这里。
// 返回：键（provider 或 provider|model）→ { until, status, count, hard }，供预览说明为什么排队尾。
export async function recentProviderAvoidInfo(usagePath, nowMs) {
  const out = {};
  let fh;
  try {
    fh = await open(usagePath, "r");
    const size = (await fh.stat()).size;
    const span = Math.min(size, 4_000_000);
    if (!span) return out;
    const buf = Buffer.alloc(span);
    // 若只读尾部，第一行可能被截断；discard 可保证每次 count 一致。
    await fh.read(buf, 0, span, size - span);
    const lines = buf.toString("utf8").split("\n");
    if (span < size) lines.shift();               // 头一行可能是半条
    const since = nowMs - 65 * 60_000;
    const count = {}, modelCount = {}, last = {}, single = {};
    // TTL 锚定真实失败时间；只刷新同一批日志不得延长避让，也不得向上取整。
    for (const ln of lines) {
      if (!ln || ln.charCodeAt(0) !== 123) continue;
      let o;
      try { o = JSON.parse(ln); } catch { continue; }
      const t = Date.parse(o.t || "");
      if (!isFinite(t) || t < since || t > nowMs) continue;
      const st = Number(o.status) || 0;
      const err = String(o.errType || o.errorType || o.err_type || o.error_type || o.kind || "").toLowerCase();
      // 不再只看 0/429/5xx：401/403/404/400 里大量是「这个模型/密钥不能用」，
      // 它们同样该排到最后。errType 明确带错误语义时也照记。
      const failed = st === 0 || st >= 400 || /error|fail|refus|reject|invalid|denied|unavailable|rate|quota/.test(err);
      if (!failed) continue;
      const pid = String(o.provider || "");
      const model = String(o.served || o.model || "");
      // 有模型名时只记模型级：同一供应商的其它模型可能是好的，不能被一起排掉。
      if (pid && model) {
        const key = pid + "|" + model;
        modelCount[key] = (modelCount[key] || 0) + 1;
        // 硬拒绝 / 模型繁忙一次即生效：每条按自己的事件时间算 TTL，取最晚截止；
        // 重复读同一批日志不得延长它。
        if (HARD[st] || BUSY[st]) {
          const until = t + (HARD[st] ? TTL_HARD_MS : TTL_BUSY_MS);
          if (!single[key] || until > single[key].until) single[key] = { until, status: st, hard: !!HARD[st] };
        }
        if (!last[key] || t >= last[key].at) last[key] = { status: st, at: t };
      } else if (pid) {
        count[pid] = (count[pid] || 0) + 1;
        if (!last[pid] || t >= last[pid].at) last[pid] = { status: st, at: t };
      }
    }
    // 1) 单次硬拒绝 / 单次模型繁忙：直接写进避让表。
    for (const key of Object.keys(single)) {
      if (single[key].until > nowMs) out[key] = { until: single[key].until, status: single[key].status, count: modelCount[key] || 0, hard: single[key].hard };
    }
    // 2) 其它错误累计两次才避让，截止锚定最后一次真实失败（重复刷新不续期）。
    const putSoft = (key, n) => {
      const until = (last[key]?.at || 0) + TTL_SOFT_MS;
      if (until > nowMs && !out[key]) out[key] = { until, status: last[key]?.status ?? 0, count: n, hard: false };
    };
    for (const key of Object.keys(count)) if (count[key] >= 2) putSoft(key, count[key]);
    for (const key of Object.keys(modelCount)) if (modelCount[key] >= 2) putSoft(key, modelCount[key]);
  } catch {}
  finally { if (fh) { try { await fh.close(); } catch {} } }
  return out;
}

// 兼容旧调用：只要「键 → 避让截止时间」的避让表（与 recentProviderAvoidInfo 同一次解析规则）。
export async function recentProviderAvoid(usagePath, nowMs) {
  const info = await recentProviderAvoidInfo(usagePath, nowMs);
  const out = {};
  for (const [key, value] of Object.entries(info)) out[key] = value.until;
  return out;
}

// 宿主轻量监视器用：扫 usage.jsonl 尾部，返回时间 >= sinceMs 且 status 属于
// message 类错误（默认 400/401/402/403/404/406/409/422）里最新一条的时间；没有返回 0。
// 只看结论，不解析请求正文；用于「刚出现 4xx 就触发一次刷新」，让模型尽快进避让表。
export async function latestMessageFailureAt(usagePath, sinceMs, statuses) {
  const allow = statusSet(Array.isArray(statuses) && statuses.length ? statuses : MESSAGE_STATUSES);
  let fh, best = 0;
  try {
    fh = await open(usagePath, "r");
    const size = (await fh.stat()).size;
    const span = Math.min(size, 512 * 1024);
    if (!span) return 0;
    const buf = Buffer.alloc(span);
    await fh.read(buf, 0, span, size - span);
    const lines = buf.toString("utf8").split("\n");
    if (span < size) lines.shift();
    for (const ln of lines) {
      if (!ln || ln.charCodeAt(0) !== 123) continue;
      let o;
      try { o = JSON.parse(ln); } catch { continue; }
      const t = Date.parse(o.t || "");
      if (!isFinite(t) || t < sinceMs) continue;
      if (allow[Number(o.status) || 0] && t > best) best = t;
    }
  } catch {}
  finally { if (fh) { try { await fh.close(); } catch {} } }
  return best;
}
