// Shared routing ability sources. Manual scores apply only to the total index.
export const ABILITY_SOURCES = {
  abilityIndex: { name: "总能力指数" },
  intelligenceScore: { name: "智力综合" },
  productivityScore: { name: "应用综合" },
  coding: { name: "编程" },
  reasoning: { name: "推理" },
  agentic: { name: "智能体能力" },
  knowledge: { name: "知识" },
  safety: { name: "安全" },
  multimodal: { name: "多模态" },
  software: { name: "代码工程" },
  visual: { name: "视觉" },
  agentWorkflow: { name: "智能体工作流" },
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
