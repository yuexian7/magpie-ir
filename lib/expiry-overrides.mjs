// 手动「最快过期」：账号级默认 + 模型级覆盖。只保存重置规则，不写 magpie 的额度文件。
// 每个选项都是一个循环周期：下一次到期从保存时间起算，过期后按同一周期进入下一轮。
export const EXPIRY_EDIT_UNITS = Object.freeze(["5h", "day", "week", "month", "custom"]);
export const EXPIRY_EDIT_LABELS = Object.freeze({
  "5h": "每 5 小时重置",
  day: "每天重置",
  week: "每周重置",
  month: "每月重置",
  custom: "自定义重置",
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

function customHours(cfg) {
  const hours = Number(cfg?.hours);
  if (Number.isFinite(hours) && hours > 0 && hours <= MAX_CUSTOM_HOURS) return round2(hours);
  // 兼容开发期旧数据：以前自定义单位是天，读取时折算成小时。
  const days = Number(cfg?.days);
  if (Number.isFinite(days) && days > 0 && days * 24 <= MAX_CUSTOM_HOURS) return round2(days * 24);
  return null;
}

// value: 5h/day/week/month 不使用；custom 使用小时数。
export function createExpiryOverride(unit, value, nowMs = Date.now()) {
  if (!EXPIRY_EDIT_UNITS.includes(unit)) return null;
  const now = Number(nowMs);
  if (!(now > 0) || !Number.isFinite(now)) return null;
  if (unit === "custom") {
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_CUSTOM_HOURS) return null;
    return { unit, hours: round2(hours), at: Math.round(now + hours * HOUR_MS) };
  }
  if (unit === "month") return { unit, at: expiryAddMonths(now, 1) };
  const hours = unit === "5h" ? 5 : unit === "week" ? 7 * 24 : 24;
  return { unit, at: Math.round(now + hours * HOUR_MS) };
}

// 预设和自定义都是循环重置：到期后按周期顺延到 now 之后的下一次。
export function resolveExpiryOverride(cfg, nowMs = Date.now()) {
  if (!cfg || typeof cfg !== "object" || !EXPIRY_EDIT_UNITS.includes(cfg.unit)) return null;
  let at = Number(cfg.at);
  if (!(at > 0) || !Number.isFinite(at)) return null;
  const now = Number(nowMs) || 0;
  if (cfg.unit === "custom") {
    const hours = customHours(cfg);
    if (hours == null) return null;
    const step = hours * HOUR_MS;
    let guard = 0;
    while (at <= now && guard++ < 100_000) at += step;
    return { unit: "custom", hours, at: Math.round(at) };
  }
  let guard = 0;
  while (at <= now && guard++ < 100_000) {
    at = cfg.unit === "month" ? expiryAddMonths(at, 1) : at + (cfg.unit === "5h" ? 5 * HOUR_MS : cfg.unit === "week" ? 7 * DAY_MS : DAY_MS);
  }
  return { unit: cfg.unit, at: Math.round(at) };
}

export function normalizeExpiryOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
    if (!EXPIRY_EDIT_UNITS.includes(value.unit)) continue;
    const at = Number(value.at);
    if (!(at > 0) || !Number.isFinite(at)) continue;
    if (value.unit === "custom") {
      const hours = customHours(value);
      if (hours == null) continue;
      out[key] = { unit: "custom", hours, at: Math.round(at) };
    } else {
      out[key] = { unit: value.unit, at: Math.round(at) };
    }
  }
  return out;
}
