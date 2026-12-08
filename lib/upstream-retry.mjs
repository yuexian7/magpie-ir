// 上游异常后的「同一请求重发」改路由。
//
// magpie 的公开 hook 协议里，onEvent/onResponse 只能观察候选循环结束后的回复，
// 不能把这一次已经结束的请求换到另一个模型；能改写模型的时机只有中间件的
// onRequest。上游把 400 这样的错误原文交给 agent 之后，agent 通常会把同一条
// 请求原样再发一遍 —— 这就是还能改道的机会：识别「同样的请求体、同样的路由组
// 又发回来了」，把它显式改到同组另一个没报错的模型上。
//
// 保守原则：只改组请求（group/<id>），只在上游确实报错/正文命中关键词且没有
// 工具调用后改，只在同一请求体重发时改。普通新请求永远不会被改写。
var DEFAULT_WINDOW_MS = 300000;
var SIG_CHARS = 24000;

// 稳定签名：模型 + 请求体正文。只取字符串字段，忽略采样参数、流式开关这类
// 与「同一条用户请求」无关的差异；长度有上限，长对话不必整段散列。
function collectText(x, out, depth) {
  if (x == null || depth > 6 || out.length >= SIG_CHARS) return;
  if (typeof x === "string") { out.push(x); return; }
  if (Array.isArray(x)) {
    for (var i = 0; i < x.length; i++) collectText(x[i], out, depth + 1);
    return;
  }
  if (typeof x !== "object") return;
  // 图片 / 音频等 base64 与签名无关，跳过；只保留角色与文字内容。
  if (typeof x.role === "string") out.push(x.role);
  if (typeof x.type === "string") out.push(x.type);
  collectText(x.content, out, depth + 1);
  collectText(x.text, out, depth + 1);
  collectText(x.input_text, out, depth + 1);
}

function signature(asked, body) {
  var parts = [asked];
  collectText(body.system, parts, 0);
  collectText(body.instructions, parts, 0);
  collectText(body.messages || body.input, parts, 0);
  var text = parts.join(""), hash = 2166136261;
  for (var i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = (hash * 16777619) >>> 0;
  }
  return hash.toString(36) + ":" + text.length;
}

function targetOf(ctx) {
  var state = (ctx && ctx.state) || {};
  var p = state.irProvider || (ctx && ctx.provider) || {};
  var a = state.irAccount || (ctx && ctx.account) || {};
  return {
    provider: String(p.id || p.name || a.provider || ""),
    model: String(p.model || a.model || a.ref || "")
  };
}

function groupKey(asked) {
  var key = String(asked || "");
  if (key.indexOf("magpie/") === 0) key = key.slice(7);
  if (key.slice(-4) === "[1m]") key = key.slice(0, -4);
  if (key.indexOf("group/") !== 0) return "";
  var colon = key.indexOf(":");
  if (colon > 0) key = key.slice(0, colon);
  return key;
}

export function createRetryRouter(config) {
  var cfg = config || {};
  var enabled = cfg.enabled === true;
  var windowMs = Number(cfg.windowMs) > 0 ? Number(cfg.windowMs) : DEFAULT_WINDOW_MS;
  var pools = cfg.pools || {};
  var avoid = cfg.avoid || {};
  var failed = {};       // groupKey -> [{ provider, model, at }]
  var seen = {};         // groupKey -> 最近一次请求的签名
  var lastPrune = 0;

  function prune(now) {
    if (now - lastPrune < 60000) return;
    lastPrune = now;
    for (var k in failed) {
      var kept = [];
      for (var i = 0; i < failed[k].length; i++) if (now - failed[k][i].at < windowMs) kept.push(failed[k][i]);
      if (kept.length) failed[k] = kept; else delete failed[k];
    }
  }

  function remember(ctx, now) {
    var state = (ctx && ctx.state) || {};
    var group = state.irRetryGroup;
    if (!group || state.irRetryNoted) return;
    var target = targetOf(ctx);
    if (!target.provider) return;
    state.irRetryNoted = true;
    var list = failed[group] || (failed[group] = []);
    for (var i = 0; i < list.length; i++) {
      if (list[i].provider === target.provider && list[i].model === target.model) { list[i].at = now; return; }
    }
    list.push({ provider: target.provider, model: target.model, at: now });
  }

  // 上游错误包装：立即记。正文关键词必须等整段回复确认没有工具调用才记。
  function onEvent(ev, ctx) {
    if (!enabled || !ctx || !ctx.state) return undefined;
    if (ctx.state.irErrorHit) remember(ctx, Date.now());
    return undefined;
  }

  function onResponse(reply, ctx) {
    if (!enabled || !ctx || !ctx.state) return undefined;
    if (ctx.state.irErrorHit || (ctx.state.irUpstreamHit && !ctx.state.irToolCall)) remember(ctx, Date.now());
    return undefined;
  }

  function alternative(group, now) {
    var seats = pools[group];
    if (!seats) return "";
    var list = failed[group] || [], ids = Object.keys(seats);
    if (ids.length < 2) return "";
    for (var i = 0; i < ids.length; i++) {
      var pid = ids[i], bad = false;
      for (var j = 0; j < list.length; j++) if (list[j].provider === pid) { bad = true; break; }
      if (bad) continue;
      if (Number(avoid[pid]) > now) continue;
      var seat = seats[pid];
      var model = seat && String(seat.apiId || seat.id || seat.model || "");
      if (!model) continue;
      return pid + "/" + model;
    }
    return "";
  }

  function onRequest(body, ctx) {
    if (!enabled || !body || typeof body !== "object") return undefined;
    var asked = String(body.model || "");
    var group = groupKey(asked);
    if (!group || !pools[group]) return undefined;
    ctx = ctx || {};
    ctx.state = ctx.state || {};
    // 签名里带上组名：同一段对话换一个组请求时不算「重发同一条请求」。
    var sig = signature(group, body);
    ctx.state.irRetrySig = sig;
    ctx.state.irRetryGroup = group;
    var now = Date.now();
    prune(now);
    // 「重发」= 这个组刚才发过一模一样的请求体。签名变了说明用户发了新消息，
    // 即使组里有模型刚报过错，也不擅自换模型。
    var repeat = seen[group] === sig;
    seen[group] = sig;
    // 失败记录有窗口：窗口外的一律丢弃（剪枝定时器有 60 秒合并，不能只靠它）。
    var list = (failed[group] || []).filter(function (f) { return now - f.at < windowMs; });
    if (list.length) failed[group] = list; else delete failed[group];
    if (!repeat || !list.length) return undefined;
    var alt = alternative(group, now);
    if (!alt) return undefined;
    body.model = alt;
    ctx.state.irRerouteAsked = group;
    return body;
  }

  // 同一次请求只改一次：连续重发会不断换一个还没报错的模型，直到组里全部
  // 报过错为止。那时不再改写，交回 magpie 自己的候选循环。
  return { onRequest: onRequest, onEvent: onEvent, onResponse: onResponse };
}

// 事件里的 model 改回 agent 原本问的路由组，避免客户端看到 provider/model。
export function restoreRetryAsked(ev, ctx) {
  if (!ev || !ctx || !ctx.state || !ctx.state.irRerouteAsked) return ev;
  var asked = ctx.state.irRerouteAsked;
  if (ev.message && typeof ev.message === "object" && typeof ev.message.model === "string") ev.message.model = asked;
  if (typeof ev.model === "string") ev.model = asked;
  return ev;
}

export const __internals = { signature, groupKey };
