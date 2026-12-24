// 路由组批量方案：纯函数生成与提交，宿主只负责原子写 providers.json。
import { createModelIndex, modelKey, modelMetrics } from "./model-library.mjs";
import { priceTier, abilityTier } from "./classification.mjs";
import { modelRef } from "./model-refs.mjs";
import { rankModelLibrary } from "./ability-ranks.mjs";
import { ABILITY_SOURCES, abilityRankValue } from "./ability-sources.mjs";

export const GROUP_MODES = [
  { id: "model", name: "按模型名" },
  { id: "price", name: "按价格档" },
  { id: "ability", name: "按能力排名档" },
  { id: "intelligence", name: "按模型智力排名" },
  { id: "productivity", name: "按应用场景排名" },
];
export const INTELLECT = [
  "intelligenceScore", "coding", "reasoning", "agentic", "knowledge", "safety", "multimodal",
].map(key => [key, key === "intelligenceScore" ? ABILITY_SOURCES[key].name : "智力 · " + ABILITY_SOURCES[key].name]);
export const PRODUCTION = [
  "productivityScore", "software", "visual", "agentWorkflow", "dataAnalysis", "deepResearch", "contentCreation",
].map(key => [key, key === "productivityScore" ? ABILITY_SOURCES[key].name : "生产 · " + ABILITY_SOURCES[key].name]);
export const DEFAULT_GROUP_CONFIG = {
  // 裸 slug 由页面/宿主折算成当前插件前缀 + "/<slug>"；不能写死 IR/。
  routing: "smart", affinity: "turn", context: 0,
  levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], unlists: true,
};
export function defaultGroupPlan(existing = []) {
  const used = new Set(existing.map((p) => p.name));
  let n = 1; while (used.has("路由组方案 " + n)) n++;
  return { id: "gp-" + Math.random().toString(36).slice(2, 10), name: "路由组方案 " + n,
    mode: "model", useGroups: false, collapsed: true, config: sanitizeGroupConfig() };
}
export function normalizeGroupPlans(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p) => p && typeof p === "object").map((p) => ({
    id: String(p.id || "gp-" + Math.random().toString(36).slice(2, 10)),
    name: String(p.name || "路由组方案").trim().slice(0, 60) || "路由组方案",
    mode: GROUP_MODES.some((m) => m.id === p.mode) ? p.mode : "model",
    useGroups: p.useGroups === true, collapsed: p.collapsed !== false,
    selectedGroupIds: Array.isArray(p.selectedGroupIds) ? p.selectedGroupIds.map(String) : null,
    config: sanitizeGroupConfig(p.config),
  }));
}
export function sanitizeGroupConfig(raw) {
  const c = { ...DEFAULT_GROUP_CONFIG, ...(raw || {}) };
  c.routing = String(c.routing || "order");
  c.affinity = ["", "session", "turn", "off", "strict"].includes(c.affinity) ? c.affinity : "turn";
  c.context = c.context === -1 || c.context === "-1" ? -1 : Math.max(0, Math.min(10_000_000, Math.round(Number(c.context) || 0)));
  c.levels = Array.isArray(c.levels) ? c.levels.map(String).filter((x) => DEFAULT_GROUP_CONFIG.levels.includes(x)) : [...DEFAULT_GROUP_CONFIG.levels];
  if (!c.levels.length) c.levels = [...DEFAULT_GROUP_CONFIG.levels];
  c.unlists = c.unlists !== false;
  return c;
}
const FAMILIES = [
  ["GPT", /(?:^|[^a-z])(gpt|o[1345])(?:[- ._]|$)/i, "*gpt*"],
  ["Claude", /claude|anthropic/i, "*claude*"],
  ["Gemini", /gemini|google/i, "*gemini*"],
  ["DeepSeek", /deepseek|(?:^|[^a-z])dfmodel(?:$|[^a-z])/i, "*deepseek*"],
  ["Kimi", /kimi|moonshot/i, "*kimi*"],
  ["GLM", /(?:^|[^a-z])glm|chatglm|zhipu/i, "*glm*"],
  ["Qwen", /qwen|tongyi/i, "*qwen*"],
  ["Doubao", /doubao|seed[- ._]?\d|ark/i, "*doubao*"],
  ["Grok", /grok/i, "*grok*"], ["Llama", /llama/i, "*llama*"],
  ["Mistral", /mistral|mixtral|codestral/i, "*mistral*"],
  ["MiniMax", /minimax/i, "*minimax*"], ["Raccoon", /raccoon/i, "*raccoon*"],
  ["SenseNova", /sensenova|sensechat/i, "*sensenova*"], ["MiMo", /(?:^|[^a-z])mimo/i, "*mimo*"],
  ["Hunyuan", /hunyuan|hy\d/i, "*hunyuan*"], ["ERNIE", /ernie|文心/i, "*ernie*"],
  ["Gemma", /gemma/i, "*gemma*"], ["Command", /command[- ._]?[ar]/i, "*command*"],
];
function entryModels(rows, library) {
  rankModelLibrary(library);
  const index = createModelIndex(library);
  const out = [];
  for (const row of rows || []) for (const m of row.models || []) {
    if (m.disabled || m.off) continue;
    const lib = (library?.models || []).find(x=>x.id===(m.realModel?.id || m.libraryId)) || index.lookup(m);
    const manualEntry = m.actual?.id ? (library?.models || []).find(x => x.id === m.actual.id || x.canonicalModelId === m.actual.id) : null;
    const metrics = modelMetrics(manualEntry ? { free: m.free, context: m.context } : m, lib);
    for (const key of ["price", "inputPrice", "outputPrice", "intelligence"]) if (Object.prototype.hasOwnProperty.call(m, key)) metrics[key] = m[key];
    out.push({ row, model: m, lib, metrics,
      placed: modelRef(row, m) });
  }
  return out;
}
function cleanModelName(e) {
  if (e.lib?.name) return e.lib.name;
  const raw = String(e.model.name || e.model.id || "模型").trim();
  if (/^(auto|default|ultimate|hmodel|flash)$/i.test(raw)) return e.row.providerName + " · " + raw;
  return raw;
}
function modelIdentity(e) {
  if (e.lib) return "lib:" + e.lib.id;
  const text = [e.model.id, e.model.apiId, e.model.name, e.lib?.name].filter(Boolean).join(" ");
  for (const [name, re] of FAMILIES) if (re.test(text)) {
    // 同家族不同版本不能全部混在一起；名称仍参与版本区分。
    const version = String(e.model.name || e.model.id).toLowerCase().replace(/[-_.\s]/g, "");
    return "family:" + name + ":" + modelKey(version);
  }
  return "name:" + modelKey(cleanModelName(e));
}
function matchFor(name, entries, mode) {
  if (mode !== "model") return [];
  const patterns = [], seen = new Set();
  for (const e of entries || []) {
    const aliases = [e.lib?.canonicalModelId, e.lib?.id, e.model.apiId, e.model.id, e.lib?.name, e.model.name, name];
    for (const raw of aliases) {
      const value = String(raw || "").trim();
      // 不把模型名里原有的 glob 元字符当成新表达式；placed 始终保留精确成员。
      if (value.length < 2 || /[*?\[\]]/.test(value)) continue;
      const pattern = "*" + value + "*";
      if (!seen.has(pattern)) { seen.add(pattern); patterns.push(pattern); }
      if (patterns.length >= 4) return patterns;
    }
  }
  return patterns;
}
function dimensionScore(e, mode, key) {
  return abilityRankValue(e.metrics, key);
}
function shortHash(value) {
  let h = 2166136261;
  for (const ch of String(value)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
function makeGroup(plan, key, name, entries) {
  const sorted = plan.mode === "intelligence" || plan.mode === "productivity"
    ? entries.slice() : entries.slice().sort((a, b) => String(a.placed).localeCompare(String(b.placed)));
  const id = "ir-" + plan.id.replace(/[^A-Za-z0-9_-]/g, "") + "-" + key.replace(/[^A-Za-z0-9_-]+/g, "-");
  return { id, name, members: null, match: matchFor(name, sorted, plan.mode), placed: sorted.map((e) => e.placed), ...sanitizeGroupConfig(plan.config) };
}
export function previewGroupPlan(plan, { rows = [], currentGroups = [], library = null, classification = null } = {}) {
  if (plan.useGroups) {
    const visible = currentGroups.filter((g) => g && g.id && !g.hidden && g.name && Array.isArray(g.placed));
    const byModel = new Map();
    for (const e of entryModels(rows, library)) {
      const identity = modelIdentity(e);
      if (!byModel.has(identity)) byModel.set(identity, new Set());
      byModel.get(identity).add(modelKey(e.lib?.name || e.model.name));
    }
    return visible.filter((g) => byModel.has("name:" + modelKey(g.name)) || [...byModel.values()].some((set) => set.has(modelKey(g.name))) || (plan.selectedGroupIds || []).includes(g.id))
      .map((g) => ({ id: g.id, name: g.name, existing: true, placed: [...g.placed], count: g.placed.length }));
  }
  const entries = entryModels(rows, library);
  const groups = new Map();
  const put = (key, name, list) => { if (list.length) groups.set(key, makeGroup(plan, key, name, list)); };
  if (plan.mode === "model") {
    const bag = new Map();
    for (const e of entries) { const id = modelIdentity(e); if (!bag.has(id)) bag.set(id, []); bag.get(id).push(e); }
    for (const [id, list] of bag) put("model-" + shortHash(id), cleanModelName(list[0]), list);
  } else if (plan.mode === "price") {
    const tier = (e) => priceTier({ ...e.metrics, type: e.model.type, free: e.model.free }, classification);
    put("price-high", "高价格模型", entries.filter((e) => tier(e) === "pricey"));
    put("price-mid", "中价格模型", entries.filter((e) => tier(e) === "mid"));
    put("price-low", "低价格模型", entries.filter((e) => tier(e) === "cheap"));
    put("price-unknown", "价格未知模型", entries.filter((e) => tier(e) == null));
  } else if (plan.mode === "ability") {
    const tier = (e) => abilityTier({ abilityRank: abilityRankValue(e.metrics, "abilityIndex"), abilityScore: e.metrics.intelligence }, classification);
    put("ability-high", "强能力模型", entries.filter((e) => tier(e) === "strong"));
    put("ability-mid", "中能力模型", entries.filter((e) => tier(e) === "mid"));
    put("ability-low", "弱能力模型", entries.filter((e) => tier(e) === "weak"));
    put("ability-unknown", "能力未知模型", entries.filter((e) => tier(e) == null));
  } else {
    const dims = plan.mode === "intelligence" ? INTELLECT : PRODUCTION;
    for (const [key, name] of dims) {
      const list = entries.filter((e) => dimensionScore(e, plan.mode, key) != null)
        .sort((a, b) => dimensionScore(a, plan.mode, key) - dimensionScore(b, plan.mode, key) || a.placed.localeCompare(b.placed));
      put(plan.mode + "-" + key, name, list);
    }
  }
  return [...groups.values()];
}
export function comparableGroup(g) {
  const out = {};
  for (const k of Object.keys(g || {}).sort()) if (k !== "routedAt") out[k] = g[k];
  return out;
}
export function externallyModified(plan, currentGroups, snapshots) {
  return (snapshots || []).some((saved) => {
    const cur = currentGroups.find((g) => g.id === saved.id);
    return !cur || JSON.stringify(comparableGroup(cur)) !== JSON.stringify(comparableGroup(saved));
  });
}
export function commitGroupPlans(providersJson, plans, snapshots, context) {
  const next = JSON.parse(JSON.stringify(providersJson || {}));
  const oldIds = new Set(Object.values(snapshots || {}).flat().map((g) => g.id));
  const current = Array.isArray(next.groups) ? next.groups : [];
  next.groups = current.filter((g) => !oldIds.has(g.id));
  next.groupOrder = (Array.isArray(next.groupOrder) ? next.groupOrder : []).filter((id) => !oldIds.has(id));
  const newSnapshots = {};
  for (const plan of plans || []) {
    const generated = previewGroupPlan(plan, { ...context, currentGroups: current });
    if (plan.useGroups) {
      const wanted = new Set(generated.map((g) => g.id));
      newSnapshots[plan.id] = [];
      for (const g of next.groups) if (wanted.has(g.id)) {
        Object.assign(g, sanitizeGroupConfig(plan.config));
        newSnapshots[plan.id].push(JSON.parse(JSON.stringify(g)));
      }
      continue;
    }
    newSnapshots[plan.id] = generated;
    next.groups.push(...generated);
    next.groupOrder.push(...generated.map((g) => g.id));
  }
  return { providersJson: next, snapshots: newSnapshots };
}
