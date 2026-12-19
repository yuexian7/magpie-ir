// Rank the complete library, never just the available accounts or route group.
import { ABILITY_SOURCES, libraryAbilityScores } from './ability-sources.mjs';

export function isRankingVariant(model) {
  const names = [model?.name, model?.id, model?.apiId, model?.canonicalModelId, model?.sourceKey];
  return names.some(name => /(?:^|[\s/_.()\[\]-])(?:fast|high[\s_-]*speed|ultra[\s_-]*speed|legal|health[\s_-]*care|medical|mopd)(?=$|[\s/_.()\[\]-])/i.test(String(name || '')));
}

export function rankModelLibrary(library) {
  const models = library?.models || [];
  for (const model of models) model.abilityRanks = {};
  const eligible = models.filter(model => !isRankingVariant(model));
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
