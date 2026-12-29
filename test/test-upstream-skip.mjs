// 上游异常避让与关键词 / 错误消息检测的单元测试。
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { make, noteUsage, avoidUntil, markAvoid, modelAvoidUntil } from "../routing-core.mjs";
import { makeGuard, findKeyword, responseText, hasToolCalls, errorText, isErrorReply, onAccount } from "../lib/upstream-guard.mjs";
import { recentProviderAvoid, recentProviderAvoidInfo } from "../lib/usage-avoid.mjs";

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

// 两个供应商，一步「不限制/按顺序」：原顺序就是 seats 的顺序。
const steps = [{ billing: "any", account: "any", filter: "any", sort: "order" }];
const seats = [{ key: "a#m1" }, { key: "b#m2" }, { key: "c#m3" }];
const base = { pools: {}, providers: {}, schemes: [{ slug: "s", name: "s", enabled: true, steps }] };

const plain = make(base);
eq("无故障时保持原顺序", plain.s("p", seats).map((i) => seats[i].key), ["a#m1", "b#m2", "c#m3"]);

// 宿主算出的 avoid 表：排到最后，但不丢掉
const avoided = make({ ...base, avoid: { b: Date.now() + 60000 } });
eq("avoid 的供应商排到最后", avoided.s("p", seats).map((i) => seats[i].key), ["a#m1", "c#m3", "b#m2"]);

// 过期的 avoid 不再生效
const stale = make({ ...base, avoid: { b: Date.now() - 1000 } });
eq("过期的 avoid 不影响顺序", stale.s("p", seats).map((i) => seats[i].key), ["a#m1", "b#m2", "c#m3"]);

// onUsage 写入的内存避让：同一运行时里立刻生效（真异常的即时避让）
const live = make({ ...base, providers: { b: { account: "acc-b" } } });
eq("noteUsage 前 b 正常", live.s("p", seats).map((i) => seats[i].key), ["a#m1", "b#m2", "c#m3"]);
noteUsage({ provider: "b", status: 502 });
eq("502 不写供应商避让（magpie 自己换候选）", (live.s("p", seats).map((i) => seats[i].key), avoidUntil("b")), 0);
noteUsage({ provider: "a", status: 429 });
eq("429 不写供应商避让", (live.s("p", seats).map((i) => seats[i].key), avoidUntil("a")), 0);
eq("顺序保持不变", live.s("p", seats).map((i) => seats[i].key), ["a#m1", "b#m2", "c#m3"]);
eq("400 不触发供应商级避让", (noteUsage({ provider: "z", status: 400 }), avoidUntil("z")), 0);

// magpie 自己标记 resting 的候选也要排到最后（用没被避让过的候选测）
const resting = [{ key: "x#m1", resting: true }, { key: "y#m2" }];
eq("resting 候选排到最后", plain.s("p", resting).map((i) => resting[i].key), ["y#m2", "x#m1"]);

// 内容关键词检测（moejs 兼容模块，Node 里同样可跑）
eq("findKeyword 命中", findKeyword("错误：模型不可见，请联系管理员", ["模型不可见", "密钥无效"]), "模型不可见");
eq("findKeyword 不命中", findKeyword("你好", ["密钥无效"]), "");
const reply = { choices: [{ delta: { content: "当前分组下模型不可见" } }] };
eq("responseText 取 delta", responseText(reply), "当前分组下模型不可见");
const g = makeGuard({ enabled: true, keywords: ["模型不可见"], limit: 100 });
const ctx = { state: {} };
g.onProvider({}, ctx);
g.onEvent({ choices: [{ delta: { content: "当前分组下" } }] }, ctx);
eq("分片未拼完不命中", !!ctx.state.irUpstreamHit, false);
g.onEvent({ choices: [{ delta: { content: "模型不可见，请稍后" } }] }, ctx);
eq("跨分片拼出关键词", ctx.state.irUpstreamHit, "模型不可见");
const ctx2 = { state: {} };
g.onResponse({ choices: [{ message: { content: "密钥无效" } }] }, ctx2);
eq("整体回复也检测", !!ctx2.state.irUpstreamHit, false);
const g2 = makeGuard({ enabled: true, keywords: ["密钥无效"], limit: 100 });
g2.onResponse({ choices: [{ message: { content: "密钥无效" } }] }, ctx2);
eq("整体回复命中关键词", ctx2.state.irUpstreamHit, "密钥无效");

// 命中关键词 + 没有任何工具调用 → 通知上层把这个模型排到队尾。
const hits = [];
const gh = makeGuard({ enabled: true, keywords: ["模型不可见"], limit: 100 }, { onHit: (p, m, k) => hits.push([p, m, k]) });
const hctx = { state: {}, provider: { id: "prov", model: "model-a" } };
gh.onProvider({}, hctx);
gh.onResponse({ choices: [{ message: { content: "当前分组下模型不可见" } }] }, hctx);
eq("无工具调用时触发模型避让", hits, [["prov", "model-a", "模型不可见"]]);

// 有工具调用就不算上游异常：正常的工具回合不能被推到队尾。
const hits2 = [];
const gh2 = makeGuard({ enabled: true, keywords: ["模型不可见"], limit: 100 }, { onHit: (p, m) => hits2.push(m) });
const tctx = { state: {}, provider: { id: "prov", model: "model-b" } };
gh2.onProvider({}, tctx);
gh2.onEvent({ choices: [{ delta: { tool_calls: [{ id: "t1", function: { name: "read_file" } }] } }] }, tctx);
gh2.onResponse({ choices: [{ message: { content: "模型不可见", tool_calls: [{ id: "t1", function: { name: "read_file" } }] } }] }, tctx);
eq("带工具调用不触发避让", hits2, []);
eq("带上限时仍记录命中", tctx.state.irUpstreamHit, "模型不可见");

// 常见协议的工具调用形态都要认出来。
eq("OpenAI tool_calls", hasToolCalls({ choices: [{ message: { tool_calls: [{ id: "x" }] } }] }), true);
eq("finish_reason=tool_calls", hasToolCalls({ choices: [{ finish_reason: "tool_calls", message: {} }] }), true);
eq("函数调用字段", hasToolCalls({ choices: [{ message: { function_call: { name: "f" } } }] }), true);
eq("Anthropic tool_use", hasToolCalls({ content: [{ type: "tool_use", id: "t", name: "f" }] }), true);
eq("Anthropic stop_reason", hasToolCalls({ stop_reason: "tool_use", content: [] }), true);
eq("Gemini functionCall", hasToolCalls({ candidates: [{ content: { parts: [{ functionCall: { name: "f" } }] } }] }), true);
eq("Responses function_call", hasToolCalls({ output: [{ type: "function_call", name: "f" }] }), true);
eq("纯文本没有工具调用", hasToolCalls({ choices: [{ message: { content: "好的" } }] }), false);
eq("空回复没有工具调用", hasToolCalls({}), false);

// ---- 新：独立 message 段（messageEnabled / messageKeywords / messageStatuses）----

// 200 + 错误包装体也要命中；message 段可以独立于内容关键词开关。
const errHits = [];
const eg = makeGuard({ enabled: false, messageEnabled: true, keywords: [], messageKeywords: [] }, { onHit: (p, m, k) => errHits.push([p, m, k]) });
const ectx = { state: {}, provider: { id: "prov-e", model: "m-e" }, status: 200 };
eg.onProvider({}, ectx);
eg.onResponse({ error: { message: "密钥无效" } }, ectx);
eq("200 错误包装触发避让", errHits, [["prov-e", "m-e", "密钥无效"]]);
eq("errorText 只抽错误包装", errorText({ error: { message: "密钥无效" } }), "密钥无效");
eq("isErrorReply 认得错误包装", isErrorReply({ error: { message: "密钥无效" } }, 200), true);

// 正常助手正文里出现 error 不算错误；不读 choices[0].message.content。
const prose = { choices: [{ message: { content: "The previous error was fixed; no error now." } }] };
const proseHits = [];
const pg = makeGuard({ enabled: false, messageEnabled: true, keywords: [] }, { onHit: (p, m, k) => proseHits.push(k) });
const pctx = { state: {}, provider: { id: "p", model: "m" }, status: 200 };
pg.onProvider({}, pctx);
pg.onResponse(prose, pctx);
eq("正常正文里的 error 不触发", proseHits, []);
eq("正常正文 errorText 为空", errorText(prose), "");
eq("正常正文 isErrorReply 为 false", isErrorReply(prose, 200), false);
const proseEventHits = [];
const peg = makeGuard({ enabled: false, messageEnabled: true, keywords: [] }, { onHit: (p, m, k) => proseEventHits.push(k) });
const pectx = { state: {}, provider: { id: "p", model: "m" }, status: 200 };
peg.onProvider({}, pectx);
peg.onEvent({ choices: [{ delta: { content: "The error was fixed; still no error." } }] }, pectx);
eq("SSE 正常正文里的 error 不触发", proseEventHits, []);

// 默认状态表只收 magpie 不会自己换候选的错误：429/408/5xx 不触发。
const statusHits = [];
const sg = makeGuard({ enabled: false, messageEnabled: true, keywords: [] }, { onHit: (p, m, k) => statusHits.push([p, m, k]) });
const sctx = { state: {}, provider: { id: "s", model: "m1" }, status: 429 };
sg.onProvider({}, sctx);
sg.onResponse({ choices: [{ message: { content: "正常回答" } }] }, sctx);
eq("429 不触发", statusHits, []);
const s500 = { state: {}, provider: { id: "s", model: "m2" }, status: 500 };
sg.onProvider({}, s500);
sg.onResponse({}, s500);
eq("500 不触发", statusHits, []);
const s404 = { state: {}, provider: { id: "s", model: "m3" }, status: 404 };
sg.onProvider({}, s404);
sg.onResponse({ choices: [{ message: { content: "正常回答" } }] }, s404);
eq("404 仍然触发（magpie 直接交给智能体）", statusHits, [["s", "m3", "status:404"]]);
eq("messageStatuses 可自定义", (() => {
  const customHits = [];
  const cg = makeGuard({ enabled: false, messageEnabled: true, messageStatuses: [418], keywords: [] }, { onHit: (p, m, k) => customHits.push(k) });
  const cctx = { state: {}, provider: { id: "c", model: "m" }, status: 418 };
  cg.onProvider({}, cctx); cg.onResponse({}, cctx);
  return customHits;
})(), ["status:418"]);

// SSE 的 clear error event：onEvent 就要立刻 onHit，不等流结束。
const eventHits = [];
const evg = makeGuard({ enabled: false, messageEnabled: true, keywords: [] }, { onHit: (p, m, k) => eventHits.push([p, m, k]) });
const evctx = { state: {}, provider: { id: "ev", model: "m" }, status: 200 };
evg.onProvider({}, evctx);
evg.onEvent({ type: "error", error: { message: "rate limit exceeded" } }, evctx);
eq("错误事件立即触发", eventHits, [["ev", "m", "rate limit"]]);
eq("错误事件写入本次请求失败表", evctx.state.irErrorHit, "rate limit");

// onAccount：只跳过本次请求里同一 provider+model / 同一 ref+model 的后续候选。
eq("onAccount 跳过同一 provider+model", onAccount({ provider: "prov-e", model: "m-e", ref: "r-other" }, ectx), { skip: true });
eq("onAccount 不跳过别的模型", onAccount({ provider: "prov-e", model: "m-other", ref: "r-other" }, ectx), undefined);
const refHits = [];
const rg = makeGuard({ enabled: false, messageEnabled: true, keywords: [] }, { onHit: (p, m, k) => refHits.push(k) });
const rctx = { state: {}, provider: { id: "q", model: "q1" }, account: { ref: "refA", provider: "q", model: "q1" }, status: 200 };
rg.onProvider({}, rctx);
rg.onResponse({ error: { message: "额度已用完" } }, rctx);
eq("账号错误也记录", refHits, ["额度已用完"]);
eq("onAccount 跳过同一 ref+model", onAccount({ ref: "refA", provider: "q", model: "q1" }, rctx), { skip: true });
eq("onAccount 不跳过同 ref 的别的模型", onAccount({ ref: "refA", provider: "q", model: "q2" }, rctx), undefined);

// 老的内容关键词 + 工具调用保护仍然有效：有工具调用就不 onHit。
const guardHits = [];
const kg = makeGuard({ enabled: true, messageEnabled: false, keywords: ["模型不可见"], limit: 100 }, { onHit: (p, m, k) => guardHits.push(k) });
const kctx = { state: {}, provider: { id: "k", model: "km" }, status: 200 };
kg.onProvider({}, kctx);
kg.onResponse({ choices: [{ message: { content: "模型不可见", tool_calls: [{ id: "t" }] } }] }, kctx);
eq("工具调用仍挡住内容关键词 onHit", guardHits, []);
eq("工具调用仍记录内容命中", kctx.state.irUpstreamHit, "模型不可见");

// 两段关键词互不影响：错误包装里的用户关键词要在「错误关键词」里添加。
const http400Hits = [];
const h400 = makeGuard({ enabled: true, keywords: [], messageEnabled: true, messageKeywords: ["HTTP 400"] }, { onHit: (p, m, k) => http400Hits.push(k) });
const h400ctx = { state: {}, provider: { id: "kuku", model: "gateway-deepseek-v4.1-flash-tencent" }, status: 200 };
h400.onProvider({}, h400ctx);
h400.onResponse({ error: { message: "百度库库 AI: 库库插件目前支持文本对话，尚不支持原生工具调用 (HTTP 400, api_error)", type: "api_error" } }, h400ctx);
eq("错误包装里的用户关键词命中", http400Hits, ["http 400"]);

// 内容关键词不再混进错误段：同一句错误包装里的词只放在内容关键词里时，
// 错误段仍然会按“错误包装”命中（reason 落回 error），但不会得到内容关键词的分类；
// 反过来错误关键词也不能让正常正文命中。
const isoHits = [];
const iso = makeGuard({ enabled: true, keywords: ["HTTP 400"], messageEnabled: true, messageKeywords: [] }, { onHit: (p, m, k) => isoHits.push(k) });
const isoctx = { state: {}, provider: { id: "kuku", model: "m-iso" }, status: 200 };
iso.onProvider({}, isoctx);
iso.onResponse({ error: { message: "尚不支持原生工具调用 (HTTP 400, api_error)", type: "api_error" } }, isoctx);
eq("内容关键词不渗入错误段", isoHits, ["error"]);
const iso2Hits = [];
const iso2 = makeGuard({ enabled: true, keywords: [], messageEnabled: true, messageKeywords: ["HTTP 400"] }, { onHit: (p, m, k) => iso2Hits.push(k) });
const iso2ctx = { state: {}, provider: { id: "kuku", model: "m-iso2" }, status: 200 };
iso2.onProvider({}, iso2ctx);
iso2.onResponse({ choices: [{ message: { content: "响应正常，HTTP 400 这个词只是在聊天正文里" } }] }, iso2ctx);
eq("错误关键词不会让正常正文命中", iso2Hits, []);
eq("400 记录模型级避让", (() => { noteUsage({ provider: "kuku", model: "gateway-deepseek-v4.1-flash-tencent", status: 400 }); return modelAvoidUntil("kuku", "gateway-deepseek-v4.1-flash-tencent") > Date.now(); })(), true);
eq("400 不误伤同供应商其它模型", modelAvoidUntil("kuku", "glm-5.4"), 0);
eq("usage 的 snake_case err_type 也触发模型避让", (() => {
  noteUsage({ provider: "snake", served: "m1", status: 200, err_type: "api_error" });
  return modelAvoidUntil("snake", "m1") > Date.now() && avoidUntil("snake") === 0;
})(), true);

// 老配置没有 messageEnabled 时跟随内容开关，避免升级后新保护静默失效。
const legacyHits = [];
const legacy = makeGuard({ enabled: true, keywords: ["模型不可见"] }, { onHit: (p, m, k) => legacyHits.push(k) });
const lctx = { state: {}, provider: { id: "legacy", model: "m" }, status: 200 };
legacy.onProvider({}, lctx);
legacy.onResponse({ error: { message: "模型不可见" } }, lctx);
eq("老配置自动开启错误包装检测", legacyHits, ["模型不可见"]);

// ---- 硬错误（400/403/404/422）的避让 ----
// magpie 只在 429/5xx 时自己换下一个候选；400 会直接把错误交给 agent 收场，
// 插件拿不到改道入口。所以 400 出现一次就要让下一次请求不再先撞同一个模型。
eq("400 的模型避让延长到 15 分钟", (() => {
  const t = Date.now();
  noteUsage({ provider: "hard", model: "m-hard", status: 400 });
  const left = modelAvoidUntil("hard", "m-hard") - t;
  // noteUsage 内部自己取 Date.now()；跨毫秒时 left 会比 15 分钟多半毫秒，留出余量。
  return left > 14 * 60_000 && left <= 15 * 60_000 + 1000;
})(), true);
eq("403 也算硬拒绝", (() => {
  const t = Date.now();
  noteUsage({ provider: "hard", model: "m-403", status: 403 });
  return modelAvoidUntil("hard", "m-403") - t > 14 * 60_000;
})(), true);
eq("5xx 不记模型避让", (() => {
  noteUsage({ provider: "soft", model: "m-soft", status: 502 });
  return modelAvoidUntil("soft", "m-soft");
})(), 0);

// 持久避让表（host.js 的 recentProviderAvoid）：420 一次进表、5xx 要两次。
const NOW = Date.now();
const tmp = mkdtempSync(join(tmpdir(), "ir-avoid-"));
const usageFile = join(tmp, "usage.jsonl");
const line = (o) => JSON.stringify(o) + "\n";
writeFileSync(usageFile, [
  line({ t: new Date(NOW - 6 * 60_000).toISOString(), provider: "atomcode", model: "Qwen4-35B-A3B", status: 400, err_type: "400" }),
  line({ t: new Date(NOW - 5 * 60_000).toISOString(), provider: "freepi", model: "deepseek-v4.1-flash", status: 503 }),
  line({ t: new Date(NOW - 5 * 60_000).toISOString(), provider: "flaky", model: "m1", status: 502 }),
  line({ t: new Date(NOW - 4 * 60_000).toISOString(), provider: "flaky", model: "m1", status: 502 }),
].join(""));
const avoid = await recentProviderAvoid(usageFile, NOW);
eq("单次 400 立即写进避让表", avoid["atomcode|Qwen4-35B-A3B"] > NOW, true);
eq("单次 5xx 暂不避让", !avoid["freepi|deepseek-v4.1-flash"], true);
eq("两次 5xx 才避让", avoid["flaky|m1"] > NOW, true);
eq("避让截止锚定真实失败加15分钟", avoid["atomcode|Qwen4-35B-A3B"], NOW + 9 * 60_000);
const avoidDetails = await recentProviderAvoidInfo(usageFile, NOW);
eq("避让表带上 magpie 记录的错误状态", avoidDetails["atomcode|Qwen4-35B-A3B"].status, 400);
eq("两次 5xx 的避让带上最后一次状态", avoidDetails["flaky|m1"].status, 502);
eq("单次 5xx 不在避让表里", avoidDetails["freepi|deepseek-v4.1-flash"], undefined);
eq("硬拒绝标记只给 400/403/404/422", avoidDetails["flaky|m1"].hard, false);
eq("硬拒绝标记为 true", avoidDetails["atomcode|Qwen4-35B-A3B"].hard, true);
rmSync(tmp, { recursive: true, force: true });

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
