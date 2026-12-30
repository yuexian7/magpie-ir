// Local-only IR <-> DSH bridge contract. Pure functions, no network or file IO.
// The shared secret never appears in a page, receipt, URL or log.
import { DEFAULT_MESSAGE_KEYWORDS } from "./upstream-guard.mjs";
// 与 lib/upstream-guard.mjs 保持一致：magpie 会自己换候选的状态不在里面。
const DEFAULT_STATUSES = [400, 401, 402, 403, 404, 406, 409, 422];
export const PROTOCOL = 1;
export const DEFAULT_PORT = 34679;
export const MAX_BODY = 64 * 1024;
export const TOKEN_HEADER = "x-ir-bridge-token";
export const REQUEST_HEADER = "x-ir-bridge-request-id";
export const SESSION_HEADER = "x-ir-bridge-session-id";
export const RECEIPT_KEY = "__irBridgeReceipt";
export const MARKER_KEY = "__irBridge";
const ID = /^[a-f0-9]{32}$/i;
const SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN = /^[a-f0-9]{64}$/;
export const isRequestId = (v) => typeof v === "string" && ID.test(v);
export const isSessionId = (v) => typeof v === "string" && SESSION.test(v);
export const isToken = (v) => typeof v === "string" && TOKEN.test(v);
export const isLoopback = (host) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
// The two protocol peers are host processes, never browser pages or sandbox frames.
export const allowedOrigin = (origin) => origin === undefined || origin === "";
function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}
// Config is assembled from the two independent settings cards; there is no parent switch.
export function publicConfig(settings, keywords) {
  const s = settings || {};
  return {
    protocol: PROTOCOL,
    upstreamMessage: { enabled: s.messageGuard === true,
      statuses: Array.isArray(s.messageStatuses) ? s.messageStatuses.map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n <= 599).slice(0, 64) : DEFAULT_STATUSES.slice(),
      keywords: DEFAULT_MESSAGE_KEYWORDS.concat(Array.isArray(s.messageKeywords) ? s.messageKeywords.filter((x) => typeof x === "string").slice(0, 64) : []) },
    upstreamContent: { enabled: s.upstreamGuard === true,
      limit: Number.isFinite(Number(s.upstreamLimit)) && Number(s.upstreamLimit) > 0 ? Math.min(10000, Math.floor(Number(s.upstreamLimit))) : 100,
      keywords: Array.isArray(s.upstreamKeywords) ? s.upstreamKeywords.filter((x) => typeof x === "string").slice(0, 128) : ["API不可调用"] },
    // The DSH side may only match text this plugin itself also treats as terminal.
    terminalKeywords: Array.isArray(keywords) ? keywords.filter((x) => typeof x === "string").slice(0, 128) : [],
  };
}
export function decodeReceipt(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,4096}$/.test(value)) return null;
  try { return JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { return null; }
}
export function receipt(body) {
  const raw = body && typeof body === "object" ? (body[RECEIPT_KEY] !== undefined ? decodeReceipt(body[RECEIPT_KEY]) : null) : null;
  if (!raw || typeof raw !== "object" || raw.requestId === undefined) return null;
  if (!isRequestId(raw.requestId) || !isSessionId(raw.sessionId)) return null;
  if (typeof raw.provider !== "string" || raw.provider.length > 200 || typeof raw.model !== "string" || raw.model.length > 200) return null;
  const { provider, model } = raw;
  if (!provider || !model) return null;
  const source = raw.source === "message" ? "message" : raw.source === "content" ? "content" : "";
  return {
    requestId: raw.requestId, sessionId: raw.sessionId, terminal: raw.terminal === true,
    provider, providerName: boundedText(raw.providerName, 100), model, source, reason: boundedText(raw.reason, 200),
    status: Number(raw.status) || 0, eligible: raw.eligible === true && !!source,
  };
}
// A defer must be an explicit, terminal, attributable upstream error. A normal
// assistant turn with no error (including a 200 with an ordinary finish reason)
// is never evidence that a model is broken.
export function deferTarget(input) {
  if (!input || typeof input !== "object") return { ok: false, error: "invalid_body" };
  if (!isRequestId(input.requestId) || !isSessionId(input.sessionId)) return { ok: false, error: "invalid_identity" };
  const provider = boundedText(input.provider, 200), model = boundedText(input.model, 200);
  if (!provider || !model) return { ok: false, error: "invalid_target" };
  const source = input.source === "message" ? "message" : input.source === "content" ? "content" : "";
  if (!source) return { ok: false, error: "not_an_upstream_error" };
  return { ok: true, requestId: input.requestId, sessionId: input.sessionId, provider, model, source,
    reason: boundedText(input.reason, 200), status: Number(input.status) || 0 };
}
export function bearer(header) {
  const m = /^Bearer ([a-f0-9]{64})$/i.exec(String(header || ""));
  return m ? m[1] : "";
}
