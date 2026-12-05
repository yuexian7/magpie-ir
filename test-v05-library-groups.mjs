import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureModelLibrary, readModelLibrary, createModelIndex, modelMetrics, providerCacheReadPrice, applyLibraryRates, MODEL_LIBRARY_TTL } from "./lib/model-library.mjs";
import { previewGroupPlan, commitGroupPlans, externallyModified } from "./lib/group-plans.mjs";
let pass=0,fail=0;
function ok(name,v){if(v)pass++;else{fail++;console.log("FAIL",name);}}
function eq(name,g,w){const same=JSON.stringify(g)===JSON.stringify(w);if(same)pass++;else{fail++;console.log("FAIL",name,"got",JSON.stringify(g),"want",JSON.stringify(w));}}
const work=mkdtempSync(join(tmpdir(),"ir-library-")),file=join(work,"models.json");
const payload={updatedAt:"2026-01-01",models:[
 {id:"openai/gpt-test",canonicalModelId:"gpt-test",name:"GPT Test",context:272000,prices:{usd:{cacheRead:0.2}},abilityIndex:75,intelligenceScore:88,productivityScore:77,dimensions:{intellect:{coding:91,reasoning:87,agentic:80,knowledge:86,safety:90,multimodal:70},production:{software:92,visual:60,agentWorkflow:81,dataAnalysis:85,deepResearch:88,contentCreation:76}}},
 {id:"中文模型",name:"中文模型",prices:{usd:{cacheRead:0.03}},abilityIndex:65,intelligenceScore:64,productivityScore:66,dimensions:{intellect:{coding:61},production:{software:62}}}
]};
const bytes=new TextEncoder().encode(JSON.stringify(payload));let fetches=0;const progress=[];
const fetchImpl=async()=>{fetches++;return new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,17));c.enqueue(bytes.slice(17));c.close();}}),{status:200,headers:{"content-type":"application/json"}});};
const now=Date.now();
let got=await ensureModelLibrary({file,now,fetchImpl,onProgress:p=>progress.push(p)});
eq("首次下载",got.downloaded,true);eq("模型数量",got.data.count,2);eq("真实接收字节",progress.at(-1).receivedBytes,bytes.length);
ok("无 content-length 不伪造百分比",progress.filter(p=>p.phase==="downloading").every(p=>p.totalBytes===null));
got=await ensureModelLibrary({file,now:now+MODEL_LIBRARY_TTL-1,fetchImpl});eq("七天内缓存",fetches,1);eq("缓存未下载",got.downloaded,false);
got=await ensureModelLibrary({file,now:now+MODEL_LIBRARY_TTL,fetchImpl});eq("七天到期更新",fetches,2);
got=await ensureModelLibrary({file,force:true,fetchImpl});eq("手动强制更新",fetches,3);
got=await ensureModelLibrary({file,force:true,fetchImpl:async()=>new Response("no",{status:429})});eq("失败保留缓存",got.data.count,2);ok("429 错误可见",got.error.includes("429"));
eq("原子缓存可读",(await readModelLibrary(file)).count,2);
const library=got.data,index=createModelIndex(library);
eq("规范 ID 精确匹配",index.lookup({apiId:"GPT_TEST"}).id,"openai/gpt-test");
eq("中文 ID 匹配",index.lookup({id:"中文模型"}).id,"中文模型");
eq("供应商零价有意义",providerCacheReadPrice({cost:{cache:{read:0}}}),0);
eq("供应商价格优先",modelMetrics({cost:{cache:{read:0.5}}},library.models[0]).price,0.5);
eq("模型库价格兜底",modelMetrics({},library.models[0]).price,0.2);
eq("供应商零价视为未给，回退模型库",modelMetrics({cost:{cache:{read:0}}},library.models[0]).price,0.2);
eq("免费强制零价",modelMetrics({free:true,cost:{cache:{read:0.5}}},library.models[0]).price,0);
eq("空评分不是零",modelMetrics({},{}).intelligence,null);
// 模型倍率兜底：同供应商里价格最低记 1 倍，缺价格记 1 倍，已有倍率不覆盖。
const rateProviders=[{id:"p",models:[
  {id:"cheap",cost:{cache:{read:0.05}}},
  {id:"pricey",cost:{cache:{read:0.5}}},
  {id:"libprice",cost:{cache:{read:0}},apiId:"gpt-test"},
  {id:"set",rate:0.35,cost:{cache:{read:0.5}}},
  {id:"noprice",name:"无价"}
]}];
applyLibraryRates(rateProviders,library);
const rateOf=(id)=>rateProviders[0].models.find((m)=>m.id===id).rate;
eq("最低价记 1 倍",rateOf("cheap"),1);
eq("倍率按价格比",rateOf("pricey"),10);
eq("零价回退模型库价格",rateOf("libprice"),4);
eq("已有倍率不覆盖",rateOf("set"),0.35);
eq("完全无价格记 1 倍",rateOf("noprice"),1);
ok("兜底倍率标注来源",rateProviders[0].models.filter((m)=>m.id!=="set").every((m)=>m.rateSource==="library"));
// 有 token 单价时沿用原来的换算口径，不被模型库价格改写。
const costProvider=[{id:"c",models:[{id:"cost-only",cost:{input:0.1,output:0.1}},{id:"both",rate:2,cost:{input:1,output:1}}]}];
applyLibraryRates(costProvider,library);
eq("只有 token 单价不写兜底倍率",costProvider[0].models[0].rate,undefined);
eq("已有 rate 不覆盖",costProvider[0].models[1].rate,2);


const rows=[{providerId:"p",models:[
 {id:"high",name:"高价",cost:{cache:{read:0.2}}},
 {id:"mid",name:"中价",cost:{cache:{read:0.1}}},
 {id:"low",name:"低价",cost:{cache:{read:0.03}}},
 {id:"lib",apiId:"gpt-test",name:"GPT Test"},
 {id:"unknown",name:"未知"}
]}];
const mixedLibrary={models:[{...library.models[0],id:"gpt-test",canonicalModelId:"gpt-test"}]};
let groups=previewGroupPlan({id:"gp1",mode:"price",config:{}},{rows,library:mixedLibrary});
const price=Object.fromEntries(groups.map(g=>[g.name,g.placed]));
ok("高价阈值含0.2",price["高价格模型"].includes("p/high"));
ok("低价阈值含0.03",price["低价格模型"].includes("p/low"));
ok("供应商优先中档",price["中价格模型"].includes("p/mid"));
ok("未知价格不猜档",price["价格未知模型"].includes("p/unknown"));
const scoreRows=[{providerId:"p",models:[{id:"gpt-test",name:"GPT Test"},{id:"中文模型",name:"中文模型"},{id:"none",name:"无评分"}]}];
groups=previewGroupPlan({id:"gp2",mode:"ability",config:{}},{rows:scoreRows,library});
eq("能力强弱未知分组",groups.map(g=>g.name),["强能力模型","弱能力模型","能力未知模型"]);
groups=previewGroupPlan({id:"gp3",mode:"intelligence",config:{}},{rows:scoreRows,library});
eq("智力综合加六维",groups.length,7);
groups=previewGroupPlan({id:"gp4",mode:"productivity",config:{}},{rows:scoreRows,library});
eq("应用综合加六维",groups.length,7);
const cnRows=[{providerId:"p",models:[{id:"cn-a",name:"通义千问"},{id:"cn-b",name:"文心一言"}]}];
groups=previewGroupPlan({id:"gp5",mode:"model",config:{routing:"order",affinity:"turn",context:272000,levels:["low","high"],unlists:true}},{rows:cnRows});
eq("中文名称不碰撞",new Set(groups.map(g=>g.id)).size,2);
ok("模型组精确通配",groups.every(g=>g.match.length>0&&g.match.every(x=>!x.includes("**"))));
ok("保留真实 placed ID",groups.every(g=>g.placed.length===1));
eq("路由组配置",groups[0].context,272000);eq("推理档位",groups[0].levels,["low","high"]);

const original={providers:[],groups:[{id:"existing",name:"现有",placed:["p/high"],routing:"rotate"}],groupOrder:["existing"]};
const plans=[{id:"gp1",mode:"price",config:{routing:"order",affinity:"turn",context:272000,levels:["low"],unlists:true}}];
const committed=commitGroupPlans(original,plans,{}, {rows,library:mixedLibrary});
eq("追加在现有组后",committed.providersJson.groups[0].id,"existing");
eq("顺序表同步",committed.providersJson.groupOrder[0],"existing");
ok("生成多个价格组",committed.providersJson.groups.length>2);
eq("原对象不被修改",original.groups.length,1);
const snapshot=committed.snapshots.gp1[0];
eq("未外部修改",externallyModified(plans[0],committed.providersJson.groups,committed.snapshots.gp1),false);
const changed=JSON.parse(JSON.stringify(committed.providersJson.groups));changed.find(g=>g.id===snapshot.id).context=128000;
eq("识别外部修改",externallyModified(plans[0],changed,committed.snapshots.gp1),true);
const removed=commitGroupPlans(committed.providersJson,[],committed.snapshots,{rows,library:mixedLibrary});
eq("删除方案只移除所属组",removed.providersJson.groups.map(g=>g.id),["existing"]);
const existingModel={providers:[],groups:[{id:"g1",name:"GPT Test",placed:["old/model"],routing:"rotate",hidden:false}],groupOrder:["g1"]};
const used=commitGroupPlans(existingModel,[{id:"use",mode:"model",useGroups:true,config:{routing:"free",affinity:"session",context:100000,levels:["high"],unlists:false}}],{}, {rows:scoreRows,currentGroups:existingModel.groups,library});
eq("以路由组配置不新建",used.providersJson.groups.length,1);
eq("修改现有组路由",used.providersJson.groups[0].routing,"free");
eq("不识别非模型名组",previewGroupPlan({id:"use",mode:"model",useGroups:true,config:{}},{rows:scoreRows,currentGroups:[{id:"x",name:"我的收藏",placed:["p/x"],hidden:false}],library}).length,0);
rmSync(work,{recursive:true,force:true});
console.log("pass:",pass,"fail:",fail);
process.exit(fail?1:0);
