// Resolve identical classification inputs for refresh previews and explicit group commits.
import { resolveRealModel, modelMetrics } from "./model-library.mjs";
import { scoreOf, syncAbilityScores } from "./ability.mjs";
export function enrichClassificationRows(rows, options, library, syncedScores) {
  const actualModels = options?.actualModels || {};
  const scores = syncedScores || syncAbilityScores(options?.abilityScores, library).scores;
  for (const r of rows || []) for (const m of r.models || []) {
    const rep = actualModels[r.providerId + "||" + (m.apiId || m.id)] || actualModels[r.providerId + "||" + m.id] || actualModels[r.key + "|" + m.id] || null;
    m.actual = rep && rep.id ? { id: String(rep.id), name: String(rep.name || rep.id), at: Number(rep.at) || 0 } : null;
    const probe = m.actual ? { ...m, id: m.actual.id, apiId: m.actual.id, name: m.actual.name } : m;
    const matched = resolveRealModel(m, library, m.actual);
    m.realModel = matched.model;
    m.realModelAutomatic = matched.automatic;
    m.providerContext = m.context ?? null;
    m.realModelCandidates = matched.candidates;
    const lib = matched.model;
    const metrics = modelMetrics(m.actual ? { free: m.free, context: lib?.context } : probe, lib);
    const manual = scoreOf(r.providerId, m.apiId, scores) ?? scoreOf(r.providerId, m.id, scores);
    for (const key of ["price", "inputPrice", "outputPrice"]) m[key] = m.type === "free" ? 0 : metrics[key];
    m.libraryAbility = metrics.intelligence;
    m.abilityScores = metrics.abilityScores;
    m.intelligence = manual != null ? manual : metrics.intelligence;
    m.abilitySource = manual != null ? "manual" : metrics.intelligence != null ? "library" : "";
    for (const key of ["context", "libraryId", "releaseDate", "releasedAt"]) m[key] = metrics[key];
  }
  return rows;
}
