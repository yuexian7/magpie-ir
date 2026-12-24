import assert from "node:assert/strict";
import { GROUP_SETTINGS } from "../lib/group-settings.mjs";
import { DEFAULT_GROUP_CONFIG, defaultGroupPlan, sanitizeGroupConfig, INTELLECT, PRODUCTION } from "../lib/group-plans.mjs";
import { ABILITY_SOURCES } from "../lib/ability-sources.mjs";
// Native routing client 8148-8182, 13431, 13498, 14500, 14524-14527, 14556;
// Chinese labels: native-i18n + native-routing-i18n. Levels are untranslated chips.
const expected = {
  unlists: [[false,"也列出成员模型"],[true,"只列出本组"]],
  routing: [["","额度优先"],["order","按顺序"],["drain","用完再换"],["pace-drain","到期前逐个用完"],["rotate","轮流"],["usage","用量少的优先"],["pace","到期前用完"],["free","免费优先"],["fast","速度优先"],["cheap","最便宜优先"],["expiring","免费额度先到期先用"],["free-cheap","先免费，再最便宜"],["fit","小上下文优先"],["weight","按权重"],["manual","手动"]],
  sinkMode: [["def","默认"],["","保持原位"],["sink","排到最后"]],
  firstToken: [[0,"默认"],[-1,"一直等"],[30,"30 秒"],[60,"1 分钟"],[120,"2 分钟"],["custom","自定义"]],
  patience: [[0,"默认"],[-1,"关闭"],[60,"1 分钟"],[120,"2 分钟"],[240,"4 分钟"]],
  context: [[0,"最大模型的"],[-1,"最小模型的"],["custom","自定义"]],
  affinity: [["","自动"],["session","整个会话"],["turn","一轮之内"],["off","关闭"],["strict","严格"]],
  noReroute: [[false,"重新路由"],[true,"报错"]],
  effort: [["","按 agent"],["auto","每轮判断"]],
  levels: ["none","minimal","low","medium","high","xhigh","max"].map(value=>[value,value]),
  speed: [["","按 agent"],["priority","快速"],["ultrafast","极速"]],
};
for (const [key, values] of Object.entries(expected)) assert.deepEqual(GROUP_SETTINGS.find(s=>s.key===key).choices.map(c=>[c.value,c.label]),values,key+" native option text and values");
assert.equal(GROUP_SETTINGS.find(s=>s.key==="context").type,"context");
assert.equal(GROUP_SETTINGS.find(s=>s.key==="firstToken").type,"first-token");
assert.equal(DEFAULT_GROUP_CONFIG.context,0);
for (const value of [0,-1,272000,"-1","272000"]) assert.equal(sanitizeGroupConfig({context:value}).context,Number(value));
for (const value of [undefined,"custom",NaN,Infinity,-42]) assert.ok(Number.isFinite(sanitizeGroupConfig({context:value}).context));
assert.equal(sanitizeGroupConfig({affinity:"strict"}).affinity,"strict");
assert.equal(sanitizeGroupConfig({affinity:"off"}).affinity,"off");
const a=defaultGroupPlan(),b=defaultGroupPlan();
assert.deepEqual(a.config.levels,expected.levels.map(([value])=>value));
a.config.levels.pop(); assert.equal(b.config.levels.length,7); assert.equal(DEFAULT_GROUP_CONFIG.levels.length,7);
for (const [group,dims,composite] of [["智力",INTELLECT,"intelligenceScore"],["生产",PRODUCTION,"productivityScore"]]) {
  for (const [key,label] of dims) assert.equal(label,key===composite?ABILITY_SOURCES[key].name:group+" · "+ABILITY_SOURCES[key].name,"library sortLabel "+key);
}
console.log("native schema: all option labels, context 0/-1/custom, independent all-level defaults and library sort labels PASS");
