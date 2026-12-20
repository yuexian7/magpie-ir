// Model-name series parser shared by the picker UI and host auto-add sync.
// Naming rule: the first word is the vendor. The first later numeric or
// alphanumeric word is the version, unless it is a parameter-size tier
// (35B/2.4T) or a local-model architecture suffix (A3B/a95b).
const TIER_WORDS = new Set([
  "luna", "astra", "neon", "pro", "flash", "lite", "max", "ultra", "mini",
  "plus", "turbo", "turbol", "sol", "terra", "small", "medium", "large",
  "air", "bolt", "super", "nano", "spark", "cyber",
 ].join(",").split(",").map((v) => v.trim()).filter(Boolean));
const SUFFIX_WORDS = new Set([
  "health", "healthcare", "preview", "priview", "prime", "next", "legal",
  "latest", "fast", "ultraspeed", "mopd", "vl", "omni", "instruct",
  "vision", "highspeed", "full", "open", "chat", "audio", "image",
  "multimodal", "search", "research", "tools", "tool",
 ].join(",").split(",").map((v) => v.trim()).filter(Boolean));
function sourceText(model) {
  if (typeof model === "string") return model;
  return String(model?.name || model?.id || model?.canonicalModelId || "");
}
function tokensOf(model) {
  return sourceText(model)
    .replace(/[^\p{L}\p{N}.]+/gu, " ")
    .split(/\s+/)
    .map((token) => token.replace(/^\.+|\.+$/g, ""))
    .filter(Boolean);
}
function wordKey(token) {
  return String(token || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}
function isParamTier(token) { return /^\d+(?:\.\d+)?[bt]$/i.test(token); }
function isArchSuffix(token) {
  return /^[a-z]\d+[a-z]*[bt]$/i.test(token) || /^\d+[a-z]\d+[bt]$/i.test(token);
}
function isVersionToken(token) {
  if (isParamTier(token) || isArchSuffix(token)) return false;
  return /^v?\d+(?:\.\d+)?$/i.test(token)
    || /^v\d+[a-z0-9.]*$/i.test(token)
    || /^[a-z]+\d+(?:\.\d+)?[a-z]*$/i.test(token)
    || /^\d+[a-z][a-z0-9.]*$/i.test(token);
}
function splitVersionToken(token) {
  const numeric = token.match(/^(v?\d+(?:\.\d+)?)([a-z].*)$/i);
  if (numeric) return [numeric[1], numeric[2]];
  const alpha = token.match(/^([a-z]+\d+(?:\.\d+)?)([a-z].*)$/i);
  if (alpha) return [alpha[1], alpha[2]];
  return [token, null];
}
function isTierCandidate(token) {
  if (isParamTier(token)) return true;
  const key = wordKey(token);
  if (!key || SUFFIX_WORDS.has(key) || isArchSuffix(token) || /^\d+$/.test(key)) return false;
  if (/\d/.test(key)) return TIER_WORDS.has(key);
  return true;
}
export function parseModelSeries(model) {
  const tokens = tokensOf(model);
  if (!tokens.length) return { vendor: null, version: null, series: null, tier: null, label: "标准系列", key: "standard" };
  let vendor = tokens[0];
  let version = null;
  let attached = false;
  const attachedExtra = [];
  const firstAttached = vendor.match(/^([\p{L}]+?)(\d.*)$/u);
  if (firstAttached) {
    const rest = firstAttached[2].match(/^(\d+(?:\.\d+)?)(.*)$/);
    if (rest) {
      vendor = firstAttached[1];
      version = rest[1];
      attached = true;
      if (rest[2]) attachedExtra.push(rest[2]);
    }
  }
  let seriesToken = null;
  let candidates = [];
  if (attached) {
    candidates = attachedExtra.map((token) => ({ token })).concat(tokens.slice(1).map((token) => ({ token })));
  } else {
    let versionIndex = -1;
    let versionExtra = null;
    for (let i = 1; i < tokens.length; i++) {
      if (!isVersionToken(tokens[i])) continue;
      versionIndex = i;
      const [core, extra] = splitVersionToken(tokens[i]);
      version = core;
      versionExtra = extra;
      break;
    }
    const segmentEnd = versionIndex >= 0 ? versionIndex : tokens.length;
    const segment = tokens.slice(1, segmentEnd).map((token, offset) => ({ token, index: offset + 1 }));
    const seriesEntry = segment.find((entry) => !isParamTier(entry.token) && !isArchSuffix(entry.token));
    if (seriesEntry) seriesToken = seriesEntry.token;
    candidates = tokens.slice(1).map((token, offset) => ({ token, index: offset + 1 }))
      .filter((entry) => entry.index !== versionIndex && entry.token !== seriesToken);
    if (versionExtra) candidates.unshift({ token: versionExtra });
  }
  const tierEntry = candidates.find((entry) => isTierCandidate(entry.token));
  let tierToken = tierEntry?.token || null;
  if (seriesToken && tierToken && wordKey(seriesToken) === wordKey(tierToken)) tierToken = null;
  const seriesKey = seriesToken ? wordKey(seriesToken) : null;
  const tierKey = tierToken ? wordKey(tierToken) : null;
  const parts = [];
  if (seriesToken) parts.push(seriesToken + "系列");
  if (tierToken) parts.push(tierToken + "系列");
  return {
    vendor, version, series: seriesToken, tier: tierToken,
    label: parts.length ? parts.join(" ") : "标准系列",
    key: [seriesKey, tierKey].filter(Boolean).join("|") || "standard",
  };
}
export function modelSeriesKey(model) { return parseModelSeries(model).key; }
export function modelSeriesLabel(model) { return parseModelSeries(model).label; }
