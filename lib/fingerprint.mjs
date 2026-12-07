// 模型指纹测试：向 magpie 的本地网关发数选择题挑战，把回答交给
// lmfpd 参考库比对，得出前 10 个最相似的模型。
//
// 分寸：
//   * 只有用户在页面上点了「开始测试」才会跑；不跑就没有任何网络请求，
//     也不写 magpie 的任何文件。
//   * 请求走 magpie 自己的网关（默认 http://127.0.0.1:3425），用
//     x-magpie-account 固定到用户选中的那个账号，不碰 providers.json。
//   * 参考库只在第一次测试时下载并缓存到插件目录，之后直接读缓存。
//
// 请求一律流式：magpie 对非流式请求会攒到全部生成完再写回，中间几十秒
// 一个字节都没有。Bun 的 fetch 有 socket 空闲超时，这种「静默」的连接
// 会被它自己掐断（magpie 侧看到的就是 499 agent canceled）。流式请求
// 的字节一直在动，同时也能更早发现上游报错。
import { loadDetector, generateChallenges, parseNumbers, buildRequest } from "../vendor/lmfpd-sdk/index.js";
import { stat } from "node:fs/promises";
import { claimRun, runFingerprintRun, memoryStore, newOwner, SAMPLE_TRIES } from "./fp-run.mjs";

export const FP_GATEWAY = "http://127.0.0.1:3425";
export const FP_TIMEOUT_MS = 180_000;
export const FP_TOP = 10;
export const FP_HISTORY = 100;
export const FP_CACHE = "data.bin";

// 一次挑战 = 一道数选题；一轮 3 个并发请求。
export const ROUND_SIZE = 3;

// 网关地址归一：带不带 /v1、写不写完整路径都行。
function gatewayBase(url) {
  let base = String(url || FP_GATEWAY).trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(base)) base = base.replace(/\/chat\/completions$/, "");
  if (/\/v1$/.test(base)) base = base.replace(/\/v1$/, "");
  return base;
}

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

// 发一道题（流式）。超时和外部取消都落在自己的 AbortController 上：
// 不依赖 AbortSignal.any / AbortSignal.timeout 在各运行时的表现，
// 也顺手把 Bun 的 fetch 空闲超时关掉（timeout: false），只管自己的计时器。
async function askOne({ url, model, account, challenge, signal, timeoutMs = FP_TIMEOUT_MS }) {
  const started = Date.now();
  const expected = Number(challenge?.expected_count) || 0;
  const fail = (error, extra = {}) => ({ ok: false, error: safeError(error), expected_count: expected, ms: Date.now() - started, ...extra });
  const built = buildRequest({
    baseUrl: gatewayBase(url) + "/v1",
    apiKey: "local",
    model,
    api: "chat_completions",
    stream: true,
  }, challenge?.prompt || "");
  if (built.error) return fail(built.error);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1000, Number(timeoutMs) || FP_TIMEOUT_MS));
  if (timer.unref) timer.unref();
  const relay = () => controller.abort();
  if (signal) { if (signal.aborted) relay(); else signal.addEventListener("abort", relay, { once: true }); }
  const headers = { "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer magpie" };
  if (account) headers["x-magpie-account"] = String(account);
  const timedOutError = () => "请求超过 " + Math.round((Number(timeoutMs) || FP_TIMEOUT_MS) / 1000) + " 秒没有返回";
  try {
    const response = await fetch(built.url, {
      method: "POST",
      headers,
      body: JSON.stringify(built.body),
      signal: controller.signal,
      redirect: "error",
      timeout: false,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      let message = detail;
      try { message = JSON.parse(detail)?.error?.message || detail; } catch {}
      return fail("HTTP " + response.status + "：" + String(message || response.statusText || ""));
    }
    const ctype = String(response.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("text/event-stream") && response.body) {
      const out = await readSse(response.body);
      const numbers = parseNumbers(out.text).length;
      // 挑战明确要求输出上百个数字。超时或 length 截断后只剩半截答案时，
      // 不能把半截结果当成成功样本，否则比对永远「不像模型输出」。
      if (expected >= 10 && numbers < expected * 0.5 && (out.finish === "timeout" || out.finish === "length")) {
        return fail("上游只返回了 " + numbers + " / " + expected + " 个数字" +
          (out.finish === "timeout" ? "（上游请求超时）" : out.finish ? "（finish_reason=" + out.finish + "）" : ""),
          { response_model: out.model, finish: out.finish, firstByteMs: out.firstByteMs });
      }
      return {
        ok: true,
        text: out.text,
        numbers,
        expected_count: expected,
        response_model: out.model,
        finish: out.finish,
        ms: Date.now() - started,
        firstByteMs: out.firstByteMs,
      };
    }
    const body = await response.json();
    const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
    const text = String(choice?.message?.content ?? choice?.text ?? "");
    return {
      ok: true,
      text,
      numbers: parseNumbers(text).length,
      expected_count: expected,
      response_model: typeof body?.model === "string" ? body.model : null,
      finish: choice?.finish_reason || null,
      ms: Date.now() - started,
    };
  } catch (err) {
    if (timedOut) return fail(timedOutError());
    if (signal?.aborted) return fail("已取消");
    return fail(err);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", relay);
  }
}

// 测试与复用：把发一道题的过程单独暴露出来（不含轮次与比对）。
export { askOne as askSample };

// 读 SSE：data: 行拼成事件，累积 delta.content 的正文。
// 拿到 [DONE] 或 finish_reason 才算正常结束；两者都没等到就报错，
// 免得把半截回答当结果算进比对。
async function readSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const started = Date.now();
  let buffer = "";
  let text = "";
  let model = null;
  let finish = "";
  let terminal = false;
  let firstByteMs = null;
  const handle = (frame) => {
    const data = frame.split(/\r\n|\r|\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;
    if (data.trim() === "[DONE]") { terminal = true; return; }
    let payload;
    try { payload = JSON.parse(data); } catch { throw new Error("上游返回的 SSE 不是合法 JSON"); }
    if (payload?.error || payload?.type === "error") {
      throw new Error("上游报错：" + String(payload?.error?.message || payload?.message || payload?.error || "未知错误"));
    }
    if (typeof payload?.model === "string") model = payload.model;
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (choice?.delta?.refusal || choice?.message?.refusal) throw new Error("模型拒绝了这次请求");
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) finish = choice.finish_reason;
    if (typeof choice?.delta?.content === "string") text += choice.delta.content;
    else if (typeof choice?.text === "string") text += choice.text;
    if (["refusal", "content_filter"].includes(finish)) throw new Error("模型拒绝了这次请求");
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value && value.length && firstByteMs == null) firstByteMs = Date.now() - started;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let cut;
      while ((cut = /\r\n\r\n|\n\n|\r\r/.exec(buffer))) {
        handle(buffer.slice(0, cut.index));
        buffer = buffer.slice(cut.index + cut[0].length);
        if (terminal) break;
      }
      if (terminal) break;
      if (done) { if (buffer.trim()) handle(buffer); break; }
    }
  } finally {
    try { await reader.cancel(); } catch {}
    try { reader.releaseLock(); } catch {}
  }
  if (!terminal && !finish) throw new Error("流式响应提前结束（没有收到结束标记）");
  return { text, model, finish, firstByteMs };
}

// 多轮合并：每一轮都单独比对一次，按候选的排名分数取平均，最好的排前面。
export function mergeAnalyses(analyses) {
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
    .sort((a, b) => b.score - a.score || String(a.model).localeCompare(String(b.model)))
    .slice(0, FP_TOP);
  return { decision, used_outputs: used, results };
}

/**
 * 跑一次指纹测试（不落盘，只在内存里续跑）。
 * 宿主那边用 runFingerprintRun + 文件存储，这样宿主被重启也能接着跑；
 * 这里保留同样的入口，测试与一次性调用不用关心存储。
 * @returns {Promise<{decision, results, samples, rounds, cancelled, interrupted, error}>}
 */
export async function runFingerprint({ url = FP_GATEWAY, model, account, rounds = 1, detector, onProgress = () => {}, signal, tries = SAMPLE_TRIES } = {}) {
  if (!detector) throw new Error("参考库尚未加载");
  const total = Math.max(1, Math.min(3, Number(rounds) || 1));
  const token = Date.now();
  const store = memoryStore();
  const owner = newOwner();
  const challenges = Array.from({ length: total }, () => generateChallenges(ROUND_SIZE));
  const claimed = await claimRun(store, {
    token, owner, challenges,
    meta: { providerId: String(model || "").split("/")[0], modelId: String(model || "").split("/").slice(1).join("/"), account },
  });
  const ask = ({ challenge, signal: askSignal }) => askOne({ url, model, account, challenge, signal: askSignal });
  const analyze = (outputs) => (outputs.length ? detector.analyze(outputs) : null);
  const out = await runFingerprintRun({
    store, run: claimed.run, owner, ask, analyze, signal, onProgress,
    concurrency: ROUND_SIZE, tries: Math.max(1, Number(tries) || 1),
  });
  const merged = mergeAnalyses(out.analyses);
  return {
    cancelled: out.cancelled,
    interrupted: out.interrupted,
    error: out.error,
    decision: merged.decision,
    prediction: merged.results[0]?.model || null,
    predictionName: merged.results[0]?.display_name || null,
    results: merged.results,
    samples: out.samples,
    rounds: total,
  };
}

// 宿主用：把一次运行跑到终局，每拿到一条样本就落盘，随时可以被打断再接手。
export async function runResumableFingerprint({
  store, token, owner, meta, rounds = 1, challenges, detector, url = FP_GATEWAY, model, account, signal, onProgress, tries = SAMPLE_TRIES,
}) {
  // 有同一 token 的运行文件就接着跑（不再生成新题目），没有才按轮数现出题。
  const existing = await store.read();
  const resume = !!existing && Number(existing.token) === token && existing.phase === "running";
  const fresh = resume ? [] : (Array.isArray(challenges) && challenges.length
    ? challenges
    : Array.from({ length: Math.max(1, Math.min(3, Number(rounds) || 1)) }, () => generateChallenges(ROUND_SIZE)));
  const claimed = await claimRun(store, { token, owner, meta, challenges: fresh });
  if (!claimed.owned) return { owned: false, reason: claimed.reason, run: claimed.run };
  const ask = ({ challenge, signal: askSignal }) => askOne({ url, model, account, challenge, signal: askSignal });
  const analyze = (outputs) => (outputs.length ? detector.analyze(outputs) : null);
  const out = await runFingerprintRun({
    store, run: claimed.run, owner, ask, analyze, signal, onProgress,
    concurrency: ROUND_SIZE, tries: Math.max(1, Number(tries) || 1),
  });
  const merged = mergeAnalyses(out.analyses);
  return {
    owned: true,
    takeover: claimed.takeover,
    ...out,
    decision: merged.decision,
    prediction: merged.results[0]?.model || null,
    predictionName: merged.results[0]?.display_name || null,
    results: merged.results,
    total: out.rounds,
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
