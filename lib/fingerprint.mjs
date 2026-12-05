// 模型指纹测试：向 magpie 的本地网关发数选择题挑战，把回答交给
// lmfpd 参考库比对，得出前 10 个最相似的模型。
//
// 分寸：
//   * 只有用户在页面上点了「开始测试」才会跑；不跑就没有任何网络请求，
//     也不写 magpie 的任何文件。
//   * 请求走 magpie 自己的网关（默认 http://127.0.0.1:3425），用
//     x-magpie-account 固定到用户选中的那个账号，不碰 providers.json。
//   * 参考库只在第一次测试时下载并缓存到插件目录，之后直接读缓存。
import { join } from "node:path";
import { loadDetector, generateChallenges, parseNumbers, buildRequest } from "../vendor/lmfpd-sdk/index.js";

export const FP_GATEWAY = "http://127.0.0.1:3425";
export const FP_TIMEOUT_MS = 120_000;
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
export async function loadFpDetector(cacheFile, { onProgress = () => {} } = {}) {
  onProgress({ stage: "bank" });
  const detector = await loadDetector({ cache: cacheFile, ttl: 86400 });
  return { detector, builtAt: detector.builtAt || null };
}

// 「更新参考库」：下载到临时缓存，确认拿到新库再原子替换旧文件。
// 失败不动旧缓存，所以断网时只是更新不成功，测试仍能用上一份数据。
export async function refreshFpBank(cacheFile, { onProgress = () => {}, loader = loadDetector } = {}) {
  const { renameSync, rmSync } = await import("node:fs");
  const tmp = cacheFile + ".next";
  onProgress({ stage: "download" });
  try {
    rmSync(tmp, { force: true });
    const fresh = await loader({ cache: tmp, ttl: 0 });
    const builtAt = fresh.builtAt || null;
    onProgress({ stage: "swap" });
    renameSync(tmp, cacheFile);
    return { ok: true, builtAt };
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    return { ok: false, error: safeError(err) };
  }
}

// 单条请求的超时与外部取消合并；没有 AbortSignal.any 的运行时退回外部信号。
function signalOf(signal) {
  const timeout = AbortSignal.timeout(FP_TIMEOUT_MS);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  return signal;
}

// 发一道题。非流式，超时 120s；出错只记录这一条样本，不影响整轮。
async function askOne({ url, model, account, challenge, signal }) {
  const started = Date.now();
  const built = buildRequest({
    baseUrl: url.replace(/\/+$/, "") + "/v1",
    apiKey: "local",
    model,
    api: "chat_completions",
    stream: false,
  }, challenge.prompt);
  if (built.error) return { ok: false, error: built.error, expected_count: challenge.expected_count, ms: Date.now() - started };
  const headers = { "content-type": "application/json", authorization: "Bearer magpie" };
  if (account) headers["x-magpie-account"] = String(account);
  const response = await fetch(built.url, {
    method: "POST",
    headers,
    body: JSON.stringify(built.body),
    signal: signalOf(signal),
    redirect: "error",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    let message = detail;
    try { message = JSON.parse(detail)?.error?.message || detail; } catch {}
    return { ok: false, error: "HTTP " + response.status + "：" + safeError(message), expected_count: challenge.expected_count, ms: Date.now() - started };
  }
  const body = await response.json();
  const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
  const text = String(choice?.message?.content ?? choice?.text ?? "");
  return {
    ok: true,
    text,
    numbers: parseNumbers(text).length,
    expected_count: challenge.expected_count,
    response_model: typeof body?.model === "string" ? body.model : null,
    ms: Date.now() - started,
  };
}

// 一轮：3 个挑战并发发出。
async function askRound(cfg, challenges, signal) {
  return Promise.all(challenges.map(async (challenge) => {
    try {
      return await askOne({ ...cfg, challenge, signal });
    } catch (err) {
      return { ok: false, error: safeError(err), expected_count: challenge.expected_count, ms: 0 };
    }
  }));
}

function roundAnalysis(detector, samples) {
  const outputs = samples.filter((s) => s && s.ok && s.text).map((s) => ({ text: s.text, expected_count: s.expected_count }));
  if (!outputs.length) return null;
  try {
    return detector.analyze(outputs);
  } catch (err) {
    return { decision: "unscorable", results: [], error: safeError(err), used_outputs: outputs.length };
  }
}

// 多轮合并：每一轮都单独比对一次，按候选的排名分数取平均，最好的排前面。
function mergeAnalyses(analyses) {
  const merged = new Map();
  let decision = "unscorable";
  let used = 0;
  for (const a of analyses) {
    if (!a) continue;
    used += Number(a.used_outputs || 0);
    if (a.decision === "scored" || a.decision === "partial") decision = a.decision;
    for (const r of a.results || []) {
      const key = String(r.model || r.display_name || "");
      if (!key) continue;
      const cur = merged.get(key) || { model: r.model, display_name: r.display_name, family: r.family, family_name: r.family_name, scores: [], probability: null };
      cur.scores.push(Number(r.score) || 0);
      if (cur.probability == null && r.probability != null) cur.probability = r.probability;
      merged.set(key, cur);
    }
  }
  const results = [...merged.values()]
    .map((c) => ({ ...c, score: c.scores.reduce((a, b) => a + b, 0) / (c.scores.length || 1), rounds: c.scores.length, probability: c.probability }))
    .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
    .slice(0, FP_TOP);
  return { decision, used_outputs: used, results };
}

/**
 * 跑一次指纹测试。
 * @returns {Promise<{decision, results, samples, rounds}>}
 */
export async function runFingerprint({ url = FP_GATEWAY, model, account, rounds = 1, detector, onProgress = () => {}, signal } = {}) {
  if (!detector) throw new Error("参考库尚未加载");
  const total = Math.max(1, Math.min(3, Number(rounds) || 1));
  const analyses = [];
  const samples = [];
  let cancelled = false;
  for (let round = 1; round <= total; round++) {
    if (signal?.aborted) { cancelled = true; break; }
    onProgress({ stage: "round", round, total, done: round - 1 });
    const challenges = generateChallenges(ROUND_SIZE);
    const results = await askRound({ url, model, account }, challenges, signal);
    for (const r of results) samples.push(r);
    if (signal?.aborted) { cancelled = true; break; }
    const analysis = roundAnalysis(detector, results);
    analyses.push(analysis);
    onProgress({ stage: "round", round, total, done: round, analysis: analysis && analysis.decision });
  }
  const merged = mergeAnalyses(analyses);
  return {
    cancelled,
    decision: merged.decision,
    prediction: merged.results[0]?.model || null,
    predictionName: merged.results[0]?.display_name || null,
    results: merged.results,
    samples: samples.map((s) => ({ ok: s.ok, error: s.ok ? null : s.error, numbers: s.numbers ?? 0, expected_count: s.expected_count, ms: s.ms, model: s.response_model || null })),
    rounds: total,
  };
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
    results: Array.isArray(input.results) ? input.results.slice(0, FP_TOP) : [],
    samples: Array.isArray(input.samples) ? input.samples.slice(0, 12) : [],
    bankAt: input.bankAt || null,
    error: input.error || null,
  };
}