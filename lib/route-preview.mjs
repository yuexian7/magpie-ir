// 「预览路由顺序」的计算：只摊平并计算调用方选中的路由组，
// 再复用 routing-core.mjs 的策略，保证预览与真实中间件使用同一套规则。
//
// 每个模型都是独立候选，包括同一供应商的多个模型。运行时中间件的
// 池子仍是供应商级；这里的池子只为预览建立，不会写回 routing.mjs。
import { make } from "../routing-core.mjs";

// magpie 的路由组成员有两种来源：
//   * members 里点名的模型（可以带 :effort 后缀）；
//   * match 里的 glob / re: / free: 规则，按当前模型目录实时匹配。
// placed 在 magpie 里只是「用户拖出来的顺序」，不是成员清单；但本插件的组方案
// 只写 placed + match，旧数据也只用 placed 表达成员，所以这里仍把 placed 条目
// 并进成员，再由 match 补足。点名的在前，匹配的按目录顺序在后，最后按 placed 重排。
const REASONING_SUFFIX = /^(none|minimal|low|medium|high|xhigh|max)(\+(?:none|minimal|low|medium|high|xhigh|max))*$/i;

function stripMagpiePrefix(value) {
  return String(value || "").trim().replace(/^magpie\//, "");
}

function memberBase(value) {
  const s = stripMagpiePrefix(value);
  if (!s || s.startsWith("group/")) return s;
  const i = s.lastIndexOf(":");
  if (i > 0 && REASONING_SUFFIX.test(s.slice(i + 1))) return s.slice(0, i);
  return s;
}

function isPattern(value) {
  const s = String(value || "").trim();
  return s.startsWith("re:") || s.startsWith("free:") || s.includes("*");
}

function globRegex(pattern) {
  const parts = String(pattern).split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("^" + parts.join(".*") + "$", "i");
}

function compileMatcher(pattern) {
  let raw = stripMagpiePrefix(pattern);
  let free = false;
  if (raw.startsWith("free:")) { free = true; raw = raw.slice(5).trim(); }
  if (!raw) return null;
  let re;
  try {
    if (raw.startsWith("re:")) {
      const body = raw.slice(3);
      if (!body.trim()) return null;
      re = new RegExp("^(?:" + body + ")$", "i");
    } else {
      re = globRegex(raw);
    }
  } catch { return null; }
  return { re, free };
}

function modelIsFree(m) {
  return !!m && (m.type === "free" || m.typeAuto === "free" || m.free === true);
}

// 把宿主 payload 的 rows 摊成 magpie 目录里的 "provider/model" 条目。
// 内部 id 是 magpie 目录与路由成员的主键；apiId 仅是上游请求名，兼容作别名。
export function modelCatalog(rows, { strict = false } = {}) {
  const out = [], seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.providerId) continue;
    for (const m of row.models || []) {
      if (!m || m.disabled === true || m.off === true) continue;
      const apiId = String(m.apiId || m.id || "").trim();
      const id = String(m.id || apiId).trim();
      if (!id) continue;
      const placed = row.providerId + "/" + id;
      if (seen.has(placed)) continue;
      seen.add(placed);
      out.push({
        placed,
        provider: String(row.providerId),
        model: id,
        aliases: [...new Set([id, apiId].filter(Boolean))],
        // 空字符串也是已解析的显式解除，不能再被旧共享配置翻回 chat。
        ...(typeof m.callLimit === "string" ? { callLimit: m.callLimit } : {}),
        // 真实 free: 匹配只认目录标记，不能把手动计费分类当成免费标记。
        free: strict ? m.free === true : modelIsFree(m),
      });
    }
  }
  return out;
}

// 解析出来的每一条都带来源：members/placed 点名的（named）、match 规则匹配到的（match）。
// 嵌套组引用（group/<id>）会由 flattenGroup 展开，展开出来的模型来源记成 group。
// named 里放不进当前目录的点名条目单独收集：magpie 仍把它们当成员，只是现在没有可服务的模型，
// 页面要如实告诉用户，而不是悄悄当 0 或删掉。
export function resolveGroupEntries(g, catalog, { strict = false, nativeMembers = false, keepMissing = false, ignorePlaced = false } = {}) {
  let named = [];
  const patterns = [];
  const addNamed = (raw) => {
    const s = memberBase(raw);
    if (!s) return;
    if (s.startsWith("group/")) { named.push(s); return; }
    if (isPattern(s)) patterns.push(s);
    else named.push(s);
  };
  for (const raw of g.members || []) addNamed(raw);
  for (const raw of g.match || []) {
    const s = stripMagpiePrefix(raw);
    if (s) patterns.push(s);
  }
  // magpie 本身只把 placed 当顺序；但本插件的组方案只写 placed + match，
  // 旧数据也只用 placed 表达成员。placed 里的每个条目都并进来，
  // 再由 match 补足；真实成员仍按 placed 重排。
  if (!strict && !nativeMembers) for (const raw of g.placed || []) addNamed(raw);

  // 兼容旧成员里的 apiId 别名，输出统一成 magpie 的 "provider/internalId"。
  const canonical = new Map();
  for (const e of catalog) for (const a of e.aliases) {
    const key = e.provider + "/" + a;
    if (!canonical.has(key)) canonical.set(key, e.placed);
  }
  // 多个内部模型可共享同一 apiId；精确目录主键不能被其它模型的别名覆盖。
  for (const e of catalog) canonical.set(e.placed, e.placed);
  // 只有 members 里点名的才是 magpie 的成员；placed 只是顺序，旧插件数据才会把成员写在 placed。
  // 所以「当前不可用成员」只从 members 里数，不把 placed 里的过期顺序当成成员。
  const stale = [];
  for (const raw of g.members || []) {
    const s = memberBase(raw);
    if (!s || s.startsWith("group/") || isPattern(s)) continue;
    if (catalog.length && !canonical.has(s)) stale.push(s);
  }
  // 有目录时丢掉已经不在模型目录里的 placed 条目，不把过期模型塞回组。
  if ((strict || catalog.length) && !keepMissing) {
    named = named.filter((id) => {
      if (id.startsWith("group/") || canonical.has(memberBase(id))) return true;
      return false;
    });
  }
  const namedSet = new Set(named.map((id) => canonical.get(memberBase(id)) || memberBase(id)));
  const matched = [];
  // covered 是「这个模型也在匹配规则范围内」，点名的也算。magpie 的成员是 members ∪ match，
  // 所以从 members 里删一个也被 match 命中的模型，下次读组它还会回来；页面要知道这点。
  const covered = new Set();
  if (patterns.length) {
    const compiled = patterns.map(compileMatcher).filter(Boolean);
    for (const e of catalog) {
      if (!compiled.some((rule) => (!rule.free || e.free) && rule.re.test(e.placed))) continue;
      covered.add(e.placed);
      if (!namedSet.has(e.placed)) matched.push(e.placed);
    }
  }
  let entries = named.map((id) => ({ id: canonical.get(memberBase(id)) || id, source: "named", covered: covered.has(canonical.get(memberBase(id)) || id) }))
    .concat(matched.map((id) => ({ id, source: "match", covered: true })));
  // placed 是用户排的顺序；只重排真实成员，不把 placed 里已经过期的模型塞回来。
  // ignorePlaced：Magpie 只在对带 match 的组做 withMatches 时才按 placed 重排
  // （placedIn(members + matched, placed)）；纯 members 的组按成员表原顺序路由，
  // 运行时布局必须照这个顺序，才能把 seat 对应回模型。
  if (!ignorePlaced && Array.isArray(g.placed) && g.placed.length) {
    const order = new Map();
    g.placed.forEach((raw, i) => {
      // placed 可能保留旧 apiId 别名；先归一化，否则点名顺序会丢。
      const base = memberBase(raw);
      const key = canonical.get(base) || base;
      if (!order.has(key)) order.set(key, i);
    });
    entries = entries.map((entry, i) => ({ entry, i, at: order.has(memberBase(entry.id)) ? order.get(memberBase(entry.id)) : Number.MAX_SAFE_INTEGER }))
      .sort((a, b) => a.at - b.at || a.i - b.i).map((x) => x.entry);
  }
  // 同名模型只留第一条：named 比 match 先出现，也就是「点名优先于匹配」。
  const seen = new Set();
  entries = entries.filter((entry) => (seen.has(entry.id) ? false : (seen.add(entry.id), true)));
  if (strict) {
    const off = new Set((g.off || []).map(memberBase));
    const blocked = new Set([...off].map((id) => canonical.get(id) || id));
    entries = entries.filter((entry) => !blocked.has(entry.id));
    if (g.routing === "manual") {
      const pick = memberBase(g.pick);
      const chosen = canonical.get(pick) || pick;
      const kept = entries.filter((entry) => entry.id === chosen);
      entries = kept.length ? kept : entries.slice(0, 1);
    }
  }
  return { entries, stale };
}

// 只要 id 的调用方（聊天工具组、旧测试）继续用简单数组。
function resolveGroupIds(g, catalog, options = {}) {
  return resolveGroupEntries(g, catalog, options).entries.map((entry) => entry.id);
}

// 嵌套路由组：magpie 的组可以靠 members 引用别的组（"group/<id>"），
// 也可能在 placed 里写成 "group/<id>"。展开时一路摊到底，同时记住
// 模型从哪个直接子组进来。seen 只用于当前递归栈，避免循环引用。
export function flattenGroup(gid, byId, via, seen, catalog = [], options = {}) {
  const g = byId.get(String(gid));
  if (!g || seen.has(String(gid))) return [];
  if (options.strict && (g.disabled === true || g.hidden === true || g.enabled === false || seen.size > 8)) return [];
  seen.add(String(gid));
  const out = [];
  const addSub = (raw) => {
    const s = String(raw);
    const sub = s.replace(/^group\//, "");
    // 嵌套组展开出来的模型不是本组点名的成员：来源记成 group，页面据此不给它单独的移除按钮。
    for (const x of flattenGroup(sub, byId, byId.get(sub)?.name || sub, seen, catalog, options)) out.push({ ...x, source: "group" });
  };
  for (const entry of resolveGroupEntries(g, catalog, options).entries) {
    if (String(entry.id).startsWith("group/")) addSub(entry.id);
    else out.push({ placed: entry.id, via: via || null, source: entry.source, covered: entry.covered === true });
  }
  seen.delete(String(gid));
  return out;
}

// 运行时路由组布局：只列当前组的直接成员（模型或子路由组），
// 子路由组附上其可能出现的供应商，供策略把子路由组座位识别出来并移到队尾。
// members/match 是真实成员来源；只有完全没有 members/match 的旧数据才回退 placed。
function memberOptions(g) {
  const native = (Array.isArray(g.members) && g.members.length > 0) || (Array.isArray(g.match) && g.match.length > 0);
  const base = native ? { strict: true, nativeMembers: true, keepMissing: true } : { strict: false, nativeMembers: false };
  // magpie 的 withMatches 只在 g.match 非空时用 placedIn 重排；没有 match 时
  // g.Members 就是存储顺序，placed 不参与路由。运行时座位按 g.Members 的顺序来。
  return { ...base, ignorePlaced: !(Array.isArray(g.match) && g.match.length > 0) };
}

export function groupRoutingLayout(groups, rows) {
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const catalog = modelCatalog(rows, { strict: true });
  const rowList = Array.isArray(rows) ? rows : [];
  const providersOf = (gid, seen) => {
    const g = byId.get(String(gid));
    if (!g || seen.has(String(gid)) || g.disabled === true || seen.size > 8) return [];
    seen.add(String(gid));
    const out = [];
    for (const entry of resolveGroupEntries(g, catalog, memberOptions(g)).entries) {
      const id = String(entry.id);
      if (id.startsWith("group/")) {
        for (const p of providersOf(id.slice(6), seen)) if (out.indexOf(p) < 0) out.push(p);
        continue;
      }
      const slash = id.indexOf("/");
      const p = slash >= 0 ? id.slice(0, slash) : id;
      if (p && out.indexOf(p) < 0) out.push(p);
    }
    seen.delete(String(gid));
    return out;
  };
  const out = {};
  for (const g of list) {
    if (!g || !g.id) continue;
    const entries = resolveGroupEntries(g, catalog, memberOptions(g)).entries;
    out["group/" + g.id] = entries.map((entry) => {
      const id = String(entry.id);
      if (id.startsWith("group/")) return { t: "g", ps: providersOf(id.slice(6), new Set()) };
      const slash = id.indexOf("/");
      const p = slash >= 0 ? id.slice(0, slash) : "";
      const m = slash >= 0 ? id.slice(slash + 1) : id;
      let n = 0;
      for (const row of rowList) {
        if (!row || String(row.providerId) !== p) continue;
        if ((row.models || []).some((x) => x && (String(x.id) === m || String(x.apiId) === m))) n++;
      }
      return { t: "m", p, m, n: n || 1 };
    });
  }
  return out;
}

// 父组规则（rules[].use / more / then）指向子路由组时，Magpie 的规则排序对
// 「与前面兄弟组共享的模型」不会使用子组自己的路由方式：
//   * provider/group.go 的 membersFound 按「先遇到的组」去重，共享模型只保留在
//     前面组的 Path/At 上，后面的组只记进 m.Also；
//   * gateway 的 planLevel 只递归 ms 里 Path[depth] 等于该子组的成员，共享模型
//     不在其中，子组的 routing 不会被规划；
//   * gateway/rules.go 的 ruleFirst：共享候选的 home[At] 为 false，rank 退回
//     规则目标组成员列表里的序号 —— 最终顺序就是子组 members 顺序。
// 结果：父组用 magpie 内建 order（或其他方式）+ 规则 use 子组时，子组预览里的
// IR 顺序对共享模型不会生效。本函数只做静态检测，供宿主/页面提示这种配置；
// 不改路由行为（IR 策略本身无法改变 Magpie 对共享模型的顺序）。
//
// 返回数组，仅列出确实有成员被前面兄弟组遮蔽的规则目标：
//   [{ id, rule, use, target, shadowed: [placed...], members: [placed...] }]
// rule 是 1 起的规则序号（与 Magpie 的 trace 一致）。
export function ruleTargetShadowing(groups, rows, options = {}) {
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const catalog = modelCatalog(rows, options);
  const usable = (g) => !!g && g.disabled !== true && g.hidden !== true && g.enabled !== false;

  // 按 Magpie 的成员展开顺序（members/match，placed 只在有 match 时重排；嵌套组
  // 就地展开）走一遍 parent，记录每个模型第一次出现在哪个直接成员名下。
  // owner 为 null 表示父组自己点名的直接模型。
  const ownersOf = (parent) => {
    const owners = new Map();
    const walk = (group, inside, stack) => {
      if (!usable(group) || stack.has(String(group.id))) return;
      stack.add(String(group.id));
      for (const entry of resolveGroupEntries(group, catalog, memberOptions(group)).entries) {
        const id = String(entry.id);
        if (id.startsWith("group/")) {
          const sub = byId.get(id.slice(6));
          if (!sub) continue;
          walk(sub, inside === null ? id.slice(6) : inside, stack);
        } else if (!owners.has(id)) {
          owners.set(id, inside);
        }
      }
      stack.delete(String(group.id));
    };
    walk(parent, null, new Set());
    return owners;
  };

  // 目标组自己展开出的模型顺序（与 Magpie 对成员的列表顺序一致，已去重）。
  const modelsOf = (group) => {
    const seen = new Set();
    const out = [];
    const walk = (g, stack) => {
      if (!usable(g) || stack.has(String(g.id))) return;
      stack.add(String(g.id));
      for (const entry of resolveGroupEntries(g, catalog, memberOptions(g)).entries) {
        const id = String(entry.id);
        if (id.startsWith("group/")) {
          const sub = byId.get(id.slice(6));
          if (sub) walk(sub, stack);
        } else if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      stack.delete(String(g.id));
    };
    walk(group, new Set());
    return out;
  };

  const out = [];
  for (const g of list) {
    if (!usable(g) || !Array.isArray(g.rules) || !g.rules.length) continue;
    const owners = ownersOf(g);
    g.rules.forEach((rule, index) => {
      if (!rule) return;
      const refs = [rule.use];
      if (Array.isArray(rule.more)) refs.push(...rule.more);
      if (Array.isArray(rule.then)) refs.push(...rule.then);
      const seen = new Set();
      for (const raw of refs) {
        const s = String(raw || "");
        if (!s.startsWith("group/") || seen.has(s)) continue;
        seen.add(s);
        const targetId = s.slice(6);
        const target = byId.get(targetId);
        if (!usable(target)) continue;
        const members = modelsOf(target);
        // 只有第一次出现位置不是该目标组的模型，才被 Magpie 按目标组成员列表
        // 顺序重排（见文件头的机制说明）。
        const shadowed = members.filter((id) => owners.has(id) && owners.get(id) !== targetId);
        if (!shadowed.length) continue;
        out.push({ id: String(g.id), rule: index + 1, use: s, target: targetId, shadowed, members });
      }
    });
  }
  return out;
}

// 把 ruleTargetShadowing 的结果变成给页面看的提示文本：父组一条、被遮蔽的目标子组一条，
// 按组 id 归拢。纯文本，页面用 esc 转义后显示。
export function ruleShadowNotices(shadowing, nameOf = (id) => String(id || "")) {
  const out = {};
  const push = (id, text) => { const key = String(id || ""); if (!key) return; (out[key] || (out[key] = [])).push(text); };
  let label = (id) => String(id || "");
  if (typeof nameOf === "function") label = (id) => { try { return String(nameOf(id) || id || ""); } catch { return String(id || ""); } };
  for (const item of Array.isArray(shadowing) ? shadowing : []) {
    if (!item) continue;
    const shadowed = Array.isArray(item.shadowed) ? item.shadowed : [];
    if (!shadowed.length) continue;
    const target = label(item.target), parent = label(item.id);
    push(item.id, "第 " + item.rule + " 条规则指向「" + target + "」：其中 " + shadowed.length + " 个模型与更早的兄弟组共享，实际会按「" + target + "」的成员列表顺序路由，不用它的 IR 方案。");
    push(item.target, "经「" + parent + "」第 " + item.rule + " 条规则进入本组时，其中 " + shadowed.length + " 个模型与更早的兄弟组共享，Magpie 会按本组的成员列表顺序路由，不用本组的 IR 方案（预览里的顺序对它们不生效）。");
  }
  return out;
}

// 配置名单，不是执行回执：排序策略的实例拿不到请求钩子的状态。
// 严格成员模式不把 placed 变成成员，只用当前启用目录展开 match/嵌套组。
export function buildChatOnlyByGroup(groups, rows, callLimits, scope = "all") {
  const strict = { strict: true };
  const list = (Array.isArray(groups) ? groups : []).filter((g) => g && g.id);
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const catalog = modelCatalog(rows, strict);
  const limits = callLimits && typeof callLimits === "object" ? callLimits : {};
  const chat = new Set();
  for (const entry of catalog) {
    // 组引用只有provider/model，不带账号；混合账号不能整体置后。
    // 所有提供该API模型的账号都明确仅聊天时才加入名单，避免首行顺序决定。
    const accountModels = (Array.isArray(rows) ? rows : []).filter(row => String(row.providerId) === entry.provider).flatMap(row => (row.models || []).filter(m => m.disabled !== true && m.off !== true && String(m.id || m.apiId) === entry.model));
    const resolved = accountModels.filter(m => typeof m.callLimit === "string");
    const limited = resolved.length ? resolved.length === accountModels.length && resolved.every(m => m.callLimit === "chat")
      : entry.aliases.some((id) => {
        const value = limits[entry.provider + "|" + id];
        return (typeof value === "string" ? value : value?.limit) === "chat";
      });
    if (limited) chat.add(entry.placed);
  }
  const out = {};
  for (const g of list) {
    if (g.hidden === true || g.disabled === true || g.enabled === false) continue;
    if (scope === "ir" && !/^(?:magpie-intelligent-routing|IR)\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(g.routing || ""))) continue;
    const keys = [...new Set(flattenGroup(g.id, byId, null, new Set(), catalog, strict)
      .filter((entry) => chat.has(entry.placed)).map((entry) => {
        const slash = entry.placed.indexOf("/");
        return entry.placed.slice(0, slash) + "|" + entry.placed.slice(slash + 1);
      }))];
    if (keys.length) Object.defineProperty(out, String(g.id), { value: keys, enumerable: true, configurable: true });
  }
  return out;
}

function has(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function sameModel(info, mid) {
  if (!info) return false;
  if (!mid) return true;
  if (info.model === mid || info.apiId === mid) return true;
  // 兼容旧数据：池中有时保存 apiId 或带供应商前缀的模型名。
  return String(info.model || "").endsWith("/" + mid) || String(info.apiId || "").endsWith("/" + mid);
}

// 预览优先使用模型级信息；旧 host 快照没有 modelInfo 时，才从现有
// 供应商池/供应商代表信息中找同模型的数据。找不到就保留 null。
function modelInfoFor(entry, group, routingData) {
  const i = entry.placed.indexOf("/");
  const pid = i < 0 ? entry.placed : entry.placed.slice(0, i);
  const mid = i < 0 ? "" : entry.placed.slice(i + 1);
  const modelInfo = routingData.modelInfo || {};
  let providerHasModelInfo = false;
  if (has(modelInfo, entry.placed)) return { pid, mid, info: modelInfo[entry.placed] };
  if (has(modelInfo, pid + "|" + mid)) return { pid, mid, info: modelInfo[pid + "|" + mid] };
  // placed 可能写 apiId，而 modelInfo 用内部模型 id 作键；按供应商和
  // info 中的 model/apiId/id 再匹配一次，仍找不到才走旧池兼容路径。
  for (const key of Object.keys(modelInfo)) {
    const sep = key.indexOf("|");
    if (sep < 0 || key.slice(0, sep) !== pid) continue;
    providerHasModelInfo = true;
    const info = modelInfo[key];
    if (info && (info.model === mid || info.apiId === mid || info.id === mid)) return { pid, mid, info };
  }
  // 新宿主已有该供应商的逐模型信息，但组里这个模型没有样本/未启用：
  // 必须保留未知指标，不能借另一个模型的续航冒充它。
  if (providerHasModelInfo) return { pid, mid, info: null };

  const pools = routingData.pools || {};
  const poolKeys = [];
  if (has(pools, "group/" + group.id)) poolKeys.push("group/" + group.id);
  for (const key of Object.keys(pools)) if (poolKeys.indexOf(key) < 0) poolKeys.push(key);
  for (const key of poolKeys) {
    const bag = pools[key];
    if (bag && sameModel(bag[pid], mid)) return { pid, mid, info: bag[pid] };
  }
  const providers = routingData.providers || {};
  if (sameModel(providers[pid], mid)) return { pid, mid, info: providers[pid] };
  // 旧快照没有 modelInfo 时，供应商代表信息是最后的兼容回退。
  // 即使代表模型不同也保留候选，不能因为缺少逐模型数据把它删掉。
  if (providers[pid]) return { pid, mid, info: providers[pid] };
  const groupBag = pools["group/" + group.id];
  if (groupBag && groupBag[pid]) return { pid, mid, info: groupBag[pid] };
  return { pid, mid, info: null };
}

function descriptor(g) {
  return {
    id: g.id,
    name: g.name || g.id,
    routing: g.routing || "order",
    affinity: g.affinity || "",
    context: g.context || 0,
  };
}

function visibleGroups(groups) {
  return (Array.isArray(groups) ? groups : []).filter((g) => g && g.hidden !== true && g.enabled !== false);
}

function splitPlaced(placed) {
  const s = String(placed);
  const i = s.indexOf("/");
  return { placed: s, provider: i < 0 ? s : s.slice(0, i), model: i < 0 ? "" : s.slice(i + 1) };
}

// 供宿主生成轻量 payload.previewGroups：返回可见组的完整模型清单，
// 但不读取 routingData、不建立策略，也不计算任何顺序。每个模型都保留，
// 包括同一供应商的多个模型和没有任何路由信息的条目。隐藏的、被停用的组
// 不出现；可见但没有任何模型的组仍会返回（models 为空数组）。
// 每个模型带 source：named（members 点名）、match（match 规则匹配到）、
// group（嵌套组展开出来的）。staleMembers 是点名单里当前模型目录没有的条目：
// magpie 仍然把它当成员，页面只提示、不拿它当 0，也不擅自删。
export function previewGroups(groups, rows, options = {}) {
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const catalog = modelCatalog(rows);
  return visibleGroups(list).map((g) => {
    const { stale } = resolveGroupEntries(g, catalog, options);
    return {
      ...descriptor(g),
      models: flattenGroup(g.id, byId, null, new Set(), catalog, options).map((entry) => {
        const parts = splitPlaced(entry.placed);
        return { placed: parts.placed, provider: parts.provider, model: parts.model, via: entry.via, source: entry.source, covered: entry.covered === true };
      }),
      staleMembers: [...new Set(stale)].filter((ref) => !String(ref).startsWith("group/")),
    };
  });
}

// 未传 groupId：只返回可见路由组描述，不摊平模型、不调用策略。
// 传入 groupId：返回单个完整预览；不存在时返回 null。
// 每条规则（含规则 4 排序）都把过滤后的全部候选按指标排进结果，而不是只
// 留一个最优：规则 4 只排序不淘汰。orders 是完整排列；rules[i] 逐条列出
// 该规则适用的全部模型（candidates）、尚未被更早规则占用的模型（remaining）
// 以及本规则实际排进的模型（selected）。预览与真实中间件同走 routing-core。
// 返回：
//   { id,name,routing,affinity,context,
//     models:[{placed,provider,model,via,source,info}],
//     orders:{slug:[modelIndex...]}, steps:{slug:[ruleIndex...]},
//     rules:{slug:[{index,candidates:[modelIndex...],remaining:[...],selected:[...]}]},
//     ruleOrders:{slug:[candidateIndexArray...]},
//     stages:{slug:[{index,input,billing,account,filter,sort,final}]},
//     fallback:{slug:[modelIndex...]}, randomized:{slug:boolean},
//     granularity:"model-simulation" }
// stages 是未被更早规则占用候选的四列流水线；sort 为避让前，final 为该
// 条候选在 orders 中的相对顺序。fallback 在 orders 的相对顺序中列出。
// 这是模型级模拟；真实中间件按成员的账号数把同一个模型展开成多个 seat
// （seat 只有供应商/账户 rest key，没有模型名），运行时按成员顺序用 groupLayout
// 把 seat 还原回模型。这里给策略的座次也按同一份成员顺序排，预览与真实下发
// 在模型级才一致；随机策略预览稳定，randomized 明确该差异。
export function computeRoutePreview({ routingData, groups, schemes, groupId, rows } = {}) {
  const data = routingData || {};
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const catalog = modelCatalog(rows);
  const enabled = (schemes || data.schemes || []).filter((s) => s && s.enabled !== false && s.slug);

  if (groupId == null) {
    return visibleGroups(list).map(descriptor);
  }
  const g = byId.get(String(groupId));
  if (!g) return null;

  const entries = flattenGroup(g.id, byId, null, new Set(), catalog);
  const models = entries.map((entry) => {
    const found = modelInfoFor(entry, g, data);
    return { placed: entry.placed, provider: found.pid, model: found.mid, via: entry.via, source: entry.source, info: found.info };
  });

  // Magpie 运行时按成员表顺序（带 match 的组按 placedIn(members+matched, placed)）
  // 展开成员；预览 models 仍按原显示顺序返回，但交给策略的 seat 按运行顺序，
  // 这样并列时的稳定排序也与真实请求一致。旧数据（只有 placed、没有 members/match）
  // 无法得知 magpie 成员顺序，保持原顺序。
  const runtimeIds = [];
  const seenRuntime = new Set();
  const walkRuntime = (group, stack) => {
    if (!group) return;
    const native = (Array.isArray(group.members) && group.members.length > 0) || (Array.isArray(group.match) && group.match.length > 0);
    if (!native || stack.has(group.id)) return;
    stack.add(group.id);
    const ordered = resolveGroupEntries(group, catalog, {
      strict: true, nativeMembers: true, keepMissing: false,
      ignorePlaced: !(Array.isArray(group.match) && group.match.length > 0),
    }).entries;
    for (const entry of ordered) {
      const id = String(entry.id);
      if (id.startsWith("group/")) { walkRuntime(byId.get(id.slice(6)), stack); continue; }
      if (!seenRuntime.has(id)) { seenRuntime.add(id); runtimeIds.push(id); }
    }
    stack.delete(group.id);
  };
  walkRuntime(g, new Set());
  const runtimeRank = new Map(runtimeIds.map((id, i) => [id, i]));
  const seatOrder = models.map((_, i) => i);
  if (runtimeRank.size) {
    seatOrder.sort((a, b) => {
      const ra = runtimeRank.has(models[a].placed) ? runtimeRank.get(models[a].placed) : Number.MAX_SAFE_INTEGER;
      const rb = runtimeRank.has(models[b].placed) ? runtimeRank.get(models[b].placed) : Number.MAX_SAFE_INTEGER;
      return ra - rb || a - b;
    });
  }

  // 每个模型使用独立的合成键；同一供应商的多个模型不会互相覆盖。
  const poolName = "preview/" + g.id;
  const bag = {};
  const seats = seatOrder.map((modelIndex) => {
    const model = models[modelIndex];
    const key = "preview-model/" + g.id + "/" + modelIndex;
    bag[key] = model.info;
    return {
      key,
      provider: model.provider,
      model: model.model,
      account: model.info && model.info.account ? model.info.account : model.provider,
    };
  });
  const pools = { ...(data.pools || {}), [poolName]: bag };
  const groupAbilitySources = { ...(data.groupAbilitySources || {}), [poolName]: g.abilitySource || data.groupAbilitySources?.["group/" + g.id] || "abilityIndex" };
  const strategies = make({ ...data, pools, groupAbilitySources, schemes: enabled });

  const orders = {}, steps = {}, rules = {}, ruleOrders = {}, stages = {}, fallback = {}, randomized = {};
  for (const sc of enabled) {
    const fn = strategies[sc.slug];
    if (!fn) {
      orders[sc.slug] = models.map((_, index) => index);
      steps[sc.slug] = models.map(() => -1);
      rules[sc.slug] = [];
      ruleOrders[sc.slug] = [];
      stages[sc.slug] = [];
      fallback[sc.slug] = models.map((_, index) => index);
      randomized[sc.slug] = false;
      continue;
    }
    try {
      const got = typeof fn.explain === "function" ? fn.explain(poolName, seats) : { seq: fn(poolName, seats), steps: [], rules: [] };
      // explain 返回的是 seat 下标；换成 models 下标，保持预览数据的既有契约。
      const fromSeat = (idx) => seatOrder[idx];
      const seq = (got.seq || []).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < models.length).map(fromSeat);
      orders[sc.slug] = seq;
      stages[sc.slug] = (got.stages || []).map((stage) => ({
        index: stage.index, input: stage.input.map(fromSeat), billing: stage.billing.map(fromSeat),
        account: stage.account.map(fromSeat), filter: stage.filter.map(fromSeat), sort: stage.sort.map(fromSeat), final: stage.final.map(fromSeat),
      }));
      fallback[sc.slug] = (got.fallback || []).map(fromSeat);
      randomized[sc.slug] = got.randomized === true;
      steps[sc.slug] = seq.map((_, position) => got.steps && got.steps[position] != null ? got.steps[position] : -1);
      const reports = (got.rules || []).map((rule) => ({
        index: rule.index,
        candidates: (rule.candidates || []).map(fromSeat),
        remaining: (rule.remaining || []).map(fromSeat),
        selected: (rule.selected || []).map(fromSeat),
      }));
      rules[sc.slug] = reports;
      ruleOrders[sc.slug] = reports.map((rule) => rule.candidates.slice());
    } catch {
      orders[sc.slug] = models.map((_, index) => index);
      steps[sc.slug] = models.map(() => -1);
      rules[sc.slug] = [];
      ruleOrders[sc.slug] = [];
      stages[sc.slug] = [];
      fallback[sc.slug] = models.map((_, index) => index);
      randomized[sc.slug] = false;
    }
  }

  return { ...descriptor(g), models, orders, steps, rules, ruleOrders, stages, fallback, randomized, granularity: "model-simulation" };
}
