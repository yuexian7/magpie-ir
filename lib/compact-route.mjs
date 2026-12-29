// magpie 的上下文压缩识别：只在中间件里用，不读文件、不写回复。
// magpie 自己按「系统提示词开头 / 最后一条用户消息的文本段开头」判断压缩，
// 这里的字符串和 compacting.go 保持一致；Codex 的 compaction_trigger 是协议
// 里的显式标记，/responses/compact 是显式路径。宁可漏认，也不要误认：
// 普通对话只要命中一次就会改到压缩模型上，代价比漏一次大。
var COMPACT_LEAD = 2048;
var COMPACT_SYSTEMS = [
  "You are a helpful AI assistant tasked with summarizing conversations.",
  "You are a context summarization agent.",
  "You are a context summarization assistant.",
  "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>",
  "You are the component that summarizes a conversation when its context window is about to overflow.",
  "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.",
  "You are a helpful assistant that compacts conversation context.",
  "You are compacting a long conversation so it can continue WITHOUT losing context.",
  "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context."
];
var COMPACT_ASKS = [
  { ask: "Your task is to create a detailed summary of the conversation so far", opens: "" },
  { ask: "You are performing a CONTEXT CHECKPOINT COMPACTION.", opens: "" },
  { ask: "You are now given a task to compact this conversation context", opens: "" },
  { ask: "END OF CONVERSATION TO COMPACT.", opens: "Compact this conversation into a context summary:" },
  { ask: "Merge the previous summary with the new conversation.", opens: "" },
  { ask: "Here is the full conversation to compact.", opens: "" },
  { ask: "You are now acting as a compaction engine for this AI coding assistant.", opens: "" }
];

function textOf(x) {
  if (typeof x === "string") return x;
  if (!x || typeof x !== "object") return "";
  if (Array.isArray(x)) {
    var out = "";
    for (var i = 0; i < x.length; i++) out += textOf(x[i]);
    return out;
  }
  if (typeof x.text === "string") return x.text;
  if (typeof x.input_text === "string") return x.input_text;
  if (typeof x.output_text === "string") return x.output_text;
  if (typeof x.content === "string") return x.content;
  if (Array.isArray(x.content)) return textOf(x.content);
  return "";
}

function partTexts(content) {
  var out = [], i, t;
  if (typeof content === "string") { if (content) out.push(content); return out; }
  if (!Array.isArray(content)) return out;
  for (i = 0; i < content.length; i++) {
    var part = content[i];
    // magpie 只看 Text 段；tool_result / image 等块里即使出现提示词也不算。
    if (part && typeof part === "object" && part.type &&
        part.type !== "text" && part.type !== "input_text" && part.type !== "output_text") continue;
    t = textOf(part);
    if (t) out.push(t);
  }
  return out;
}

function systemText(body) {
  var out = [], i, item, role;
  if (typeof body.system === "string") out.push(body.system);
  else if (Array.isArray(body.system)) out.push(textOf(body.system));
  if (typeof body.instructions === "string") out.push(body.instructions);
  else if (Array.isArray(body.instructions)) out.push(textOf(body.instructions));
  if (Array.isArray(body.messages)) {
    for (i = 0; i < body.messages.length; i++) {
      item = body.messages[i];
      role = item && item.role;
      if (role === "system" || role === "developer") out.push(textOf(item.content));
    }
  }
  if (Array.isArray(body.input)) {
    for (i = 0; i < body.input.length; i++) {
      item = body.input[i];
      role = item && item.role;
      if (role === "system" || role === "developer") out.push(textOf(item.content));
    }
  }
  return out.join("\n");
}

function lastUserParts(body) {
  var arr = Array.isArray(body.messages) ? body.messages : (Array.isArray(body.input) ? body.input : []);
  for (var i = arr.length - 1; i >= 0; i--) {
    var item = arr[i];
    if (!item || item.role !== "user") continue;
    return partTexts(item.content);
  }
  return [];
}

function ltrim(s) {
  var i = 0;
  while (i < s.length && (s.charAt(i) === " " || s.charAt(i) === "\t" || s.charAt(i) === "\r" || s.charAt(i) === "\n")) i++;
  return s.slice(i);
}

function leads(text, p) {
  // 提示词只可能在开头 2048 字节内；先截断再找，避免每次请求扫完整段长文本。
  var head = text.length > COMPACT_LEAD + p.length + 1 ? text.slice(0, COMPACT_LEAD + p.length + 1) : text;
  var i = head.indexOf(p);
  return i >= 0 && i <= COMPACT_LEAD;
}

function hasTrigger(body) {
  var arr = Array.isArray(body && body.input) ? body.input : (Array.isArray(body && body.messages) ? body.messages : []);
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && arr[i].type === "compaction_trigger") return true;
  }
  return false;
}

function pathIsCompact(ctx) {
  var p = ctx && typeof ctx.path === "string" ? ctx.path : "";
  if (!p) return false;
  var cut = p.indexOf("?");
  if (cut >= 0) p = p.slice(0, cut);
  return p.slice(-8) === "/compact";
}

export function isCompaction(body, ctx) {
  if (!body || typeof body !== "object") return false;
  if (pathIsCompact(ctx) || hasTrigger(body)) return true;
  var sys = systemText(body);
  for (var i = 0; i < COMPACT_SYSTEMS.length; i++) {
    if (leads(sys, COMPACT_SYSTEMS[i])) return true;
  }
  var parts = lastUserParts(body);
  for (i = 0; i < parts.length; i++) {
    for (var j = 0; j < COMPACT_ASKS.length; j++) {
      var a = COMPACT_ASKS[j];
      if (a.opens ? ltrim(parts[i]).indexOf(a.opens) === 0 && parts[i].indexOf(a.ask) >= 0 : leads(parts[i], a.ask)) return true;
    }
  }
  return false;
}

// 路由组自己有没有「压缩时优先某个具体模型」的规则。
// 意图规则（intent）只在普通轮次由分类器判定，压缩请求不会命中；暂停规则
// 和只指向另一个路由组（group/<id>）的 compact 规则也没有直接选定模型，
// 它们都不能阻止插件把压缩请求交给 IR 压缩组。
export function hasCompactModelRule(group) {
  if (!group || !Array.isArray(group.rules)) return false;
  return group.rules.some(function (r) {
    if (!r || r.compact !== true || r.pause === true || r.after != null) return false;
    if (typeof r.intent === "string" && r.intent.trim()) return false;
    var targets = [r.use].concat(Array.isArray(r.more) ? r.more : []);
    return targets.some(function (t) {
      return typeof t === "string" && t.trim() !== "" && t.indexOf("group/") !== 0;
    });
  });
}

// 返回要改写的目标路由组（"group/<id>"），空串表示不动这次请求。
// 路由组自己为压缩指定了具体模型时优先；只有其它意图规则、或 compact
// 规则只指向别的路由组时，插件仍接管。原请求是 provider/model 时本来就
// 不经过组规则，可以接管。
export function compactTarget(body, ctx, cfg) {
  if (!cfg || !cfg.enabled || !cfg.group) return "";
  if (!isCompaction(body, ctx)) return "";
  var asked = String(body.model || "");
  if (asked.indexOf("magpie/") === 0) asked = asked.slice(7);
  if (asked.slice(-4) === "[1m]") asked = asked.slice(0, -4);
  var gid = "";
  if (asked.indexOf("group/") === 0) gid = asked.slice(6);
  else if (asked.indexOf("/") < 0 && cfg.groups) {
    gid = cfg.groups[asked] || cfg.groups[asked.toLowerCase()] || "";
  }
  // group/<id>:high 的推理档后缀不属于组 id；不剥掉会把组级规则误判成没有。
  var colon = gid.indexOf(":");
  if (colon > 0) gid = gid.slice(0, colon);
  if (gid && (gid === cfg.group || (cfg.groupRules && cfg.groupRules.indexOf(gid) >= 0))) return "";
  return "group/" + cfg.group;
}

// 回复事件里的 model 改回 agent 问的那个，别让客户端看到 group/<id>。
export function restoreAskedModel(ev, ctx) {
  if (!ev || !ctx || !ctx.state || !ctx.state.irCompactAsked) return ev;
  var asked = ctx.state.irCompactAsked;
  if (ev.message && typeof ev.message === "object") ev.message.model = asked;
  if (typeof ev.model === "string") ev.model = asked;
  return ev;
}
