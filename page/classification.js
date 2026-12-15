// Browser facade of lib/classification.mjs; parity is covered by test-classification.mjs.
(() => {
// Shared pure classification. Conservative ES6: safe in the middleware sandbox.
function normalizeClassification(raw) {
  var r = raw || {}, out = {};
  var defaults = { strong: 80, weak: 70, pricey: 0.2, cheap: 0.03 };
  var names = ["strong", "weak", "pricey", "cheap"];
  for (var i = 0; i < names.length; i++) {
    var k = names[i], v = r[k];
    out[k] = typeof v === "number" && isFinite(v) && v >= 0 && (i > 1 || v <= 100) ? v : defaults[k];
  }
  out.strongEqual = r.strongEqual !== false;
  out.weakEqual = r.weakEqual === true;
  out.priceyEqual = r.priceyEqual !== false;
  out.cheapEqual = r.cheapEqual !== false;
  var sources = ["cacheRead", "input", "output"];
  out.priceySource = sources.indexOf(r.priceySource) >= 0 ? r.priceySource : "cacheRead";
  out.cheapSource = sources.indexOf(r.cheapSource) >= 0 ? r.cheapSource : "cacheRead";
  return out;
}
function validateClassification(raw) {
  var c = normalizeClassification(raw);
  var keys = ["strong", "weak", "pricey", "cheap"];
  for (var i = 0; i < keys.length; i++) {
    var v = raw && raw[keys[i]];
    if (typeof v !== "number" || !isFinite(v) || v < 0 || (i < 2 && v > 100)) return "分界值必须是有限非负数，能力分须在 0–100 之间";
  }
  if (c.weak > c.strong || (c.weak === c.strong && c.weakEqual && c.strongEqual)) return "强与弱的分界不能重叠";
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
  // A missing selected price is unknown, never a guessed middle/cheap tier.
  if (high == null || low == null) return null;
  if (c.priceyEqual ? high >= c.pricey : high > c.pricey) return "pricey";
  if (c.cheapEqual ? low <= c.cheap : low < c.cheap) return "cheap";
  return "mid";
}
function abilityTier(info, raw) {
  var a = info && info.intelligence;
  if (typeof a !== "number" || !isFinite(a)) return null;
  var c = normalizeClassification(raw);
  if (c.strongEqual ? a >= c.strong : a > c.strong) return "strong";
  if (c.weakEqual ? a <= c.weak : a < c.weak) return "weak";
  return "mid";
}
  window.IRClassification = { normalizeClassification, validateClassification, classificationPrice, priceTier, abilityTier };
})();
