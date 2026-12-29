// 从 host.js 拆出的模块：Magpie 会把插件入口模块导出的每个函数都当成
// 插件函数调用，所以 host.js 只能保留默认导出，辅助函数放到这里给宿主与测试共用。
import { open } from "node:fs/promises";

// 最近 20 分钟内反复报错的供应商和具体模型，连同被 magpie 记录下来的错误状态。
// 只读 usage.jsonl 末尾，所以刷新时多花十几毫秒，不碰主索引；boot 不走这里。
// 返回：键（provider 或 provider|model）→ { until, status, count, hard }，供预览说明为什么排队尾。
export async function recentProviderAvoidInfo(usagePath, nowMs) {
  const out = {};
  let fh;
  try {
    fh = await open(usagePath, "r");
    const size = (await fh.stat()).size;
    const span = Math.min(size, 1_500_000);
    if (!span) return out;
    const buf = Buffer.alloc(span);
    // 若只读尾部，第一行可能被截断；discard 可保证每次 count 一致。
    await fh.read(buf, 0, span, size - span);
    const lines = buf.toString("utf8").split("\n");
    if (span < size) lines.shift();               // 头一行可能是半条
    const since = nowMs - 20 * 60_000;
    const count = {}, modelCount = {}, hardModel = {}, last = {};
    // TTL 锚定真实失败时间；只刷新同一批日志不得延长避让，也不得向上取整。
    const ttlMs = 15 * 60_000;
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
      // 400/403/404/422 是上游对这个模型的硬拒绝（参数、可见性、能力不匹配），
      // 同一条请求再试一次也一样失败；只出现一次就避让，别等第二次中断。
      const hard = st === 400 || st === 403 || st === 404 || st === 422;
      // 有模型名时只记模型级：同一供应商的其它模型可能是好的，不能被一起排掉。
      if (pid && model) {
        const key = pid + "|" + model;
        modelCount[key] = (modelCount[key] || 0) + 1;
        if (hard) hardModel[key] = (hardModel[key] || 0) + 1;
        if (!last[key] || t >= last[key].at) last[key] = { status: st, hard, at: t };
      } else if (pid) {
        count[pid] = (count[pid] || 0) + 1;
        if (!last[pid] || t >= last[pid].at) last[pid] = { status: st, hard: false, at: t };
      }
    }
    // 硬拒绝按 1 次算：网关自己只在 429/5xx 时换人，400 会直接把这轮交给
    // agent 收场；插件能做的是让下一次请求不再先撞同一个模型。
    const put = (key, n, hard) => {
      const until = (last[key]?.at || 0) + ttlMs;
      if (until > nowMs) out[key] = { until, status: last[key]?.status ?? 0, count: n, hard };
    };
    for (const key of Object.keys(hardModel)) put(key, modelCount[key] || 0, true);
    for (const key of Object.keys(count)) if (count[key] >= 2) put(key, count[key], false);
    for (const key of Object.keys(modelCount)) if (modelCount[key] >= 2) put(key, modelCount[key], false);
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
