// 模型指纹的参考库一侧：加载/更新参考数据、把 DIC 的回答交给 lmfpd 比对、
// 生成一条历史记录。
//
// 分寸：
//   * 题目由 IR 生成，回答由本机 DSH 的「IR连接」（DIC）在 3 个聊天会话里产出；
//     IR 不再自己向 magpie 网关发题，也不再用浏览器聊天页驱动。
//   * 参考库只在第一次测试时下载并缓存到插件目录，之后直接读缓存；
//     普通测试不联网更新，更新走显式的「更新参考数据」。
import { loadDetector } from "../vendor/lmfpd-sdk/index.js";
import { stat, readFile } from "node:fs/promises";

export const FP_GATEWAY = "http://127.0.0.1:3425";
export const FP_TIMEOUT_MS = 180_000;
export const FP_TOP = 10;
export const FP_HISTORY = 100;
export const FP_CACHE = "data.bin";

// 一次挑战 = 一道数选题；一轮 3 个并发请求。
export const ROUND_SIZE = 3;

function safeError(err) {
  return String((err && err.message) || err || "请求失败")
    .replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/gi, "[已隐藏凭据]")
    .slice(0, 400);
}

// 参考库缓存：命中就立刻返回，不下载。
// 普通测试永远不替用户检查更新：ttl=Infinity 让 SDK 只读本地缓存，
// 否则超过 24 小时的缓存每次测试都会在后台发 bundle.json 请求。
// 想换库只有显式「更新参考库」一条路（refreshFpBank 用 ttl: 0 下载）。
const detectorReuse = new Map();
const DETECTOR_REUSE_MAX = 8;

function detectorSig(st) {
  return st ? st.mtimeMs + ":" + st.ctimeMs + ":" + st.size : "";
}

// 同一份缓存文件、同一个 mtime/ctime/size 时复用已解析的 detector。
// 参考库有 6.7MB，重复 parse 会拖慢每次开始测试；文件一更新签名就变，
// 下次必须重新加载，绝不能把旧 detector 配给新库。
export async function loadFpDetector(cacheFile, { onProgress = () => {}, loader = loadDetector } = {}) {
  onProgress({ stage: "bank" });
  const before = await stat(cacheFile).catch(() => null);
  const beforeSig = detectorSig(before);
  if (beforeSig) {
    const hit = detectorReuse.get(cacheFile);
    if (hit && hit.sig === beforeSig) return { detector: hit.detector, builtAt: hit.builtAt };
  }
  const detector = await loader({ cache: cacheFile, ttl: Infinity });
  const builtAt = detector.builtAt || null;
  // 加载期间文件若被更新，这次结果可能是旧的，不能登记到新签名上。
  const after = await stat(cacheFile).catch(() => null);
  if (after && (!beforeSig || detectorSig(after) === beforeSig)) {
    detectorReuse.set(cacheFile, { sig: detectorSig(after), detector, builtAt });
    while (detectorReuse.size > DETECTOR_REUSE_MAX) detectorReuse.delete(detectorReuse.keys().next().value);
  }
  return { detector, builtAt };
}

// 参考库里的模型总数：缓存文件是「4 字节长度 + JSON bundle + detector 二进制」，
// bundle 本身就是 unified_bank.json，models 是数组。读不到就返回 null，页面只显示时间。
export async function fpBankMeta(cacheFile) {
  try {
    const bytes = await readFile(cacheFile);
    const length = bytes.readUInt32LE(0);
    const bundle = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
    return { builtAt: bundle?.built_at || null, count: Array.isArray(bundle?.models) ? bundle.models.length : 0 };
  } catch { return null; }
}

function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("下载超过 " + Math.round(ms / 1000) + " 秒")), ms);
    if (timer.unref) timer.unref();
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

// 「更新参考库」：下载到临时缓存，确认拿到新库再原子替换旧文件。
// 失败不动旧缓存，所以断网时只是更新不成功，测试仍能用上一份数据。
// 临时文件带进程号：两次下载撞在一起时各自写各自的，不会互相踩。
export async function refreshFpBank(cacheFile, { onProgress = () => {}, loader = loadDetector, timeoutMs = 120_000 } = {}) {
  const { renameSync, rmSync } = await import("node:fs");
  const tmp = cacheFile + ".next-" + process.pid;
  onProgress({ stage: "download" });
  try {
    rmSync(tmp, { force: true });
    const fresh = await withTimeout(Promise.resolve().then(() => loader({ cache: tmp, ttl: 0 })), timeoutMs);
    const builtAt = fresh?.builtAt || null;
    onProgress({ stage: "swap" });
    renameSync(tmp, cacheFile);
    return { ok: true, builtAt };
  } catch (err) {
    return { ok: false, error: safeError(err) };
  } finally {
    try { rmSync(tmp, { force: true }); } catch {}
    try { rmSync(cacheFile + ".next", { force: true }); } catch {}
  }
}

// 多轮合并仍保留闭集排名语义；候选概率不是库外身份确认。
export function mergeAnalyses(analyses) {
  const merged = new Map();
  const decisions = [];
  let rankedRounds = 0;
  let used = 0;
  for (const a of analyses) {
    if (!a) continue;
    used += Number(a.used_outputs || 0);
    // SDK 的完整 shared-detector-v2 分支没有写 decision，但有 results。
    const decision = a.decision || (a.results?.length ? "scored" : "unscorable");
    decisions.push(decision);
    if (!["scored", "partial"].includes(decision)) continue;
    rankedRounds++;
    for (const r of a.results || []) {
      const key = String(r.model || r.display_name || "");
      if (!key) continue;
      const cur = merged.get(key) || { model: r.model, display_name: r.display_name, family: r.family, family_name: r.family_name, scores: [], probabilities: [] };
      cur.scores.push(Number(r.score) || 0);
      if (Number.isFinite(r.probability) && r.probability >= 0 && r.probability <= 1) cur.probabilities.push(r.probability);
      merged.set(key, cur);
    }
  }
  const results = [...merged.values()]
    .map(({ scores, probabilities, ...c }) => ({ ...c, score: scores.reduce((a, b) => a + b, 0) / rankedRounds, rounds: scores.length,
      probability: probabilities.length === rankedRounds ? probabilities.reduce((a, b) => a + b, 0) / rankedRounds : null }))
    .sort((a, b) => b.score - a.score || String(a.model).localeCompare(String(b.model)))
    .slice(0, FP_TOP);
  const decision = results.length ? (decisions.every(d => d === "scored") ? "scored" : "partial")
    : decisions.length && decisions.every(d => d === "not_model") ? "not_model" : decisions.includes("unknown") ? "unknown" : decisions.includes("ambiguous") ? "ambiguous" : "unscorable";
  return { decision, used_outputs: used, results, rankedRounds,
    evidence: { label: "参考库内候选排名", reason: "排名分数与概率仅比较参考库内候选，不包含库外模型，也不确认真实模型身份。多轮概率取有效轮次的均值。" } };
}

// 记录一条测试结果（调用方负责裁剪到 FP_HISTORY 条）。
export function fingerprintRecord(input) {
  return {
    at: Date.now(),
    providerId: String(input.providerId || ""),
    account: String(input.account || ""),
    modelId: String(input.modelId || ""),
    modelName: String(input.modelName || input.modelId || ""),
    rounds: Number(input.rounds) || 1,
    decision: input.decision || "unscorable",
    prediction: input.prediction || null,
    predictionName: input.predictionName || null,
    evidence: input.evidence || null,
    results: Array.isArray(input.results) ? input.results.slice(0, FP_TOP) : [],
    samples: Array.isArray(input.samples) ? input.samples.slice(0, 12) : [],
    bankAt: input.bankAt || null,
    error: input.error || null,
  };
}
