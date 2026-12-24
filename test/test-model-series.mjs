import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseModelSeries } from "../lib/model-series.mjs";
import { advanceProviderSelections } from "../lib/group-models.mjs";
const cases = [
  ["Claude Opus 4.7", "Opus系列", "opus"],
  ["GPT-6.3 Astra Healthcare", "Astra系列", "astra"],
  ["Gemini 4 Neon", "Neon系列", "neon"],
  ["Grok 4.7", "标准系列", "standard"],
  ["Kimi K3", "标准系列", "standard"],
  ["Muse Ember 1.1", "Ember系列", "ember"],
  ["Qwen4 35B-A3B", "35B系列", "35b"],
  ["MAI Code 2 Flash", "Code系列 Flash系列", "code|flash"],
  ["Gemini Helium", "Helium系列", "helium"],
  ["Whittle 9B", "9B系列", "9b"],
  ["LFM2.5-24B-A2B", "24B系列", "24b"],
  ["Claude 3 Opus", "Opus系列", "opus"],
  ["DeepSeek V4.1 Flash 1214", "Flash系列", "flash"],
  ["Fugu Max v2", "Max系列", "max"],
  ["Flint", "标准系列", "standard"],
  ["GPT-6 Luna Healthcare", "Luna系列", "luna"],
  ["GPT-6.3 Astra Preview", "Astra系列", "astra"],
  ["Qwen4 Max Preview", "Max系列", "max"],
  ["Kimi K3 Pro", "Pro系列", "pro"],
  ["Hy4 flash", "flash系列", "flash"],
 ];
for (const [name, label, key] of cases) {
  const parsed = parseModelSeries(name);
  assert.equal(parsed.label, label, name);
  assert.equal(parsed.key, key, name);
}
// Page parser is a copy for the classic script sandbox; keep outputs aligned.
const app = readFileSync("page/app.js", "utf8");
const pageCtx = {};
vm.runInNewContext(app.slice(app.indexOf("  function modelSeriesInfo("), app.indexOf("  function groupModelOutputPrice(")) + ";this.parse=modelSeriesInfo;", pageCtx);
for (const [name] of cases) assert.deepEqual(pageCtx.parse(name).label, parseModelSeries(name).label, "page:"+name);
// Series auto-add only adds newly seen models in that exact series.
const entries = [
  { id: "pub/opus-old", name: "Claude Opus 4.6", providerId: "pub" },
  { id: "pub/opus-new", name: "Claude Opus 4.7", providerId: "pub" },
  { id: "pub/sonnet-new", name: "Claude Sonnet 4.7", providerId: "pub" },
  { id: "pub/flash-new", name: "Gemini 4 Flash", providerId: "pub" },
 ];
const advanced = advanceProviderSelections({ "ir-g": [] }, { "ir-g": { "pub|opus": { enabled: true, known: ["pub/opus-old"], provider: "pub", seriesKey: "opus" } } }, entries, ["ir-g"]);
assert.deepEqual(advanced.selections["ir-g"], ["pub/opus-new"]);
assert.deepEqual(advanced.providers["ir-g"]["pub|opus"].known.sort(), ["pub/opus-new", "pub/opus-old"]);
console.log("model series parser + page alignment + series auto-add PASS");
