// 「预览路由顺序」的计算：只摊平并计算调用方选中的路由组，
// 再复用 routing-core.mjs 的策略，保证预览与真实中间件使用同一套规则。
//
// 每个模型都是独立候选，包括同一供应商的多个模型。运行时中间件的
// 池子仍是供应商级；这里的池子只为预览建立，不会写回 routing.mjs。
import { make } from "../routing-core.mjs";

// 嵌套路由组：magpie 的组可以靠 members 引用别的组（"group/<id>"），
// 也可能在 placed 里写成 "group/<id>"。展开时一路摊到底，同时记住
// 模型从哪个直接子组进来。seen 只用于当前递归栈，避免循环引用。
export function flattenGroup(gid, byId, via, seen) {
  const g = byId.get(String(gid));
  if (!g || seen.has(String(gid))) return [];
  seen.add(String(gid));
  const out = [];
  const addSub = (raw) => {
    const s = String(raw);
    const sub = s.replace(/^group\//, "");
    for (const x of flattenGroup(sub, byId, byId.get(sub)?.name || sub, seen)) out.push(x);
  };
  for (const placed of g.placed || []) {
    const s = String(placed);
    if (s.startsWith("group/")) addSub(s);
    else out.push({ placed: s, via: via || null });
  }
  for (const mem of g.members || []) addSub(mem);
  seen.delete(String(gid));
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
export function previewGroups(groups) {
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  return visibleGroups(list).map((g) => ({
    ...descriptor(g),
    models: flattenGroup(g.id, byId, null, new Set()).map((entry) => {
      const parts = splitPlaced(entry.placed);
      return { placed: parts.placed, provider: parts.provider, model: parts.model, via: entry.via };
    }),
  }));
}

// 未传 groupId：只返回可见路由组描述，不摊平模型、不调用策略。
// 传入 groupId：返回单个完整预览；不存在时返回 null。
// 每条规则（含规则 4 排序）都把过滤后的全部候选按指标排进结果，而不是只
// 留一个最优：规则 4 只排序不淘汰。orders 是完整排列；rules[i] 逐条列出
// 该规则适用的全部模型（candidates）、尚未被更早规则占用的模型（remaining）
// 以及本规则实际排进的模型（selected）。预览与真实中间件同走 routing-core。
// 返回：
//   { id,name,routing,affinity,context,
//     models:[{placed,provider,model,via,info}],
//     orders:{slug:[modelIndex...]}, steps:{slug:[ruleIndex...]},
//     rules:{slug:[{index,candidates:[modelIndex...],remaining:[...],selected:[...]}]},
//     ruleOrders:{slug:[candidateIndexArray...]} }
export function computeRoutePreview({ routingData, groups, schemes, groupId } = {}) {
  const data = routingData || {};
  const list = Array.isArray(groups) ? groups : [];
  const byId = new Map(list.map((g) => [String(g.id), g]));
  const enabled = (schemes || data.schemes || []).filter((s) => s && s.enabled !== false && s.slug);

  if (groupId == null) {
    return visibleGroups(list).map(descriptor);
  }
  const g = byId.get(String(groupId));
  if (!g) return null;

  const entries = flattenGroup(g.id, byId, null, new Set());
  const models = entries.map((entry) => {
    const found = modelInfoFor(entry, g, data);
    return { placed: entry.placed, provider: found.pid, model: found.mid, via: entry.via, info: found.info };
  });

  // 每个模型使用独立的合成键；同一供应商的多个模型不会互相覆盖。
  const poolName = "preview/" + g.id;
  const bag = {};
  const seats = models.map((model, index) => {
    const key = "preview-model/" + g.id + "/" + index;
    bag[key] = model.info;
    return {
      key,
      provider: model.provider,
      model: model.model,
      account: model.info && model.info.account ? model.info.account : model.provider,
    };
  });
  const pools = { ...(data.pools || {}), [poolName]: bag };
  const strategies = make({ ...data, pools, schemes: enabled });

  const orders = {}, steps = {}, rules = {}, ruleOrders = {};
  for (const sc of enabled) {
    const fn = strategies[sc.slug];
    if (!fn) {
      orders[sc.slug] = models.map((_, index) => index);
      steps[sc.slug] = models.map(() => -1);
      rules[sc.slug] = [];
      ruleOrders[sc.slug] = [];
      continue;
    }
    try {
      const got = typeof fn.explain === "function" ? fn.explain(poolName, seats) : { seq: fn(poolName, seats), steps: [], rules: [] };
      const seq = (got.seq || []).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < models.length);
      orders[sc.slug] = seq;
      steps[sc.slug] = seq.map((_, position) => got.steps && got.steps[position] != null ? got.steps[position] : -1);
      const reports = (got.rules || []).map((rule) => ({
        index: rule.index,
        candidates: (rule.candidates || []).slice(),
        remaining: (rule.remaining || []).slice(),
        selected: (rule.selected || []).slice(),
      }));
      rules[sc.slug] = reports;
      ruleOrders[sc.slug] = reports.map((rule) => rule.candidates.slice());
    } catch {
      orders[sc.slug] = models.map((_, index) => index);
      steps[sc.slug] = models.map(() => -1);
      rules[sc.slug] = [];
      ruleOrders[sc.slug] = [];
    }
  }

  return { ...descriptor(g), models, orders, steps, rules, ruleOrders };
}
