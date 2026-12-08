// magpie「智能路由」插件的宿主：读 magpie 的数据，算出续航估算，
// 写给页面；再把启用的路由方案生成成 magpie 的网关中间件。
//
// 分寸：
//   * magpie 数据默认只读；仅用户显式提交路由组方案时，备份并原子替换 providers.json；
//   * 自己的状态只放在插件目录里（.ir-*.json / page/*.js），卸载即随之消失，
//     magpie 原数据不受影响；
//   * 页面拿不到网络和文件，一切经 data.js。
//
// 刷新策略（0.6.0）：
//   插件宿主是 magpie 的单线程调用通道，任何一次长时间同步计算都会「挡住」它，
//   让 magpie 的调用（包括供应商额度刷新）超时。所以不再定时全量重算，
//   只在这几种时候算一次：
//     · 插件宿主 boot（缓存新鲜则直接跳过）                 → boot
//     · 右上角手动刷新（页面写 options.irRefreshAt）       → manual
//     · 页面改了路由/额度/显示配置（配置指纹变化）          → config
//     · quotas.json 真的变了（只 stat，不轮询解析）         → quota
//   页面不再每 20 秒读一次版本文件；宿主也不再每 15 分钟无条件重算。
//
// boot 快速路径（重要）：
//   magpie 的宿主是短命进程，模型列表 / 连通性测试 / 额度刷新都可能重新拉起它。
//   没有新 token 且缓存新鲜时，bootQuickSkip 只读 state、版本文件和模型库头部，
//   然后直接返回；绝不解析 usage、约 400KB 模型库，也不重算。新增功能时先问：
//   「每次宿主 boot 都会执行这段吗？」会的话，放到 token 触发或懒加载之后。
import { readFile, writeFile, rename, unlink, stat, readdir, mkdir, open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { collect, readUsageIndex, flushUsageIndex, readJSON } from "./lib/endurance.mjs";
import { normalizeSchemes, MAIN, SUB, TYPE_NAMES, RULE_COLUMNS } from "./lib/schemes.mjs";
import { dueForProbe, probeOnce } from "./lib/probe.mjs";
import { makeLogger } from "./lib/log.mjs";
import { ensureModelLibrary, readModelLibrary, readModelLibraryMeta, MODEL_LIBRARY_TTL, createModelIndex, modelMetrics, applyLibraryRates } from "./lib/model-library.mjs";
import { normalizeGroupPlans, commitGroupPlans, externallyModified, previewGroupPlan } from "./lib/group-plans.mjs";
import { previewGroups } from "./lib/route-preview.mjs";
import { fileStore, newOwner, readRun } from "./lib/fp-run.mjs";
import { normalizeAbilityScores, syncAbilityScores, scoreOf } from "./lib/ability.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const PAGE = join(DIR, "page");
const DATA_JS = join(PAGE, "data.js");
const VERSION_JS = join(PAGE, "data-version.js");
const ROUTING_MJS = join(DIR, "routing.mjs");
const USAGE_INDEX = join(DIR, ".ir-usage-index.json");
const STATE = join(DIR, ".ir-state.json");
const LOG_FILE = join(DIR, ".ir-log.txt");
const MODEL_LIBRARY = join(DIR, ".ir-model-library.json");
const JOBS = join(DIR, ".ir-jobs.json");
const JOBS_JS = join(PAGE, "jobs.js");
const ESTIMATES = join(DIR, ".ir-estimates.json");
const FINGERPRINTS = join(DIR, ".ir-fingerprints.json");
const FINGERPRINTS_JS = join(PAGE, "fingerprints.js");
const FP_BANK = join(DIR, ".ir-fp-data.bin");
const FP_RUN = join(DIR, ".ir-fp-run.json");   // 正在跑的指纹测试（宿主重启后接着跑）
const FP_GATEWAY = "http://127.0.0.1:3425";
const FP_HISTORY = 100;
const ESTIMATE_TTL_MS = 30 * 86400_000;

const VERSION = "0.8.1";
const MANUAL_POLL_MS = 10_000;    // 等右上角手动刷新的信号（只读一个小文件）
const CONFIG_POLL_MS = 1000;      // options.set 不重启宿主时，尽快发现路由配置变化
const TMP_MAX_AGE_MS = 60 * 60_000;
const BOOT_MAX_AGE_MS = 5 * 60_000; // 缓存还新鲜时 boot 直接跳过（宿主是短命的）
const QUOTA_POLL_MS = 15_000;     // 只 stat quotas.json；变了才重算，保证路由看到的额度不过期
const PROVIDERS_POLL_MS = 8_000;  // 只 stat providers.json：用户在 magpie 里停用供应商/模型后尽快从页面消失
const FP_BANK_TRIES = 4;          // 「更新参考库」被宿主重启打断后，最多试几次
const MANUAL_CANCEL_MS = 150;     // 运行中多久看一眼 plugins.json 里的取消意图

const log = makeLogger(LOG_FILE);

// magpie 把它的配置目录放在 input.directory；单独跑时退回默认位置。
function defaultConfigDir() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  return home ? join(home, ".config", "magpie") : "";
}
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// state 里这些键是「处理到哪个 token 了」的游标，只会往前走。
const TOKEN_KEYS = ["lastRefreshAt", "lastFingerprint", "lastFpBankToken", "lastFpAction",
  "lastLibraryToken", "lastGroupCommit", "lastGroupEdit", "lastCompressToken"];

// ---------------------------------------------------------------- 读 magpie 数据
// 大文件（plugin-providers 1.2MB、quota-history 343KB）不是每次都变，
// 用 mtime+size 做缓存：没变就复用上次解析好的对象，避免每轮都阻塞一次 JSON.parse。
const fileCache = new Map();
async function readJSONFile(file) {
  const st = await stat(file).catch(() => null);
  if (!st) return null;
  const cur = fileCache.get(file);
  if (cur && cur.mtimeMs === st.mtimeMs && cur.ctimeMs === st.ctimeMs && cur.size === st.size) return cur.value;
  let value = null;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { value = null; }
  fileCache.set(file, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, value });
  return value;
}
function clearFileCache() { fileCache.clear(); }

// 写文件：先写临时文件再改名，读者永远看不到半个文件。
async function writeAtomic(file, text) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    await writeFile(tmp, text, "utf8");
    // Windows  Defender / 搜索索引可能短暂锁住目标；有界退避，不删除目标也不写半个文件。
    for (let attempt = 0; ; attempt++) {
      try { await rename(tmp, file); break; }
      catch (err) {
        if (!["EPERM", "EBUSY"].includes(err?.code) || attempt >= 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, 10 * (2 ** attempt)));
      }
    }
  } catch (err) {
    try { await unlink(tmp); } catch {}
    throw err;
  }
}

// 内容没变就不写：不反复擦磁盘，也不无端触发中间件重载。
const memo = new Map();
async function writeIfChanged(file, text) {
  if (memo.get(file) === text) return false;
  if (existsSync(file)) {
    try { const cur = await readFile(file, "utf8"); if (cur === text) { memo.set(file, text); return false; } } catch {}
  }
  await writeAtomic(file, text);
  memo.set(file, text);
  return true;
}

// ---------------------------------------------------------------- 状态
async function loadState() {
  const s = readJSON(STATE);
  if (!s || typeof s !== "object") return { firstSeen: Date.now(), v: 1 };
  return { firstSeen: num(s.firstSeen) || Date.now(), v: 1, ...s };
}
// state 有多个写者：刷新、后台指纹任务、路由组提交各改各的键，读-改-写之间
// 隔着 await。直接覆盖会把别人刚写的键抹掉，所以写之前先把磁盘上的当前值并进来：
// 本次要写的键以内存里的为准，其余保持磁盘上的；写入本身也排队，不交叉。
let stateWrite = Promise.resolve();
async function saveState(s) {
  if (pluginDisposed) return;
  stateWrite = stateWrite.then(async () => {
    if (pluginDisposed) return;
    const cur = readJSON(STATE);
    const merged = cur && typeof cur === "object" ? { ...cur, ...s } : s;
    // 去重 token 只许前进不许后退：宿主可能被重启出两个实例，旧快照里的小值
    // 不能把别人刚记下的 token 抹掉——抹掉就是「已完成的测试又被重跑一遍」。
    for (const key of TOKEN_KEYS) {
      const onDisk = num(cur && cur[key]);
      if (onDisk != null && (num(merged[key]) == null || onDisk > num(merged[key]))) merged[key] = onDisk;
    }
    await writeAtomic(STATE, JSON.stringify(merged, null, 1));
  }).catch((err) => log.warn("state write failed", { msg: err?.message }));
  return stateWrite;
}

// 刷新时把这一轮算出的样本换算率存下来：样本下次没取到时直接沿用，
// 不必重新读 usage 重算。内容没变就不写。
async function writeEstimates(estimates) {
  const entries = estimates && typeof estimates === "object" ? estimates : null;
  if (!entries) return;
  const now = Date.now();
  const prev = readJSON(ESTIMATES);
  const prevModels = prev && prev.models && typeof prev.models === "object" ? prev.models : {};
  // 先保留所有旧键：供应商/账户被关闭时，本轮 rows 根本不包含它，但样本
  // 与换算率是本地配置的一部分，不能因为“这次看不见”就整文件擦掉。
  // 恢复同一个 provider|account|model 后仍按原值命中；TTL 只在 endurance
  // 实际读取活动行时判断，隐藏行的历史样本继续保留。
  const models = { ...prevModels };
  for (const [key, value] of Object.entries(entries)) {
    if (!value || !(num(value.perUnit) > 0)) continue;
    if (now - (num(value.at) || 0) > ESTIMATE_TTL_MS) continue;
    models[key] = {
      perUnit: Number(value.perUnit.toPrecision(6)),
      mix: Number(value.mix > 0 ? value.mix.toPrecision(6) : value.perUnit.toPrecision(6)),
      factor: Number((value.factor > 0 ? value.factor : 1).toPrecision(4)),
      source: String(value.source || "measured"),
      rate: num(value.rate) || 0,
      at: num(value.at) || now,
    };
  }
  if (prev && JSON.stringify(prev.models || {}) === JSON.stringify(models)) return;
  await writeAtomic(ESTIMATES, JSON.stringify({ v: 1, updatedAt: now, models }));
}

// ---------------------------------------------------------------- 中间件
// magpie 只收 [A-Za-z0-9._-] 的策略名，所以方案用 ASCII slug，
// 页面上再显示中文名。启用的方案才会出现。
// 中间件与「预览路由顺序」共用同一份 DATA：预览要算的就该是真跑的那套顺序，
// 另写一份逻辑迟早跟真正生效的规则对不上。
function buildRoutingData(schemes, pools, providers, guard, avoid, modelInfo, aliases, compact, retry) {
  return {
    v: VERSION,
    pools,
    providers,
    // 预览按模型逐条展示；运行时池子仍保持供应商级（Magpie 的限制）。
    modelInfo: modelInfo || {},
    guard: guard || { enabled: false, keywords: [], limit: 100 },
    // 最近在报错的供应商 / 模型 → 避让到什么时候。策略把它们排到最后；
    // 模型级键是 provider|model，不牵连同供应商的其它模型。
    avoid: avoid || {},
    // 内置方案以前叫 endurance；magpie 里已保存的路由组还写着它，
    // 这些旧键指回同名策略，等用户在页面里重新保存才会换掉。
    aliases: aliases || [],
    schemes: schemes.filter((s) => s.enabled).map((s) => ({ slug: s.slug, name: s.name, enabled: true, steps: s.steps })),
    // 压缩接管：目标路由组、原路由组的 compact 规则（这些组优先），
    // 以及 id/名字到组 id 的映射（中间件拿到的是 agent 问的 model 原文）。
    compact: compact || { enabled: false, group: "", groupRules: [], groups: {} },
    retry: retry || { enabled: false, windowMs: 300000 },
  };
}

function routingSource(routingData) {
  // 数字只保留 4 位有效数字：额度会变，全精度会让文件一直被改写、中间件一直重载。
  const round = (o) => {
    if (typeof o !== "number") {
      if (Array.isArray(o)) return o.map(round);
      if (o && typeof o === "object") { const r = {}; for (const [k, v] of Object.entries(o)) r[k] = round(v); return r; }
      return o;
    }
    if (!Number.isFinite(o)) return o;
    // 到期/避让时间戳是毫秒整数，按 4 位有效数字会 rounds 到「天」级，
    // 让 payload 与中间件看到不同的截止时间。时间戳保持原值。
    if (Number.isInteger(o) && Math.abs(o) >= 1e12) return o;
    return Number(o.toPrecision(4));
  };
  const json = JSON.stringify(round(routingData));
  const guard = routingData.guard || {};
  // 钩子必须无条件导出：正文关键词检测可以关，但上游 message/error 的
  // 同请求重路由要在任何配置下都工作。makeGuard 自己按配置分流。
  const hooks = `import { makeGuard, onAccount as guardOnAccount } from "./lib/upstream-guard.mjs";
import { compactTarget, restoreAskedModel } from "./lib/compact-route.mjs";
import { createRetryRouter, restoreRetryAsked } from "./lib/upstream-retry.mjs";
const GUARD = makeGuard(DATA.guard, { onHit: function (provider, model, keyword) { try { markGuardHit(provider, model, 300000); } catch (e) {} } });
const RETRY = createRetryRouter({
  // 0.8.0 的请求文本匹配不隔离会话；安全停用，不再自动改写普通请求。
  enabled: false,
  windowMs: DATA.retry && DATA.retry.windowMs,
  pools: DATA.pools, avoid: DATA.avoid,
});
// 压缩请求改到插件自己的路由组：组里只有一个按续航排序的策略。
// 路由组自己的 compact 规则、或请求已经是这个组时不改（magpie 优先）。
export function onRequest(body, ctx) {
  try {
    if (!ctx) ctx = {};
    var target = compactTarget(body, ctx, DATA.compact);
    if (target && body && typeof body === "object") {
      var asked = String(body.model || "");
      body.model = target;
      try { if (!ctx.state) ctx.state = {}; ctx.state.irCompactAsked = asked; } catch (e) {}
      return body;
    }
    // 压缩接管优先；其余请求才看「上游异常后 agent 重发同一条」需不需要换模型。
    return RETRY.onRequest(body, ctx);
  } catch (e) {}
}
export function onProvider(body, ctx) { return GUARD.onProvider(body, ctx); }
export function onEvent(ev, ctx) {
  var out = GUARD.onEvent(ev, ctx);
  RETRY.onEvent(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irCompactAsked) return restoreAskedModel(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irRerouteAsked) return restoreRetryAsked(out || ev, ctx);
  return out;
}
export function onResponse(reply, ctx) { var out = GUARD.onResponse(reply, ctx); RETRY.onResponse(out || reply, ctx); return out; }
export function onAccount(account, ctx) { return guardOnAccount(account, ctx); }
`;
  // onUsage 与 strategies 共用一个运行时：上游报错时把该供应商记进避让表，
  // 下一次请求就排到最后，不必等宿主重算（真异常能立即换人）。
  return `// 由 host.js 生成，请勿手改。改路由方案请在插件页面里改。
import { make, noteUsage, markGuardHit } from "./routing-core.mjs";
const DATA = ${json};
export const strategies = make(DATA);
// 旧键只给仍写着 IR/smart / IR/endurance 的路由组使用。非枚举属性不会
// 出现在 magpie 的路由方式选择器里，因此不会再出现两个 IR/Smart。
for (var ai = 0; ai < (DATA.aliases || []).length; ai++) {
  var key = DATA.aliases[ai];
  if (!strategies[key] && strategies.Smart) Object.defineProperty(strategies, key, { value: strategies.Smart, enumerable: false, configurable: true });
}
export function onUsage(row, options) { try { noteUsage(row); } catch (e) {} }

` + hooks;
}

// collect 的公开行只含续航字段；分类和价格必须补回供应商原始模型元数据。
function enrichProviderMetadata(rows, pluginProviders) {
  const byProvider = new Map();
  for (const p of pluginProviders || []) {
    const models = new Map();
    for (const m of p.models || []) { models.set(String(m.id), m); if (m.apiId) models.set(String(m.apiId), m); }
    byProvider.set(p.id, models);
  }
  for (const row of rows || []) for (const m of row.models || []) {
    const raw = byProvider.get(row.providerId)?.get(String(m.id)) || byProvider.get(row.providerId)?.get(String(m.apiId));
    if (!raw) continue;
    if (raw.cost && typeof raw.cost === "object") m.cost = raw.cost;
    if (raw.context != null) m.context = raw.context;
    if (raw.name) m.name = raw.name;
    if (raw.canonicalModelId) m.canonicalModelId = raw.canonicalModelId;
    if (raw.sourceKey) m.sourceKey = raw.sourceKey;
    // 倍率是模型库兜底推出来的，页面要能说明来源。
    if (raw.rateSource) m.rateSource = raw.rateSource;
  }
  return rows;
}

// providers.json 里启用的内置/API key 供应商不一定有 plugin-providers.json
// 条目（例如 zhipu/google/deepseek/opencode-zen）。补一份最小元数据后，
// collect 就不会把它们整行丢掉；价格/能力仍由模型库在后面补。
const LEGACY_PROVIDER_DISPLAY = Object.freeze({
  // 这两个旧插件 ID 实际承载的是 QwenWork 登录。只改显示名，不改配置键，
  // 否则已有用量、计费覆盖和路由组会全部失配。
  "qoder-cn-plugin": "qwenwork",
  "qoder-plugin": "qwenwork",
});
function syntheticAccountId(pid, quota, creditsDaily, ix) {
  const weight = new Map();
  const add = (id, n) => { const v = String(id || ""); if (v) weight.set(v, (weight.get(v) || 0) + n); };
  for (const key of Object.keys(quota || {})) {
    if (key.toLowerCase().startsWith(pid.toLowerCase() + "/")) add(key.slice(pid.length + 1), 5);
  }
  for (const key of Object.keys(creditsDaily || {})) {
    const parts = key.split("|");
    if (parts[0] === pid && parts[1]) add(parts[1], 3);
  }
  for (const [key, cell] of Object.entries(ix?.all || {})) {
    if (!key.startsWith(pid + "|")) continue;
    const account = key.slice(pid.length + 1).split("|")[0];
    add(account, 1 + (Number(cell?.reqs) || 0));
  }
  return [...weight.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || "";
}
function ensureProviderMetadata(providersJson, pluginProviders, modelLibrary, quota, creditsDaily, ix) {
  const byId = new Map();
  for (const p of pluginProviders || []) byId.set(String(p.id), p);
  const index = createModelIndex(modelLibrary);
  const added = [];
  for (const p of providersJson?.providers || []) {
    if (p.off === true || p.hidden === true) continue;
    // 纯用量供应商（noModels）没有任何可路由模型；不必为它合成元数据，
    // 更不能让它进入路由池或任何列表。
    if (p.noModels === true) continue;
    const pid = String(p?.id || "");
    if (!pid || byId.has(pid)) continue;
    const models = [];
    for (const raw of p.models || []) {
      const id = String(raw || "");
      if (!id || /\/(image|video|tts|embedding)s?\b|\b(?:image|video|tts|embedding|draw)[-_a-z0-9]*\b/i.test(id)) continue;
      const lib = index.lookup({ id, name: id });
      const m = { id, name: lib?.name || id, rate: 1, rateSource: "library" };
      if (lib?.id) m.canonicalModelId = lib.id;
      const usd = lib?.prices?.usd;
      if (usd) m.cost = { input: usd.input, output: usd.output, cache: { read: usd.cacheRead, write: usd.cacheWrite } };
      models.push(m);
    }
    if (!models.length) continue;
    const canonical = byId.get(LEGACY_PROVIDER_DISPLAY[pid]);
    const accountId = syntheticAccountId(pid, quota, creditsDaily, ix);
    const pp = { id: pid, name: p.name || canonical?.name || pid, accounts: [{ accountId, key: accountId }], models };
    pluginProviders.push(pp);
    byId.set(pid, pp);
    added.push(pid);
  }
  return added;
}

// 一个供应商在一个池子里的代表信息（供策略决策）
function seatInfo(m) {
  if (!m) return null;
  // 这些值会进 routing.mjs。取整到有意义的粒度，避免「ttft 变了 0.1ms」
  // 就让中间件重载、宿主重启：路由策略只需要粗排。
  const q = (v, step) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v / step) * step : null);
  // collect 的行是唯一事实来源：实测、共享、手动基线、倍率折算都参与路由；
  // 只有缺失/非正数/非有限值才是未知。5h/7day 已由「最快过期」取代。
  // 小额度模型的 perUnit/expireLeft 可能小于 1 token（甚至小于 0.5 USD），
  // 不能按整数取整，否则有效值会变成 0/null。大幅值才做粗取整。
  const positive = (v) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    const rounded = v < 1 ? Number(v.toPrecision(3)) : v < 100 ? Math.round(v * 100) / 100 : q(v, 1);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : v;
  };
  const left = positive(m.totalTokens) ?? (positive(m.perUnit) && positive(m.quotaLeft) ? positive(m.perUnit * m.quotaLeft) : null);
  const expireTokens = positive(m.expiringTokens) ?? (positive(m.perUnit) && positive(m.expiringLeft) ? positive(m.perUnit * m.expiringLeft) : null);
  return {
    type: m.type,
    rate: positive(m.rate),
    expireAt: q(m.expiringAt, 3600_000),
    expireLeft: positive(m.expiringLeft),
    expireTokens,
    totalTokens: left,
    perUnit: positive(m.perUnit),
    context: m.context,
    price: m.price,
    intelligence: m.intelligence,
    releasedAt: m.releasedAt ?? null,
    account: m.account,
    model: m.apiId || m.id,
    id: m.id,
    apiId: m.apiId || m.id,
    ttft: q(m.ttft, 10),
    tps: positive(m.tps),
    left,
  };
}

// 组池：key = "group/<gid>"，按成员供应商 id 索引。
// 运行时 Magpie 只按供应商选择账号与上游，所以每组/供应商仍只留一个代表；
// 全部模型另外写入 modelInfo，供页面预览逐模型计算顺序。
function buildPools(providersJson, rows) {
  const byProvider = new Map();
  const rowsByProvider = new Map();
  for (const r of rows) {
    let same = rowsByProvider.get(r.providerId);
    if (!same) rowsByProvider.set(r.providerId, same = []);
    same.push(r);
    const cur = byProvider.get(r.providerId);
    // 同一供应商多账号/多货币时，取总额度最宽的那个当代表（策略只做粗排）
    if (!cur || (r.totalLeft || 0) > (cur.totalLeft || 0)) byProvider.set(r.providerId, r);
  }
  const modelInfo = {};
  // 先放规范键（apiId 优先），再补内部 id 别名，避免别名覆盖另一个模型的规范键。
  for (const row of rows) for (const m of row.models || []) {
    const info = seatInfo(m);
    if (!info) continue;
    const model = m.apiId || m.id;
    modelInfo[row.providerId + "|" + model] = info;
  }
  for (const row of rows) for (const m of row.models || []) {
    const model = m.apiId || m.id;
    if (!m.id || m.id === model) continue;
    const alias = row.providerId + "|" + m.id;
    if (!modelInfo[alias]) modelInfo[alias] = seatInfo(m);
  }

  const pools = {};
  for (const g of providersJson?.groups || []) {
    // 隐藏的路由组不读、不算、不进路由数据（R4）。
    if (g.hidden === true) continue;
    const bag = {};
    for (const placed of g.placed || []) {
      const slug = String(placed);
      const i = slug.indexOf("/");
      const pid = i < 0 ? slug : slug.slice(0, i);
      const mid = i < 0 ? "" : slug.slice(i + 1);
      const row = rowsByProvider.get(pid)?.find((r) => r.models.some((x) => x.id === mid || x.apiId === mid));
      if (!row) continue;
      const m = row.models.find((x) => x.id === mid || x.apiId === mid);
      const info = seatInfo(m);
      if (!info) continue;
      // 同一供应商在组里只留一个（键会撞），取额度大的
      if (!bag[pid] || (info.left || 0) > (bag[pid].left || 0)) bag[pid] = info;
    }
    if (Object.keys(bag).length) pools["group/" + g.id] = bag;
  }
  const provs = {};
  for (const [pid, row] of byProvider) {
    const m = row.models.slice().sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0))[0];
    const info = seatInfo(m);
    if (info) provs[pid] = info;
  }
  return { pools, provs, modelInfo };
}

// 最近 20 分钟内反复报错的供应商和具体模型。只读 usage.jsonl 末尾，
// 所以刷新时多花十几毫秒，不碰主索引；boot 不走这里。
// 供应商级用 provider id；模型级用 provider|model 键，策略里两者都查。
export async function recentProviderAvoid(usagePath, nowMs) {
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
    const count = {}, modelCount = {}, hardModel = {};
    // 时间取 5 分钟粒度：同一批错误反复刷新时 payload 保持稳定，
    // 路由仍会在剩余避让窗口内把这些供应商排到最后。
    const until = Math.ceil((nowMs + 15 * 60_000) / (5 * 60_000)) * (5 * 60_000);
    for (const ln of lines) {
      if (!ln || ln.charCodeAt(0) !== 123) continue;
      let o;
      try { o = JSON.parse(ln); } catch { continue; }
      const t = Date.parse(o.t || "");
      if (!isFinite(t) || t < since) continue;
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
      } else if (pid) count[pid] = (count[pid] || 0) + 1;
    }
    // 硬拒绝按 1 次算：网关自己只在 429/5xx 时换人，400 会直接把这轮交给
    // agent 收场；插件能做的是让下一次请求不再先撞同一个模型。
    for (const key of Object.keys(hardModel)) out[key] = until;
    for (const key of Object.keys(count)) if (count[key] >= 2) out[key] = until;
    for (const key of Object.keys(modelCount)) if (modelCount[key] >= 2) out[key] = until;
  } catch {}
  finally { if (fh) { try { await fh.close(); } catch {} } }
  return out;
}

// ---------------------------------------------------------------- 版本文件
// 当前 data-version.js 里的数据版本号（刷新失败时沿用上一次的值，
// 这样页面不会因为一次失败就把缓存的数据丢掉）
async function currentHash() {
  try {
    const txt = await readFile(VERSION_JS, "utf8");
    const m = txt.match(/__IR_DATA_V__\s*=\s*"([^"]*)"/);
    return m ? m[1] : "";
  } catch { return ""; }
}

async function writeVersion({ hash, at, rows, ok, reason, ms, error }) {
  const text =
    'window.__IR_DATA_V__ = "' + hash + '";\n' +
    'window.__IR_DATA_AT__ = "' + (at || "") + '";\n' +
    'window.__IR_DATA_CHECKED__ = ' + Date.now() + ';\n' +
    'window.__IR_DATA_N__ = ' + (rows || 0) + ';\n' +
    'window.__IR_DATA_OK__ = ' + (ok ? "true" : "false") + ';\n' +
    'window.__IR_DATA_REASON__ = "' + (reason || "") + '";\n' +
    'window.__IR_DATA_MS__ = ' + (ms || 0) + ';\n' +
    'window.__IR_LOG_FILE__ = "' + LOG_FILE.replace(/\\/g, "\\\\") + '";\n' +
    (error ? 'window.__IR_DATA_ERR__ = ' + JSON.stringify(String(error).slice(0, 500)) + ';\n' : "");
  return writeIfChanged(VERSION_JS, text);
}

// ---------------------------------------------------------------- 主流程
// 配置/刷新信号的指纹：方案、额度选择、手动基线和手动刷新 token 变了，
// 必须重算并重写 routing.mjs。configDir、模型库/组提交 token 不参与。
function routingKey(o) {
  return createHash("sha1")
    .update(JSON.stringify([
      o?.schemes ?? null, o?.typeOverrides ?? null, o?.scopes ?? null,
      o?.quotaPicks ?? null, o?.perUnitDefaults ?? null, o?.quotaFlips ?? null, o?.abilityScores ?? null,
      o?.settings ?? null, o?.groupPlans ?? null,
      o?.irRefreshAt ?? null,
    ]))
    .digest("hex").slice(0, 16);
}

// 旧版本把「没样本就用 1 万」当成默认值悄悄写进配置。那个数现在不再是任何
// 一档（1 / 3 万 / 50 万 / 200 万），留着会让模型看起来「有手选值」。一次性
// 丢掉它，让新的默认近似档接手；用户真正手选的其它数值不受影响。
const LEGACY_PER_UNIT = 10000;

// 每行「倍率 1 基线」映射，只接受有限正数；无效配置不应阻断整次刷新。
function perUnitDefaultsOf(options) {
  const src = options?.perUnitDefaults;
  const out = {};
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [key, value] of Object.entries(src)) {
    const n = num(value);
    if (n == null || n <= 0 || n === LEGACY_PER_UNIT) continue;
    out[key] = n;
  }
  return out;
}

// magpie 的插件宿主是短命的：一次请求起一个进程，stdin 一关就退出。
// 所以 boot 不能每次都全量重算，否则每个请求都要读一遍 22MB 的 usage、
// 重算 40 行 × 93 个模型。缓存还新鲜、中间件还在、路由配置没变、
// 也没有新的手动刷新 token 时，直接跳过。
// quotas.json 的指纹：只要 magpie 刷新过额度（文件被重写）就变。
// 只在额度真的更新时重算，日常请求路径仍只多一次 stat。
async function quotaSigOf(cfg) {
  if (!cfg) return "";
  try {
    const s = await stat(join(cfg, "quotas.json"));
    return s.size + ":" + Math.round(s.mtimeMs);
  } catch { return ""; }
}

// 供应商目录指纹：providers.json 管启用供应商/模型，plugin-providers.json
// 管账户与模型元数据；两者任一变化都必须让 boot 重算，不能等 15 分钟。
async function providerSigOf(cfg) {
  if (!cfg) return "";
  const parts = [];
  for (const name of ["providers.json", "plugin-providers.json"]) {
    try {
      const s = await stat(join(cfg, name));
      parts.push(name + ":" + s.size + ":" + Math.round(s.mtimeMs));
    } catch { parts.push(name + ":-"); }
  }
  return parts.join("|");
}

async function bootFresh(options, knownState) {
  if (!existsSync(DATA_JS) || !existsSync(ROUTING_MJS)) return false;
  let checked = 0, ok = false;
  try {
    const txt = await readFile(VERSION_JS, "utf8");
    const m = txt.match(/__IR_DATA_CHECKED__\s*=\s*(\d+)/);
    checked = m ? Number(m[1]) : 0;
    ok = /__IR_DATA_OK__\s*=\s*true/.test(txt);
  } catch { return false; }
  if (!ok || !(checked > 0)) return false;
  const age = Date.now() - checked;
  if (!(age >= 0 && age < BOOT_MAX_AGE_MS)) return false;
  const st = knownState || (await loadState());
  const token = num(options?.irRefreshAt) || 0;
  if (token > (num(st.lastRefreshAt) || 0)) return false;       // 有新的手动刷新
  if (st.pluginVersion !== VERSION) return false;               // 升级后强制重建旧产物
  if (st.lastKey !== routingKey(options)) return false;          // 路由配置变了
  if (st.lastConfigKey !== routingKey(options)) return false;    // 配置尚未完整刷新过
  // 额度是路由判断的输入：quota 文件更新过就必须重算，不能等 15 分钟。
  const sig = await quotaSigOf(options?.configDir || "");
  if (!sig || sig !== st.quotaSig) return false;
  const providerSig = await providerSigOf(options?.configDir || "");
  if (!providerSig || providerSig !== st.providerSig) return false;
  return true;
}

// 短命宿主每次请求都会 boot。没有用户动作、缓存仍新鲜时，这条路径只读
// state / 版本文件 / 模型库头部（合计几毫秒），绝不解析 usage、400KB 模型库
// 或重算数据 —— 否则 magpie 的模型列表、连通性测试和额度刷新都会排在后面等。
async function bootQuickSkip(options) {
  try {
    const st = await loadState();
    const cfg = options?.configDir || "";
    const newer = (a, b) => (num(a) || 0) > (num(b) || 0);
    if (st.pluginVersion !== VERSION) return false;
    if (st.lastKey !== routingKey(options) || st.lastConfigKey !== routingKey(options)) return false;
    // 短线宿主只活一次请求，没有常驻 watcher；这里必须把额度与供应商目录
    // 的指纹一起校验，否则 magpie 刚启用/停用供应商时仍会读到旧 data.js。
    if ((await quotaSigOf(cfg)) !== st.quotaSig) return false;
    if ((await providerSigOf(cfg)) !== st.providerSig) return false;
    if (newer(options?.irRefreshAt, st.lastRefreshAt)) return false;
    if (newer(options?.irGroupCommit?.token, st.lastGroupCommit)) return false;
    if (newer(options?.irLibraryRefreshAt, st.lastLibraryToken)) return false;
    if (!options?.disableModelLibrary) {
      const meta = await readModelLibraryMeta(MODEL_LIBRARY);
      if (!meta) return false;                                  // 没有模型库，必须下载
      const saved = st.libraryMeta;
      if (!saved || saved.size !== meta.size || saved.mtimeMs !== meta.mtimeMs) return false;
      if (Date.now() - meta.fetchedAt >= MODEL_LIBRARY_TTL) return false;  // 过期要更新
    }
    return await bootFresh(options, st);
  } catch { return false; }
}

async function refresh(options, reason, readOpts = {}) {
  const cfg = options?.configDir || null;
  if (!cfg) { log.warn("no config dir"); return null; }
  const t0 = Date.now();
  // 在任何文件解析之前采样：刷新期间文件又被写时，保存的是旧签名，
  // watcher/boot 下一拍会发现差异并补跑，不会把中途状态误记为已完成。
  const providerSig = await providerSigOf(cfg);
  const quotaSig = await quotaSigOf(cfg);

  // 短命宿主：缓存新鲜时 boot 只做一次几个小文件的判断，不读 usage、不重算。
  if (reason === "boot" && !readOpts.force && (await bootFresh(options))) {
    // 短命宿主每次请求都会走到这里：默认不写日志，避免 2700 次启动把
    // 日志和 stderr 也变成负担。需要排查时设 IR_DEBUG=1。
    if (process.env.IR_DEBUG === "1") log.debug("boot skipped (cache fresh)");
    return null;
  }

  const settings = (await readJSONFile(join(cfg, "settings.json"))) || {};
  const providersJson = (await readJSONFile(join(cfg, "providers.json"))) || { providers: [], groups: [] };
  const pluginProviders = (await readJSONFile(join(cfg, "plugin-providers.json"))) || [];
  const quota = (await readJSONFile(join(cfg, "quotas.json"))) || {};
  const quotaHistory = (await readJSONFile(join(cfg, "quota-history.json"))) || {};
  const creditsDaily = (await readJSONFile(join(cfg, "credits-daily.json"))) || {};
  const modelLibrary = await readModelLibrary(MODEL_LIBRARY);
  // 供应商没给模型倍率时，先按模型库缓存读取价格补一个可比倍率，
  // 让「模型倍率」列始终有数据；这必须在 collect 之前完成。
  const accountOf = (pid) => {
    const p = pluginProviders.find((x) => x.id === pid);
    return p?.accounts?.[0]?.accountId || "";
  };

  let ix;
  try {
    ix = await readUsageIndex(USAGE_INDEX, join(cfg, "usage.jsonl"), accountOf, readOpts);
  } catch (err) {
    log.error("usage index failed", { msg: err?.message });
    ix = { offset: 0, days: {}, all: {} };
  }
  // 等用量索引读完再补合成供应商：旧插件供应商的账号只能从 quota / usage
  // 反推。过早补一个空账号会把真实样本全部归到另一行，页面自然没有 token。
  ensureProviderMetadata(providersJson, pluginProviders, modelLibrary, quota, creditsDaily, ix);
  applyLibraryRates(pluginProviders, modelLibrary);

  const st = await loadState();
  const stored = options || {};
  const token = num(stored.irRefreshAt) || 0;
  if (token > (num(st.lastRefreshAt) || 0)) {
    st.lastRefreshAt = token;
    await mutateState((s) => { s.lastRefreshAt = token; });
  }
  const schemes = normalizeSchemes(stored.schemes);
  // 人工能力指数和模型库依赖：模型库先完成同步，后续 rows / 路由都读同一份值。
  // 页面会在 applyData 时把宿主算出的新比例写回 options；供应商停用不会清这里。
  const abilitySync = syncAbilityScores(stored.abilityScores, modelLibrary);
  const abilityScores = abilitySync.scores;
  const typeOverrides = stored.typeOverrides && typeof stored.typeOverrides === "object" ? stored.typeOverrides : {};
  // 每个模型选的额度类型（R15）：通用 / 限时 / 专属，以及选了哪些窗口
  const scopes = stored.scopes && typeof stored.scopes === "object" ? stored.scopes : {};
  // 每一行用户手动指定的「总剩余额度」窗口（R12）
  const quotaPicks = stored.quotaPicks && typeof stored.quotaPicks === "object" ? stored.quotaPicks : {};
  // 「额度反算修正」：200/200 这类无方向等额比例读反后，用户按 provider|account|quota
  // 记下反向读数；它和其它本地配置一样跨刷新保留，停用供应商不清理。
  const quotaFlips = stored.quotaFlips && typeof stored.quotaFlips === "object" ? stored.quotaFlips : {};
  const perUnitDefaults = perUnitDefaultsOf(stored);

  let data;
  try {
    // 估算缓存：上次刷新存下来的样本换算率。样本这次没取到时直接沿用，
    // 页面不必等一次重新读取才显示数字。
    const estimateCache = await readJSONFile(ESTIMATES);
    data = collect({
      providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix,
      typeOverrides, scopes, quotaPicks, perUnitDefaults, quotaFlips,
      estimateCache: estimateCache && typeof estimateCache.models === "object" ? estimateCache.models : null,
    });
  } catch (err) {
    log.error("collect failed", { msg: err?.message, stack: String(err?.stack || "").split("\n").slice(0, 4).join(" | ") });
    try {
      await writeVersion({ hash: await currentHash(), at: "", rows: 0, ok: false, reason, ms: Date.now() - t0, error: "collect failed: " + (err?.message || err) });
    } catch {}
    return null;
  }
  enrichProviderMetadata(data.rows, pluginProviders);

  // 配置指纹只在这里计算；完整产物落盘后才写进 state。
  const key = routingKey(stored);

  // 每模型的平均首字延迟，路由「速度优先」用；t/s 是解码速度，压缩模型列表用。
  // 解码窗口 = 总耗时 - 首字耗时；和 magpie 自己的 Speed() 同一口径。
  const ttft = new Map();
  const tps = new Map();
  for (const [k, cell] of Object.entries(ix.all || {})) {
    if (cell.msN && cell.ttftN) ttft.set(k, cell.ttft / cell.ttftN);
    const out = Number(cell.out || 0);
    const window = Number(cell.ms || 0) - Number(cell.ttft || 0);
    if (out > 0 && window > 100) {
      const value = out / (window / 1000);
      if (Number.isFinite(value) && value > 0 && value <= 50000) tps.set(k, value);
    }
  }
  const ttftOf = (pid, mid) => {
    for (const k of [pid + "|" + accountOf(pid) + "|" + mid, pid + "||" + mid]) if (ttft.has(k)) return Math.round(ttft.get(k));
    return null;
  };
  const tpsOf = (pid, mid) => {
    for (const k of [pid + "|" + accountOf(pid) + "|" + mid, pid + "||" + mid]) if (tps.has(k)) return tps.get(k);
    return null;
  };
  const libraryIndex = createModelIndex(modelLibrary);
  // 指纹测试指定的「实际模型」：能力与价格按它去模型库比对，而不是原 ID。
  const actualModels = stored.actualModels && typeof stored.actualModels === "object" ? stored.actualModels : {};
  for (const r of data.rows) for (const m of r.models) {
    m.ttft = ttftOf(r.providerId, m.id) ?? ttftOf(r.providerId, m.apiId);
    m.tps = tpsOf(r.providerId, m.id) ?? tpsOf(r.providerId, m.apiId);
    m.account = r.account;
    // 指纹按供应商测试，结论写的是 provider||model：所有账号共用这一条。
    const rep = actualModels[r.key + "|" + m.id] || actualModels[r.providerId + "||" + m.id] || null;
    m.actual = rep && rep.id ? { id: String(rep.id), name: String(rep.name || rep.id), at: num(rep.at) || 0 } : null;
    const probe = m.actual ? { ...m, id: m.actual.id, apiId: m.actual.id, name: m.actual.name } : m;
    const lib = libraryIndex.lookup(probe);
    const metrics = modelMetrics(probe, lib);
    // 页面按 m.id 保存人工值；宿主查找时先按 apiId 再按 id，两者都命中即一致。
    const manualAbility = scoreOf(r.providerId, m.apiId, abilityScores) != null
      ? scoreOf(r.providerId, m.apiId, abilityScores)
      : scoreOf(r.providerId, m.id, abilityScores);
    m.price = m.type === "free" ? 0 : metrics.price;
    m.libraryAbility = metrics.intelligence;
    m.intelligence = manualAbility != null ? manualAbility : metrics.intelligence;
    m.abilitySource = manualAbility != null ? "manual" : metrics.intelligence != null ? "library" : "";
    m.context = metrics.context;
    m.libraryId = metrics.libraryId;
    m.releaseDate = metrics.releaseDate;
    m.releasedAt = metrics.releasedAt;
  }
  const visibleGroups = (providersJson.groups || []).filter((g) => g.hidden !== true);
  // 模型数必须按 magpie 的真实成员算：members 点名 + match 规则匹配，
  // 不能只数 placed。placed 只是顺序；match 组以前全被显示成 0。
  const resolvedPreview = previewGroups(visibleGroups, data.rows)
    .map((g) => ({ ...g, modelCount: (g.models || []).length }));
  const countByGroup = new Map(resolvedPreview.map((g) => [String(g.id), g.modelCount]));
  const publicGroups = visibleGroups.map((g) => ({
    id: g.id, name: g.name, hidden: false, match: g.match || [], placed: g.placed || [],
    members: g.members || [],
    routing: g.routing || "order", affinity: g.affinity || "", context: g.context || 0,
    levels: g.levels || [], unlists: g.unlists !== false,
    modelCount: countByGroup.get(String(g.id)) || 0,
    // 批量编辑要能看到并改回 magpie 路由组的其它设置；keys/accounts 是凭据，不公开。
    note: g.note || "", sink: g.sink === true, noSink: g.noSink === true,
    firstToken: g.firstToken || 0, patience: g.patience || 0, off: g.off || [],
    pick: g.pick || "", review: g.review || "", rules: g.rules || [],
    classifier: g.classifier || "", classifierMore: g.classifierMore || [],
    classifyPrompt: g.classifyPrompt || "", classifyImage: g.classifyImage === true,
    effort: g.effort || "", compact: g.compact || 0, fast: g.fast || [], ultra: g.ultra || [],
    weights: g.weights || {}, effortMaps: g.effortMaps || {}, family: g.family || "",
    redact: g.redact || "", template: g.template || "", disabled: g.disabled === true,
  }));
  const groupPlans = normalizeGroupPlans(stored.groupPlans).map((p) => ({
    ...p,
    modified: externallyModified(p, visibleGroups, st.groupSnapshots?.[p.id] || []),
    groups: previewGroupPlan(p, { rows: data.rows, currentGroups: visibleGroups, library: modelLibrary }).map((g) => ({ id: g.id, name: g.name, count: (g.placed || []).length, existing: g.existing === true })),
  }));

  // 路由组的池子与「预览路由顺序」都要用，先算好，payload 和 routing.mjs 共用同一份。
  let routingData = null;
  try {
    const { pools, provs, modelInfo } = buildPools(providersJson, data.rows);
    const avoid = await recentProviderAvoid(join(cfg, "usage.jsonl"), t0);
    // magpie 里还写着旧键的路由组：把旧键继续供着，别让它们掉回「按顺序」。
    const served = new Set(schemes.map((x) => x.slug));
    const aliases = [];
    for (const g of visibleGroups) {
      const raw = String(g?.routing || "").trim();
      const slug = raw.startsWith("IR/") ? raw.slice(3) : raw;
      // endurance 是改名前的键：旧路由组仍写着它，补一个隐藏别名即可。
      // 旧组里可能写着 IR/smart 或 IR/endurance；两者都补成不可枚举别名：
      // 运行时查得到，路由方式选择器不会多出一个 IR/Smart。
      if ((slug === "endurance" || slug === "smart") && !served.has(slug)) aliases.push(slug);
    }
    const compactGroupId = String(st.compressGroup || "ir-compress");
    const compactGroup = visibleGroups.find((g) => g && g.id === compactGroupId && Array.isArray(g.members) && g.members.length > 0);
    const compactGroupRules = visibleGroups.filter((g) => g && g.id !== compactGroupId && Array.isArray(g.rules) && g.rules.some((r) => r && r.compact === true)).map((g) => g.id);
    const compactGroups = {};
    const compactNames = {};
    for (const g of visibleGroups) if (g && g.name) compactNames[g.name] = (compactNames[g.name] || 0) + 1;
    for (const g of visibleGroups) {
      if (!g || !g.id) continue;
      compactGroups[g.id] = g.id;
      // 同名组在 magpie 里本来就不确定；不把歧义名字当成组，避免误判。
      if (g.name && compactNames[g.name] === 1) {
        compactGroups[g.name] = g.id;
        compactGroups[String(g.name).toLowerCase()] = g.id;
      }
    }
    const compact = {
      enabled: st.compressOn === true && !!compactGroup,
      group: compactGroup ? compactGroup.id : "",
      groupRules: compactGroupRules,
      groups: compactGroups,
    };
    routingData = buildRoutingData(schemes, pools, provs, {
      enabled: stored.settings?.upstreamGuard === true,
      keywords: Array.isArray(stored.settings?.upstreamKeywords) ? stored.settings.upstreamKeywords : ["API不可调用"],
      limit: num(stored.settings?.upstreamLimit) || 100,
      // 两张卡各管各的：正文检测只看 upstreamGuard，错误包装只看 messageGuard。
      // 以前 messageGuard 缺省时跟随 upstreamGuard，页面上两个开关于是「一起亮、
      // 一起灭」，想只开一个也做不到。老配置由页面在第一次打开设置页时补成显式值。
      messageEnabled: stored.settings?.messageGuard === true,
      messageKeywords: Array.isArray(stored.settings?.messageKeywords) ? stored.settings.messageKeywords : [],
      messageStatuses: Array.isArray(stored.settings?.messageStatuses) ? stored.settings.messageStatuses.map(num).filter((x) => x != null) : undefined,
    }, avoid, modelInfo, [...new Set(aliases)], compact, {
      // 上游异常后 agent 把同一条请求原样重发时，中间件把它改到同组没报错的模型。
      enabled: false, // 安全撤回：忽略旧 retryRoute 配置，不生成可用重发器
      windowMs: 300000,
    });
  } catch (err) {
    log.error("routing data failed", { msg: err?.message });
  }

  const payload = {
    v: VERSION,
    at: data.generatedAt,
    units: data.units,
    archiveOn: data.archiveOn,
    reqCap: data.reqCap,
    minReq: data.minReq,
    staleDays: data.staleDays,
    schemes,
    main: MAIN,
    sub: SUB,
    typeNames: TYPE_NAMES,
    ruleColumns: RULE_COLUMNS,
    typeOverrides,
    scopes,
    quotaPicks,
    quotaFlips,
    perUnitDefaults,
    // 指纹测试指定的「实际模型」：页面据此显示，宿主据此换用实际模型比对能力与价格。
    actualModels,
    // 人工能力指数（按 provider|apiId 保存）及当前模型库依赖；宿主已按比例同步。
    abilityScores,
    groupPlans,
    // 指纹参考库：只报已知的构建时间，页面不会为了看这个去读/下载参考库。
    fpBank: st.fpBank || null,
    currentGroups: publicGroups,
    // 压缩模型是本机保存的选择，不从 magpie 路由组规则反推。group 为 false 时
    // 页面会显示「保存」（旧版写过的规则还没迁移成插件组）。
    compressSaved: {
      on: typeof st.compressOn === "boolean" ? st.compressOn : (Array.isArray(st.compressModels) && st.compressModels.length > 0),
      models: normalizeCompressRefs(st.compressModels, data.rows),
      group: publicGroups.some((g) => g.id === st.compressGroup && Array.isArray(g.members) && g.members.length > 0),
    },
    routingData,
    // 轻量组清单：保留同一供应商的多个模型及嵌套成员，页面按需再算顺序。
    previewGroups: resolvedPreview,
    modelLibrary: modelLibrary ? { fetchedAt: modelLibrary.fetchedAt, count: modelLibrary.count, dataDate: modelLibrary.dataDate, updatedAt: modelLibrary.updatedAt } : null,
    // rows 不带 ttft，避免每次请求的轻微延迟变化弄脏缓存；页面与路由
    // 都从上面的 routingData.modelInfo 读取 magpie 已计算的平均首字延迟。
    rows: data.rows.map((r) => ({
      ...r,
      models: r.models.map((m) => {
        const { ttft, ...rest } = m;
        return rest;
      }),
    })),
    logFile: LOG_FILE,
  };

  // data.js 不带 at：数据没变时内容完全一致，writeIfChanged 就不会反复擦磁盘。
  const body = { ...payload };
  delete body.at;
  const bodyJson = JSON.stringify(body).replace(/</g, "\\u003c");
  const hash = createHash("sha1").update(bodyJson).digest("hex").slice(0, 16);
  const wroteData = await writeIfChanged(DATA_JS, "window.__IR_DATA__ = " + bodyJson + ";\n");
  // 估算缓存跟数据同一轮写：内容没变时不写盘。
  try { await writeEstimates(data.estimates); } catch (err) { log.warn("estimate cache failed", { msg: err?.message }); }
  // 指纹历史页面文件：只在缺失或内容变化时写，页面打开标签页就能读到。
  try { await publishFingerprints(); } catch (err) { log.warn("fingerprint publish failed", { msg: err?.message }); }
  // 中间件：只有方案/池子/额度真的变了才重写。
  // 必须在版本文件之前写完：版本文件是「这次刷新已完成」的信号，
  // 页面和 boot 跳过都靠它判断，先写版本会让别人读到还没有 routing.mjs 的中间态。
  let routingSaved = true;
  if (routingData) {
    try { await writeIfChanged(ROUTING_MJS, routingSource(routingData)); }
    catch (err) { routingSaved = false; log.error("routing source failed", { msg: err?.message }); }
  } else routingSaved = false;

  // 数据与中间件都成功落盘后才记配置键；版本文件是完成信号，也必须先写完。
  // 任何一步失败都不推进 key，config watcher 下一拍才会重试。
  const versionExists = existsSync(VERSION_JS);
  const prevHash = versionExists ? await currentHash() : "";
  if (reason === "manual" || reason === "config" || wroteData || !versionExists || prevHash !== hash) {
    await writeVersion({ hash, at: payload.at, rows: data.rows.length, ok: routingSaved, reason, ms: Date.now() - t0,
      error: routingSaved ? undefined : "routing source write failed" });
  }

  try {
    if (routingSaved) {
      st.lastKey = key;
      st.lastConfigKey = key;
      st.pluginVersion = VERSION;
      await mutateState((s) => { s.lastKey = key; s.lastConfigKey = key; s.pluginVersion = VERSION; });
    }
  } catch (err) { log.warn("state write failed", { msg: err?.message }); }

  // 余额兜底：默认关闭。开启后只在 boot/manual 时问一次，
  // 避免自动探测反过来触发 magpie 的全量额度刷新。
  const probeEnabled = (stored.settings && stored.settings.balanceProbe === true) || stored.balanceProbe === true;
  if (probeEnabled && (reason === "manual" || reason === "boot")) {
    try {
      const probedAt = st.probedAt || (st.probedAt = {});
      const due = dueForProbe({ ix, rows: data.rows, probedAt });
      if (due.length) {
        if (await probeOnce(cfg, due, Date.now(), probedAt, log.info)) {
          await mutateState((s) => { s.probedAt = { ...probedAt }; });
        }
      }
    } catch (err) { log.error("probe failed", { msg: err?.message }); }
  }

  // 记下读取前看到的目录/额度指纹：下次 boot 只要它们没变就继续跳过。
  try {
    st.quotaSig = quotaSig;
    st.providerSig = providerSig;
    await mutateState((s) => { s.quotaSig = quotaSig; s.providerSig = providerSig; });
  } catch {}

  log.info("refresh", {
    reason, rows: data.rows.length,
    models: data.rows.reduce((s, r) => s + r.models.length, 0),
    changed: wroteData, hash, ms: Date.now() - t0,
  });
  return payload;
}

// ---------------------------------------------------------------- 手动刷新 watcher
function normPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
// 在 plugins.json 里找本插件的 options：本地安装按 spec 路径匹配；
// npm 安装时 spec 是包名，退回按我们独有的 irRefreshAt 字段匹配。
function ownOptions(pluginsJson) {
  const list = pluginsJson && Array.isArray(pluginsJson.plugins) ? pluginsJson.plugins : [];
  const mine = normPath(DIR);
  let fallback = null;
  for (const p of list) {
    const o = p && p.options && typeof p.options === "object" ? p.options : null;
    if (!o) continue;
    if (normPath(p.spec) === mine) return o;
    if (o.irRefreshAt != null && fallback === null) fallback = o;
  }
  return fallback;
}

// options.set 可能删除旧字段；Object.assign  alone 会留下陈旧值，导致
// 配置指纹永远对不上。保留进程自己的 configDir，其余以最新文件为准。
function applyOwnOptions(target, source, configDir) {
  for (const key of Object.keys(target)) {
    if (key !== "configDir" && !Object.prototype.hasOwnProperty.call(source, key)) delete target[key];
  }
  Object.assign(target, source);
  target.configDir = configDir;
}

const USER_ACTIONS = Object.freeze({
  irFingerprint: "fingerprint.start", irFingerprintCancel: "fingerprint.cancel",
  irRefreshAt: "data.refresh", irFpBankRefreshAt: "fingerprint.bank.refresh",
  irLibraryRefreshAt: "model-library.refresh", irGroupCommit: "route-groups.save",
  irGroupEdit: "route-groups.edit", irCompressRule: "compression.save",
  schemes: "routing-schemes.save", settings: "setting.change",
  typeOverrides: "billing-type.change", perUnitDefaults: "estimate-default.change",
  quotaPicks: "quota-window.change", scopes: "quota-scope.change", groupPlans: "route-plan.change",
});
function canonicalOption(value) {
  if (Array.isArray(value)) return value.map(canonicalOption);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalOption(value[key]);
    return out;
  }
  return value;
}
function optionDigest(value) {
  let text = "";
  try { text = JSON.stringify(canonicalOption(value)); } catch {}
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}
function optionAuditMap(options) {
  const out = {};
  for (const [key, value] of Object.entries(options || {})) {
    if (key === "configDir" || key === "irResumeAt" || key.endsWith("PollMs")) continue;
    // 设置与逐模型覆盖展开到第二级，日志能直接指出哪个开关 / 模型变了；
    // 只保存散列和键名，不写任何选项值、图片、密钥或正文。
    if (["settings", "typeOverrides", "perUnitDefaults", "quotaPicks", "scopes"].includes(key) && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [sub, v] of Object.entries(value)) out[key + "." + sub] = optionDigest(v);
    } else out[key] = optionDigest(value);
  }
  return out;
}
async function auditOptions(options) {
  const st = await loadState();
  const next = optionAuditMap(options);
  const prev = st.optionAudit;
  if (prev && typeof prev === "object") {
    const keys = [...new Set([...Object.keys(prev), ...Object.keys(next)])].filter((key) => prev[key] !== next[key]);
    for (const key of keys.slice(0, 30)) {
      const root = key.split(".")[0];
      log.op(USER_ACTIONS[root] || "option.change", { key });
    }
    if (keys.length > 30) log.op("option.change", { count: keys.length - 30, more: true });
  }
  if (JSON.stringify(prev || {}) !== JSON.stringify(next)) await mutateState((s) => { s.optionAudit = next; });
}

async function cleanTempFiles() {
  const stale = Date.now() - TMP_MAX_AGE_MS;
  for (const dir of [DIR, PAGE]) {
    let names = [];
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".tmp")) continue;
      const f = join(dir, name);
      try {
        const s = await stat(f);
        if (s.mtimeMs >= stale) continue;
        await unlink(f);
        log.info("removed stale temp", { path: f });
      } catch {}
    }
  }
}

// ---------------------------------------------------------------- 页面任务状态
let jobsCache = null;
let jobQueue = Promise.resolve();
function updateJob(kind, patch, epoch = null) {
  jobQueue = jobQueue.then(async () => {
    if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return;
    if (!jobsCache) jobsCache = readJSON(JOBS) || {};
    const previous = jobsCache[kind] || {};
    jobsCache[kind] = { ...previous, ...patch, updatedAt: Date.now() };
    if (patch.phase && patch.phase !== previous.phase) {
      log.op("job." + kind, { phase: patch.phase, token: patch.token ?? previous.token ?? null,
        providerId: patch.providerId || previous.providerId || "", modelId: patch.modelId || previous.modelId || "" });
    }
    await writeAtomic(JOBS, JSON.stringify(jobsCache, null, 1));
    await writeIfChanged(JOBS_JS, "window.__IR_JOBS__ = " + JSON.stringify(jobsCache).replace(/</g, "\\u003c") + ";\n");
  }).catch((err) => log.warn("job status failed", { msg: err?.message }));
  return jobQueue;
}

let libraryBusy = false;
async function manageModelLibrary(options, force, run) {
  if (options.disableModelLibrary || libraryBusy) return;
  libraryBusy = true;
  let lastWrite = 0;
  try {
    const st = await loadState();
    const progress = (p) => {
      const now = Date.now();
      if (p.phase === "downloading" && now - lastWrite < 180) return;
      lastWrite = now;
      void updateJob("library", p);
    };
    // known 是上次记录的模型库指纹：一致时只读文件头部就不再解析 400KB 正文。
    const result = await ensureModelLibrary({ file: MODEL_LIBRARY, force, onProgress: progress, known: st.libraryMeta || null });
    const meta = result.meta || (result.data ? { fetchedAt: result.data.fetchedAt, count: result.data.count } : null);
    // 只有拿到完整指纹才记，避免写入 null 后快速路径永远不匹配、反复全量解析。
    if (meta && meta.mtimeMs != null && meta.size != null) {
      st.libraryMeta = { fetchedAt: meta.fetchedAt, count: meta.count, mtimeMs: meta.mtimeMs, size: meta.size };
      await mutateState((s) => { s.libraryMeta = { ...st.libraryMeta }; });
    }
    await updateJob("library", result.error ? { phase: "error", error: result.error, hasCache: !!result.data }
      : { phase: "ready", error: "", fetchedAt: meta?.fetchedAt || null, count: meta?.count || 0, downloaded: result.downloaded });
    if (result.downloaded) await run("manual", { forceSave: true });
  } finally { libraryBusy = false; }
}

let groupBusy = false;
async function manageGroupCommit(options, run) {
  const req = options?.irGroupCommit;
  const token = num(req?.token) || 0;
  if (!token) return;
  const st = await loadState();
  if (token <= (num(st.lastGroupCommit) || 0)) return;
  if (groupBusy) return;
  groupBusy = true;
  await updateJob("groups", { phase: "saving", token, error: "" });
  try {
    const file = join(options.configDir, "providers.json");
    const beforeText = await readFile(file, "utf8");
    const before = JSON.parse(beforeText);
    const plans = normalizeGroupPlans(req.plans);
    const library = await readModelLibrary(MODEL_LIBRARY);
    // 先用最近生成的行数据做精确 placed 匹配；保存动作随后会强制刷新。
    const pluginProviders = (await readJSONFile(join(options.configDir, "plugin-providers.json"))) || [];
    const data = await collect({ providersJson: before, pluginProviders,
      quota: (await readJSONFile(join(options.configDir, "quotas.json"))) || {}, quotaHistory: {}, creditsDaily: {}, settings: {}, ix: { days: {}, all: {} },
      typeOverrides: options.typeOverrides || {}, scopes: options.scopes || {}, quotaPicks: options.quotaPicks || {},
      perUnitDefaults: perUnitDefaultsOf(options) });
    enrichProviderMetadata(data.rows, pluginProviders);
    const committed = commitGroupPlans(before, plans, st.groupSnapshots || {}, { rows: data.rows, currentGroups: before.groups || [], library });
    const latest = await readFile(file, "utf8");
    if (latest !== beforeText) throw new Error("路由组刚在 magpie 中变化，请重新打开方案后再保存");
    await mkdir(join(DIR, "backups"), { recursive: true });
    await writeFile(join(DIR, "backups", "providers-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), beforeText, "utf8");
    await writeAtomic(file, JSON.stringify(committed.providersJson, null, 2) + "\n");
    st.groupSnapshots = committed.snapshots;
    st.lastGroupCommit = token;
    await mutateState((s) => { s.groupSnapshots = committed.snapshots; s.lastGroupCommit = token; });
    clearFileCache();
    const count = Object.values(committed.snapshots).reduce((n, list) => n + list.length, 0);
    await updateJob("groups", { phase: "done", token, count, error: "" });
    await run("manual", { forceSave: true });
  } catch (err) {
    st.lastGroupCommit = token;
    await mutateState((s) => { s.lastGroupCommit = token; });
    await updateJob("groups", { phase: "error", token, error: err?.message || String(err) });
  } finally { groupBusy = false; }
}

let groupEditBusy = false;
// 「当前 magpie 路由组」的批量编辑：只改选中的、未隐藏的组，写前备份并原子替换。
// 设置项覆盖 magpie 路由组编辑器里能改的字段；placed / members 是成员内容，
// keys / accounts 是凭据，不在这里批量改。
const GROUP_EDIT_FIELDS = [
  "routing", "affinity", "context", "unlists", "hidden", "match", "levels",
  "note", "family", "effort", "classifier", "classifierMore", "classifyPrompt",
  "pick", "review", "sink", "noSink", "firstToken", "patience", "classifyImage", "compact",
  "off", "fast", "ultra", "disabled", "redact", "template",
  "rules", "weights", "effortMaps",
];
const GROUP_LIST_FIELDS = new Set(["match", "levels", "off", "fast", "ultra", "classifierMore"]);
const GROUP_INT_FIELDS = new Set(["context", "firstToken", "patience", "compact"]);
const GROUP_BOOL_FIELDS = new Set(["unlists", "hidden", "sink", "noSink", "classifyImage", "disabled"]);
const GROUP_STRING_FIELDS = new Set(["routing", "affinity", "note", "family", "effort", "classifier", "classifyPrompt", "pick", "review", "redact", "template"]);
const GROUP_JSON_FIELDS = new Set(["rules", "weights", "effortMaps"]);
const GROUP_AFFINITIES = new Set(["", "session", "turn", "off", "strict"]);
async function manageGroupEdit(options, run) {
  const req = options?.irGroupEdit;
  const token = num(req?.token) || 0;
  if (!token) return;
  const st = await loadState();
  if (token <= (num(st.lastGroupEdit) || 0)) return;
  if (groupEditBusy) return;
  groupEditBusy = true;
  await updateJob("groupsEdit", { phase: "saving", token, error: "" });
  try {
    const file = join(options.configDir, "providers.json");
    const beforeText = await readFile(file, "utf8");
    const before = JSON.parse(beforeText);
    const ids = new Set(Array.isArray(req.ids) ? req.ids.map(String) : []);
    if (!ids.size) throw new Error("没有选中路由组");
    const patch = req.patch && typeof req.patch === "object" ? req.patch : {};
    let changed = 0;
    for (const g of before.groups || []) {
      if (g.hidden === true || !ids.has(String(g.id))) continue;
      for (const field of GROUP_EDIT_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
        const value = patch[field];
        if (GROUP_LIST_FIELDS.has(field)) {
          const list = Array.isArray(value) ? value : (typeof value === "string" ? value.split(/[,\n]/) : []);
          const clean = list.map((x) => String(x).trim()).filter(Boolean);
          if (!clean.length) continue;
          if (field === "match") {
            const bad = clean.find((p) => !p.includes("*") && !/^(re|free):/.test(p));
            if (bad) throw new Error("匹配规则必须含 *，或以 re: / free: 开头：" + bad);
          }
          g[field] = clean;
        } else if (GROUP_INT_FIELDS.has(field)) {
          const n = num(value);
          if (n == null || n < 0) continue;
          g[field] = Math.round(n);
        } else if (GROUP_BOOL_FIELDS.has(field)) {
          const on = value === true || value === "true";
          const off = value === false || value === "false";
          if (!on && !off) continue;
          g[field] = on;
          if (field === "sink" && on) g.noSink = false;
          if (field === "noSink" && on) g.sink = false;
        } else if (GROUP_STRING_FIELDS.has(field)) {
          if (typeof value !== "string" || !value.trim()) continue;
          const text = value.trim();
          if (field === "affinity" && !GROUP_AFFINITIES.has(text)) throw new Error("未知的会话保持方式：" + text);
          g[field] = text;
        } else if (GROUP_JSON_FIELDS.has(field)) {
          let parsed = value;
          if (typeof value === "string") {
            if (!value.trim()) continue;
            try { parsed = JSON.parse(value); }
            catch { throw new Error((GROUP_EDIT_FIELDS.includes(field) ? field : "字段") + " 不是合法 JSON"); }
          }
          if (field === "rules" && !Array.isArray(parsed)) throw new Error("rules 必须是 JSON 数组");
          if ((field === "weights" || field === "effortMaps") && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
            throw new Error(field + " 必须是 JSON 对象");
          }
          g[field] = parsed;
        }
      }
      changed++;
    }
    if (!changed) throw new Error("选中的路由组都已隐藏或删除");
    const latest = await readFile(file, "utf8");
    if (latest !== beforeText) throw new Error("路由组刚在 magpie 中变化，请重试");
    await mkdir(join(DIR, "backups"), { recursive: true });
    await writeFile(join(DIR, "backups", "providers-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), beforeText, "utf8");
    await writeAtomic(file, JSON.stringify(before, null, 2) + "\n");
    st.lastGroupEdit = token;
    await mutateState((s) => { s.lastGroupEdit = token; });
    clearFileCache();
    await updateJob("groupsEdit", { phase: "done", token, count: changed, error: "" });
    await run("manual", { forceSave: true });
  } catch (err) {
    st.lastGroupEdit = token;
    await mutateState((s) => { s.lastGroupEdit = token; });
    await updateJob("groupsEdit", { phase: "error", token, error: err?.message || String(err) });
  } finally { groupEditBusy = false; }
}

// ---------------------------------------------------------------- 模型指纹
// 指纹测试是页面上显式发起的动作：没点过「开始测试」就一个网络请求都不发，
// 也不写 magpie 的任何文件。历史记录只留在插件目录里，最多 100 条。
async function readFingerprints() {
  const data = readJSON(FINGERPRINTS);
  const records = data && Array.isArray(data.records) ? data.records : [];
  return records.filter((r) => r && typeof r === "object");
}
async function publishFingerprints(force) {
  const records = await readFingerprints();
  const text = "window.__IR_FINGERPRINTS__ = " + JSON.stringify({ v: 1, records, limit: FP_HISTORY }).replace(/</g, "\\u003c") + ";\n";
  if (!force && existsSync(FINGERPRINTS_JS)) {
    try { if ((await readFile(FINGERPRINTS_JS, "utf8")) === text) return; } catch {}
  }
  await writeIfChanged(FINGERPRINTS_JS, text);
}
async function writeFingerprints(records) {
  await writeAtomic(FINGERPRINTS, JSON.stringify({ v: 1, updatedAt: Date.now(), records: records.slice(0, FP_HISTORY) }));
  await publishFingerprints(true);
}

// 指纹历史的删除/清空：页面写一个动作 token，这里按 token 去重后执行。
async function manageFingerprintAction(options) {
  const req = options?.irFingerprintAction;
  const token = num(req?.token) || 0;
  if (!token) return;
  const st = await loadState();
  if (token <= (num(st.lastFpAction) || 0)) return;
  st.lastFpAction = token;
  await mutateState((state) => { state.lastFpAction = token; });
  try {
    let records = await readFingerprints();
    const before = records.length;
    if (req.action === "clear") records = [];
    else if (req.action === "delete") records = records.filter((r) => num(r.at) !== num(req.at));
    if (records.length === before) return;
    await writeFingerprints(records);
    await updateJob("fingerprints", { phase: "done", count: records.length, updatedAt: Date.now() });
  } catch (err) {
    log.warn("fingerprint history action failed", { msg: err?.message });
  }
}

// ---------------------------------------------------------------- 长任务（指纹 / 参考库）
// 指纹测试与参考库更新要跑几十秒到几分钟，而 magpie 的插件宿主是所有插件
// 共用的一个 Bun 进程：任何一次 options.set（本插件页面自己写选项也算）都会
// 重启它，正在飞的请求跟着断掉，magpie 侧记为 499。所以这两个任务按「可续跑」
// 来做：
//   * 运行状态写进 .ir-fp-run.json，每拿到一条样本就落一次盘；
//   * 只有终局（完成 / 取消 / 失败）才把 token 记成已处理，被打断就接着跑；
//   * 运行中有心跳，别的宿主据此判断前任还在不在，超时了才接手；
//   * 绝不 await 进 boot：否则 data-version.js 不更新，页面永远停在旧数据。
// 宿主被 dispose 之后，后台任务（指纹、参考库）可能还在 await 里；它们
// 醒来后不能再写 state / job / 页面数据，否则下一个宿主（或测试里手写
// 的 state）会被这份迟到的旧快照盖掉。
let pluginDisposed = false;
let activeHostEpoch = 0;

let stateQueue = Promise.resolve();
// 读一次 state、改完再写回：后台任务与刷新同时写 state 时不会互相覆盖。
function mutateState(fn) {
  const next = stateQueue.then(async () => {
    const st = await loadState();
    const out = await fn(st);
    await saveState(st);
    return out;
  });
  stateQueue = next.catch(() => {});
  return next;
}

const fpRunStore = fileStore(FP_RUN);
let fpTask = null;        // 本进程正在跑的指纹测试
let fpBankTask = null;    // 本进程正在跑的参考库下载

function cancelTokenOf(options) {
  return num(options?.irFingerprintCancel?.of) || 0;
}

// 只有拿到终局才把 token 记成「已处理」：中途被打断时下一次宿主还要接着跑。
function markFingerprintDone(token, epoch = null) {
  if (epoch != null && epoch !== activeHostEpoch) return Promise.resolve();
  return mutateState((st) => {
    if (epoch != null && epoch !== activeHostEpoch) return;
    if ((num(st.lastFingerprint) || 0) < token) st.lastFingerprint = token;
  });
}

// 运行中轮询 plugins.json：页面点「取消」只是写一个选项，宿主这边可能
// 正 await 着请求，只能自己看一眼。signal abort 即中断在飞的请求。
function fingerprintCancelWatch(configDir, token, parentSignal) {
  const controller = new AbortController();
  let checking = false;
  let sig = "";
  const onParentAbort = () => controller.abort(parentSignal?.reason || "restart");
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const check = async () => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try {
      const file = join(configDir, "plugins.json");
      // 之前每 150ms 读一遍并 parse 整份 options（可能带几十个路由组草稿）。
      // 取消意图只能通过重写这个文件表达，所以 mtime/size 没变就不必解析。
      const s = await stat(file).catch(() => null);
      const next = s ? s.mtimeMs + ":" + s.size : "-";
      if (next === sig) return;
      const mine = ownOptions(await readJSONFile(file));
      sig = next;
      if (cancelTokenOf(mine) === token) controller.abort("cancel");
    } catch {} finally { checking = false; }
  };
  void check();
  const timer = setInterval(check, Math.max(100, MANUAL_CANCEL_MS));
  if (timer.unref) timer.unref();
  return { signal: controller.signal, stop: () => {
    clearInterval(timer);
    parentSignal?.removeEventListener?.("abort", onParentAbort);
  } };
}

// 任务心跳：单条请求最长 90 秒，中间没有样本落盘；每 5 秒写一次 job，
// 页面据此知道「它还在跑」，不会误判成宿主已经死了。
// 只补一个 beat，不碰 phase：任务已经收尾时心跳什么也不做（否则会把
// 刚写好的 done/error 又翻回 running）。
function jobHeartbeat(kind, token, epoch = null) {
  const timer = setInterval(() => {
    const cur = jobsCache && jobsCache[kind];
    if (!cur || Number(cur.token) !== token || cur.phase !== "running") return;
    void updateJob(kind, { beat: Date.now() }, epoch);
  }, 5000);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

// 跑一次指纹测试：准备参考库 → 流式发题 → 逐条落盘 → 比对 → 写历史。
// 宿主每被杀一次，下一次 boot 都会从运行文件接着跑，只补没拿到的那几条。
async function fingerprintTask(options, run, info, hostEpoch, hostSignal) {
  const { token, providerId, modelId, modelApiId, modelName, account, rounds } = info;
  const publish = (patch) => updateJob("fingerprint", patch, hostEpoch);
  const current = () => hostEpoch === activeHostEpoch && !hostSignal.aborted;
  const refresh = (reason, opts) => current() ? run(reason, opts) : null;
  await publish({
    phase: "running", token, error: "", round: 0, total: rounds, modelId, providerId, account,
    stage: "bank", bankCached: existsSync(FP_BANK), requestsDone: 0, requestsTotal: 0, roundDone: 0, roundTotal: 0, detail: "",
  });
  // 取消监听必须在动态 import / 首次参考库下载之前建立，否则准备阶段没有取消消费者。
  const cancel = fingerprintCancelWatch(options.configDir || "", token, hostSignal);
  const stopBeat = jobHeartbeat("fingerprint", token, hostEpoch);
  const owner = newOwner(process.pid);
  let lastWrite = 0;
  const earlyAbort = async () => {
    if (cancel.signal.reason === "restart" || hostSignal.aborted || !current()) return;
    await markFingerprintDone(token, hostEpoch);
    await fpRunStore.clear();
    await publish({ phase: "cancelled", token, stage: "", round: 0, error: "", detail: "" });
    log.info("fingerprint cancelled while preparing", { token });
  };
  try {
    const fp = await import("./lib/fingerprint.mjs");
    if (cancel.signal.aborted) { await earlyAbort(); return; }
    const gateway = String(options.fingerprintGateway || FP_GATEWAY);
    // 新测试先核对账号与模型；接手的旧运行已经有 pin，就直接沿用，
    // 不重新挑账号（账号在重启期间被改名/停用也不会换人）。
    let pin = String(info.accountPin || "");
    let targetModel = providerId + "/" + (modelApiId || modelId);
    let targetAccount = account;
    if (!pin) {
      // 在加载 6.7MB 参考库之前先核对账号与模型：目标写错、账号没开、
      // 模型不在目录里时当场失败，不花额度也不做无用的解析。
      await publish({ phase: "running", token, stage: "preflight", detail: "正在核对账号与模型…" });
      const pre = await fp.preflightFingerprint({
        url: gateway, providerId, modelApiId: modelApiId || modelId, account,
        signal: cancel.signal,
      });

      if (!pre.ok) {
        // 准备阶段取消不是「测试失败」：和后面的早退一样按 cancelled 收尾，
        // 页面显示已取消，历史里不会多一条错误。
        if (pre.cancelled || pre.code === "cancelled" || cancel.signal.aborted) { await earlyAbort(); return; }
        throw new Error(pre.error);
      }
      if (cancel.signal.aborted) { await earlyAbort(); return; }
      pin = String(pre.pin || "");
      targetModel = pre.model;
      // 历史与实际模型映射用页面传的账号标识（和 rows 一致）；只有页面
      // 没给账号（单账号供应商）时才退回账号接口的显示名。
      targetAccount = account || pre.account;
      log.info("fingerprint target pinned", { providerId, model: targetModel, account: targetAccount });
    } else {
      log.info("fingerprint resumed with saved pin", { providerId, model: targetModel, account });
    }
    await publish({ phase: "running", token, stage: "bank", pinnedAccount: targetAccount, accountMatched: true });
    let bank;
    if (options.fpTestDetector) bank = { detector: options.fpTestDetector, builtAt: "2027-01-01T00:00:00.000Z" };
    else {
      // 首次下载无法注入 SDK 内部 signal；先让取消状态立即收尾，下载 promise
      // 留在后台自行结束，绝不能等它返回后才发题或把取消改写成失败。
      const loading = (options.fpTestBankLoader ? options.fpTestBankLoader(FP_BANK) : fp.loadFpDetector(FP_BANK)).then((value) => ({ value }), (error) => ({ error }));
      let notify;
      const aborted = new Promise((resolve) => {
        notify = () => resolve("aborted");
        if (cancel.signal.aborted) notify();
        else cancel.signal.addEventListener("abort", notify, { once: true });
      });
      const loaded = await Promise.race([loading, aborted]);
      cancel.signal.removeEventListener("abort", notify);
      if (loaded === "aborted") { await earlyAbort(); return; }
      if (loaded.error) throw loaded.error;
      bank = loaded.value;
    }
    if (cancel.signal.aborted) { await earlyAbort(); return; }
    if (!current()) return;
    if (bank.builtAt) {
      const meta = await fp.fpBankMeta(FP_BANK);
      const builtAt = meta?.builtAt || bank.builtAt;
      await mutateState((st) => {
        const count = meta?.count || st.fpBank?.count || 0;
        if (!st.fpBank || st.fpBank.builtAt !== builtAt || st.fpBank.count !== count) st.fpBank = { builtAt, at: Date.now(), count };
      });
    }
    log.info("fingerprint bank ready", { builtAt: bank.builtAt, stub: !!options.fpTestDetector });
    await publish({ phase: "running", token, bankAt: bank.builtAt, stage: "ready" });
    if (cancel.signal.aborted) { await earlyAbort(); return; }
    const out = await fp.runResumableFingerprint({
      store: fpRunStore, token, owner,
      meta: { providerId, modelId, modelApiId: modelApiId || modelId, modelName, account: targetAccount, accountPin: pin },
      rounds,
      detector: bank.detector,
      url: gateway,
      // 用账号接口返回的规范 id（<供应商>/<模型>）；接手续跑时沿用运行文件里的。
      model: targetModel,
      account: targetAccount,
      accountPin: pin,
      requirePin: true,
      signal: cancel.signal,
      // 并发数与样本状态逐条发布，不再按 200ms 节流：用户点取消、切模型、看完成数
      // 都依赖每一条 attempt 事件。只对纯心跳做合并，终局事件绝不延迟。
      concurrency: 3,
      onProgress: (p) => {
        const now = Date.now();
        // 样本事件不再整批丢弃：queued / running / retry / failed / done 每一条都
        // 更新页面可见的状态与完成数。只有纯心跳（没有样本字段）才做合并。
        const hasSample = p.stage === "sample" || Number.isFinite(p.requestsDone) || p.sampleState;
        if (!hasSample && now - lastWrite < 200) return;
        lastWrite = now;
        void publish({
          phase: "running", token, stage: p.stage || "round", round: p.round || 0, total: p.total || rounds,
          requestsDone: p.requestsDone || 0, requestsTotal: p.requestsTotal || 0,
          roundDone: p.roundDone || 0, roundTotal: p.roundTotal || 0, failed: p.failed || 0,
          sample: p.sample || 0, sampleState: p.sampleState || "", attempt: p.attempt || 0,
          retryDelayMs: p.retryDelayMs || 0, detail: p.sampleState === "queued" && p.retryDelayMs ? "等待重试…" : "",
        });
      },
    });
    if (!out.owned) { log.info("fingerprint owned by another host", { token }); return; }
    if (out.restarted) {
      // dispose 已中断在飞请求；释放心跳所有权，让新宿主不必等 12 秒 stale。
      const latest = await fpRunStore.read().catch(() => null);
      if (latest && latest.owner?.id === owner.id) {
        latest.owner.at = 0;
        latest.phase = "running";
        latest.stage = "retry";
        await fpRunStore.write(latest).catch(() => {});
      }
      log.info("fingerprint handed to next host", { token });
      return;
    }
    if (!current()) return;
    if (out.cancelled) {
      await markFingerprintDone(token, hostEpoch);
      await fpRunStore.clear();
      await publish({ phase: "cancelled", token, stage: "", round: 0, error: "", detail: "" });
      log.info("fingerprint cancelled", { token });
      await refresh("manual", { forceSave: true });
      return;
    }
    if (out.interrupted) {
      await publish({ phase: "running", token, stage: "retry", detail: "宿主重启打断了这一轮，正在接着跑…", error: "" });
      log.warn("fingerprint interrupted", { token });
      return;
    }
    if (out.error) {
      await markFingerprintDone(token, hostEpoch);
      await fpRunStore.clear();
      await publish({ phase: "error", token, stage: "", error: out.error });
      log.warn("fingerprint failed", { token, msg: out.error });
      await refresh("manual", { forceSave: true });
      return;
    }
    const record = fp.fingerprintRecord({
      providerId, account, modelId, modelName, rounds: out.rounds || rounds,
      decision: out.decision, prediction: out.prediction, predictionName: out.predictionName,
      results: out.results, samples: out.samples, bankAt: bank.builtAt,
    });
    const history = await readFingerprints();
    if (!current()) return;
    history.unshift(record);
    await writeFingerprints(history);
    if (!current()) return;
    await publish({
      phase: "done", token, recordAt: record.at, decision: record.decision, prediction: record.prediction,
      stage: "", requestsDone: out.samples?.length || 0, total: out.rounds || rounds, detail: "",
    });
    await markFingerprintDone(token, hostEpoch);
    if (!current()) return;
    await fpRunStore.clear();
    log.info("fingerprint done", { token, decision: record.decision, prediction: record.prediction });
    await refresh("manual", { forceSave: true });
  } finally {
    stopBeat();
    cancel.stop();
  }
}

// 运行文件已经跑到终局、只是收尾没写完（比如写完 job 就被杀）：
// 直接从运行文件补记录，不再发请求。
async function finishFromRunFile(token, runFile, hostEpoch, hostSignal) {
  const current = () => hostEpoch === activeHostEpoch && !hostSignal.aborted;
  const publish = (patch) => updateJob("fingerprint", patch, hostEpoch);
  if (runFile.phase === "done") {
    const fp = await import("./lib/fingerprint.mjs");
    const merged = fp.mergeAnalyses(runFile.rounds.map((r) => r.analysis).filter(Boolean));
    const samples = runFile.rounds.flatMap((r) => r.samples.map((s) => ({
      ok: s.state === "done", error: s.state === "done" ? null : s.error || "请求失败",
      numbers: s.numbers, expected_count: s.expected_count, ms: s.ms, model: s.model || null,
    })));
    const record = fp.fingerprintRecord({
      providerId: runFile.providerId, account: runFile.account, modelId: runFile.modelId, modelName: runFile.modelName,
      rounds: runFile.rounds.length, decision: merged.decision,
      prediction: merged.results[0]?.model || null, predictionName: merged.results[0]?.display_name || null,
      results: merged.results, samples,
    });
    const history = await readFingerprints();
    if (!current()) return;
    history.unshift(record);
    await writeFingerprints(history);
    if (!current()) return;
    await publish({ phase: "done", token, recordAt: record.at, decision: record.decision, prediction: record.prediction, stage: "", detail: "" });
  } else if (runFile.phase === "cancelled") {
    await publish({ phase: "cancelled", token, stage: "", error: "", detail: "" });
  } else {
    await publish({ phase: "error", token, stage: "", error: runFile.error || "测试失败" });
  }
  await markFingerprintDone(token, hostEpoch);
  if (current()) await fpRunStore.clear();
}

// 决定要不要开始 / 接手一次指纹测试，然后把它丢到后台。
async function manageFingerprint(options, run, hostEpoch, hostSignal) {
  const req = options?.irFingerprint;
  const token = num(req?.token) || 0;
  if (!token || fpTask || hostEpoch !== activeHostEpoch || hostSignal.aborted) return;
  const current = () => hostEpoch === activeHostEpoch && !hostSignal.aborted;
  const publish = (patch) => updateJob("fingerprint", patch, hostEpoch);
  const done = () => markFingerprintDone(token, hostEpoch);
  const clearRun = async () => { if (current()) await fpRunStore.clear(); };
  const st = await loadState();
  if (!current()) return;
  const last = num(st.lastFingerprint) || 0;
  const job = (readJSON(JOBS) || {}).fingerprint || {};
  const runFile = await readRun(FP_RUN);
  if (!current()) return;
  const sameRun = !!runFile && Number(runFile.token) === token;
  const running = sameRun && runFile.phase === "running";
  if (job.token === token && ["done", "cancelled", "error"].includes(job.phase)) {
    // 收尾做完了，只差记 token。
    await done();
    await clearRun();
    return;
  }
  if (cancelTokenOf(options) === token) {
    // 页面点过取消：清掉运行文件、把 token 记成已处理，免得下一任宿主又跑起来。
    await clearRun();
    await done();
    await publish({ phase: "cancelled", token, stage: "", round: 0, error: "", detail: "" });
    log.info("fingerprint cancelled before start", { token });
    return;
  }
  if (sameRun && runFile.phase !== "running") { await finishFromRunFile(token, runFile, hostEpoch, hostSignal); return; }
  if (!running && token <= last) {
    // 处理过、没有运行文件、job 却还挂着 running：上一个宿主死在收尾前。
    if (job.token === token && job.phase === "running") {
      await publish({ phase: "error", token, stage: "", error: "宿主重启打断了这次测试的收尾。重新点「开始测试」即可。" });
    }
    return;
  }
  const providerId = String(req?.providerId || runFile?.providerId || "").trim();
  const modelId = String(req?.modelId || runFile?.modelId || "").trim();
  if (!providerId || !modelId) {
    await done();
    await publish({ phase: "error", token, error: "请选择要测试的模型" });
    return;
  }
  const rounds = Math.max(1, Math.min(3, num(req?.rounds) || num(runFile?.rounds?.length) || 1));
  const info = {
    token, providerId, modelId, rounds,
    modelApiId: String(req?.modelApiId || runFile?.modelApiId || modelId),
    modelName: String(req?.modelName || runFile?.modelName || modelId),
    // 接手旧运行时，页面这次没带账号就沿用运行文件里的账号；
    // 已拿到的 pin 也一并沿用：宿主重启不该把测试换到另一个账号。
    account: req?.account ? String(req.account) : String(runFile?.account || ""),
    accountPin: sameRun && runFile ? String(runFile.accountPin || "") : "",
  };
  const task = (async () => {
    try { await fingerprintTask(options, run, info, hostEpoch, hostSignal); }
    catch (err) {
      if (hostSignal.aborted || hostEpoch !== activeHostEpoch) return;
      const message = String(err?.message || err || "测试失败").slice(0, 300);
      log.warn("fingerprint task failed", { msg: message });
      await markFingerprintDone(token, hostEpoch);
      await fpRunStore.clear();
      await updateJob("fingerprint", { phase: "error", token, stage: "", error: message }, hostEpoch);
    } finally { if (fpTask === task) fpTask = null; }
  })();
  fpTask = task;
}

// 「更新参考库」：只在用户点按钮时跑，下载到临时文件再原子替换，
// 失败不动旧缓存，所以断网只是更新不成功，测试照样能用。
// 宿主要是中途被杀，token 不会被记成已处理，下一次 boot 会自动再试一次；
// 连续 FP_BANK_TRIES 次都没成才停下来报错。
async function manageFpBank(options, run) {
  const token = num(options?.irFpBankRefreshAt) || 0;
  if (!token || fpBankTask) return;
  const st = await loadState();
  const last = num(st.lastFpBankToken) || 0;
  const job = (readJSON(JOBS) || {}).fpbank || {};
  const consume = (patch) => Promise.all([
    mutateState((s) => { s.lastFpBankToken = token; }),
    updateJob("fpbank", { token, ...patch }),
  ]);
  if (job.token === token && ["done", "error"].includes(job.phase)) {
    if (token > last) await mutateState((s) => { s.lastFpBankToken = token; });
    return;
  }
  if (token <= last) {
    if (job.token === token && job.phase === "running") {
      await updateJob("fpbank", { phase: "error", token, stage: "", error: "更新被宿主重启打断，状态未知；再点一次「更新参考库」即可。" });
    }
    return;
  }
  const tries = (num(st.fpBankTries?.token) === token ? num(st.fpBankTries.n) : 0) + 1;
  if (tries > FP_BANK_TRIES) {
    await consume({ phase: "error", stage: "", tries, error: "连续 " + (tries - 1) + " 次被中断或失败，先停在这里；稍后再点一次「更新参考库」。" });
    return;
  }
  await mutateState((s) => { s.fpBankTries = { token, n: tries, at: Date.now() }; });
  const prev = st.fpBank || null;
  const stopBeat = jobHeartbeat("fpbank", token);
  fpBankTask = (async () => {
    try {
      await updateJob("fpbank", { phase: "running", token, tries, stage: "download", error: "" });
      const fp = await import("./lib/fingerprint.mjs");
      const res = await fp.refreshFpBank(FP_BANK, {
        onProgress: (p) => { void updateJob("fpbank", { phase: "running", token, tries, stage: p.stage }); },
      });
      if (!res.ok) {
        await consume({ phase: "error", stage: "", tries, error: res.error || "下载失败" });
        log.warn("fingerprint bank failed", { msg: res.error, tries });
        return;
      }
      const meta = await fp.fpBankMeta(FP_BANK);
      const builtAt = meta?.builtAt || res.builtAt;
      const count = meta?.count || prev?.count || 0;
      await updateJob("fpbank", { phase: "done", token, tries, stage: "", builtAt, count, changed: !prev || prev.builtAt !== builtAt });
      await mutateState((s) => {
        s.lastFpBankToken = token;
        s.fpBank = { builtAt, at: Date.now(), count };
        s.fpBankTries = { token, n: tries, at: Date.now() };
      });
      log.info("fingerprint bank updated", { builtAt, count, tries });
      // 参考库时间写在 data.js 里：刷新一次页面才能看到新的构建时间。
      await run("manual", { forceSave: true });
    } catch (err) {
      await consume({ phase: "error", stage: "", tries, error: String(err?.message || err || "下载失败").slice(0, 300) });
    } finally { stopBeat(); fpBankTask = null; }
  })();
}

// ---------------------------------------------------------------- 上下文压缩
// 插件不再往每个路由组写 compact 规则。压缩模型保存在插件自己的状态里，
// 保存时只维护一个专用路由组 ir-compress：成员就是勾选的模型，routing 指向
// 内置的 IRCompact（按续航排序）。中间件只在「原请求没有可用的组级压缩规则」
// 时把压缩请求改到该组；组级 compact 规则仍由 magpie 自己优先处理。
let compressBusy = false;
const COMPRESS_MARK = "IR 插件：上下文压缩模型（自动维护）";
function compressSig(gid, rule) {
  return String(gid) + "|" + String(rule.use || "") + "|" + (Array.isArray(rule.more) ? rule.more.join(",") : "");
}
// 页面传 provider/model，旧页面/旧状态还可能传 provider|account|model。
// 这里只做格式归一，不猜模型别名；模型是否存在由页面列表保证。
function cleanCompressRefs(values) {
  const out = [], seen = new Set();
  for (const raw of Array.isArray(values) ? values : []) {
    let s = String(raw || "").trim();
    if (!s) continue;
    if (s.startsWith("magpie/")) s = s.slice(7);
    if (s.includes("|")) {
      const parts = s.split("|");
      if (parts.length >= 3) s = parts[0] + "/" + parts.slice(2).join("|");
    }
    if (s.indexOf("/") <= 0 || s.endsWith("/")) continue;
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}
// 页面加载时把旧状态（账号键）换成 provider/model；apiId 优先，页面才能勾上。
function normalizeCompressRefs(values, rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) for (const m of row.models || []) {
    const ref = row.providerId + "/" + (m.apiId || m.id);
    map.set(ref, ref);
    map.set(row.providerId + "/" + m.id, ref);
  }
  const out = [], seen = new Set();
  for (const raw of cleanCompressRefs(values)) {
    const ref = map.get(raw) || raw;
    if (seen.has(ref)) continue;
    seen.add(ref); out.push(ref);
  }
  return out;
}
async function manageCompressRule(options, run) {
  const req = options && options.irCompressRule;
  const token = num(req && req.token) || 0;
  if (!token) return;
  const st = await loadState();
  if (token <= (num(st.lastCompressToken) || 0)) return;
  if (compressBusy) return;
  st.lastCompressToken = token;
  await mutateState((s) => { s.lastCompressToken = token; });
  compressBusy = true;
  await updateJob("compress", { phase: "running", token, error: "" });
  try {
    const file = join(options.configDir, "providers.json");
    const beforeText = await readFile(file, "utf8");
    const before = JSON.parse(beforeText);
    if (!Array.isArray(before.groups)) before.groups = [];
    const groups = before.groups;
    const on = req.enabled === true;
    const models = cleanCompressRefs(req.models);
    const prevSigs = new Set(Array.isArray(st.compressRules) ? st.compressRules.map(String) : []);
    const prevModels = new Set(cleanCompressRefs(st.compressModels));
    // 只删插件自己写过的组级 compact 规则：签名表优先；签名表丢了但还记着
    // 上次写入的模型，就按 use/more 全在这批模型里认。用户/第三方规则不动。
    const oursRule = (g, r) => {
      if (!r || r.compact !== true) return false;
      if (prevSigs.has(compressSig(g.id, r))) return true;
      if (!prevSigs.size && prevModels.size) {
        const use = cleanCompressRefs([r.use])[0] || "";
        const more = cleanCompressRefs(r.more);
        return !!use && prevModels.has(use) && more.every((m) => prevModels.has(m));
      }
      return false;
    };
    let removedRules = 0;
    for (const g of groups) {
      if (!g || !Array.isArray(g.rules)) continue;
      const keep = [];
      for (const r of g.rules) {
        if (oursRule(g, r)) { removedRules++; continue; }
        keep.push(r);
      }
      if (keep.length !== g.rules.length) g.rules = keep;
    }
    // 找插件自己的组：状态里的 id，或带标记的组；都没有才新建。
    let gid = String(st.compressGroup || "");
    let group = groups.find((g) => g && g.id === gid) || groups.find((g) => g && g.note === COMPRESS_MARK) || null;
    if (group) gid = group.id;
    let created = 0, removedGroup = 0;
    if (!on || !models.length) {
      if (group) {
        const i = groups.indexOf(group);
        if (i >= 0) groups.splice(i, 1);
        removedGroup = 1;
        group = null;
        gid = "";
      }
    } else {
      if (!group) {
        let base = "ir-compress", n = 0, candidate = base;
        while (groups.some((g) => g && g.id === candidate)) candidate = base + "-" + (++n);
        let name = "IR 压缩模型", k = 2;
        while (groups.some((g) => g && String(g.name || "").toLowerCase() === name.toLowerCase())) name = "IR 压缩模型 " + (k++);
        group = { id: candidate, name, note: COMPRESS_MARK, members: [], match: [], placed: [], routing: "magpie-intelligent-routing/IRCompact", affinity: "turn", rules: [] };
        groups.push(group);
        gid = candidate;
        created = 1;
      }
      group.hidden = false;
      group.disabled = false;
      group.note = COMPRESS_MARK;
      group.members = models.slice();
      group.match = [];
      group.placed = models.slice();
      group.routing = "magpie-intelligent-routing/IRCompact";
      group.affinity = group.affinity || "turn";
      if (!Array.isArray(group.rules)) group.rules = [];
      group.rules = group.rules.filter((r) => !(r && r.compact === true));
    }
    const nextText = JSON.stringify(before, null, 2) + "\n";
    const changed = nextText !== beforeText;
    // 组没变但状态变了（例如组已存在、这次只是把开关打开），也必须重算
    // routing.mjs / data.js，否则中间件还会拿着旧的 enabled/group。
    const nextOn = on && models.length > 0;
    const nextGid = nextOn ? gid : "";
    const stateChanged = st.compressOn !== nextOn || String(st.compressGroup || "") !== nextGid ||
      JSON.stringify(cleanCompressRefs(st.compressModels)) !== JSON.stringify(models);
    await mutateState((s) => {
      s.compressOn = on;
      s.compressModels = models;
      s.compressGroup = on && models.length ? gid : "";
      s.compressRules = [];
    });
    if (changed) {
      await mkdir(join(DIR, "backups"), { recursive: true });
      await writeFile(join(DIR, "backups", "providers-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), beforeText, "utf8");
      await writeAtomic(file, nextText);
      clearFileCache();
    }
    if (changed || stateChanged) await run("manual", { forceSave: true });
    await updateJob("compress", { phase: "done", token, added: created, removed: removedRules + removedGroup, count: models.length, on: on && models.length > 0, error: "" });
  } catch (err) {
    await updateJob("compress", { phase: "error", token, error: String((err && err.message) || err).slice(0, 300) });
  } finally { compressBusy = false; }
}

// ---------------------------------------------------------------- 插件
export default function IntelligentRoutingPlugin(input, options) {
  // 每建一个实例就重新开放写入：magpie 在同一个进程里先后建两个实例
  // （重启、测试里换一个宿主），上一个实例留下的 dispose 标记不能挡住新的。
  pluginDisposed = false;
  const hostEpoch = ++activeHostEpoch;
  const hostAbort = new AbortController();
  const cfg = input?.directory || input?.dir || defaultConfigDir();
  const opts = { ...(options || {}), configDir: cfg };
  // 自动化测试会给一个假参考库：真库要联网下载 6.7MB，测试不能碰网络。
  // 挂成不可枚举属性，applyOwnOptions 同步 plugins.json 时不会把它删掉；
  // 页面和 plugins.json 也放不进函数，正常用户碰不到这条路径。
  if (options && typeof options.fpTestDetector === "object" && options.fpTestDetector) {
    Object.defineProperty(opts, "fpTestDetector", { value: options.fpTestDetector, enumerable: false, configurable: true, writable: true });
  }
  if (options && typeof options.fpTestBankLoader === "function") {
    Object.defineProperty(opts, "fpTestBankLoader", { value: options.fpTestBankLoader, enumerable: false, configurable: true, writable: true });
  }

  let disposed = false;
  let busy = false;
  // 忙的时候被挡下的手动刷新。手动刷新是用户显式动作，丢了就等于「点刷新没反应」，
  // 所以等这一轮结束再补跑一次；quota/config 的下一次文件变化会再触发。
  let pendingManual = null;
  const timers = [];

  const run = async (reason, readOpts) => {
    if (pluginDisposed) return null;
    if (disposed) return;
    // 固定本次刷新的配置快照；watcher 可以在刷新期间更新 opts，但不能
    // 把「用旧配置算出的结果」误记成新配置已经完成。
    const requestOptions = { ...opts };
    const requestKey = routingKey(requestOptions);
    if (busy) {
      if (reason === "manual" && !pendingManual) pendingManual = readOpts || {};
      // config watcher 每秒都会重试，不需要在这里补跑；否则它可能和
      // 组提交紧随其后的 manual 刷新抢跑，读到提交前的 providers.json。
      log.debug("refresh skipped (busy)", { reason });
      return;
    }
    busy = true;
    try {
      const result = await refresh(requestOptions, reason, readOpts);
      if (result && (await loadState()).lastConfigKey === requestKey) {
        initialRefreshDone = true;
        lastConfigKey = requestKey;
      } else if (!result) {
        // 失败时不推进 lastConfigKey；config watcher 下一拍会重试。
        log.warn("refresh did not complete", { reason, key: requestKey });
      }
    }
    catch (err) { log.error("refresh error", { reason, msg: err?.message }); }
    finally {
      busy = false;
      const pending = pendingManual;
      pendingManual = null;
      if (pending && !disposed) void run("manual", pending);
    }
  };

  // 等 magpie 起来后再干活，别挡它的启动
  const manualPollMs = num(opts.manualPollMs) || MANUAL_POLL_MS;
  let seenToken = num(opts.irRefreshAt) || 0;   // 已经处理过的手动刷新 token
  let lastConfigKey = null;                    // 完整刷新成功后看到的配置指纹
  let initialRefreshDone = false;
  const configPollMs = CONFIG_POLL_MS;
  // 宿主是短命的：options.set 之后新起的宿主也要能处理手动刷新。
  // 先看 token 是否比上次处理过的新，是的话按 manual 算（这样即使数据没变，
  // 也会写 data-version.js，页面才知道刷新完成）。
  // 待办任务与缓存新不新鲜无关：options.set 之后新起的宿主如果直接走
  // bootQuickSkip 提前返回，页面就可能一直停在「正在取消 / 正在写入」。
  // 这些函数都先比对 token，没有新动作时只多读一个小文件。
  const runPendingTasks = async () => {
    await auditOptions(opts);
    await manageGroupCommit(opts, run);
    await manageGroupEdit(opts, run);
    // 指纹与参考库是分钟级的：manageFingerprint / manageFpBank 只做判断，
    // 真正的请求在后台跑，绝不 await 进 boot（否则版本文件不更新，页面一直转）。
    await manageFingerprint(opts, run, hostEpoch, hostAbort.signal);
    await manageFingerprintAction(opts);
    await manageFpBank(opts, run);
    await manageCompressRule(opts, run);
  };
  const boot = async () => {
    if (disposed) return;
    // 先处理用户点过的动作（取消压缩规则、识别图片等），再判断缓存是否新鲜。
    try { await runPendingTasks(); } catch (err) { log.warn("pending tasks failed", { msg: err?.message }); }
    // 没有新的用户动作、缓存仍新鲜：直接返回。这条路径只读几个小文件，
    // 不解析 usage / 模型库，也不重算 40 行 × 94 个模型。
    if (await bootQuickSkip(opts)) {
      // bootFresh 已验证 state.lastConfigKey 与当前配置一致；长命宿主
      // 随后仍要靠 config watcher 发现 options.set，不能留在未初始化状态。
      initialRefreshDone = true;
      lastConfigKey = routingKey(opts);
      return;
    }
    let manual = false;
    try {
      const st = await loadState();
      const last = num(st.lastRefreshAt) || 0;
      // 上一次都没算过（last=0）时按 boot 算；只有确实比上次新才当手动刷新
      manual = last > 0 && (num(opts.irRefreshAt) || 0) > last;
    } catch {}
    await runPendingTasks();
    const libraryToken = num(opts.irLibraryRefreshAt) || 0;
    const stAfter = await loadState();
    if (libraryToken > (num(stAfter.lastLibraryToken) || 0)) {
      stAfter.lastLibraryToken = libraryToken;
      await mutateState((s) => { s.lastLibraryToken = libraryToken; });
      await manageModelLibrary(opts, true, run);
    }
    await run(manual ? "manual" : "boot");
    await manageModelLibrary(opts, false, run);
  };
  const t0 = setTimeout(boot, 80);
  if (t0.unref) t0.unref();
  timers.push(t0);

  // 手动刷新：页面把 irRefreshAt 写进 options；这里只 stat/读一个小文件。
  // 如果 magpie 在 options.set 时就重启了宿主，boot 已经把 token 记下，这里不会重复刷新。
  const watch = setInterval(async () => {
    if (disposed) return;
    try {
      const cur = await readJSONFile(join(cfg, "plugins.json"));
      const mine = ownOptions(cur);
      if (!mine) return;
      applyOwnOptions(opts, mine, cfg);   // 让设置项改完就生效，不必等宿主重启
      await runPendingTasks();
      const libraryToken = num(mine.irLibraryRefreshAt) || 0;
      const jobState = await loadState();
      if (libraryToken > (num(jobState.lastLibraryToken) || 0)) {
        jobState.lastLibraryToken = libraryToken;
        await mutateState((s) => { s.lastLibraryToken = libraryToken; });
        await manageModelLibrary(opts, true, run);
      }
      const token = num(mine.irRefreshAt) || 0;
      if (token <= seenToken) return;
      seenToken = token;
      const st = await loadState();
      if (token > (num(st.lastRefreshAt) || 0)) {
        log.info("manual refresh requested", { token });
        st.lastRefreshAt = token;
        await mutateState((s) => { s.lastRefreshAt = token; });
        await run("manual", { forceSave: true });
      }
    } catch (err) { log.warn("manual watch failed", { msg: err?.message }); }
  }, manualPollMs);
  if (watch.unref) watch.unref();
  timers.push(watch);

  // 配置新鲜度：Magpie 的 options.set 不一定重启宿主，单独约每秒读一次
  // plugins.json。首次完整刷新成功前不触发，避免与 boot/manual 重复。
  const configWatch = setInterval(async () => {
    if (disposed || !initialRefreshDone) return;
    if (busy) {
      // 配置可能在本轮刷新期间变化。重新读一次小文件并刷新 options，
      // 让随后 manual watcher / 后台刷新至少用上新配置。
      try {
        const mine = ownOptions(await readJSONFile(join(cfg, "plugins.json")));
        if (mine) applyOwnOptions(opts, mine, cfg);
      } catch {}
      return;
    }
    try {
      const cur = await readJSONFile(join(cfg, "plugins.json"));
      const mine = ownOptions(cur);
      if (!mine) return;
      const nextKey = routingKey(mine);
      if (nextKey === lastConfigKey) return;
      // 更新完整 options，但保留本进程的 configDir；它不参与配置指纹。
      applyOwnOptions(opts, mine, cfg);
      log.info("config refresh requested", { key: nextKey });
      await run("config", { forceSave: true });
    } catch (err) { log.warn("config watch failed", { msg: err?.message }); }
  }, configPollMs);
  if (configWatch.unref) configWatch.unref();
  timers.push(configWatch);

  // 供应商目录新鲜度：providers.json 是「已启用供应商 + 已启用模型」的唯一
  // 来源。以前只在配置/quota 变化时重读，用户在 magpie 里停用供应商或模型后，
  // 页面还会继续显示旧行（以及它的额度与续航）。这里每 8 秒只 stat 两个文件，
  // 内容真的变了才重算；没有变化时零解析、零写入。
  let lastProviderSig = null;
  const providerWatch = setInterval(async () => {
    if (disposed || busy) return;
    try {
      const sig = await providerSigOf(cfg);
      if (!sig) return;
      // 首拍也要和持久化签名比较：宿主重启期间供应商被停用时，不能只把
      // 当前签名记下来然后永远不刷新。
      if (lastProviderSig == null) {
        lastProviderSig = sig;
        const st = await loadState();
        if (st.providerSig && st.providerSig !== sig) {
          log.info("providers changed while booting", { sig });
          await run("config", { forceSave: true });
        }
        return;
      }
      if (sig === lastProviderSig) return;
      lastProviderSig = sig;
      log.info("providers changed", { sig });
      await run("config", { forceSave: true });
    } catch (err) { log.warn("provider watch failed", { msg: err?.message }); }
  }, PROVIDERS_POLL_MS);
  if (providerWatch.unref) providerWatch.unref();
  timers.push(providerWatch);

  // 额度新鲜度（0.5.1）：路由规则要按额度挑模型，额度晚 15 分钟就会选错。
  // 这里每 15 秒只 stat 一下 quotas.json（magpie 每次刷新额度都会重写它），
  // 指纹变了才真正重算一次；没变就是一个 stat 的成本。
  let lastQuotaRun = 0;
  const quotaWatch = setInterval(async () => {
    if (disposed || busy) return;
    try {
      const st = await loadState();
      const sig = await quotaSigOf(cfg);
      if (!sig || sig === st.quotaSig) return;
      if (Date.now() - lastQuotaRun < 3000) return;
      lastQuotaRun = Date.now();
      await run("quota");
    } catch (err) { log.warn("quota watch failed", { msg: err?.message }); }
  }, num(opts.quotaPollMs) || QUOTA_POLL_MS);
  if (quotaWatch.unref) quotaWatch.unref();
  timers.push(quotaWatch);

  // 不再每 15 分钟无条件重算：页面和数据都只按显式信号更新。
  // 配置变化 / 手动刷新 / quota 文件变化由上面的 watcher 各自触发。

  // 清掉上次异常退出留下的临时文件
  void cleanTempFiles();

  return {
    // 只留 dispose：config() / models() 会让 magpie 把这个插件当成声明供应商的
    // 插件，插件卡片上就多出一个「供应商」标签，而 IR 只提供页面与路由中间件。
    async dispose() {
      disposed = true;
      pluginDisposed = true;
      hostAbort.abort("restart");
      const pendingFingerprint = fpTask;
      if (pendingFingerprint) await Promise.race([pendingFingerprint, new Promise((resolve) => setTimeout(resolve, 2000))]);
      for (const t of timers) { clearTimeout(t); clearInterval(t); }
      timers.length = 0;
      try { await flushUsageIndex(USAGE_INDEX); } catch (err) { log.error("flush index failed", { msg: err?.message }); }
      // 排队的写入要在退出前落完：否则下一个宿主（或测试里手写的 state）
      // 会被这份迟到的旧快照盖掉。
      await jobQueue;
      await stateWrite;
      log.info("plugin disposed");
      await log.flush();
    },
  };
}
