// 手动「最快过期」：账号级默认 + 模型级覆盖。只保存重置规则，不写 magpie 的额度文件。
// 三种设置：
//   at    设定时间过期：到一个绝对时间就算到期，过期后清除本次设置。
//   day/week/month 固定时间重置：按固定周期滚动（每天/每周/每月）。
//   reset 设定时间重置：小时周期 + 用户指定的首次/下次重置锚点；到点重置，之后按小时滚动。
// 旧版的 5h / custom 会自动折算成 reset，旧 day/week/month 保持固定周期语义。
export const EXPIRY_FIXED_UNITS = Object.freeze(["day", "week", "month"]);
export const EXPIRY_EDIT_UNITS = Object.freeze(["at", "day", "week", "month", "reset"]);
export const EXPIRY_EDIT_LABELS = Object.freeze({
  at: "设定时间过期",
  day: "固定时间重置 · 每天",
  week: "固定时间重置 · 每周",
  month: "固定时间重置 · 每月",
  reset: "设定时间重置",
});
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_CUSTOM_HOURS = 876_000;
const round2 = (n) => Math.round(n * 100) / 100;

export function expiryAddMonths(ms, months = 1) {
  const source = new Date(ms);
  const day = source.getDate();
  source.setDate(1);
  source.setMonth(source.getMonth() + months);
  const lastDay = new Date(source.getFullYear(), source.getMonth() + 1, 0).getDate();
  source.setDate(Math.min(day, lastDay));
  return source.getTime();
}

// 固定周期不按保存时刻数 24 小时/7 天/30 天，而是到下一个自然周期起点：
// 次日 00:00、下周一 00:00（周起点周一）、下月 1 日 00:00（本地时区）。
export function nextFixedBoundary(unit, fromMs) {
  const d = new Date(Number(fromMs));
  if (unit === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  if (unit === "week") {
    const addDays = ((8 - d.getDay()) % 7) || 7;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays).getTime();
  }
  if (unit === "month") return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  return NaN;
}

function resetHours(cfg) {
  const hours = Number(cfg?.hours);
  if (Number.isFinite(hours) && hours > 0 && hours <= MAX_CUSTOM_HOURS) return round2(hours);
  const days = Number(cfg?.days);
  if (Number.isFinite(days) && days > 0 && days * 24 <= MAX_CUSTOM_HOURS) return round2(days * 24);
  return null;
}

function canonical(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const at = Number(cfg.at);
  if (!(at > 0) || !Number.isFinite(at)) return null;
  if (cfg.unit === "5h" || cfg.unit === "custom") {
    const hours = cfg.unit === "5h" ? 5 : resetHours(cfg);
    if (hours == null) return null;
    return { unit: "reset", hours, at: Math.round(at) };
  }
  if (!EXPIRY_EDIT_UNITS.includes(cfg.unit)) return null;
  return cfg.unit === "reset"
    ? (() => { const hours = resetHours(cfg); return hours == null ? null : { unit: "reset", hours, at: Math.round(at) }; })()
    : { unit: cfg.unit, at: Math.round(at) };
}

// unit: at 用时间戳 value；day/week/month 不需要 value；reset 用 {hours, at}。
// reset 的下次重置必须有明确的未来锚点，且不能晚于所选小时周期。
export function createExpiryOverride(unit, value, nowMs = Date.now()) {
  const now = Number(nowMs);
  if (!(now > 0) || !Number.isFinite(now) || !EXPIRY_EDIT_UNITS.includes(unit)) return null;
  if (unit === "at") {
    const at = Number(value);
    if (!(at > now) || !Number.isFinite(at)) return null;
    return { unit, at: Math.round(at) };
  }
  if (unit === "reset") {
    const hours = Number(value?.hours), at = Number(value?.at);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_CUSTOM_HOURS) return null;
    if (!(at > now) || !Number.isFinite(at) || at > now + hours * HOUR_MS) return null;
    return { unit, hours: round2(hours), at: Math.round(at) };
  }
  return { unit, at: nextFixedBoundary(unit, now) };
}

export function resolveExpiryOverride(cfg, nowMs = Date.now()) {
  const value = canonical(cfg);
  if (!value) return null;
  let at = value.at;
  const now = Number(nowMs) || 0;
  if (value.unit === "at") return at > now ? { unit: "at", at } : null;
  if (value.unit === "reset") {
    const step = value.hours * HOUR_MS;
    let guard = 0;
    while (at <= now && guard++ < 100_000) at += step;
    return { unit: "reset", hours: value.hours, at: Math.round(at) };
  }
  // 固定周期始终取当前时刻之后的下一个自然边界；旧版的任意 at 不再决定重置时刻。
  return { unit: value.unit, at: nextFixedBoundary(value.unit, now) };
}

export function normalizeExpiryOverrides(raw, nowMs = Date.now()) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const now = Number(nowMs) || Date.now();
  for (const [key, item] of Object.entries(raw)) {
    if (!key || !item || typeof item !== "object" || Array.isArray(item)) continue;
    const value = canonical(item);
    if (!value) continue;
    if (value.unit === "at" && value.at <= now) continue;
    out[key] = value;
  }
  return out;
}
