// Long-lived loopback IR bridge. It is deliberately independent of the short-lived
// Bun plugin host: the host only discovers/relays status, the service owns nonces.
import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, rename, mkdir, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { request as httpRequest } from "node:http";
import { recordAvoid, AVOID_FILE } from "./avoid-journal.mjs";
import { publicConfig, receipt, deferTarget, bearer, isRequestId, isSessionId, isLoopback, allowedOrigin, MAX_BODY, DEFAULT_PORT, TOKEN_HEADER, REQUEST_HEADER, SESSION_HEADER } from "./bridge-protocol.mjs";
import { createFingerprintBroker } from "./fp-broker.mjs";
import { loadFpDetector, mergeAnalyses } from "./fingerprint.mjs";
import { createFpJobStore, FP_JOB_SNAPSHOT } from "./fp-job-store.mjs";
import { makeLogger } from "./log.mjs";
import { createProviderNames } from "./provider-names.mjs";

const MAX_ENTRIES = 2000;
const RECEIPT_TTL = 10 * 60_000;
const ACTUAL_MODELS_LIMIT = 128;

function tokenEqual(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(text);
}
async function bodyOf(req, limit = MAX_BODY) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) { const e = new Error("body_too_large"); e.status = 413; throw e; }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { const e = new Error("invalid_json"); e.status = 400; throw e; }
}
// Idempotent token: rotating it on every host boot would silently break DSH.
async function ensureToken(file) {
  try {
    const value = (await readFile(file, "utf8")).trim();
    if (/^[a-f0-9]{64}$/.test(value)) return value;
  } catch {}
  const value = randomBytes(32).toString("hex");
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, value + "\n", { mode: 0o600 });
  await rename(tmp, file);
  return value;
}

export function createBridgeService(opts) {
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const pluginDir = opts.pluginDir;
  const tokenFile = join(pluginDir, ".ir-bridge-token");
  const liveActivityFile = join(pluginDir, "page", "live-observations.js");
  const activityLog = opts.log || makeLogger(join(pluginDir, ".ir-log.txt"), { mirror: false });
  let liveUpstream = [];
  let liveWrite = Promise.resolve();
  function writeLiveActivity() {
    const text = "window.__IR_LIVE_ACTIVITY__ = " + JSON.stringify({ activity: { upstream: liveUpstream } }) + ";\n";
    liveWrite = liveWrite.then(async () => {
      // 只有真实插件目录才有 page/；DIC 端用本仓库当临时 pluginDir 时不应生成页面文件。
      try { await access(dirname(liveActivityFile)); } catch { return; }
      const tmp = liveActivityFile + "." + process.pid + ".tmp";
      await writeFile(tmp, text, "utf8");
      await rename(tmp, liveActivityFile);
    }).catch(() => {});
    return liveWrite;
  }
  function noteUpstream(r) {
    const event = { at: now(), provider: String(r.provider || "").slice(0, 200), model: String(r.model || "").slice(0, 200),
      kind: r.source === "message" ? "message" : "content", detail: String(r.reason || (r.status ? "HTTP " + r.status : "")).slice(0, 200) };
    liveUpstream = [event, ...liveUpstream].filter((x, i, all) => all.findIndex(y => y.at === x.at && y.provider === x.provider && y.model === x.model && y.kind === x.kind && y.detail === x.detail) === i).slice(0, 20);
    try { activityLog.op("activity.upstream", event); } catch {}
    void writeLiveActivity();
  }
  let configAck = "", configAckAt = 0;
  const revisionOf = (value) => createHash("sha256").update(JSON.stringify(value || null)).digest("hex").slice(0, 24);
  const bridgeUpstreamURL = (() => { try { return new URL(opts.magpieUrl || "http://127.0.0.1:3425").origin; } catch { return ""; } })();
  const infoFile = join(pluginDir, ".ir-bridge-info.json");
  const stateFile = join(pluginDir, ".ir-bridge-state.json");
  let port = opts.port === undefined ? DEFAULT_PORT : Number(opts.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("invalid_port");
  const entries = new Map();
  let token = "", server = null, closing = false;
  let lastPeer = null, lastSeen = 0, peerLastSeen = 0, verifiedAt = 0;
  let challenge = "";
  // The reference bank loader is injectable so tests never touch the network.
  const detectorLoader = typeof opts.detectorLoader === "function" ? opts.detectorLoader : () => loadFpDetector(join(pluginDir, ".ir-fp-data.bin"));
  // 指纹任务落盘：桥接服务被杀掉后重启，测试进度不能跟着一起消失。
  // 恢复出来的任务沿用原来的 step.id，DIC 补发的旧结果仍会被接受。
  const fpStore = createFpJobStore(join(pluginDir, FP_JOB_SNAPSHOT));
  const fp = createFingerprintBroker({ now, detectorLoader, merge: mergeAnalyses, store: fpStore });
  // 每个会话最后一次真实尝试到的供应商/模型；只供显示，不参与自动续的授权。
  const actualModels = new Map();
  const providerNames = createProviderNames(pluginDir);
  let fpCatalog = { at: 0, providers: [] };
  function scrubCatalog(value) {
    const out = [];
    for (const p of (Array.isArray(value?.providers) ? value.providers : []).slice(0, 20)) {
      if (!p || typeof p.id !== "string" || !p.id) continue;
      const models = [];
      for (const m of (Array.isArray(p.models) ? p.models : []).slice(0, 160)) {
        if (!m || typeof m.id !== "string" || !m.id) continue;
        const efforts = (Array.isArray(m.efforts) ? m.efforts : []).slice(0, 12)
          .filter((e) => e && typeof e.id === "string").map((e) => ({ id: e.id.slice(0, 60), name: String(e.name || e.id).slice(0, 60) }));
        models.push({ id: m.id.slice(0, 200), name: String(m.name || m.id).slice(0, 200), efforts,
          ...(typeof m.defaultEffort === "string" ? { defaultEffort: m.defaultEffort.slice(0, 60) } : {}) });
      }
      out.push({ id: p.id.slice(0, 100), name: String(p.name || p.id).slice(0, 100), models });
    }
    return out;
  }

  const loadState = async () => { try { return JSON.parse(await readFile(stateFile, "utf8")); } catch { return {}; } };
  function sweep() {
    const t = now();
    for (const [id, e] of entries) if (e.expiresAt < t || (e.receipt && e.receiptAt + RECEIPT_TTL < t)) entries.delete(id);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }
  function add(id, sessionId) {
    const e = { requestId: id, sessionId, at: now(), expiresAt: now() + RECEIPT_TTL, receipt: null, receiptAt: 0, deferred: null };
    entries.set(id, e); return e;
  }
  const config = async () => {
    const s = await loadState();
    return publicConfig(s.settings || {}, s.terminalKeywords || []);
  };

  // Only API paths listed here reach the fixed local gateway. Credentials are
  // forwarded unchanged to Magpie, never persisted or exposed through bridge APIs.
  const proxyPaths = new Set(["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/models"]);
  const pendingChallenges = new Map(); // host tests and DSH tests cannot erase each other
  let acknowledgedChallenge = "";
  let verifiedPeerAt = 0;
  const verifiedChallenges = new Map();
  let linkTest = null; // Display only: latest explicit test, never continuation authority.
  const linkTestStatus = () => linkTest ? { from: linkTest.from, at: linkTest.at, verifiedAt: linkTest.verifiedAt,
    phase: linkTest.verifiedAt ? "verified" : now() >= linkTest.until ? "expired" : "testing" } : null;
  function echoChallenge(peer, echo) {
    if (typeof echo !== "string") return;
    const pending = pendingChallenges.get(echo);
    if (!pending || pending.until <= now() || !(peer === "dsh-ir-connect" || peer === "dsh-upstream-auto-continue")) return;
    pendingChallenges.delete(echo); acknowledgedChallenge = echo; verifiedAt = now(); verifiedPeerAt = now();
    for (const [id, at] of verifiedChallenges) if (now() - at > 20_000) verifiedChallenges.delete(id);
    if (verifiedChallenges.size >= 64) verifiedChallenges.delete(verifiedChallenges.keys().next().value);
    verifiedChallenges.set(echo, verifiedAt);
    if (linkTest?.challenge === echo) linkTest.verifiedAt = verifiedAt;
  }
  function issueChallenge() {
    for (const [id, item] of pendingChallenges) if (item.until < now()) pendingChallenges.delete(id);
    if (pendingChallenges.size >= 64) pendingChallenges.delete(pendingChallenges.keys().next().value);
    challenge = randomBytes(16).toString("hex"); pendingChallenges.set(challenge, { until: now() + 20_000 });
    return challenge;
  }
  function acceptReceipt(encoded, entry) {
    const r = receipt({ __irBridgeReceipt: encoded });
    if (!r || !entry || r.requestId !== entry.requestId || r.sessionId !== entry.sessionId) return;
    if (entry.receipt?.terminal) return;
    entry.receipt = { ...r, expiresAt: entry.expiresAt };
    entry.receiptAt = now();
    // 回执里的 provider/model 来自 Magpie 的 onProvider：每次真实尝试前的叶模型，
    // 不是请求里的 group/ 别名，也不是路由组名（含子路由组）。
    const groupAlias = typeof entry.askedModel === "string" && entry.askedModel.startsWith("group/") ? entry.askedModel.slice(6) : "";
    if (r.terminal && r.provider && r.model && !r.model.startsWith("group/") && (!groupAlias || r.model !== groupAlias)) {
      actualModels.delete(entry.sessionId);
      actualModels.set(entry.sessionId, {
        sessionId: entry.sessionId, requestId: entry.requestId,
        provider: r.provider, providerName: providerNames.nameOf(r.provider, r.providerName),
        model: r.model, at: now(),
      });
      while (actualModels.size > ACTUAL_MODELS_LIMIT) actualModels.delete(actualModels.keys().next().value);
    }
    // Only a matched, terminal, eligible middleware receipt names the actual model.
    // IO belongs in this Node companion, never in the moejs middleware import graph.
    if (r.terminal && r.eligible) {
      noteUpstream(r);
      entry.persisted = recordAvoid(join(pluginDir, AVOID_FILE), r.provider, r.model, now() + 3_600_000,
        "插件判定上游异常" + (r.source === "message" ? "（错误包装" + (r.status ? " · HTTP " + r.status : "") + "）" : "（回复正文）"));
    }
  }
  // Parse complete SSE JSON events, never arbitrary quoted substrings. This
  // prevents an assistant's text containing receipt-shaped prose from becoming
  // a trusted reply. UTF-8 bytes are preserved by rewriting only the JSON event.
  function stripJSON(bytes, entry) {
    let obj;
    try { obj = JSON.parse(bytes.toString("utf8")); } catch { return bytes; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || obj.__irBridgeReceipt === undefined) return bytes;
    acceptReceipt(obj.__irBridgeReceipt, entry);
    delete obj.__irBridgeReceipt;
    return Buffer.from(JSON.stringify(obj));
  }
  async function visibleCatalog(upstream, headers) {
    try {
      // Use precisely this caller's Magpie identity, not a privileged internal key.
      const response = await fetch(upstream.origin + "/v1/models", { headers, redirect: "error", signal: AbortSignal.timeout(2000) });
      if (!response.ok) { await response.body?.cancel(); return []; }
      const reader = response.body.getReader(), parts = []; let bytes = 0;
      try { while (true) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 2 * 1024 * 1024) return []; parts.push(part.value); } }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (value.has_more || value.next || !Array.isArray(value.data) || value.data.length > 20000 || !value.data.every(m => typeof m?.id === "string" && m.id.length <= 768)) return [];
      return value.data.map(m => m.id);
    } catch { return []; }
  }
  function shapeOf(body, headers, path, sessionId) {
    const known = new Set(["model", "messages", "stream", "stream_options", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "max_tokens", "max_completion_tokens", "presence_penalty", "frequency_penalty", "stop", "seed", "response_format", "user", "logprobs", "top_logprobs"]);
    const plainMessages = Array.isArray(body.messages) && body.messages.every(m => m && typeof m === "object" &&
      (typeof m.content === "string" || m.content == null || Array.isArray(m.content) && m.content.every(c => c?.type === "text")));
    const hasExplicitPin = Object.keys(headers).some(k => /^(x-magpie-account|x-magpie-pin)$/i.test(k));
    const hasRoutingOverrides = path !== "/v1/chat/completions" || Object.keys(body).some(k => !known.has(k)) ||
      Object.keys(headers).some(k => /^x-/i.test(k) && !/^x-stainless-/i.test(k));
    const identity = Object.keys(headers).filter(k => !["content-type", "accept", "accept-encoding", "user-agent"].includes(k)).sort().map(k => [k, headers[k]]);
    return { path, basicChat: plainMessages, hasExplicitPin, hasRoutingOverrides,
      callerBinding: createHash("sha256").update(JSON.stringify([sessionId, identity])).digest("hex") };
  }
  async function proxy(req, res, path) {
    const upstream = new URL(opts.magpieUrl || "http://127.0.0.1:3425");
    if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1") return json(res, 500, { ok: false, error: "upstream_not_loopback" });
    const headers = { ...req.headers };
    for (const name of [TOKEN_HEADER, REQUEST_HEADER, SESSION_HEADER, "x-ir-bridge-resume-id", "host", "connection", "content-length", "transfer-encoding"]) delete headers[name];
    headers["accept-encoding"] = "identity";
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return json(res, 413, { error: { message: "IR bridge request too large" } });
      chunks.push(chunk);
    }
    let body = Buffer.concat(chunks);
    const requestId = String(req.headers[REQUEST_HEADER] || ""), sessionId = String(req.headers[SESSION_HEADER] || "");
    const auth = tokenEqual(String(req.headers[TOKEN_HEADER] || ""), token);
    const resumeId = req.headers["x-ir-bridge-resume-id"];
    if (resumeId !== undefined && !(auth && isRequestId(resumeId) && isRequestId(requestId) && isSessionId(sessionId) && req.method === "POST" && path === "/v1/chat/completions")) return json(res, 409, { error: { message: "IR bridge invalid recovery identity" } });
    let entry = null;
    if (auth && isRequestId(requestId) && isSessionId(sessionId) && req.method === "POST") {
      let parsed;
      try { parsed = JSON.parse(body.toString("utf8")); } catch {}
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.model === "string") {
        sweep();
        // A duplicate attempt id cannot overwrite a prior terminal receipt.
        if (entries.has(requestId)) return json(res, 409, { error: { message: "IR bridge duplicate request id" } });
        entry = add(requestId, sessionId);
        entry.askedModel = parsed.model;
        entry.requestShape = shapeOf(parsed, headers, path, sessionId);
        entry.visibleModels = parsed.model.startsWith("group/") && entry.requestShape.basicChat && !entry.requestShape.hasRoutingOverrides && !entry.requestShape.hasExplicitPin ? await visibleCatalog(upstream, headers) : [];
        if (resumeId) {
          const previous = entries.get(resumeId);
          if (!previous || previous.sessionId !== sessionId || previous.askedModel !== parsed.model ||
              previous.expiresAt <= now() || !previous.deferred?.applied || previous.deferred.until <= now() || !previous.deferred.routedModel || previous.resumed) {
            return json(res, 409, { error: { message: "IR bridge recovery route is not confirmed" } });
          }
          // Reserve before the asynchronous recheck so two concurrent resumes can never both pass.
          previous.resumed = true;
          if (typeof opts.verifyRoute !== "function" || !(await opts.verifyRoute(previous.deferred, { askedModel: previous.askedModel, requestShape: entry.requestShape, visibleModels: entry.visibleModels }))) return json(res, 409, { error: { message: "IR bridge recovery route changed" } });
          parsed.model = previous.deferred.routedModel;
        }
        const metadata = parsed.metadata;
        if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata))) return json(res, 400, { error: { message: "IR bridge invalid metadata" } });
        parsed.metadata = { ...(metadata || {}), __irBridge: { requestId, sessionId } };
        body = Buffer.from(JSON.stringify(parsed));
      }
    }
    if (resumeId !== undefined && !entry) return json(res, 409, { error: { message: "IR bridge invalid recovery payload" } });
    if (res.destroyed) return; // caller left during catalog/revision check
    let done = false, upStream = null;
    const proxied = httpRequest({ hostname: upstream.hostname, port: upstream.port || 80,
      path, method: req.method, headers: { ...headers, "content-length": String(body.length) } }, (up) => {
      upStream = up;
      const outHeaders = { ...up.headers };
      delete outHeaders["content-length"]; delete outHeaders["transfer-encoding"]; delete outHeaders.connection;
      res.writeHead(up.statusCode || 502, outHeaders);
      const sse = String(up.headers["content-type"] || "").includes("text/event-stream");
      let hold = Buffer.alloc(0), responseBytes = 0;
      const maxResponse = 32 * 1024 * 1024;
      const sendEvent = (block) => {
        const text = block.toString("utf8");
        const lines = text.split(/\r?\n/);
        const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (!data || data === "[DONE]") { res.write(block); res.write("\n\n"); return; }
        const before = Buffer.from(data), after = stripJSON(before, entry);
        if (after.equals(before)) { res.write(block); res.write("\n\n"); return; }
        const kept = lines.filter((l) => !l.startsWith("data:"));
        kept.push("data: " + after.toString("utf8"));
        res.write(kept.join("\n") + "\n\n");
      };
      up.on("data", (chunk) => {
        responseBytes += chunk.length;
        if (responseBytes > maxResponse) { proxied.destroy(); up.destroy(); res.destroy(); return; }
        hold = Buffer.concat([hold, chunk]);
        if (!sse) return;
        while (true) {
          const a = hold.indexOf("\n\n"), b = hold.indexOf("\r\n\r\n");
          const split = a < 0 ? b : b < 0 ? a : Math.min(a, b);
          if (split < 0) break;
          const length = split === b ? 4 : 2;
          const event = hold.subarray(0, split);
          hold = hold.subarray(split + length);
          sendEvent(event);
        }
        if (hold.length > 1024 * 1024) { proxied.destroy(); up.destroy(); res.destroy(); }
      });
      up.on("end", () => {
        done = true;
        if (sse) { if (hold.length) sendEvent(hold); }
        else if (hold.length) res.write(stripJSON(hold, entry));
        res.end();
      });
      up.on("error", () => { done = true; res.destroy(); });
    });
    proxied.setTimeout(180_000, () => { proxied.destroy(new Error("upstream_timeout")); upStream?.destroy(); });
    res.on("close", () => { if (!done) { proxied.destroy(); upStream?.destroy(); } });
    proxied.on("error", () => {
      if (done || res.destroyed) return;
      done = true;
      if (!res.headersSent) json(res, 502, { error: { message: "IR bridge upstream unavailable" } });
      else res.destroy();
    });
    proxied.end(body);
  }

  async function handle(req, res) {
    // Only loopback peers, and never a browser page from another site. A page
    // served to the DSH Web GUI is same-site, so origin checks alone are not enough:
    // every mutating API additionally requires the in-memory bearer token.
    const remote = req.socket.remoteAddress || "";
    if (!(remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")) return json(res, 403, { ok: false, error: "loopback_only" });
    if (!allowedOrigin(req.headers.origin)) return json(res, 403, { ok: false, error: "origin_denied" });
    const host = String(req.headers.host || "").replace(/:\d+$/, "");
    if (!isLoopback(host)) return json(res, 403, { ok: false, error: "host_denied" });
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (path.startsWith("/magpie/") || proxyPaths.has(path)) {
      // Discovery, sub-agent and other non-recovery traffic must keep working even
      // when the DSH plugin is disabled. Only a request carrying the loopback
      // secret is allowed to create a nonce or consume a recovery route.
      const relayPath = path.startsWith("/magpie/") ? path.slice("/magpie".length) : path;
      if (!proxyPaths.has(relayPath)) return json(res, 404, { error: { message: "IR bridge does not proxy this path" } });
      lastSeen = now();
      return proxy(req, res, relayPath + url.search);
    }
    if (!tokenEqual(bearer(req.headers.authorization), token)) return json(res, 401, { ok: false, error: "unauthorized" });
    if (path === "/v1/health" && req.method === "GET") {
      void providerNames.refresh();
      return json(res, 200, { ok: true, name: "magpie-ir-bridge", protocol: 1, owner: pluginDir, version: opts.version || "0.9.3",
        connected: peerLastSeen > 0 && now() - peerLastSeen < 15_000, roundtrip: verifiedPeerAt > 0 && now() - verifiedPeerAt < 15_000,
        // proofAt = 最后一次真的拿到对方回显的时间（两边任何一侧发起测试都算）。
        // 灯不能只认 15 秒：DSH 每 4s 心跳一次，任何一次抖动都会让灯闪一下。
        proofAt: verifiedPeerAt, testVerifiedAt: verifiedPeerAt, linkTest: linkTestStatus(),
        verifiedAt, acknowledgedChallenge, verifiedChallenges: [...verifiedChallenges.keys()], challengePending: pendingChallenges.size > 0, peer: lastPeer, lastSeen: peerLastSeen, port,
        upstreamURL: bridgeUpstreamURL, configRevision: revisionOf(await config()), configAck, configAckAt, configSynced: configAck === revisionOf(await config()),
        // 会话 -> 最近一次实际回复模型（供 DIC 显示，按时间倒序、有上限）。
        actualModels: [...actualModels.values()].sort((a, b) => b.at - a.at).slice(0, 64) });
    }
    lastSeen = now();
    if (path === "/v1/config" && req.method === "GET") {
      const value = await config();
      return json(res, 200, { ok: true, config: value, revision: revisionOf(value) });
    }
    if (path === "/v1/provider-name" && req.method === "GET") {
      // 供 DIC 在直连 Magpie 时把 X-Magpie-Provider 的 ID 显示成 Magpie 自己的名字。
      const id = String(url.searchParams.get("provider") || "").slice(0, 100);
      await providerNames.refresh();
      return json(res, 200, { ok: true, provider: id, name: id ? providerNames.nameOf(id) : "" });
    }
    if (path === "/v1/fp/poll" && req.method === "POST") {
      const b = await bodyOf(req);
      if (b.peer !== "dsh-ir-connect") return json(res, 400, { ok: false, error: "unknown_peer" });
      return json(res, 200, fp.poll());
    }
    if (path === "/v1/fp/result" && req.method === "POST") {
      const b = await bodyOf(req, 512 * 1024);
      if (b.peer !== "dsh-ir-connect") return json(res, 400, { ok: false, error: "unknown_peer" });
      return json(res, 200, await fp.result(b));
    }
    if (path === "/v1/fp/catalog" && req.method === "POST") {
      const b = await bodyOf(req, 512 * 1024);
      if (b.peer !== "dsh-ir-connect") return json(res, 400, { ok: false, error: "unknown_peer" });
      fpCatalog = { at: now(), providers: scrubCatalog(b.catalog) };
      return json(res, 200, { ok: true, at: fpCatalog.at });
    }
    if (path === "/v1/fp/catalog" && req.method === "GET") return json(res, 200, { ok: true, ...fpCatalog });
    if (path === "/v1/fp/control" && req.method === "GET") {
      const jobId = String(url.searchParams.get("jobId") || "");
      if (!isRequestId(jobId)) return json(res, 400, { ok: false, error: "invalid_job" });
      return json(res, 200, fp.control(jobId));
    }
    if (path === "/v1/fp/start" && req.method === "POST") return json(res, 200, fp.start(await bodyOf(req)));
    if (path === "/v1/fp/status" && req.method === "GET") return json(res, 200, fp.status(url.searchParams.get("token")));
    if (path === "/v1/fp/cancel" && req.method === "POST") return json(res, 200, fp.cancel((await bodyOf(req)).token));
    if (path === "/v1/fp/retry" && req.method === "POST") return json(res, 200, fp.retry(await bodyOf(req)));
    if (path === "/v1/receipt" && req.method === "GET") {
      const id = String(url.searchParams.get("requestId") || "");
      if (!isRequestId(id)) return json(res, 400, { ok: false, error: "invalid_request_id" });
      sweep(); const e = entries.get(id);
      if (!e) return json(res, 404, { ok: false, error: "unknown_request" });
      return json(res, 200, { ok: true, requestId: id, sessionId: e.sessionId, receipt: e.receipt, deferred: e.deferred });
    }
    if (path === "/v1/defer" && req.method === "POST") {
      const b = await bodyOf(req); const d = deferTarget(b);
      if (!d.ok) return json(res, 400, { ok: false, error: d.error });
      sweep(); const e = entries.get(d.requestId);
      if (!e || e.sessionId !== d.sessionId) return json(res, 409, { ok: false, error: "unregistered_request" });
      if (!e.receipt || e.receipt.provider !== d.provider || e.receipt.model !== d.model || e.receipt.source !== d.source) return json(res, 409, { ok: false, error: "receipt_target_mismatch" });
      if (!e.receipt.eligible || !e.receipt.terminal) return json(res, 409, { ok: false, error: "not_eligible" });
      if (e.persisted) await e.persisted;
      if (e.deferred) return json(res, 200, { ok: true, ...e.deferred, replay: true });
      if (e.deferring) { await e.deferring; return json(res, 200, { ok: true, ...e.deferred, replay: true }); }
      e.deferring = (async () => {
        const result = await opts.defer({ provider: d.provider, model: d.model, requestId: d.requestId, sessionId: d.sessionId,
          source: d.source, askedModel: e.askedModel, requestShape: e.requestShape, visibleModels: e.visibleModels, until: now() + 3_600_000 });
        const applied = result.applied === true && typeof result.revision === "string" && result.revision.length > 0 &&
          result.until > now() && typeof result.routedModel === "string" && result.routedModel.length > 0;
        e.deferred = { applied, requestId: d.requestId, sessionId: d.sessionId, source: d.source, provider: d.provider, model: d.model, revision: result.revision || "",
          until: result.until || 0, routedModel: result.routedModel || "", ordered: result.ordered || [], groupId: result.groupId || "", error: result.error || (applied ? "" : "not_verified"), at: now() };
      })().catch(() => { e.deferred = { applied: false, requestId: d.requestId, sessionId: d.sessionId, provider: d.provider, model: d.model, error: "defer_failed", until: 0, revision: "" }; });
      await e.deferring;
      return json(res, 200, { ok: true, ...e.deferred });
    }
    if ((path === "/v1/heartbeat" || path === "/v1/test") && req.method === "POST") {
      const b = await bodyOf(req);
      if (!(b.peer === "dsh-ir-connect" || b.peer === "dsh-upstream-auto-continue") && !(b.peer === "magpie-ir" && path === "/v1/test")) return json(res, 400, { ok: false, error: "unknown_peer" });
      if (b.peer === "dsh-ir-connect" || b.peer === "dsh-upstream-auto-continue") {
        peerLastSeen = now(); lastPeer = { agent: b.peer, version: String(b.version || "").slice(0, 20), at: peerLastSeen };
        echoChallenge(b.peer, b.echo);
        if (typeof b.configAck === "string" && b.configAck.length >= 8 && b.configAck.length <= 128) {
          const current = revisionOf(await config());
          if (b.configAck === current) { configAck = b.configAck; configAckAt = now(); }
        }
      }
      for (const [id, value] of pendingChallenges) if (value.until <= now()) pendingChallenges.delete(id);
      // A host test does not count as a peer heartbeat. Normal heartbeats carry the
      // oldest outstanding challenge back to DSH; proof requires its exact echo.
      const next = path === "/v1/test" || !pendingChallenges.size ? issueChallenge() : pendingChallenges.keys().next().value;
      if (path === "/v1/test") linkTest = { from: b.peer, at: now(), verifiedAt: 0, challenge: next, until: now() + 20_000 };
      return json(res, 200, { ok: true, at: now(), protocol: 1, challenge: next });
    }
    return json(res, 404, { ok: false, error: "not_found" });
  }

  async function start() {
    server = createServer((req, res) => {
      if (!token) return json(res, 503, { ok: false, error: "starting" });
      handle(req, res).catch((err) => {
        // Never echo request bodies or headers: only a fixed error code.
        try { json(res, err?.status || 500, { ok: false, error: String(err?.message || "error").slice(0, 80) }); } catch {}
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    // Only the listening process may create a token or publish discovery files.
    token = await ensureToken(tokenFile);
    port = server.address().port;
    const info = { v: 1, url: "http://127.0.0.1:" + port, token, pid: process.pid, startedAt: now(), version: opts.version || "0.9.3" };
    const tmp = infoFile + "." + process.pid + ".tmp";
    await writeFile(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
    await rename(tmp, infoFile);
    await writeLiveActivity();
    void providerNames.refresh();
    // 恢复上次没做完的指纹测试：服务重启不等于测试作废。
    const restored = fp.restore();
    if (restored) {
      console.log("IR bridge restored fingerprint job", restored.token);
    }
    return info;
  }
  async function stop() {
    closing = true;
    if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    server = null;
  }
  return { start, stop, get port() { return port; }, get closing() { return closing; }, entries };
}
