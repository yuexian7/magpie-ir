// Shared ability sources. Manual index scores are display-only; routing uses ranks.
export const ABILITY_SOURCES = {
  abilityIndex: { name: "能力指数" },
  intelligenceScore: { name: "智力 · 综合分" },
  productivityScore: { name: "生产 · 综合分" },
  coding: { name: "编程" },
  reasoning: { name: "推理" },
  agentic: { name: "智能体" },
  knowledge: { name: "知识" },
  safety: { name: "安全与校准" },
  multimodal: { name: "多模态" },
  software: { name: "软件工程" },
  visual: { name: "视觉生成" },
  agentWorkflow: { name: "Agent 工作流" },
  dataAnalysis: { name: "数据分析" },
  deepResearch: { name: "深度研究" },
  contentCreation: { name: "内容创作" },
};

const finiteNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
const intellectKeys = ["coding", "reasoning", "agentic", "knowledge", "safety", "multimodal"];
const productionKeys = ["software", "visual", "agentWorkflow", "dataAnalysis", "deepResearch", "contentCreation"];

export function normalizeAbilitySource(raw) {
  return typeof raw === "string" && Object.prototype.hasOwnProperty.call(ABILITY_SOURCES, raw) ? raw : "abilityIndex";
}

export function abilityValue(info, source) {
  const key = normalizeAbilitySource(source);
  if (!info) return null;
  // Do not substitute the library index: intelligence preserves manual totals.
  if (key === "abilityIndex") return finiteNumber(info.intelligence);
  return finiteNumber(info.abilityScores && info.abilityScores[key]);
}

// Routing reads ranks only; manual index values remain display-only.
export function abilityRankValue(info, source) {
  const value = finiteNumber(info && info.abilityRanks && info.abilityRanks[normalizeAbilitySource(source)]);
  return value != null && value >= 1 && Math.floor(value) === value ? value : null;
}

export function libraryAbilityScores(entry) {
  const model = entry || {};
  const dimensions = model.dimensions || {};
  const intellect = dimensions.intellect || {};
  const production = dimensions.production || {};
  const scores = {
    abilityIndex: finiteNumber(model.abilityIndex),
    intelligenceScore: finiteNumber(model.intelligenceScore),
    productivityScore: finiteNumber(model.productivityScore),
  };
  intellectKeys.forEach((key) => { scores[key] = finiteNumber(intellect[key]); });
  productionKeys.forEach((key) => { scores[key] = finiteNumber(production[key]); });
  return scores;
}
