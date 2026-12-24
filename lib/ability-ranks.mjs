// Rank the recent library, never just the available accounts or route group.
import { ABILITY_SOURCES, libraryAbilityScores } from './ability-sources.mjs';

// “最近 1 年”是滚动窗口：旧模型不再参与名次，避免早已下线的型号长期占榜。
export const RANK_WINDOW_DAYS = 365;

export function rankingReleasedAt(model) {
  const numeric = Number(model?.releasedAt);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const text = String(model?.releaseDate || '');
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isRankingVariant(model) {
  const names = [model?.name, model?.id, model?.apiId, model?.canonicalModelId, model?.sourceKey];
  return names.some(name => /(?:^|[\s/_.()\[\]-])(?:fast|high[\s_-]*speed|ultra[\s_-]*speed|legal|health[\s_-]*care|medical|mopd)(?=$|[\s/_.()\[\]-])/i.test(String(name || '')));
}

export function rankModelLibrary(library, { now = Date.now(), days = RANK_WINDOW_DAYS } = {}) {
  const models = library?.models || [];
  for (const model of models) model.abilityRanks = {};
  const cutoff = now - days * 86400000;
  const eligible = models.filter(model => {
    if (isRankingVariant(model)) return false;
    const released = rankingReleasedAt(model);
    // 日期缺失只可能是旧缓存：保留旧行为，避免一次升级把整库名次清空。
    if (released == null) return true;
    // 未来日期尚未发布，同样不能提前占榜。
    return released >= cutoff && released <= now;
  });
  const scores = new Map(eligible.map(model => [model, libraryAbilityScores(model)]));
  for (const source of Object.keys(ABILITY_SOURCES)) {
    // Multiple provider listings of one canonical model consume one position.
    const identities = new Map();
    for (const model of eligible) {
      const score = scores.get(model)[source];
      if (score == null) continue;
      const identity = String(model.canonicalModelId || model.sourceKey || model.id);
      const old = identities.get(identity);
      if (old == null || score > old) identities.set(identity, score);
    }
    const ordered = [...identities.values()].sort((a, b) => b - a);
    const ranks = new Map();
    ordered.forEach((score, index) => { if (!ranks.has(score)) ranks.set(score, index + 1); });
    for (const model of eligible) {
      if (scores.get(model)[source] == null) continue;
      const score = identities.get(String(model.canonicalModelId || model.sourceKey || model.id));
      // Competition ranking: equal scores share a rank; zero is a valid score.
      model.abilityRanks[source] = ranks.get(score);
    }
  }
  return library;
}
