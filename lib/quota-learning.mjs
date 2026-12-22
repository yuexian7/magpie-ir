// Pure quota learning: persist only raw quota snapshots and cumulative usage counters.
// at MUST be the provider quota read timestamp, never the host refresh timestamp.
const finite = v => typeof v === "number" && Number.isFinite(v);
const counters = ["reqs", "in", "out", "cr", "cw"];
export function emptyQuotaLearning() { return { version: 1, snapshots: [] }; }
// Cumulative counters as they stood at the quota observation timestamp. Later
// requests in the bounded recent tail are subtracted; a timestamp before the
// retained boundary is unknowable and returns null (the host must skip it).
export function quotaUsageCounters(ix, provider, account, at) {
  if (!finite(at) || at <= 0 || ix?.version !== 3 || !Array.isArray(ix.recent) || !ix.all) return null;
  if (typeof provider !== "string" || typeof account !== "string") return null;
  if (finite(ix.recentFloor) && at < ix.recentFloor) return null;
  const prefix = provider + "|" + account + "|";
  if ((ix.untimed || []).some(key => typeof key === "string" && key.startsWith(prefix))) return null;
  const result = {}, retainedLast = {};
  for (const [key, value] of Object.entries(ix.all)) {
    if (!key.startsWith(prefix) || !value) continue;
    const entry = {};
    for (const name of [...counters, "last"]) {
      if (!finite(value[name]) || value[name] < 0) return null;
      entry[name] = value[name];
    }
    result[key.slice(prefix.length)] = entry;
  }
  for (const e of ix.recent) {
    if (!Array.isArray(e) || e.length !== 6 || !finite(e[0]) || e[0] <= 0 || typeof e[1] !== "string"
      || !e.slice(2).every(v => finite(v) && v >= 0)) return null;
    const key = e[1];
    if (!key.startsWith(prefix)) continue;
    const model = key.slice(prefix.length), entry = result[model];
    if (!entry) return null;
    if (e[0] <= at) { retainedLast[model] = Math.max(retainedLast[model] || 0, e[0]); continue; }
    entry.reqs -= 1; entry.in -= e[2]; entry.out -= e[3]; entry.cr -= e[4]; entry.cw -= e[5];
    if (entry.reqs < 0 || entry.in < 0 || entry.out < 0 || entry.cr < 0 || entry.cw < 0) return null;
  }
  // Cumulative last may refer to a future request; fall back to the retained tail.
  for (const [model, entry] of Object.entries(result)) {
    if (entry.last > at) entry.last = retainedLast[model] || 0;
  }
  return result;
}
export function recordQuotaSnapshot(state, input) {
  if (!state || state.version !== 1 || !Array.isArray(state.snapshots)) return false;
  const { provider, account, window, unit, at, balance, usageAt } = input || {};
  if (![provider, account, window, unit].every(v => typeof v === "string") || !provider || !window || !unit
    || !finite(at) || at <= 0 || !finite(balance) || balance < 0 || !finite(usageAt) || usageAt < at) return false;
  // Raw balances may be kept without counters, but such a snapshot cannot seed a delta.
  if (input.requests !== null && (typeof input.requests !== "object" || Array.isArray(input.requests))) return false;
  let requests = null;
  if (input.requests !== null) {
    requests = {};
    for (const [model, entry] of Object.entries(input.requests)) {
      if (!entry || !counters.every(k => finite(entry[k]) && entry[k] >= 0) || !finite(entry.last) || entry.last > at) return false;
      requests[model] = Object.fromEntries([...counters, "last"].map(k => [k, entry[k]]));
    }
  }
  const pool = typeof input.pool === "string" ? input.pool : window;
  const identity = JSON.stringify([provider, account, window, unit, pool]);
  const prev = [...state.snapshots].reverse().find(s => s.identity === identity);
  if (prev && at <= prev.at) return false; // repeated stale quota read is not a new sample
  state.snapshots.push({ identity, provider, account, window, unit, pool, at, balance,
    total: finite(input.total) ? input.total : null, epoch: input.epoch ?? null,
    dirty: input.dirty === true, requests });
  if (state.snapshots.length > 5000) state.snapshots.splice(0, state.snapshots.length - 5000);
  return true;
}
export function learnQuotaIntervals(state) {
  const previous = new Map(), samples = [];
  for (const next of [...(state?.snapshots || [])].sort((a, b) => a.at - b.at)) {
    const prev = previous.get(next.identity); previous.set(next.identity, next);
    // A null/unknown counter snapshot is persisted raw but never bridges a learning interval.
    if (!prev || !prev.requests || !next.requests || prev.dirty || next.dirty || prev.epoch !== next.epoch || prev.total !== next.total
      || next.at <= prev.at || next.at - prev.at > 86400000) continue;
    const credits = prev.balance - next.balance;
    if (!(credits > 0)) continue; // recharge/reset/no spend
    const active = []; let invalid = false;
    for (const model of new Set([...Object.keys(prev.requests), ...Object.keys(next.requests)])) {
      const a = prev.requests[model] || Object.fromEntries(counters.map(k => [k, 0]));
      const b = next.requests[model];
      if (!b) { invalid = true; break; }
      const delta = Object.fromEntries(counters.map(k => [k, b[k] - a[k]]));
      if (counters.some(k => !finite(delta[k]) || delta[k] < 0)) { invalid = true; break; }
      if (delta.reqs > 0) active.push({ model, ...delta });
    }
    if (invalid || active.length !== 1) continue;
    const usage = active[0], tokens = usage.in + usage.out + usage.cr + usage.cw;
    if (!(tokens > 0) || !(tokens / credits > 0) || !finite(tokens / credits)) continue;
    samples.push({ provider: next.provider, account: next.account, window: next.window, unit: next.unit,
      pool: next.pool, model: usage.model, tokens, credits, reqs: usage.reqs,
      in: usage.in, out: usage.out, cr: usage.cr, cw: usage.cw, at: next.at, from: prev.at, to: next.at, source: "quota-interval" });
  }
  // Robust rejection uses ratios only to reject observations, never to invent spending.
  const groups = new Map();
  for (const sample of samples) {
    const key = JSON.stringify([sample.provider, sample.account, sample.pool, sample.unit, sample.model]);
    if (!groups.has(key)) groups.set(key, []); groups.get(key).push(sample);
  }
  return [...groups.values()].flatMap(group => {
    if (group.length < 3) return group;
    const sorted = group.map(s => s.tokens / s.credits).sort((a,b) => a-b);
    const mid = Math.floor(sorted.length / 2), median = sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
    return group.filter(s => s.tokens / s.credits >= median / 5 && s.tokens / s.credits <= median * 5);
  });
}

// 快照只保留最近几个月：额度历史读得越久越没有参考价值，也避免状态文件无限膨胀。
// 30 天/月是这里约定的口径；按 now 裁剪而不是等到下次记录，宿主停用期间也会生效。
export function pruneQuotaLearning(state, months = 3, now = Date.now()) {
  if (!state || state.version !== 1 || !Array.isArray(state.snapshots)) return 0;
  const count = typeof months === "number" && Number.isFinite(months) && months >= 0 ? months : 3;
  if (!finite(now) || now <= 0) return 0;
  const cutoff = now - count * 30 * 86400_000;
  const before = state.snapshots.length;
  state.snapshots = state.snapshots.filter(s => finite(s?.at) && s.at > cutoff);
  return before - state.snapshots.length;
}
