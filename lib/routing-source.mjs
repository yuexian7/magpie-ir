// 从 host.js 拆出的模块：Magpie 会把插件入口模块导出的每个函数都当成
// 插件函数调用，所以 host.js 只能保留默认导出，辅助函数放到这里给宿主与测试共用。
// Pure emitter: the isolated hook test loads this exact source without booting a host.
export function routingSource(routingData) {
  // 数字只保留 4 位有效数字：额度会变，全精度会让文件一直被改写、中间件一直重载。
  const round = (o) => {
    if (typeof o !== "number") {
      if (Array.isArray(o)) return o.map(round);
      if (o && typeof o === "object") { const r = {}; for (const [k, v] of Object.entries(o)) r[k] = round(v); return r; }
      return o;
    }
    if (!Number.isFinite(o)) return o;
    // 到期/避让时间戳是毫秒整数，按 4 位有效数字会 rounds 到「天」级，
    // 让 payload 与中间件看到不同的截止时间。时间戳保持原值。
    if (Number.isInteger(o) && Math.abs(o) >= 1e12) return o;
    return Number(o.toPrecision(4));
  };
  const json = JSON.stringify(round(routingData));
  // Computed once per generation, not by walking every group on each request.
  const modelHints = Object.values(routingData.chatOnly || {}).some((refs) => Array.isArray(refs) && refs.length > 0);
  // 钩子始终导出，message 与 content 分别按显式开关判断；
  // 桥接只向已绑定请求附加实际 provider 的终端回执。
  const hooks = `import { makeGuard, onAccount as guardOnAccount } from "./lib/upstream-guard.mjs";
import { compactTarget, restoreAskedModel } from "./lib/compact-route.mjs";
import { createRetryRouter, restoreRetryAsked } from "./lib/upstream-retry.mjs";
import { createBridgeResponse } from "./lib/bridge-response.mjs";
// moejs 没有 Node API / fetch / 定时器，绝不能在此导入落盘模块。
// 实际终端回执由长驻 Node 桥接服务持久化；普通网关错误由宿主读 usage。
function noteGuardHit(provider, model) {
  try { markGuardHit(provider, model, 3600000); } catch (e) {}
}
const BRIDGE_RESPONSE = createBridgeResponse(DATA.guard, { onHit: noteGuardHit });
const GUARD = makeGuard(DATA.guard, { onHit: noteGuardHit });
const RETRY = createRetryRouter({
  // 0.8.0 的请求文本匹配不隔离会话；安全停用，不再自动改写普通请求。
  enabled: false,
  windowMs: DATA.retry && DATA.retry.windowMs,
  pools: DATA.pools, avoid: DATA.avoid,
});
// Resolve a group hint from this hook's final body. The gateway must compare the
// returned id with its actual final group: a later middleware can still rewrite it.
function hintGroupId(model) {
  if (typeof model !== "string") return "";
  var name = model.trim();
  if (name.indexOf("magpie/") === 0) name = name.slice(7);
  if (name.slice(-4) === "[1m]") name = name.slice(0, -4);
  var explicit = name.indexOf("group/") === 0;
  if (explicit) name = name.slice(6);
  else if (name.indexOf("/") >= 0) return ""; // provider/model, never a group alias
  var colon = name.lastIndexOf(":");
  if (colon > 0 && /^(off|none|minimal|low|medium|high|xhigh|max)$/i.test(name.slice(colon + 1))) name = name.slice(0, colon);
  if (!name || explicit) return name;
  var groups = DATA.compact && DATA.compact.groups;
  if (!groups) return "";
  if (!Object.prototype.hasOwnProperty.call(groups, name)) name = name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(groups, name) && typeof groups[name] === "string" ? groups[name] : "";
}
// Same evidence as the archive scanner: tools, non-none tool_choice, or legacy functions.
function carriesTools(body) {
  return !!body && (Array.isArray(body.tools) && body.tools.length > 0 ||
    body.tool_choice != null && body.tool_choice !== "none" ||
    Array.isArray(body.functions) && body.functions.length > 0);
}
function deferChatModels(body, ctx) {
  if (!carriesTools(body)) return;
  var target=DATA.chatToolTargets && DATA.chatToolTargets[hintGroupId(body.model)];
  if(target) {body.model="group/"+target;return body;}
  return;
}
// Existing bridge/compaction/retry behavior is independent of optional native hints.
export function onRequest(body, ctx) {
  try {
    if (!ctx) ctx = {};
    var changed = BRIDGE_RESPONSE.onRequest(body, ctx);
    if (changed) body = changed;
    var target = compactTarget(body, ctx, DATA.compact);
    if (target && body && typeof body === "object") {
      var asked = String(body.model || "");
      body.model = target;
      try { if (!ctx.state) ctx.state = {}; ctx.state.irCompactAsked = asked; } catch (e) {}
      changed = body;
    } else {
      // 压缩接管优先；旧文本匹配自动改道保留空操作兼容，不可重新启用。
      changed = RETRY.onRequest(body, ctx) || changed;
    }
    if (requestModelHints) {
      // The hint alone never marks a field on body or changes the hook's return.
      try { changed = deferChatModels(changed || body, ctx) || changed; } catch (e) {}
    }
    return changed;
  } catch (e) {}
}
export function onProvider(body, ctx) {
  if (ctx && ctx.state && ctx.state.irBridge) return BRIDGE_RESPONSE.onProvider(body, ctx);
  return GUARD.onProvider(body, ctx);
}
export function onEvent(ev, ctx) {
  var out = ctx && ctx.state && ctx.state.irBridge ? BRIDGE_RESPONSE.onEvent(ev, ctx) : GUARD.onEvent(ev, ctx);
  RETRY.onEvent(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irCompactAsked) return restoreAskedModel(out || ev, ctx);
  if (ctx && ctx.state && ctx.state.irRerouteAsked) return restoreRetryAsked(out || ev, ctx);
  return out;
}
export function onResponse(reply, ctx) {
  var out = ctx && ctx.state && ctx.state.irBridge ? BRIDGE_RESPONSE.onResponse(reply, ctx) : GUARD.onResponse(reply, ctx);
  RETRY.onResponse(out || reply, ctx);
  return out;
}
export function onAccount(account, ctx) { return guardOnAccount(account, ctx); }
`;
  // onUsage 与 strategies 共用一个运行时：上游报错时把该供应商记进避让表，
  // 下一次请求就排到最后，不必等宿主重算（真异常能立即换人）。
  return `// 由 host.js 生成，请勿手改。改路由方案请在插件页面里改。
import { make, noteUsage, markGuardHit } from "./routing-core.mjs";
const DATA = ${json};
export const requestModelHints = ${modelHints};
export const strategies = make(DATA);
// 旧键只给仍写着 IR/Smart、IR/endurance、IR/IRCompact 的路由组使用。非枚举
// 属性不会出现在 magpie 的路由方式选择器里，运行时仍命中同一策略。
for (var ai = 0; ai < (DATA.aliases || []).length; ai++) {
  var key = DATA.aliases[ai];
  var al = String(key).toLowerCase();
  var target = (al === "ircompact" ? strategies.ircompact : strategies.smart);
  if (!Object.prototype.hasOwnProperty.call(strategies, key) && target) Object.defineProperty(strategies, key, { value: target, enumerable: false, configurable: true });
}
export function onUsage(row, options) { try { noteUsage(row); } catch (e) {} }

` + hooks;
}
