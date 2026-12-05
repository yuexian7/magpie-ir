// moejs 兼容的响应关键词 / 错误消息检测。无 IO、无正则、无响应改写。
// 公开协议里的 hook 只能观察：onResponse 拿到的是候选循环结束后的最终回复，
// 不能用它重试同一请求；onAccount 的 {skip:true} 只对订阅账号候选有效，
// 而且必须在下一个候选发送前就已经有失败记录。检测到错误时只记录并避让。
var DEFAULT_MESSAGE_STATUSES = [400, 401, 402, 403, 404, 408, 409, 422, 429, 500, 502, 503, 504];
var DEFAULT_MESSAGE_KEYWORDS = [
  "错误", "error", "failed", "不可调用", "密钥无效", "模型不可见", "额度已用完",
  "额度不足", "余额不足", "quota exceeded", "rate limit", "invalid api key",
  "model not found", "upgrade_required", "insufficient balance", "authentication",
  "unauthorized", "forbidden", "api key", "timeout", "timed out", "overloaded",
  "服务不可用", "请求频繁", "调用失败", "生成失败", "网络错误", "上游错误",
  "无效密钥", "token无效", "次数已用完", "超限", "请充值", "billing", "payment required"
];

function textOf(x) {
  if (typeof x === "string") return x;
  if (!x || typeof x !== "object") return "";
  if (Array.isArray(x)) { var out = ""; for (var i = 0; i < x.length; i++) out += textOf(x[i]); return out; }
  return textOf(x.text) || textOf(x.content) || textOf(x.output_text) || textOf(x.delta) || "";
}
export function responseText(reply) {
  if (!reply || typeof reply !== "object") return "";
  var out = "", i, j, c, parts;
  if (reply.choices) for (i = 0; i < reply.choices.length; i++) out += textOf(reply.choices[i].message) + textOf(reply.choices[i].delta);
  if (reply.content) out += textOf(reply.content);
  if (reply.output) for (i = 0; i < reply.output.length; i++) out += textOf(reply.output[i]);
  if (reply.candidates) for (i = 0; i < reply.candidates.length; i++) {
    c = reply.candidates[i]; parts = c.content && c.content.parts;
    if (parts) for (j = 0; j < parts.length; j++) out += textOf(parts[j]);
  }
  if (reply.delta) out += textOf(reply.delta);
  if (reply.type === "output_text.delta" || reply.type === "content_block_delta") out += textOf(reply);
  return out;
}
export function findKeyword(text, keywords) {
  var s = String(text || "").toLowerCase(), best = "";
  for (var i = 0; i < keywords.length; i++) {
    var k = keywords[i];
    if (k && s.indexOf(k) >= 0 && k.length > best.length) best = k;
  }
  return best;
}
function statusInList(value, list) {
  if (value === null || value === undefined || value === "") return false;
  var n = Number(value);
  if (!isFinite(n)) return false;
  n = Math.floor(n);
  for (var i = 0; i < list.length; i++) if (list[i] === n) return true;
  return false;
}
function normalizeStatuses(raw) {
  var out = [], i, n;
  if (!Array.isArray(raw)) raw = DEFAULT_MESSAGE_STATUSES;
  for (i = 0; i < raw.length; i++) {
    n = Number(raw[i]);
    if (!isFinite(n)) continue;
    n = Math.floor(n);
    if (out.indexOf(n) < 0) out.push(n);
  }
  return out;
}
// 只抽错误包装里的文字；绝不读 choices[0].message.content 这类正常助手正文。
function flattenErrorValue(x) {
  if (typeof x === "string") return x;
  if (!x || typeof x !== "object") return "";
  if (Array.isArray(x)) {
    var out = "", i;
    for (i = 0; i < x.length; i++) out += " " + flattenErrorValue(x[i]);
    return out;
  }
  var s = "";
  if (x.message != null) s += " " + flattenErrorValue(x.message);
  if (x.error != null) s += " " + flattenErrorValue(x.error);
  if (x.detail != null) s += " " + flattenErrorValue(x.detail);
  if (x.reason != null) s += " " + flattenErrorValue(x.reason);
  if (x.description != null) s += " " + flattenErrorValue(x.description);
  if (x.code != null) s += " " + flattenErrorValue(x.code);
  if (x.type != null) s += " " + flattenErrorValue(x.type);
  if (x.text != null) s += " " + flattenErrorValue(x.text);
  return s;
}
function hasAssistantContent(x) {
  if (!x || typeof x !== "object") return false;
  var i, c;
  if (Array.isArray(x.choices)) for (i = 0; i < x.choices.length; i++) {
    c = x.choices[i];
    if (!c || typeof c !== "object") continue;
    if (c.message && typeof c.message === "object" && (c.message.content != null || c.message.tool_calls || c.message.function_call)) return true;
    if (c.delta && typeof c.delta === "object" && (c.delta.content != null || c.delta.tool_calls || c.delta.function_call)) return true;
    if (typeof c.text === "string" && c.text) return true;
  }
  if (x.content != null || x.output_text != null || x.output != null || x.candidates != null || x.delta != null) return true;
  return false;
}
function looksLikeErrorEnvelope(x, statuses) {
  if (!x || typeof x !== "object") return false;
  var list = statuses || DEFAULT_MESSAGE_STATUSES;
  if (x.error) return true;
  if (x.detail) return true;
  var tag = String(x.type != null ? x.type : (x.event != null ? x.event : "")).toLowerCase();
  if (tag.indexOf("error") >= 0 || tag.indexOf("fail") >= 0) return true;
  if (statusInList(x.status, list) || statusInList(x.statusCode, list)) return true;
  if (x.code != null && x.message != null) return true;
  if (x.message != null && !hasAssistantContent(x)) return true;
  return false;
}
// 对外可单独测：只返回错误包装里的文本，正常正文返回空串。
export function errorText(reply) {
  if (!reply || typeof reply !== "object") return "";
  var out = "", c0;
  if (reply.error) out += " " + flattenErrorValue(reply.error);
  if (reply.detail) out += " " + flattenErrorValue(reply.detail);
  if (looksLikeErrorEnvelope(reply)) {
    if (reply.message != null) out += " " + flattenErrorValue(reply.message);
    if (reply.reason != null) out += " " + flattenErrorValue(reply.reason);
    if (reply.code != null) out += " " + flattenErrorValue(reply.code);
    if (Array.isArray(reply.choices) && reply.choices.length) {
      c0 = reply.choices[0];
      if (c0 && c0.delta && c0.delta.content != null) out += " " + flattenErrorValue(c0.delta.content);
    }
  }
  return out.trim();
}
function errorReason(reply, status, statuses, keywords) {
  var list = statuses || DEFAULT_MESSAGE_STATUSES;
  var pats = keywords || DEFAULT_MESSAGE_KEYWORDS;
  if (statusInList(status, list)) return "status:" + String(status);
  if (!reply || typeof reply !== "object") return "";
  if (statusInList(reply.status, list)) return "status:" + String(reply.status);
  if (statusInList(reply.statusCode, list)) return "status:" + String(reply.statusCode);
  if (!looksLikeErrorEnvelope(reply, list)) return "";
  var txt = errorText(reply);
  if (!txt) return "error";
  return findKeyword(txt, pats) || "error";
}
export function isErrorReply(reply, status) {
  return !!errorReason(reply, status, DEFAULT_MESSAGE_STATUSES, DEFAULT_MESSAGE_KEYWORDS);
}
// 回复里是否带了任何工具调用：命中关键词后只有在「完全没有工具调用」时
// 才把该模型排到队尾，避免把正常的工具回合误判成上游异常。
export function hasToolCalls(reply) {
  if (!reply || typeof reply !== "object") return false;
  var i, j, c, msg, parts;
  if (Array.isArray(reply.choices)) for (i = 0; i < reply.choices.length; i++) {
    msg = reply.choices[i] && (reply.choices[i].message || reply.choices[i].delta);
    if (msg && ((Array.isArray(msg.tool_calls) && msg.tool_calls.length) || (Array.isArray(msg.function_calls) && msg.function_calls.length))) return true;
    if (msg && msg.function_call) return true;
    if (reply.choices[i] && (reply.choices[i].finish_reason === "tool_calls" || reply.choices[i].finish_reason === "function_call")) return true;
  }
  if (reply.stop_reason === "tool_use" || reply.stop_reason === "tool_calls") return true;
  if (Array.isArray(reply.output)) for (i = 0; i < reply.output.length; i++) {
    c = reply.output[i];
    if (c && (c.type === "function_call" || c.type === "tool_call" || c.type === "tool_use")) return true;
    if (c && c.tool_calls && c.tool_calls.length) return true;
  }
  if (Array.isArray(reply.content)) for (i = 0; i < reply.content.length; i++) {
    c = reply.content[i];
    if (c && (c.type === "tool_use" || c.type === "tool_call" || c.type === "function_call")) return true;
  }
  if (Array.isArray(reply.candidates)) for (i = 0; i < reply.candidates.length; i++) {
    parts = reply.candidates[i] && reply.candidates[i].content && reply.candidates[i].content.parts;
    if (Array.isArray(parts)) for (j = 0; j < parts.length; j++) {
      if (parts[j] && (parts[j].functionCall || parts[j].function_call || parts[j].toolUse)) return true;
    }
  }
  return false;
}
function targetInfo(ctx) {
  var state = ctx && ctx.state ? ctx.state : null;
  var p = (state && state.irProvider) || (ctx && ctx.provider) || {};
  var a = (state && state.irAccount) || (ctx && ctx.account) || {};
  return {
    provider: String(p.id || p.name || a.provider || ""),
    model: String(p.model || a.model || ""),
    ref: String(a.ref || ""),
    name: String(a.name || ""),
    kind: String(a.kind || "")
  };
}
function sameTarget(a, b) {
  var sameP = !!(a.provider && b.provider && a.provider === b.provider);
  var sameM = !!(a.model && b.model && a.model === b.model);
  var sameRef = !!(a.ref && b.ref && a.ref === b.ref);
  if (sameP && sameM) return true;
  // ref 是按账号算的稳定标识；模型不同就不跳过，避免误伤同账号的其它模型。
  if (sameRef && (sameM || !a.model || !b.model)) return true;
  return false;
}
function targetKey(t) {
  return String(t.provider || "") + "|" + String(t.model || "") + "|" + String(t.ref || "");
}
function recordFailure(ctx, reason, source) {
  if (!ctx) return;
  ctx.state = ctx.state || {};
  var failures = ctx.state.irFailures;
  if (!Array.isArray(failures)) failures = ctx.state.irFailures = [];
  var t = targetInfo(ctx);
  for (var i = 0; i < failures.length; i++) {
    if (failures[i].reason === reason && sameTarget(failures[i], t)) return;
  }
  failures.push({
    provider: t.provider, model: t.model, ref: t.ref, name: t.name, kind: t.kind,
    reason: String(reason || ""), source: String(source || "")
  });
}
function notifyHit(ctx, reason, source, hooks) {
  if (!reason) return;
  recordFailure(ctx, reason, source);
  if (!hooks || typeof hooks.onHit !== "function") return;
  ctx.state = ctx.state || {};
  var seen = ctx.state.irNotified;
  if (!Array.isArray(seen)) seen = ctx.state.irNotified = [];
  var t = targetInfo(ctx);
  var key = targetKey(t) + "|" + String(reason);
  if (seen.indexOf(key) >= 0) return;
  seen.push(key);
  try { hooks.onHit(t.provider, t.model, String(reason)); } catch (e) {}
}
// magpie 在每次订阅账号候选发送前调用。只认本次请求 ctx.state 里的失败记录，
// 不会跨请求生效；{skip:true} 是公开协议里唯一的同请求改道方式。
export function onAccount(account, ctx) {
  if (!account || typeof account !== "object") return undefined;
  var state = ctx && ctx.state;
  if (!state || !Array.isArray(state.irFailures)) return undefined;
  var cur = {
    provider: String(account.provider || ""),
    model: String(account.model || ""),
    ref: String(account.ref || ""),
    name: String(account.name || ""),
    kind: String(account.kind || "")
  };
  for (var i = 0; i < state.irFailures.length; i++) {
    if (sameTarget(cur, state.irFailures[i])) return { skip: true };
  }
  return undefined;
}
export function makeGuard(config, hooks) {
  var enabled = !!(config && config.enabled);
  // content 段继续用 enabled/keywords/limit；message 段独立开关。
  // 老配置没有 messageEnabled 时沿用 enabled，避免已开关键词的用户丢掉新保护。
  var messageEnabled = config && config.messageEnabled !== undefined ? !!config.messageEnabled : enabled;
  var messageStatuses = normalizeStatuses(config && Array.isArray(config.messageStatuses) ? config.messageStatuses : DEFAULT_MESSAGE_STATUSES);
  var keywords = [], limit = Number(config && config.limit);
  if (!isFinite(limit) || limit < 1) limit = 100;
  limit = Math.min(10000, Math.floor(limit));
  var raw = config && Array.isArray(config.keywords) ? config.keywords : [];
  for (var i = 0; i < raw.length; i++) {
    var k = String(raw[i] || "").trim().toLowerCase();
    if (k && keywords.indexOf(k) < 0) keywords.push(k);
  }
  var messageKeywords = [], j;
  for (i = 0; i < DEFAULT_MESSAGE_KEYWORDS.length; i++) messageKeywords.push(DEFAULT_MESSAGE_KEYWORDS[i]);
  // 用户以前只能把关键词加在内容段；这些词同样应该能匹配错误包装，
  // 否则「HTTP 400」这类只出现在 error.message 里的词永远不会生效。
  for (i = 0; i < keywords.length; i++) if (messageKeywords.indexOf(keywords[i]) < 0) messageKeywords.push(keywords[i]);
  raw = config && Array.isArray(config.messageKeywords) ? config.messageKeywords : [];
  for (i = 0; i < raw.length; i++) {
    k = String(raw[i] || "").trim().toLowerCase();
    if (k && messageKeywords.indexOf(k) < 0) messageKeywords.push(k);
  }
  var longest = 1;
  for (i = 0; i < keywords.length; i++) longest = Math.max(longest, keywords[i].length);
  var charLimit = limit * 4 + longest;
  function report(ctx, keyword) {
    if (!keyword || ctx.state.irUpstreamHit) return;
    ctx.state.irUpstreamHit = keyword;
    var p = ctx.state.irProvider || {};
    // 不记录正文，避免把用户内容写入日志。
    console.log("IR upstream body keyword", p.id || "", p.model || "", keyword);
  }
  function ensure(ctx) {
    if (!ctx) return false;
    ctx.state = ctx.state || {};
    if (!ctx.state.irProvider && ctx.provider) ctx.state.irProvider = ctx.provider;
    if (!ctx.state.irAccount && ctx.account) ctx.state.irAccount = ctx.account;
    return true;
  }
  function onProvider(body, ctx) {
    if (!ctx) return undefined;
    ctx.state = ctx.state || {};
    ctx.state.irProvider = ctx.provider || {};
    ctx.state.irAccount = ctx.account || {};
    return undefined;
  }
  function onEvent(ev, ctx) {
    if (!ensure(ctx)) return undefined;
    if (hasToolCalls(ev)) ctx.state.irToolCall = true;
    if (messageEnabled) {
      // 错误事件立即生效：SSE 没有 onResponse，不能等到流结束才记失败。
      var err = errorReason(ev, ctx.status, messageStatuses, messageKeywords);
      if (err) {
        if (!ctx.state.irErrorHit) ctx.state.irErrorHit = err;
        notifyHit(ctx, err, "message-event", hooks);
        return undefined;
      }
    }
    if (!enabled || !keywords.length) return undefined;
    if (ctx.state.irUpstreamHit) return undefined;
    var tail = ctx.state.irTail || "", used = ctx.state.irChars || 0;
    var text = responseText(ev);
    if (!text || used >= charLimit) return undefined;
    var room = charLimit - used;
    text = text.slice(0, room);
    ctx.state.irChars = used + text.length;
    var combined = tail + text, hit = findKeyword(combined, keywords);
    ctx.state.irTail = combined.slice(Math.max(0, combined.length - longest + 1));
    report(ctx, hit);
    return undefined;
  }
  function onResponse(reply, ctx) {
    if (!ensure(ctx)) return undefined;
    if (hasToolCalls(reply)) ctx.state.irToolCall = true;
    if (messageEnabled) {
      var err = errorReason(reply, ctx.status, messageStatuses, messageKeywords);
      if (err) {
        if (!ctx.state.irErrorHit) ctx.state.irErrorHit = err;
        notifyHit(ctx, err, "message-response", hooks);
        return undefined;
      }
    }
    if (!enabled || !keywords.length) return undefined;
    if (!ctx.state.irUpstreamHit) report(ctx, findKeyword(responseText(reply).slice(0, charLimit), keywords));
    // 命中关键词且整段回复没有任何工具调用：通知上层把这个模型排到队尾。
    if (ctx.state.irUpstreamHit && !ctx.state.irToolCall) notifyHit(ctx, ctx.state.irUpstreamHit, "content-keyword", hooks);
    return undefined;
  }
  return { onProvider: onProvider, onEvent: onEvent, onResponse: onResponse, onAccount: onAccount };
}
