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
import { existsSync, readFileSync, statSync, readdirSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { collect, findQuota, readUsageIndex, flushUsageIndex, readJSON } from "./lib/endurance.mjs";
import { normalizeSchemes, MAIN, SUB, TYPE_NAMES, RULE_COLUMNS } from "./lib/schemes.mjs";
import { normalizeClassification } from "./lib/classification.mjs";
import { ABILITY_SOURCES } from "./lib/ability-sources.mjs";
import { enrichClassificationRows } from "./lib/classification-models.mjs";
import { dueForProbe, probeOnce } from "./lib/probe.mjs";
import { makeLogger, readOps } from "./lib/log.mjs";
import { scanActivity, readActivityCursor, writeActivityCursor, ACTIVITY_FEATURES } from "./lib/activity-scan.mjs";
import { ensureModelLibrary, readModelLibrary, readModelLibraryMeta, MODEL_LIBRARY_TTL, createModelIndex, modelMetrics, applyLibraryRates, resolveRealModel } from "./lib/model-library.mjs";
import { acceptLibraryJob, acquireLibraryLock, isLibraryTerminal, libraryLockActive, newerLibraryJob, readLibraryLock, releaseLibraryLock, terminalLibraryJob, withLibraryGuard } from "./lib/library-job.mjs";
import { GROUP_SETTINGS } from "./lib/group-settings.mjs";
import { orderNativeGroups } from "./lib/group-order.mjs";
import { enrichGroupFilterRows } from "./lib/group-filter-enrich.mjs";
import { readNativeModelImages } from "./lib/native-image-catalog.mjs";
import { emptyQuotaLearning, quotaUsageCounters, recordQuotaSnapshot, learnQuotaIntervals, compactQuotaSnapshots } from "./lib/quota-learning.mjs";
import { addSelectedModels, chatToolGroups, reconcileSelectedModels, advanceProviderSelections, planGroupModelSync, removeExternalGroupModel, pruneChatOnlyMembers, restoreChatOnlyAutoOff } from "./lib/group-models.mjs";
import { isIRGroupId, GROUP_MEMBER_FIELDS, assertIRGroupIds, assertGroupSettingsPatch, createIRGroup, deleteIRGroups } from "./lib/group-policy.mjs";
import {renameIRGroup,renameGroupState,migrateLegacyIRGroupIds} from "./lib/group-id.mjs";
import {backupGroupState} from "./lib/group-state-backup.mjs";
import { normalizeGroupPlans, commitGroupPlans, externallyModified, previewGroupPlan } from "./lib/group-plans.mjs";
import { readAvoidInfo, AVOID_FILE } from "./lib/avoid-journal.mjs";
import { auditTree } from "./lib/middleware-audit.mjs";
import { previewGroups, buildChatOnlyByGroup, groupRoutingLayout, modelCatalog, resolveGroupEntries } from "./lib/route-preview.mjs";
import { routingPrefixFromName } from "./lib/routing-id.mjs";
import { providerCatalog, liveModelRows, normalizeModelRefs, isProviderEnabled, registeredProviderCatalog } from "./lib/model-refs.mjs";
import { hasCompactModelRule } from "./lib/compact-route.mjs";

import { normalizeAbilityScores, syncAbilityScores, scoreOf } from "./lib/ability.mjs";
import { normalizeExpiryOverrides } from "./lib/expiry-overrides.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
// magpie 注册中间件策略时用插件目录名做前缀（npm/git 安装是包名，文件夹安装
// 是文件夹名）；IR 页面、桥接和压缩组都必须用同一个前缀，不能写死 IR/。
const ROUTING_PREFIX = routingPrefixFromName(basename(DIR));
const PAGE = join(DIR, "page");
const DATA_JS = join(PAGE, "data.js");
const VERSION_JS = join(PAGE, "data-version.js");
const ROUTING_MJS = join(DIR, "routing.mjs");
const USAGE_INDEX = join(DIR, ".ir-usage-index.json");
const STATE = join(DIR, ".ir-state.json");
const LOG_FILE = join(DIR, ".ir-log.txt");
// 归档扫描游标：只记录「已经看完哪个归档」，不缓存任何事件内容。
const ACTIVITY_FILE = join(DIR, ".ir-activity.json");
const MODEL_LIBRARY = join(DIR, ".ir-model-library.json");
const LIBRARY_JOB = join(DIR, ".ir-library-job.json");
const LIBRARY_CANCEL = join(DIR, ".ir-library-cancel.json");
const LIBRARY_LOCK = join(DIR, ".ir-library-job.lock");
const LIBRARY_PROGRESS = join(PAGE, "library-progress.js");
const JOBS = join(DIR, ".ir-jobs.json");
const JOBS_JS = join(PAGE, "jobs.js");
const ESTIMATES = join(DIR, ".ir-estimates.json");
const FINGERPRINTS = join(DIR, ".ir-fingerprints.json");
const FINGERPRINTS_JS = join(PAGE, "fingerprints.js");
const FP_BANK = join(DIR, ".ir-fp-data.bin");

const FP_GATEWAY = "http://127.0.0.1:3425";
const FP_HISTORY = 100;
const ESTIMATE_TTL_MS = 30 * 86400_000;

const VERSION = "0.22.5";
const MANUAL_POLL_MS = 10_000;    // 等右上角手动刷新的信号（只读一个小文件）
const CONFIG_POLL_MS = 1000;      // options.set 不重启宿主时，尽快发现路由配置变化
const TMP_MAX_AGE_MS = 60 * 60_000;
const BOOT_MAX_AGE_MS = 5 * 60_000; // 缓存还新鲜时 boot 直接跳过（宿主是短命的）
const QUOTA_POLL_MS = 15_000;     // 只 stat quotas.json；变了才重算，保证路由看到的额度不过期
const PROVIDERS_POLL_MS = 8_000;  // 只 stat providers.json：用户在 magpie 里停用供应商/模型后尽快从页面消失
const FP_BANK_TRIES = 4;          // 「更新参考库」被宿主重启打断后，最多试几次


const log = makeLogger(LOG_FILE);

// magpie 把它的配置目录放在 input.directory；单独跑时退回默认位置。
function defaultConfigDir() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  return home ? join(home, ".config", "magpie") : "";
}
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// state 里这些键是「处理到哪个 token 了」的游标，只会往前走。
const TOKEN_KEYS = ["lastRefreshAt", "lastFingerprint", "lastFpBankToken", "lastFpAction",
  "lastLibraryToken", "lastLibraryCancel", "lastGroupCommit", "lastGroupEdit", "lastCompressToken"];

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

// 模型库进度脚本是页面直接 <script> 注入的，比 jobs.js 更「新」也更容易
// 残留旧 token。宿主写终态时必须同步它，否则 worker 崩溃后页面永远显示
// 旧文件里的 downloading。
async function readLibraryProgress() {
  try {
    const text = await readFile(LIBRARY_PROGRESS, "utf8");
    const match = text.match(/window\.__IR_LIBRARY_PROGRESS__\s*=\s*(\{[\s\S]*\});?\s*$/);
    return match ? JSON.parse(match[1]) : null;
  } catch { return null; }
}
async function writeLibraryProgress(job) {
  await writeAtomic(LIBRARY_PROGRESS, "window.__IR_LIBRARY_PROGRESS__ = " + JSON.stringify(job).replace(/</g, "\\u003c") + ";\n");
}
async function syncLibraryProgressUnlocked(job) {
  if (!job) return;
  const current = await readLibraryProgress();
  // 轮询同一份终态时不要重写进度脚本：内容一样就不擦磁盘、不触发页面重画。
  if (current && JSON.stringify(current) === JSON.stringify(job)) return;
  // 终态优先：同一 token（或更新 token）的终态必须清掉残留的 downloading；
  // 旧 token 的终态不能盖掉新一轮已经写下的进度。
  if (!current || newerLibraryJob(job, current) === job ||
      isLibraryTerminal(job) && Number(job.token || 0) >= Number(current.token || 0)) await writeLibraryProgress(job);
}
async function syncLibraryProgress(job) {
  try {
    return await withLibraryGuard(LIBRARY_JOB,async()=>{
      const authoritative=await readJSONFile(LIBRARY_JOB);
      if(authoritative&&Number(authoritative.token)>Number(job?.token))return false;
      if(authoritative?.phase==="cancelled"&&authoritative.token===job?.token&&job.phase!=="cancelled")return false;
      try { await syncLibraryProgressUnlocked(job); return true; }
      catch (err) { log.warn("library progress write failed", { msg: err?.message }); return false; }
    });
  } catch (err) {
    // 进度脚本只是展示；写不进去不能拖垮权威 job 与 jobs.js 的终态传播。
    log.warn("library progress sync failed", { msg: err?.message });
    return false;
  }
}
async function writeLibraryJob(job) {
  return withLibraryGuard(LIBRARY_JOB,async()=>{
    const current=await readJSONFile(LIBRARY_JOB);
    if(current&&Number(current.token)>Number(job.token))return false;
    if(current&&current.phase==="cancelled"&&current.token===job.token)return false;
    await writeAtomic(LIBRARY_JOB, JSON.stringify(job));
    await syncLibraryProgressUnlocked(job).catch((err)=>log.warn("library progress write failed",{msg:err?.message}));
    return true;
  });
}
async function writeLibraryJobIfAllowed(job) {
  return withLibraryGuard(LIBRARY_JOB,async()=>{
    const current = await readJSONFile(LIBRARY_JOB);
    if (current && !acceptLibraryJob(current, job)) return false;
    await writeAtomic(LIBRARY_JOB, JSON.stringify(job));
    await syncLibraryProgressUnlocked(job).catch((err)=>log.warn("library progress write failed",{msg:err?.message}));
    return true;
  });
}
async function writeLibraryCancelMarker(token, at = Date.now()) {
  await writeAtomic(LIBRARY_CANCEL, JSON.stringify({ token: Number(token) || 0, at }));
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
    await backupGroupState(DIR,cur,merged,writeAtomic);
    await writeAtomic(STATE, JSON.stringify(merged, null, 1));
  }).catch((err) => {log.warn("state write failed", { msg: err?.message });throw err;});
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
      // 缓存必须带上真实样本的 tokens/spend（实测用自身、inferred 用基准模型、
      // cached 沿用上一份）。少了它们，下次读缓存会因为没有样本而全部失效。
      tokens: num(value.tokens) || 0,
      spend: num(value.spend) || 0,
      at: num(value.at) || now,
      unit: value.unit || "", type: value.type || "", scope: value.scope || "general",
      quotaPool: value.quotaPool || "", from: value.from || null,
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
function buildRoutingData(schemes, pools, providers, guard, avoid, modelInfo, aliases, compact, retry, chatOnly, groupAbilitySources, avoidInfo, groupLayout) {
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
    // 每个避让键为什么排队尾（预览显示用）：{ until, source, status, count, hard, reason }。
    avoidInfo: avoidInfo || {},
    // 内置方案以前叫 endurance；magpie 里已保存的路由组还写着它，
    // 这些旧键指回同名策略，等用户在页面里重新保存才会换掉。
    aliases: aliases || [],
    schemes: schemes.filter((s) => s.enabled).map((s) => ({ slug: s.slug, name: s.name, enabled: true, steps: s.steps })),
    // 压缩接管：目标路由组、原路由组「压缩时优先具体模型」的规则，
    // 以及 id/名字到组 id 的映射（中间件拿到的是 agent 问的 model 原文）。
    compact: compact || { enabled: false, group: "", groupRules: [], groups: {} },
    retry: retry || { enabled: false, windowMs: 300000 },
    // 仅聊天名单：group id → ["provider|apiId"]。仅带原生能力的网关消费
    // 请求钩子的 soft-defer 提示；不改组，不在策略运行时保存请求状态。
    chatOnly: chatOnly || {},
    groupAbilitySources: groupAbilitySources || {},
    // 每个路由组直接成员的类型与供应商：策略据此把子路由组座位排到队尾。
    groupLayout: groupLayout || {},
  };
}

// Pure emitter: the isolated hook test loads this exact source without booting a host.
export function routingSource(routingData) {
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
  // Computed once per generation, not by walking every group on each request.
  const modelHints = Object.values(routingData.chatOnly || {}).some((refs) => Array.isArray(refs) && refs.length > 0);
  // 钩子始终导出，message 与 content 分别按显式开关判断；
  // 桥接只向已绑定请求附加实际 provider 的终端回执。
  const hooks = `import { makeGuard, onAccount as guardOnAccount } from "./lib/upstream-guard.mjs";
import { compactTarget, restoreAskedModel } from "./lib/compact-route.mjs";
import { createRetryRouter, restoreRetryAsked } from "./lib/upstream-retry.mjs";
import { createBridgeResponse } from "./lib/bridge-response.mjs";
// moejs 没有 Node API / fetch / 定时器，绝不能在此导入落盘模块。
// 实际终端回执由长驻 Node 桥接服务持久化；普通网关错误由宿主读 usage。
function noteGuardHit(provider, model) {
  try { markGuardHit(provider, model, 300000); } catch (e) {}
}
const BRIDGE_RESPONSE = createBridgeResponse(DATA.guard, { onHit: noteGuardHit });
const GUARD = makeGuard(DATA.guard, { onHit: noteGuardHit });
const RETRY = createRetryRouter({
  // 0.8.0 的请求文本匹配不隔离会话；安全停用，不再自动改写普通请求。
  enabled: false,
  windowMs: DATA.retry && DATA.retry.windowMs,
  pools: DATA.pools, avoid: DATA.avoid,
});
// Resolve a group hint from this hook's final body. The gateway must compare the
// returned id with its actual final group: a later middleware can still rewrite it.
function hintGroupId(model) {
  if (typeof model !== "string") return "";
  var name = model.trim();
  if (name.indexOf("magpie/") === 0) name = name.slice(7);
  if (name.slice(-4) === "[1m]") name = name.slice(0, -4);
  var explicit = name.indexOf("group/") === 0;
  if (explicit) name = name.slice(6);
  else if (name.indexOf("/") >= 0) return ""; // provider/model, never a group alias
  var colon = name.lastIndexOf(":");
  if (colon > 0 && /^(off|none|minimal|low|medium|high|xhigh|max)$/i.test(name.slice(colon + 1))) name = name.slice(0, colon);
  if (!name || explicit) return name;
  var groups = DATA.compact && DATA.compact.groups;
  if (!groups) return "";
  if (!Object.prototype.hasOwnProperty.call(groups, name)) name = name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(groups, name) && typeof groups[name] === "string" ? groups[name] : "";
}
// Same evidence as the archive scanner: tools, non-none tool_choice, or legacy functions.
function carriesTools(body) {
  return !!body && (Array.isArray(body.tools) && body.tools.length > 0 ||
    body.tool_choice != null && body.tool_choice !== "none" ||
    Array.isArray(body.functions) && body.functions.length > 0);
}
function deferChatModels(body, ctx) {
  if (!carriesTools(body)) return;
  var target=DATA.chatToolTargets && DATA.chatToolTargets[hintGroupId(body.model)];
  if(target) {body.model="group/"+target;return body;}
  return;
}
// Existing bridge/compaction/retry behavior is independent of optional native hints.
export function onRequest(body, ctx) {
  try {
    if (!ctx) ctx = {};
    var changed = BRIDGE_RESPONSE.onRequest(body, ctx);
    if (changed) body = changed;
    var target = compactTarget(body, ctx, DATA.compact);
    if (target && body && typeof body === "object") {
      var asked = String(body.model || "");
      body.model = target;
      try { if (!ctx.state) ctx.state = {}; ctx.state.irCompactAsked = asked; } catch (e) {}
      changed = body;
    } else {
      // 压缩接管优先；旧文本匹配自动改道保留空操作兼容，不可重新启用。
      changed = RETRY.onRequest(body, ctx) || changed;
    }
    if (requestModelHints) {
      // The hint alone never marks a field on body or changes the hook's return.
      try { changed = deferChatModels(changed || body, ctx) || changed; } catch (e) {}
    }
    return changed;
  } catch (e) {}
}
export function onProvider(body, ctx) {
  if (ctx && ctx.state && ctx.state.irBridge) return BRIDGE_RESPONSE.onProvider(body, ctx);
  return GUARD.onProvider(body, ctx);
}
export function onEvent(ev, ctx) {
  var out = ctx && ctx.state && ctx.state.irBridge ? BRIDGE_RESPONSE.onEvent(ev, ctx) : GUARD.onEvent(ev, ctx);
  RETRY.onEvent(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irCompactAsked) return restoreAskedModel(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irRerouteAsked) return restoreRetryAsked(out || ev, ctx);
  return out;
}
export function onResponse(reply, ctx) {
  var out = ctx && ctx.state && ctx.state.irBridge ? BRIDGE_RESPONSE.onResponse(reply, ctx) : GUARD.onResponse(reply, ctx);
  RETRY.onResponse(out || reply, ctx);
  return out;
}
export function onAccount(account, ctx) { return guardOnAccount(account, ctx); }
`;
  // onUsage 与 strategies 共用一个运行时：上游报错时把该供应商记进避让表，
  // 下一次请求就排到最后，不必等宿主重算（真异常能立即换人）。
  return `// 由 host.js 生成，请勿手改。改路由方案请在插件页面里改。
import { make, noteUsage, markGuardHit } from "./routing-core.mjs";
const DATA = ${json};
export const requestModelHints = ${modelHints};
export const strategies = make(DATA);
// 旧键只给仍写着 IR/Smart、IR/endurance、IR/IRCompact 的路由组使用。非枚举
// 属性不会出现在 magpie 的路由方式选择器里，运行时仍命中同一策略。
for (var ai = 0; ai < (DATA.aliases || []).length; ai++) {
  var key = DATA.aliases[ai];
  var al = String(key).toLowerCase();
  var target = (al === "ircompact" ? strategies.ircompact : strategies.smart);
  if (!Object.prototype.hasOwnProperty.call(strategies, key) && target) Object.defineProperty(strategies, key, { value: target, enumerable: false, configurable: true });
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
// 显示名一律从 magpie 自己的数据推导，绝不按 ID 写死映射：旧插件 ID 会随
// 版本改名，写死只会在已经关闭的旧供应商上一直显示一个错名字。
// 由 magpie 数据推导供应商显示名：先查当前 ID，再去掉 -plugin 后缀查新 ID，
// 都没有才返回 null（交给调用方用 providers.json 里的名字兜底）。
function providerDisplayName(pid, pluginProviders) {
  const list = Array.isArray(pluginProviders) ? pluginProviders : [];
  const exact = list.find((p) => String(p?.id) === pid);
  if (exact?.name) return exact.name;
  const base = String(pid).replace(/-plugin$/, "");
  if (base !== pid) {
    const modern = list.find((p) => String(p?.id) === base);
    if (modern?.name) return modern.name;
  }
  return null;
}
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
    if (!isProviderEnabled(p, providersJson, pluginProviders)) continue;
    // 纯用量供应商（noModels）没有任何可路由模型；不必为它合成元数据，
    // 更不能让它进入路由池或任何列表。
    if (p.noModels === true) continue;
    const pid = String(p?.id || "");
    if (!pid || byId.has(pid)) continue;
    const catalog = providerCatalog(p, pluginProviders);
    if (catalog) {
      const missing = (p.models || []).map(raw => String(typeof raw === "string" ? raw : raw?.id || "")).filter(id => id && !catalog.models?.some(m => m.id === id || m.apiId === id));
      const pp = { ...catalog, id: pid, name: p.name || catalog.name || pid,
        models: [...(catalog.models || []), ...missing.map(id => ({ id, name: id, rate: 1 }))] };
      pluginProviders.push(pp); byId.set(pid, pp); added.push(pid); continue;
    }
    const models = [];
    for (const raw of p.models || []) {
      const id = String(raw || "");
      if (!id || /\/(image|video|tts|embedding)s?\b|\b(?:image|video|tts|embedding|draw)[-_a-z0-9]*\b/i.test(id)) continue;
      const lib = index.lookup({ id, name: id });
      const m = { id, name: id, rate: 1, rateSource: "library" };
      if (lib?.id) m.canonicalModelId = lib.id;
      const usd = lib?.prices?.usd;
      if (usd) m.cost = { input: usd.input, output: usd.output, cache: { read: usd.cacheRead, write: usd.cacheWrite } };
      models.push(m);
    }
    if (!models.length) continue;
    const name = providerDisplayName(pid, pluginProviders) || p.name || pid;
    const accountId = syntheticAccountId(pid, quota, creditsDaily, ix);
    const pp = { id: pid, name, accounts: [{ accountId, key: accountId }], models };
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
    inputPrice: m.inputPrice,
    outputPrice: m.outputPrice,
    intelligence: m.intelligence,
    abilityScores: m.abilityScores,
    abilityRanks: m.abilityRanks,
    releasedAt: m.releasedAt ?? null,
    account: m.account,
    model: m.id || m.apiId,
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
export function buildPools(providersJson, rows) {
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
  // 先放 Magpie 内部模型键，再补 apiId 旧别名；别名不覆盖另一模型。
  for (const row of rows) for (const m of row.models || []) {
    const info = seatInfo(m);
    if (!info) continue;
    const model = m.id || m.apiId;
    modelInfo[row.providerId + "|" + model] = info;
  }
  for (const row of rows) for (const m of row.models || []) {
    const model = m.id || m.apiId;
    if (!m.apiId || m.apiId === model) continue;
    const alias = row.providerId + "|" + m.apiId;
    if (!modelInfo[alias]) modelInfo[alias] = seatInfo(m);
  }

  const pools = {};
  // 成员来源按 Magpie 语义：members + match；placed 只负责排序，不是成员清单。
  // 旧数据只有 placed 时仍按 placed 当成员，避免历史组全部失去模型信息。
  const groupLayout = groupRoutingLayout(providersJson?.groups || [], rows);
  for (const g of providersJson?.groups || []) {
    // 隐藏的路由组不读、不算、不进路由数据（R4）。
    if (g.hidden === true) continue;
    const bag = {};
    for (const item of groupLayout["group/" + g.id] || []) {
      if (!item || item.t !== "m" || !item.p) continue;
      const slug = item.p + "/" + (item.m || "");
      const i = slug.indexOf("/");
      const pid = i < 0 ? slug : slug.slice(0, i);
      const mid = i < 0 ? "" : slug.slice(i + 1);
      const row = rowsByProvider.get(pid)?.find((r) => r.models.some((x) => x.id === mid || x.apiId === mid));
      if (!row) continue;
      const m = row.models.find((x) => x.id === mid) || row.models.find((x) => x.apiId === mid);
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
  return { pools, provs, modelInfo, groupLayout };
}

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
      o?.quotaPicks ?? null, o?.perUnitDefaults ?? null, o?.quotaFlips ?? null, o?.abilityScores ?? null, o?.callLimits ?? null,
      o?.expiryOverrides ?? null,
      o?.settings ?? null, o?.groupPlans ?? null, o?.groupModelSelections ?? null, o?.actualModels ?? null,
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
// 管账户与模型元数据，plugins.json 管插件启用注册；任一变化都必须重算。
async function providerSigOf(cfg) {
  if (!cfg) return "";
  const parts = [];
  for (const name of ["providers.json", "plugin-providers.json"]) {
    try {
      const s = await stat(join(cfg, name));
      parts.push(name + ":" + s.size + ":" + Math.round(s.mtimeMs));
    } catch { parts.push(name + ":-"); }
  }
  // Refresh tokens/options do not change provider identity, only enabled specs do.
  const plugins = await readJSONFile(join(cfg, "plugins.json"));
  if (Array.isArray(plugins?.plugins)) {
    const on = [...new Set(plugins.plugins.filter(p => p.off !== true).map(p => p.spec))].sort();
    parts.push("plugins:" + createHash("sha1").update(JSON.stringify(on)).digest("hex"));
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
  if (!options?.disableModelLibrary) {
    const meta = await readModelLibraryMeta(MODEL_LIBRARY);
    if (!meta || !st.libraryMeta || meta.size !== st.libraryMeta.size || meta.mtimeMs !== st.libraryMeta.mtimeMs) return false;
  }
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

// 四项功能的生效记录：中间件跑在 magpie 的沙箱里，不能写文件，也不该为了
// 记一条日志去改请求；唯一能事后核对它到底做了什么的地方是 magpie 的请求
// 归档（存的是中间件处理之后的请求体，model  уже是 group/ir-compress 这种）。
// 每轮只扫新增的少量归档，游标写在插件自己目录里；扫描失败不影响刷新。
let activityBusy = false;
let activityLastAt = 0;
async function recordActivity({ cfg, stored, chatOnlyByGroup, force=false }) {
  if (activityBusy) return;
  // 宿主可能几秒启动一次：目录扫描不能跟着每次刷新走。
  const now = Date.now();
  if (now - activityLastAt < (force?4000:60000)) return;
  activityLastAt = now;
  activityBusy = true;
  try {
    const cursor = await readActivityCursor(ACTIVITY_FILE);
    const res = await scanActivity({
      archiveDir: join(cfg, "request-archive"),
      cursor,
      cap: 40,
      latest: true,
      settings: (stored && stored.settings) || {},
      chatOnlyByGroup,
      compressGroup: String((stored && stored.compressGroup) || "ir-compress"),
    });
    for (const ev of res.events) {
      log.op("activity." + ev.feature, {
        at: ev.at, provider: ev.provider, model: ev.model, kind: ev.kind, detail: ev.detail, ref: ev.ref,
      });
    }
    if (res.cursor && res.cursor !== cursor) await writeActivityCursor(ACTIVITY_FILE, res.cursor);
    await log.flush();
  } catch (err) {
    log.warn("activity scan failed", { msg: err && err.message });
  } finally {
    activityBusy = false;
  }
}

let observationsBusy=false;
async function publishObservations(options,force=false){
  if(observationsBusy)return;observationsBusy=true;
  try{
    const st=await loadState();
    let chatOnlyByGroup=null;try{const script=await readFile(DATA_JS,"utf8");const data=JSON.parse(script.slice(script.indexOf("=")+1,script.lastIndexOf(";")));const config=JSON.parse(await readFile(join(options.configDir,"providers.json"),"utf8"));if(Array.isArray(data.rows))chatOnlyByGroup=buildChatOnlyByGroup(config.groups||[],data.rows,options.callLimits||{},options.settings?.routeScopes?.chatLimit==="ir"?"ir":"all");}catch{}
    if(chatOnlyByGroup)await recordActivity({cfg:options.configDir,stored:{...options,compressGroup:st.compressGroup},chatOnlyByGroup,force});
    await log.flush();
    const activity={};for(const feature of ACTIVITY_FEATURES)activity[feature]=await readOps(LOG_FILE,"activity."+feature,5);
    await writeIfChanged(join(PAGE,"observations.js"),"window.__IR_ACTIVITY__ = "+JSON.stringify({activity})+";\n");
  }catch(err){log.warn("observations refresh failed",{msg:err?.message});}finally{observationsBusy=false;}
}
async function refresh(options, reason, readOpts = {}) {
  const cfg = options?.configDir || null;
  if (!cfg) { log.warn("no config dir"); return null; }
  const t0 = Date.now();
  // 「magpie 用量自动刷新」：手动刷新时先让 magpie 把所有供应商的额度问一遍，
  // 等它结束再采集——接下来读到的 quotas.json 就是新余额，额度记录记的也是新
  // 快照。boot 不触发：宿主起得太频繁，不能每次都去问各家余额。
  // 失败只记日志，不能因为余额没问成就不刷新数据。
  if (reason === "manual" && options?.settings?.magpieAutoRefresh === true) {
    try {
      const { refreshMagpieQuotas } = await import("./lib/probe.mjs");
      const res = await refreshMagpieQuotas(cfg, { timeoutMs: 60_000, log: (msg, data) => log.op("magpie.quotas.refresh", { msg, ...data }) });
      if (!res.ok) log.warn("magpie quota refresh failed", { error: res.error, status: res.status });
    } catch (err) { log.warn("magpie quota refresh failed", { msg: err?.message }); }
  }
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
  let providersJson = (await readJSONFile(join(cfg, "providers.json"))) || { providers: [], groups: [] };
  const pluginProviders = registeredProviderCatalog((await readJSONFile(join(cfg, "plugin-providers.json"))) || [], await readJSONFile(join(cfg, "plugins.json")));
  const quota = (await readJSONFile(join(cfg, "quotas.json"))) || {};
  const quotaHistory = (await readJSONFile(join(cfg, "quota-history.json"))) || {};
  const creditsDaily = (await readJSONFile(join(cfg, "credits-daily.json"))) || {};
  const modelLibraryMeta = await readModelLibraryMeta(MODEL_LIBRARY);
  const modelLibrary = await readModelLibrary(MODEL_LIBRARY);
  // 供应商没给模型倍率时，先按模型库缓存读取价格补一个可比倍率，
  // 让「模型倍率」列始终有数据；这必须在 collect 之前完成。
  const accountOf = (pid) => {
    const p = pluginProviders.find((x) => x.id === pid);
    // 无身份请求仅能归给唯一账号，多账号绝不能默认污染首账号。
    return p?.accounts?.length === 1 ? p.accounts[0].accountId || "" : "";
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

  let st = await loadState();
  const migration=migrateLegacyIRGroupIds(providersJson,st);
  if(migration.changed){
    const file=join(cfg,"providers.json"),original=await readFile(file,"utf8");
    if(migration.configChanged){
      if(JSON.stringify(JSON.parse(original))!==JSON.stringify(providersJson))throw new Error("路由组迁移时配置已变化，请刷新后重试");
      const backup=join(DIR,"backups");await mkdir(backup,{recursive:true});await writeFile(join(backup,"providers-lowercase-"+Date.now()+".json"),original,"utf8");
      await writeAtomic(file,JSON.stringify(migration.config,null,2)+"\n");clearFileCache(file);
    }
    await mutateState(s=>{for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupModelSelectAll","groupAbilitySources","groupModelAbilitySources","compressGroup"])if(Object.hasOwn(migration.state,key))s[key]=migration.state[key];});
    providersJson=migration.config;st=migration.state;
  }
  const stored = options || {};
  const token = num(stored.irRefreshAt) || 0;
  // 手动刷新和启动时发现的新令牌才消费它。配置/额度刷新若恰好读到刚写入的
  // 令牌就记为已处理，会让手动轮询跳过本应执行的额度刷新（点刷新看起来没反应）。
  if ((reason === "manual" || reason === "boot") && token > (num(st.lastRefreshAt) || 0)) {
    st.lastRefreshAt = token;
    await mutateState((s) => { s.lastRefreshAt = token; });
  }
  const schemes = normalizeSchemes(stored.schemes);
  // 人工能力指数和模型库依赖：模型库先完成同步，后续 rows / 路由都读同一份值。
  // 页面会在 applyData 时把宿主算出的新比例写回 options；供应商停用不会清这里。
  const abilitySync = syncAbilityScores(stored.abilityScores, modelLibrary);
  const abilityScores = abilitySync.scores;
  const typeOverrides = stored.typeOverrides && typeof stored.typeOverrides === "object" ? stored.typeOverrides : {};
  // 调用限制（按 provider|apiId 保存）：只存「仅聊天」，其它一律当无限制。
  const callLimits = stored.callLimits && typeof stored.callLimits === "object" ? stored.callLimits : {};
  // 每个模型选的额度类型（R15）：通用 / 限时 / 专属，以及选了哪些窗口
  const scopes = stored.scopes && typeof stored.scopes === "object" ? stored.scopes : {};
  // 「最快过期」手动设置的账号默认 / 模型覆盖；只影响续航展示与路由数据。
  const expiryOverrides = normalizeExpiryOverrides(stored.expiryOverrides);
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
    // 两个额度开关都由宿主读设置后交给引擎：「读取 magpie 额度」关掉就完全不碰
    // usage 归因（perUnit 只剩手动/默认近似）；「IR 自动记录额度」只在读取开启
    // 时才有意义，记录的是同一次读取到的窗口/余额快照。
    const magpieQuotaRead = stored.settings?.magpieQuotaRead !== false;
    const irQuotaRecord = stored.settings?.irQuotaRecord === true;
    const monthsRaw = Math.floor(Number(stored.settings?.irQuotaRecordMonths));
    // 额度记录保留 1..24 个月，缺省 3 个月；填错就按默认走，不因此报错。
    const irMonths = Number.isFinite(monthsRaw) && monthsRaw >= 1 && monthsRaw <= 24 ? monthsRaw : 3;
    const ctx = {
      providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix,
      typeOverrides, scopes, quotaPicks, perUnitDefaults, quotaFlips, expiryOverrides,
      magpieQuotaRead, irQuotaRecord, irQuotaRecordMonths: irMonths,
      estimateCache: estimateCache && typeof estimateCache.models === "object" ? estimateCache.models : null,
    };
    data = collect(ctx);
    const { emptyIrQuotaRecord, recordIrQuotaSnapshot, pruneIrQuotaRecord, learnIrQuotaSamples } = await import("./lib/ir-quota-record.mjs");
    const { pruneQuotaLearning } = await import("./lib/quota-learning.mjs");
    const learning = magpieQuotaRead && st.quotaLearning?.version === 1 ? structuredClone(st.quotaLearning) : null;
    // IR 记录关掉后不再记录，但旧快照仍按保留月数裁剪：状态文件不会无限长。
    const irState = st.irQuotaRecord?.version === 1 ? structuredClone(st.irQuotaRecord) : (irQuotaRecord ? emptyIrQuotaRecord() : null);
    // 一次性清掉旧版本攒下的重复快照：它们的 Δ额度=0，学不出任何区间，
    // 却把 5000 条上限和 6 MB 状态文件全占满（新版记录已经不会再产生它们）。
    const compactedLearning = learning ? compactQuotaSnapshots(learning) : 0;
    const compactedIr = irState ? compactQuotaSnapshots(irState) : 0;
    if (compactedLearning) log.op("quota.compact", { source: "magpie", removed: compactedLearning });
    if (compactedIr) log.op("quota.compact", { source: "ir", removed: compactedIr });
    let recorded = false, irRecorded = false;
    const rowsLogged = [];
    if (learning || irState) {
      for (const row of data.rows) {
        const entry = findQuota(quota, row.providerId, row.account, ""), q = entry?.quota;
        const at = Date.parse(String(q?.readAt || q?.updatedAt || entry?.at || "").replace(/(\.\d{3})\d+/, "$1"));
        if (!(at > 0) || at > Date.now()) continue;
        const requests = quotaUsageCounters(ix, row.providerId, row.account, at);
        let windows = 0;
        for (const window of row.quotas || []) {
          if (window.ratioAmbiguous || window.flipActive || window.isEst || !Number.isFinite(window.left)) continue;
          const raw = q?.windows?.[Number(String(window.id).replace(/^w/, ""))];
          const snapshot = {
            provider: row.providerId, account: row.account, window: window.name, unit: window.unit || row.unit,
            pool: window.id, at, balance: window.left,
            total: Number.isFinite(raw?.limit) && raw.limit > 0 ? window.total : null,
            epoch: raw?.resetsAt || raw?.runsOutAt || null,
            dirty: raw?.recharged === true || raw?.checkin === true || raw?.granted === true || q?.recharged === true,
            requests, usageAt: Date.now(),
          };
          // 同一个额度快照重复读到不算新样本：record*Snapshot 自己按 at 去重，
          // 所以这里只认返回值——没有新快照就不写 state。
          if (learning && recordQuotaSnapshot(learning, snapshot)) recorded = true;
          if (irState && irQuotaRecord && recordIrQuotaSnapshot(irState, snapshot)) { irRecorded = true; windows += 1; }
        }
        if (windows) rowsLogged.push({ provider: row.providerId, account: row.account, windows });
      }
    }
    // 两份记录用同一个保留口径（irQuotaRecordMonths，缺省 3 个月）：都是「最近
    // 几个月的额度变化」，有效期不一致只会让人看不懂。原地裁剪，删掉的条数记日志。
    const irPruned = irState ? pruneIrQuotaRecord(irState, irMonths) : 0;
    const learningPruned = learning ? pruneQuotaLearning(learning, irMonths) : 0;
    if (recorded || learningPruned || irRecorded || irPruned || compactedLearning || compactedIr) {
      // .ir-state.json 已经很大：只有真的写了新快照/裁掉旧快照时写一次。
      await mutateState((s) => {
        if (learning && (recorded || learningPruned || compactedLearning)) s.quotaLearning = learning;
        if (irState && (irRecorded || irPruned || compactedIr)) s.irQuotaRecord = irState;
      });
    }
    if (learningPruned) log.op("quota.prune", { source: "magpie", removed: learningPruned, months: irMonths });
    if (irPruned) log.op("quota.prune", { source: "ir", removed: irPruned, months: irMonths });
    // 一轮刷新里同一供应商只记一行，别让频繁的 quota 刷新把日志刷爆。
    for (const row of rowsLogged) log.op("quota.record", row);
    const quotaLearningSamples = learning ? learnQuotaIntervals(learning) : [];
    // IR 样本只用来补换算率，引擎只在 irQuotaRecord 打开时消费这批样本。
    const irQuotaSamples = irQuotaRecord && irState ? learnIrQuotaSamples(irState) : [];
    if (quotaLearningSamples.length || irQuotaSamples.length) {
      data = collect({
        ...ctx,
        ...(quotaLearningSamples.length ? { quotaLearningSamples } : {}),
        ...(irQuotaSamples.length ? { irQuotaSamples } : {}),
      });
    }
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
  }
  enrichClassificationRows(data.rows, stored, modelLibrary, abilityScores);
  // 组过滤只使用续航调用限制和 Magpie 原始模型能力摘要。
  const nativeModelImages=await readNativeModelImages(data.rows,{providersJson,pluginProviders,modelImages:settings.modelImages||{}});
  enrichGroupFilterRows(data.rows, { callLimits, providersJson, pluginProviders, modelImages: settings.modelImages || {}, nativeModelImages });
  const visibleGroups = orderNativeGroups(providersJson.groups || [], providersJson.groupOrder || []).filter(g=>g.note!=="ir-chat-tools-managed");
  // Ability selection belongs to plugin state, never to a native Magpie group or scheme.
  const groupAbilitySources = Object.fromEntries(visibleGroups.filter(g => isIRGroupId(g.id) && g.hidden !== true).map(g => {
    const source = st.groupAbilitySources?.[g.id];
    return ["group/" + g.id, typeof source === "string" && Object.hasOwn(ABILITY_SOURCES, source) ? source : "abilityIndex"];
  }));
  // 当前配置匹配到的仅聊天成员；不是请求级置后的执行证据。
  // 策略与请求钩子不共享实例；配套网关消费请求钩子提示，原版网关不消费。
  const chatOnly = buildChatOnlyByGroup(visibleGroups, data.rows, callLimits,
    stored.settings?.routeScopes?.chatLimit === "ir" ? "ir" : "all");
  // 模型数必须按 magpie 的真实成员算：members 点名 + match 规则匹配，
  // 不能只数 placed。placed 只是顺序；match 组以前全被显示成 0。
  const resolvedPreview = previewGroups(visibleGroups, data.rows, {nativeMembers:true})
    .map((g) => ({ ...g, modelCount: (g.models || []).length }));
  const countByGroup = new Map(resolvedPreview.map((g) => [String(g.id), g.modelCount]));
  const publicGroups = visibleGroups.filter(g => g.hidden !== true).map((g) => ({
    id: g.id, name: g.name, hidden: g.hidden === true, match: g.match || [], placed: g.placed || [],
    abilitySource: groupAbilitySources["group/" + g.id] || "abilityIndex",
    members: g.members || [],
    routing: g.routing ?? "", affinity: g.affinity ?? "", context: g.context ?? 0,
    levels: g.levels || [], unlists: g.unlists === true,
    modelCount: countByGroup.get(String(g.id)) || 0,
    // 批量编辑要能看到并改回 magpie 路由组的其它设置；keys/accounts 是凭据，不公开。
    listedAs:g.listedAs||"", output:g.output||0, noReroute:g.noReroute===true, speed:g.speed||"",
    note: g.note || "", sink: g.sink === true, noSink: g.noSink === true,
    firstToken: g.firstToken || 0, patience: g.patience || 0, off: g.off || [],
    pick: g.pick || "", review: g.review || "", rules: g.rules || [],
    classifier: g.classifier || "", classifierMore: g.classifierMore || [],
    classifyPrompt: g.classifyPrompt || "", classifyImage: g.classifyImage === true,
    effort: g.effort || "", compact: g.compact || 0, fast: g.fast || [], ultra: g.ultra || [],
    weights: g.weights || {}, effortMaps: g.effortMaps || {}, family: g.family || "",
    redact: g.redact || "", template: g.template || "", disabled: g.disabled === true,
  }));
  const toolView=chatToolGroups(providersJson,chatOnly,Object.fromEntries(resolvedPreview.map(g=>[g.id,(g.models||[]).map(m=>m.placed)])));
  const groupPlans = normalizeGroupPlans(stored.groupPlans).map((p) => ({
    ...p,
    modified: externallyModified(p, visibleGroups, st.groupSnapshots?.[p.id] || []),
    groups: previewGroupPlan(p, { rows: data.rows, currentGroups: visibleGroups, library: modelLibrary, classification: stored.settings?.classification }).map((g) => ({ id: g.id, name: g.name, count: (g.placed || []).length, existing: g.existing === true })),
  }));

  // 路由组的池子与「预览路由顺序」都要用，先算好，payload 和 routing.mjs 共用同一份。
  let routingData = null;
  try {
    const { pools, provs, modelInfo, groupLayout } = buildPools(providersJson, data.rows);
    const avoidInfo = await recentProviderAvoidInfo(join(cfg, "usage.jsonl"), t0);
    for (const [key, value] of Object.entries(avoidInfo)) value.source = "magpie";
    // 插件自己判定的上游异常也并进避让表：magpie 的 usage.jsonl 只记网关
    // 看到的失败，插件从回复正文/错误包装里认出来的异常不在其中。
    const guardAvoid = await readAvoidInfo(join(DIR, AVOID_FILE), t0);
    for (const [key, value] of Object.entries(guardAvoid)) {
      avoidInfo[key] = { until: value.until, source: "plugin", status: 0, count: 0, hard: false, reason: value.reason || "插件判定上游异常" };
    }
    const avoid = {};
    for (const [key, value] of Object.entries(avoidInfo)) avoid[key] = value.until;
    // DSH 单次恢复顺序只在桥接服务内保存，不合并进全局策略。
    // magpie 里还写着旧键的路由组：把旧键继续供着，别让它们掉回「按顺序」。
    // 方案键名统一小写（smart/top/cheap/ircompact）。旧组还写着 Smart/endurance/
    // IRCompact 时补不可枚举别名：运行时仍命中同一策略，选择器里不会多出一项。
    const served = new Set(schemes.map((x) => x.slug));
    const servedLower = new Set(schemes.map((x) => String(x.slug).toLowerCase()));
    const aliases = [];
    const seenAlias = new Set();
    const addAlias = (key) => { if (key && !served.has(key) && !servedLower.has(key.toLowerCase()) && !seenAlias.has(key)) { seenAlias.add(key); aliases.push(key); } };
    const KNOWN = new Map([["smart", "smart"], ["top", "top"], ["cheap", "cheap"], ["ircompact", "ircompact"]]);
    for (const g of visibleGroups) {
      const raw = String(g?.routing || "").trim();
      const slug = raw.startsWith(ROUTING_PREFIX + "/") ? raw.slice(ROUTING_PREFIX.length + 1) : raw.startsWith("IR/") ? raw.slice(3) : raw;
      // endurance 是改名前的键：旧组里还写着它时，补别名指向现在的 smart。
      if (slug === "endurance") addAlias("endurance");
      // Smart/IRCompact 这类旧大小写：底层策略名已是小写，只认小写后缀时补别名。
      else if (KNOWN.has(slug.toLowerCase())) { if (slug !== slug.toLowerCase()) addAlias(slug); }
    }
    const compactGroupId = String(st.compressGroup || "ir-compress");
    const compactGroup = visibleGroups.find((g) => g && g.id === compactGroupId && Array.isArray(g.members) && g.members.length > 0);
    const compactGroupRules = visibleGroups.filter((g) => g && g.id !== compactGroupId && hasCompactModelRule(g)).map((g) => g.id);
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
    }, chatOnly, groupAbilitySources, avoidInfo, groupLayout);
    routingData.chatToolTargets=toolView.targets;
    routingData.classification = normalizeClassification(stored.settings?.classification);
  } catch (err) {
    log.error("routing data failed", { msg: err?.message });
  }

  // 先补采归档里新出现的生效记录，再读日志：本轮刚记下的也能立刻显示。
  await recordActivity({ cfg, stored, chatOnlyByGroup: chatOnly });

  // 四项功能的最近生效记录：直接从插件日志读，不另存状态文件。
  const activity = {};
  for (const feature of ACTIVITY_FEATURES) {
    try { activity[feature] = await readOps(LOG_FILE, "activity." + feature, 5); }
    catch { activity[feature] = []; }
  }
  await writeIfChanged(join(PAGE,"observations.js"),"window.__IR_ACTIVITY__ = "+JSON.stringify({activity})+";\n");

  // 本地模型列表缓存（.ir-fp-catalog.json）：内容很小，直接读一次放进 payload。
  const { readFpCatalog: readFpCatalogCache } = await fpCatalogLib();
  const fpCatalog = await readFpCatalogCache(DIR);
  const payload = {
    v: VERSION,
    providerSig,
    // page/app.js 用它拼路由方式键；不要写死 "IR/"，正式安装实际是包名前缀。
    routingPrefix: ROUTING_PREFIX,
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
    abilitySources: ABILITY_SOURCES,
    typeOverrides,
    scopes,
    quotaPicks,
    quotaFlips,
    expiryOverrides,
    perUnitDefaults,
    // 指纹测试指定的「实际模型」：页面据此显示，宿主据此换用实际模型比对能力与价格。
    actualModels,
    // 人工能力指数（按 provider|apiId 保存）及当前模型库依赖；宿主已按比例同步。
    abilityScores,
    // 调用限制：只把「仅聊天」的型号报给页面，其它没有这个键就是「无」。
    callLimits,
    // 四项功能的生效范围（settings.routeScopes），页面据此渲染下拉框。
    routeScopes: (stored.settings && typeof stored.settings.routeScopes === "object" && stored.settings.routeScopes) || {},
    // 每条功能最近 10 条生效记录，直接读插件日志里的 activity.* 操作行。
    activity,
    groupPlans,
    // 指纹参考库：只报已知的构建时间，页面不会为了看这个去读/下载参考库。
    fpBank: st.fpBank || null,
    // DIC 上报的模型列表：本地缓存里有什么就报什么，页面启动不必等 DIC 在线。
    fpCatalog,
    currentGroups: publicGroups,
    groupSettingsSchema: [...GROUP_SETTINGS.filter(s=>s.key==="id"||!GROUP_MEMBER_FIELDS.has(s.key)), {
      key: "abilitySource", label: "模型强弱采用维度", type: "segments",
      choices: Object.entries(ABILITY_SOURCES).map(([value, source]) => ({ value, label: source.name })),
    }],
    // 压缩模型是本机保存的选择，不从 magpie 路由组规则反推。group 为 false 时
    // 页面会显示「保存」（旧版写过的规则还没迁移成插件组）。
    compressSaved: {
      on: typeof st.compressOn === "boolean" ? st.compressOn : (Array.isArray(st.compressModels) && st.compressModels.length > 0),
      models: normalizeCompressRefs(st.compressModels, data.rows),
      effort: normalizeCompressEffort(st.compressEffort),
      group: publicGroups.some((g) => g.id === st.compressGroup && g.note === COMPRESS_MARK && Array.isArray(g.members) && g.members.length > 0 && JSON.stringify(g.members) === JSON.stringify(normalizeCompressRefs(st.compressModels, data.rows)) && g.context === 0 && g.affinity === "off" && (g.effort || "") === "" && JSON.stringify(g.levels) === JSON.stringify([normalizeCompressEffort(st.compressEffort)])),
      // 已经失效的模型（供应商关掉、模型改名）单独报给页面，
      // 页面会明确告诉用户，而不是让它们在组里悄悄留着。
      deadModels: deadCompressRefs(st.compressModels, data.rows),
    },
    routingData,
    // 轻量组清单：保留同一供应商的多个模型及嵌套成员，页面按需再算顺序。
    previewGroups: resolvedPreview,
    groupModelSelections: st.groupModelSelections || {},
    groupModelOwnership: st.groupModelOwnership || {},
    groupModelFilters: st.groupModelFilters || {},
    groupModelProviders: st.groupModelProviders || {},
    // 「全选」标记：直接勾了顶部全选的组，模型库之后新增的条目也会自动跟上。
    groupModelSelectAll: st.groupModelSelectAll || {},
    modelLibraryEntries: modelLibrary?.models || [],
    modelLibrary: modelLibrary ? { fetchedAt: modelLibrary.fetchedAt, count: modelLibrary.count, previousCount: modelLibrary.previousCount ?? null, countDelta: modelLibrary.countDelta ?? null, dataDate: modelLibrary.dataDate, updatedAt: modelLibrary.updatedAt } : null,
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
    try {
      const source = routingSource(routingData);
      const problems = await auditTree({ root: DIR, entry: ROUTING_MJS, source, readFile: (file) => readFile(file, "utf8") });
      if (problems.length) throw new Error("middleware sandbox audit: " + problems.join("; "));
      await writeIfChanged(ROUTING_MJS, source);
    }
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
      await mutateState((s) => { s.lastKey = key; s.lastConfigKey = key; s.pluginVersion = VERSION; s.libraryMeta = modelLibraryMeta; });
    }
  } catch (err) { log.warn("state write failed", { msg: err?.message }); }

  // 余额兜底探测已删除：页面不再提供这个开关，而 GET /v1/magpie/quotas 会
  // 触发 magpie 现问各家余额（正是「等待插件宿主」超时的来源）。现在只有用户
  // 在设置里打开 magpieAutoRefresh 时，手动刷新的开头才问这一次，见函数入口。

  // 记下读取前看到的目录/额度指纹：下次 boot 只要它们没变就继续跳过。
  try {
    if (routingSaved) {
      st.quotaSig = quotaSig;
      st.providerSig = providerSig;
      await mutateState((s) => { s.quotaSig = quotaSig; s.providerSig = providerSig; });
    }
  } catch {}

  log.info("refresh", {
    reason, rows: data.rows.length,
    models: data.rows.reduce((s, r) => s + r.models.length, 0),
    changed: wroteData, hash, ms: Date.now() - t0,
  });
  // Group model edits are drafts until an explicit save; call-limit changes
  // may also trigger the post-refresh IR member prune and write providers.json.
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
    if (p.spec === "magpie-intelligent-routing" || p.spec === "github:yuexian7/magpie-ir") return o;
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
  irLibraryRefreshAt: "model-library.refresh", irLibraryCancelAt: "model-library.cancel", irGroupCommit: "route-groups.save",
  irBridgeTestAt: "bridge.test",
  irGroupEdit: "route-groups.edit", irCompressRule: "compression.save",
  schemes: "routing-schemes.save", settings: "setting.change",
  typeOverrides: "billing-type.change", perUnitDefaults: "estimate-default.change", expiryOverrides: "expiry-override.change",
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
    if (["settings", "typeOverrides", "perUnitDefaults", "quotaPicks", "scopes", "expiryOverrides"].includes(key) && value && typeof value === "object" && !Array.isArray(value)) {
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
    if(kind==="library"){
      const authoritative=await readJSONFile(LIBRARY_JOB);
      if(authoritative){
        if(Number(authoritative.token)>Number(patch.token)||authoritative.token===patch.token&&isLibraryTerminal(authoritative))patch=authoritative;
      }
      const disk=readJSON(JOBS)||{};
      const previousLibrary=disk.library;
      if(previousLibrary&&Number(previousLibrary.token)>Number(patch.token))patch=previousLibrary;
      jobsCache={...disk,...jobsCache};
    }
    const previous = jobsCache[kind] || {};
    const next = kind==="library" ? {...patch,updatedAt:patch.updatedAt||Date.now()} : { ...previous, ...patch, updatedAt: Date.now() };
    // 轮询每 10 秒都会走一次 library 分支；状态没变就绝不重写 jobs，
    // 否则页面每拍都会看到「新」快照而被整块重画（闪烁）。
    if(kind==="library"&&JSON.stringify(previous)===JSON.stringify(next)){
      await writeIfChanged(JOBS_JS, "window.__IR_JOBS__ = " + JSON.stringify(jobsCache).replace(/</g, "\\u003c") + ";\n");
      return;
    }
    jobsCache[kind] = next;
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
// worker 的 stderr 里有真正的失败原因（例如 fetch failed · UND_ERR_CONNECT_TIMEOUT），
// 以前它只落在 .ir-library-worker-<token>.log 里，页面只剩「下载进程已退出」——
// 用户分不清是网络、上游还是插件的问题。判死时把最后一行的原因带进错误文案。
async function readLibraryWorkerNote(token) {
  try {
    const file = join(DIR, ".ir-library-worker-" + String(Number(token) || 0) + ".log");
    const lines = String(await readFile(file, "utf8")).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const last = lines[lines.length - 1] || "";
    const match = last.match(/\[library-worker\]\s*(.+)$/);
    return String(match ? match[1] : last).slice(0, 200);
  } catch { return ""; }
}
async function manageModelLibrary(options, force, run) {
  if(options.disableModelLibrary)return;
  const requested=num(options.irLibraryRefreshAt)||0,cancelRequest=num(options.irLibraryCancelAt)||0;
  const st=await loadState(),now=Date.now();
  let job=await readJSONFile(LIBRARY_JOB);
  let newManual=force&&requested>(st.lastLibraryToken||0);
  // 一次刷新最多三次尝试（原始 + 两次自动重试）。中途失败只写成「正在重试」，
  // 页面不会提前报失败；只有最后一次仍失败才落成用户可见的失败。
  // 锁/心跳判断给足 60 秒，但锁缺失、token 不符或 pid 已死必须立即收尾。
  const MAX_ATTEMPTS=3,RETRY_DELAY_MS=15000,DEAD_WAIT_MS=60000,EXHAUSTED_COOLDOWN_MS=30*60_000;
  const note=(level,msg,data)=>{try{if(typeof log==="undefined"||!log)return;const fn=log[level];if(typeof fn==="function")fn(msg,data);}catch{}};
  const op=(action,data)=>{try{if(typeof log==="undefined"||!log)return;const fn=log.op;if(typeof fn==="function")fn(action,data);}catch{}};

  // 取消是用户的终态：同步权威文件、jobs.js 和页面进度脚本；不碰旧缓存，
  // 不调用 run()，所以不会应用模型库带来的路由组新增，也不改旧时间。
  if(cancelRequest>(num(st.lastLibraryCancel)||0)){
    const progress=await readLibraryProgress();
    const authoritative=newerLibraryJob(job,progress);
    if(authoritative&&!(isLibraryTerminal(authoritative)&&authoritative.phase==="ready")){
      const token=Number(authoritative.token)||0;
      if(token)await writeLibraryCancelMarker(token,cancelRequest);
      const terminal=terminalLibraryJob(authoritative,"cancelled",{error:"已取消，继续使用原有数据",cancelAt:now,downloaded:false});
      await writeLibraryJob(terminal);
      await syncLibraryProgress(terminal);
      await updateJob("library",terminal);
      if(token)await releaseLibraryLock(LIBRARY_LOCK,token);
      await mutateState(s=>{s.lastLibraryCancel=cancelRequest;s.lastLibraryAttemptAt=now;if(token)s.lastLibraryToken=Math.max(num(s.lastLibraryToken)||0,token);});
    }else{
      // 已经真的完成：取消不能把成功结果改成失败，只把残留的 downloading 清掉。
      if(authoritative){await syncLibraryProgress(authoritative);await updateJob("library",authoritative);}
      await mutateState(s=>{s.lastLibraryCancel=cancelRequest;});
    }
    return;
  }
  // 取消后保持旧数据；7 天 TTL 之后才允许自动更新，手动刷新随时可重开。
  if(job&&job.phase==="cancelled"&&!newManual&&now-(job.updatedAt||0)<MODEL_LIBRARY_TTL){
    await updateJob("library",job);
    await syncLibraryProgress(job);
    if(!job.automatic)await mutateState(s=>{s.lastLibraryToken=Math.max(num(s.lastLibraryToken)||0,Number(job.token)||0);});
    return;
  }
  if(job&&["downloading","parsing"].includes(job.phase)){
    const workerLock=await readLibraryLock(LIBRARY_LOCK);
    const lockToken=Number(workerLock?.token)||0,lockMatches=!!workerLock&&lockToken===Number(job.token);
    const lockActive=lockMatches&&libraryLockActive(workerLock,now);
    const jobAge=Math.max(0,now-(Number(job.updatedAt)||now));
    // 同一 token 的锁还在跳：下载者活着，进度慢不能误杀（120 秒总预算由 worker 管）。
    if(lockActive){await updateJob("library",job);return;}
    const pid=Number(workerLock?.pid)||0;
    let pidDead=false;
    if(lockMatches&&pid>0&&typeof process!=="undefined"&&typeof process.kill==="function"){
      try{process.kill(pid,0);}catch(err){pidDead=err?.code!=="EPERM";}
    }
    // 锁匹配但心跳停了，可能是进程还活着只是卡住；给满 60 秒再判错。锁缺失、
    // 锁属于别的 token、pid 已死都是确定的死亡证据，下一次 tick 立刻收尾。
    if(lockMatches&&!pidDead&&jobAge<DEAD_WAIT_MS){await updateJob("library",job);return;}
    // worker 可能已经写好终态，只是权威 job 文件被 Windows 占用没落盘；页面进度
    // 里有更晚的终态时先回填，避免把成功结果误判成失败。
    const progress=await readLibraryProgress();
    const healed=newerLibraryJob(job,progress);
    if(healed&&healed!==job&&isLibraryTerminal(healed)&&Number(healed.token)>=Number(job.token)){
      if(await writeLibraryJobIfAllowed(healed).catch(()=>false))job=healed;
      else job=(await readJSONFile(LIBRARY_JOB))||healed;
      await syncLibraryProgress(job);
      await updateJob("library",job);
      if(lockMatches&&!lockActive)await releaseLibraryLock(LIBRARY_LOCK,lockToken).catch(()=>{});
      op("library.heal",{token:job.token,phase:job.phase,pid:pid||null});
      if(job.phase==="downloading"||job.phase==="parsing"||job.phase==="error")return;
    }else{
      const ageSec=Math.round(jobAge/1000);
      const beat=Number(workerLock?.beatAt??workerLock?.updatedAt)||0;
      const lockNote=!workerLock?"锁文件已不存在"
        :!lockMatches?"锁属于另一个任务（token="+lockToken+"）"
        :pidDead?"下载进程 pid="+pid+" 已退出"
        :"锁心跳已停止 "+Math.max(0,Math.round((now-beat)/1000))+" 秒（pid="+(pid||"未记录")+"）";
      // 有 worker 自己的失败原因时优先让它露出来：这才是用户能看懂的那句话。
      const workerNote=typeof readLibraryWorkerNote==="function"?await readLibraryWorkerNote(job.token):"";
      const deathText="模型库下载进程已中断："+lockNote+"，已 "+ageSec+" 秒没有进度";
      const terminal=terminalLibraryJob(job,"error",{error:deathText+(workerNote?"；worker 记录："+workerNote:"")+"；旧缓存保留，可手动刷新或等待自动重试",downloaded:false,failure:"worker-dead",maxAttempts:MAX_ATTEMPTS,workerNote:workerNote||null});
      // Worker 文件是跨宿主的权威状态，不能只更新展示文件，否则下次仍卡在旧 running。
      if(!await writeLibraryJobIfAllowed(terminal).catch(()=>false))return;
      await syncLibraryProgress(terminal);
      await updateJob("library",terminal);
      await releaseLibraryLock(LIBRARY_LOCK,job.token).catch(()=>{});
      await mutateState(s=>{s.lastLibraryAttemptAt=now;});
      op("library.dead",{token:job.token,pid:pid||null,ageMs:jobAge,lock:lockNote});
      note("warn","library worker interrupted",{token:job.token,error:terminal.error});
      // 本 tick 只负责把「确定死了」写成终态；自动重试/手动新 token 留给下一次
      // tick，避免同一拍里刚判错又拉起 worker，页面看到两次下载状态。
      return;
    }
  }
  let retryDue=false,retryAttempt=0,failedAt=0;
  if(job&&job.phase==="error"){
    failedAt=Number(job.finishedAt||job.updatedAt)||0;
    retryAttempt=Math.max(1,Number(job.attempt)||1);
    retryDue=Number(st.libraryRetryOf)!==Number(job.token)&&retryAttempt<MAX_ATTEMPTS&&now-failedAt>=RETRY_DELAY_MS;
  }
  if(job&&["ready","error"].includes(job.phase)){
    const current=job.token===requested || job.automatic&&!newManual;
    if(current){
      // 下载完成即发布元数据；路由重算忙或失败不能隐藏 ready。
      await updateJob("library",job);
      await syncLibraryProgress(job);
      if(job.phase==="ready"&&st.lastLibraryApplied!==job.token){
        const result=await run("manual",{forceSave:true});
        const applied=await loadState(),meta=await readModelLibraryMeta(MODEL_LIBRARY);
        if(!result||!meta||applied.libraryMeta?.mtimeMs!==meta.mtimeMs||applied.libraryMeta?.size!==meta.size)return;
        await mutateState(s=>{s.lastLibraryApplied=job.token;});
      }
      await updateJob("library",job);
      // 旧版这里只写 jobs.js；单独的进度脚本保持 downloading，页面永远更新中。
      await syncLibraryProgress(job);
      if(!job.automatic){await mutateState(s=>{s.lastLibraryToken=job.token;});newManual=false;}
      // 失败后 30 秒由自动重试接管；这段时间之外仍允许手动刷新随时重开。
      if(job.phase==="error"&&!retryDue&&now-failedAt<60000)return;
    }
  }
  const meta=await readModelLibraryMeta(MODEL_LIBRARY);
  const due=!meta||now-meta.fetchedAt>=MODEL_LIBRARY_TTL;
  const attemptsUsed=job&&job.phase==="error"?Math.max(1,Number(job.attempt)||1):0;
  // 已经用掉自动重试（或重试任务的 job 写入失败过）时，不能每 60 秒再开一轮；
  // 手动刷新永远可以重开，自动刷新要等 30 分钟冷却，避免无限重试。
  const retryAlready=job&&job.phase==="error"&&Number(st.libraryRetryOf)===Number(job.token);
  const exhausted=job&&job.phase==="error"&&(attemptsUsed>=MAX_ATTEMPTS||retryAlready)&&now-failedAt<EXHAUSTED_COOLDOWN_MS;
  if(libraryBusy||!newManual&&!retryDue&&(exhausted||!due||now-(st.lastLibraryAttemptAt||0)<60000))return;
  // 用户刚点了手动刷新时优先用用户 token；不能把这次点击改写成上一轮失败的自动重试。
  const retryNow=retryDue&&!newManual;
  // 自动任务（含自动重试）必须保证 token 比旧 job 大；否则单调闸门会让新
  // worker 直接「superseded」，用户看到的就是永远不动。
  const automatic=!newManual;
  const token=automatic?Math.max(now,(Number(job?.token)||0)+1):requested;
  // 跨宿主只允许一个下载者。锁由 worker 续心跳；宿主只负责抢锁和清死锁。
  const held=await readLibraryLock(LIBRARY_LOCK);
  if(held&&libraryLockActive(held,now)){
    if(job&&isLibraryTerminal(job))await updateJob("library",job);
    return;
  }
  const acquired=await acquireLibraryLock(LIBRARY_LOCK,token,{host:true,now});
  if(!acquired){
    if(job&&isLibraryTerminal(job))await updateJob("library",job);
    return;
  }
  const initial={phase:"downloading",token,automatic,receivedBytes:0,totalBytes:null,error:"",updatedAt:now,attempt:retryNow?(Math.max(1,Number(job?.attempt)||1)+1):1,maxAttempts:MAX_ATTEMPTS};
  if(retryNow)initial.retryOf=Number(job?.token)||0;
  let spawned=false;
  libraryBusy=true;
  try {
    // 权威文件里已经有更新 token 时不要拉起一个必然 superseded 的 worker。
    if(await writeLibraryJob(initial)===false){await releaseLibraryLock(LIBRARY_LOCK,token).catch(()=>{});return;}
    await syncLibraryProgress(initial);
    await updateJob("library",initial);
    const {spawn}=await import("node:child_process");
    const runner=process.versions.bun?"node":process.execPath;
    const stderrFile=join(DIR,".ir-library-worker-"+token+".log"),stderrHandle=await open(stderrFile,"a");
    let child;
    try{child=spawn(runner,[join(DIR,"lib","library-worker.mjs"),String(token),automatic?"automatic":"manual"],{cwd:DIR,detached:true,windowsHide:true,stdio:["ignore","ignore",stderrHandle.fd]});}finally{await stderrHandle.close();}
    log.info("library.spawn",{token,pid:child.pid||null,runner,attempt:initial.attempt,retryOf:initial.retryOf||null});
    // op 级：用户反馈「刷新没反应」时，日志能证明到底有没有拉起 worker。
    op(retryNow?"library.retry":"library.spawn",{token,pid:child.pid||null,runner,attempt:initial.attempt,retryOf:initial.retryOf||null,automatic});
    child.once("exit",(code,signal)=>{
      void (async()=>{
        try{
          if(typeof clearFileCache==="function")clearFileCache();
          const current=await readJSONFile(LIBRARY_JOB);
          if(!current||Number(current.token)!==token)return;
          if(isLibraryTerminal(current)){
            // worker 自己已经写好终态：立即同步展示文件，不等下一拍轮询。
            await syncLibraryProgress(current);await updateJob("library",current);await releaseLibraryLock(LIBRARY_LOCK,token);
            op("library.exit",{token,pid:child.pid||null,code,signal:signal||null,phase:current.phase});
            return;
          }
          // worker 可能只把成功兜底写进了 library-progress.js（权威 job 被占用）。
          // 迟到的 exit 不能把它改写成 error；能回填就回填，不能就留给下一拍重试。
          let healed=null;
          try{const progress=await readLibraryProgress();healed=newerLibraryJob(current,progress);}catch{}
          if(healed&&healed!==current&&isLibraryTerminal(healed)&&Number(healed.token)>=Number(current.token)){
            if(await writeLibraryJobIfAllowed(healed).catch(()=>false)){
              await syncLibraryProgress(healed);await updateJob("library",healed);await releaseLibraryLock(LIBRARY_LOCK,token);
              op("library.heal",{token:healed.token,phase:healed.phase,pid:child.pid||null});
            }
            op("library.exit",{token,pid:child.pid||null,code,signal:signal||null,phase:healed.phase,healed:true});
            return;
          }
          // 用户取消可能先写标记、worker 还没来得及写 cancelled 就被结束。
          let cancelToken=0;
          try{if(typeof LIBRARY_CANCEL!=="undefined"){const marker=await readJSONFile(LIBRARY_CANCEL);cancelToken=Number(marker?.token)||0;}}catch{}
          const cancelled=cancelToken>=token;
          // 保留真实退出原因，下一次 boot 不用再猜。日志不回传任意文本/凭据。
          // 退出码只说「进程没了」，worker 自己写的失败原因才是用户需要的答案。
          const workerNote=cancelled?"":(typeof readLibraryWorkerNote==="function"?await readLibraryWorkerNote(token):"");
          const exitText="模型库下载进程已退出（code="+String(code)+", signal="+String(signal||"none")+"）";
          const terminal=terminalLibraryJob(current,cancelled?"cancelled":"error",{error:cancelled?"已取消，继续使用原有数据":exitText+(workerNote?"；worker 记录："+workerNote:"")+"；旧缓存保留，可手动刷新或等待自动重试",exitCode:code,exitSignal:signal||null,stderrFile:basename(stderrFile),downloaded:false,failure:cancelled?"cancelled":"worker-exit",maxAttempts:MAX_ATTEMPTS,workerNote:workerNote||null});
          if(!await writeLibraryJobIfAllowed(terminal).catch(()=>false))return;
          await syncLibraryProgress(terminal);await updateJob("library",terminal);await releaseLibraryLock(LIBRARY_LOCK,token);
          op("library.exit",{token,pid:child.pid||null,code,signal:signal||null,phase:terminal.phase});
          if(!cancelled)note("warn","library worker exited",{token,code,signal:signal||null});
        }catch(err){note("warn","library exit handling failed",{token,msg:err?.message});}
      })();
    });
    child.once("error",err=>{
      const terminal=terminalLibraryJob(initial,"error",{error:"无法启动模型库下载："+(err?.message||String(err)),downloaded:false,failure:"spawn-error",spawnCode:err?.code||""});
      op("library.spawn-error",{token,msg:err?.message||String(err)});
      void writeLibraryJobIfAllowed(terminal).then((wrote)=>{if(!wrote)return;return syncLibraryProgress(terminal).then(()=>updateJob("library",terminal)).then(()=>releaseLibraryLock(LIBRARY_LOCK,token));}).catch(()=>{});
    });child.unref();
    spawned=true;
    await mutateState(s=>{s.lastLibraryAttemptAt=now;if(!automatic)s.lastLibraryToken=token;if(retryNow)s.libraryRetryOf=Number(job?.token)||0;});
  } catch(err) {
    // worker 已经起来了就让它自己写终态；这时释放锁/写 error 会制造第二个下载者。
    if(spawned){log.warn("library state update failed",{msg:err?.message});return;}
    const terminal=terminalLibraryJob(initial,"error",{error:"无法启动模型库下载："+(err?.message||String(err)),downloaded:false,failure:"spawn-error",spawnCode:err?.code||""});
    op("library.spawn-error",{token,msg:err?.message||String(err)});
    if(await writeLibraryJobIfAllowed(terminal).catch(()=>false)){
      await syncLibraryProgress(terminal).catch(()=>{});
      await updateJob("library",terminal).catch(()=>{});
    }
    await releaseLibraryLock(LIBRARY_LOCK,token).catch(()=>{});
  } finally {libraryBusy=false;}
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
  try {
    throw new Error("旧批量创建方案已停用；请新建 ir- 路由组并按真实模型统一选择成员");
  } catch (err) {
    st.lastGroupCommit = token;
    await mutateState((s) => { s.lastGroupCommit = token; });
    await updateJob("groups", { phase: "error", token, error: err?.message || String(err) });
  } finally { groupBusy = false; }
}

let groupEditBusy = false;
// 「当前 magpie 路由组」的批量编辑：只改选中的、未隐藏的组，写前备份并原子替换。
// 设置项覆盖公开路由组字段及 placed / members 成员内容；
// keys / accounts 是凭据，不在这里批量改。
const GROUP_EDIT_FIELDS = [
  "listedAs", "output", "noReroute", "speed", "name", "members", "placed", "routing", "affinity", "context", "unlists", "hidden", "match", "levels",
  "note", "family", "effort", "classifier", "classifierMore", "classifyPrompt",
  "pick", "review", "sink", "noSink", "firstToken", "patience", "classifyImage", "compact",
  "off", "fast", "ultra", "disabled", "redact", "template",
  "rules", "weights", "effortMaps",
];
const GROUP_LIST_FIELDS = new Set(["members", "placed", "match", "levels", "off", "fast", "ultra", "classifierMore"]);
const GROUP_INT_FIELDS = new Set(["context", "firstToken", "patience", "compact", "output"]);
const GROUP_BOOL_FIELDS = new Set(["unlists", "hidden", "sink", "noSink", "classifyImage", "disabled", "noReroute"]);
const GROUP_STRING_FIELDS = new Set(["listedAs", "speed", "name", "routing", "affinity", "note", "family", "effort", "classifier", "classifyPrompt", "pick", "review", "redact", "template"]);
const GROUP_JSON_FIELDS = new Set(["rules", "weights", "effortMaps"]);
const GROUP_AFFINITIES = new Set(["", "session", "turn", "off", "strict"]);
let groupModelsBusy=false;
async function syncGroupModels(options, run, explicit=false, allowGroupEdit=false) {
  if(groupModelsBusy||(groupEditBusy&&!allowGroupEdit)||compressBusy)return;
  const req=options?.irGroupModels, token=num(req?.token)||0, st=await loadState();
  if(explicit && (!token || token<= (st.lastGroupModels||0)))return;
  const selections=explicit ? req.selections : st.groupModelSelections||{};
  if(!selections || typeof selections!=="object" || Array.isArray(selections)){if(explicit)return;}
  groupModelsBusy=true;
  try {
    if(explicit)assertIRGroupIds(Object.keys(selections));
    const file=join(options.configDir,"providers.json"), text=await readFile(file,"utf8"), before=JSON.parse(text);
    const script=await readFile(DATA_JS,"utf8");
    const data=JSON.parse(script.slice(script.indexOf("=")+1,script.lastIndexOf(";")));
    const library=(await readModelLibrary(MODEL_LIBRARY))?.models||[];
    if(!allowGroupEdit && data.providerSig && data.providerSig!==await providerSigOf(options.configDir))throw new Error("模型目录已变化，请先刷新数据再同步路由组");
    // rows 是成功收集后的有效聊天模型快照；原配置还含决策/非聊天与旧插件模型，
    // 不能要求原配置的每个模型都出现在 rows。providerSig 检查保证快照未跨目录变更。
    // Without a library every selection would be filtered away; wait for it.
    if(!library.length && explicit){await updateJob("groupsEdit",{phase:"error",token,error:"模型库尚未就绪，请先更新模型库"});return false;}
    if(!Array.isArray(data?.rows)||!data.rows.length)return false;
    const previousAutoOff=st.groupModelChatOff||{};
    const matchBase=structuredClone(before);
    for(const g of matchBase.groups||[]){const prior=new Set((previousAutoOff[g.id]||[]).map(ref=>normalizeModelRefs([String(ref)],data.rows)[0]));if(Array.isArray(g.off)&&prior.size)g.off=g.off.filter(ref=>!prior.has(normalizeModelRefs([String(ref)],data.rows)[0]));}
    const chatCatalog=modelCatalog(data.rows,{strict:true});
    const matchRefs=Object.fromEntries((matchBase.groups||[]).filter(g=>g&&g.id).map(g=>[g.id,resolveGroupEntries(g,chatCatalog,{strict:true,nativeMembers:true}).entries.filter(e=>!String(e.id).startsWith("group/")&&e.covered===true).map(e=>e.id)]));
    const restored=restoreChatOnlyAutoOff(before,data.rows,st.groupModelFilters||{},previousAutoOff,matchRefs);
    const resolvedGroups=previewGroups(restored.config.groups||[],data.rows,{nativeMembers:true});
    const resolvedGroupRefs=Object.fromEntries(resolvedGroups.map(g=>[g.id,(g.models||[]).map(m=>m.placed)]));
    const usableSelections=selections&&typeof selections==="object"&&!Array.isArray(selections)?selections:{};
    const result=library.length ? planGroupModelSync({config:restored.config,selections:usableSelections,providers:st.groupModelProviders||{},rows:data.rows,entries:library,ownership:st.groupModelOwnership||{},filters:st.groupModelFilters||{},excludeIds:st.compressGroup?[st.compressGroup]:[],rowsComplete:true,selectAll:st.groupModelSelectAll||{},resolvedGroupRefs}) : {config:restored.config,selections:usableSelections,providers:st.groupModelProviders||{},ownership:st.groupModelOwnership||{},added:0,removed:0};
    const clean=result.selections,advanced={providers:result.providers};
    let compressId=st.compressGroup,compressModels=st.compressModels;
    const compress=result.config.groups?.find(g=>g.id===st.compressGroup&&g.note===COMPRESS_MARK);
    if(compress&&Array.isArray(data?.rows)){
      if(!isIRGroupId(compress.id)){let candidate="ir-compress",n=0;while(result.config.groups.some(g=>g!==compress&&g.id===candidate))candidate="ir-compress-"+(++n);result.config=renameIRGroup(result.config,compress.id,candidate,true);compressId=candidate;}
      const live=new Set((data.rows||[]).flatMap(r=>(r.models||[]).map(m=>r.providerId+"/"+m.id)));
      compressModels=normalizeCompressRefs(st.compressModels||compress.members,data.rows).filter(ref=>live.has(ref));
      const group=result.config.groups.find(g=>g.id===compressId);group.members=compressModels.slice();group.placed=compressModels.slice();
    }
    const pruned=pruneChatOnlyMembers(result.config,data.rows,st.groupModelFilters||{},restored.autoOff,matchRefs);
    result.config=pruned.config;result.autoChatOff=pruned.autoOff;
    const changed=JSON.stringify(result.config)!==JSON.stringify(before);
    if(changed) {
      if(await readFile(file,"utf8")!==text)throw new Error("magpie 配置刚变化，请重试");
      await mkdir(join(DIR,"backups"),{recursive:true});
      await writeFile(join(DIR,"backups","group-models-"+Date.now()+".json"),text);
      if(await readFile(file,"utf8")!==text)throw new Error("magpie 配置刚变化，请重试");
      await writeAtomic(file,JSON.stringify(result.config,null,2)+"\n");clearFileCache();
    }
    const stateChanged=JSON.stringify(st.groupModelSelections||{})!==JSON.stringify(clean)||JSON.stringify(st.groupModelProviders||{})!==JSON.stringify(advanced.providers)||JSON.stringify(st.groupModelOwnership||{})!==JSON.stringify(result.ownership)||JSON.stringify(st.groupModelChatOff||{})!==JSON.stringify(result.autoChatOff||{})||st.compressGroup!==compressId||JSON.stringify(st.compressModels)!==JSON.stringify(compressModels);
    if(explicit || stateChanged)await mutateState(s=>{s.groupModelSelections=clean;s.groupModelProviders=advanced.providers;s.groupModelOwnership=result.ownership;s.groupModelChatOff=result.autoChatOff||{};s.compressGroup=compressId;s.compressModels=compressModels;if(explicit)s.lastGroupModels=token;});
    if(explicit){await updateJob("groupsEdit",{phase:"done",token,count:result.added,error:""});await run("manual",{forceSave:true});}
    if(changed)log.op("route-groups.auto-sync",{added:result.added,removed:result.removed});
    return changed||stateChanged;
  } catch(err) {if(explicit)await updateJob("groupsEdit",{phase:"error",token,error:err.message});else log.warn("group model sync failed",{msg:err.message});}
  finally {groupModelsBusy=false;}
}
async function manageGroupEdit(options, run) {
  const req = options?.irGroupEdit;
  const token = num(req?.token) || 0;
  if (!token) return;
  const st = await loadState();
  if (token <= (num(st.lastGroupEdit) || 0)) return;
  if (groupEditBusy || groupModelsBusy || compressBusy) return;
  groupEditBusy = true;
  await updateJob("groupsEdit", { phase: "saving", token, error: "", createdGroup: null, deletedIds: [], renamedGroup:null });
  try {
    const file = join(options.configDir, "providers.json");
    const beforeText = await readFile(file, "utf8");
    let before = JSON.parse(beforeText);
    const patch = req.patch && typeof req.patch === "object" ? { ...req.patch } : {};
    const hasAbilitySource = Object.hasOwn(patch, "abilitySource");
    const abilitySource = patch.abilitySource;
    delete patch.abilitySource;
    if (hasAbilitySource && (typeof abilitySource !== "string" || !Object.hasOwn(ABILITY_SOURCES, abilitySource))) {
      throw new Error("未知的能力来源：" + String(abilitySource));
    }
    assertGroupSettingsPatch(patch);
    const editable=new Set((typeof GROUP_SETTINGS!=="undefined"?GROUP_SETTINGS:[]).map(s=>s.key).concat(["disabled","sink","noSink"]));
    if(typeof GROUP_SETTINGS!=="undefined"){const unknown=Object.keys(patch).find(key=>!editable.has(key));if(unknown)throw new Error("插件未展示的原生设置不允许修改："+unknown);}
    const requestedIds = Array.isArray(req.ids) ? req.ids.map(String) : [];
    assertIRGroupIds(requestedIds);
    for(const map of [req.selections,req.filters,req.providers,req.selectAll])if(map&&typeof map==="object"&&!Array.isArray(map))assertIRGroupIds(Object.keys(map));
    if(req.create===true){
      if(requestedIds.length||Object.keys(patch).length||hasAbilitySource||req.selections||req.filters||req.providers||req.selectAll)throw new Error("新建路由组不接受自定义 ID、设置或成员");
      const created=createIRGroup(before);before=created.config;requestedIds.push(created.id);
    }
    const ids = new Set(requestedIds);
    const renameFrom=requestedIds[0],renameTo=req.renameTo;
    if(renameTo && (req.create||req.delete||requestedIds.length!==1))throw new Error("修改 ID 只能操作一个现有路由组");
    if (!ids.size) throw new Error("没有选中路由组");
    if([...ids].some(id=>!before.groups?.some(g=>String(g.id)===id&&g.hidden!==true)))throw new Error("选中的 ir- 路由组已隐藏或删除");
    if(req.removeExternal!=null){
      if(req.create||req.delete||renameTo||requestedIds.length!==1||Object.keys(patch).length||hasAbilitySource||req.selections||req.filters||req.providers||req.selectAll)throw new Error("删除外部模型不接受其它设置操作");
      const script=await readFile(DATA_JS,"utf8"),data=JSON.parse(script.slice(script.indexOf("=")+1,script.lastIndexOf(";")));
      const refs=Object.fromEntries((typeof previewGroups==="function"?previewGroups(before.groups||[],data.rows||[],{nativeMembers:true}):[]).map(g=>[g.id,(g.models||[]).map(m=>m.placed)]));
      const target=normalizeModelRefs([String(req.removeExternal)],data.rows||[])[0];
      if((st.groupModelOwnership?.[requestedIds[0]]||[]).some(ref=>normalizeModelRefs([ref],data.rows||[])[0]===target))throw new Error("插件添加的模型请在添加模型中取消勾选");
      if(before.groups?.find(g=>g.id===requestedIds[0])?.note===COMPRESS_MARK)throw new Error("压缩组请在压缩模型设置中管理");
      const removal=removeExternalGroupModel(before,requestedIds[0],String(req.removeExternal),data.rows||[],refs);
      if(!removal.removed)throw new Error("此模型已不在路由组中，请刷新数据");
      before=removal.config;
    }
    if(req.delete===true){
      if(req.create||Object.keys(patch).length||hasAbilitySource||req.selections||req.filters||req.providers||req.selectAll)throw new Error("删除路由组不接受其它设置或成员操作");
      before=deleteIRGroups(before,[...ids]);
    }
    let changed = req.delete===true?ids.size:0;
    for (const g of before.groups || []) {
      if (!isIRGroupId(g.id) || g.hidden === true || !ids.has(String(g.id))) continue;
      for (const field of GROUP_EDIT_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
        const value = patch[field];
        if (GROUP_LIST_FIELDS.has(field)) {
          const list = Array.isArray(value) ? value : (typeof value === "string" ? value.split(/[,\n]/) : []);
          const clean = list.map((x) => String(x).trim()).filter(Boolean);
          // Explicit empty lists clear previous settings.
          if (field === "match") {
            const bad = clean.find((p) => !p.includes("*") && !/^(re|free):/.test(p));
            if (bad) throw new Error("匹配规则必须含 *，或以 re: / free: 开头：" + bad);
          }
          g[field] = clean;
        } else if (GROUP_INT_FIELDS.has(field)) {
          const n = num(value);
          if (n == null || n < (["context","firstToken","patience"].includes(field)?-1:0)) continue;
          g[field] = Math.round(n);
        } else if (GROUP_BOOL_FIELDS.has(field)) {
          const on = value === true || value === "true";
          const off = value === false || value === "false";
          if (!on && !off) continue;
          g[field] = on;
          if (field === "sink" && on) g.noSink = false;
          if (field === "noSink" && on) g.sink = false;
        } else if (GROUP_STRING_FIELDS.has(field)) {
          if (typeof value !== "string") continue;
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
    if (!changed && req.create !== true) throw new Error("选中的路由组都已隐藏或删除");
    let savedSelections, savedOwnership, savedFilters, savedProviders, savedSelectAll;
    if(req.selections && typeof req.selections==="object" && !Array.isArray(req.selections)){
      const known=new Set((await readModelLibrary(MODEL_LIBRARY))?.models?.map(m=>m.id)||[]);
      if(!known.size)throw new Error("模型库尚未就绪，请先更新模型库");
      for(const id of ids)if(!Array.isArray(req.selections[id]))throw new Error("请提交所选组的完整真实模型选择");
      savedSelections={...(st.groupModelSelections||{})};
      for(const id of ids)if(Array.isArray(req.selections[id])){
        if(req.selections[id].some(model=>!known.has(String(model))))throw new Error("选中的真实模型尚未完整载入模型库，保留原组，请更新模型库后重试");
        savedSelections[id]=[...new Set(req.selections[id].map(String))];
      }
      const script=await readFile(DATA_JS,"utf8"), data=JSON.parse(script.slice(script.indexOf("=")+1,script.lastIndexOf(";")));
      if(req.providers && typeof req.providers==="object" && !Array.isArray(req.providers)){
        savedProviders={...(st.groupModelProviders||{})};
        const entries=(await readModelLibrary(MODEL_LIBRARY))?.models||[];
        for(const id of ids){
          if(!req.providers[id]||typeof req.providers[id]!=="object"||Array.isArray(req.providers[id]))continue;
          savedProviders[id]={};
          for(const [provider,sub] of Object.entries(req.providers[id])){
            const publisher=typeof sub?.provider==="string"?sub.provider:provider.split("|")[0];
            const seriesKey=typeof sub?.seriesKey==="string"?sub.seriesKey:(provider.includes("|")?provider.slice(provider.indexOf("|")+1):"");
            const publisherIds=new Set(entries.filter(m=>String(m.providerId||m.providerName||"unknown")===publisher).map(m=>m.id));
            // The picker submits the complete current series snapshot. Keep the
            // series identity and validated IDs rather than treating pub|series
            // as a publisher (which erased known and re-added unchecked models).
            const current=seriesKey?(Array.isArray(sub?.known)?sub.known:[]).filter(model=>publisherIds.has(model)):[...publisherIds];
            const old=st.groupModelProviders?.[id]?.[provider];
            savedProviders[id][provider]={enabled:sub?.enabled===true,known:old?.enabled&&sub?.enabled===true?[...new Set([...(old.known||[]),...current])]:current,...(seriesKey?{provider:publisher,seriesKey}:{})};
          }
        }
      }
      // Only reconcile selected groups; preserve ownership of native members.
      savedFilters={...(st.groupModelFilters||{})};
      // 过滤规则是「添加模型」时的即时判断，不能把被过滤的模型写进持久排除表：
      // 旧实现一保存就把所有仅聊天/非图片模型记进 excluded，之后取消勾选也回不来。
      for(const id of ids){
        const raw=req.filters&&typeof req.filters==="object"&&!Array.isArray(req.filters)?req.filters[id]:null;
        if(!raw||typeof raw!=="object"||Array.isArray(raw))continue;
        const months=Number(raw.months);
        savedFilters[id]={noChat:raw.noChat===true,imageOnly:raw.imageOnly===true,filter:raw.filter===true,...(raw.months!=null&&Number.isFinite(months)&&months>0?{months:Math.min(100,Math.max(1,Math.trunc(months)))}:{})};
      }
      const entries=(await readModelLibrary(MODEL_LIBRARY))?.models||[];
      const result=reconcileSelectedModels(before,savedSelections,data.rows||[],st.groupModelOwnership||{},savedFilters,[...ids],entries,Date.now(),Object.fromEntries((typeof previewGroups==="function"?previewGroups(before.groups||[],data.rows||[],{nativeMembers:true}):[]).map(g=>[g.id,(g.models||[]).map(m=>m.placed)])));
      before.groups=result.config.groups;savedOwnership=result.ownership;
    }
    // 过滤开关本身也可以单独保存：勾选「禁止添加仅聊天模型」后，下一次刷新
    // （或本函数尾部的同步）必须能立即裁剪现有成员，不必等用户再点保存。
    if(req.filters && typeof req.filters==="object" && !Array.isArray(req.filters)){
      savedFilters={...(savedFilters||st.groupModelFilters||{})};
      for(const id of ids){
        const raw=req.filters[id];
        if(!raw||typeof raw!=="object"||Array.isArray(raw))continue;
        const months=Number(raw.months);
        savedFilters[id]={noChat:raw.noChat===true,imageOnly:raw.imageOnly===true,filter:raw.filter===true,...(raw.months!=null&&Number.isFinite(months)&&months>0?{months:Math.min(100,Math.max(1,Math.trunc(months)))}:{})};
      }
    }
    // 「全选」标记：这个组要整份模型库。宿主每次刷新都按它算，
    // 模型库新增条目、关掉「过滤 N 个月」都会自动跟上。
    if(req.selectAll&&typeof req.selectAll==="object"&&!Array.isArray(req.selectAll)){
      savedSelectAll={...(st.groupModelSelectAll||{})};
      for(const id of ids){const on=req.selectAll[id]===true;if(on)savedSelectAll[id]=true;else delete savedSelectAll[id];}
    }
    // 改名请求只带 renameTo、不带标记，但迁移在下面统一做；
    // 这里补一份现状，否则新 ID 上会把「全选」丢掉。
    if(!savedSelectAll&&renameTo)savedSelectAll={...(st.groupModelSelectAll||{})};
    if(req.modelRefs!=null){
      if(req.create||req.delete||requestedIds.length!==1||Object.keys(req.modelRefs||{}).some(key=>key!==requestedIds[0])||!req.modelRefs||typeof req.modelRefs!=="object"||!Array.isArray(req.modelRefs[requestedIds[0]]))throw new Error("模型列表草稿格式无效");
      const id=requestedIds[0],g=before.groups.find(g=>g.id===id);
      if(g.note===COMPRESS_MARK)throw new Error("压缩组请在压缩模型设置中管理");
      const script=await readFile(DATA_JS,"utf8"),data=JSON.parse(script.slice(script.indexOf("=")+1,script.lastIndexOf(";")));
      const original=JSON.parse(beforeText),old=original.groups.find(g=>g.id===id),resolved=typeof previewGroups==="function"?previewGroups(original.groups||[],data.rows||[],{nativeMembers:true}).find(g=>g.id===id):null;
      const permitted=new Set(normalizeModelRefs([...(old.members||[]),...(resolved?.models||[]).map(m=>m.placed),...(g.members||[])],data.rows||[]));
      const refs=[...new Set(normalizeModelRefs(req.modelRefs[id].map(String),data.rows||[]))];
      if(refs.some(ref=>!permitted.has(ref)||ref.startsWith("group/")))throw new Error("模型列表包含未核实的引用，请刷新后重试");
      g.members=refs;g.placed=refs.slice();g.match=[];
      savedOwnership={...(savedOwnership||st.groupModelOwnership||{}),[id]:(savedOwnership?.[id]||st.groupModelOwnership?.[id]||[]).filter(ref=>refs.includes(ref))};
      const selectedIds=new Set((data.rows||[]).flatMap(r=>(r.models||[]).filter(m=>refs.includes(r.providerId+"/"+m.id)).map(m=>m.realModel?.id||m.libraryId).filter(Boolean)));
      savedSelections={...(savedSelections||st.groupModelSelections||{}),[id]:(savedSelections?.[id]||st.groupModelSelections?.[id]||[]).filter(model=>selectedIds.has(model))};
    }
    if(renameTo){
      before=renameIRGroup(before,renameFrom,renameTo);
      if(renameFrom!==renameTo)for(const map of [savedSelections,savedOwnership,savedFilters,savedProviders,savedSelectAll])if(map&&Object.hasOwn(map,renameFrom)){map[renameTo]=map[renameFrom];delete map[renameFrom];}
    }
    const latest = await readFile(file, "utf8");
    if (latest !== beforeText) throw new Error("路由组刚在 magpie 中变化，请重试");
    await mkdir(join(DIR, "backups"), { recursive: true });
    await writeFile(join(DIR, "backups", "providers-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), beforeText, "utf8");
    if(await readFile(file,"utf8")!==beforeText)throw new Error("路由组刚在 magpie 中变化，请重试");
    await writeAtomic(file, JSON.stringify(before, null, 2) + "\n");
    st.lastGroupEdit = token;
    let publishedAbilitySource = "abilityIndex";
    await mutateState((s) => { s.lastGroupEdit = token; if(savedSelections)s.groupModelSelections=savedSelections; if(savedOwnership)s.groupModelOwnership=savedOwnership; if(savedFilters)s.groupModelFilters=savedFilters; if(savedProviders)s.groupModelProviders=savedProviders; if(savedSelectAll)s.groupModelSelectAll=savedSelectAll;
      if(req.create===true){
        const id=requestedIds[0];
        s.groupModelSelections={...(s.groupModelSelections||{}),[id]:[]};
        s.groupModelProviders={...(s.groupModelProviders||{}),[id]:{}};
        s.groupModelFilters={...(s.groupModelFilters||{}),[id]:{noChat:false,imageOnly:false,filter:true,months:6}};
      }
      if(hasAbilitySource){s.groupAbilitySources={...(s.groupAbilitySources||{})};for(const id of ids)s.groupAbilitySources[id]=abilitySource;}
      if(req.delete===true)for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupModelSelectAll","groupModelChatOff","groupAbilitySources"])for(const id of ids)if(s[key])delete s[key][id];
      if(renameTo && renameFrom!==renameTo && s.groupAbilitySources && Object.hasOwn(s.groupAbilitySources,renameFrom)){s.groupAbilitySources[renameTo]=s.groupAbilitySources[renameFrom];delete s.groupAbilitySources[renameFrom];}
      if(renameTo)renameGroupState(s,renameFrom,renameTo);
      if(req.create===true || renameTo){
        const source=s.groupAbilitySources?.[req.create===true?requestedIds[0]:renameTo];
        publishedAbilitySource=typeof source==="string" && Object.hasOwn(ABILITY_SOURCES,source)?source:"abilityIndex";
      }
      if(ids.has(st.compressGroup)&&req.selections){const group=before.groups.find(g=>g.id===(renameTo||st.compressGroup));if(group)s.compressModels=(group.members||[]).slice();}
    });
    clearFileCache();
    // Publish the saved group itself: a short-lived host may stop before data.js refreshes.
    // The source is a virtual view for the immediate UI update, not a native group field.
    const publishGroup=id=>{const group=before.groups.find(g=>g.id===id);return group?{...group,abilitySource:publishedAbilitySource}:null;};
    const createdGroup=req.create===true?publishGroup(requestedIds[0]):null;
    await updateJob("groupsEdit", { phase: "done", token, count: changed, error: "", createdGroup, createdModelFilters:createdGroup?{noChat:false,imageOnly:false,filter:true,months:6}:null, deletedIds: req.delete===true?[...ids]:[], renamedGroup:renameTo?{from:renameFrom,group:publishGroup(renameTo)}:null });
  // 任务状态已经记了 job.groupsEdit；这里补一条明确的操作日志便于回看。ids/token 都在本次提交里。
  // 个别离线测试只注入最小宿主上下文（没有 logger）；补日志失败不能把已完成的编辑翻成 error。
    try { log.op("route-groups.edit", { token, ids: [...ids], created: req.create === true, deleted: req.delete === true }); } catch {}
    // 组过滤和成员草稿保存后立即复用同一同步路径，让 noChat / imageOnly 等
    // 影响成员的选择在这次保存中就持久化；失败时由后续配置刷新重试。
    if(typeof syncGroupModels==="function")await syncGroupModels(options,run,false,true);
    try {await run("manual", { forceSave: true });}
    catch(err){log.warn("group saved but data refresh failed",{msg:err?.message});}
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
  const { mutateHistory } = await import("./lib/fp-mailbox.mjs");
  await mutateHistory(DIR, () => records.slice(0, FP_HISTORY));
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
    if (!["clear", "delete"].includes(req.action)) return;
    const { mutateHistory } = await import("./lib/fp-mailbox.mjs");
    const records = await mutateHistory(DIR, current => req.action === "clear" ? [] : current.filter(r => num(r.at) !== num(req.at)));
    await updateJob("fingerprints", { phase: "done", count: records.length, updatedAt: Date.now() });
  } catch (err) {
    log.warn("fingerprint history action failed", { msg: err?.message });
  }
}

// 参考库后台下载可能跨越宿主 dispose；所有发布都要检查 epoch。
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


// 指纹长采样不在共享 Bun 宿主里发送：原静态页确认后提交一次性意图，
// 独立 Node 工作进程经本机网关发题；静态进度读取与取消不依赖网页联网。
// 本机 DSH 桥接：服务是独立常驻进程（宿主是短命的），这里只负责发现/拉起、
// 推送设置，然后「按需」问一次连通性和模型列表。
//
// 为什么不再每 5 秒轮询：DIC 的 health 每问一次都会改写 jobs.bridge /
// jobs.fpCatalog，页面跟着重画，模型列表就时不时空白一下。现在：
//   · 本地状态说已连通 → 一个请求都不发（连上就永久停）；
//   · 只有设置页点了「测试连通性」（新的 irBridgeTestAt）才跑一次真实往返；
//   · 模型列表只在页面给了新的 irFpCatalogAt 时问一次，拿到非空列表就落盘并停；
//   · 没连通 / 列表没拿到 → 每 1 秒重试一次（unref 定时器，不阻塞宿主）；
//   · 任何真实请求失败（fpStart/fpStatus/fpCatalog/bridgeStatus）＝掉线：
//     状态改回未连通并重新开始 1 秒重试，页面自然显示未连接。
const BRIDGE_RETRY_MS = 1000;
let bridgeLaunch = null;
let bridgeModulePromise = null;
let bridgeBooted = false;        // 本实例是否已经拉起过服务并读过状态
let bridgeEverStarted = false;   // 这个插件目录里，桥接服务曾经成功跑起来过
let bridgeWatchdog = false;      // 独立守护进程是否已经在跑（它不依赖本宿主存活）
let bridgeMissing = false;       // 缺桥接组件：重试没意义，等用户重装插件
let bridgeConnected = false;     // 缓存的连通状态（成功后不再发请求）
let bridgePeer = "";
let bridgeError = "";
let bridgeCheckedAt = 0;
let bridgeService = { serviceStarted: false, running: false };
let bridgeTestedAt = 0;          // 已处理到的 irBridgeTestAt
let bridgeCatalogToken = 0;      // 已成功拿到列表的 irFpCatalogAt
let bridgeRetryTimer = null;
let bridgeLastAttemptAt = 0;     // 上一次真正发请求的时间（1 秒节流用）
let logDirToken = 0;             // 已处理到的 irOpenLogDir
let fpCatalogModule = null;

// 桥接模块与本地模型列表缓存都只在真正用到时加载，宿主启动路径不为它们多做解析。
function bridgeModule() {
  if (!bridgeModulePromise) bridgeModulePromise = import("./lib/bridge-host.mjs");
  return bridgeModulePromise;
}
function fpCatalogLib() {
  if (!fpCatalogModule) fpCatalogModule = import("./lib/fp-catalog.mjs");
  return fpCatalogModule;
}

// 页面按 jobs.bridge 渲染：只在 phase/connected/peer/error 真的变了时写，
// 不因为每次多了一个时间戳就把页面重画一遍。
function bridgeJobChanged(prev, next) {
  return (prev.phase || "") !== (next.phase || "") || (prev.connected === true) !== (next.connected === true)
    || String(prev.peer || "") !== String(next.peer || "") || String(prev.error || "") !== String(next.error || "")
    || Number(prev.token || 0) !== Number(next.token || 0)
    || JSON.stringify(prev.linkTest || null) !== JSON.stringify(next.linkTest || null);
}
async function publishBridge(patch, epoch = null) {
  if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return false;
  if (!jobsCache) jobsCache = readJSON(JOBS) || {};
  const prev = jobsCache.bridge || {};
  const next = { ...prev, ...patch };
  if (!bridgeJobChanged(prev, next)) return false;
  await updateJob("bridge", { ...patch, at: Number(patch.checkedAt) || Date.now() }, epoch);
  return true;
}

// 连通状态存进插件自己的状态文件：宿主是短命的，下次起来看到「已连通」
// 就不该再问一遍。只记页面需要的几个事实，不复制 DIC 的任何数据。
async function rememberBridge(patch) {
  await mutateState((s) => {
    const prev = s.bridge && typeof s.bridge === "object" ? s.bridge : {};
    s.bridge = { ...prev, ...patch, at: Date.now() };
  });
}

function clearBridgeRetry() {
  if (bridgeRetryTimer) { clearTimeout(bridgeRetryTimer); bridgeRetryTimer = null; }
}
// 没连通 / 模型列表还没拿到时的 1 秒重试。只用一个 unref 定时器，不占住宿主。
function scheduleBridgeRetry(options, epoch = null, run = null) {
  if (bridgeRetryTimer || pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return;
  bridgeRetryTimer = setTimeout(() => {
    bridgeRetryTimer = null;
    Promise.resolve(manageBridge(options, epoch, run)).catch(() => {}).finally(() => {
      // 这一拍可能被 1 秒节流挡下、或和别的调用撞车：只要还需要，就把下一拍排上。
      if (bridgeNeedsWork(options)) scheduleBridgeRetry(options, epoch, run);
    });
  }, BRIDGE_RETRY_MS);
  if (bridgeRetryTimer.unref) bridgeRetryTimer.unref();
}
// 还需要继续问吗？连上且两个 token 都处理完 → 永久停。
function bridgeNeedsWork(options) {
  if (pluginDisposed || bridgeMissing) return false;
  if (!bridgeBooted) return true;
  if ((num(options?.irBridgeTestAt) || 0) > bridgeTestedAt) return true;
  if ((num(options?.irFpCatalogAt) || 0) > bridgeCatalogToken) return true;
  return !bridgeConnected;
}

async function markBridgeOnline(info = {}, epoch = null) {
  const now = Date.now();
  bridgeConnected = true; bridgeError = ""; bridgePeer = String(info.peer || bridgePeer || "");
  bridgeCheckedAt = num(info.checkedAt) || now;
  await rememberBridge({ connected: true, peer: bridgePeer, checkedAt: bridgeCheckedAt, lastError: "" });
  const changed = await publishBridge({ phase: "connected", connected: true, peer: bridgePeer, error: "",
    checkedAt: bridgeCheckedAt, verifiedAt: num(info.verifiedAt) || 0, ...bridgeService,
    ...(info.linkTest ? { linkTest: info.linkTest } : {}),
    ...(num(info.token) ? { token: num(info.token) } : {}) }, epoch);
  if (changed) log.op("bridge.connected", { peer: bridgePeer, checkedAt: bridgeCheckedAt });
  clearBridgeRetry();   // 连上就停：之后不再发健康检查
  return changed;
}
async function markBridgeOffline(info = {}, epoch = null) {
  const now = Date.now();
  bridgeConnected = false;
  bridgeError = String(info.error || bridgeError || "未连接").slice(0, 200);
  bridgeCheckedAt = num(info.checkedAt) || now;
  await rememberBridge({ connected: false, peer: bridgePeer, checkedAt: bridgeCheckedAt, lastError: bridgeError });
  const changed = await publishBridge({ phase: info.phase || "disconnected", connected: false, peer: bridgePeer,
    error: bridgeError, checkedAt: bridgeCheckedAt, ...bridgeService,
    ...(num(info.token) ? { token: num(info.token) } : {}) }, epoch);
  if (changed) log.op("bridge.disconnected", { error: bridgeError });
  return changed;
}

// 本地缓存里的模型列表：宿主一起来就放进 jobs.fpCatalog，页面不必等 DIC 在线；
// 内容没变就不写（页面按 at 判断要不要重画）。
async function publishCachedCatalog(epoch = null) {
  const lib = await fpCatalogLib();
  const cached = await lib.readFpCatalog(DIR);
  if (!cached.providers.length) return false;
  if (!jobsCache) jobsCache = readJSON(JOBS) || {};
  const prev = jobsCache.fpCatalog || {};
  if (Number(prev.at || 0) === Number(cached.at || 0)) return false;
  await updateJob("fpCatalog", { at: cached.at, providers: cached.providers }, epoch);
  return true;
}

// data.js 里的 fpCatalog 也要跟上（页面首屏直接读它）。run("config") 在刷新正忙
// 时会被直接跳过、config 又没有 manual 那种补跑，所以这里等它空下来再试几次。
async function refreshDataAfterCatalog(run) {
  for (let i = 0; i < 20 && !pluginDisposed; i++) {
    if (await run("config", { forceSave: true })) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// 问一次模型列表。只有拿到非空 providers 才算成功：落盘、发布 jobs，并让
// data.js 也重算一份（页面首屏读的 payload.fpCatalog 来自本地缓存）。
// 空列表/失败返回 false，交给 1 秒重试。
async function fetchBridgeCatalog(mod, token, epoch = null, run = null) {
  const catalog = await mod.fpCatalog({ pluginDir: DIR });
  if (catalog?.ok !== true) {
    // 连接类失败＝掉线，状态改回未连通（重试仍在 finally 里排）。
    if (mod.bridgeConnectionFailed?.(catalog)) await markBridgeOffline({ error: String(catalog.error || "桥接请求失败") }, epoch);
    return false;
  }
  const providers = Array.isArray(catalog.providers) ? catalog.providers : [];
  if (!providers.length) return false;   // DIC 还没上报过列表
  const lib = await fpCatalogLib();
  const saved = await lib.writeFpCatalog(DIR, { at: catalog.at, providers });
  if (!saved) return false;
  bridgeCatalogToken = Math.max(bridgeCatalogToken, token);
  await mutateState((s) => { s.lastFpCatalogToken = Math.max(num(s.lastFpCatalogToken) || 0, token); });
  await updateJob("fpCatalog", { at: saved.at, providers: saved.providers }, epoch);
  log.op("bridge.catalog", { token, at: saved.at, providers: saved.providers.length,
    models: saved.providers.reduce((n, p) => n + p.models.length, 0) });
  // data.js 里的 fpCatalog 是页面首屏用的：趁这次落盘重算一份。
  if (run) void refreshDataAfterCatalog(run);
  return true;
}

// 未连通时探一次状态。连上就记下来并停；没连上由重试定时器继续。
async function probeBridge(mod, epoch = null) {
  const status = await mod.bridgeStatus({ pluginDir: DIR });
  if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return false;
  if (status?.connected === true) {
    await markBridgeOnline({ peer: status.peer, checkedAt: status.checkedAt, verifiedAt: status.verifiedAt, linkTest: status.linkTest }, epoch);
    return true;
  }
  // 服务本身不在（进程死了 / 端口没人听）：把闩锁放开，让下一拍重新拉起。
  // 只探活不重拉，桥接服务一旦掉线就只能等宿主重启——这就是之前「连不
  // 上」持续好几分钟的原因。这里必须放开 bridgeBooted。
  if (status && status.serviceUp === false) {
    bridgeBooted = false;
    log.op("bridge.service-down", { error: status.error || "本机桥接服务未运行" });
  }
  await markBridgeOffline({ error: status?.error || "未连接", checkedAt: status?.checkedAt, phase: "disconnected" }, epoch);
  return false;
}

// 把桥接服务拉起来（或确认它已经在跑），并把设置推给它。
// 关键在于「拉起失败绝不能把闩锁锁死」：一旦 bridgeBooted 变成 true，
// 这个宿主实例就再也不会走 ensureBridge，桥接服务死了也只能等下次宿主
// 重启。这正是之前「总是连接异常」的根因：服务在 00:33 掉了，宿主却只
// 探活不重拉，直到三分钟后宿主重启才恢复。
// 真正的「永远在线」靠的是下面这个独立守护进程：它由宿主拉起一次，之后
// 自己每 3 秒探活、服务没了就重拉，完全不依赖宿主定时器——magpie 最小化
// 到托盘、插件重载、甚至 magpie 退出，桥接都还在。宿主只负责确保它在跑。
async function ensureBridgeWatchdog(mod, options) {
  if (bridgeWatchdog) return true;
  if (typeof mod.ensureWatchdog !== "function") return false;
  const result = await mod.ensureWatchdog({
    pluginDir: DIR,
    version: VERSION,
    magpieUrl: String(options?.magpieGateway || FP_GATEWAY),
  });
  bridgeWatchdog = result?.running === true;
  log.op("bridge.watchdog", { running: bridgeWatchdog, pid: result?.pid || 0, started: result?.started === true, reason: result?.reason || "" });
  return bridgeWatchdog;
}

async function startBridge(mod, options, epoch, started) {
  // 没有 runner ＝插件没装全，重试也没意义。但桥接服务可能正在跑
  // （上一版装的、或者服务已经在监听端口）：这时把它判成「永久缺失」
  // 会误伤，started.running 为 true 就说明服务其实活着。
  if (started.reason === "missing_runner" && started.running !== true) {
    bridgeMissing = true;
    await publishBridge({ phase: "error", connected: false, error: "缺少本机桥接组件，请完整安装 IR 插件。" }, epoch);
    log.op("bridge.missing-runner", {});
    return false;
  }
  // 拉不起来：闩锁保持 false，下一拍还会再试。
  if (started.running !== true) {
    await publishBridge({ phase: "disconnected", connected: false, error: "本机桥接服务未运行；正在尝试重新启动" }, epoch);
    log.op("bridge.start-failed", { reason: started.reason || "not-running" });
    return false;
  }
  // 跑着的是上一版 IR 的桥接进程：协议可能已经变了，换成当前版本。
  // 换版本时指纹任务会从磁盘快照迁移，测试不会作废。
  if (started.needsRestart === true) {
    const swapped = await mod.restartBridge?.({ pluginDir: DIR, version: VERSION, magpieUrl: String(options?.magpieGateway || FP_GATEWAY) });
    if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return false;
    if (swapped?.running !== true) {
      await publishBridge({ phase: "disconnected", connected: false, error: "本机桥接服务正在重启；正在尝试重新启动" }, epoch);
      log.op("bridge.restart-failed", { reason: swapped?.reason || "not-running" });
      return false;
    }
    log.op("bridge.restarted", { from: started.currentVersion || "", to: VERSION });
  }
  // 服务确实起来了。bridgeBooted 记的是「状态读过了」，不是「服务活着」：
  // 服务之后死掉时，probeBridge 会把它清掉，下一拍重新走 ensureBridge。
  bridgeBooted = true;
  bridgeEverStarted = true;
  bridgeService = { serviceStarted: started.started === true, running: started.running === true };
  const settings = options?.settings || {};
  const keywords = Array.isArray(settings.upstreamKeywords) ? settings.upstreamKeywords : [];
  await mod.publishBridgeState({ pluginDir: DIR, configDir: options?.configDir || "", settings, keywords });
  const st = await loadState();
  bridgeTestedAt = Math.max(bridgeTestedAt, num(st.lastBridgeTestAt) || 0);
  bridgeCatalogToken = Math.max(bridgeCatalogToken, num(st.lastFpCatalogToken) || 0);
  logDirToken = Math.max(logDirToken, num(st.lastLogDirToken) || 0);
  const cached = st.bridge && typeof st.bridge === "object" ? st.bridge : null;
  // 上次宿主已经确认过「已连通」：直接认为已连通，不再发任何健康检查。
  if (cached?.connected === true) await markBridgeOnline({ peer: cached.peer, checkedAt: num(cached.checkedAt) || num(cached.at) || Date.now() }, epoch);
  return true;
}

async function manageBridge(options, epoch = null, run = null, flags = null) {
  if (pluginDisposed) return;
  if (epoch != null && epoch !== activeHostEpoch) return;   // 旧宿主留下的定时器不再干活
  const testToken = num(options?.irBridgeTestAt) || 0;
  const catalogToken = num(options?.irFpCatalogAt) || 0;
  const pending = testToken > bridgeTestedAt || catalogToken > bridgeCatalogToken;
  // 轻量 watcher 每秒会走到这里：只负责发现新 token，没有就立刻返回，不发任何请求。
  if (flags?.tokensOnly && !pending) return;
  if (bridgeMissing) return;
  if (bridgeBooted && bridgeConnected && !pending) return;   // 连上且没有新动作：不读文件也不发请求
  if (bridgeLaunch) return bridgeLaunch;
  // 未连通/列表没拿到时，boot、待办轮询和 1 秒定时器都会调到这里：距上次尝试
  // 不足 1 秒就等下一拍，免得调用方一多就把「1 秒重试」变成密集轰炸。
  // 这个节流必须无条件生效：掉线时每一拍都要探活 + 试着拉起服务，
  // 两类请求各打一次，不节流的话一秒能打四五个请求，本机服务会被问爆。
  if (Date.now() - bridgeLastAttemptAt < BRIDGE_RETRY_MS) return;
  bridgeLastAttemptAt = Date.now();
  const task = (async () => {
    try {
      const mod = await bridgeModule();
      if (!bridgeBooted) {
        // 启动：缓存里的模型列表先发布；再拉起桥接服务并推设置。一个实例只做一次。
        await publishCachedCatalog(epoch);
        // 先确保守护进程在跑：它才是「桥接永远在线」的保证。哪怕下面
        // ensureBridge 这一拍失败，守护进程也会在几秒内把服务拉起来。
        await ensureBridgeWatchdog(mod, options);
        const started = await mod.ensureBridge({ pluginDir: DIR, version: VERSION, magpieUrl: String(options?.magpieGateway || FP_GATEWAY) });
        if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return;
        await startBridge(mod, options, epoch, started);
      }
      // 1) 设置页点了「测试连通性」：才跑一次真实往返。
      if (testToken > bridgeTestedAt) {
        bridgeTestedAt = testToken;
        await mutateState((s) => { s.lastBridgeTestAt = Math.max(num(s.lastBridgeTestAt) || 0, testToken); });
        await publishBridge({ phase: "testing", token: testToken, connected: false, error: "" }, epoch);
        const result = await mod.testBridge({ pluginDir: DIR, token: testToken });
        if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return;
        log.op("bridge.test", { token: testToken, connected: result?.connected === true });
        if (result?.connected === true) {
          await markBridgeOnline({ peer: result.peer, checkedAt: result.checkedAt, verifiedAt: result.verifiedAt, linkTest: result.linkTest, token: testToken }, epoch);
        } else {
          await markBridgeOffline({ phase: "error", token: testToken, error: String(result?.error || "未连接") }, epoch);
        }
        return;
      }
      // 2) 新的模型列表 token：问一次，拿到非空列表就落盘并停（否则 finally 排 1 秒重试）。
      if (catalogToken > bridgeCatalogToken) await fetchBridgeCatalog(mod, catalogToken, epoch, run);
      // 3) 没连通才探一次；连上就永久停。
      if (!bridgeConnected) await probeBridge(mod, epoch);
    } catch (err) {
      log.warn("bridge manage failed", { msg: err?.message });
      if (!bridgeBooted) bridgeMissing = true;   // 启动就失败：重试只会刷日志
      await publishBridge({ phase: "error", connected: false, error: String(err?.message || err).slice(0, 200) }, epoch);
    } finally {
      if (bridgeLaunch === task) bridgeLaunch = null;
      if (!pluginDisposed && (epoch == null || epoch === activeHostEpoch)) {
        if (bridgeNeedsWork(options)) scheduleBridgeRetry(options, epoch, run);
        else clearBridgeRetry();
      }
    }
  })();
  bridgeLaunch = task;
  await task;
}

// 真实请求失败 = 掉线。fpStart/fpStatus/fpCatalog/bridgeStatus 返回连接类错误时
// 调它：把缓存改回未连通并重新开始 1 秒重试，页面就会显示未连接。
// 业务性失败（404 找不到任务、409 忙）不算掉线，不能因此把灯打红。
async function bridgeRequestFailed(result, options, epoch = null) {
  const mod = await bridgeModule();
  if (!mod.bridgeConnectionFailed?.(result)) return false;
  const error = String(result?.error || "桥接请求失败");
  // 真实请求失败说明服务现在连不上：不放开闩锁，宿主就只会一直探活、
  // 永远不去重新拉起服务。这正是「总是连接异常」的根因。
  bridgeBooted = false;
  await markBridgeOffline({ error, phase: "disconnected" }, epoch);
  log.op("bridge.offline", { reason: error });
  if (options) scheduleBridgeRetry(options, epoch, null);
  return true;
}

// 指纹任务启动前的连通等待：缓存已连通直接过；否则最多等 15 秒，期间沿用
// 1 秒重试。超时还是原来那句提示。
// 等桥接服务重新可用：服务不在时直接把它拉起来（不是只探活）。
// 指纹测试掉线后的恢复就靠它——服务进程死了能自己回来。
async function waitBridgeReady(epoch = null, timeoutMs = 30_000) {
  const mod = await bridgeModule();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !pluginDisposed && (epoch == null || epoch === activeHostEpoch)) {
    // 先看服务在不在：不在就重新拉起。
    const status = await mod.bridgeStatus({ pluginDir: DIR });
    if (status?.serviceUp === false) {
      bridgeBooted = false;   // 放开闩锁，下一拍 manageBridge 会重新 ensureBridge
    }
    if (status?.connected === true) {
      bridgeBooted = true;
      await markBridgeOnline({ peer: status.peer, checkedAt: status.checkedAt, verifiedAt: status.verifiedAt, linkTest: status.linkTest }, epoch);
      return true;
    }
    await new Promise((r) => setTimeout(r, BRIDGE_RETRY_MS));
  }
  return false;
}

async function waitBridgeConnected(epoch = null) {
  if (bridgeConnected) return true;
  if (!bridgeBooted) {
    try { const st = await loadState(); if (st?.bridge?.connected === true) return true; } catch {}
  }
  const mod = await bridgeModule();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !pluginDisposed && (epoch == null || epoch === activeHostEpoch)) {
    await new Promise((r) => setTimeout(r, BRIDGE_RETRY_MS));
    if (pluginDisposed || (epoch != null && epoch !== activeHostEpoch)) return false;
    const status = await mod.bridgeStatus({ pluginDir: DIR });
    if (status?.connected === true) {
      bridgeBooted = true;
      await markBridgeOnline({ peer: status.peer, checkedAt: status.checkedAt, verifiedAt: status.verifiedAt, linkTest: status.linkTest }, epoch);
      return true;
    }
  }
  return bridgeConnected;
}

// 设置页「打开日志文件夹」：页面只写一个时间戳 token，真实路径只留在宿主里。
// 同一 token 只开一次（状态里记着，宿主重启后也不会再弹）；spawn 失败只记日志。
async function openLogDir(options) {
  const token = num(options?.irOpenLogDir) || 0;
  if (!token || token <= logDirToken || pluginDisposed) return;
  const st = await loadState();
  logDirToken = Math.max(logDirToken, num(st.lastLogDirToken) || 0);
  if (token <= logDirToken) return;
  logDirToken = token;
  await mutateState((s) => { s.lastLogDirToken = Math.max(num(s.lastLogDirToken) || 0, token); });
  if (process.platform !== "win32") { log.op("log.dir.open", { ok: false, reason: "unsupported-platform" }); return; }
  // 自动化测试只验证「动作发生了一次」，不真的弹资源管理器。
  if (process.env.IR_OPEN_DIR_DRYRUN === "1") { log.op("log.dir.open", { ok: true, dry: true }); return; }
  try {
    const { spawn } = await import("node:child_process");
    // 用户要求用 Win11 自带的资源管理器打开到具体位置：绝对路径 + /select 选中日志文件。
    // windowsHide 必须为 false：STARTUPINFO 里的 SW_HIDE 会被新开的资源管理器窗口继承，
    // 窗口其实创建成功但永远不可见（0.20.0 的「点了没反应」就是它，Shell 窗口列表里能看到隐藏窗口）。
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const exe = join(sysRoot, "explorer.exe");
    const hasLog = existsSync(LOG_FILE);
    const target = hasLog ? "/select," + LOG_FILE : DIR;
    const child = spawn(exe, [target], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", (err) => log.warn("open log dir failed", { msg: err?.message }));
    child.unref();
    log.op("log.dir.open", { ok: true, mode: hasLog ? "select" : "folder", pid: child.pid ?? null });
  } catch (err) {
    log.op("log.dir.open", { ok: false, error: String(err?.message || err) });
  }
}

let fpServiceLaunch = null;
const fpStartupWaiters = new Map();
// 本插件实例的创建时间：用来判断自己是不是 options 写入之后才起来的新宿主。
let instanceBornAt = 0;
const HOSTS_DIR = join(DIR, ".ir-hosts");
let hostPresenceId = "";
let hostPresenceTimer = null;
function notePresence() {
  try {
    mkdirSync(HOSTS_DIR, { recursive: true });
    const now = Date.now();
    // 顺手清掉早就没有心跳的实例文件，别让目录无限增长。
    for (const name of readdirSync(HOSTS_DIR)) {
      if (!name.endsWith(".json") || name === hostPresenceId + ".json") continue;
      try { const info = JSON.parse(readFileSync(join(HOSTS_DIR, name), "utf8")); if (now - Number(info?.beat || 0) > 3600_000) unlinkSync(join(HOSTS_DIR, name)); } catch {}
    }
    writeFileSync(join(HOSTS_DIR, hostPresenceId + ".json"), JSON.stringify({ id: hostPresenceId, pid: process.pid, at: instanceBornAt, beat: now }));
  } catch {}
}
// 还有别的插件实例活着吗？只认最近 6 秒还在写心跳的实例文件（宿主被替换时旧实例不再更新心跳）。
function otherHostAlive() {
  try {
    for (const name of readdirSync(HOSTS_DIR)) {
      if (!name.endsWith(".json") || name === hostPresenceId + ".json") continue;
      let info; try { info = JSON.parse(readFileSync(join(HOSTS_DIR, name), "utf8")); } catch { continue; }
      if (!(Date.now() - Number(info?.beat || 0) <= 4000)) continue;
      const pid = Number(info?.pid) || 0;
      if (pid && pid !== process.pid) { try { process.kill(pid, 0); } catch (err) { if (err.code === "ESRCH") continue; } }
      return true;
    }
  } catch {}
  return false;
}
// 仅离线 Node 生命周期可用此快捷判定。生产 Bun 共享进程可能继续替换，
// plugins.json 时间与本插件实例心跳不足以证明上游供应商已经稳定。
function startupReplacementSettled(configDir) {
  try {
    const st = statSync(join(configDir, "plugins.json"));
    if (!(instanceBornAt >= st.mtimeMs)) return false;
  } catch { return false; }
  return !otherHostAlive();
}
// 生产的放行证据必须是完整等待 + 配置连续稳定；新实例并非网关稳定证明。
export function fingerprintStartupReady(now, deadline, optionsChangedAt, bun, replacementSettled = false) {
  if (bun) return Number.isFinite(optionsChangedAt) && now >= deadline && now - optionsChangedAt >= 35_000;
  return now >= deadline || replacementSettled;
}
// 指纹测试：IR 生成题目并比对参考库，DIC（本机 DSH 的「IR连接」插件）在默认
// 工作区开 3 个聊天会话执行。任务状态由常驻 bridge 进程保存；这里只负责发起、
// 把进度写进 jobs.fingerprint、产出历史记录。宿主重启后会接着跟进同一个 token。
let fpJobLoop = null;
const FP_UI_POLL_MS = 1000;   // 测试进度每秒问一次：够跟手，也不至于把本机服务问爆
// 断线后允许自动恢复的时长。断线只是「暂时连不上」，不该马上把这次测试
  // 判死——判死了用户就只能看着「已中断」。这段时间里 IR 会
// 一直尝试重连，DIC 也会补发断线期间算好的结果。
const FP_RESUME_WINDOW_MS = 10 * 60_000;

// 断线期间每 1 秒重试一次连接。
const sleepFp = (ms) => new Promise((r) => setTimeout(r, ms));

function fpModelOf(request) {
  const provider = String(request?.provider || "").trim().slice(0, 200);
  const model = String(request?.model || "").trim().slice(0, 200);
  if (!provider || !model) return null;
  const effort = typeof request?.reasoningEffort === "string" ? request.reasoningEffort.trim().slice(0, 80) : "";
  const label = String(request?.label || request?.modelName || model).slice(0, 200);
  return { provider, model, label, ...(effort ? { reasoningEffort: effort } : {}) };
}

function fpUiJob(job) {
  return { token: job.token, phase: job.phase, stage: job.stage, round: job.round, rounds: job.rounds, total: job.rounds,
    requestsDone: job.requestsDone || 0, requestsTotal: job.requestsTotal || 0, model: job.model,
    dialogue: Array.isArray(job.dialogue) ? job.dialogue : [], decision: job.merged?.decision || "",
    prediction: job.merged?.prediction || null, predictionName: job.merged?.predictionName || null,
    results: job.merged?.results || [], evidence: job.merged?.evidence || null,
    error: job.error || "", cancelRequested: job.cancelRequested === true, archive: job.archive || null,
    bankAt: job.bankAt || null, modelId: job.model?.model || "", modelName: job.model?.label || "",
    providerId: job.model?.provider || "",
    // 恢复中：不是终态。页面据此显示「连接中断，正在恢复…」而不是失败。
    resuming: job.phase === "reconnecting" ? true : false,
    // 单题重试进行中时指向被重试的那一格，页面据此只把这一行显示为「重试中」。
    retrying: job.retrying || null,
    // 上一次读到的进度：断线时保留，页面继续显示被中断的任务。
    lastSeenAt: job.lastSeenAt || 0 };
}

// 进度与上一次写进 jobs 的内容没变就不写盘：轮询每秒一次，但磁盘几乎不写。
async function fpMirrorJob(job, hostEpoch) {
  const next = fpUiJob(job);
  const prev = jobsCache?.fingerprint || {};
  const same = prev.token === next.token && prev.phase === next.phase && prev.stage === next.stage && prev.round === next.round
    && prev.requestsDone === next.requestsDone && (prev.error || "") === (next.error || "")
    && Boolean(prev.cancelRequested) === Boolean(next.cancelRequested)
    && (prev.archive?.state || "") === (next.archive?.state || "")
    && JSON.stringify(prev.dialogue || []) === JSON.stringify(next.dialogue || []);
  // 「恢复中」和「运行中」都要持续写心跳：页面靠 beat 判断宿主是不是还活着。
  if (same && prev.phase !== "running" && prev.phase !== "reconnecting") return;
  if (same && Date.now() - Number(prev.beat || 0) < 5000) return;
  // 新一次测试或测试进度不含单题重试状态：清掉上一轮留下的 retry 标记。
  await updateJob("fingerprint", { ...next, retry: null, beat: Date.now() }, hostEpoch);
}

async function manageFingerprint(options, run, hostEpoch, hostSignal) {
  const request = options?.irFingerprint, token = num(request?.token) || 0;
  if (!token || hostEpoch !== activeHostEpoch || hostSignal.aborted) return;
  if (fpJobLoop) return;
  // 宿主是短命的：真正的执行状态在常驻 bridge 里，重起后同一 token 会接着跟。
  const task = (async () => {
    const st = await loadState();
    if (token <= (num(st.lastFingerprint) || 0)) return;
    await runFingerprintJob({ options, token, hostEpoch, hostSignal });
  })().catch((err) => log.warn("fingerprint job failed", { msg: err?.message }))
    .finally(() => { if (fpJobLoop === task) fpJobLoop = null; });
  fpJobLoop = task;
}

async function runFingerprintJob({ options, token, hostEpoch, hostSignal }) {
  const current = () => hostEpoch === activeHostEpoch && !hostSignal.aborted;
  let cancelWanted = false;
  // 取消与新 token 要读磁盘上的最新 options：宿主对象里的 opts 最多每 10 秒才同步一次。
  const liveOptions = async () => { try { return ownOptions(await readJSONFile(join(options.configDir, "plugins.json"))) || null; } catch { return null; } };
  const mod = await import("./lib/bridge-host.mjs");
  const fail = async (message) => {
    if (current()) await updateJob("fingerprint", { token, phase: "error", stage: "", error: String(message).slice(0, 400), dialogue: [], beat: Date.now() }, hostEpoch);
    await markFingerprintDone(token, hostEpoch);
  };
  const request = options.irFingerprint;
  const model = fpModelOf(request);
  if (!model) return fail("这个测试请求没有指定模型，请重新选择模型后再试。");
  const rounds = Math.max(1, Math.min(3, Math.floor(Number(request.rounds) || 1)));
  // 先确认本机 IR连接（DIC）确实连通，再把请求模型、思考档位、测试内容交出去。
  // 缓存说已连通就直接过（连上之后不再发健康检查）；否则最多等 15 秒，期间
  // 沿用 1 秒重试，超时还是同一句提示。
  if (!current()) return;
  const connected = await waitBridgeConnected(hostEpoch);
  if (!current()) return;
  if (!connected) return fail("本机 DSH 的「IR连接」（DIC）插件还没连通。请先在 DSH 设置里启用它并点「测试连通性」，再回来开始测试。");
  let started = await mod.fpStart({ pluginDir: DIR, token, model, rounds });
  if (!started.ok && mod.bridgeConnectionFailed?.(started)) {
    // 连接类失败不判死：桥接服务可能正在重启。先等它起来再重发一次，
    // 因为 fpStart 是幂等的（同一个 token 已经在跑就返回同一个任务）。
    await bridgeRequestFailed(started, options, hostEpoch);
    const revived = await waitBridgeReady(hostEpoch, 30_000);
    if (!current()) return;
    if (revived) {
      started = await mod.fpStart({ pluginDir: DIR, token, model, rounds });
      log.op("fingerprint.start-retry", { token, ok: started.ok === true });
    }
  }
  if (!started.ok || !started.job) {
    // 连不上桥接＝掉线：顺手把页面上的灯改回未连通（业务性失败不会）。
    await bridgeRequestFailed(started, options, hostEpoch);
    return fail(started.error === "fingerprint_busy"
      ? "另一次指纹测试还在进行中，请等它结束或先取消那一次。"
      : "没能把测试请求交给本机桥接服务，请重新打开插件页后再试。");
  }
  let job = started.job;
  let cancelSent = false;
  let readFailures = 0;
  // 断线起点：第一次读不到进度的时间。恢复窗口从这一刻开始算。
  let offlineSince = 0;
  let lastGoodJob = job;
  const deadline = Date.now() + rounds * 300_000 + 120_000;
  while (current()) {
    const live = await liveOptions();
    if (live && (num(live.irFingerprint?.token) || 0) !== token) { await mod.fpCancel({ pluginDir: DIR, token }); return; }
    if (live && num(live.irFingerprintCancel?.of) === token) cancelWanted = true;
    // 断线期间不要把「恢复中」覆盖回「运行中」：页面上的提示要稳定。
    await fpMirrorJob(offlineSince ? { ...lastGoodJob, phase: "reconnecting", lastSeenAt: lastGoodJob.lastSeenAt || Date.now() } : job, hostEpoch);
    // 只有「running」和「reconnecting」是进行中；其余都是终态。
    if (job.phase !== "running" && job.phase !== "reconnecting") break;
    if (cancelWanted && !cancelSent) { cancelSent = true; await mod.fpCancel({ pluginDir: DIR, token }); }
    if (Date.now() > deadline) { await mod.fpCancel({ pluginDir: DIR, token }); return fail("这次指纹测试超过时限，已请求停止。"); }
    await new Promise((r) => setTimeout(r, FP_UI_POLL_MS));
    const next = await mod.fpStatus({ pluginDir: DIR, token });
    if (!next.ok) {
      await bridgeRequestFailed(next, options, hostEpoch);
      // 读不到进度＝掉线。掉线不等于测试作废：桥接服务可能只是被重启了，
      // 任务状态（0.20.4 起）会落盘并在服务重启后恢复；DIC 也会把断线期间
      // 算好的结果补发回来。所以这里不判死，而是进入「恢复中」，保留进度，
      // 一直尝试重连，直到恢复或超过恢复窗口。
      readFailures += 1;
      if (!offlineSince) offlineSince = Date.now();
      if (Date.now() - offlineSince > FP_RESUME_WINDOW_MS) {
        return fail("本机桥接服务长时间连不上，这次测试已中断。可以点「重试测试」再试一次。");
      }
      // 把上一次的进度原样留在页面上：被中断的任务要继续显示，不能消失。
      await fpMirrorJob({ ...lastGoodJob, phase: "reconnecting", lastSeenAt: lastGoodJob.lastSeenAt || Date.now() }, hostEpoch);
      await sleepFp(1000);
      continue;
    }
    if (!next.job) {
      // 服务在，但这次测试不在了：可能是服务重启后没能恢复（快照丢了）。
      // 再给一次机会——下一拍如果桥接服务正在重启，读到的会是「还没起来」。
      readFailures += 1;
      if (!offlineSince) offlineSince = Date.now();
      if (readFailures <= 3) { await sleepFp(1000); continue; }
      if (Date.now() - offlineSince > FP_RESUME_WINDOW_MS) {
        return fail("本机桥接服务里的这次测试不见了（服务可能已重启且没能恢复），请重新开始。");
      }
      await fpMirrorJob({ ...lastGoodJob, phase: "reconnecting", lastSeenAt: lastGoodJob.lastSeenAt || Date.now() }, hostEpoch);
      await sleepFp(1000);
      continue;
    }
    readFailures = 0; offlineSince = 0;
    job = next.job;
    lastGoodJob = { ...next.job, lastSeenAt: Date.now() };
  }
  if (!current()) return;
  const liveEnd = await liveOptions();
  if (liveEnd && (num(liveEnd.irFingerprint?.token) || 0) !== token) return;
  // 先写历史再发布终态：页面看到 done 时指纹历史已经可读。
  if (job.phase === "done") await publishFingerprintRecord(job, token);
  await fpMirrorJob(job, hostEpoch);
  await markFingerprintDone(token, hostEpoch);
}

// 把一次指纹任务的最终状态写成历史记录。单题重试结束后也走这里——同一个
// requestToken 的记录原地替换（沿用原来的 at，页面的记录标识不会变）。
async function publishFingerprintRecord(job, token) {
  if (!job?.merged) return false;
  const { fingerprintRecord } = await import("./lib/fingerprint.mjs");
  const { mutateHistory } = await import("./lib/fp-mailbox.mjs");
  let written = null;
  await mutateHistory(DIR, (records) => {
    const prev = records.find((r) => r?.requestToken === token) || null;
    const record = fingerprintRecord({
      providerId: job.model.provider, account: job.model.reasoningEffort ? "思考档位 " + job.model.reasoningEffort : "",
      modelId: job.model.model, modelName: job.model.label || job.model.model,
      rounds: job.rounds, decision: job.merged.decision, prediction: job.merged.prediction,
      predictionName: job.merged.predictionName, evidence: job.merged.evidence, results: job.merged.results,
      samples: (job.dialogue || []).map((d) => ({ ok: d.ok === true, error: d.error || null, numbers: d.numbers || 0,
        expected_count: d.expected_count || 0, ms: d.ms || 0, round: d.round, slot: d.slot, interrupted: d.interrupted || "" })),
      bankAt: job.bankAt || null, error: job.error || null,
    });
    written = { ...record, at: prev?.at || record.at, requestToken: token, reasoningEffort: job.model.reasoningEffort || "" };
    return [written, ...records.filter((r) => r?.requestToken !== token)].slice(0, FP_HISTORY);
  });
  await publishFingerprints(true);
  return Boolean(written);
}

// 单题重试：页面把 irFpRetry（seq/token/round/slot）写进 options，宿主在这里
// 发起、跟进进度，结束后原地刷新同一条指纹历史。
let fpRetryLoop = null;
const FP_RETRY_DEADLINE_MS = 180_000;
async function manageFpRetry(options, run, hostEpoch, hostSignal) {
  const request = options?.irFpRetry;
  const seq = num(request?.seq) || 0;
  if (!seq || hostEpoch !== activeHostEpoch || hostSignal.aborted) return;
  if (fpRetryLoop) return;
  const task = (async () => {
    const st = await loadState();
    if (seq <= (num(st.lastFpRetrySeq) || 0)) return;
    await runFpRetryJob({ request, seq, hostEpoch, hostSignal });
  })().catch((err) => log.warn("fingerprint retry failed", { msg: err?.message }))
    .finally(() => { if (fpRetryLoop === task) fpRetryLoop = null; });
  fpRetryLoop = task;
}

async function runFpRetryJob({ request, seq, hostEpoch, hostSignal }) {
  const current = () => hostEpoch === activeHostEpoch && !hostSignal.aborted;
  const token = num(request?.token), round = num(request?.round), slot = num(request?.slot);
  const retry = (state, extra = {}) => ({ seq, state, round, slot, ...extra });
  const consumed = async () => { await mutateState((s) => { s.lastFpRetrySeq = Math.max(num(s.lastFpRetrySeq) || 0, seq); }); };
  const fail = async (message) => {
    if (current()) await updateJob("fingerprint", { token, retry: retry("error", { error: String(message).slice(0, 400) }) }, hostEpoch);
    await consumed();
  };
  if (!token || !Number.isFinite(round) || !Number.isFinite(slot)) return fail("重试请求不完整，请重新选择这道题。");
  const mod = await import("./lib/bridge-host.mjs");
  let started = await mod.fpRetry({ pluginDir: DIR, token, round, slot });
  if (!started.ok && mod.bridgeConnectionFailed?.(started)) {
    // 桥接可能正在重启：等它起来再发一次，和开始测试时的处理一致。
    await bridgeRequestFailed(started, null, hostEpoch);
    const revived = await waitBridgeReady(hostEpoch, 30_000);
    if (!current()) return;
    if (revived) started = await mod.fpRetry({ pluginDir: DIR, token, round, slot });
  }
  if (!started.ok || !started.job) {
    if (started.error === "fingerprint_busy") return fail("这次测试还在进行中（或另一道题正在重试），等它结束后再试。");
    if (started.error === "fingerprint_job_missing") return fail("桥接服务里已经没有这次测试了，请重新开始测试。");
    return fail("重试没能开始：" + String(started.error || "未知原因"));
  }
  let job = started.job;
  let readFailures = 0;
  const deadline = Date.now() + FP_RETRY_DEADLINE_MS;
  while (current() && Date.now() < deadline) {
    await updateJob("fingerprint", { token, ...fpUiJob(job), retry: retry("running") }, hostEpoch);
    if (job.phase !== "running") break;
    await sleepFp(FP_UI_POLL_MS);
    const next = await mod.fpStatus({ pluginDir: DIR, token });
    if (!next.ok || !next.job) {
      // 单次抖动不当失败：和整次测试的监控一样，连续读不到才收尾。
      readFailures += 1;
      if (readFailures <= 5) continue;
      return fail("重试过程中读不到测试进度，请稍后再试。");
    }
    readFailures = 0;
    job = next.job;
  }
  if (!current()) return;
  if (job.phase !== "done") return fail(job.error || "重试没有完成，请稍后再试。");
  await publishFingerprintRecord(job, token);
  await updateJob("fingerprint", { token, ...fpUiJob(job), retry: retry("done") }, hostEpoch);
  await consumed();
  log.op("fingerprint.retry", { token, round, slot, decision: job.merged?.decision || "" });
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
      await updateJob("fpbank", { phase: "error", token, stage: "", error: "更新被插件后台重启打断，状态未知；再点一次「更新参考数据」即可。" });
    }
    return;
  }
  const tries = (num(st.fpBankTries?.token) === token ? num(st.fpBankTries.n) : 0) + 1;
  if (tries > FP_BANK_TRIES) {
    await consume({ phase: "error", stage: "", tries, error: "连续 " + (tries - 1) + " 次被中断或失败，先停在这里；稍后再点一次「更新参考数据」。" });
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
// 内置的 ircompact（按续航排序）。中间件只在「原请求没有为压缩指定具体模型
// 的组级规则」时把压缩请求改到该组；这种模型级 compact 规则仍由 magpie 自己优先处理。
let compressBusy = false;
const COMPRESS_MARK = "IR 插件：上下文压缩模型（自动维护）";
// 使用 magpie 原生组级 effort，而不是只保存一个页面展示用的档位。
function normalizeCompressEffort(value, strict = false) {
  if (value === undefined) return "low";
  if (["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value)) return value;
  if (strict) throw new Error("压缩模型思考档位无效");
  return "low";
}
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
// 有些保存过的模型已经不存在了：供应商被关掉、模型改名，或者这个型号从来没
// 上架过。页面上看不到它们，也就点不掉，它们会一直留在压缩组里。
// 这里按当前真实模型清单把这类失效引用挑出来。
// rows 形如 { providerId, models: [{ id, apiId }] }。
function deadCompressRefs(values, rows) {
  const live = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const m of row.models || []) {
      const pid = String(row.providerId || "");
      if (!pid) continue;
      live.add(pid + "/" + String(m.apiId || m.id));
      live.add(pid + "/" + String(m.id));
    }
  }
  if (!live.size) return [];              // 清单还没读出来：这次不动，别误删
  const out = [];
  for (const ref of cleanCompressRefs(values)) {
    if (!live.has(ref)) out.push(ref);
  }
  return out;
}
// 保存压缩模型时用它剔除已经失效的引用——那些模型页面根本渲染不出来，
// 用户没法取消勾选，只能由宿主在这里清掉。
//
// 关键：可用清单来自 providers.json 的 providers[].models，也就是用户真正
// 勾选的模型。plugin-providers.json 只是供应商目录：关掉的、改名前的型号
// 都还在里面，拿它当清单会把「已经关闭的模型」原样写回压缩组（用户反馈）。
async function liveCompressRows(cfg) {
  try {
    const config = JSON.parse(await readFile(join(cfg, "providers.json"), "utf8"));
    const catalog = await readJSONFile(join(cfg, "plugin-providers.json")) || [];
    return liveModelRows(config, catalog);
  } catch { return []; }
}
function normalizeCompressRefs(values, rows) {
  return normalizeModelRefs(cleanCompressRefs(values), rows);
}
// 把本次压缩保存的结果落到 groups 上：先清空组里的旧成员，再写入本次勾选的
// 模型，这样被删掉的模型不会因为新老列表对不上而留在组里。
function applyCompressGroup(groups, prevGid, prevGroup, on, models, effort = "low") {
  const old = groups.find((g) => g && g.id === prevGid && g.note === COMPRESS_MARK) || (prevGroup?.note === COMPRESS_MARK ? prevGroup : null);
  let gid = prevGid, created = 0, removedGroup = 0;
  if (!on || !models.length) {
    if (old) {
      const i = groups.indexOf(old);
      if (i >= 0) groups.splice(i, 1);
      removedGroup = 1;
    }
    return { gid: "", created, removedGroup };
  }
  let group = old;
  if (!group) {
      let base = "ir-compress", n = 0, candidate = base;
    while (groups.some((g) => g && g.id === candidate)) candidate = base + "-" + (++n);
    let name = "IR 压缩模型", k = 2;
    while (groups.some((g) => g && String(g.name || "").toLowerCase() === name.toLowerCase())) name = "IR 压缩模型 " + (k++);
    group = { id: candidate, name, note: COMPRESS_MARK, members: [], match: [], placed: [], routing: ROUTING_PREFIX + "/ircompact", affinity: "turn", rules: [] };
    groups.push(group);
    created = 1;
  }
  group.hidden = false;
  group.disabled = false;
  group.note = COMPRESS_MARK;
  if(!isIRGroupId(group.id)){let candidate="ir-compress",n=0;while(groups.some(g=>g!==group&&g.id===candidate))candidate="ir-compress-"+(++n);group.id=candidate;}
  // 专用组只保留身份；其它原生选项省略，让 Magpie 使用默认值。
  for (const key of Object.keys(group)) if (!["id", "name", "note", "hidden", "disabled", "context", "members", "placed", "match", "routing", "effort", "levels", "affinity", "rules"].includes(key)) delete group[key];
  group.context = 0; // Magpie：最大模型的
  // 先清空旧成员，再填入本次的模型。
  group.members = [];
  group.placed = [];
  group.match = [];
  group.routing = ROUTING_PREFIX + "/ircompact";
  group.effort = ""; // 推理强度按 agent；档位由自定义 levels 限定
  group.levels = [effort];
  group.affinity = "off";
  if (!Array.isArray(group.rules)) group.rules = [];
  group.rules = []; // 专用压缩组不携带额外原生规则
  group.members = models.slice();
  group.placed = models.slice();
  gid = group.id;
  return { gid, created, removedGroup };
}
async function manageCompressRule(options, run) {
  const req = options && options.irCompressRule;
  const token = num(req && req.token) || 0;
  if (!token) return;
  const st = await loadState();
  // 保存 token 要等 providers.json 真的写成功之后再记：页面保存会触发 magpie
  // 重启宿主，若在动手前就记成「已处理」，新宿主会直接跳过，删掉的模型就会
  // 继续留在压缩组里。
  if (token <= (num(st.lastCompressToken) || 0)) return;
  if (compressBusy || groupEditBusy || groupModelsBusy) return;
  compressBusy = true;
  await updateJob("compress", { phase: "running", token, error: "" });
  try {
    const file = join(options.configDir, "providers.json");
    const on = req.enabled === true;
    const effort = normalizeCompressEffort(req.effort, true);
    const liveRows = await liveCompressRows(options.configDir);
    const models = normalizeCompressRefs(req.models, liveRows);
    // 把已经失效的引用清掉：供应商关掉或模型改名之后，页面上再也看不到这些
    // 模型，用户没法取消勾选，只能在这里剔除，否则它们会永远留在压缩组里。
    const dead = deadCompressRefs(models, liveRows);
    const keptModels = dead.length ? models.filter((m) => !dead.includes(m)) : models;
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
    const dropOursRules = (groups) => {
      let n = 0;
      for (const g of groups) {
        if (!g || !Array.isArray(g.rules)) continue;
        const count = g.rules.length;
        const keep = g.rules.filter((r) => !oursRule(g, r));
        if (keep.length !== count) { g.rules = keep; n += count - keep.length; }
      }
      return n;
    };
    const findOurGroup = (groups) =>
      groups.find((g) => g && g.id === String(st.compressGroup || "") && g.note === COMPRESS_MARK) ||
      groups.find((g) => g && g.note === COMPRESS_MARK) || null;
    // 写之前重读一次：magpie 自己也会写 providers.json，直接覆盖会把别人的
    // 改动冲掉，压缩组又退回旧成员。在最新内容上重算，再落笔。
    const freshText = await readFile(file, "utf8");
    const fresh = JSON.parse(freshText);
    if (!Array.isArray(fresh.groups)) fresh.groups = [];
    const freshBefore = JSON.stringify(fresh, null, 2) + "\n";
    const freshGroup = findOurGroup(fresh.groups);
    let removedRules = dropOursRules(fresh.groups);
    const previousCompressId=freshGroup?.id;
    if(previousCompressId&&!isIRGroupId(previousCompressId)){
      let candidate="ir-compress",n=0;while(fresh.groups.some(g=>g!==freshGroup&&g.id===candidate))candidate="ir-compress-"+(++n);
      Object.assign(fresh,renameIRGroup(fresh,previousCompressId,candidate,true));
    }
    const result = applyCompressGroup(fresh.groups, String(st.compressGroup || ""), findOurGroup(fresh.groups), on, keptModels, effort);
    if(Array.isArray(fresh.groupOrder)&&previousCompressId&&result.gid)fresh.groupOrder=fresh.groupOrder.map(id=>id===previousCompressId?result.gid:id);
    const nextText = JSON.stringify(fresh, null, 2) + "\n";
    const changed = nextText !== freshBefore;
    // 组没变但状态变了（例如组已存在、这次只是把开关打开），也必须重算
    // routing.mjs / data.js，否则中间件还会拿着旧的 enabled/group。
    const nextOn = on && keptModels.length > 0;
    const nextGid = nextOn ? result.gid : "";
    const stateChanged = st.compressOn !== nextOn || String(st.compressGroup || "") !== nextGid ||
      JSON.stringify(cleanCompressRefs(st.compressModels)) !== JSON.stringify(keptModels) || st.compressEffort !== effort;
    // 先把新成员写进 providers.json，写成功之后才推进状态和保存 token。
    // 顺序反过来的话，状态会先说「已经保存好」，而文件其实还没写进去；
    // 中途失败时宿主重启就会跳过这一轮，被删掉的模型继续留在组里。
    if (changed) {
      await mkdir(join(DIR, "backups"), { recursive: true });
      await writeFile(join(DIR, "backups", "providers-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), freshBefore, "utf8");
      await writeAtomic(file, nextText);
      clearFileCache();
    }
    await mutateState((s) => {
      s.compressOn = on;
      s.compressModels = keptModels;
      s.compressEffort = effort;
      s.compressGroup = on && keptModels.length ? result.gid : "";
      s.compressRules = [];
      // 保存 token 要等 providers.json 真的写成功之后再记：页面保存会触发
      // magpie 重启宿主，若在动手前就记成「已处理」，新宿主会直接跳过，
      // 删掉的模型就会继续留在压缩组里。
      if ((num(s.lastCompressToken) || 0) < token) s.lastCompressToken = token;
    });
    if (changed || stateChanged) await run("manual", { forceSave: true });
    await updateJob("compress", { phase: "done", token, added: result.created, removed: removedRules + result.removedGroup, count: keptModels.length, models: keptModels.slice(), effort, on: on && keptModels.length > 0, error: "", dropped: dead });
  // 任务状态已经记了 job.compress；这里补一条明确的操作日志便于回看。
  try { log.op("compression.save", { token, on: on && keptModels.length > 0, count: keptModels.length, added: result.created, removed: removedRules + result.removedGroup, dropped: dead.length }); } catch {}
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
  // 记录本实例的存在；指纹启动等待据此判断旧宿主是否已经退出。
  instanceBornAt = Date.now();
  hostPresenceId = process.pid + "-" + hostEpoch + "-" + Math.random().toString(36).slice(2, 8);
  notePresence();
  if (hostPresenceTimer) clearInterval(hostPresenceTimer);
  hostPresenceTimer = setInterval(notePresence, 2000);
  if (hostPresenceTimer.unref) hostPresenceTimer.unref();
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
      let result = await refresh(requestOptions, reason, readOpts);
      // Use freshly resolved local models, then publish the persisted group changes.
      if(result && await syncGroupModels(requestOptions, run))result=await refresh(requestOptions, reason, {...readOpts,forceSave:true});
      if (result && (await loadState()).lastConfigKey === requestKey) {
        initialRefreshDone = true;
        lastConfigKey = requestKey;
      } else if (!result) {
        // 失败时不推进 lastConfigKey；config watcher 下一拍会重试。
        log.warn("refresh did not complete", { reason, key: requestKey });
      }
      return result;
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
    await manageModelLibrary(opts, (num(opts.irLibraryRefreshAt)||0)>0, run);
    await manageGroupCommit(opts, run);
    await manageGroupEdit(opts, run);
    await syncGroupModels(opts, run, true);
    // 指纹与参考库是分钟级的：manageFingerprint / manageFpBank 只做判断，
    // 真正的请求在后台跑，绝不 await 进 boot（否则版本文件不更新，页面一直转）。
    await manageFingerprint(opts, run, hostEpoch, hostAbort.signal);
    await manageFpRetry(opts, run, hostEpoch, hostAbort.signal);
    await manageFingerprintAction(opts);
    await manageFpBank(opts, run);
    await manageCompressRule(opts, run);
    // 页面点过的「打开日志文件夹」：只写 token，真实路径留在宿主里。
    void openLogDir(opts);
    // Companion startup/tests must never gate a data refresh on this short-lived host.
    // 桥接只按 token/缓存决定要不要问 DIC，连上之后这里什么也不做。
    void manageBridge(opts, hostEpoch, run);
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

  // 双侧测试共享桥接 proof；独立轻量轮询，不能等 10 秒待办/数据刷新。
  void publishObservations(opts,true);
  const observationsWatch=setInterval(()=>{if(!disposed)void publishObservations(opts,true);},5000);
  if(observationsWatch.unref)observationsWatch.unref();timers.push(observationsWatch);
  // 桥接与本地动作的轻量 watcher：每秒只看内存里的 token，不发任何健康检查。
  // 页面写了新的 irBridgeTestAt / irFpCatalogAt / irOpenLogDir 时，最多 1 秒就被
  // 看到；已连通且没有新 token 时 manageBridge 立刻返回（不读文件、不发请求）。
  const bridgeWatch = setInterval(() => {
    if (disposed) return;
    void openLogDir(opts);
    void manageBridge(opts, hostEpoch, run, { tokensOnly: true });
  }, 1000);
  if (bridgeWatch.unref) bridgeWatch.unref();
  timers.push(bridgeWatch);

  // 指纹测试的进度要跟得紧一些：常驻 bridge 里存着每一轮的结果，
  // 这里只在有未完成 token 时启动一个后台循环（manageFingerprint 自己判重）。
  const fingerprintWatch = setInterval(() => {
    if (disposed) return;
    void manageFingerprint(opts, run, hostEpoch, hostAbort.signal);
    void manageFpRetry(opts, run, hostEpoch, hostAbort.signal);
  }, 700);
  if (fingerprintWatch.unref) fingerprintWatch.unref();
  timers.push(fingerprintWatch);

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
  // 页面还会继续显示旧行（以及它的额度与续航）；每 8 秒检查目录和插件启用名单，
  // 注册开关或目录真的变了才重算；没有变化时不写入。
  const providerWatch = setInterval(async () => {
    if (disposed || busy) return;
    try {
      const sig = await providerSigOf(cfg);
      if (!sig) return;
      // Only a successfully committed refresh owns the signature. Failed
      // collection/writes must retry on the next tick, including the first one.
      const st = await loadState();
      if (sig === st.providerSig) return;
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
      try { if (hostPresenceId) unlinkSync(join(HOSTS_DIR, hostPresenceId + ".json")); } catch {}
      if (hostPresenceTimer) { clearInterval(hostPresenceTimer); hostPresenceTimer = null; }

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
