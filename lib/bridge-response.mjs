// Per-request receipt kernel for the local IR bridge. Conservative ES6 for moejs.
// The marker is removed before any upstream sees it. No IO and no shared request state.
// The receipt travels as a flat base64url string so the loopback proxy can strip it
// from JSON and SSE byte streams without parsing nested braces.
import { makeGuard, hasToolCalls } from "./upstream-guard.mjs";
function validRequest(value) { return typeof value === "string" && /^[a-f0-9]{32}$/i.test(value); }
function validSession(value) { return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value); }
function terminal(event) {
  if (!event || typeof event !== "object") return false;
  var t = String(event.type || "");
  if (t === "response.completed" || t === "response.failed" || t === "response.incomplete" || t === "message_stop") return true;
  var choices = event.choices || [];
  for (var i = 0; i < choices.length; i++) if (choices[i] && choices[i].finish_reason) return true;
  var candidates = event.candidates || [];
  for (i = 0; i < candidates.length; i++) if (candidates[i] && candidates[i].finishReason) return true;
  return t === "error" || !!event.error;
}
// moejs has no Buffer/atob. A small, dependency-free base64url encoder is enough
// for ASCII JSON: every field is an id, provider/model name, keyword or number.
function encode(text) {
  // Escape UTF-16 into ASCII JSON before encoding (provider IDs and keywords can
  // be Unicode). The old charCode byte encoder corrupted Chinese receipts.
  text = text.replace(/[\u007f-\uffff]/g, function (c) { return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4); });
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", out = "", i, c;
  for (i = 0; i < text.length; i += 3) {
    var a = text.charCodeAt(i), b = text.charCodeAt(i + 1), d = text.charCodeAt(i + 2);
    var n = (a << 16) | ((isNaN(b) ? 0 : b) << 8) | (isNaN(d) ? 0 : d);
    out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63);
    out += isNaN(b) ? "=" : chars.charAt((n >> 6) & 63);
    out += isNaN(d) ? "=" : chars.charAt(n & 63);
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function createBridgeResponse(config, hooks) {
  var guard = makeGuard(config || {}, hooks || {});
  function onRequest(body, ctx) {
    if (!body || !ctx) return undefined;
    var marker = body.metadata && body.metadata.__irBridge;
    if (!marker || !validRequest(marker.requestId) || !validSession(marker.sessionId)) return undefined;
    ctx.state = ctx.state || {};
    ctx.state.irBridge = { requestId: marker.requestId, sessionId: marker.sessionId };
    delete body.metadata.__irBridge;
    if (!Object.keys(body.metadata).length) delete body.metadata;
    return body;
  }
  function onProvider(body, ctx) {
    if (!ctx || !ctx.state || !ctx.state.irBridge) return undefined;
    // A subsequent candidate must not inherit the previous candidate's errors/tools/text.
    delete ctx.state.irErrorHit; delete ctx.state.irUpstreamHit; delete ctx.state.irToolCall;
    delete ctx.state.irChars; delete ctx.state.irTail; delete ctx.state.irNotified;
    delete ctx.state.irBridgeReceipted;
    ctx.state.irBridgeTarget = ctx.provider || {};
    guard.onProvider(body, ctx);
    return undefined;
  }
  function stamp(reply, ctx) {
    var state = ctx && ctx.state, marker = state && state.irBridge;
    if (!marker || !reply || typeof reply !== "object" || state.irBridgeReceipted) return undefined;
    var p = state.irBridgeTarget || {};
    if (!p.id || !p.model) return undefined; // Never guess a group model or provider.
    var source = state.irErrorHit ? "message" : state.irUpstreamHit && !state.irToolCall ? "content" : "";
    state.irBridgeReceipted = true;
    reply.__irBridgeReceipt = encode(JSON.stringify({ requestId: marker.requestId, sessionId: marker.sessionId,
      terminal: true, provider: String(p.id), providerName: String(p.name || ""), model: String(p.model), source: source,
      reason: String(state.irErrorHit || (source ? state.irUpstreamHit : "") || ""),
      status: Number(ctx.status) || 200, eligible: !!source && !state.irToolCall }));
    return reply;
  }
  function onEvent(ev, ctx) {
    if (!ctx || !ctx.state || !ctx.state.irBridge) return undefined;
    guard.onEvent(ev, ctx);
    if (hasToolCalls(ev)) ctx.state.irToolCall = true;
    if (terminal(ev)) { guard.onResponse(ev, ctx); return stamp(ev, ctx); }
    return undefined;
  }
  function onResponse(reply, ctx) {
    if (!ctx || !ctx.state || !ctx.state.irBridge) return undefined;
    guard.onResponse(reply, ctx);
    return stamp(reply, ctx);
  }
  return { onRequest: onRequest, onProvider: onProvider, onEvent: onEvent, onResponse: onResponse };
}
