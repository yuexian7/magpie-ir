// 四项功能「最近观察记录」的归档扫描器（纯 Node ESM，无第三方依赖，无网络）。
//
// request-archive 存的是中间件处理之后的请求体，可观察压缩组改道等结果，
// 但没有改写前后的对照或候选排序快照，不能据此证明每项功能执行过。
// 调用限制只用宿主提供的当前配置名单匹配历史请求，不声称历史实际顺序。
//
// 归档格式见 magpie 的 gateway_archive.go：{ id, call:{provider,model,status,time,...},
// request:{body:string,...}, response:{status,body:string,...} }，body 是字符串
// （request 是 JSON 文本，response 可能是 SSE 流），本模块两种形态都兼容。
//
// 事件形如 { feature, at, provider, model, kind, detail, ref }：
//   at   为 epoch 毫秒（与页面 fmtTime、日志 readOps 的口径一致）；
//   ref  为归档 id "YYYY-MM-DD/HHMMSS-xxxx"，方便回查原始归档；
//   kind：upstream 为 "message" / "content"；chatLimit 为 "configured-match"；
//   detail 只写结论，绝不写回复原文，避免把用户内容扩散到状态文件和页面上。
//
// 设计红线：整体绝不抛异常，绝不读归档目录以外的任何配置，绝不修改归档文件。

import { readdir, readFile, stat, mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { join, dirname } from "node:path";

export const ACTIVITY_FEATURES = ["chatLimit", "compress", "upstream", "image"];

// 超过 4 MB 的归档不读进内存：归档里可能塞着整段大上下文，扫历史记录不该把宿主内存吃光。
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CAP = 40;
const MAX_CAP = 200;
// 与 lib/upstream-guard.mjs 同一份默认表：只列 magpie 通常直接交给智能体的错误，
// 408/429/5xx 由 magpie 自己换候选，不算这里要展示的「上游错误」。
const DEFAULT_MESSAGE_STATUSES = [400, 401, 402, 403, 404, 406, 409, 422];
const DEFAULT_UPSTREAM_KEYWORDS = ["API不可调用"];

function str(value) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function num(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeCap(value) {
  const n = num(value);
  if (n == null || n <= 0) return DEFAULT_CAP;
  return Math.max(1, Math.min(MAX_CAP, Math.floor(n)));
}

// 「有效」指数组里至少有一个能解析成数字的状态；空数组等于没配，回落到内置表。
function normalizeStatuses(raw) {
  // 与现有 guard 一致：显式 [] 表示用户不认任何 message 状态；只有缺省/非数组才回落默认值。
  const source = Array.isArray(raw) ? raw : DEFAULT_MESSAGE_STATUSES;
  const out = [];
  for (const item of source) {
    const n = num(item);
    if (n == null || !Number.isInteger(n)) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function normalizeKeywords(raw) {
  // 与宿主一致：配了数组就用数组（哪怕是空数组 = 用户删光了关键词 = 不检测），
  // 只有「不是数组」才用缺省词。
  const source = Array.isArray(raw) ? raw : DEFAULT_UPSTREAM_KEYWORDS;
  const out = [];
  for (const item of source) {
    const word = str(item).trim();
    if (word && !out.includes(word)) out.push(word);
  }
  return out;
}

// 大小写不敏感，取命中最长的那个关键词：长短词同时命中时，长词更能说明问题。
function longestKeyword(text, keywords) {
  const lower = str(text).toLowerCase();
  let best = "";
  for (const word of keywords) {
    if (word.length > best.length && lower.includes(word.toLowerCase())) best = word;
  }
  return best;
}

// 正文可以是字符串，也可以是 [{type:"text",text:"..."}] 这样的分片数组。
// 只取 text 字段：工具调用的 arguments 不是助手正文，不能拿去匹配关键词。
function appendContent(value, out) {
  if (typeof value === "string") { out.text += value; return; }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) appendContent(item, out); return; }
  if (typeof value.text === "string") out.text += value.text;
}

// 把一个已解析的响应块（SSE 的一帧，或整段非流式 JSON）累积进 { text, tool }。
function accumulateChunk(chunk, out) {
  if (!chunk || typeof chunk !== "object") return;
  const type = str(chunk.type);
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    // 流式在 delta，非流式在 message，两者结构一样，一起处理。
    for (const msg of [choice.delta, choice.message]) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.content != null) appendContent(msg.content, out);
      // 出现即视为有工具调用：哪怕只是第一片（只有 id、还没有参数），
      // 这一回合就已经是工具回合，不能再把正文里的关键词当成上游异常。
      if (msg.tool_calls != null || msg.function_call != null || msg.function_calls != null) out.tool = true;
    }
    if (typeof choice.text === "string") out.text += choice.text;
    if (choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call") out.tool = true;
  }
  if (chunk.stop_reason === "tool_use" || chunk.stop_reason === "tool_calls") out.tool = true;
  // Anthropic：正文在 content_block_delta.delta.text；content_block_start 的
  // tool_use 与 input_json_delta（工具参数流）都算工具调用。
  if (type === "content_block_start" && chunk.content_block &&
      ["tool_use", "tool_call", "function_call"].includes(chunk.content_block.type)) out.tool = true;
  if (type === "content_block_delta" && chunk.delta && typeof chunk.delta === "object") {
    if (typeof chunk.delta.text === "string") out.text += chunk.delta.text;
    if (chunk.delta.type === "input_json_delta") out.tool = true;
    if (chunk.delta.stop_reason === "tool_use") out.tool = true;
  }
  const block = chunk.content_block;
  if (block && typeof block === "object") {
    if (typeof block.text === "string") out.text += block.text;
    if (block.type === "tool_use" || block.type === "tool_call" || block.type === "function_call") out.tool = true;
  }
  // 非流式 Anthropic / Responses：content、output 里的分片。
  if (Array.isArray(chunk.content)) {
    appendContent(chunk.content, out);
    for (const item of chunk.content) {
      if (item && (item.type === "tool_use" || item.type === "tool_call" || item.type === "function_call")) out.tool = true;
    }
  }
  if (Array.isArray(chunk.output)) {
    for (const item of chunk.output) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call" || item.type === "tool_call" || item.type === "tool_use") out.tool = true;
      if (item.content != null) appendContent(item.content, out);
    }
  }
  if (typeof chunk.output_text === "string") out.text += chunk.output_text;
  // Responses 流式：output_text.delta 的 delta 本身就是字符串；
  // function_call_arguments.* 等事件说明这一回合在调工具。
  if (type === "output_text.delta" || type === "response.output_text.delta") {
    if (typeof chunk.delta === "string") out.text += chunk.delta;
  }
  if (type.includes("function_call")) out.tool = true;
}

// response.body 按 SSE 解析；不是 SSE 时按整段 JSON 对象处理。
function parseReplyBody(raw) {
  const out = { text: "", tool: false };
  if (raw == null) return out;
  if (typeof raw === "object") { accumulateChunk(raw, out); return out; }
  const body = str(raw);
  if (!body.trim()) return out;
  // 没有 data: 行就先当整段 JSON 试一次：非流式归档可能是缩进过的多行 JSON，
  // 逐行解析会把每一行都当成坏行丢掉。
  if (!/^[ \t]*data:/m.test(body)) {
    try { accumulateChunk(JSON.parse(body), out); return out; } catch { /* 落到逐行解析 */ }
  }
  for (const line of body.split(/\r?\n/)) {
    let text = line.trim();
    if (!text) continue;
    if (text.startsWith("data:")) text = text.slice(5).trim();
    // event:/id:/retry: 是 SSE 的元信息行，":" 开头是心跳注释，都不是正文。
    else if (/^(?:event|id|retry):/.test(text) || text.startsWith(":")) continue;
    if (!text || text === "[DONE]") continue;
    let chunk;
    try { chunk = JSON.parse(text); } catch { continue; } // 截断的半行、非 JSON 噪音行直接忽略
    accumulateChunk(chunk, out);
  }
  return out;
}

// 只消费宿主解析好的当前配置名单；别名、嵌套组、适用范围由宿主统一解析。
// 名单不是历史路由快照：命中不能证明请求曾被跳过或候选顺序曾改变。
function chatOnlyMembers(chatOnlyByGroup, groupId) {
  if (!chatOnlyByGroup || typeof chatOnlyByGroup !== "object" ||
      !Object.prototype.hasOwnProperty.call(chatOnlyByGroup, groupId)) return [];
  const list = chatOnlyByGroup[groupId];
  if (!Array.isArray(list)) return [];
  const refs = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const key = raw.trim();
    const cut = key.indexOf("|");
    if (cut <= 0 || cut === key.length - 1) continue;
    const provider = key.slice(0, cut).trim(), model = key.slice(cut + 1).trim();
    if (provider && model) refs.add(provider + "/" + model);
  }
  return [...refs];
}

function carriesTools(request) {
  if (Array.isArray(request.tools) && request.tools.length > 0) return true;
  if (request.tool_choice != null && request.tool_choice !== "none") return true;
  return Array.isArray(request.functions) && request.functions.length > 0;
}

function parseRequestBody(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  const text = str(raw).trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch { return null; }
}

// 事件时间只从归档里取：优先 call.time，缺失时用归档 id 里自带的 UTC 日期 + HHMMSS。
// 绝不拿「扫描发生的时间」冒充「功能生效的时间」；两者都取不到就是 0（页面显示 —）。
function eventAt(call, id) {
  const parsed = Date.parse(str(call && call.time));
  if (Number.isFinite(parsed)) return parsed;
  const match = /^(\d{4})-(\d{2})-(\d{2})\/(\d{2})(\d{2})(\d{2})-/.exec(str(id));
  if (match) {
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6]));
  }
  return 0;
}

function makeEvent(feature, base, kind, detail) {
  return { feature, at: base.at, provider: base.provider, model: base.model, kind, detail, ref: base.ref };
}

// 扫单个归档文件，返回它产生的事件（可能多条，也可能一条都没有）。不抛异常。
async function scanFile(item, context) {
  const info = await stat(item.file);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) return [];
  let archive;
  try { archive = JSON.parse(await readFile(item.file, "utf8")); } catch { return []; }
  if (!archive || typeof archive !== "object") return [];
  // 缺 call / 请求体 / 响应体字段的 JSON 不是完整归档，跳过，避免用不完整数据造事件。
  const bodyField = (part) => part && typeof part === "object" &&
    (typeof part.body === "string" || (part.body && typeof part.body === "object"));
  if (!archive.call || typeof archive.call !== "object" ||
      typeof archive.call.provider !== "string" || !archive.call.provider.trim() ||
      typeof archive.call.model !== "string" || !archive.call.model.trim() ||
      num(archive.call.status) == null ||
      !bodyField(archive.request) || !bodyField(archive.response)) return [];
  const { settings, chatOnlyByGroup, statuses, keywords, compressGroup } = context;
  const call = archive.call;
  const base = {
    at: eventAt(call, item.id),
    provider: call.provider,
    model: call.model,
    ref: item.id,
  };
  const events = [];
  const request = parseRequestBody(archive.request.body);
  const requestModel = request ? str(request.model) : "";

  // d. chatLimit：历史请求带工具且组命中当前配置，只记配置匹配，不推断执行。
  if (request && carriesTools(request) && requestModel.startsWith("group/")) {
    const hits = chatOnlyMembers(chatOnlyByGroup, requestModel.slice(6));
    if (hits.length) {
      // 最多列 2 个模型名：设置页一行放不下全部，数量已经说明问题。
      const names = hits.slice(0, 2).join("、") + (hits.length > 2 ? "…" : "");
      events.push(makeEvent("chatLimit", base, "configured-match",
        "按当前配置匹配 " + hits.length + " 个仅聊天模型：" + names + "；不代表历史请求已置后或跳过"));
    }
  }

  // a. compress：归档里的 model 是中间件改写后的值，等于压缩组就说明确实改走了。
  if (settings.compressOn === true && compressGroup && requestModel === "group/" + compressGroup) {
    events.push(makeEvent("compress", base, "",
      "压缩请求改走 " + compressGroup + "，实际用 " + (base.model || "")));
  }

  const status = num(call.status);
  // b. upstream(message)：只认 call.status，因为规则说的就是归档调用状态；
  // 不用 response.status 补缺，缺字段的归档在上面已经跳过。
  if (settings.messageGuard === true && statuses.includes(status)) {
    events.push(makeEvent("upstream", base, "message", "HTTP " + status));
  }
  // c. upstream(content)：200 但正文是错误话术；有工具调用的回合不算，
  // 那通常只是模型在工具结果里复述了错误，不是上游拒答。
  if (settings.upstreamGuard === true && status === 200 && keywords.length) {
    const reply = parseReplyBody(archive.response && archive.response.body);
    const keyword = longestKeyword(reply.text, keywords);
    if (keyword && !reply.tool) {
      events.push(makeEvent("upstream", base, "content", "命中「" + keyword + "」"));
    }
  }
  // e. image：归档里只有请求/响应原文，没有「去重 / 标准化确实改写了请求」的可靠
  // 证据（改写前后的对比在归档之外），宁可不写也不编造。
  return events;
}

// 列出待处理的归档文件：按日期目录名、文件名升序，跳过 <= cursor 的，最多 cap 个。
async function listArchiveFiles(archiveDir, cursor, cap, latest = false) {
  const out = [];
  const days = (await readdir(archiveDir, { withFileTypes: true }))
    .filter((entry) => entry && entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name).sort();
  // 最近观察模式只取新增归档的尾部，不把首次安装的历史积压逐页当成最新记录。
  // 这不是全量审计：跳过的旧归档不补采；默认模式仍从旧到新推进游标。
  if (latest) days.reverse();
  for (const day of days) {
    if (out.length >= cap) break;
    let names;
    try {
      // 单日目录坏了（权限、被删掉）不该让其它日期的记录也扫不出来。
      names = (await readdir(join(archiveDir, day), { withFileTypes: true }))
        .filter((entry) => entry && entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."))
        .map((entry) => entry.name).sort();
      if (latest) names.reverse();
    } catch {
      // 不跨过不可读日期目录推进游标：否则其后的日期处理完后，目录恢复时旧记录会被永久漏掉。
      break;
    }
    for (const name of names) {
      if (out.length >= cap) break;
      const id = day + "/" + name.slice(0, -".json".length);
      if (cursor && id <= cursor) continue;
      out.push({ id, file: join(archiveDir, day, name) });
    }
  }
  return latest ? out.reverse() : out;
}

/**
 * 扫一批归档，返回 { events, cursor }。events 最旧→最新。
 * latest:true 专用于最近观察：只扫新增尾部 cap 个，跳过更旧积压，cursor 直达最新文件。
 * 默认模式 cursor 只推进到实际处理完的最后一个文件；坏文件、超大文件也算「处理过」，
 * 否则每轮扫描都会卡在同一批坏文件上，新记录永远轮不到。
 */
export async function scanActivity(options) {
  const opts = options && typeof options === "object" ? options : {};
  const settings = opts.settings && typeof opts.settings === "object" ? opts.settings : {};
  const events = [];
  let cursor = str(opts.cursor);
  try {
    const archiveDir = str(opts.archiveDir).trim();
    if (!archiveDir) return { events, cursor };
    const cap = normalizeCap(opts.cap);
    const context = {
      settings,
      chatOnlyByGroup: opts.chatOnlyByGroup,
      statuses: normalizeStatuses(settings.messageStatuses),
      keywords: normalizeKeywords(settings.upstreamKeywords),
      compressGroup: str(opts.compressGroup).trim(),
    };
    const files = await listArchiveFiles(archiveDir, cursor, cap, opts.latest === true);
    for (const item of files) {
      try { events.push(...await scanFile(item, context)); }
      catch { /* 单文件失败不中断整轮 */ }
      cursor = item.id;
    }
  } catch {
    // 目录不存在、权限不足、参数怪异：都当成「这轮没有新记录」，绝不抛给宿主。
  }
  // 文件名顺序是游标依据，显示顺序必须以 call.time 的真实事件时间为准。
  events.sort((a, b) => a.at - b.at);
  return { events, cursor };
}

/** 读 {cursor} 状态文件；不存在、JSON 损坏、cursor 不是字符串都返回 ""（从头扫）。 */
export async function readActivityCursor(file) {
  try {
    const data = JSON.parse(await readFile(str(file), "utf8"));
    return data && typeof data.cursor === "string" ? data.cursor : "";
  } catch { return ""; }
}

/** 原子写状态文件（tmp + rename），失败不抛，返回是否写成功。 */
export async function writeActivityCursor(file, cursor) {
  const target = str(file);
  if (!target) return false;
  // 临时名带 pid 和随机数：宿主可能并发刷新，两个写者不该共用同一个 tmp 文件。
  const tmp = target + "." + process.pid + "." + Date.now() + "." + Math.random().toString(36).slice(2) + ".tmp";
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(tmp, JSON.stringify({ cursor: str(cursor) }) + "\n", "utf8");
    // rename 原子替换：读者要么看到旧文件要么看到新文件，绝不会读到半个 JSON。
    await rename(tmp, target);
    return true;
  } catch {
    try { await unlink(tmp); } catch { /* 清理失败也不抛 */ }
    return false;
  }
}
