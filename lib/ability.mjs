// 能力指数的人工基准与模型库依赖。
//
// 续航页允许给模型填 0–100 的能力指数。没有填的时候仍按模型库成绩显示；
// 一旦填了，就以“最接近该分数的模型库条目”作为依赖。模型库下次更新时，
// 用依赖条目分数的变化比例同步人工值：A=60、依赖 B=59；B 降到 57 时，
// A = round(57 / 59 * 60) = 58；随后重新挑选最接近 58 的条目作为新依赖。
//
// 依赖只保存稳定的 sourceKey/canonicalModelId/id，不保存数组下标；供应商或
// 账号暂时停用不会删除这里的记录。

const MAX = 100;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const clamp = (v) => Math.max(0, Math.min(MAX, Math.round(v)));

export function abilityKey(providerId, modelId) {
  const p = String(providerId || "").trim();
  const m = String(modelId || "").trim();
  return p && m ? p + "|" + m : "";
}

function dependencyKey(entry) {
  return String(entry?.sourceKey || entry?.canonicalModelId || entry?.id || "").trim();
}

function dependencyScore(entry) {
  return finite(entry?.abilityIndex) ? entry.abilityIndex : null;
}

function namesOf(entry) {
  return [entry?.sourceKey, entry?.canonicalModelId, entry?.id].map((x) => String(x || "").trim()).filter(Boolean);
}

function isExcluded(entry, excluded) {
  if (!excluded) return false;
  const own = new Set([excluded.modelId, excluded.model].map((x) => String(x || "").trim()).filter(Boolean));
  if (!own.size) return false;
  return namesOf(entry).some((name) => own.has(name) || own.has(name.slice(name.lastIndexOf("/") + 1)));
}

function findDependency(library, key, excluded) {
  const wanted = String(key || "").trim();
  if (!wanted) return null;
  for (const entry of library?.models || []) {
    if (isExcluded(entry, excluded)) continue;
    if (!namesOf(entry).includes(wanted)) continue;
    if (dependencyScore(entry) == null) continue;
    return entry;
  }
  return null;
}

function closestDependency(library, score, excluded) {
  if (!library || !Array.isArray(library.models) || !finite(score)) return null;
  let best = null, bestDistance = Infinity, bestKey = "";
  for (const entry of library.models || []) {
    const value = dependencyScore(entry);
    const key = dependencyKey(entry);
    if (value == null || !key || isExcluded(entry, excluded)) continue;
    const distance = Math.abs(value - score);
    if (distance < bestDistance || (distance === bestDistance && key < bestKey)) {
      best = entry; bestDistance = distance; bestKey = key;
    }
  }
  return best;
}

export function normalizeAbilityScores(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !value || typeof value !== "object") continue;
    if (!finite(value.value)) continue;
    const record = {
      value: clamp(value.value),
      providerId: String(value.providerId || ""),
      modelId: String(value.modelId || ""),
      depKey: String(value.depKey || ""),
      depScore: finite(value.depScore) ? value.depScore : null,
    };
    if (finite(value.at)) record.at = Number(value.at);
    out[key] = record;
  }
  return out;
}

// 返回 { scores, changed }。不会因为当前供应商已关闭而删记录；只更新有依赖
// 且依赖仍在模型库中的条目。
export function syncAbilityScores(raw, library, now = Date.now()) {
  const scores = normalizeAbilityScores(raw);
  let changed = false;
  for (const [key, record] of Object.entries(scores)) {
    const excluded = { modelId: record.modelId, model: record.modelId };
    const oldScore = record.value;
    let next = oldScore;
    if (record.depKey && finite(record.depScore) && record.depScore > 0) {
      const dep = findDependency(library, record.depKey, excluded);
      const current = dep ? dependencyScore(dep) : null;
      if (current != null && current > 0 && current !== record.depScore) {
        next = clamp(oldScore * current / record.depScore);
      }
    }
    record.value = next;
    const closest = closestDependency(library, next, excluded);
    const depKey = closest ? dependencyKey(closest) : "";
    const depScore = closest ? dependencyScore(closest) : null;
    if (record.value !== oldScore || record.depKey !== depKey || record.depScore !== depScore) changed = true;
    record.depKey = depKey;
    record.depScore = depScore;
    if (changed && record.at == null) record.at = now;
    scores[key] = record;
  }
  return { scores, changed };
}

export function scoreOf(providerId, modelId, raw) {
  const key = abilityKey(providerId, modelId);
  const value = normalizeAbilityScores(raw)[key];
  return value ? value.value : null;
}

export function setAbilityScore(raw, providerId, modelId, value, library, now = Date.now()) {
  const scores = normalizeAbilityScores(raw);
  const key = abilityKey(providerId, modelId);
  if (!key) return { scores, changed: false, key: "" };
  if (value == null || value === "" || !finite(Number(value))) {
    if (!scores[key]) return { scores, changed: false, key };
    delete scores[key];
    return { scores, changed: true, key };
  }
  const score = clamp(Number(value));
  const closest = closestDependency(library, score, { modelId });
  scores[key] = {
    value: score,
    providerId: String(providerId || ""),
    modelId: String(modelId || ""),
    depKey: closest ? dependencyKey(closest) : "",
    depScore: closest ? dependencyScore(closest) : null,
    at: now,
  };
  return { scores, changed: true, key };
}

export function describedScore(record) {
  if (!record || !finite(record.value)) return "";
  if (record.depKey && finite(record.depScore)) return record.value + "（依赖 " + record.depKey + " · " + record.depScore.toFixed(1) + "）";
  return String(record.value);
}
