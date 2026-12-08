// Quota-window parser for the Intelligent Routing plugin.
//
// Standalone on purpose: this module does not import endurance.mjs and never
// mutates the supplied window.  Magpie exposes the same allowance as structured
// fields, panel text, and native-title tooltips; keep the evidence for each form
// instead of flattening everything into one ambiguous number.

const DAY_MS = 86_400_000;

const LATIN_UNITS = [
  "credits", "credit", "points", "point", "tokens", "token", "usd", "cny",
  "theos", "neurons", "requests", "request",
];
const CHINESE_UNITS = ["积分", "魔粒", "墨点", "灵石", "额度", "点数", "点", "余额", "次", "美元", "元"];
const UNIT_SOURCE = "(?:" + [...LATIN_UNITS, ...CHINESE_UNITS].join("|") + ")";
const NUMBER_SOURCE = "(?:\\d{1,3}(?:,\\d{3})+|\\d{1,3}(?:[ \\u00a0]\\d{3})+|\\d+)(?:\\.\\d+)?";
const AMOUNT_RE = new RegExp(
  "([$¥￥€£]\\s*)?(" + NUMBER_SOURCE + ")(?:\\s*(" + UNIT_SOURCE + "))?",
  "gi",
);

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9,
  nov: 10, november: 10, dec: 11, december: 11,
};

const RESET_RE = /重置|清零|重设|恢复|刷新|可再领|reset\w*|renew\w*|available\s+again|claim\s+again/i;
const EXPIRY_RE = /过期|到期|失效|expir\w*|runs?\s*out|lost|valid\s*(?:until|to)|有效至|有效期\s*(?:至|到)|截止|今日有效|今天有效|valid\s+today|至\s*(?=\d{4}\s*年|\d{1,2}\s*[\/月])/i;
const NEGATION_RE = /不会\s*(?:过期|到期|失效|重置|清零)|不\s*(?:过期|到期|失效|重置|清零)|不再\s*(?:过期|到期|失效)|never\s+(?:expire|reset)|no\s+(?:expiry|reset)|长期(?:保留|有效)|永久(?:有效|保留)|不过期/i;
const NON_COUNT_RE = /已领|领取|已签|签收|邀请|邀约|登录态|累计|claimed|granted|check.?in|未发放|无每日|未扣|限速|速率|并发|链接|邀请码|今日任务|RPM|TPM|RPS|TPS|用掉|消耗记录/i;
const DEPLETED_RE = /已用完|用尽|耗尽|depleted|used\s*up/i;
const RATE_AFTER_RE = /^\s*(?:\/?\s*(?:分钟|分|秒)|\/?\s*(?:minutes?|mins?|seconds?|secs?)\b|RPM|TPM|RPS|TPS|并发|个活动|人|项|种|款)/i;
const TIME_AFTER_RE = /^\s*(?:小时|分钟|分|秒|天|日|周|月|年|(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|days?|d)\b)/i;
const QUANTITY_UNITS = new Set([...LATIN_UNITS, ...CHINESE_UNITS].map((u) => u.toLowerCase()));
const QUOTA_NAME_RE = /quota|credits?|points?|tokens?|balance|allowance|neurons?|额度|积分|钱包|配额|余额/i;
const INFORMATIONAL_NAME_RE = /限速|速率|并发|邀请码|邀请链接|登录态|每日任务|任务进度|签到|check.?in|invite|rate.?limit|今日用量|今日消耗|消耗记录/i;
const AMBIGUOUS_INFO_NAME_RE = /套餐|plan|package|session|用量|消耗/i;
const INFORMATIONAL_TEXT_RE = /未发放|无每日|未扣|已签|签到|累计|已领|领取|邀请|链接|套餐|体验版|限速|速率|并发|今日任务|待做|邀请码/i;
const RATE_OR_URL_RE = /https?:\/\/|www\.|\b(?:RPM|TPM|RPS|TPS)\b|(?:requests?|calls?|tokens?|credits?)\s*\/\s*(?:min(?:ute)?|day)|次\s*\/\s*(?:分钟|分|秒|小时|天|日)|\d\s*并发|并发\s*\d/i;
const TOOLTIP_FIELDS = ["title", "tooltip", "tip", "description", "aside"];

function text(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function nearlyEqual(a, b) {
  return num(a) != null && num(b) != null && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);
}

function numberValue(raw) {
  const cleaned = String(raw).replace(/[$¥￥€£]/g, "").replace(/[,\s\u00a0]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function currencyUnit(symbol) {
  return symbol === "$" ? "USD" : symbol === "¥" || symbol === "￥" ? "CNY" : symbol === "€" ? "EUR" : symbol === "£" ? "GBP" : null;
}

function normalizeUnit(unit) {
  return text(unit) || "";
}

function isQuantityUnit(unit) {
  const u = normalizeUnit(unit).toLowerCase();
  return !!u && QUANTITY_UNITS.has(u);
}

// Date.parse accepts the RFC3339 strings Magpie writes.  Truncating very long
// fractional seconds keeps the same code usable in older browser engines.
function parseTimestamp(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000;
  const s = text(v);
  if (!s) return null;
  const normalized = s.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function offsetFromString(v) {
  const s = text(v);
  if (!s) return null;
  const m = s.match(/(Z|[+-]\d{2}:?\d{2})\s*$/i);
  if (!m) return null;
  if (m[1].toUpperCase() === "Z") return 0;
  const sign = m[1][0] === "-" ? -1 : 1;
  const digits = m[1].slice(1).replace(":", "");
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
}

function localOffsetMinutes(ms) {
  // getTimezoneOffset is minutes west of UTC; this module uses minutes east.
  return -new Date(ms).getTimezoneOffset();
}

function localParts(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60_000);
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
  };
}

function validParts(p) {
  if (!p || !Number.isInteger(p.year) || !Number.isInteger(p.month) || !Number.isInteger(p.day)) return false;
  if (p.month < 1 || p.month > 12 || p.day < 1 || p.day > 31) return false;
  if (p.hour != null && (p.hour < 0 || p.hour > 23)) return false;
  if (p.minute != null && (p.minute < 0 || p.minute > 59)) return false;
  if (p.second != null && (p.second < 0 || p.second > 59)) return false;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  return d.getUTCFullYear() === p.year && d.getUTCMonth() === p.month - 1 && d.getUTCDate() === p.day;
}

function makeLocalMs(p, offsetMin) {
  if (!validParts(p)) return null;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour || 0, p.minute || 0, p.second || 0, p.ms || 0) - offsetMin * 60_000;
}

function dayBoundaryMs(p, offsetMin, kind) {
  // Date-only reset = start of day; date-only expiry = valid through that day.
  return kind === "reset"
    ? makeLocalMs({ ...p, hour: 0, minute: 0, second: 0, ms: 0 }, offsetMin)
    : makeLocalMs({ ...p, hour: 23, minute: 59, second: 59, ms: 999 }, offsetMin);
}

function maskRange(s, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return s;
  return s.slice(0, start) + " ".repeat(end - start) + s.slice(end);
}

function rawAround(s, start, end) {
  return s.slice(start, end).trim();
}

function timePrecision(hasSecond) {
  return hasSecond ? "second" : "minute";
}

function fullDateAt(parts, offsetMin, kind, hasTime) {
  if (!validParts(parts)) return null;
  return hasTime
    ? makeLocalMs({ ...parts, hour: parts.hour || 0, minute: parts.minute || 0, second: parts.second || 0, ms: 0 }, offsetMin)
    : dayBoundaryMs(parts, offsetMin, kind);
}

function parseISOTime(clause, kind, offsetMin) {
  const re = /(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/;
  const m = re.exec(clause);
  if (!m) return null;
  const hasTime = m[4] != null;
  const parts = {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: hasTime ? Number(m[4]) : 0, minute: hasTime ? Number(m[5]) : 0,
    second: hasTime && m[6] != null ? Number(m[6]) : 0,
    ms: hasTime && m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0,
  };
  const zone = offsetFromString(m[8] || "");
  const useOffset = zone == null ? offsetMin : zone;
  const at = hasTime ? makeLocalMs(parts, useOffset) : dayBoundaryMs(parts, useOffset, kind);
  if (at == null) return null;
  return { at, atPrecision: hasTime ? timePrecision(m[6] != null) : "day", raw: m[0].trim(), start: m.index, end: m.index + m[0].length };
}

function parseChineseDate(clause, kind, offsetMin) {
  const re = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?(?:[ T\s]*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/;
  const m = re.exec(clause);
  if (!m) return null;
  const hasTime = m[4] != null;
  const parts = {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: hasTime ? Number(m[4]) : 0, minute: hasTime ? Number(m[5]) : 0,
    second: hasTime && m[6] != null ? Number(m[6]) : 0,
  };
  const at = hasTime ? makeLocalMs(parts, offsetMin) : dayBoundaryMs(parts, offsetMin, kind);
  if (at == null) return null;
  return { at, atPrecision: hasTime ? timePrecision(m[6] != null) : "day", raw: m[0].trim(), start: m.index, end: m.index + m[0].length };
}

function parseNumericDate(clause, kind, offsetMin, readParts) {
  let m = /(^|[^\d])(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?!\d)/.exec(clause);
  if (m) {
    const hasTime = m[5] != null;
    const parts = {
      year: Number(m[2]), month: Number(m[3]), day: Number(m[4]),
      hour: hasTime ? Number(m[5]) : 0, minute: hasTime ? Number(m[6]) : 0,
      second: hasTime && m[7] != null ? Number(m[7]) : 0,
    };
    const at = hasTime ? makeLocalMs(parts, offsetMin) : dayBoundaryMs(parts, offsetMin, kind);
    if (at == null) return null;
    const start = m.index + m[1].length;
    return { at, atPrecision: hasTime ? timePrecision(m[7] != null) : "day", raw: clause.slice(start, m.index + m[0].length).trim(), start, end: m.index + m[0].length };
  }
  m = /(^|[^\d,])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?!\d)/.exec(clause);
  if (!m) return null;
  const hasTime = m[5] != null;
  let year = m[4] ? Number(m[4]) : readParts.year;
  if (year < 100) year += 2000;
  const parts = {
    year, month: Number(m[2]), day: Number(m[3]),
    hour: hasTime ? Number(m[5]) : 0, minute: hasTime ? Number(m[6]) : 0,
    second: hasTime && m[7] != null ? Number(m[7]) : 0,
  };
  const at = fullDateAt(parts, offsetMin, kind, hasTime);
  if (at == null) return null;
  const start = m.index + m[1].length;
  return { at, atPrecision: hasTime ? timePrecision(m[7] != null) : "day", raw: clause.slice(start, m.index + m[0].length).trim(), start, end: m.index + m[0].length };
}

function parseMonthName(clause, kind, offsetMin, readParts) {
  const re = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:[ ,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\b/i;
  const m = re.exec(clause);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (month == null) return null;
  const hasTime = m[4] != null;
  const parts = {
    year: m[3] ? Number(m[3]) : readParts.year, month: month + 1, day: Number(m[2]),
    hour: hasTime ? Number(m[4]) : 0, minute: hasTime ? Number(m[5]) : 0,
    second: hasTime && m[6] != null ? Number(m[6]) : 0,
  };
  const at = fullDateAt(parts, offsetMin, kind, hasTime);
  if (at == null) return null;
  return { at, atPrecision: hasTime ? timePrecision(m[6] != null) : "day", raw: m[0].trim(), start: m.index, end: m.index + m[0].length };
}

function parseDuration(clause, readMs) {
  const re = /(\d+(?:\.\d+)?)\s*(?:个\s*)?(小时|hours?|hrs?|h|分钟|分|minutes?|mins?|m|秒|seconds?|secs?|s|天|days?|d)/gi;
  const matches = [...clause.matchAll(re)];
  if (!matches.length) return null;
  let ms = 0;
  for (const m of matches) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (/^小时|^hours?|^hrs?|^h$/.test(unit)) ms += n * 3_600_000;
    else if (/^分钟|^分$|^minutes?|^mins?|^m$/.test(unit)) ms += n * 60_000;
    else if (/^秒|^seconds?|^secs?|^s$/.test(unit)) ms += n * 1000;
    else ms += n * DAY_MS;
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const first = matches[0];
  const last = matches[matches.length - 1];
  const start = first.index;
  let end = last.index + last[0].length;
  const suffix = clause.slice(end).match(/^\s*(?:后|之後|之后)/);
  if (suffix) end += suffix[0].length;
  return { at: readMs + ms, atPrecision: "minute", raw: clause.slice(start, end).trim(), start, end };
}

function relativeDay(clause, kind, readMs, offsetMin, readParts, resetFirst) {
  const timePart = "(?:\\s*(?:at|@)?\\s*(\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?";
  let re;
  if (resetFirst) re = new RegExp("(次日|明天|明日|tomorrow|next\\s+day)" + timePart, "i");
  else re = new RegExp("(次日|明天|明日|tomorrow|next\\s+day|后天|day\\s+after\\s+tomorrow|今日|今天|today)" + timePart, "i");
  const m = re.exec(clause);
  if (!m) return null;
  const phrase = m[1].toLowerCase();
  const dayOffset = /后天|day\s*after\s*tomorrow/.test(phrase) ? 2 : /次日|明天|明日|tomorrow|next\s+day/.test(phrase) ? 1 : 0;
  const target = new Date(makeLocalMs({ ...readParts, hour: 12, minute: 0, second: 0, ms: 0 }, offsetMin) + dayOffset * DAY_MS);
  const parts = {
    year: target.getUTCFullYear(), month: target.getUTCMonth() + 1, day: target.getUTCDate(),
    hour: m[2] != null ? Number(m[2]) : 0, minute: m[3] != null ? Number(m[3]) : 0,
    second: m[4] != null ? Number(m[4]) : 0,
  };
  const hasTime = m[2] != null;
  const at = hasTime ? makeLocalMs(parts, offsetMin) : dayBoundaryMs(parts, offsetMin, kind);
  if (at == null) return null;
  return { at, atPrecision: hasTime ? timePrecision(m[4] != null) : "day", raw: m[0].trim(), start: m.index, end: m.index + m[0].length };
}

function timeOnlyAt(clause, readMs, offsetMin, readParts) {
  const m = /(^|[^\d])(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/.exec(clause);
  if (!m) return null;
  const parts = {
    ...readParts, hour: Number(m[2]), minute: Number(m[3]), second: m[4] != null ? Number(m[4]) : 0,
  };
  let at = makeLocalMs(parts, offsetMin);
  if (at == null) return null;
  // A reading after the stated clock normally means tomorrow.  A sub-second
  // timestamp can be a clock rounded down from the reading instant, so only
  // advance when materially after it.
  if (at < readMs - 1000) at += DAY_MS;
  const start = m.index + m[1].length;
  return { at, atPrecision: timePrecision(m[4] != null), raw: clause.slice(start, m.index + m[0].length).trim(), start, end: m.index + m[0].length };
}

function extractTime(clause, kind, readMs, offsetMin, readParts) {
  // Full calendar dates win over relative wording in the same clause.
  let got = parseISOTime(clause, kind, offsetMin)
    || parseChineseDate(clause, kind, offsetMin)
    || parseNumericDate(clause, kind, offsetMin, readParts)
    || parseMonthName(clause, kind, offsetMin, readParts);
  if (got) return got;

  // If the clause contains a calendar date but none of the parsers accepted
  // it (for example 2026-02-30), do not fall back to extracting its clock as a
  // time-only event.
  if (/\d{4}\s*(?:[-\/]\s*\d{1,2}\s*[-\/]\s*\d{1,2}|年\s*\d{1,2}\s*月\s*\d{1,2}\s*日?)|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/i.test(clause)) return null;

  // Durations precede the general 今日/今天 match: "今天已领，15 小时后可再领"
  // is a duration, not a reset at the end of today.
  got = parseDuration(clause, readMs);
  if (got) return got;

  // In "今日有效，次日未用完清零" the reset belongs to 次日, not 今日.
  got = relativeDay(clause, kind, readMs, offsetMin, readParts, kind === "reset");
  if (got) return got;
  return timeOnlyAt(clause, readMs, offsetMin, readParts);
}

function eventKind(clause) {
  if (RESET_RE.test(clause)) return "reset";
  if (EXPIRY_RE.test(clause)) return "expiry";
  return null;
}

function eventKinds(clause) {
  const kinds = [];
  if (EXPIRY_RE.test(clause)) kinds.push("expiry");
  if (RESET_RE.test(clause)) kinds.push("reset");
  return kinds;
}

function directionAround(clause, start, end) {
  const before = clause.slice(Math.max(0, start - 28), start);
  const after = clause.slice(end, Math.min(clause.length, end + 28));
  if (/剩|剩余|还剩|可用|余额|remain(?:ing)?|left|available/i.test(before)) return "remaining";
  if (/已用|已消耗|消耗|今日用|用了|用掉|已花|扣|used|consumed|spent/i.test(before)) return "consumed";
  if (/共|总(?:量|计)?|total|limit|cap/i.test(before)) return "total";
  if (/剩|剩余|还剩|可用|remain(?:ing)?|left|available/i.test(after)) return "remaining";
  if (/已用|已消耗|消耗|今日用|用了|用掉|已花|扣|used|consumed|spent/i.test(after)) return "consumed";
  if (/共|总(?:量|计)?|total|limit|cap/i.test(after)) return "total";
  return "unknown";
}

function likelyNotAmount(clause, token) {
  const after = clause.slice(token.end, token.end + 24);
  const before = clause.slice(Math.max(0, token.start - 8), token.start);
  if (/^\s*%/.test(after) || /%\s*$/.test(before)) return true;
  if (RATE_AFTER_RE.test(after) || TIME_AFTER_RE.test(after)) return true;
  if (/第\s*$/.test(before)) return true;
  return false;
}

function findAmountTokens(clause, fallbackUnit) {
  const tokens = [];
  AMOUNT_RE.lastIndex = 0;
  let m;
  while ((m = AMOUNT_RE.exec(clause))) {
    const value = numberValue(m[2]);
    if (value == null) continue;
    let start = m.index;
    const end = m.index + m[0].length;
    let unit = m[3] || currencyUnit(m[1] || "") || fallbackUnit || "";
    const prefix = clause.slice(Math.max(0, start - 24), start);
    const pre = prefix.match(new RegExp("(" + UNIT_SOURCE + ")\\s*$", "i"));
    if (!m[3] && pre) {
      unit = pre[1];
      start -= pre[0].length;
    }
    const token = {
      value, unit: normalizeUnit(unit), raw: rawAround(clause, start, end),
      currency: currencyUnit(m[1] || ""), symbol: m[1] || "", numberRaw: m[2], start, end,
      direction: directionAround(clause, start, end),
    };
    if (likelyNotAmount(clause, token)) continue;
    tokens.push(token);
    if (tokens.length >= 8) break;
  }
  return tokens;
}

function amountRawForNumber(token, value) {
  if (!token) return value != null ? String(value) : null;
  const symbol = token.symbol || (token.currency === "USD" ? "$" : token.currency === "EUR" ? "€" : token.currency === "GBP" ? "£" : token.currency === "CNY" ? "¥" : "");
  return symbol + token.numberRaw;
}

function splitClauses(s) {
  return text(s) ? text(s).split(/\r?\n|[·•;；。]/).map((x) => x.trim()).filter(Boolean) : [];
}

function maskTimeForCounts(clause, readMs, offsetMin, readParts) {
  const kind = eventKind(clause) || "expiry";
  const time = extractTime(clause, kind, readMs, offsetMin, readParts);
  return time ? maskRange(clause, time.start, time.end) : clause;
}

// How a bare "a / b" ratio should be read: "used / total" or "left / total".
//
// Evidence order: explicit wording > structured used percentage > a basis the
// caller asked for (account-level disambiguation) > the historical fallback
// (balance-like names read as remaining, everything else as consumed).
// "basis" records which of those decided the mode, so callers can tell a real
// reading from a guess.
function ratioModeInfo(first, second, w, balanceContext, basisOverride) {
  const amount = num(w?.amount);
  const limit = num(w?.limit);
  const usedPct = amount != null && limit != null && limit > 0
    ? (amount / limit) * 100
    : num(w?.used);
  const pctKnown = usedPct != null;
  if (first.direction === "remaining") return { mode: "left", basis: "direction", usedPct, pctKnown };
  if (first.direction === "consumed") return { mode: "used", basis: "direction", usedPct, pctKnown };
  if (pctKnown && second.value > 0) {
    const asUsed = (first.value / second.value) * 100;
    const asLeft = ((second.value - first.value) / second.value) * 100;
    if (Math.abs(asUsed - usedPct) <= 0.2) return { mode: "used", basis: "percent", usedPct, pctKnown };
    if (Math.abs(asLeft - usedPct) <= 0.2) return { mode: "left", basis: "percent", usedPct, pctKnown };
  }
  if (basisOverride === "left" || basisOverride === "used") {
    return { mode: basisOverride, basis: "caller", usedPct, pctKnown };
  }
  return { mode: balanceContext ? "left" : "used", basis: "fallback", usedPct, pctKnown };
}

function parseHovered(w, unit, readMs, offsetMin, readParts, ratioBasis) {
  const out = {
    left: null, total: null, used: null, leftRaw: null, usedRaw: null, totalRaw: null, unit: unit || "",
    ratio: false, ratioMode: null, ratioBasis: null, ambiguousRatio: null, flipped: false,
  };
  const scores = { left: -1, total: -1, used: -1 };
  const set = (key, value, raw, score) => {
    if (value == null || score < scores[key]) return;
    out[key] = value;
    out[key + "Raw"] = raw || null;
    scores[key] = score;
  };
  const balanceContext = /balance|余额|钱包|wallet/i.test(`${w?.name || ""} ${w?.display || ""}`) || num(w?.balance) != null;
  const display = text(w?.display);
  for (const clause of splitClauses(display)) {
    if (NON_COUNT_RE.test(clause)) continue;
    const masked = maskTimeForCounts(clause, readMs, offsetMin, readParts);
    const tokens = findAmountTokens(masked, unit);
    if (!tokens.length) {
      if (DEPLETED_RE.test(clause)) set("left", 0, clause, 4);
      continue;
    }
    let ratio = null;
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (clause.slice(tokens[i].end, tokens[i + 1].start).includes("/")) { ratio = [tokens[i], tokens[i + 1]]; break; }
    }
    if (ratio) {
      const [first, second] = ratio;
      const info = ratioModeInfo(first, second, w, balanceContext, ratioBasis);
      const mode = info.mode;
      out.ratio = true;
      out.ratioMode = mode;
      out.ratioBasis = info.basis;
      // A later ratio clause replaces the counts; the ambiguity of an earlier
      // one no longer describes what was read.
      const ratioRaw = clause.slice(first.start, second.end).trim();
      if (out.ambiguousRatio && out.ambiguousRatio.raw !== ratioRaw) out.ambiguousRatio = null;
      if (!out.unit) out.unit = second.unit || first.unit || unit || "";
      set("total", second.value, amountRawForNumber(second, second.value), 4);
      if (mode === "left") {
        set("left", first.value, amountRawForNumber(first, first.value), 4);
        set("used", Math.max(0, second.value - first.value), null, 3);
      } else {
        set("used", first.value, amountRawForNumber(first, first.value), 4);
        set("left", Math.max(0, second.value - first.value), null, 3);
      }
      // A directionless ratio whose halves are equal (200 / 200) is genuinely
      // two-faced: "used / total" means empty, "left / total" means full.  Keep
      // both readings so the account-level pass (or the UI) can pick one.  Any
      // structured number (limit/amount/used/balance) is evidence, so it must
      // never be flagged ambiguous.
      const structured = num(w?.limit) != null || num(w?.amount) != null
        || num(w?.used) != null || num(w?.balance) != null;
      if (!out.ambiguousRatio && !structured && first.direction === "unknown"
        && second.value > 0 && nearlyEqual(first.value, second.value)) {
        const legacy = balanceContext ? "left" : "used";
        out.ambiguousRatio = {
          raw: ratioRaw,
          first: first.value, second: second.value,
          firstRaw: amountRawForNumber(first, first.value),
          secondRaw: amountRawForNumber(second, second.value),
          unit: second.unit || first.unit || unit || "",
          equal: true, reason: "directionless-equal-ratio",
          defaultBasis: legacy, basis: mode, basisSource: info.basis,
          leftIfRemaining: second.value, usedIfRemaining: 0,
          leftIfConsumed: 0, usedIfConsumed: second.value,
        };
      }
      continue;
    }
    const token = tokens[0];
    if (!out.unit && token.unit) out.unit = token.unit;
    if (token.direction === "remaining") set("left", token.value, amountRawForNumber(token, token.value), 4);
    else if (token.direction === "consumed") set("used", token.value, amountRawForNumber(token, token.value), 4);
    else if (token.direction === "total" || /[≤<]=?\s*$/.test(clause.slice(Math.max(0, token.start - 3), token.start))) set("total", token.value, amountRawForNumber(token, token.value), 4);
    else if (!EXPIRY_RE.test(clause) && !RESET_RE.test(clause)) set("left", token.value, amountRawForNumber(token, token.value), 2);
  }
  // Names are a fallback only.  A name such as "5 小时额度" must not become a
  // quantity of five credits.
  if (out.left == null && out.total == null && out.used == null) {
    const name = text(w?.name);
    if (name && !/(?:\d\s*(?:小时|小时数|天|days?|hours?|h)\b)/i.test(name)) {
      for (const clause of splitClauses(name)) {
        if (NON_COUNT_RE.test(clause)) continue;
        const masked = maskTimeForCounts(clause, readMs, offsetMin, readParts);
        const tokens = findAmountTokens(masked, unit);
        if (!tokens.length) continue;
        const token = tokens[0];
        if (token.direction === "remaining" || token.direction === "unknown") set("left", token.value, amountRawForNumber(token, token.value), 1);
        else if (token.direction === "consumed") set("used", token.value, amountRawForNumber(token, token.value), 1);
        else if (token.direction === "total") set("total", token.value, amountRawForNumber(token, token.value), 1);
        break;
      }
    }
  }
  if (!out.unit) out.unit = unit || "";
  return out;
}

// Swap the two readings of a ratio-derived count without touching the total.
function swapCounts(h) {
  if (!h || h.ratio !== true) return h;
  if (!(num(h.total) != null && h.total > 0)) return h;
  if (num(h.left) == null || num(h.used) == null) return h;
  return {
    ...h,
    left: h.used, used: h.left,
    leftRaw: h.usedRaw ?? null, usedRaw: h.leftRaw ?? null,
    flipped: true,
  };
}

function applyStructuredCounts(w, hovered) {
  let total = num(w?.limit) ?? hovered.total;
  let used = num(w?.amount);
  if (used == null && total != null && num(w?.used) != null) used = total * num(w.used) / 100;
  if (used == null) used = hovered.used;
  let left = num(w?.balance) ?? hovered.left;
  let leftRaw = hovered.leftRaw;
  let usedRaw = hovered.usedRaw;
  let totalRaw = hovered.totalRaw;

  if (num(w?.limit) != null) {
    total = num(w.limit);
    totalRaw = String(w.limit);
  }
  if (num(w?.amount) != null) {
    used = num(w.amount);
    usedRaw = String(w.amount);
  } else if (used != null && num(w?.used) != null && total != null) {
    usedRaw = null;
  }
  if (num(w?.balance) != null) {
    left = num(w.balance);
    leftRaw = String(w.balance);
  }

  if (total != null) {
    if (used != null) {
      const computed = Math.max(0, total - used);
      if (num(w?.balance) == null) {
        if (!nearlyEqual(computed, hovered.left)) leftRaw = null;
        left = computed;
      }
    } else if (left != null) {
      used = Math.max(0, total - left);
      if (num(w?.amount) == null) usedRaw = null;
    } else {
      left = total;
      used = 0;
      leftRaw = null;
      usedRaw = null;
    }
  } else if (num(w?.balance) != null) {
    total = left;
    totalRaw = String(w.balance);
    if (num(w?.amount) == null) {
      used = null;
      usedRaw = null;
    }
  } else if (w?.text === true && left != null && used == null) {
    total = left;
    totalRaw = leftRaw;
  }
  return { ...hovered, total, used, left, leftRaw, usedRaw, totalRaw, unit: normalizeUnit(w?.unit) || hovered.unit || "" };
}

function hasQuotaQuantityEvidence(w, hovered) {
  if (num(w?.limit) != null || num(w?.amount) != null || num(w?.balance) != null) return true;
  if (isQuantityUnit(hovered.unit) && (hovered.left != null || hovered.total != null || hovered.used != null)) return true;
  const name = text(w?.name) || "";
  const display = text(w?.display) || "";
  if (hovered.left != null && QUOTA_NAME_RE.test(name)) return true;
  if (hovered.left != null && /\b\d[\d,.]*\s*\/\s*\d[\d,.]*\b/.test(display)) return true;
  return hovered.used != null && QUOTA_NAME_RE.test(name);
}

function textRowIsInformational(w, hovered) {
  if (w?.text !== true) return false;
  const name = text(w?.name) || "";
  const display = text(w?.display) || "";
  const structured = num(w?.limit) != null || num(w?.amount) != null || num(w?.balance) != null;
  if (RATE_OR_URL_RE.test(`${name} ${display}`)) return true;
  if (!structured && INFORMATIONAL_NAME_RE.test(name)) return true;
  if (!display) return !structured;
  if (structured) return false;
  if (!hasQuotaQuantityEvidence(w, hovered)) {
    if (AMBIGUOUS_INFO_NAME_RE.test(name)) return true;
    if (INFORMATIONAL_TEXT_RE.test(display)) return true;
    if (!QUOTA_NAME_RE.test(name)) return true;
  }
  return false;
}

function parseTooltipCountFallback(source, unit, readMs, offsetMin, readParts) {
  if (text(source.display) || num(source.limit) != null || num(source.amount) != null || num(source.balance) != null) return null;
  const candidates = [];
  const seen = new Set();
  for (const field of TOOLTIP_FIELDS) {
    const value = text(source[field]);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    for (const line of value.split(/\r?\n/)) {
      const h = parseHovered({ name: "", display: line }, unit, readMs, offsetMin, readParts);
      if (h.left != null || h.total != null || h.used != null) candidates.push(h);
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function chooseEventToken(tokens) {
  if (!tokens.length) return null;
  return tokens.find((t) => t.direction === "consumed" || t.direction === "remaining" || t.direction === "total") || tokens[0] || null;
}

function eventFromClause(clause, source, sourceField, ctx, forcedKind = null) {
  if (!clause || NEGATION_RE.test(clause)) return null;
  // "凭证至 ..." describes the provider credential/session, not credits being
  // lost; the quota's actual reset remains the only actionable event.
  if (/凭证\s*(?:至|有效期)|凭据\s*至|credential/i.test(clause)) return null;
  const kind = forcedKind || eventKind(clause);
  if (!kind) return null;
  const time = extractTime(clause, kind, ctx.readMs, ctx.offsetMin, ctx.readParts);
  if (!time || !Number.isFinite(time.at)) return null;
  const masked = maskRange(clause, time.start, time.end);
  const token = chooseEventToken(findAmountTokens(masked, ctx.unit));
  let amount = null;
  let amountBasis = null;
  let amountRaw = null;
  let inputAmount = null;
  let inputAmountRaw = null;
  let converted = false;

  if (token) {
    inputAmount = token.value;
    inputAmountRaw = amountRawForNumber(token, token.value);
    amountRaw = inputAmountRaw;
    if (token.direction === "consumed") {
      if (ctx.total != null) {
        amount = Math.max(0, ctx.total - token.value);
        amountBasis = "remaining";
        converted = true;
      } else {
        amount = null;
        amountBasis = "consumed";
      }
    } else if (token.direction === "total") {
      amount = token.value;
      amountBasis = "total";
    } else if (token.direction === "remaining") {
      amount = token.value;
      amountBasis = "remaining";
    } else if (source === "tooltip") {
      // Magpie's runsOutText says "86 credits expire ..." without "remaining".
      amount = token.value;
      amountBasis = "remaining";
    } else if (ctx.left != null && nearlyEqual(token.value, ctx.left)) {
      amount = token.value;
      amountBasis = "remaining";
    } else {
      amount = token.value;
      amountBasis = "declared";
    }
  } else if (ctx.consumed != null) {
    if (ctx.total != null) {
      amount = Math.max(0, ctx.total - ctx.consumed);
      amountBasis = "remaining";
      converted = true;
    } else {
      amount = null;
      amountBasis = "consumed";
    }
    amountRaw = ctx.consumedRaw ?? amountRawForNumber(null, ctx.consumed);
  } else {
    amount = ctx.left;
    amountBasis = ctx.left != null ? "remaining" : null;
    amountRaw = ctx.leftRaw ?? amountRawForNumber(null, amount);
  }

  return {
    kind, at: time.at, atPrecision: time.atPrecision,
    amount, amountBasis, source, raw: clause,
    amountRaw, timeRaw: time.raw, sourceField,
    unit: token?.unit || ctx.unit || "",
    inputAmount, inputAmountRaw, converted,
  };
}

function eventsFromClause(clause, source, sourceField, ctx) {
  if (!clause || NEGATION_RE.test(clause)) return [];
  return eventKinds(clause)
    .map((kind) => eventFromClause(clause, source, sourceField, ctx, kind))
    .filter(Boolean);
}

function eventsFromTextField(value, source, sourceField, ctx, w) {
  const out = [];
  const s = text(value);
  if (!s) return out;
  for (const line of s.split(/\r?\n/)) {
    const clauses = splitClauses(line);
    let lineCtx = ctx;
    if (clauses.some((clause) => eventKinds(clause).length)) {
      // The line is re-read on its own to keep multi-tier tooltips separate, so
      // it must use the same ratio basis / flip that the window itself used.
      let lineHovered = parseHovered(
        { name: "", display: line, balance: w?.balance, amount: w?.amount, limit: w?.limit, used: w?.used },
        ctx.unit, ctx.readMs, ctx.offsetMin, ctx.readParts, ctx.ratioBasis,
      );
      if (ctx.flipRatio === true) lineHovered = swapCounts(lineHovered);
      if (lineHovered.left != null || lineHovered.total != null || lineHovered.used != null) {
        lineCtx = {
          ...ctx,
          total: lineHovered.total ?? (lineHovered.used != null ? ctx.total : null),
          left: lineHovered.left ?? (lineHovered.used != null ? ctx.left : null),
          consumed: lineHovered.used ?? (lineHovered.left != null ? null : ctx.consumed),
          leftRaw: lineHovered.leftRaw ?? (lineHovered.used != null ? ctx.leftRaw : null),
          consumedRaw: lineHovered.usedRaw ?? (lineHovered.left != null ? null : ctx.consumedRaw),
          unit: lineHovered.unit || ctx.unit,
          hovered: lineHovered,
        };
      }
    }
    for (const clause of clauses) out.push(...eventsFromClause(clause, source, sourceField, lineCtx));
  }
  return out;
}

function sourcePriority(source) {
  return source === "structured" ? 3 : source === "tooltip" ? 2 : 1;
}

function sameInstant(a, b, tolerance = 60_000) {
  return Math.abs(a - b) <= tolerance;
}

function sameStructuredEventTime(event, time, offsetMin) {
  if (sameInstant(event.at, time.at)) return true;
  if (event.atPrecision !== "day" && time.atPrecision !== "day") return false;
  const a = localParts(event.at, offsetMin);
  const b = localParts(time.at, offsetMin);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

function dedupeEvents(events) {
  const byExact = new Map();
  for (const e of events) {
    const key = [e.kind, e.at, e.amount, e.amountBasis, e.raw, e.source].join("\u0000");
    if (!byExact.has(key)) byExact.set(key, e);
  }
  const all = [...byExact.values()];
  const tooltipResetTimes = all.filter((e) => e.source === "tooltip" && e.kind === "reset").map((e) => e.at);
  const tooltipExpiryTimes = all.filter((e) => e.source === "tooltip" && e.kind === "expiry").map((e) => e.at);
  return all.filter((e) => {
    if (e.source !== "panel") return true;
    if (e.kind === "reset") return !tooltipResetTimes.some((at) => sameInstant(at, e.at));
    return !tooltipExpiryTimes.some((at) => sameInstant(at, e.at));
  });
}

function structuredTime(v, kind, readMs, offsetMin, readParts) {
  if (typeof v === "string") {
    const s = text(v);
    if (!s) return null;
    const got = extractTime(s, kind, readMs, offsetMin, readParts);
    return got ? { at: got.at, atPrecision: got.atPrecision, raw: s } : null;
  }
  const at = parseTimestamp(v);
  return at == null ? null : { at, atPrecision: "second", raw: String(v) };
}

function structuredRaw(kind, name, unit, amountRaw, amount, timeRaw, sourceField, resetSecs) {
  const chinese = /[\u3400-\u9fff]/.test(`${name || ""} ${unit || ""}`);
  if (kind === "expiry") {
    const number = amountRaw ?? (amount != null ? String(amount) : "");
    const subject = number ? `${number}${unit ? " " + unit : ""}` : (name || "Quota");
    return `${subject} ${chinese ? "将到期" : "expire"} ${timeRaw}`;
  }
  if (sourceField === "resetSecs") {
    return `${name || "Quota"} ${chinese ? `${resetSecs} 秒后重置` : `resets in ${resetSecs} seconds`}`;
  }
  return `${name || "Quota"} ${chinese ? "重置" : "resets"} ${timeRaw}`;
}

function addStructuredEvents(w, textEvents, hovered, ctx) {
  const events = textEvents.slice();
  const runsOutAt = structuredTime(w?.runsOutAt, "expiry", ctx.readMs, ctx.offsetMin, ctx.readParts);
  if (runsOutAt) {
    const runsOut = num(w?.runsOut);
    const hasAmount = runsOut != null && runsOut >= 0;
    let matchingIndex = events.findIndex((e) => e.kind === "expiry"
      && sameStructuredEventTime(e, runsOutAt, ctx.offsetMin)
      && (!hasAmount || e.amount == null || nearlyEqual(e.amount, runsOut)));
    // With an explicit structured amount, a same-instant textual event for a
    // different amount is another package.  Keep it and add ours separately.
    if (matchingIndex < 0 && !hasAmount) matchingIndex = events.findIndex((e) => e.kind === "expiry" && sameStructuredEventTime(e, runsOutAt, ctx.offsetMin));
    const matching = matchingIndex >= 0 ? events[matchingIndex] : null;
    const amount = hasAmount ? runsOut : matching?.amount ?? hovered.left;
    const amountBasis = hasAmount ? "remaining" : matching?.amountBasis ?? (hovered.left != null ? "remaining" : null);
    const reuseRaw = !!matching?.raw && matching.amount != null && (!hasAmount || nearlyEqual(matching.amount, runsOut));
    const amountRaw = reuseRaw
      ? matching.amountRaw ?? (hasAmount ? String(w.runsOut) : hovered.leftRaw ?? (amount != null ? String(amount) : null))
      : hasAmount ? String(w.runsOut) : matching?.amountRaw ?? hovered.leftRaw ?? (amount != null ? String(amount) : null);
    const raw = reuseRaw
      ? matching.raw
      : structuredRaw("expiry", text(w?.name), ctx.unit, amountRaw, amount, runsOutAt.raw, "runsOutAt");
    const event = {
      kind: "expiry", at: runsOutAt.at, atPrecision: runsOutAt.atPrecision,
      amount, amountBasis, source: "structured", sourceField: "runsOutAt",
      raw, amountRaw, timeRaw: reuseRaw ? matching.timeRaw : runsOutAt.raw,
      unit: ctx.unit || matching?.unit || hovered.unit || normalizeUnit(w?.unit),
      amountSource: hasAmount ? "structured" : matching?.source || "hovered",
      inputAmount: hasAmount ? runsOut : matching?.inputAmount ?? null,
      inputAmountRaw: hasAmount ? amountRaw : matching?.inputAmountRaw ?? null,
      converted: false, rawSynthetic: !reuseRaw,
    };
    if (matchingIndex >= 0) events[matchingIndex] = event;
    else events.push(event);
  }

  const resetsAt = structuredTime(w?.resetsAt, "reset", ctx.readMs, ctx.offsetMin, ctx.readParts);
  if (resetsAt) {
    const matchingIndex = events.findIndex((e) => e.kind === "reset" && sameStructuredEventTime(e, resetsAt, ctx.offsetMin));
    const matching = matchingIndex >= 0 ? events[matchingIndex] : null;
    const amount = matching?.amount ?? hovered.left;
    const amountBasis = matching?.amountBasis ?? (hovered.left != null ? "remaining" : null);
    const reuseRaw = !!matching?.raw;
    const amountRaw = reuseRaw
      ? matching.amountRaw ?? hovered.leftRaw ?? (amount != null ? String(amount) : null)
      : hovered.leftRaw ?? (amount != null ? String(amount) : null);
    const raw = reuseRaw ? matching.raw : structuredRaw("reset", text(w?.name), ctx.unit, amountRaw, amount, resetsAt.raw, "resetsAt");
    const event = {
      kind: "reset", at: resetsAt.at, atPrecision: resetsAt.atPrecision,
      amount, amountBasis, source: "structured", sourceField: "resetsAt",
      raw, amountRaw, timeRaw: reuseRaw ? matching.timeRaw : resetsAt.raw,
      unit: ctx.unit || matching?.unit || hovered.unit || normalizeUnit(w?.unit),
      amountSource: matching?.source || "hovered", rawSynthetic: !matching?.raw,
    };
    if (matchingIndex >= 0) events[matchingIndex] = event;
    else events.push(event);
  } else if (!events.some((e) => e.kind === "reset") && num(w?.resetSecs) > 0) {
    const amount = hovered.left;
    const amountRaw = hovered.leftRaw ?? (amount != null ? String(amount) : null);
    events.push({
      kind: "reset", at: ctx.readMs + num(w.resetSecs) * 1000, atPrecision: "second",
      amount, amountBasis: amount != null ? "remaining" : null,
      source: "structured", sourceField: "resetSecs",
      raw: structuredRaw("reset", text(w?.name), ctx.unit, amountRaw, amount, String(w.resetSecs), "resetSecs", w.resetSecs),
      amountRaw, timeRaw: String(w.resetSecs),
      unit: ctx.unit || hovered.unit || normalizeUnit(w?.unit), amountSource: "hovered", rawSynthetic: true,
    });
  }
  return events;
}

function kindOf(w, events, spanSecs) {
  const resetSecs = num(w?.resetSecs);
  const name = text(w?.name) || "";
  if (resetSecs === 18000 || spanSecs === 18000 || /5\s*(?:小时|hours?|h)\b/i.test(name) || /^5\s*hours?$/i.test(name)) return "5h";
  if (resetSecs === 604800 || spanSecs === 604800 || /7\s*(?:天|days?|d)\b/i.test(name) || /^7\s*days?$/i.test(name)) return "7d";
  if (num(w?.balance) != null && num(w?.limit) == null) return "balance";
  if (events.length || w?.runsOutAt != null || w?.resetsAt != null || (spanSecs != null && spanSecs > 0)) return "window";
  return "window";
}

function compareEvents(a, b) {
  if (a.at !== b.at) return a.at - b.at;
  if (a.kind !== b.kind) return a.kind === "expiry" ? -1 : 1;
  if ((a.amount == null) !== (b.amount == null)) return a.amount == null ? 1 : -1;
  const p = sourcePriority(b.source) - sourcePriority(a.source);
  if (p) return p;
  return String(a.raw || "").localeCompare(String(b.raw || ""));
}

/**
 * Parse one Magpie quota window.
 *
 * @param {object} w Magpie UsageWindow-shaped object.
 * @param {object} [options]
 * @param {number} [options.nowMs] Current time; events at or before it are omitted.
 * @param {string|number} [options.readAt] Supplier reading time (also the base for relative text).
 * @param {number} [options.index] Original window index, for stable UI identity.
 * @returns {object|null} Normalized counts plus evidence-bearing future events.
 */
export function parseQuotaWindow(w, { nowMs, readAt, index, ratioBasis = null, flipRatio = false } = {}) {
  const source = w && typeof w === "object" ? w : {};
  const now = num(nowMs) ?? Date.now();
  const readMs = parseTimestamp(readAt) ?? now;
  const offsetMin = offsetFromString(readAt) ?? localOffsetMinutes(readMs);
  const readParts = localParts(readMs, offsetMin);
  const explicitUnit = normalizeUnit(source.unit);
  let hovered0 = parseHovered(source, explicitUnit, readMs, offsetMin, readParts, ratioBasis);
  const tooltipFallback = parseTooltipCountFallback(source, explicitUnit, readMs, offsetMin, readParts);
  if (tooltipFallback) hovered0 = tooltipFallback;
  let hovered = applyStructuredCounts(source, hovered0);
  // quota-parse only knows one window; endurance may also ask for an explicit
  // reversal (ctx.quotaFlips).  Swapping left/used keeps total untouched, so
  // every event amount derived from the remaining count stays consistent.
  if (flipRatio === true) hovered = swapCounts(hovered);
  const ctx = {
    nowMs: now, readMs, offsetMin, readParts,
    total: hovered.total, left: hovered.left, consumed: hovered.used, hovered,
    leftRaw: hovered.leftRaw, consumedRaw: hovered.usedRaw,
    unit: explicitUnit || hovered.unit || "",
    ratioBasis: ratioBasis === "left" || ratioBasis === "used" ? ratioBasis : null,
    flipRatio: flipRatio === true,
  };
  if (textRowIsInformational(source, hovered)) return null;

  const rawEvents = [];
  const seenTooltip = new Set();
  for (const field of TOOLTIP_FIELDS) {
    const value = text(source[field]);
    if (!value || seenTooltip.has(value)) continue;
    seenTooltip.add(value);
    rawEvents.push(...eventsFromTextField(value, "tooltip", field, ctx, source));
  }
  for (const field of ["display", "name"]) {
    const value = text(source[field]);
    if (!value) continue;
    rawEvents.push(...eventsFromTextField(value, "panel", field, ctx, source));
  }

  const events = addStructuredEvents(source, dedupeEvents(rawEvents), hovered, ctx)
    .filter((e) => Number.isFinite(e.at) && e.at > now)
    .sort(compareEvents);

  if (!ctx.unit) {
    const withUnit = events.find((e) => e.unit);
    if (withUnit) ctx.unit = withUnit.unit;
  }
  const primaryExpiry = events.find((e) => e.kind === "expiry") || null;
  const primary = events[0] || null;
  const display = text(source.display);
  const name = text(source.name) || "";
  const spanSecs = num(source.span);

  return {
    name,
    unit: ctx.unit,
    kind: kindOf(source, events, spanSecs),
    left: hovered.left,
    total: hovered.total,
    used: hovered.used,
    at: primary?.at ?? null,
    resetSecs: num(source.resetSecs),
    spanSecs,
    display,
    text: source.text === true,
    events,
    expiryAmount: primaryExpiry?.amount ?? null,
    expiryRemaining: primaryExpiry?.amountBasis === "remaining",
    expirySource: primaryExpiry?.source ?? null,
    expiryBasis: primaryExpiry?.amountBasis ?? null,
    labelRaw: primary?.raw || display || name || null,
    amountRaw: primary?.amountRaw ?? hovered.leftRaw ?? null,
    timeRaw: primary?.timeRaw ?? null,
    sourceIndex: Number.isInteger(index) ? index : null,
    // Extra evidence is intentionally exported for UI highlighting/debugging.
    expiryEvent: primaryExpiry,
    // An equal, directionless "a / a" ratio carries two readings; endurance
    // resolves it per account (or the user flips it).  Everything else is null.
    ambiguousRatio: hovered.ambiguousRatio || null,
    ratio: hovered.ratio === true,
    ratioMode: hovered.ratioMode || null,
    ratioBasis: hovered.ratioBasis || null,
    flipped: hovered.flipped === true,
    hovered: {
      left: hovered.left, total: hovered.total, used: hovered.used,
      amountRaw: hovered.leftRaw, usedRaw: hovered.usedRaw, totalRaw: hovered.totalRaw,
      ratio: hovered.ratio === true, ratioMode: hovered.ratioMode || null,
      ratioBasis: hovered.ratioBasis || null, ambiguousRatio: hovered.ambiguousRatio || null,
      flipped: hovered.flipped === true,
    },
    readAtMs: readMs,
  };
}
