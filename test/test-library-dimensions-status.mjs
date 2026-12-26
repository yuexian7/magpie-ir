import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {normalizeModelLibrary} from "../lib/model-library.mjs";
import {ABILITY_SOURCES, libraryAbilityScores} from "../lib/ability-sources.mjs";

// Real API 2026-12-24 algorithm 1.10.0: index.dimensions uses new keys, while
// dimensionNames still uses visual/agent/content. Never read scores from that name dictionary.
const aliases = {Coding:"coding", Reasoning:"reasoning", Agentic:"agentic", Knowledge:"knowledge", Safety:"safety", Multimodal:"multimodal", software:"software", visualDesign:"visual", agentWorkflow:"agentWorkflow", analysis:"dataAnalysis", research:"deepResearch", creativeContent:"contentCreation"};
const dimensions = Object.fromEntries(Object.keys(aliases).map((key,i)=>[key,i*7]));
const lib = normalizeModelLibrary({models:[{main:{id:"full",name:"Full"},index:{abilityIndex:99,dimensions}},{main:{id:"missing"},index:{abilityIndex:100,dimensions:{Coding:null,Reasoning:"88",Agentic:NaN,Knowledge:Infinity}}}]});
const scores = libraryAbilityScores(lib.models[0]);
for (const [key,source] of Object.entries(aliases)) {
  assert.equal(scores[source],dimensions[key],source+" score");
  assert.equal(lib.models[0].abilityRanks[source],1,source+" rank");
  assert.equal(libraryAbilityScores(lib.models[1])[source],null,source+" missing must not fall back to total");
  assert.equal(lib.models[1].abilityRanks[source],undefined,source+" missing has no rank");
}
assert.equal(Object.keys(scores).length,15);
// Existing IR config/cache keys remain stable; both old API aliases and nested caches work.
for (const dimensions of [{visual:20,agent:30,content:40},{production:{visual:20,agentWorkflow:30,contentCreation:40}}]) {
  const old=normalizeModelLibrary({models:[{id:"legacy",dimensions}]}).models[0];
  assert.equal(old.dimensions.production.visual,20);
  assert.equal(old.dimensions.production.agentWorkflow,30);
  assert.equal(old.dimensions.production.contentCreation,40);
}
const renamed=normalizeModelLibrary({models:[{main:{id:"renamed"},index:{dimensions:{visualDesign:0,visual:99,agentWorkflow:10,agent:99,creativeContent:20,content:99}}}]}).models[0];
assert.equal(renamed.dimensions.production.visual,0,"new zero beats stale old alias");
assert.equal(renamed.dimensions.production.agentWorkflow,10);
assert.equal(renamed.dimensions.production.contentCreation,20);

const app = readFileSync("page/app.js","utf8");
const start = app.indexOf("  function libraryJobWillRetry("), end = app.indexOf("  function renderSettings(",start);
assert.ok(start>0 && end>start);
const ctx = {finite:Number.isFinite,fmtTime:value=>value==null?"":"T"+value,esc:value=>String(value).replaceAll("<","&lt;")};
vm.runInNewContext(app.slice(start,end),ctx);
for (const delta of [null,undefined,""]) {
  const html=ctx.libraryResultHtml({phase:"ready",finishedAt:20,updatedAt:10,count:12,countDelta:delta,previousCount:null},{});
  assert.match(html,/较上次 —/);
  assert.match(html,/T20/);
  assert.ok(html.includes("12个模型已更新能力指数"));
  assert.doesNotMatch(html,/较上次 0/);
}
assert.ok(ctx.libraryResultHtml({phase:"done",count:12,previousCount:10},{}).includes("较上次 +2"));
assert.match(ctx.libraryResultHtml({phase:"ready",count:12,countDelta:0},{}),/较上次 0/);
assert.match(ctx.libraryResultHtml({phase:"ready",count:12,countDelta:-3},{}),/较上次 -3/);
for (const phase of ["error","cancelled"]) {
  const empty=ctx.libraryResultHtml({phase,error:"<offline>",updatedAt:30},{});
  assert.match(empty,/尚无可用模型库数据/);
  assert.doesNotMatch(empty,/正在使用|旧数据/);
  const cached=ctx.libraryResultHtml({phase,error:"<offline>",updatedAt:30},{fetchedAt:10,count:5,dataDate:"2026-12-20"});
  assert.match(cached,/正在使用 T10 的旧数据/);
  assert.doesNotMatch(cached,/<offline>/);
}
assert.equal(ctx.libraryResultHtml({phase:"downloading"},{}),"");
{
  const retrying = ctx.libraryResultHtml({phase:"error",attempt:1,maxAttempts:3,updatedAt:Date.now(),error:"fetch failed"},{});
  assert.match(retrying,/正在自动重试/);
  assert.doesNotMatch(retrying,/上次刷新失败/);
  const final = ctx.libraryResultHtml({phase:"error",attempt:3,maxAttempts:3,updatedAt:Date.now(),error:"fetch failed"},{});
  assert.match(final,/上次刷新失败/);
  assert.doesNotMatch(final,/正在自动重试/);
}

// Client labels must stay in sync with all 15 server sources (12 dimensions + 3 totals).
const labelStart=app.indexOf("  const ABILITY_SOURCE_LABELS = "),labelEnd=app.indexOf("\n",labelStart);
const labelCtx={};vm.runInNewContext(app.slice(labelStart,labelEnd)+";this.labels=ABILITY_SOURCE_LABELS;",labelCtx);
assert.deepEqual(Object.keys(labelCtx.labels),Object.keys(ABILITY_SOURCES));
for (const [key,value] of Object.entries(ABILITY_SOURCES)) assert.equal(labelCtx.labels[key],value.name);
assert.equal(labelCtx.labels.visual,"视觉设计");
assert.equal(labelCtx.labels.contentCreation,"创意内容");
assert.ok(app.includes('progress=lib.count+"个模型已更新能力指数 · "'));

// Result colors must beat generic note/warning selectors regardless of stylesheet order.
const css=readFileSync("page/app.css","utf8");
assert.ok(css.includes(".library-result.library-ok { color: var(--good); }"));
assert.ok(css.includes(".library-result.library-bad { color: var(--bad); }"));
console.log("library dimensions/status: 12 mappings, 15 source labels, zero/missing ranks, truthful cache/delta feedback and semantic color specificity PASS");
