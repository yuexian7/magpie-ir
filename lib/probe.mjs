// 余额兜底探测。
//
// 有些供应商在 magpie 里没有「每天消耗了多少货币」的记录（credits-daily 没有、
// quota-history 也没有下降过）。这时续航估算拿不到分母。
//
// 兜底：某个供应商最后一次请求之后 5 分钟没有新请求，就问一次余额。
// 这样「请求刚结束时的余额」能被抓到，之后余额再降就一定是消耗，
// quota-history 的差额就能当成消耗用。
//
// 分寸：
//   * 只问本机的 magpie 网关（127.0.0.1），不发外网；
//   * 只对「没有消耗记录」的供应商问；
//   * 同一供应商 30 分钟内最多问一次；
//   * 超时较长（10 秒），失败就算了，绝不重试、绝不抛错；
//   * 默认不启用：GET /v1/magpie/quotas 会触发 magpie 现问各家余额，
//     而 magpie 的供应商额度刷新正是「等待插件宿主」超时的受害者，
//     所以自动探测一律关闭，只有用户在插件页面手动开启并在手动刷新时执行。

import { readFile } from "node:fs/promises";
import { join } from "node:path";

const IDLE_MS = 5 * 60_000;      // 最后一次请求后静默多久
const AGAIN_MS = 30 * 60_000;    // 同一供应商两次探测的最小间隔
const TIMEOUT_MS = 10_000;

// magpie 网关的地址：gateway.json 里的 addr，默认 3425
export async function gatewayPort(cfg) {
  try {
    const g = JSON.parse(await readFile(join(cfg, "gateway.json"), "utf8"));
    const addr = String(g?.addr || "");
    const m = addr.match(/:(\d+)\s*$/);
    if (m) return Number(m[1]);
  } catch {}
  return 3425;
}

// 最后一次请求的时间（毫秒）：从用量索引里按供应商找最大时间
export function lastRequestAt(ix, providerId) {
  let best = 0;
  for (const [k, cell] of Object.entries((ix && ix.all) || {})) {
    if (!k.startsWith(providerId + "|")) continue;
    const t = cell && cell.last ? cell.last : 0;
    if (t > best) best = t;
  }
  return best;
}

// 问一次余额。
//
// GET /v1/magpie/quotas（不带 kept=1）会让 magpie 现问各家的余额，
// 然后把它自己的 quotas.json 缓存刷新。我们读的是那个文件，
// 所以下一次 refresh 就能看到新值。
//
// 一次请求覆盖所有供应商，所以不论几个供应商到期都只问一次。
export async function probeOnce(cfg, providerIds, now = Date.now(), state = {}, log) {
  const port = await gatewayPort(cfg);
  const url = "http://127.0.0.1:" + port + "/v1/magpie/quotas";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { authorization: "Bearer local" } });
    if (!res.ok) {
      if (log) log("probe failed", { status: res.status, url });
      return false;
    }
    await res.text();
    for (const id of providerIds) state[id] = now;
    if (log) log("probe ok", { count: providerIds.length, url });
    return true;
  } catch (err) {
    if (log) log("probe error", { msg: err?.message, url });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 哪些供应商该问一次
export function dueForProbe({ ix, rows, probedAt, now = Date.now() }) {
  const out = [];
  for (const r of rows || []) {
    // 已经有消耗记录的不需要兜底
    if (r.hasSpend) continue;
    if (!r.models || !r.models.length) continue;
    const last = lastRequestAt(ix, r.providerId);
    if (!last) continue;                        // 从来没请求过
    if (now - last < IDLE_MS) continue;         // 还在请求中，别打扰
    const prev = probedAt[r.providerId] || 0;
    if (now - prev < AGAIN_MS) continue;        // 刚问过
    if (!out.includes(r.providerId)) out.push(r.providerId);
  }
  return out;
}

// 全量额度刷新（设置页「magpie 用量自动刷新」开关）。
//
// 与上面的「余额兜底」不同：这里问的是 magpie 自己全部供应商的余额，由用户在
// 设置里显式打开，且只在手动刷新时跑（boot 太频繁，不能每次都问各家）。
// GET /v1/magpie/quotas 不带 kept=1：magpie 会现问各家并把 quotas.json 写新，
// 宿主等它结束再继续采集，读到的才是新余额。超时给足 60 秒：问余额本来就慢。
// 失败只回 {ok:false}，绝不抛——刷新不能因为余额没问成就不做了。
export async function refreshMagpieQuotas(cfg, { timeoutMs = 60_000, log } = {}) {
  const port = await gatewayPort(cfg);
  const url = "http://127.0.0.1:" + port + "/v1/magpie/quotas";
  const ac = new AbortController();
  const wait = Number(timeoutMs) > 0 ? Number(timeoutMs) : 60_000;
  const timer = setTimeout(() => ac.abort(), wait);
  const t0 = Date.now();
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { authorization: "Bearer local" } });
    if (!res.ok) {
      if (log) log("magpie quotas failed", { status: res.status, url });
      return { ok: false, status: res.status, error: "http-" + res.status, ms: Date.now() - t0 };
    }
    await res.text();
    if (log) log("magpie quotas refreshed", { url, ms: Date.now() - t0 });
    return { ok: true, ms: Date.now() - t0 };
  } catch (err) {
    if (log) log("magpie quotas error", { msg: err?.message, url });
    return { ok: false, error: String(err?.message || err), ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}
