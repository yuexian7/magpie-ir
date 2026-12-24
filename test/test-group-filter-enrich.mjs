// 过滤数据来源回归：调用限制与图片能力都必须来自 Magpie 原始配置。
import assert from "node:assert/strict";
import { enrichGroupFilterRows, magpieCapabilityOf } from "../lib/group-filter-enrich.mjs";
import { selectedOriginalRefs, supportsImage } from "../lib/group-models.mjs";

const rows=[{providerId:"p1",models:[
  {id:"internal-a",apiId:"chat-a",realModel:{id:"lib-shared",input:["text"]}},
  {id:"internal-b",apiId:"vis-b",realModel:{id:"lib-shared",input:["text","image"]}},
  {id:"internal-c",apiId:"vis-c",realModel:{id:"lib-shared",input:["text"]}},
  {id:"internal-d",apiId:"false-d",realModel:{id:"lib-d",input:["image"]}},
  {id:"internal-e",apiId:"unknown-e",realModel:{id:"lib-e",input:["image"]}},
  {id:"aliasinternal",apiId:"alias-api",realModel:{id:"lib-alias",input:["text"]}},
]},{providerId:"p2",models:[{id:"str-model",realModel:{id:"lib-str",input:["image"]}}]},{providerId:"p3",models:[{id:"pp-vis",realModel:{id:"lib-pp",input:["text"]}}]}];
const providersJson={providers:[
  {id:"p1",models:[{id:"chat-a",input:["text"],image:false},{id:"vis-c",input:["text","image"]},{id:"false-d",input:["image"],image:false}]},
  {id:"p2",models:["str-model"]},
]};
const pluginProviders=[
  {id:"p3",models:[{id:"pp-vis",image:true}]},
  {id:"p1",models:[{id:"chat-a",name:"plugin-chat"}]},
];
const callLimits={"p1|chat-a":{limit:"chat"},"p1|aliasinternal":{limit:"chat"},"p1|unknown-e":"chat","p1|vis-c":{limit:"general"}};
enrichGroupFilterRows(rows,{callLimits,providersJson,pluginProviders});
const m=(pid,id)=>rows.find(r=>r.providerId===pid).models.find(x=>x.id===id);

// 1. 调用限制：provider|apiId 优先，内部 id 别名兜底，明确非 chat 覆盖旧值。
assert.equal(m("p1","internal-a").callLimit,"chat");
assert.equal(m("p1","internal-b").callLimit,"");
assert.equal(m("p1","internal-c").callLimit,"");
assert.equal(m("p1","aliasinternal").callLimit,"chat","内部 id 别名也能命中 provider|内部id");
assert.equal(m("p1","internal-e").callLimit,"chat","字符串值与对象值都识别");

// 2. 图片能力只认 Magpie 原始字段，库目录 realModel.input 绝不能兜底。
assert.equal(m("p1","internal-a").magpieSupportsImage,false);
assert.equal(m("p1","internal-b").magpieSupportsImage,false,"库写 image 但 Magpie 没给能力 => false");
assert.equal(m("p1","internal-c").magpieSupportsImage,true);
assert.equal(m("p1","internal-d").magpieSupportsImage,false,"Magpie 明确 image:false 时 input:image 也不能翻成 true");
assert.equal(m("p1","internal-e").magpieSupportsImage,false,"未知 => false");
assert.equal(m("p2","str-model").magpieSupportsImage,false,"字符串模型清单没有能力字段 => false");
assert.equal(m("p3","pp-vis").magpieSupportsImage,true,"providers.json 缺失时用 pluginProviders 原始对象");
assert.equal(m("p1","internal-a").magpieCapabilities.image,false,"providers.json 对象字段优先，pluginProviders 的 vision:true 不合并进来");
assert.equal(supportsImage(m("p1","internal-b")),false,"supportsImage 不读 realModel.input");
assert.equal(supportsImage(m("p1","internal-c")),true);
assert.equal(supportsImage(m("p1","internal-a")),false,"magpieSupportsImage=false 直接返回 false，不回落 m.input");
assert.equal(magpieCapabilityOf({input:["image"],image:false}).supportsImage,false);
assert.equal(magpieCapabilityOf({name:"x",apiKey:"secret"}),null,"非能力字段不摘要");
assert.equal(magpieCapabilityOf({images:true,ownImages:false}).supportsImage,true,"native effective images wins over vendor reset value");
assert.equal(magpieCapabilityOf({images:false,ownImages:true,input:["image"],image:true}).supportsImage,false,"native effective false is authoritative");
assert.equal(magpieCapabilityOf({image:false,vision:true}).supportsImage,false,"legacy explicit false blocks contradictory hints");
assert.equal(magpieCapabilityOf({ownImages:true}),null,"vendor reset default alone is not an effective answer");
assert.deepEqual(magpieCapabilityOf({images:true,apiKey:"secret"}),{images:true,supportsImage:true},"only capability fields are emitted");
const nativeRows=[{providerId:"native",models:[{id:"internal",apiId:"api",realModel:{input:["image"]}},{id:"off"},{id:"unknown"}]}];
const nativeProviders={providers:[{id:"native",models:[{id:"api",images:true},{id:"off",images:false}]}]};
enrichGroupFilterRows(nativeRows,{providersJson:nativeProviders});
assert.deepEqual(nativeRows[0].models.map(m=>m.magpieSupportsImage),[true,false,false],"actual native plural images field");
enrichGroupFilterRows(nativeRows,{providersJson:nativeProviders,modelImages:{"native/api":false,"native/off":true,"native/unknown":true}});
assert.deepEqual(nativeRows[0].models.map(m=>m.magpieSupportsImage),[false,true,true],"native settings overrides in both directions including unknown models");
enrichGroupFilterRows(nativeRows,{providersJson:nativeProviders,modelImages:{"native/internal":false}});
assert.deepEqual(nativeRows[0].models.map(m=>m.magpieSupportsImage),[false,false,false],"internal id fallback and cleared override remove stale capability");

// 3. 同一真实模型（同 realModel.id）映射出多个 ref：聊天/图片不同，只加合法 refs。
const shared=["lib-shared"];
assert.deepEqual(selectedOriginalRefs(shared,rows,{}).sort(),["p1/internal-a","p1/internal-b","p1/internal-c"],"不过滤时同 realID 的内部 ref 全部可加");
assert.deepEqual(selectedOriginalRefs(shared,rows,{noChat:true}).sort(),["p1/internal-b","p1/internal-c"],"仅聊天只拦 chat ref");
assert.deepEqual(selectedOriginalRefs(shared,rows,{imageOnly:true}),["p1/internal-c"],"图片只认 Magpie 能力");
assert.deepEqual(selectedOriginalRefs(shared,rows,{noChat:true,imageOnly:true}),["p1/internal-c"]);
assert.deepEqual(selectedOriginalRefs(shared,rows,{}).sort(),["p1/internal-a","p1/internal-b","p1/internal-c"],"取消过滤立即恢复，没有持久排除");
assert.deepEqual(selectedOriginalRefs(shared,rows,{noChat:false,imageOnly:false}).sort(),["p1/internal-a","p1/internal-b","p1/internal-c"],"显式 false 等同不过滤");
// Real config shape: providers.json string members must retain plugin metadata.
const stringRows=[{providerId:"cache",models:[{id:"internal",apiId:"api"},{id:"off"},{id:"unknown",realModel:{input:["image"]}}]}];
const stringProviders={providers:[{id:"cache",models:["internal","off","unknown"]}]};
const stringPlugins=[{id:"cache",models:[{id:"internal",apiId:"api",image:true,imageSaid:true,input:1,inputs:["text","image"]},{id:"off",image:false,imageSaid:true},{id:"unknown",image:false,imageSaid:false}]}];
enrichGroupFilterRows(stringRows,{providersJson:stringProviders,pluginProviders:stringPlugins});
assert.deepEqual(stringRows[0].models.map(m=>m.magpieSupportsImage),[true,false,false],"string membership retains vendor true, explicit false and unknown");
enrichGroupFilterRows(stringRows,{providersJson:{providers:[{id:"cache",models:[{id:"internal",images:false}]}]},pluginProviders:stringPlugins});
assert.equal(stringRows[0].models[0].magpieSupportsImage,false,"effective object false overrides vendor true");
enrichGroupFilterRows(stringRows,{providersJson:stringProviders,pluginProviders:stringPlugins,nativeModelImages:{"cache/api":false,"cache/unknown":true},modelImages:{"cache/api":true}});
assert.deepEqual(stringRows[0].models.map(m=>m.magpieSupportsImage),[true,false,true],"settings wins over native effective images; native includes catalog defaults for unknown vendor");
enrichGroupFilterRows(stringRows,{providersJson:stringProviders,pluginProviders:stringPlugins});
assert.deepEqual(stringRows[0].models.map(m=>m.magpieSupportsImage),[true,false,false],"removed native/settings values do not leave stale image flags");
assert.equal(magpieCapabilityOf({image:false,imageSaid:false}),null,"cache default false is not a vendor answer");
assert.equal(magpieCapabilityOf({image:true,imageSaid:false}).supportsImage,true,"native pluginCatalog retains positive image hint when not explicit");
console.log("group filter enrich: callLimits + Magpie-only image PASS");
