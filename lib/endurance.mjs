// 续航估算引擎：只读 magpie 的数据文件，纯计算，不改写任何东西。
//
// 数据来源：
//   providers.json / plugin-providers.json  供应商、已启用模型、倍率(rate)、账号
//   quotas.json                            额度窗口（5h / 7day / 会过期额度 / 余额）
//   credits-daily.json                     每日“货币”消耗（按账号+窗口名）
//   usage.jsonl                            每请求：模型、账号、token、credits
//   settings.json                          数字单位（chineseUnits）、货币

import { readFileSync } from "node:fs";
import { stat as statFile, open as openFile, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { parseQuotaWindow } from "./quota-parse.mjs";
import { providerCatalog, isProviderEnabled } from "./model-refs.mjs";
import { resolveExpiryOverride } from "./expiry-overrides.mjs";

const DAY_MS = 86400_000;
const NS_5H = 18_000_000_000_000;
const NS_7D = 604_800_000_000_000;

export const readJSON = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
export const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
export const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// 日账（credits-daily.json / quota-history.json）用的是「供应商/本机当地日历日」。
// usage.jsonl 的 t 带时区；Z 时间戳的日期前缀是 UTC，可能与当地日差一天。
// 统一换到当地日，才能让「最近 N 次请求」与每日账本落在同一批日期上。
export const dayOf = (iso) => {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null;
  if (/([+-]\d{2}:?\d{2}|Z)$/.test(iso)) {
    const t = Date.parse(iso);
    if (Number.isFinite(t) && t > 0) return dayOfNow(new Date(t));
  }
  return iso.slice(0, 10);
};
// usage.jsonl 的 t 是 ISO 字符串（带时区），换成毫秒
const timeMs = (v) => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000;
  if (typeof v === "string" && v) { const t = Date.parse(v); if (Number.isFinite(t) && t > 0) return t; }
  return 0;
};
export const dayOfNow = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
};
export const dayMinus = (day, n) => new Date(Date.parse(day + "T00:00:00Z") - n * DAY_MS).toISOString().slice(0, 10);

// ---------------------------------------------------------------- usage 索引
// usage.jsonl 有 20MB+。只从上次的字节偏移往后读，增量聚合成
//   days[day][provider|account|model] = {in,out,cr,cw,reqs,hitReqs,credits,creditReqs,...}
// 索引常驻在插件目录，重启后接着读。

// v3 retains the newest request rows so quota counters can be evaluated at a past
// observation time even when usage.jsonl already contains later requests.
export const RECENT_LIMIT = 10_000;
const RECENT_PRUNE = 1_000;
export function emptyIndex() { return { version: 4, offset: 0, days: {}, all: {}, recent: [], recentFloor: null, untimed: [] }; }

function addRecent(ix, key, r) {
  if (!(r.t > 0)) {
    if (!ix.untimed.includes(key)) ix.untimed.push(key);
    return;
  }
  ix.recent.push([r.t, key, r.in, r.out, r.cr, r.cw]);
  if (ix.recent.length <= RECENT_LIMIT) return;
  // Amortized pruning keeps the retained tail bounded without shifting on every row.
  const dropped = ix.recent.splice(0, RECENT_PRUNE);
  for (const e of dropped) if (e[0] > (ix.recentFloor ?? 0)) ix.recentFloor = e[0];
}

function cell() { return { in: 0, out: 0, cr: 0, cw: 0, reqs: 0, hitReqs: 0, credits: 0, creditReqs: 0, creditIn: 0, creditOut: 0, creditCr: 0, creditCw: 0, ms: 0, msN: 0, ttft: 0, ttftN: 0, last: 0 }; }

function addRow(map, key, r) {
  const e = map[key] || (map[key] = cell());
  e.in += r.in; e.out += r.out; e.cr += r.cr; e.cw += r.cw; e.reqs += 1;
  if (r.cr > 0) e.hitReqs += 1;
  if (r.credits > 0) {
    e.credits += r.credits; e.creditReqs += 1;
    e.creditIn += r.in; e.creditOut += r.out; e.creditCr += r.cr; e.creditCw += r.cw;
  }
  if (r.ms > 0) { e.ms += r.ms; e.msN += 1; }
  if (r.ttft > 0) { e.ttft += r.ttft; e.ttftN += 1; }
  if (r.t > e.last) e.last = r.t;      // 最后一次请求的时间，余额兜底探测用
  return e;
}

// 索引常驻内存：宿主每跑一次 refresh 就重新解析 370KB 的 JSON 既浪费 CPU，
// 又会长时间占用插件宿主的事件循环（每 30 秒一次，正是额度刷新超时的元凶）。
// 这里按 stateFile 缓存 ix 对象，usage.jsonl 也只从上次的字节偏移往后增量读。
const INDEX_CACHE = new Map(); // stateFile -> { ix, savedAt }
const SAVE_EVERY_MS = 5000;
const READ_CHUNK = 4 << 20;     // 4MB
const PARSE_YIELD = 2000;      // 每解析 2000 行让出一次事件循环

function trim(ix, keepDays) {
  const from = dayMinus(dayOfNow(), keepDays);
  for (const d of Object.keys(ix.days)) if (d < from) delete ix.days[d];
  return ix;
}

async function saveIndex(file, ix) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(ix), "utf8");
    await rename(tmp, file);
    return true;
  } catch {
    try { await unlink(tmp); } catch {}
    return false;
  }
}

function parseUsageLine(line, ix, accountOf) {
  if (!line) return;
  let row; try { row = JSON.parse(line); } catch { return; }
  const provider = text(row.provider); const day = dayOf(row.t);
  if (!provider || !day) return;
  const account = text(row.providerAccount) || accountOf(provider) || "";
  const model = text(row.served) || text(row.model) || "";
  if (!model) return;
  const r = {
    in: num(row.in) ?? 0, out: num(row.out) ?? 0,
    cr: num(row.cache_read) ?? 0, cw: num(row.cache_write) ?? 0,
    ms: num(row.ms) ?? 0, ttft: num(row.ttft_ms) ?? 0, credits: num(row.credits) ?? 0,
    t: timeMs(row.t),
  };
  const key = provider + "|" + account + "|" + model;
  addRow(ix.days[day] || (ix.days[day] = {}), key, r);
  addRow(ix.all, key, r);
  addRecent(ix, key, r);
}

// 把一个字节块接到上一截后面，解析出其中完整的行；
// 末尾没有换行的半行留在 state.buf 里等下次补齐，避免跨块把多字节字符切断。
async function consumeChunk(state, ix, accountOf, chunkBuf) {
  state.buf = state.buf.length ? Buffer.concat([state.buf, chunkBuf]) : chunkBuf;
  const nl = state.buf.lastIndexOf(10);
  if (nl < 0) return;
  const complete = state.buf.subarray(0, nl);
  state.buf = state.buf.subarray(nl + 1);
  const lines = complete.toString("utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    parseUsageLine(lines[i], ix, accountOf);
    if (i > 0 && i % PARSE_YIELD === 0) await yieldLoop();   // 让宿主能继续回答 magpie 的调用
  }
}

export async function readUsageIndex(stateFile, usageFile, accountOf, opts = {}) {
  const keepDays = typeof opts === "number" ? opts : (opts.keepDays ?? 180);
  const forceSave = !!(opts && opts.forceSave);
  const now = (opts && opts.now) || Date.now();

  let st = null;
  try { st = await statFile(usageFile); } catch {}

  let entry = INDEX_CACHE.get(stateFile);
  if (!entry) {
    let ix = null;
    try { ix = JSON.parse(await readFile(stateFile, "utf8")); } catch { ix = null; }
    // Old indexes lack paired credit tokens and timestamped recent rows: rebuild both.
    if (!ix || ix.version !== 4 || typeof ix !== "object" || !ix.days || typeof ix.offset !== "number"
      || !ix.all || !Array.isArray(ix.recent) || ix.recent.length > RECENT_LIMIT
      || !(ix.recentFloor == null || (typeof ix.recentFloor === "number" && Number.isFinite(ix.recentFloor)))
      || !Array.isArray(ix.untimed)) ix = emptyIndex();
    entry = { ix, savedAt: 0, dirty: false };
    INDEX_CACHE.set(stateFile, entry);
  }
  const ix = entry.ix;

  if (!st) return trim(ix, keepDays);                    // usage 文件不存在：只用已有索引
  if (st.size < ix.offset) { ix.offset = 0; ix.days = {}; ix.all = {}; ix.recent = []; ix.recentFloor = null; ix.untimed = []; entry.dirty = true; }   // 被截断/替换，从头重建
  if (st.size === ix.offset) return trim(ix, keepDays);  // 没有新数据：直接复用

  const state = { buf: Buffer.alloc(0) };
  let pos = ix.offset;
  const fh = await openFile(usageFile, "r");
  try {
    while (pos < st.size) {
      const want = Math.min(READ_CHUNK, st.size - pos);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      await consumeChunk(state, ix, accountOf, buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close().catch(() => {});
  }
  // pos 是读到的字节末尾，末尾的半行留在 state.buf，下次从它的开头再读
  ix.offset = pos - state.buf.length;
  entry.dirty = true;   // 索引真的变了，退出时才需要落盘

  if (!forceSave && now - entry.savedAt < SAVE_EVERY_MS) {
    // 内存里已是最新；落盘只是防崩溃，每 5 秒做一次即可
  } else if (await saveIndex(stateFile, ix)) {
    entry.savedAt = now;
    entry.dirty = false;
  }
  return trim(ix, keepDays);
}

// 宿主退出前把内存索引落盘
export async function flushUsageIndex(stateFile) {
  const entry = INDEX_CACHE.get(stateFile);
  if (!entry || !entry.dirty) return false;   // 没读进新数据就不写 380KB
  const ok = await saveIndex(stateFile, entry.ix);
  if (ok) entry.dirty = false;
  return ok;
}

export function resetUsageIndexCache() { INDEX_CACHE.clear(); }

// ---------------------------------------------------------------- 货币窗口


// ---------------------------------------------------------------- 货币单位
// 单位要以「跟在本币数字后面的那个词」为准（R6）：
//   商汤小浣熊 "Daily pool 108 / 2,100 积分"  -> 积分（不是 Daily pool）
//   腾讯 Marvis "令牌用量 0 / 10,000,000 token" -> token
// 没有就跟在本币前面的名称，再没有就写「额度」。
//
// magpie 自己会把 credits 翻成「积分」、tokens 翻成「token」再显示，
// 这里跟着它翻，插件和 magpie 看到的是同一个词。
const UNIT_ALIAS = [
  [/^credits?$/i, "积分"], [/^points?$/i, "积分"], [/^tokens?$/i, "token"],
  [/^usd$/i, "USD"], [/^cny$/i, "CNY"], [/^requests?$/i, "次"], [/^calls?$/i, "次"],
];
// 认得的单位词。display 里出现这些才算数，
// 否则「298 可用」「932.03 灵石（累计消耗 5067.97）」这种会被误读。
const UNIT_WORDS = ["积分", "魔粒", "墨点", "灵石", "额度", "余额", "点数"];
const UNIT_LATIN = /(^|[\s\/\d])(credits?|tokens?|points?|usd|cny|theos|neurons|requests?)($|[\s\/(.,）])/i;

function translateUnit(u) {
  const v = text(u);
  if (!v) return null;
  for (const [re, name] of UNIT_ALIAS) if (re.test(v)) return name;
  return v; // 中文单位（魔粒/墨点/积分…）原样
}

// 从一段显示文本里抠出单位。
// 只认「已知单位词」，不是随便取最后几个字 ——
// "298 可用" 的「可用」、「932.03 灵石（累计消耗 5067.97）」的「）」都不是单位。
function trailingUnit(s) {
  const v = text(s);
  if (!v) return null;
  // 中文单位：取最靠后的一个
  let best = null, bestAt = -1;
  for (const w of UNIT_WORDS) {
    const i = v.lastIndexOf(w);
    if (i > bestAt) { bestAt = i; best = w; }
  }
  if (best) return best;
  // 拉丁单位
  const m = v.match(UNIT_LATIN);
  if (m) return m[2];
  return null;
}

// 从 "99.93 积分" 这种单值里取数字
function scalarOf(s) {
  const v = text(s);
  if (!v || /[·;；]/.test(v)) return null;
  const m = v.match(/^\s*(?:剩|余额|还剩)?\s*([\d,.]+)\s*(.*)$/);
  if (!m) return null;
  const n = num(parseFloat(m[1].replace(/,/g, "")));
  if (n == null) return null;
  return { n, unit: text(m[2]) || null };
}

export function unitOf(w) {
  // 1) 显示文本里明确写了单位（"99.93 积分" / "932.03 灵石（…）"）
  const t = trailingUnit(w?.display);
  if (t) return translateUnit(t) || t;
  // 2) 结构化字段（magpie 自己的单位，"credits" → 积分）
  const u = translateUnit(w?.unit);
  if (u) return u;
  // 3) 余额字符串里带的单位
  const b = trailingUnit(w?.balance);
  if (b) return translateUnit(b) || b;
  // 4) 名称里带单位
  const n = text(w?.name) || "";
  for (const hit of UNIT_WORDS) if (n.includes(hit)) return hit;
  return "";
}

function kindOf(w, spanSecs) {
  const reset = num(w.resetSecs);
  const n = text(w.name) || "";
  if (reset === 18000 || spanSecs === 18000 || /5\s*(小时|hours?|h)\b/i.test(n) || /^5\s*hours?$/i.test(n)) return "5h";
  if (reset === 604800 || spanSecs === 604800 || /7\s*(天|days?|d)\b/i.test(n) || /^7\s*days?$/i.test(n)) return "7d";
  if (num(w.balance) != null && num(w.limit) == null) return "balance";
  if (num(w.runsOutAt) != null || num(w.resetsAt) != null || (spanSecs != null && spanSecs > 0)) return "window";
  if (num(w.balance) != null) return "balance";
  return "window";
}

// 该窗口还剩多少（体积单位），以及它的总量
function leftOf(w) {
  const balance = num(w.balance);
  const limit = num(w.limit);
  const amount = num(w.amount);
  if (limit != null) {
    let usedAbs = amount;
    if (usedAbs == null && num(w.used) != null) usedAbs = (w.used / 100) * limit;
    if (usedAbs != null) return { left: Math.max(0, limit - usedAbs), total: limit, used: usedAbs };
    return { left: limit, total: limit, used: 0 };
  }
  if (balance != null) return { left: Math.max(0, balance), total: balance, used: null };
  // text:true 的纯说明行里也可能只有一串「99.93 积分」
  const sc = scalarOf(w.display);
  if (sc) return { left: Math.max(0, sc.n), total: sc.n, used: null };
  return { left: 0, total: null, used: null };
}

function whenMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000;
  if (typeof v === "string" && v) { const t = Date.parse(v); if (Number.isFinite(t) && t > 0) return t; }
  return null;
}
// 重置时间只留 5 分钟精度：resetSecs 是从 quotas.json 读的，会随时间漂移，
// 精确到秒会让 data.js 每次 boot 都变一个字节，反过来触发宿主重启。
const AT_STEP = 5 * 60_000;
function atOf(w, nowMs) {
  const at = whenMs(w.resetsAt) ?? whenMs(w.runsOutAt);
  if (at != null) return Math.round(at / AT_STEP) * AT_STEP;
  const s = num(w.resetSecs);
  if (s != null && s > 0) return Math.round((nowMs + s * 1000) / AT_STEP) * AT_STEP;
  return null;
}

// quotas.json 的一项 → 窗口列表。spans 与 windows 同序对应（magpie 的 Allowance 顺序）。
// 从供应商原文提取“多少额度会过期”。“2 小时后过期”没有货币单位，不会被误认成 2 额度。
export function parseExpiryText(display, fallbackUnit = "") {
  const s = text(display);
  if (!s || !/过期|到期|重置|清零|失效|expir|reset/i.test(s)) return null;
  const known = ["积分", "魔粒", "墨点", "灵石", "点数", "额度", "credits?", "points?", "tokens?", "usd", "cny", "theos", "neurons"];
  const fu = text(fallbackUnit);
  if (fu && /^[A-Za-z\u4e00-\u9fff ]+$/.test(fu)) known.unshift(fu);
  const unit = "(?:" + Array.from(new Set(known)).join("|") + ")";
  const amount = "([\\d][\\d,]*(?:\\.\\d+)?)\\s*(" + unit + ")";
  const expiry = "(?:过期|到期|重置|清零|失效|expir\\w*|reset\\w*)";
  const before = new RegExp(amount + "\\s*(?:将|会|将于|会在|于|will|to)?[^。；;]{0,48}?" + expiry, "i");
  const after = new RegExp(expiry + "[^。；;]{0,32}?" + amount, "i");
  const m = s.match(before) || s.match(after);
  if (!m) return null;
  const value = Number(String(m[1]).replace(/,/g, ""));
  if (!Number.isFinite(value) || !(value >= 0)) return null;
  const at = s.indexOf(m[0]);
  const prefix = s.slice(Math.max(0, at - 16), at + m[0].length);
  return { amount: value, unit: translateUnit(m[2]) || m[2], remaining: /还有|剩余|还剩|remaining|left/i.test(prefix) };
}

// 计算一份窗口真正剩余会过期的量。declared 是供应商写的原始包量，remaining 是已扣消耗的剩额。
export function resolveExpiringLeft(choice, { todaySpend = null, spendReliable = false } = {}) {
  if (!choice || choice.at == null) return null;
  const declared = num(choice.expiryAmount);
  // 工具提示/结构化 runsOut 给出的就是「届时会损失的剩余量」。它是供应商
  // 明确报出的数字，可能大于悬浮行显示的 left，绝不能反过来被 left 裁掉。
  if (choice.expirySource === "tooltip" || choice.expirySource === "structured" || choice.expiryRemaining === true) {
    const explicit = declared != null ? declared : num(choice.left);
    return explicit > 0 ? explicit : null;
  }
  if (declared == null) return choice.left > 0 ? choice.left : null;
  let left = declared;
  if (choice.expiryBasis === "consumed") {
    if (choice.total == null) return choice.left > 0 ? choice.left : null;
    left = Math.max(0, choice.total - declared);
  } else if (choice.total != null && Math.abs(choice.total - declared) <= Math.max(0.000001, declared * 1e-9) && choice.used != null) {
    left = choice.left;
  } else if (spendReliable && num(todaySpend) != null && todaySpend >= 0) {
    left = Math.max(0, declared - todaySpend);
  }
  left = Math.min(choice.left == null ? Infinity : choice.left, Math.max(0, left));
  return left > 0 ? left : null;
}

// magpie 的 Allowance 会带一份「这条额度只给哪些模型用」的说明：
//   models    —— 这条窗口专属这几个模型（其余模型用不了）
//   notModels —— 这条窗口除了这几个模型，其余都能用（反过来说仍是专属）
// 两种都是模型专属额度，不能算到整个账号头上（用户的要求：专属额度只出现在
// 该模型自己的「最快过期」里，账号行只报非专属额度的最快过期）。
export function modelsOfSpan(span) {
  if (!span) return null;
  if (Array.isArray(span.models) && span.models.length) return span.models.slice();
  return null;
}
// 这条额度是不是「这个模型能用」。models 是白名单，notModels 是黑名单，
// 两样都写时白名单优先（写明的比排除的更具体）。
// 只认白名单：黑名单写的是「除它之外都能用」，那不是专属额度。
export function quotaAppliesTo(choice, names) {
  const only = Array.isArray(choice?.models) ? choice.models.map((x) => String(x).toLowerCase()) : null;
  if (!only || !only.length) return false;
  return (names || []).filter(Boolean).some((n) => only.includes(String(n).toLowerCase()));
}
// 只有「白名单」才算模型专属额度。
//
// notModels 是黑名单：那条窗口除了列出的几个模型，其余都能用，
// 也就是说它就是账号的主额度，只是不覆盖几个免费模型。把它当专属会让
// 账号行一栏空白、每个模型各报一遍同一个时间（用户实测反馈的错法）。
function spanExclusive(span) {
  return !!(span && Array.isArray(span.models) && span.models.length);
}
function spanNotModels(span) {
  return Array.isArray(span?.notModels) && span.notModels.length ? span.notModels.slice() : null;
}

// 同账号里确实有一条额度用掉了一部分（total>0 且 left<total）时，说明这家
// 供应商的额度会显示真实消耗；此时「200 / 200」这种无方向等额比例更可能是
// 「剩余 / 总量」，而不是「已用 / 总量」。全部满格时维持历史兜底。
function partiallyUsed(p) {
  const total = num(p?.total);
  const left = num(p?.left);
  if (total == null || !(total > 0) || left == null) return false;
  return left < total - Math.max(1e-9, Math.abs(total) * 1e-9);
}

function keepableWindow(p) {
  return !!p && (p.left != null || p.total != null || p.used != null || (p.events || []).length > 0);
}

// 一个账号的额度窗口 → 解析后的窗口列表。
//
// opts.providerId / opts.accountId / opts.quotaFlips 让「等额比例」和用户手动
// 方向反转在账号层面生效：quotaFlips 的键是 providerId|accountId|quotaId
// （quotaId 就是 "w<sourceIndex>"，与 quotaChoice().id 一致）。
export function windowsOf(entry, nowMs, opts = {}) {
  const out = [];
  const ws = entry?.quota?.windows;
  if (!Array.isArray(ws) || !ws.length) return out;
  // spans 与 windows 同序对应，所以不能先把 aside 的 span 过滤掉：
  // 一过滤，后面每个窗口都会拿到上一条 span 的模型列表，专属额度就认错了。
  const spans = Array.isArray(entry?.spans) ? entry.spans : [];
  const aligned = spans.length === ws.length;
  const readAt = entry?.quota?.readAt || entry?.quota?.at || entry?.quota?.updatedAt || new Date(nowMs).toISOString();
  const flips = opts && opts.quotaFlips && typeof opts.quotaFlips === "object" ? opts.quotaFlips : null;
  const providerId = text(opts?.providerId) || "";
  const accountId = text(opts?.accountId) || "";
  // 第一遍只读原始解析：等额比例到底按哪种方向读，要看同账号其它额度。
  const pass1 = ws.map((w, i) => (w ? parseQuotaWindow(w, { nowMs, readAt, index: i }) : null));
  const siblingPartial = pass1.some((p) => keepableWindow(p) && !p.ambiguousRatio && partiallyUsed(p));
  ws.forEach((w, i) => {
    if (!w) return;
    const base = pass1[i];
    if (!base) return;
    const quotaId = "w" + (Number.isInteger(i) ? i : out.length);
    const requested = !!(flips && flips[providerId + "|" + accountId + "|" + quotaId]);
    const amb = base.ambiguousRatio || null;
    const flippable = num(base.total) != null && base.total > 0
      && num(base.left) != null && num(base.used) != null;
    const flip = {
      available: flippable, requested, active: false, reversed: false, reason: null,
      ambiguous: !!amb, basis: null, autoBasis: null,
      defaultBasis: amb?.defaultBasis || null, siblingEvidence: siblingPartial,
      basisSource: "natural",
    };
    let parsed = base;
    if (amb && flippable) {
      // 自动读数：同账号其它额度非满 → 剩余 / 总量；否则维持历史「已用」兜底。
      const autoBasis = siblingPartial ? "left" : (amb.defaultBasis || "used");
      const basis = requested ? (autoBasis === "left" ? "used" : "left") : autoBasis;
      if (basis !== (amb.defaultBasis || "used")) {
        parsed = parseQuotaWindow(w, { nowMs, readAt, index: i, ratioBasis: basis }) || base;
      }
      flip.autoBasis = autoBasis;
      flip.basis = basis;
      flip.active = basis !== autoBasis;
      flip.reversed = basis !== (amb.defaultBasis || "used");
      flip.basisSource = flip.active ? "manual" : (flip.reversed ? "sibling" : "fallback");
      flip.reason = flip.active ? "manual" : (flip.reversed ? "auto" : null);
    } else if (requested && flippable) {
      parsed = parseQuotaWindow(w, { nowMs, readAt, index: i, flipRatio: true }) || base;
      flip.basis = "flipped";
      flip.autoBasis = "natural";
      flip.active = true;
      flip.reversed = true;
      flip.basisSource = "manual";
      flip.reason = "manual";
    }
    // 状态文案（如「这次没读到活动状态」）没有金额也没有事件时，解析器可能
    // 返回空对象。不能把它折成 left=0 的假额度；只有计数或真实时间事件之一
    // 存在，才保留为额度窗口。
    if (!keepableWindow(parsed)) return;
    const spanNs = aligned ? num(spans[i]?.span) : null;
    const spanSecs = spanNs != null ? spanNs / 1e9 : null;
    const kind = parsed.kind || kindOf(w, spanSecs);
    out.push({
      ...parsed,
      sourceIndex: i,
      name: parsed.name || text(w.name) || "",
      unit: parsed.unit || unitOf(w),
      kind,
      left: parsed.left == null ? 0 : parsed.left,
      resetSecs: num(w.resetSecs), spanSecs,
      models: modelsOfSpan(aligned ? spans[i] : null),
      notModels: spanNotModels(aligned ? spans[i] : null),
      exclusive: spanExclusive(aligned ? spans[i] : null),
      display: text(w.display), text: w.text === true,
      // 等额模糊比例的元数据 + 方向状态，页面据此高亮/切换。
      ambiguousRatio: parsed.ambiguousRatio || null,
      ratioAmbiguous: !!parsed.ambiguousRatio,
      quotaFlip: flip,
      flipAvailable: flip.available,
      flipActive: flip.active,
      flipReason: flip.reason,
    });
  });
  return out;
}


// ---------------------------------------------------------------- 消耗记录
// credits-daily.json： "<provider>|<account>|<windowName>" -> {days:{day:n}}
export function spendOf(creditsDaily, provider, account) {
  const out = new Map();
  if (!creditsDaily) return out;
  const keys = Object.keys(creditsDaily).filter((k) => k.startsWith(provider + "|"));
  if (!keys.length) return out;
  // OAuth 账号名有大小写差异（one-account/Pu-01 与 pu-01）；不能因此丢掉整份账本。
  const wanted = String(account || "").toLowerCase();
  const use = keys.filter((k) => k.slice(provider.length + 1, k.indexOf("|", provider.length + 1)).toLowerCase() === wanted);
  if (!use.length) return out; // 不能把其它账号的账本借给当前账号。
  // 无碎片的正式记录优先；碎片只补它没有的日期，不能重复计账。
  const fragmented = use.filter((k) => String(k).includes(" · "));
  const ordered = use.filter((k) => !String(k).includes(" · ")).concat(fragmented);
  for (const k of ordered) {
    const e = creditsDaily[k];
    if (!e || typeof e !== "object") continue;
    const i = k.indexOf("|", provider.length + 1);
    const unit = i >= 0 ? k.slice(i + 1) : "";
    const baseName = unit.split(" · ")[0].trim();
    // 部分 OfficeAce 记录是直接的日期映射，没有 days 包装；另一些记录把
    // 额度按「· 剩 N」打成碎片。两者都必须归并回窗口名，否则日消耗样本会丢。
    const days = e.days && typeof e.days === "object" ? e.days
      : Object.fromEntries(Object.entries(e).filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && typeof v === "number"));
    const cap = num(e.last?.total);
    const raw = [];
    for (const [d, v] of Object.entries(days)) {
      const n = num(v);
      if (n == null || !(n > 0)) continue;
      if (cap != null && cap > 0 && n > cap * 0.5) continue;
      raw.push([d, n, false]);
    }

    // A cumulative last.used is not a daily delta; snapshots must align its interval.
    if (!raw.length) continue;
    const sorted = raw.map((x) => x[1]).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const hi = median > 0 ? median * 30 : Infinity;
    const m = new Map();
    for (const [d, n, bypassCap] of raw) {
      if (!bypassCap && n > hi) continue;
      m.set(d, n);
    }
    if (!m.size) continue;
    const prev = out.get(baseName);
    if (prev) {
      for (const [d, v] of m) if (!prev.has(d)) prev.set(d, v);
    } else {
      out.set(baseName, m);
    }
  }
  return out;
}

// 有的供应商把余额写进额度窗口名，例如「总积分 · 剩 50」「每日签到有礼 · 剩 50」。
// 余额一变就是一条新窗口，历史被打碎成几百条、每条只有一两个点，
// 这样永远算不出「这天花了多少」。把名字里的数字抹掉就能认出是同一条额度。
export function windowKey(name) {
  return String(name).replace(/[0-9][0-9.,]*/g, "#").replace(/\s+/g, " ").trim();
}

// 从额度历史里还原「每天花了多少额度」。
//
// 关键：quota-history.json 的 left 是**剩余百分比**（0..100），不是额度数量。
// 它的分母和 quotas.json 的 limit 并不是一回事——DuMate 的 Points 末点 7.69%，
// 而绝对剩余是 12000.05，反推分母约 156000，跟 limit=13000 差了一个数量级。
// 直接拿百分比当钱用，会得出「132347 积分」「153000 积分」这种荒谬数字。
//
// 所以这里只做两件有把握的事：
//   1. 用百分比下降判断「这一天到底有没有消耗」；
//   2. 金额一律交给 credits-daily.json（那是 magpie 记的绝对消耗）。
// 拿不到绝对金额时宁可不给，也不编一个出来。
export function spendFromHistory(quotaHistory, provider, account) {
  const out = new Map();
  const bag = quotaHistory?.[provider + "|" + (account || "")];
  if (!bag || typeof bag !== "object") return out;

  // 先把同一个额度的碎片按「抹掉数字后的名字」拼回一条时间线
  const merged = new Map();
  for (const [wname, arr] of Object.entries(bag)) {
    if (!Array.isArray(arr)) continue;
    const k = windowKey(wname);
    const pts = merged.get(k) || [];
    for (const p of arr) if (p && typeof p.left === "number") pts.push(p);
    merged.set(k, pts);
  }

  for (const [wname, pts] of merged) {
    const arr = pts.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
    if (arr.length < 2) continue;
    const m = new Map();
    let peak = 0;
    for (const p of arr) { const v = num(p.left); if (v != null && v > peak) peak = v; }
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i - 1], b = arr[i];
      const la = num(a?.left), lb = num(b?.left);
      if (la == null || lb == null) continue;
      const d = la - lb;
      if (!(d > 0)) continue;
      // 每天签到、做活动会发额度，额度包到期也会重置。
      // 「跌下去又很快涨回接近原值」属于这类，不是消耗。
      const next = num(arr[i + 1]?.left);
      if (next != null && peak > 0 && next > lb && (next - lb) >= d * 0.5 && lb <= peak * 0.5) continue;
      const t = Date.parse(b?.at || "");
      if (!Number.isFinite(t)) continue;
      const day = new Date(t).toISOString().slice(0, 10);
      // 记录「这一天有消耗」，数值是百分比点数，只用来排序和占比，不当钱用
      m.set(day, (m.get(day) || 0) + d);
    }
    if (m.size) out.set(wname, m);
  }
  return out;
}


// 只有 credits-daily 给的是「绝对金额」。额度历史里的百分比不是钱，
// 只能说明「这天动过」，所以它只在完全没有金额来源时占位，
// 而且调用方必须知道它是占位值（见 spendIsMoney）。
export function mergeSpend(primary, secondary) {
  const out = new Map(primary);
  for (const [k, v] of secondary) if (!out.has(k) || !out.get(k).size) out.set(k, v);
  return out;
}

// ---------------------------------------------------------------- 估算算法
//
// 把「某天消耗了多少货币」还原成「每个模型每单位货币能换多少 token」。
//
//   A 实测  请求自带 credits → 直接累加
//   B 分摊  只有当天总额 → 按 weight = 计价token × 倍率 分摊到模型
//   C 推算  该模型从没请求过 → 用同供应商实测模型的「每货币 token」按倍率折算
//
// 「分摊」「外推」这些词只出现在代码里，页面上不再显示（R9）。
// 页面只区分：实测 / 推算 / 可能过时。
//
// 计价 token：缓存读普遍按 1/10 计价。

export const CACHE_WEIGHT = 0.1;
// 估算不再设最小请求数或按请求数截断取样窗口：索引里保留多少天就用多少天
// （usage 索引本身只留 180 天，正好对应「最多看 6 个月」）。
export const STALE_DAYS = 30;   // 超过这个天数的数据标「可能过时」（R5/R9）

export function costTokens(e) { return e.in + e.out + e.cr * CACHE_WEIGHT + e.cw; }
export function rawTokens(e) { return e.in + e.out + e.cr + e.cw; }

// 「每单位 token」必须能横着比：各家对缓存读的计价差得很远（有的 1/10，
// 有的免费不计），输入输出比例也从 1:20 到 1:1 都有。不归一，同一个模型
// 在两份样本下能差出好几倍，页面上的数字就没法互相参考。
// 归一参照（用户指定）：缓存读按 99% 命中、输入输出 1:1。
export const NORM_CACHE_READ = 0.99;
export const NORM_IN_OUT_RATIO = 1;
// 归一参照下「每个 token 的计价权重」：缓存读占 99%，非缓存那 1% 按输入输出 1:1。
export const NORM_COST_PER_TOKEN = (1 - NORM_CACHE_READ) / (NORM_IN_OUT_RATIO + 1)
  + (1 - NORM_CACHE_READ) * NORM_IN_OUT_RATIO / (NORM_IN_OUT_RATIO + 1)
  + CACHE_WEIGHT * NORM_CACHE_READ;

// 把实测样本折到归一参照上的系数。
//
// 推导：设样本的计价权重为 cost、原始 token 为 raw、单价为 price，
// 那么 每单位 token = raw / (price·cost)。同一份钱在归一参照下能换到
// cost / NORM_COST_PER_TOKEN 个 token，于是
//   归一后的每单位 token = (cost / NORM_COST_PER_TOKEN) / (price·cost)
//   系数 = 归一后 / 实测 = (cost / raw) / NORM_COST_PER_TOKEN
// 也就是说：只跟这份样本「平均每个 token 有多贵」有关，与总额无关。
// 样本里一点输入输出都没有（只看到请求次数）时返回 1，不做无依据的调整。
export function normalizeFactor(e) {
  const raw = (e && e.in || 0) + (e && e.out || 0) + (e && e.cr || 0) + (e && e.cw || 0);
  if (!(raw > 0)) return 1;
  const per = (costTokens({ in: e.in || 0, out: e.out || 0, cr: e.cr || 0, cw: e.cw || 0 }) / raw);
  if (!(per > 0) || !(NORM_COST_PER_TOKEN > 0)) return 1;
  const f = per / NORM_COST_PER_TOKEN;
  return Number.isFinite(f) && f > 0 ? f : 1;
}
export function cacheHitOf(e) { return e.reqs > 0 ? e.hitReqs / e.reqs : null; }

export function cvOf(xs) {
  const v = xs.filter((x) => x != null && x > 0);
  if (v.length < 2) return null;
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  if (!(mean > 0)) return null;
  const varr = v.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (v.length - 1);
  return Math.sqrt(varr) / mean;
}

// 置信度不再设 5 次门槛：只要窗口里有一条请求，就可能已经唯一归属出一份
// 额度样本。这里只告诉页面「有没有请求」；误差大小由样本本身的来源表示。
export function confidenceOf({ reqs, hitReqs }) {
  const n = reqs || 0;
  const ok = n > 0;
  return {
    level: ok ? "good" : "poor",
    reqs: n, hitReqs: hitReqs || 0,
    min: 1,
    missing: ok ? 0 : 1,
  };
}


// Credits must use the tokens on those same requests, never average coverage.
export function creditTokensOf(e) {
  if (!(e?.credits > 0) || !(e.creditReqs > 0)) return null;
  if ([e.creditIn, e.creditOut, e.creditCr, e.creditCw].every(Number.isFinite))
    return { in: e.creditIn, out: e.creditOut, cr: e.creditCr, cw: e.creditCw, reqs: e.creditReqs };
  // Legacy hand-built/full-coverage cells are safe; partial legacy cells are not.
  if (e.creditReqs === e.reqs) return e;
  return null;
}

// 只保留能把额度和 token 同时、唯一归到一个模型的样本。
// 多模型当天只有总额时宁可跳过，不再按 token、倍率或请求数猜测分摊。
// exclude 是决策模型的 modelKey：它们不参与正常路由，也不该把「当天唯一模型」挤成多模型日。
export function attribute({ days, spend, inWindow, exclude }) {
  const per = new Map();
  const acc = (model) => {
    let a = per.get(model);
    if (!a) {
      a = { model, spend: 0, tokens: 0, costTokens: 0, reqs: 0, hitReqs: 0, exact: 0, oldest: null,
        // 归一参照下的同一份样本：in/out/cr/cw 累计，才折得出折算系数
        in: 0, out: 0, cr: 0, cw: 0,
        // 两条实测来源分开计：逐请求 credits 是精确账本，按天平均只在没有它时兜底。
        requestTokens: 0, requestSpend: 0, dailyTokens: 0, dailySpend: 0, dailyRatios: [],
        perUnit: null, perUnitBasis: null, sampleTokens: 0, sampleSpend: 0,
        pSpend: 0, pTokens: 0, pReqs: 0, pDays: 0, days: new Set() };
      per.set(model, a);
    }
    return a;
  };
  for (const [day, dayMap] of days) {
    if (!inWindow(day)) continue;
    const active = [];
    for (const [model, e] of dayMap) {
      if (!e || !((e.reqs || 0) > 0)) continue;
      if (exclude && exclude.has(modelKey(model))) continue;
      active.push([model, e]);
    }
    if (!active.length) continue;
    const daily = num(spend.get(day));
    // 当日全部请求只有一个模型时，每日总额才可唯一归属；多模型日忽略。
    const soleDaily = active.length === 1 && daily != null && daily > 0;
    for (const [model, e] of active) {
      const paired = creditTokensOf(e);
      if (!soleDaily && !paired) continue;
      // Request credits outrank a daily ledger, including partial coverage.
      const sample = paired || e;
      const amount = paired ? e.credits : daily;
      if (!(amount > 0) || !(rawTokens(sample) > 0)) continue;
      const a = acc(model);
      a.tokens += rawTokens(sample);
      a.costTokens += costTokens(sample);
      a.in += sample.in || 0; a.out += sample.out || 0; a.cr += sample.cr || 0; a.cw += sample.cw || 0;
      a.reqs += sample.reqs || 0;
      a.hitReqs += paired ? 0 : (e.hitReqs || 0);
      a.spend += amount;
      // 当日唯一模型可直接归属整份日消耗，视同实测；多模型完整逐请求账目同样是实测。
      a.exact += amount;
      if (paired) {
        a.requestTokens += rawTokens(sample);
        a.requestSpend += amount;
      } else {
        a.dailyTokens += rawTokens(sample);
        a.dailySpend += amount;
        a.dailyRatios.push(rawTokens(sample) / amount);
      }
      if (!a.oldest || day < a.oldest) a.oldest = day;
      a.days.add(day);
    }
  }
  for (const a of per.values()) {
    a.pSpend = a.spend;
    a.pTokens = a.tokens;
    a.pReqs = a.reqs;
    a.pDays = a.days.size;
    a.sampleDays = a.days.size;
    // 逐请求 credits 的旧口径（总 token / 总 credits）原样保留；没有它时，
    // 才用「每天 token / 当天额度消耗」的算术平均，避免大额日把平均值带偏。
    if (a.requestSpend > 0 && a.requestTokens > 0) {
      a.perUnit = a.requestTokens / a.requestSpend;
      a.perUnitBasis = "request";
      a.sampleTokens = a.requestTokens;
      a.sampleSpend = a.requestSpend;
    } else if (a.dailyRatios.length) {
      a.perUnit = a.dailyRatios.reduce((sum, v) => sum + v, 0) / a.dailyRatios.length;
      a.perUnitBasis = "daily";
      a.sampleTokens = a.dailyTokens;
      a.sampleSpend = a.dailySpend;
    }
    if (!(a.perUnit > 0) || !Number.isFinite(a.perUnit) || !(a.sampleTokens > 0) || !(a.sampleSpend > 0)) {
      a.perUnit = null;
      a.perUnitBasis = null;
    }
    // 归一系数按这份归属样本自己的混合比例算，页面不再显示原始混合比例
    a.norm = normalizeFactor(a);
    delete a.days;
  }
  return per;
}

// 与 attribute 共用唯一归因规则，禁止多模型日账分摊与缩放真实 credits。
export function attributeDaily({ days, spend, exclude }) {
  return attribute({ days, spend: spend || new Map(), inWindow: () => true, exclude });
}

// 倍率：有 rate 用 rate；没有就用价格推一个可比的数
export function rateOfModel(m) {
  const r = num(m?.rate);
  if (r != null && r > 0) return r;
  const c = m?.cost;
  if (c) {
    const out = num(c.output) ?? 0, inn = num(c.input) ?? 0;
    if (out > 0 || inn > 0) return out + inn * 0.25;
  }
  return 0;
}

// ---------------------------------------------------------------- 倍率折算
//
// 同一个额度池里供应商是按「倍率」扣同一份额度的：倍率高的模型每 1 额度
// 只换到更少的 token。所以「每额度 token × 倍率」在同一份额度里应当接近
// 一个常数 k，只要同行有一个模型实测出了换算率，其它缺数据的模型就能折出来：
//
//   每额度 token(B) = k ÷ 倍率(B)，k = 每额度 token(A) × 倍率(A)
//
// 基准只要能跟目标烧同一份额度就行，所以优先挑「同计费方式 + 同适用额度」
// 的：免费额度 / 套餐额度 / 按量付费是三种计价方式，套着折没有依据；
// 同理，挂在别的额度窗口上的模型也不该拿来当基准。两个条件都凑不齐时才放宽。
// 倍率为 0 的模型（供应商没标倍率）不参与，拿它当基准会凭空给出一份别人额度下的数字。
//
// 折算出来的是估算：k 在一行里并不总是严格相等（缓存命中多的模型每额度
// 跑得更多），所以页面上凡是这么算出来的都带 * 号，跟实测值区分开。

// 按倍率折算这个模型每 1 额度约耗多少 token。
// 返回 { perUnit, k, refs, from }；没有可用基准时返回 null（页面提供手动近似值选择）。
export function perUnitFromRate(models, own) {
  const rate = num(own?.rate);
  if (!(rate > 0)) return null;
  if (own?.type === "free") return null;   // 免费模型不消耗额度，本来就不需要换算率
  const others = (models || []).filter((m) => m && m !== own && m.id !== own?.id);
  const usable = others.filter((m) => num(m.perUnit) > 0 && num(m.rate) > 0 && m.type !== "free"
    && !["inferred", "manual", "approx", "shared"].includes(m.perUnitSource)
    && !(m.perUnitSource === "cached" && !["measured"].includes(m.perUnitCachedSource || "measured"))
    // 没有真实样本数字的 perUnit 不允许当基准，否则推算值会凭空传播。
    && num(m.perUnitSample?.tokens) > 0 && num(m.perUnitSample?.spend) > 0);
  // 计费方式、币种、真实额度池是硬边界，缺少同池基准时绝不放宽。
  const refs = usable.filter((m) => m.type === own?.type && m.scope === own?.scope
    && m.unit === own?.unit && m.quotaPool === own?.quotaPool
    && (m.perUnitEvidencePool == null || m.perUnitEvidencePool === own?.quotaPool));
  if (!refs.length) return null;
  // 多个基准时取中位数：单个模型的实测可能有偏差，一个离群值不该带偏整行。
  const ks = refs.map((m) => ({ m, k: num(m.perUnit) * num(m.rate) })).sort((a, b) => a.k - b.k);
  const mid = ks.length >> 1;
  const k = ks.length % 2 ? ks[mid].k : Math.sqrt(ks[mid - 1].k * ks[mid].k);
  const per = k / rate;
  if (!(per > 0) || !Number.isFinite(per)) return null;
  // 报告最靠近中位数的那个基准，页面的提示语才说得清是拿谁折的。
  const from = ks.reduce((best, x) => (Math.abs(Math.log(x.k / k)) < Math.abs(Math.log(best.k / k)) ? x : best), ks[mid]);
  // 基准自己的归一系数要带出去：折算出来的模型也得摆到同一参照上，
  // 否则这一列里「实测的」「折算的」各用一套口径，还是没法比。
  const sample = from.m.perUnitSample || {};
  return { perUnit: per, k, refs: refs.length, mix: num(from.m.perUnitMixFactor) || 1,
    from: { id: from.m.id, rate: num(from.m.rate), perUnit: num(from.m.perUnit),
      tokens: num(sample.tokens) || 0, spend: num(sample.spend) || 0,
      source: from.m.perUnitSource || "measured", cachedSource: from.m.perUnitCachedSource || null,
      at: num(from.m.perUnitCachedAt), historical: from.m.historical === true,
      unit: from.m.unit, type: from.m.type, scope: from.m.scope, quotaPool: from.m.quotaPool } };
}

// ---------------------------------------------------------------- 取样窗口
// 取样窗口默认就是全部可用日期；仍保留可选的 cap 参数给旧调用方，
// 但估算主流程不再传上限，避免「样本够了才估算」的旧行为。
export function requestWindow(ix, prefix, cap = Infinity) {
  // 兼容旧调用：只为单个 prefix 汇总每天的请求数
  const byDay = new Map();
  for (const [day, dm] of Object.entries(ix.days || {})) {
    let n = 0;
    for (const k in dm) if (k.startsWith(prefix)) n += dm[k].reqs || 0;
    if (n > 0) byDay.set(day, n);
  }
  return requestWindowFrom({ reqsByDay: byDay }, cap);
}

export function requestWindowFrom(p, cap = Infinity) {
  const days = [...p.reqsByDay.keys()].filter((d) => (p.reqsByDay.get(d) || 0) > 0).sort().reverse();
  const picked = new Set();
  let reqs = 0;
  for (const day of days) {
    picked.add(day);
    reqs += p.reqsByDay.get(day) || 0;
    if (reqs > cap) break;
  }
  const arr = [...picked].sort();
  return { days: picked, reqs, fromDay: arr[0] || null, toDay: arr[arr.length - 1] || null };
}

// 把 ix.days 按「供应商|账号|」聚合一次。旧实现对每一行都扫一遍全部天 × 全部键，
// 行数一多就是几百万次字符串前缀比较；这里先归一次，后面每行只遍历自己的数据。
// 账号键对不上时的兜底：把同一供应商的所有账号合成一份。
// magpie 的 usage.jsonl 里 providerAccount 常写成 "API key …7rTp" 这种，
// 而 plugin-providers 的 accountId 是 "agentrouter"，精确前缀永远匹配不到，
// 于是整行 0 样本、全是「样本不足」。合成后至少能给出请求数、token 和推算值。
export const PROVIDER_PREFIX = "\u0000all|";

function addCellInto(target, e) {
  target.in += e.in || 0; target.out += e.out || 0; target.cr += e.cr || 0; target.cw += e.cw || 0;
  target.reqs += e.reqs || 0; target.hitReqs += e.hitReqs || 0;
  target.credits += e.credits || 0; target.creditReqs += e.creditReqs || 0;
  const paired = creditTokensOf(e);
  if (paired) {
    target.creditIn += paired.in || 0; target.creditOut += paired.out || 0;
    target.creditCr += paired.cr || 0; target.creditCw += paired.cw || 0;
  }
  target.ms += e.ms || 0; target.msN += e.msN || 0;
  target.ttft += e.ttft || 0; target.ttftN += e.ttftN || 0;
  if ((e.last || 0) > target.last) target.last = e.last || 0;
  return target;
}

export function buildPrefixIndex(ix) {
  const out = new Map();
  for (const [day, dm] of Object.entries(ix && ix.days ? ix.days : {})) {
    for (const [key, e] of Object.entries(dm)) {
      const i = key.indexOf("|");
      if (i < 0) continue;
      const j = key.indexOf("|", i + 1);
      if (j < 0) continue;
      const prefix = key.slice(0, j + 1);
      const pid = key.slice(0, i);
      const model = key.slice(j + 1);
      for (const target of [prefix, pid + "|" + PROVIDER_PREFIX]) {
        let p = out.get(target);
        if (!p) { p = { days: new Map(), reqsByDay: new Map(), last: 0 }; out.set(target, p); }
        let dm2 = p.days.get(day);
        if (!dm2) { dm2 = new Map(); p.days.set(day, dm2); }
        dm2.set(model, addCellInto(dm2.get(model) || cell(), e));
        p.reqsByDay.set(day, (p.reqsByDay.get(day) || 0) + (e.reqs || 0));
        if (e.last > p.last) p.last = e.last;
      }
    }
  }
  return out;
}

// 窗口内每个模型的真实用量（不看能不能归因额度）：请求数、token、缓存命中。
// 「消耗 token」「样本数」只依赖这些数字，不该因为额度分摊不出来就全空。
// usage.jsonl 的 served 名和插件里的模型 id 常不一样：
//   "deepseek/deepseek-v4.1-flash-1017" vs "deepseek-v4.1-flash-1017"，
//   "kimi-k3.1-pro" vs "kimi-k3-1-pro"（点/横线混用）。
// 归一后统一比较，否则每个模型都查不到自己的用量，整表又是 0。
export function modelKey(s) {
  return String(s || "").toLowerCase().replace(/^.*\//, "").replace(/[._]/g, "-").replace(/-+/g, "-").trim();
}

// 极小美元余额乘每单位 token 可能不足 1。四舍五入到整数会把可用续航
// 误报成 0；保留 6 位有效数字，让表与路由都能区分「未知」和「有但很少」。
function enduranceTokens(v, perUnit) {
  if (perUnit == null || v == null || !Number.isFinite(v) || !(perUnit > 0)) return null;
  // 余额真的是 0 时续航就是 0，不能和「算不出来」共用 null。
  if (v === 0) return 0;
  if (!(v > 0)) return null;
  const value = v * perUnit;
  return Number.isFinite(value) ? Number(value.toPrecision(6)) : null;
}

export function usageInWindow({ days, inWindow }) {
  const per = new Map();
  for (const [day, dayMap] of days) {
    if (!inWindow(day)) continue;
    for (const [rawModel, e] of dayMap) {
      if (!e || !((e.reqs || 0) > 0)) continue;
      const model = modelKey(rawModel);
      let a = per.get(model);
      if (!a) { a = { model, tokens: 0, costTokens: 0, in: 0, out: 0, cr: 0, cw: 0, reqs: 0, hitReqs: 0, credits: 0, creditReqs: 0, creditIn: 0, creditOut: 0, creditCr: 0, creditCw: 0, oldest: null }; per.set(model, a); }
      if (!a.raw) a.raw = rawModel;
      a.in += e.in || 0; a.out += e.out || 0; a.cr += e.cr || 0; a.cw += e.cw || 0;
      a.tokens += rawTokens(e);
      a.costTokens += costTokens(e);
      a.reqs += e.reqs || 0;
      a.hitReqs += e.hitReqs || 0;
      a.credits += e.credits || 0;
      a.creditReqs += e.creditReqs || 0;
      const paired = creditTokensOf(e);
      if (paired) { a.creditIn += paired.in; a.creditOut += paired.out; a.creditCr += paired.cr; a.creditCw += paired.cw; }
      if (!a.oldest || day < a.oldest) a.oldest = day;
    }
  }
  return per;
}

// ---------------------------------------------------------------- 消耗类型
export const TYPE_NAMES = { free: "免费", freePlan: "免费套餐额度", plan: "订阅套餐额度", paid: "按量付费" };

export function detectType({ model, windows, planName, hasSpend, accountType }) {
  const rate = num(model?.rate) ?? 0;
  const cost = model?.cost;
  const priced = cost && ((num(cost.input) ?? 0) > 0 || (num(cost.output) ?? 0) > 0);
  if (model?.free === true) return "free";
  const quota = windows.some((w) => w.kind !== "balance" && (w.total != null || w.left > 0));
  const bal = windows.some((w) => w.kind === "balance");
  const freePlan = /free|免费|trial|试?用|体验/i.test(planName || "");
  const subscription = String(accountType || "").toLowerCase() === "oauth";
  if (quota) return freePlan ? "freePlan" : "plan";
  if (subscription) return freePlan ? "freePlan" : "plan";
  if (bal) return "paid";
  if (rate <= 0 && !priced && !hasSpend) return "free";
  return "paid";
}


// ---------------------------------------------------------------- 聚合
const r6 = (v) => (v == null ? null : Math.round(v * 1e6) / 1e6);

// quotas.json 的键是 "provider/account"，账号常被 magpie 写成小写
// （重定向的 accountId 是 "Pu-…" 这种大写开头，键里却是小写）。
// 先精确匹配，再退回大小写不敏感。
export function findQuota(quota, provider, account, hint) {
  if (!quota) return null;
  // 一个供应商可能有多个账号条目（同一个账号换过 key、旧的额度说明还在）。
  // 选择顺序：真有额度窗口 > 账号对得上（accountId / key 尾号）> 最近读到的。
  // 以前只取第一条「有额度」的条目，于是 agentrouter 这种换了 key 的供应商
  // 会一直显示上一条 key 的旧余额（$125 而不是 $608.70）。
  const usable = (e) => Array.isArray(e?.quota?.windows) && e.quota.windows.some((w) => {
    if (!w) return false;
    if (!w.text && (w.limit != null || w.amount != null || w.balance != null)) return true;
    return !!scalarOf(w.display);
  });
  const timeOf = (e) => {
    const q = e?.quota || {};
    let t = Date.parse(q.readAt || q.at || q.updatedAt || "");
    if (!isFinite(t)) {
      t = 0;
      for (const w of Array.isArray(q.windows) ? q.windows : []) {
        const a = Date.parse(w?.at || w?.resetsAt || "");
        if (isFinite(a) && a > t) t = a;
      }
    }
    return isFinite(t) ? t : 0;
  };
  const want = (provider + "/" + account).toLowerCase();
  const acc = (text(account) || "").toLowerCase();
  const tail = (text(hint) || "").toLowerCase();
  const cands = [];
  for (const [k, e] of Object.entries(quota)) {
    const kl = k.toLowerCase();
    if (kl === want) cands.push({ k, e, exact: true });
    else if (kl.startsWith((provider + "/").toLowerCase())) cands.push({ k, e, exact: false });
  }
  if (!cands.length) return null;
  // 额度完整程度和刷新时间只在同一账号内比较。不能因另一个账号有
  // windows，就覆盖本账号的空/过期读数；无身份匹配时宁可未知。
  const owned = cands.filter((c) => {
    const rest = c.k.slice(c.k.indexOf("/") + 1).toLowerCase();
    return c.exact || (tail && rest.includes(tail));
  });
  const eligible = owned.length ? owned : (!acc && !tail && cands.length === 1 ? cands : []);
  // 账号匹配：accountId 全等 > key 尾号（hint）命中 > 账号名包含
  const score = (c) => {
    const rest = c.k.slice(c.k.indexOf("/") + 1).toLowerCase();
    let s = c.exact ? 10 : 0;
    if (acc) {
      if (rest === acc) s += 6;
      else if (rest.includes(acc)) s += 3;
    }
    if (tail && rest.includes(tail)) s += 4;
    return s;
  };
  const better = (a, b) => {
    if (!b) return true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
  };
  let best = null, bestKey = null;
  for (const c of eligible) {
    const key = [score(c), usable(c.e) ? 1 : 0, timeOf(c.e)];
    if (better(key, bestKey)) { best = c.e; bestKey = key; }
  }
  return best;
}

// 名字像「总计」的窗口 = 汇总行
const AGG_NAME = /总|合计|总计|累计|Total|Overall|All\b|合并/i;

// 从 balance 字符串里取「还剩多少 + 单位」： "8365.45 墨点 · 1 个可用包"
export function parseBalance(s) {
  const v = text(s);
  if (!v) return null;
  // 余额可以是数字后带单位，也可以是 ¥4.64 / $1.20 等货币前缀。
  const m = v.match(/^\s*(?:(US\$|USD|CNY|RMB|[¥￥$€£])\s*)?([+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+))\s*(.*)$/i);
  if (!m) return null;
  const n = num(Number(m[2].replace(/,/g, "")));
  if (n == null) return null;
  const prefix = String(m[1] || "");
  const currency = /^(?:[¥￥]|CNY|RMB)$/i.test(prefix) ? "CNY" : /^(?:\$|US\$|USD)$/i.test(prefix) ? "USD" : prefix;
  const rest = text(m[3].replace(/[·].*$/, "").trim()) || currency;
  return { left: n, unit: rest };
}

// providers.json 里一个模型可能只是字符串；没有 plugin-providers 条目时，
// 这里补出最小模型元数据。只过滤「输出只有图像/视频/语音」或 id 明显是
// 图像/视频/绘图/TTS/嵌入模型；带 vision 输入的通用文本模型不丢。
const NON_LLM_ID = /(^|[-_\/.])(image|images|video|videos|draw|drawing|dall-?e|imagen|lyria|veo|sora|flux|tts|text-to-speech|embedding|embeddings|embed|whisper|asr|speech)([-_\/.]|$)/i;
function modalityList(v) {
  if (Array.isArray(v)) return v.map(text).filter(Boolean);
  const s = text(v);
  return s ? [s] : [];
}
export function nonLlmModel(m) {
  if (!m) return true;
  const outs = [
    ...modalityList(m.outputModalities), ...modalityList(m.modalities?.output),
    ...modalityList(m.output), ...modalityList(m.modality?.output),
  ].map((x) => String(x).toLowerCase());
  if (outs.length && !outs.some((x) => x.includes("text"))) return true;
  const id = String(m.id || m.apiId || m.name || "");
  return NON_LLM_ID.test(id) || String(m.type || "").toLowerCase() === "embedding";
}

// 决策模型（System One 的分类器）不承接正常对话，也不可能被正常路由。
// magpie 里 decide 有两种写法：插件供应商是 true，providers.json 里是 decide
// 服务的地址（例如 https://opencode.ai/zen/v1），所以「有值」就算。
export function decisionProvider(pp, pj) {
  return !!(pp && pp.decide) || !!(pj && pj.decide);
}
// 模型侧的判据比供应商侧宽一点：jev / clef 这类 ID 或名字里带 decision 的，
// 本身就是 System One 的模型，哪怕供应商没打标记也不该被当成正规模型路由。
const DECIDE_ID = /(^|[^a-z0-9])(jev|clef)([-_.0-9]|$)/i;
const DECIDE_WORDS = /decision|决策|分类器/i;
export function decisionModel(pp, pj, m) {
  if (!m) return false;
  if (m.decides === true) return true;
  const id = String(m.id || m.apiId || "");
  const name = String(m.name || "");
  if (DECIDE_ID.test(id) || DECIDE_ID.test(name)) return true;
  if (DECIDE_WORDS.test(name) && (decisionProvider(pp, pj) || DECIDE_WORDS.test(id))) return true;
  return false;
}

// 样本、缓存、倍率折算都没有时，后台按这一档近似值继续算续航；
// 页面上仍然显示「请选择近似值」，不会把默认档当成用户的选择。
export const APPROX_DEFAULT = 30_000;
// 估算缓存条目的有效期：超过这个天数就不再沿用旧样本。
export const ESTIMATE_TTL_DAYS = 30;
function modelFromProvider(m) {
  if (typeof m === "string") return { id: m, apiId: m, name: m };
  const id = text(m?.id) || text(m?.name) || "";
  return { ...(m || {}), id, apiId: text(m?.apiId) || id, name: text(m?.name) || id };
}
function syntheticAccounts(pid, ctx) {
  const weight = new Map();
  const add = (a, w) => { const v = text(a); if (v) weight.set(v, (weight.get(v) || 0) + w); };
  for (const [k, e] of Object.entries(ctx.quota || {})) {
    if (!String(k).toLowerCase().startsWith(String(pid).toLowerCase() + "/")) continue;
    add(k.slice(pid.length + 1), 1);
  }
  for (const k of Object.keys(ctx.creditsDaily || {})) {
    const p = k.split("|");
    if (p[0] === pid && p[1]) add(p[1], 3);
  }
  for (const [key, pv] of ctx.prefixIndex || []) {
    if (!String(key).startsWith(pid + "|") || key === pid + "|" + PROVIDER_PREFIX) continue;
    const rest = key.slice(pid.length + 1);
    const a = rest.slice(0, rest.indexOf("|"));
    add(a, 2 + ((pv?.reqsByDay?.size || 0) > 0 ? 1 : 0));
  }
  if (!weight.size) return [];
  // 返回全部账号，不再只挑权重最高的那一个：多账号供应商如果只出一行，
  // 其它账号的额度在界面上就彻底消失了（「额度不可能是未知的」）。
  return [...weight.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([account]) => account);
}

// 反方向读数：总量不变，剩余和已用互换。
function swapReading(w, key) {
  const total = num(w?.total);
  const value = num(w?.[key]);
  if (total == null || !(total > 0) || value == null) return null;
  return total - value;
}

function quotaChoice(w, i) {
  return {
    id: "w" + (Number.isInteger(w.sourceIndex) ? w.sourceIndex : i),
    name: w.name || "",
    left: w.left, total: w.total, used: w.used,
    unit: w.unit, at: w.at, kind: w.kind,
    display: w.display || "",
    events: Array.isArray(w.events) ? w.events : [],
    expiryAmount: w.expiryAmount ?? null, expiryRemaining: w.expiryRemaining === true,
    expirySource: w.expirySource || null, expiryBasis: w.expiryBasis || "unknown",
    expiryLabel: w.labelRaw || w.display || "",
    expiryAmountRaw: w.amountRaw || null, expiryTimeRaw: w.timeRaw || null,
    isAgg: AGG_NAME.test(w.name || ""),
    hasLimit: w.total != null && w.total > 0,
    models: Array.isArray(w.models) ? w.models : null,
    notModels: Array.isArray(w.notModels) ? w.notModels : null,
    // 额度分三类：名字写了「专属/限定」或只给某几个模型用 = 专属；
    // 名字写了「通用/共享」= 通用；带明确到期/重置时间的窗口 = 限时；其余 = 通用。
    // 名字优先于 models：SenseNova 的「通用积分池」也会列出 11 个模型，
    // 但它其实是通用额度，不能当成专属。
    scope: (Array.isArray(w.models) && w.models.length) || w.exclusive || /专属|限定|exclusive/i.test(w.name || "") ? "limited"
      : /通用|共享|general|shared/i.test(w.name || "") ? "general"
      // 普通账号主额度带重置时间仍是通用额度；只有供应商明确宣称限时/到期包
      // 或 runsOutAt 指向损失数量时，才归入「限时额度」候选。
      : w.expirySource === "structured" && w.expiryAmount != null ? "timed" : "general",
    // magpie 有时按倍率推算出一个「(est.)」 token 窗口，它不是真额度，
    // 除非没有别的候选，否则不拿它当总额度。
    isEst: /\(est\.?\)|估算|预计/i.test(w.name || ""),
    // ── 等额模糊比例（200 / 200）与方向反转 ──────────────────
    // 页面需要认出「这条额度的方向是猜的」，并能把它翻过来看。
    ratioAmbiguous: w.ratioAmbiguous === true || !!w.ambiguousRatio,
    ambiguousRatio: w.ambiguousRatio || null,
    ratioRaw: w.ambiguousRatio?.raw || null,
    ratioEqual: w.ambiguousRatio ? w.ambiguousRatio.equal !== false : false,
    ratioDefaultBasis: w.ambiguousRatio?.defaultBasis || null,
    // 反过来读会得到什么（total 不变，left/used 互换）。
    swapLeft: swapReading(w, "left"),
    swapUsed: swapReading(w, "used"),
    flipAvailable: w.flipAvailable === true || !!(w.quotaFlip && w.quotaFlip.available),
    flipActive: w.flipActive === true || !!(w.quotaFlip && w.quotaFlip.active),
    flipReversed: !!(w.quotaFlip && w.quotaFlip.reversed),
    flipReason: w.flipReason || (w.quotaFlip && w.quotaFlip.reason) || null,
    quotaFlip: w.quotaFlip || null,
  };
}

// 一个账号的全部额度窗口 → 可选清单（R12）。
//   * 5h / 7day 是限速窗口，不算「总额度」
//   * 名字像「Total/合计」的优先
//   * 否则取总量最大的那个
// 用户可以在页面上换成别的窗口。
export function quotaChoices(windows, balanceStr) {
  // 正常情况：5h / 7day 是限速窗口，不算「总剩余额度」。
  // 但有些供应商只有这两种窗口 —— 那它们就是额度本身。重置窗口仍会进入
  // eventChoices，用于「最快过期」和限时额度选择，只是不参与总余额默认挑选。
  let mains = windows.filter((w) => w.kind !== "5h" && w.kind !== "7d");
  if (!mains.length) mains = windows.slice();
  const out = mains.map(quotaChoice);
  const bal = parseBalance(balanceStr);
  if (bal && bal.left >= 0) {
    out.push({
      id: "balance", name: "余额", left: bal.left, total: bal.left, used: null,
      unit: translateUnit(bal.unit) || bal.unit || "", at: null, kind: "balance",
      display: balanceStr, events: [], expiryAmount: null, expiryRemaining: false,
      expirySource: null, expiryBasis: "unknown", expiryLabel: balanceStr,
      isAgg: false, hasLimit: false, models: null, scope: "general", isEst: false,
    });
  }
  return out;
}

// 自动选一个「总剩余额度」（R12）。
//
// 规则（用户指定）：
//   1. 真实剩余 left 最大优先 —— 标称 total 再大、名字再「通用」，都抢不走
//      剩余更多的额度。
//   2. 估算候选（名字带 (est.)）只是没有真实候选时的占位。
//   3. 已耗尽（left<=0）的候选只在整池都耗尽时才用。
//   4. 同 left 再按「通用 > 汇总行 > 总量大 > id」稳定兜底，保证同样输入永远
//      选同一条（刷新/缓存前后不会来回跳）。
export function pickQuota(choices) {
  const list = Array.isArray(choices) ? choices.filter(Boolean) : [];
  if (!list.length) return null;
  const real = list.filter((c) => !c.isEst);
  const pool = real.length ? real : list;
  const live = pool.filter((c) => (num(c.left) ?? 0) > 0);
  const use = live.length ? live : pool;
  // 排序键：left 降序 > 通用 > 汇总行 > total 降序 > id 升序。
  const rank = (c) => [
    num(c.left) ?? 0,
    c.scope === "general" ? 1 : 0,
    c.isAgg ? 1 : 0,
    num(c.total) ?? 0,
  ];
  const better = (a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] > rb[i];
    return String(a.id || "") < String(b.id || "");
  };
  let best = use[0];
  for (let i = 1; i < use.length; i++) if (better(use[i], best)) best = use[i];
  return best;
}

// 同名窗口去重（availability 里常有重复的「可用积分/充值积分」）。
// 到期/重置时间也算身份的一部分：两条同名、剩余也相同的窗口如果事件时间不同，
// 它们是两份真额度，丢掉后一条会把更早的到期时间一起丢掉。
function dedupeChoices(cs) {
  const seen = new Set();
  const out = [];
  for (const c of cs) {
    const k = [c.name, c.left, c.total, c.at, c.kind].join("|");
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

export function buildRows(ctx) {
  const { nowMs, today, quota, quotaHistory, creditsDaily, ix, providersJson, pluginProvidersById, prefixIndex } = ctx;
  const rows = [];
  // 两个开关都由宿主传入。magpieQuotaRead=false 时完全跳过 usage/credits 归因，
  // perUnit 只剩 manual/approx；此时 perUnitSample 必须为空，页面才不会把它当样本。
  const magpieRead = ctx.magpieQuotaRead !== false;
  const irRecord = magpieRead && ctx.irQuotaRecord === true;
  const irMonths = num(ctx.irQuotaRecordMonths) > 0 ? num(ctx.irQuotaRecordMonths) : 3;
  const irCutoff = nowMs - irMonths * 30 * DAY_MS;

  for (const pj of providersJson?.providers || []) {
    // 关闭或隐藏的供应商一律不读、不算、不显示（R13）。
    if (!isProviderEnabled(pj, providersJson, [...pluginProvidersById.values()])) continue;
    // 纯用量供应商：magpie 里只统计用量、没有启用任何可路由模型。
    // 不读、不算、不显示，也不参与路由池与列表。
    if (pj.noModels === true) continue;
    // providers.json 的启用 ID 才是路由身份，目录 ID 只提供元数据。
    const baseId = String(pj.id || "").replace(/-plugin$/, "");
    const catalog = providerCatalog(pj, [...pluginProvidersById.values()]);
    let pp = catalog ? { ...catalog, id: pj.id } : null;
    if (pp && catalog.id !== pj.id) {
      const missing = (pj.models || []).map(modelFromProvider).filter(m => !pp.models?.some(raw => raw.id === m.id || raw.apiId === m.id));
      pp.models = [...(pp.models || []), ...missing];
    }
    let synthetic = false;
    // 所有已启用供应商都要有一行：没有 plugin-providers 条目时，用
    // providers.json 自己合成最小元数据和一个账号，不静默丢整家。
    if (!pp) {
      const models = (pj.models || []).map(modelFromProvider).filter((m) => !nonLlmModel(m) && !decisionModel(pp, pj, m));
      if (!models.length) continue;
      const accIds = syntheticAccounts(pj.id, ctx);
      // 显示名按「当前 ID → 去掉 -plugin 后的新 ID → providers.json → ID」取，
      // 绝不把内部插件 ID 直接摊到界面上。
      const live = pluginProvidersById.get(pj.id) || pluginProvidersById.get(baseId);
      const name = String(live?.name || "").trim() || String(pj.name || "").trim() || pj.id;
      pp = {
        id: pj.id,
        name,
        accounts: (accIds.length ? accIds : [""]).map((a) => ({ accountId: a, key: a || pj.id })),
        models,
      };
      synthetic = true;
    }
    // R13：只看已启用的模型
    const catalogModels = pp.models || [];
    const picked = synthetic ? new Set(catalogModels.map((m) => m.id)) : new Set((pj.models || []).map((raw) => {
      const id = typeof raw === "string" ? raw : raw?.id;
      const match = catalogModels.find((m) => m.id === id) || catalogModels.find((m) => m.apiId === id);
      return match?.id;
    }).filter(Boolean));
    if (!picked.size) continue;
    const models = catalogModels.filter((m) => picked.has(m.id) && !nonLlmModel(m) && !decisionModel(pp, pj, m));
    if (!models.length) continue;

    const rateLookup = new Map();
    for (const m of models) { rateLookup.set(m.id, rateOfModel(m)); if (m.apiId) rateLookup.set(m.apiId, rateOfModel(m)); }
    const rateFor = (mid) => rateLookup.get(mid) ?? 0;

    const accounts = (pp.accounts && pp.accounts.length) ? pp.accounts : [{ accountId: pp.id, key: pp.id }];
    for (const acct of accounts) {
      if (acct.off === true) continue;
      const rawId = acct.accountId || "";
      const configuredIds = Object.keys(pj.accountModels || {});
      const exactId = configuredIds.find((id) => id.toLowerCase() === rawId.toLowerCase());
      const hintedIds = acct.hint ? configuredIds.filter((id) => id.toLowerCase().includes(String(acct.hint).toLowerCase())) : [];
      // key提示只在有效配置中唯一对应时建立别名；不按账号顺序或余额猜测。
      const accId = exactId || (hintedIds.length === 1 ? hintedIds[0] : rawId);
      const entry = findQuota(quota, pp.id, accId, acct.hint || acct.key || "");
      const windows = windowsOf(entry, nowMs, {
        providerId: pp.id, accountId: accId, quotaFlips: ctx.quotaFlips,
      });
      const balanceStr = entry?.quota?.balance || null;
      // 取样窗口 = 索引里这个账号的全部日期（索引本身只保留 180 天）。
      // 只接受同账号（兼容大小写）；账号名无法对应时不借其它账号的样本。
      const prefix = pp.id + "|" + accId + "|";
      const exactPv = prefixIndex.get(prefix) || [...prefixIndex.entries()].find(([key]) => key.toLowerCase() === prefix.toLowerCase())?.[1] || null;
      // 关闭 magpie 额度读取时连请求索引都不消费：沿用空 pv，后续 usage/归因自然为 0。
      const pv = magpieRead ? (exactPv || { days: new Map(), reqsByDay: new Map(), last: 0 })
        : { days: new Map(), reqsByDay: new Map(), last: 0 };
      const win = requestWindowFrom(pv);

      const choices = dedupeChoices(quotaChoices(windows, balanceStr));
      // 「最快过期」和限时额度选择必须覆盖 5h/7d 等重置窗口；它们只是不参与
      // 总余额的默认挑选，并不等于没有到期/重置信息。
      // 这里不再要求 left>0：额度为 0 的窗口也可能带着「还有 N 会到期」的明确
      // 事件；能不能报由 resolveExpiringLeft/liveExpiry 决定。也不做同名去重，
      // 每个窗口只有自己的 sourceIndex，少一条就可能漏掉更早的到期时间。
      const eventWindows = windows.filter((w) => w.at != null && (w.events || []).length);
      const eventChoices = eventWindows.map(quotaChoice);
      // 用户在页面上手动指定过就照办，否则自动判断（R12）
      const lockedId = ctx.quotaPicks?.[pp.id + "|" + accId] || null;
      const locked = lockedId ? choices.find((c) => c.id === lockedId) || null : null;
      const pickedChoice = locked || pickQuota(choices);

      // 消耗记录：这一行只有一种货币。
      // spendOf 给的是绝对金额；spendFromHistory 给的是「哪天动过」的百分比点数，
      // 只在完全没有金额来源时用来兜底（见下面的 moneyOk）。
      const moneySeries = spendOf(creditsDaily, pp.id, accId);
      const spendMap = mergeSpend(moneySeries, spendFromHistory(quotaHistory, pp.id, accId));
      const seriesName = (name) => String(name || "").split(" · ")[0].trim().toLowerCase();
      const seriesFor = (choice) => {
        if (!choice) return new Map();
        const norm = (x) => String(x || "").trim().toLowerCase();
        const candidates = [choice.name, choice.unit].filter(Boolean).map(seriesName);
        // 只接受窗口名/币种匹配；不再挑“窗口内金额最大”的另一份额度。
        // 「· 剩 N / 到期」碎片已在 spendOf 归并到正式窗口名。
        for (const [key, value] of moneySeries) {
          if (candidates.includes(seriesName(key)) && value?.size) return value;
        }
        // 同单位的不同窗口可能是汇总/子包，绝不能按「金额最大」冒认。唯一
        // 例外是整个账号只有一份货币账本：此时总消耗虽不专属于某个子窗口，
        // 但可以用于换算该供应商每单位 token 的单价；到期扣减仍只用同窗口账本。
        if (moneySeries.size === 1) {
          const [name, series] = [...moneySeries.entries()][0];
          // 唯一账本也不能把 USD/CNY 等明确币种互换；未知窗口名只在
          // 非货币计量的同账号额度里保留旧兼容行为。
          const label = seriesName(name);
          const unit = seriesName(choice.unit);
          const currency = /^(usd|cny|eur|gbp|jpy|rmb)$/;
          if (!currency.test(label) && !currency.test(unit)) return series;
        }
        return new Map();
      };
      const spend = seriesFor(pickedChoice);

      const inWin = (day) => win.days.has(day);

      // 窗口内的真实用量（与额度归因无关）。「消耗 token」「样本数」用它。
      const usage = usageInWindow({ days: pv.days, inWindow: inWin });
      // 决策模型的请求不进入这个账号的样本：它们不参与正常路由，
      // 也不该把「当天只有一个模型」挤成多模型日，让整天的账都学不出来。
      const decisionKeys = new Set();
      for (const m of pp.models || []) {
        if (!decisionModel(pp, pj, m)) continue;
        for (const n of [m.id, m.apiId, m.name]) if (n) decisionKeys.add(modelKey(n));
      }
      for (const key of [...usage.keys()]) if (decisionKeys.has(modelKey(key))) usage.delete(key);

      // 换算率的分子分母都取同一个窗口：窗口内 token ÷ 窗口内额度消耗。
      // 金额只在窗口内真的记账时才算数；没有就不编（R13），宁可留白。
      let winSpend = 0;
      for (const day of win.days) {
        const v = num(spend.get(day));
        if (v != null && v > 0) winSpend += v;
      }
      let winCostTokens = 0;
      for (const u of usage.values()) winCostTokens += u.costTokens || 0;

      // 只有拿到绝对金额才归因。百分比点数不是钱，拿它算每单位 token 会得出假数字。
      const moneyOk = moneySeries.size > 0;
      // 没有逐日金额时，用「供应商自己报的已用总量」按各模型的计价 token 份额分摊，
      // 这样至少能给出换算率，而且总量和供应商对得上。
      const attr = attribute({
        days: pv.days,
        spend: moneyOk ? spend : new Map(), inWindow: inWin, exclude: decisionKeys,
      });
      // 已选窗口的每日账本覆盖索引里的全部日期；逐请求扣费 > 单模型日，
      // 多模型日不按成本占比分摊。
      const dailyAttr = attributeDaily({ days: pv.days, spend: moneyOk ? spend : new Map(), exclude: decisionKeys });
      // 倍率基准也不限最近 100 次：已关闭但仍在目录中的模型可能只在更早日期扣费。
      const historyAttr = attribute({ days: pv.days, spend: moneyOk ? spend : new Map(), inWindow: () => true, exclude: decisionKeys });
      // Independently observed quota intervals supplement (never overwrite) request credits.
      const learned = new Map();
      for (const s of (magpieRead ? ctx.quotaLearningSamples : null) || []) {
        if (s.provider !== pp.id || s.account !== accId || s.unit !== (pickedChoice?.unit || windows.find(w => w.unit)?.unit || "额度")
          || s.window !== pickedChoice?.name || (s.pool && s.pool !== pickedChoice?.id) || !(s.tokens > 0) || !(s.credits > 0)
          || !(s.at <= nowMs) || nowMs - s.at > STALE_DAYS * DAY_MS) continue;
        const a = learned.get(s.model) || { model: s.model, tokens: 0, spend: 0, reqs: 0,
          in: 0, out: 0, cr: 0, cw: 0, exact: 0, sampleDays: 0, pSpend: 0, pTokens: 0, pReqs: 0, pDays: 0 };
        a.tokens += s.tokens; a.spend += s.credits; a.exact += s.credits; a.reqs += s.reqs || 0;
        for (const field of ["in", "out", "cr", "cw"]) a[field] += s[field] || 0;
        a.sampleDays++; a.pSpend = a.spend; a.pTokens = a.tokens; a.pReqs = a.reqs; a.pDays = a.sampleDays;
        // 区间学习给的是多次独立观察；沿用旧的「总量比」作为这份来源的 perUnit。
        a.perUnit = a.tokens / a.spend;
        a.perUnitBasis = "interval";
        a.sampleTokens = a.tokens; a.sampleSpend = a.spend;
        a.norm = normalizeFactor(a); learned.set(s.model, a);
      }
      for (const [model, a] of learned) {
        if (![...historyAttr.values()].some(v => modelKey(v.model) === modelKey(model))) historyAttr.set(model, a);
        if (![...attr.values()].some(v => modelKey(v.model) === modelKey(model))) attr.set(model, a);
      }
      for (const [model, a] of dailyAttr) {
        if (![...historyAttr.values()].some((v) => modelKey(v.model) === modelKey(model))) historyAttr.set(model, a);
      }
      for (const [model, a] of dailyAttr) {
        const key = modelKey(model);
        const existing = attr.get(model) || attr.get(key) || ([...attr.entries()].find(([candidate]) => modelKey(candidate) === key)?.[1] || null);
        if (!existing || existing.pSpend <= 0 || existing.pTokens <= 0) {
          // 日账样本和请求归因现在使用同一批日期；这里只补请求侧没有的模型。
          attr.set(key, { ...a, pSpend: a.spend, pTokens: a.tokens, pReqs: a.reqs, pDays: a.sampleDays || 1 });
        }
      }

      const unit = pickedChoice?.unit || (windows.find((w) => w.unit)?.unit ?? "") || "";
      const unitLabel = unit || "额度";

      // 先为每份窗口计算真实到期剩额。严格使用同窗口的 credits-daily 扣减原始包量，
      // 不用其他窗口或其他币种的消耗猜测；找不到明确到期量时才回退到该窗口剩余。
      const strictTodaySpend = (choice) => {
        const series = seriesFor(choice);
        if (!series || !series.size) return { todaySpend: null, spendReliable: false };
        return { todaySpend: num(series.get(today)) ?? 0, spendReliable: true };
      };
      for (const choice of [...choices, ...eventChoices]) choice.expiringLeft = resolveExpiringLeft(choice, strictTodaySpend(choice));
      const expiryOrder = (a2, b2) => (a2.at - b2.at) || ((a2.isAgg ? 1 : 0) - (b2.isAgg ? 1 : 0)) || ((a2.expiringLeft || Infinity) - (b2.expiringLeft || Infinity)) || a2.id.localeCompare(b2.id);
      const liveExpiry = (c) => c && c.at != null && c.at > nowMs - AT_STEP && c.expiringLeft > 0;
      // 账号行的「最快过期」只报非专属额度：模型专属额度（例如 workbuddy 的
      // deepseek-v4.1-flash token 窗口）只属于那个模型，写到账号行会让人以为
      // 整个账号 2 小时后到期（用户实测反馈）。专属额度的最快过期放在模型行。
      const expiryChoices = new Map([...eventChoices, ...choices].map((c) => [c.id, c]));
      const expiring = [...expiryChoices.values()].filter((c) => liveExpiry(c) && c.scope !== "limited").sort(expiryOrder);
      const expSoon = expiring[0] || null;
      // 工具提示明确报出的到期剩额不再按总剩余裁切（例如 Raccoon 的 86）。
      const expiringLeft = expSoon ? expSoon.expiringLeft : null;
      // 「最快过期/重置」的完整候选：全部额度、全部未来事件里最早的那条，
      // 包括 5h / 7d 这类重置窗口。页面重算时用同一份列表，才不会漏掉它们。
      const expiryCandidates = [...expiryChoices.values()]
        .filter((c) => c.at != null)
        .sort(expiryOrder)
        .map((c) => ({
          id: c.id, name: c.name, kind: c.kind || null, scope: c.scope || "general",
          left: r6(c.left), total: r6(c.total), unit: c.unit || unitLabel, at: c.at,
          expiringLeft: r6(c.expiringLeft), hasEvent: (c.events || []).length > 0,
          ratioAmbiguous: c.ratioAmbiguous === true, flipActive: c.flipActive === true,
        }));

      // 限时 / 专属窗口。专属窗口可以永不过期，此时模型不显示过期时间。
      const timedChoices = [...expiryChoices.values()].filter((c) => c.id !== pickedChoice?.id && liveExpiry(c) && (c.scope === "timed" || c.events?.some((e) => e.kind === "expiry")));
      // 专属额度也允许选择；即使永不过期，也必须能在「适用额度」里选到。
      const limitedChoices = [...expiryChoices.values()].filter((c) => c.id !== pickedChoice?.id && c.left > 0 && c.scope === "limited");
      // 模型专属额度：供应商把某条窗口限给几个模型用时（users 白名单/黑名单），
      // 这条窗口的到期时间只该出现在那几个模型自己的「最快过期」上。
      // 认不出归属的（名单里的名字对不上任何模型）一律忽略——
      // 宁可这一行留空，也不能把别人的到期时间写成这个模型的。
      const exclusiveFor = (m) => {
        const names = [m.id, m.apiId, m.name, m.canonicalModelId].filter(Boolean);
        return choices.filter((c) => c.scope === "limited" && liveExpiry(c) && quotaAppliesTo(c, names));
      };

      const rowModels = [];
      // magpie 允许给单个账号限定可用模型：账号1 只能请求 A，账号2 能请求 B、C。
      // 账号自己的清单才是它真能拿到的模型，把所有账号都写成同一份供应商级
      // 清单等于骗人。没有账号级清单时才退回供应商级。
      const configuredModels = pj.accountModels?.[accId] ?? Object.entries(pj.accountModels || {}).find(([id]) => id.toLowerCase() === accId.toLowerCase())?.[1];
      const ownModels = Array.isArray(configuredModels) ? configuredModels.filter((x) => x?.off !== true).map((x) => String(typeof x === "string" ? x : x?.id || "")).filter(Boolean)
        : Array.isArray(acct.models)
        ? acct.models.filter((x) => x?.off !== true).map((x) => String(typeof x === "string" ? x : (x?.id ?? ""))).filter(Boolean)
        : null;
      const ownedIds = ownModels === null ? null : new Set(ownModels.map((id) => {
        // 路由ID优先；名字只作唯一别名，不能因同名把未授权模型也带进来。
        const exact = models.find((m) => m.id === id);
        if (exact) return exact.id;
        const aliases = models.filter((m) => m.apiId === id || m.name === id);
        return aliases.length === 1 ? aliases[0].id : null;
      }).filter(Boolean));
      const accountModels = ownModels !== null
        ? models.filter((m) => ownedIds.has(m.id))
        : models;
      // 这一行到底有没有可信金额。没有的话所有 token 列都留白，
      // 不拿 0 去做分母。
      let rowHasMoney = false;
      for (const [, aa] of attr) if (aa && aa.pSpend > 0) { rowHasMoney = true; break; }
      for (const m of accountModels) {
        // 真实用量：只跟窗口内的请求有关，额度能不能归因是另一回事。
        let u = null;
        for (const cand of [m.id, m.apiId, m.name, m.canonicalModelId]) {
          if (cand && usage.has(modelKey(cand))) { u = usage.get(modelKey(cand)); break; }
        }
        const tokensVal = u ? u.tokens : 0;
        const reqsAll = u ? u.reqs : 0;
        const rate = rateOfModel(m);
        const uncappedUnit = /^(USD|CNY|token|次)$/i.test(unitLabel);
        const plaus = (v) => v > 0 && Number.isFinite(v) && (uncappedUnit || v <= 1_000_000);

        let perUnit = null, perUnitSource = "none", spendVal = 0, perUnitSample = null;
        // 样本口径（request=逐请求账本 / daily=按天平均）只用于说明与校验，
        // 不塞进 perUnitSample，避免页面/缓存字段形状变动。
        let perUnitSampleBasis = null, perUnitSampleDays = null;
        // 归一系数：这个模型的样本按「缓存读 99% / 输入输出 1:1」折算的倍率。
        // 各家的计价方式和输入输出比例差得很远，不折到同一参照上就没法互相比。
        let modelAttr = attr.get(m.id) || attr.get(m.apiId) || attr.get(m.name) || null;
        if (!modelAttr) {
          const names = [m.id, m.apiId, m.name, m.canonicalModelId].filter(Boolean).map(modelKey);
          modelAttr = [...attr.values()].find((a) => a && names.includes(modelKey(a.model))) || null;
        }
        const normF = modelAttr && modelAttr.norm > 0 ? modelAttr.norm : 1;
        // 归因样本现在覆盖索引内全部日期；perUnit 由 attribute 按天算出。
        // 只有带真实 tokens/spend 的样本才允许给出非近似值。
        const attrSample = modelAttr && modelAttr.perUnit > 0 && modelAttr.sampleTokens > 0 && modelAttr.sampleSpend > 0
          ? { perUnit: modelAttr.perUnit, tokens: modelAttr.sampleTokens, spend: modelAttr.sampleSpend,
              // basis=request 是逐请求账本（能逐额度反算 token）；daily 是按天平均，
              // 只保证样本是真实日账，不能拿 perUnit×spend 反推总量。
              basis: modelAttr.perUnitBasis || null, days: modelAttr.sampleDays ?? null,
              source: modelAttr.exact > 0 ? "measured" : "shared" }
          : null;
        // 本窗口没有该模型 token 时仍可用历史日账求出换算率；本窗口耗额保持
        // 未知（0），绝不把历史消耗冒充成本窗口消耗。
        if (!(tokensVal > 0) && !m.free && attrSample && plaus(attrSample.perUnit)) {
          perUnit = attrSample.perUnit;
          perUnitSource = attrSample.source;
          perUnitSample = { tokens: attrSample.tokens, spend: attrSample.spend, from: "self" };
          perUnitSampleBasis = attrSample.basis; perUnitSampleDays = attrSample.days;
        }
        if (tokensVal > 0) {
          const paired = creditTokensOf(u);
          if (paired && rawTokens(paired) > 0 && u.credits > 0) {
            const value = rawTokens(paired) / u.credits;
            if (plaus(value)) {
              perUnit = value; perUnitSource = "measured"; spendVal = u.credits;
              perUnitSample = { tokens: rawTokens(paired), spend: u.credits, from: "self" };
              perUnitSampleBasis = "request"; perUnitSampleDays = modelAttr?.sampleDays ?? null;
            }
          } else if (attrSample && plaus(attrSample.perUnit)) {
            perUnit = attrSample.perUnit; perUnitSource = attrSample.source;
            perUnitSample = { tokens: attrSample.tokens, spend: attrSample.spend, from: "self" };
            perUnitSampleBasis = attrSample.basis; perUnitSampleDays = attrSample.days;
            // 仅窗口内可唯一归属的真实日账作为样本耗额，不按换算率反推。
            if(modelAttr.pSpend>0&&modelAttr.pTokens>0)spendVal=modelAttr.pSpend;
          }
        }

        // 样本量 = 全部可用日期里这个模型自己的请求数，不再设 5 次下限。
        const conf = confidenceOf({ reqs: reqsAll, hitReqs: u ? u.hitReqs : 0 });
        // 数据是否来自 30 天以前（R9：标「可能过时」）
        const stale = !!(u && u.oldest && u.oldest < dayMinus(today, STALE_DAYS));

        const auto = detectType({
          model: m, windows, planName: entry?.quota?.plan,
          hasSpend: spendVal > 0 || rowHasMoney, accountType: acct.type,
        });
        // 模型显式值（包括 auto/general）阻断账号默认；账号键也覆盖未来模型。
        const modelOptionKey = pp.id + "|" + accId + "|" + m.id;
        const accountOptionKey = pp.id + "|" + accId + "|@account";
        const typeCfg = ctx.typeOverrides?.[modelOptionKey] ?? ctx.typeOverrides?.[accountOptionKey];
        const requestedType = typeCfg?.type || null;
        // auto 是恢复自动检测，不是手动分类；具体值即便等于 auto 仍算手动。
        const override = requestedType === "auto" ? null : requestedType;
        const scopeCfg = ctx.scopes?.[modelOptionKey] ?? ctx.scopes?.[accountOptionKey] ?? null;
        const scope = scopeCfg?.scope || "general";
        const effectiveType = override || auto;

        // 这个模型实际能用的额度（货币数量）及它自己的最快过期窗口。
        let quotaLeft = pickedChoice ? pickedChoice.left : null;
        let scopedExp = expSoon;
        if (scope === "timed" || scope === "limited") {
          const pool = scope === "timed" ? timedChoices : limitedChoices;
          const pickedIds = Array.isArray(scopeCfg?.windows) ? scopeCfg.windows : null;
          const sel = pickedIds ? pool.filter((c) => pickedIds.includes(c.id)) : pool;
          quotaLeft = sel.length ? sel.reduce((sum, c) => sum + (c.left || 0), 0) : null;
          scopedExp = sel.filter(liveExpiry).sort(expiryOrder)[0] || null;
        } else {
          // 通用额度之外，这个模型自己那份专属额度如果更早到期，也该报出来。
          const own = exclusiveFor(m).sort(expiryOrder)[0] || null;
          if (own && (!scopedExp || own.at < scopedExp.at)) scopedExp = own;
        }
        const automaticExpiringLeft = scopedExp ? scopedExp.expiringLeft : null;
        const automaticExpiringAt = scopedExp?.at ?? null;
        const expiryAuto = { left: r6(automaticExpiringLeft), at: automaticExpiringAt, events: scopedExp?.events || [] };
        // 用户手动设置的最快过期：账号默认对所有模型生效，模型自己的设置优先。
        // 限时额度已经由额度窗口给出到期时间，这里不覆盖；免费模型没有额度期限。
        let modelExpiringLeft = automaticExpiringLeft;
        let modelExpiringAt = automaticExpiringAt;
        let modelExpiryEvents = scopedExp?.events || [];
        let modelExpiryOverride = null;
        const expiryCfg = ctx.expiryOverrides?.[modelOptionKey] ?? ctx.expiryOverrides?.[accountOptionKey] ?? null;
        if (expiryCfg && effectiveType !== "free" && scope !== "timed") {
          const resolved = resolveExpiryOverride(expiryCfg, nowMs);
          if (resolved) {
            modelExpiringLeft = quotaLeft;
            modelExpiringAt = resolved.at;
            modelExpiryEvents = [];
            modelExpiryOverride = { ...resolved, inherited: !ctx.expiryOverrides?.[modelOptionKey] };
          }
        }

        const tk = (v) => enduranceTokens(v, perUnit);
        rowModels.push({
          id: m.id, apiId: m.apiId || m.id, name: m.name || m.id,
          rate, free: m.free === true,
          type: effectiveType, typeAuto: auto, typeOverride: override,
          scope, scopeWindows: scopeCfg?.windows || null,
          spend: r6(spendVal),
          tokens: Math.round(tokensVal),
          cacheHit: u && u.reqs ? u.hitReqs / u.reqs : null,
          perUnit: perUnit != null ? Number(perUnit.toPrecision(6)) : null,
          // 归一后的每单位 token：把样本折到「缓存读 99% / 输入输出 1:1」的参照上。
          // 各家计价规则和输入输出比例差得远，不折一下这一列就没法互相比较。
          perUnitMix: perUnit != null ? Number((perUnit * normF).toPrecision(6)) : null,
          perUnitMixFactor: perUnit != null ? Number(normF.toPrecision(4)) : null,
          perUnitSource,
          // perUnit 的最终来源限定为 measured|shared|inferred|cached|ir|manual|approx；
          // 页面只据此决定「（近似）」和「IR记录」标记。perUnitSample 是页面样本列的口径。
          perUnitFinalSource: perUnitSource, perUnitSample,
        perUnitSampleBasis, perUnitSampleDays, stale,
          confidence: conf,
          quotaLeft: quotaLeft != null ? r6(quotaLeft) : null,
          totalLeft: quotaLeft != null ? r6(quotaLeft) : null,
          expiringLeft: r6(modelExpiringLeft),
          expiringAt: modelExpiringAt,
          expiringEvents: modelExpiryEvents,
          expiryAuto,
          expiryOverride: modelExpiryOverride,
          expiringLabel: scopedExp?.expiryLabel || null,
          expiringAmountRaw: scopedExp?.expiryAmountRaw || null,
          expiringTimeRaw: scopedExp?.expiryTimeRaw || null,
          expiringSource: scopedExp?.expirySource || null,
          expiringBasis: scopedExp?.expiryBasis || null,
          expiringTokens: tk(modelExpiringLeft),
          totalTokens: tk(quotaLeft),
        });
      }

      // 这一行的累计消耗 / token（全部可用日期内）
      // 行级数字必须等于下面这些模型行之和，否则用户一展开就发现对不上：
      // 所以耗额取「已启用模型分到的额度」之和，而不是整个账号的余额下降总额
      // （未启用模型用掉的那部分不该算进这张表，R13）。
      let spent = 0;
      for (const m of rowModels) spent += m.spend || 0;
      let tok = 0, reqs = 0, hits = 0;
      for (const m of rowModels) {
        tok += m.tokens || 0;
        const n = m.confidence?.reqs || 0;
        reqs += n;
        hits += Math.round((m.cacheHit || 0) * n);
      }

      // magpieQuotaRead=false 时连估算缓存也不读：缓存同样来自请求/额度记录。
      // 兼容两种传入形状：测试用 { models }，宿主历史上直接传 models 字典。
      const cacheSource = ctx.estimateCache;
      const cache = magpieRead && cacheSource && typeof cacheSource === "object"
        ? (cacheSource.models && typeof cacheSource.models === "object" ? cacheSource.models : cacheSource)
        : null;
      const poolFor = (scope, windowIds) => {
        const pool = scope === "timed" ? timedChoices : scope === "limited" ? limitedChoices : [pickedChoice].filter(Boolean);
        const selected = Array.isArray(windowIds) ? pool.filter((c) => windowIds.includes(c.id)) : pool;
        return JSON.stringify(selected.map((c) => [c.id, c.name, c.unit, c.models || null, c.notModels || null]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
      };
      const evidencePool = poolFor("general", null);
      for (const m of rowModels) {
        m.unit = unitLabel; m.quotaPool = poolFor(m.scope, m.scopeWindows);
        if (["measured", "shared"].includes(m.perUnitSource)) m.perUnitEvidencePool = evidencePool;
      }
      const cacheFor = (m) => {
        const hit = cache?.[pp.id + "|" + accId + "|" + m.id] || (m.apiId ? cache?.[pp.id + "|" + accId + "|" + m.apiId] : null);
        if (!hit || !(num(hit.perUnit) > 0)) return null;
        // 只认这三种真实来源；manual/approx 是配置值，不能借缓存伪装成实测。
        if (!["measured", "shared", "inferred"].includes(hit.source || "measured")) return null;
        // 缓存必须带着当时的真实样本；老版本只存了 perUnit，无法在样本列自证，安全失效。
        if (!(num(hit.tokens) > 0) || !(num(hit.spend) > 0)) return null;
        if (Math.abs((num(hit.rate) ?? 0) - (num(m.rate) ?? 0)) > 1e-6) return null;
        if (num(hit.at) == null || nowMs - hit.at > ESTIMATE_TTL_DAYS * DAY_MS || hit.at > nowMs) return null;
        // 旧缓存没有身份，无法证明当时是哪种币/计费/额度池，安全失效。
        if (hit.unit !== m.unit || hit.type !== m.type || hit.scope !== m.scope || hit.quotaPool !== m.quotaPool) return null;
        if (hit.source === "inferred") {
          const from = hit.from;
          const base = from && catalogModels.find((v) => v.id === from.id);
          if (!base || Math.abs(rateOfModel(base) - (num(from.rate) ?? 0)) > 1e-6) return null;
          if (from.unit !== m.unit || from.type !== m.type || from.scope !== m.scope || from.quotaPool !== m.quotaPool) return null;
          const key = pp.id + "|" + accId + "|" + base.id;
          const ak = pp.id + "|" + accId + "|@account";
          const cfg = ctx.scopes?.[key] ?? ctx.scopes?.[ak];
          const scope = cfg?.scope || "general";
          const typeCfg = ctx.typeOverrides?.[key] ?? ctx.typeOverrides?.[ak];
          const auto = detectType({ model: base, windows, planName: entry?.quota?.plan, hasSpend: true, accountType: acct.type });
          const type = typeCfg?.type && typeCfg.type !== "auto" ? typeCfg.type : auto;
          if (type !== from.type || scope !== from.scope || poolFor(scope, cfg?.windows) !== from.quotaPool) return null;
        }
        return hit;
      };
      const useCache = (m, hit) => {
        m.perUnit = Number(hit.perUnit.toPrecision(6));
        m.perUnitMix = num(hit.mix) > 0 ? Number(hit.mix.toPrecision(6)) : m.perUnit;
        m.perUnitMixFactor = num(hit.factor) > 0 ? Number(hit.factor.toPrecision(4)) : 1;
        m.perUnitSource = "cached"; m.perUnitFinalSource = "cached";
        m.perUnitCachedAt = hit.at; m.perUnitCachedSource = hit.source || "measured";
        m.perUnitEvidencePool = hit.quotaPool;
        m.perUnitFrom = hit.from || null;
        m.perUnitSample = { tokens: hit.tokens, spend: hit.spend,
          from: hit.source === "inferred" && hit.from?.id ? hit.from.id : "self", at: hit.at };
        m.perUnitSampleBasis = hit.basis || null; m.perUnitSampleDays = hit.days ?? null;
        m.expiringTokens = enduranceTokens(m.expiringLeft, m.perUnit);
        m.totalTokens = enduranceTokens(m.quotaLeft, m.perUnit);
      };
      // 缓存优先于倍率推算：缓存里的样本是上一轮真实算出来的，比按倍率外推更可靠。
      // 缓存条目没有 tokens/spend 时 cacheFor 已经丢弃，页面不会出现无样本的非近似值。
      for (const m of rowModels) {
        if (m.type === "free" || m.perUnit != null) continue;
        const hit = cacheFor(m);
        if (hit) useCache(m, hit);
      }
      const historicalRefs = [];
      for (const m of catalogModels) {
        if (picked.has(m.id) || nonLlmModel(m) || decisionModel(pp, pj, m)) continue;
        const rate = rateOfModel(m);
        if (!(rate > 0) || m.free) continue;
        const names = [m.id, m.apiId, m.name, m.canonicalModelId].filter(Boolean).map(modelKey);
        const a = [...historyAttr.values()].find((v) => names.includes(modelKey(v.model)));
        const optionKey = pp.id + "|" + accId + "|" + m.id;
        const accountKey = pp.id + "|" + accId + "|@account";
        const typeCfg = ctx.typeOverrides?.[optionKey] ?? ctx.typeOverrides?.[accountKey];
        const auto = detectType({ model: m, windows, planName: entry?.quota?.plan, hasSpend: !!a?.spend, accountType: acct.type });
        const scopeCfg = ctx.scopes?.[optionKey] ?? ctx.scopes?.[accountKey];
        const scope = scopeCfg?.scope || "general";
        const ref = { id: m.id, apiId: m.apiId, rate, historical: true, unit: unitLabel,
          type: typeCfg?.type && typeCfg.type !== "auto" ? typeCfg.type : auto,
          scope, quotaPool: poolFor(scope, scopeCfg?.windows) };
        const sample = a && a.perUnit > 0 && a.sampleTokens > 0 && a.sampleSpend > 0 ? a : null;
        const per = sample ? sample.perUnit : 0;
        if (ref.quotaPool === evidencePool && per > 0 && Number.isFinite(per) && (/^(USD|CNY|token|次)$/i.test(unitLabel) || per <= 1_000_000)) {
          ref.perUnit = per; ref.perUnitMixFactor = a.norm || 1;
          ref.perUnitSource = a.exact > 0 ? "measured" : "shared";
          ref.perUnitSample = { tokens: a.sampleTokens, spend: a.sampleSpend, from: "self" };
          ref.perUnitSampleBasis = a.perUnitBasis || null; ref.perUnitSampleDays = a.sampleDays ?? null;
        } else {
          const hit = cacheFor(ref);
          // 历史基准只能是真实样本缓存；推算缓存继续递归当基准会放大误差。
          if (hit && ["measured", "shared"].includes(hit.source || "measured")) useCache(ref, hit);
        }
        if (ref.perUnit > 0) historicalRefs.push(ref);
      }
      // 固定基准快照，不把本轮或缓存中的倍率推算继续递归当作基准。
      const rateRefs = [...rowModels, ...historicalRefs];
      // 倍率折算：这一行里有模型实测出了换算率，缺数据的模型按倍率折出来补上。
      // 基准须来自同账号真实金额样本或其有效缓存，不要求本窗口仍有消耗。
      // 折算只补换算率和 token 续航列，不编造耗额（spend 仍然是 0），
      // 所以「耗额 × 每单位 ≈ 累计 token」那些自检不受影响。
      if (rateRefs.some((m) => m.perUnit > 0)) {
        for (const m of rowModels) {
          if (m.perUnit != null || m.type === "free") continue;
          const est = perUnitFromRate(rateRefs, m);
          if (!est) continue;
          m.perUnit = Number(est.perUnit.toPrecision(6));
          m.perUnitMix = Number((est.perUnit * est.mix).toPrecision(6));
          m.perUnitMixFactor = Number(est.mix.toPrecision(4));
          m.perUnitSource = "inferred";
          m.perUnitFinalSource = "inferred";
          // 换算率的出处要能追溯：页面提示语用它说明是拿哪个模型的倍率折的。
          m.perUnitFrom = est.from;
          // 样本列沿用基准模型的真实样本，而不是把推算值当成本模型用量。
          m.perUnitSample = { tokens: est.from.tokens, spend: est.from.spend, from: est.from.id };
          m.perUnitSampleBasis = "inferred"; m.perUnitSampleDays = est.from.days ?? null;
          if (num(est.from.at) != null) m.perUnitCachedAt = est.from.at; // 派生缓存不延长真实基准 TTL。
          const tk2 = (v) => enduranceTokens(v, m.perUnit);
          m.expiringTokens = tk2(m.expiringLeft);
          m.totalTokens = tk2(m.quotaLeft);
        }
      }

      // 每单位推导优先级：实测/共享 > magpie 样本缓存 > 倍率折算 > IR 自动记录 >
      // 页面手动近似 > 默认近似。额度单位就是 token 也不再写死 1:1：和其它单位
      // 一样，有样本用样本，没样本才用手动/默认近似。
      //
      // IR 样本只在 magpie 自己的来源都缺席时兜底。它不并入本行 tokens/spend/reqs
      // 汇总（这些仍只由 magpie 请求样本相加），页面用 perUnitSample 单独显示 IR 的
      // tokens/spend，避免同一份用量被两个来源重复计。开关默认关闭：必须
      // ctx.irQuotaRecord === true 且 magpieQuotaRead 开启才消费 ctx.irQuotaSamples。
      if (irRecord && Array.isArray(ctx.irQuotaSamples)) {
        const irByModel = new Map();
        const irUnit = pickedChoice?.unit || windows.find((w) => w.unit)?.unit || "额度";
        for (const s of ctx.irQuotaSamples) {
          if (!s || s.provider !== pp.id || s.account !== accId) continue;
          if (s.unit !== irUnit || s.window !== pickedChoice?.name) continue;
          if (s.pool && s.pool !== pickedChoice?.id) continue;
          const tokens = num(s.tokens), credits = num(s.credits), at = num(s.at);
          if (!(tokens > 0) || !(credits > 0) || !(at > 0) || at > nowMs || at < irCutoff) continue;
          const key = modelKey(s.model);
          let a = irByModel.get(key);
          if (!a) { a = { tokens: 0, spend: 0, at: 0 }; irByModel.set(key, a); }
          a.tokens += tokens; a.spend += credits;
          if (at > a.at) a.at = at;
        }
        for (const m of rowModels) {
          if (m.type === "free" || m.perUnit != null) continue;
          const names = [m.id, m.apiId, m.name, m.canonicalModelId].filter(Boolean).map(modelKey);
          const a = names.map((k) => irByModel.get(k)).find(Boolean) || null;
          if (!a || !(a.tokens > 0) || !(a.spend > 0)) continue;
          const per = a.tokens / a.spend;
          if (!(per > 0) || !Number.isFinite(per)) continue;
          m.perUnit = Number(per.toPrecision(6));
          m.perUnitMix = m.perUnit; m.perUnitMixFactor = 1;
          m.perUnitSource = "ir"; m.perUnitFinalSource = "ir";
          m.perUnitFrom = null;
          m.perUnitSample = { tokens: a.tokens, spend: a.spend, from: "ir", at: a.at };
          m.perUnitSampleBasis = "ir"; m.perUnitSampleDays = a.sampleDays ?? null;
          const tk2 = (v) => enduranceTokens(v, m.perUnit);
          m.expiringTokens = tk2(m.expiringLeft);
          m.totalTokens = tk2(m.quotaLeft);
        }
      }

      // 页面在供应商这排填的是「倍率 1 的每单位 token」近似值。它只补没有
      // 样本实测/共享、也没有缓存值的非特殊模型；有样本时不得反写样本自洽关系。
      const manualDefault = num(ctx.perUnitDefaults?.[pp.id + "|" + accId]);
      if (manualDefault > 0) {
        for (const m of rowModels) {
          if (m.type === "free") continue;
          // 倍率折算和估算缓存都已经给出换算率，手动近似只补真正的缺口。
          if (m.perUnit != null) continue;
          const per = m.rate > 0 ? manualDefault / m.rate : manualDefault;
          if (!(per > 0) || !Number.isFinite(per)) continue;
          m.perUnit = Number(per.toPrecision(6));
          m.perUnitMix = m.perUnit; m.perUnitMixFactor = 1;
          m.perUnitSource = "manual";
          m.perUnitFinalSource = "manual";
          m.perUnitFrom = null;
          m.perUnitSample = null;
          const tk2 = (v) => enduranceTokens(v, m.perUnit);
          m.expiringTokens = tk2(m.expiringLeft);
          m.totalTokens = tk2(m.quotaLeft);
        }
      }

      // 兜底档：样本、缓存、倍率折算都没有时按 3 万 token / 额度继续算。
      // 只是后台口径，页面上这一格仍然显示「请选择近似值」。
      for (const m of rowModels) {
        if (m.type === "free" || m.perUnit != null) continue;
        const per = m.rate > 0 ? APPROX_DEFAULT / m.rate : APPROX_DEFAULT;
        if (!(per > 0) || !Number.isFinite(per)) continue;
        m.perUnit = Number(per.toPrecision(6));
        m.perUnitMix = m.perUnit;
        m.perUnitMixFactor = 1;
        m.perUnitSource = "approx";
        m.perUnitFinalSource = "approx";
        m.perUnitApprox = APPROX_DEFAULT;
        m.perUnitSample = null;
        const tk2 = (v) => enduranceTokens(v, m.perUnit);
        m.expiringTokens = tk2(m.expiringLeft);
        m.totalTokens = tk2(m.quotaLeft);
      }

      const rowExpiringEvents = expiring.flatMap((c) => (c.events || []).map((e) => ({
        ...e, quotaId: c.id, name: c.name, labelRaw: c.expiryLabel || c.display || c.name,
        unit: e.unit || c.unit || unitLabel,
      })));
      const rowExpiryAuto = { left: r6(expiringLeft), at: expSoon?.at ?? null, events: rowExpiringEvents };
      let rowExpiringLeft = expiringLeft;
      let rowExpiringAt = expSoon?.at ?? null;
      let rowExpiringEventsNow = rowExpiringEvents;
      let rowExpiryOverride = null;
      const accountExpiryCfg = ctx.expiryOverrides?.[pp.id + "|" + accId + "|@account"];
      if (accountExpiryCfg) {
        const resolved = resolveExpiryOverride(accountExpiryCfg, nowMs);
        if (resolved) {
          rowExpiringLeft = pickedChoice ? pickedChoice.left : null;
          rowExpiringAt = resolved.at;
          rowExpiringEventsNow = [];
          rowExpiryOverride = { ...resolved, inherited: false };
        }
      }

      rows.push({
        key: pp.id + "|" + accId,
        providerId: pp.id,
        providerName: text(pj.name) || text(pp.name) || pp.id,
        account: accId,
        accountKey: acct.key || "",
        plan: entry?.quota?.plan || null,
        unit: unitLabel,
        models: rowModels,
        modelCount: rowModels.length,
        totalSpend: r6(spent),
        totalTokens: tok,
        cacheHit: reqs ? hits / reqs : null,
        hasSpend: spent > 0,
        reqs,
        fromDay: win.fromDay, toDay: win.toDay,
        // R12：总额度候选，页面可以切换
        quotas: choices.map((c) => ({
          id: c.id, name: c.name, left: r6(c.left), total: r6(c.total), used: r6(c.used),
          unit: c.unit || unitLabel, at: c.at, display: c.display, isAgg: c.isAgg, hasLimit: c.hasLimit,
          kind: c.kind || null, isEst: c.isEst === true,
          expiringLeft: r6(c.expiringLeft), expiryAmount: r6(c.expiryAmount), expiryRemaining: c.expiryRemaining === true,
          scope: c.scope || "general", models: Array.isArray(c.models) ? c.models.length : 0,
          events: c.events || [], expiryLabel: c.expiryLabel || null,
          expirySource: c.expirySource || null, expiryBasis: c.expiryBasis || null,
          expiryAmountRaw: c.expiryAmountRaw || null, expiryTimeRaw: c.expiryTimeRaw || null,
          // 等额模糊比例 + 方向翻转：页面据此高亮「方向是猜的」并提供切换。
          ratioAmbiguous: c.ratioAmbiguous === true,
          ambiguousRatio: c.ambiguousRatio || null,
          ratioRaw: c.ratioRaw || null,
          ratioDefaultBasis: c.ratioDefaultBasis || null,
          swapLeft: r6(c.swapLeft), swapUsed: r6(c.swapUsed),
          flipAvailable: c.flipAvailable === true, flipActive: c.flipActive === true,
          flipReversed: c.flipReversed === true,
          flipReason: c.flipReason || null, quotaFlip: c.quotaFlip || null,
          // ctx.quotaFlips 用的键：providerId|accountId|quotaId。
          flipKey: pp.id + "|" + accId + "|" + c.id,
        })),
        quotaPick: pickedChoice?.id || null,
        // 自动判断会选哪一份。页面「恢复自动判断」要按它重算，
        // 只把本地选择删掉的话，界面会停在手动那份上（用户反馈的 bug）。
        quotaAuto: pickQuota(choices)?.id || null,
        quotaLock: ctx.quotaPicks?.[pp.id + "|" + accId] || null,
        // 被选中的那份额度当前的方向状态（自动/手动反转都在这里）。
        quotaFlip: pickedChoice?.quotaFlip || null,
        quotaFlipped: pickedChoice?.flipActive === true,
        quotaAmbiguous: pickedChoice?.ratioAmbiguous === true,
        totalLeft: pickedChoice ? r6(pickedChoice.left) : null,
        totalQuota: pickedChoice ? r6(pickedChoice.total) : null,
        totalUsed: pickedChoice ? r6(pickedChoice.used) : null,
        totalAt: pickedChoice?.at ?? null,
        expiringRaw: r6(rowExpiringLeft),
        expiringLeft: r6(rowExpiringLeft),
        expiringAt: rowExpiringAt,
        expiringEvents: rowExpiringEventsNow,
        expiryAuto: rowExpiryAuto,
        expiryOverride: rowExpiryOverride,
        expiringLabel: expSoon?.expiryLabel || null,
        expiringAmountRaw: expSoon?.expiryAmountRaw || null,
        expiringTimeRaw: expSoon?.expiryTimeRaw || null,
        expiringSource: expSoon?.expirySource || null,
        expiringBasis: expSoon?.expiryBasis || null,
        expiryCandidates,
        timedChoices: timedChoices.map((c) => ({ id: c.id, name: c.name, left: r6(c.left), total: r6(c.total), at: c.at, display: c.display, unit: c.unit || unitLabel, expiringLeft: r6(c.expiringLeft), events: c.events || [], expiryLabel: c.expiryLabel || null, ratioAmbiguous: c.ratioAmbiguous === true, flipActive: c.flipActive === true })),
        limitedChoices: limitedChoices.map((c) => ({ id: c.id, name: c.name, left: r6(c.left), total: r6(c.total), at: c.at, display: c.display, unit: c.unit || unitLabel, expiringLeft: r6(c.expiringLeft), events: c.events || [], expiryLabel: c.expiryLabel || null, ratioAmbiguous: c.ratioAmbiguous === true, flipActive: c.flipActive === true })),
      });
    }
  }
  rows.sort((a, b) => (a.providerName + a.account).localeCompare(b.providerName + b.account, "zh"));
  return rows;
}

// ---------------------------------------------------------------- 入口
export function collect(ctx) {
  const nowMs = ctx.nowMs ?? Date.now();
  const today = dayOfNow(new Date(nowMs));
  const pluginProvidersById = new Map();
  for (const p of ctx.pluginProviders || []) pluginProvidersById.set(p.id, p);
  const prefixIndex = ctx.prefixIndex || buildPrefixIndex(ctx.ix);
  const rows = buildRows({ ...ctx, nowMs, today, pluginProvidersById, prefixIndex });
  // 这一轮算出来的样本换算率 → 估算缓存。只存样本来源的那些：
  // 近似档和手动值是配置，不占缓存；cache 命中沿用原来的时间戳。
  const estimates = {};
  for (const r of rows) {
    for (const m of r.models || []) {
      if (!(num(m.perUnit) > 0)) continue;
      if (!["measured", "shared", "inferred", "cached"].includes(m.perUnitSource)) continue;
      if (["measured", "shared"].includes(m.perUnitSource) && m.perUnitEvidencePool !== m.quotaPool) continue;
      // 缓存必须携带该 perUnit 的真实样本：measured/shared 用自身，inferred 用
      // 基准模型（perUnitFrom 里已带 tokens/spend），cached 沿用上一份样本。
      const sample = m.perUnitSample;
      if (!(num(sample?.tokens) > 0) || !(num(sample?.spend) > 0)) continue;
      estimates[r.key + "|" + m.id] = {
        perUnit: m.perUnit,
        mix: m.perUnitMix ?? m.perUnit,
        factor: m.perUnitMixFactor ?? 1,
        source: m.perUnitSource === "cached" ? (m.perUnitCachedSource || "measured") : m.perUnitSource,
        // 样本口径一起缓存：下次命中要能继续给页面显示真实样本与「按天平均」说明。
        basis: m.perUnitSampleBasis || null,
        days: m.perUnitSampleDays ?? null,
        from: m.perUnitFrom || null,
        tokens: sample.tokens,
        spend: sample.spend,
        unit: m.unit, type: m.type, scope: m.scope, quotaPool: m.quotaPool,
        rate: m.rate ?? 0,
        at: num(m.perUnitCachedAt) ?? nowMs,
      };
    }
  }
  return {
    generatedAt: new Date(nowMs).toISOString(),
    units: { chinese: !!ctx.settings?.chineseUnits, currency: ctx.settings?.currency || "cny" },
    archiveOn: ctx.settings?.requestArchiveLocal !== false,
    staleDays: STALE_DAYS,
    approxDefault: APPROX_DEFAULT,
    rows,
    estimates,
  };
}
