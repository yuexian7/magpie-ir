// Shared pure classification. Conservative ES6: safe in the middleware sandbox.
const DEFAULTS = { rank: { strong: 15, weak: 40, strongEqual: true, weakEqual: false }, score: { strong: 85, weak: 70, strongEqual: true, weakEqual: false } };
function profile(raw, mode) {
  var d = DEFAULTS[mode], out = {}, s = raw || {};
  for (var i = 0; i < 2; i++) {
    var key = i ? "weak" : "strong", v = s[key];
    var valid = typeof v === "number" && isFinite(v) && (mode === "rank" ? v >= 1 && Math.floor(v) === v : v >= 0 && v <= 100);
    out[key] = valid ? v : d[key];
    out[key + "Equal"] = typeof s[key + "Equal"] === "boolean" ? s[key + "Equal"] : d[key + "Equal"];
  }
  return out;
}
function profileInput(raw, mode) {
  var nested = raw && raw.profiles && raw.profiles[mode];
  if (raw && raw.abilityMode === mode) return raw;
  return nested || null;
}
function normalizeClassification(raw) {
  var r = raw || {}, out = {};
  var defaults = { pricey: 0.2, cheap: 0.03 }, names = ["pricey", "cheap"];
  for (var i = 0; i < names.length; i++) {
    var k = names[i], v = r[k];
    out[k] = typeof v === "number" && isFinite(v) && v >= 0 ? v : defaults[k];
  }
  // 旧配置没有模式时继续按排名解释；模型库更新不改写用户已保存的阈值。
  out.abilityMode = r.abilityMode === "score" ? "score" : "rank";
  out.profiles = { rank: profile(profileInput(r, "rank"), "rank"), score: profile(profileInput(r, "score"), "score") };
  var active = out.profiles[out.abilityMode];
  for (var j = 0; j < 4; j++) { var key = ["strong", "weak", "strongEqual", "weakEqual"][j]; out[key] = active[key]; }
  out.priceyEqual = r.priceyEqual !== false;
  out.cheapEqual = r.cheapEqual !== false;
  var sources = ["cacheRead", "input", "output"];
  out.priceySource = sources.indexOf(r.priceySource) >= 0 ? r.priceySource : "cacheRead";
  out.cheapSource = sources.indexOf(r.cheapSource) >= 0 ? r.cheapSource : "cacheRead";
  return out;
}
function switchAbilityMode(raw, mode) {
  var c = normalizeClassification(raw);
  if (mode !== "rank" && mode !== "score") return c;
  c.abilityMode = mode;
  var active = c.profiles[mode];
  for (var i = 0; i < 4; i++) { var key = ["strong", "weak", "strongEqual", "weakEqual"][i]; c[key] = active[key]; }
  return c;
}
function validateClassification(raw) {
  var c = normalizeClassification(raw);
  var keys = ["strong", "weak", "pricey", "cheap"];
  for (var i = 0; i < keys.length; i++) {
    var v = raw && raw[keys[i]];
    if (typeof v !== "number" || !isFinite(v)) return c.abilityMode === "score" ? "模型分数须是有限数值" : "能力排名须为正整数";
    if (i < 2 && (c.abilityMode === "rank" ? v < 1 || Math.floor(v) !== v : v < 0 || v > 100)) return c.abilityMode === "score" ? "模型分数须为 0–100 的有限数值" : "能力排名须为正整数";
    if (i > 1 && v < 0) return "价格分界必须是有限非负数";
  }
  if (c.abilityMode === "score" ? c.strong < c.weak || (c.strong === c.weak && c.weakEqual && c.strongEqual) : c.strong > c.weak || (c.strong === c.weak && c.weakEqual && c.strongEqual)) return "强与弱的分界不能重叠";
  if (c.priceySource === c.cheapSource && (c.cheap > c.pricey || (c.cheap === c.pricey && c.cheapEqual && c.priceyEqual))) return "同一价格口径下，贵与便宜的分界不能重叠";
  return "";
}
function classificationPrice(info, source) {
  if (!info) return null;
  if (info.type === "free" || info.free === true) return 0;
  var v = source === "input" ? info.inputPrice : source === "output" ? info.outputPrice : info.price;
  return typeof v === "number" && isFinite(v) ? v : null;
}
function priceTier(info, raw) {
  if (!info) return null;
  if (info.type === "free" || info.free === true) return "cheap";
  var c = normalizeClassification(raw), high = classificationPrice(info, c.priceySource), low = classificationPrice(info, c.cheapSource);
  if (high == null || low == null) return null;
  if (c.priceyEqual ? high >= c.pricey : high > c.pricey) return "pricey";
  if (c.cheapEqual ? low <= c.cheap : low < c.cheap) return "cheap";
  return "mid";
}
function abilityTier(info, raw) {
  var c = normalizeClassification(raw), score = c.abilityMode === "score";
  var a = info && (score ? info.abilityScore : info.abilityRank);
  if (typeof a !== "number" || !isFinite(a)) return null;
  if (score ? a < 0 || a > 100 : a < 1 || Math.floor(a) !== a) return null;
  if (score) {
    if (c.strongEqual ? a >= c.strong : a > c.strong) return "strong";
    if (c.weakEqual ? a <= c.weak : a < c.weak) return "weak";
  } else {
    if (c.strongEqual ? a <= c.strong : a < c.strong) return "strong";
    if (c.weakEqual ? a >= c.weak : a > c.weak) return "weak";
  }
  return "mid";
}

window.IRClassification = { normalizeClassification, switchAbilityMode, validateClassification, classificationPrice, priceTier, abilityTier };
