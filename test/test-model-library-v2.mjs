import assert from "node:assert/strict";
import {createServer} from "node:http";
import {downloadModelLibrary, modelLibraryRequestUrl, normalizeModelLibrary} from "../lib/model-library.mjs";

// 2026-12-20 新公共契约：main 必有，info/index 按需选传；插件只请求自己需要的块。
const payload = {
  dataDate: "2026-12-20",
  updatedAt: "2026-12-19T19:49:54.114Z",
  modelDataDate: "2026-12-19",
  modelUpdatedAt: "2026-12-19T16:07:48.515Z",
  scoreDataDate: "2026-12-20",
  scoreUpdatedAt: "2026-12-19T19:49:54.114Z",
  algorithmVersion: "1.5.2", method: "authority-points-v152",
  count: 1,
  models: [{
    main: {name: "Gemini Helium", id: "gemini-helium", releaseDate: "2026-12-18"},
    info: {
      sourceKey: "google/gemini-helium", canonicalModelId: "google/gemini-helium", id: "gemini-helium", name: "Gemini Helium",
      providerId: "google", providerName: "Google", logo: "ignored", context: 1048576, input: ["text", "image"],
      reasoning: true, reasoningLevels: ["Low", "High"], releaseDate: "2026-12-18",
      prices: {usd: {input: 1.5, output: 7.5, cacheRead: 0.075}, cny: {input: 10.1, output: 50.3, cacheRead: 0.5}},
      priceSourceUrl: "ignored", priceConverted: {usd: null, cny: ["input"]}, priceManual: false,
    },
    index: {
      abilityIndex: 68.13, intelligenceScore: 64.88, productivityScore: 71.38,
      dimensions: {Coding: 68.95, Reasoning: 69.82, Agentic: 66.82, Knowledge: 71.06, Safety: 74.0, Multimodal: null, software: 68.4, visual: 75.74, agent: 67.66, analysis: 71.94, research: 68.35, content: 75.74},
      ranks: {abilityIndex: 10, Coding: 15},
      penalties: {dimensionMissing: {intelligence: null, productivity: null}, authorityScarcity: {}},
    },
  }],
};
const lib = normalizeModelLibrary(payload, 123);
assert.equal(lib.count, 1);
assert.equal(lib.dataDate, "2026-12-20");
assert.equal(lib.updatedAt, "2026-12-19T19:49:54.114Z");
assert.equal(lib.format, "deepsuck-models-main-info-index-v1");
assert.equal(lib.sourceUrl, "https://deepsuck.icu/api/llm-ranking/models?date=all&info=1&index=1");
assert.equal(lib.modelDataDate, "2026-12-19");
assert.equal(lib.scoreDataDate, "2026-12-20");
assert.equal(lib.algorithmVersion, "1.5.2");
assert.equal(lib.method, "authority-points-v152");
const fallback = normalizeModelLibrary({...payload, updatedAt: null, dataDate: null});
assert.equal(fallback.dataDate, "2026-12-20");
assert.equal(fallback.updatedAt, "2026-12-19T19:49:54.114Z");
const model = lib.models[0];
assert.equal(model.id, "gemini-helium");
assert.equal(model.canonicalModelId, "google/gemini-helium");
assert.equal(model.sourceKey, "google/gemini-helium");
assert.equal(model.name, "Gemini Helium");
assert.equal(model.providerId, "google");
assert.equal(model.providerName, "Google");
assert.equal(model.context, 1048576);
assert.deepEqual(model.input, ["text", "image"]);
assert.equal(model.releaseDate, "2026-12-18");
assert.equal(model.prices.usd.cacheRead, 0.075);
assert.equal(model.abilityIndex, 68.13);
assert.equal(model.intelligenceScore, 64.88);
assert.equal(model.productivityScore, 71.38);
assert.equal(model.dimensions.intellect.coding, 68.95);
assert.equal(model.dimensions.intellect.multimodal, null);
assert.equal(model.dimensions.production.agentWorkflow, 67.66);
assert.equal(model.dimensions.production.dataAnalysis, 71.94);
assert.equal(model.dimensions.production.deepResearch, 68.35);
assert.equal(model.dimensions.production.contentCreation, 75.74);
assert.ok(Number.isInteger(model.abilityRanks.abilityIndex));
assert.equal(model.logo, undefined);
assert.equal(model.priceSourceUrl, undefined);

// 旧扁平缓存（v0.16 及以前）仍能读入，避免升级后第一次启动丢历史库。
const legacy = normalizeModelLibrary({dataDate: "2026-12-01", models: [{
  id: "legacy-model", canonicalModelId: "legacy/model", sourceKey: "legacy/model", name: "Legacy",
  providerId: "legacy", providerName: "Legacy", context: 128000, input: ["text"], releaseDate: "2026-11-01",
  prices: {usd: {input: 2}, cny: {}}, abilityIndex: 55, intelligenceScore: 54, productivityScore: 53,
  dimensions: {intellect: {coding: 80, reasoning: 70}, production: {agentWorkflow: 60, dataAnalysis: 50}},
}], }, 456);
assert.equal(legacy.models[0].id, "legacy-model");
assert.equal(legacy.models[0].dimensions.intellect.coding, 80);
assert.equal(legacy.models[0].dimensions.production.agentWorkflow, 60);
assert.equal(legacy.models[0].abilityIndex, 55);

// date 必传；插件请求 info/index，不请求 bench 或其它块。
assert.equal(modelLibraryRequestUrl("https://example.test/models"), "https://example.test/models?date=all&info=1&index=1");
assert.equal(modelLibraryRequestUrl("https://example.test/models?date=30&model=x"), "https://example.test/models?date=all&info=1&index=1");

// 旧接口可能超过 16 MB；旧 16 MB 上限不能再把正常响应判成失败。
const evidence = "x".repeat(33000);
const models = Array.from({length: 520}, (_, i) => ({
  main: {id: "bulk-" + i, name: "Bulk " + i, releaseDate: "2026-12-01"},
  info: {id: "bulk-" + i, name: "Bulk " + i, providerId: "bulk", providerName: "Bulk", context: 100000, input: ["text"], prices: {usd: {input: 1}, cny: {}}, evidence},
  index: {abilityIndex: 60 + (i % 30), intelligenceScore: null, productivityScore: null, dimensions: {}, ranks: {}},
}));
const big = JSON.stringify({dataDate: "2026-12-20", updatedAt: "2026-12-19T00:00:00Z", models});
assert.ok(Buffer.byteLength(big) > 16 * 1024 * 1024, "fixture must exceed the old 16 MB limit");
let requested = "";
const server = createServer((req, res) => {
  requested = req.url || "";
  res.writeHead(200, {"content-type": "application/json", "content-length": Buffer.byteLength(big)});
  res.end(big);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  let received = 0;
  const downloaded = await downloadModelLibrary({
    url: "http://127.0.0.1:" + server.address().port + "/models",
    onProgress: (p) => { if (p.phase === "downloading" && p.receivedBytes) received = p.receivedBytes; },
  });
  assert.match(requested, /[?&]date=all(?:&|$)/);
  assert.match(requested, /[?&]info=1(?:&|$)/);
  assert.match(requested, /[?&]index=1(?:&|$)/);
  assert.ok(received > 16 * 1024 * 1024, "download should pass the old 16 MB limit");
  assert.equal(downloaded.count, 520);
  assert.equal(downloaded.models[0].id, "bulk-0");
  assert.equal(downloaded.models[0].providerName, "Bulk");
  console.log("model library v2: nested main/info/index, on-demand query, >16MB download PASS");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
