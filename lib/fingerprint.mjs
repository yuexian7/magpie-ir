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
import { stat, readFile } from "node:fs/promises";
import { claimRun, runFingerprintRun, memoryStore, newOwner, SAMPLE_TRIES } from "./fp-run.mjs";

export const FP_GATEWAY = "http://127.0.0.1:3425";
export const FP_TIMEOUT_MS = 180_000;
export const FP_PREFLIGHT_TIMEOUT_MS = 8_000;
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

// 499 = magpie 掐断了在途请求（共享宿主被重启），不是用户取消；按可重试处理，
// 让 fp-run 的「再试一次」把这一条补回来。用户取消走的是 cancelled 分支。
const RETRYABLE_HTTP = new Set([408, 409, 425, 429, 499, 500, 502, 503, 504]);
const HOST_RESTART_HINT = /plugin host|context canceled|agent canceled|宿主/i;
function retryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

// ── 请求前核对：钉死账号 + 确认模型真的在这个账号的可请求列表里 ─────
// magpie 的 /v1/magpie/accounts 会给出每个账号的 pin 和（models=full 时）
// 它能请求的每个模型 id。先查再发，避免「模型名写错 → magpie 退回路由组 →
// 实际测到别的供应商」这种花了额度才发现的问题。
// 账号列表不可用时返回明确错误，不再静默退化成「让 magpie 自己挑」。
function accountLabels(entry) {
  return [entry?.label, entry?.user, entry?.id, entry?.pin]
    .map((x) => String(x || "").trim()).filter(Boolean);
}
function accountMatches(entry, wanted) {
  const w = String(wanted || "").trim().toLowerCase();
  if (!w) return false;
  // Never pick another similarly named account based on a substring.
  return accountLabels(entry).some((x) => x.toLowerCase() === w);
}
function modelIdsOf(entry) {
  return (Array.isArray(entry?.models) ? entry.models : [])
    .map((m) => String(typeof m === "string" ? m : m?.id || "").trim())
    .filter(Boolean);
}
// 成功时返回 { ok:true, pin, account, accountId, model }。
export async function preflightFingerprint({
  url = FP_GATEWAY, providerId, modelApiId, modelId = "", account = "", timeoutMs = FP_PREFLIGHT_TIMEOUT_MS, signal,
} = {}) {
  const pid = String(providerId || "").trim();
  const mid = String(modelApiId || modelId || "").trim();
  if (!pid) return { ok: false, error: "没有指定供应商" };
  if (!mid) return { ok: false, error: "没有指定模型" };
  const cancelledResult = { ok: false, cancelled: true, code: "cancelled", error: "已取消" };
  if (signal?.aborted) return cancelledResult;
  const wanted = mid.startsWith(pid + "/") ? mid : pid + "/" + mid;
  const base = gatewayBase(url);
  const endpoint = base + "/v1/magpie/accounts?provider=" + encodeURIComponent(pid) + "&models=full";
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort("timeout"); }, Math.max(1000, Number(timeoutMs) || FP_PREFLIGHT_TIMEOUT_MS));
  if (timer.unref) timer.unref();
  // 外部取消和 8 秒超时合并到同一个 controller；宿主取消优先于超时。
  const relay = () => controller.abort(signal?.reason ?? "cancel");
  if (signal) { if (signal.aborted) relay(); else signal.addEventListener("abort", relay, { once: true }); }
  try {
    const response = await fetch(endpoint, {
      headers: { authorization: "Bearer magpie", accept: "application/json" },
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) {
      if (response.status === 404) {
        return { ok: false, error: "magpie 没有提供账号列表接口（/v1/magpie/accounts），无法钉死账号；请升级 magpie 后再测。" };
      }
      return { ok: false, error: "读取 magpie 账号列表失败：HTTP " + response.status };
    }
    const body = await response.json().catch(() => null);
    if (signal?.aborted) return cancelledResult;
    const entries = (Array.isArray(body?.data) ? body.data : []).filter((e) => e && String(e.provider || "") === pid);
    if (!entries.length) {
      return { ok: false, error: "magpie 里找不到供应商 " + pid + " 的账号" };
    }
    // 只有能请求这个模型的账号才是有效目标；账号列表是逐账号的，
    // 不能拿 A 账号的模型列表去证明 B 账号能测。
    const capable = entries.filter((e) => modelIdsOf(e).includes(wanted));
    if (!capable.length) {
      return { ok: false, error: "账号列表里没有能请求 " + wanted + " 的账号（模型名要写成 magpie 目录里的 “供应商/模型”）。" };
    }
    const wantedAccount = String(account || "").trim();
    const exact = wantedAccount ? capable.filter((e) => accountMatches(e, wantedAccount)) : [];
    const labelOf = (e) => String(e.label || e.user || e.id || "");
    // 用户明确选了账号就不能「找不到就换一个能测的」：那等于在测另一个账号，
    // 正是本次要消灭的静默变量。找不到/已停用时给明确错误和可用账号列表。
    if (wantedAccount && !exact.length) {
      return { ok: false, error: "指定的账号「" + wantedAccount + "」不能请求 " + wanted + "；可用账号：" + capable.map(labelOf).join("、") + "。请改选账号，或确认 magpie 里该账号已启用这个模型。" };
    }
    if (wantedAccount && !exact.some((e) => e.on !== false)) {
      return { ok: false, error: "指定的账号「" + wantedAccount + "」已停用，无法测试 " + wanted + "；请先在 magpie 里启用它，或改选其他账号。" };
    }
    if (wantedAccount && new Set(exact.filter(e => e.on !== false).map(e => e.pin)).size > 1) {
      return { ok: false, error: "指定的账号名称不能唯一定位，未发出测试请求。" };
    }
    const chosen = wantedAccount
      ? exact.find((e) => e.on !== false)
      : (capable.find((e) => e.on !== false) || capable[0]);
    if (signal?.aborted) return cancelledResult;
    return {
      ok: true,
      pin: String(chosen.pin || ""),
      account: labelOf(chosen),
      accountId: String(chosen.id || ""),
      user: String(chosen.user || ""),
      accountMatched: true,
      model: wanted,
      endpoint: base,
    };
  } catch (err) {
    // 用户取消优先于超时和网络错误，不能把 abort 显示成“读取失败”。
    if (signal?.aborted) return cancelledResult;
    if (timedOut) return { ok: false, error: "读取 magpie 账号列表超过 " + Math.round((Number(timeoutMs) || FP_PREFLIGHT_TIMEOUT_MS) / 1000) + " 秒" };
    return { ok: false, error: "读取 magpie 账号列表失败：" + safeError(err) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", relay);
  }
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

// 发一道题（流式）。超时和外部取消都落在自己的 AbortController 上：
// 不依赖 AbortSignal.any / AbortSignal.timeout 在各运行时的表现，
// 也顺手把 Bun 的 fetch 空闲超时关掉（timeout: false），只管自己的计时器。
// 模型 id 自身可能带斜杠（如 openrouter 的 anthropic/claude-3），所以只取
// 最后一段做名称比较，不能简单去掉第一段。
function modelTail(value) {
  return String(value || "").toLowerCase().split("/").pop().replace(/[^a-z0-9.]+/g, "");
}
// 只做「明显不是同一个模型」的否决：响应 model 为空时无法判断，放行；
// 名称有包含关系（日期/版本后缀）也算一致。真正的换模型检测留给指纹比对，
// 这里拦的是路由/网关直接改到另一个模型。
//
// 关键：响应带供应商前缀时必须和请求的供应商一致。只看模型名会把
// 「opc/kimi-k3 被路由到 opencode-zen-free/kimi-k3」当成同一个模型，
// 而这正是要拦的换供应商。嵌套模型 id（openrouter/anthropic/...）
// 在响应省略外层供应商时，第一段等于请求模型的第一段，仍然放行。
function servedMatches(requested, served) {
  const want = String(requested || "").trim().toLowerCase();
  const got = String(served || "").trim().toLowerCase();
  if (!want || !got) return true;
  const wantParts = want.split("/");
  const gotParts = got.split("/");
  if (gotParts.length > 1) {
    const wantProvider = wantParts.length > 1 ? wantParts[0] : "";
    const gotProvider = gotParts[0];
    const wantModel = wantParts.slice(1).join("/");
    if (wantProvider && gotProvider !== wantProvider && !wantModel.startsWith(gotProvider + "/")) return false;
  }
  const a = modelTail(want), b = modelTail(got);
  return a === b || a.includes(b) || b.includes(a);
}

async function askOne({ url, model, account, accountPin, requirePin = false, challenge, signal, timeoutMs = FP_TIMEOUT_MS }) {
  const started = Date.now();
  const expected = Number(challenge?.expected_count) || 0;
  const fail = (error, extra = {}) => ({
    ok: false, error: safeError(error), expected_count: expected, ms: Date.now() - started,
    retryable: false, ...extra,
  });
  const built = buildRequest({
    baseUrl: gatewayBase(url) + "/v1",
    apiKey: "local",
    model,
    api: "chat_completions",
    stream: true,
  }, challenge?.prompt || "");
  if (built.error) return fail(built.error);
  // 优先用 pin：magpie 文档承诺带 pin 的请求「只试这一个账号：不路由，
  // 不切换」，这是把「测的到底是谁」变成确定变量的唯一开关。没有 pin 时
  // 不再静默让 magpie 自己自由路由（宿主会先做 preflight，正常路径不会走到这里）。
  // 这段要放在 timer/listener 之前：不发请求的早退不能留下定时器和信号监听。
  if (requirePin && !accountPin) return fail("没有拿到账号 pin，已停止；不会再让 magpie 自己挑账号");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort("timeout"); }, Math.max(1000, Number(timeoutMs) || FP_TIMEOUT_MS));
  if (timer.unref) timer.unref();
  const relay = () => controller.abort(signal?.reason ?? "cancel");
  if (signal) { if (signal.aborted) relay(); else signal.addEventListener("abort", relay, { once: true }); }
  const headers = { "content-type": "application/json", accept: "text/event-stream", authorization: "Bearer magpie" };
  if (accountPin) headers["x-magpie-account"] = encodeURIComponent(String(accountPin));
  else if (account) headers["x-magpie-account"] = encodeURIComponent(String(account));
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
      if (signal?.aborted) return fail("已取消", { code: "cancelled", retryable: false });
      const status = Number(response.status) || 0;
      // 宿主被重启时 magpie 回 499 + "the agent canceled the request"，
      // 跟用户取消同形。用户取消在上面 signal?.aborted 处已经返回了，
      // 走到这里就只可能是宿主重启：标成可重试，让 fp-run 换一个新宿主重发。
      const hostRestart = HOST_RESTART_HINT.test(String(message || ""));
      return fail("HTTP " + response.status + "：" + String(message || response.statusText || ""), {
        httpStatus: status,
        retryable: RETRYABLE_HTTP.has(status) || hostRestart,
        code: hostRestart ? "hostrestart" : undefined,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
      });
    }
    // 响应里的 model 是「谁回答的」最省成本的旁证：网关/转发层把请求改到
    // 另一个模型时，这里能直接看见，不再等比对结果「不像」才发现。
    const checkServed = (served) => {
      if (servedMatches(model, served)) return null;
      return fail("响应里的 model 是「" + String(served) + "」，不是请求的「" + String(model) + "」；已停止，避免把别的模型当成指纹", {
        response_model: served, reroute: true, code: "reroute", retryable: false,
      });
    };
    const ctype = String(response.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("text/event-stream") && response.body) {
      const out = await readSse(response.body);
      const reroute = checkServed(out.model);
      if (reroute) return reroute;
      const numbers = parseNumbers(out.text).length;
      // 挑战明确要求输出上百个数字。超时或 length 截断后只剩半截答案时，
      // 不能把半截结果当成成功样本，否则比对永远「不像模型输出」。
      // 有效阈值与 lmfpd 一致：max(80, ceil(expected × 0.55))，比原来 0.5 严，
      // 避免插件认成功、比对却判无效。
      const minimum = Math.max(80, Math.ceil(expected * 0.55));
      if (expected >= 80 && numbers < minimum && (out.finish === "timeout" || out.finish === "length")) {
        return fail("上游只返回了 " + numbers + " / " + expected + " 个数字" +
          (out.finish === "timeout" ? "（上游请求超时）" : out.finish ? "（finish_reason=" + out.finish + "）" : ""),
          {
            response_model: out.model, finish: out.finish, firstByteMs: out.firstByteMs,
            code: out.finish === "timeout" ? "timeout" : "truncated",
            retryable: out.finish === "timeout",
          });
      }
      if (signal?.aborted) return fail("已取消", { code: "cancelled", retryable: false });
      return {
        ok: true,
        text: out.text,
        numbers,
        expected_count: expected,
        response_model: out.model,
        finish: out.finish,
        ms: Date.now() - started,
        firstByteMs: out.firstByteMs,
        usage: out.usage,
      };
    }
    const body = await response.json();
    const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
    const text = String(choice?.message?.content ?? choice?.text ?? "");
    const served = typeof body?.model === "string" ? body.model : null;
    const reroute = checkServed(served);
    if (reroute) return reroute;
    if (signal?.aborted) return fail("已取消", { code: "cancelled", retryable: false });
    return {
      ok: true,
      text,
      numbers: parseNumbers(text).length,
      expected_count: expected,
      response_model: served,
      finish: choice?.finish_reason || null,
      ms: Date.now() - started,
      usage: body?.usage && typeof body.usage === "object" ? body.usage : null,
    };
  } catch (err) {
    // 外部取消优先：即使超时计时器刚刚触发，用户取消也必须是取消，而不是错误。
    if (signal?.aborted) return fail("已取消", { code: "cancelled", retryable: false });
    if (timedOut) return fail(timedOutError(), { code: "timeout", timedOut: true, retryable: true });
    const network = err?.name === "TypeError" || /fetch failed|network|socket|connection/i.test(String(err?.message || ""));
    return fail(err, network
      ? { code: "network", retryable: true }
      : { code: "protocol", retryable: false });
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
  let usage = null;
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
    // 最后一帧（stream_options.include_usage）带真实 token 用量，只做记录，
    // 不据此判模型 —— 不同转发层可能伪造或省略。
    if (payload?.usage && typeof payload.usage === "object") usage = payload.usage;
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
  return { text, model, finish, firstByteMs, usage };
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

/**
 * 跑一次指纹测试（不落盘，只在内存里续跑）。
 * 宿主那边用 runFingerprintRun + 文件存储，这样宿主被重启也能接着跑；
 * 这里保留同样的入口，测试与一次性调用不用关心存储。
 * @returns {Promise<{decision, results, samples, rounds, cancelled, interrupted, error}>}
 */
export async function runFingerprint({ url = FP_GATEWAY, model, account, accountPin = "", requirePin = false, rounds = 1, detector, onProgress = () => {}, signal, tries = SAMPLE_TRIES, concurrency = 3, sampleTransport } = {}) {
  if (!detector) throw new Error("参考库尚未加载");
  const total = Math.max(1, Math.min(3, Number(rounds) || 1));
  const token = Date.now();
  const store = memoryStore();
  const owner = newOwner();
  const challenges = Array.from({ length: total }, () => generateChallenges(ROUND_SIZE));
  const claimed = await claimRun(store, {
    token, owner, challenges,
    meta: { providerId: String(model || "").split("/")[0], modelId: String(model || "").split("/").slice(1).join("/"), account, accountPin },
  });
  const ask = typeof sampleTransport === "function" ? sampleTransport
    : ({ challenge, signal: askSignal }) => askOne({ url, model, account, accountPin, requirePin, challenge, signal: askSignal });
  const analyze = (outputs) => (outputs.length ? detector.analyze(outputs) : null);
  const out = await runFingerprintRun({
    store, run: claimed.run, owner, ask, analyze, signal, onProgress,
    concurrency, tries,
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
    evidence: merged.evidence,
    samples: out.samples,
    rounds: total,
  };
}

// 宿主用：把一次运行跑到终局，每拿到一条样本就落盘，随时可以被打断再接手。
export async function runResumableFingerprint({
  store, token, owner, meta, rounds = 1, challenges, detector, url = FP_GATEWAY, model, account, accountPin = "", requirePin = false, signal, onProgress, tries = SAMPLE_TRIES, concurrency = 3,
}) {
  // 有同一 token 的运行文件就接着跑（不再生成新题目），没有才按轮数现出题。
  const existing = await store.read();
  const resume = !!existing && Number(existing.token) === token && existing.phase === "running";
  const fresh = resume ? [] : (Array.isArray(challenges) && challenges.length
    ? challenges
    : Array.from({ length: Math.max(1, Math.min(3, Number(rounds) || 1)) }, () => generateChallenges(ROUND_SIZE)));
  const claimed = await claimRun(store, { token, owner, meta, challenges: fresh });
  if (!claimed.owned) return { owned: false, reason: claimed.reason, run: claimed.run };
  const ask = ({ challenge, signal: askSignal }) => askOne({ url, model, account, accountPin, requirePin, challenge, signal: askSignal });
  const analyze = (outputs) => (outputs.length ? detector.analyze(outputs) : null);
  const out = await runFingerprintRun({
    store, run: claimed.run, owner, ask, analyze, signal, onProgress,
    concurrency, tries,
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
    evidence: merged.evidence,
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
    evidence: input.evidence || null,
    results: Array.isArray(input.results) ? input.results.slice(0, FP_TOP) : [],
    samples: Array.isArray(input.samples) ? input.samples.slice(0, 12) : [],
    bankAt: input.bankAt || null,
    error: input.error || null,
  };
}
