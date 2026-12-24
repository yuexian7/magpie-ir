import { BUILTIN, defaultSchemes, normalizeSchemes, validateScheme, RULE_COLUMNS } from "../lib/schemes.mjs";
import { make } from "../routing-core.mjs";
let pass=0,fail=0;
function ok(name,v){if(v)pass++;else{fail++;console.log("FAIL",name);}}
function eq(name,g,w){const same=JSON.stringify(g)===JSON.stringify(w);if(same)pass++;else{fail++;console.log("FAIL",name,"got",JSON.stringify(g),"want",JSON.stringify(w));}}
const builtins=defaultSchemes();
const builtin=builtins[0];
eq("默认三套内置",builtins.map(s=>[s.id,s.name,s.slug]),[["builtin-smart","smart","smart"],["builtin-top","top","top"],["builtin-cheap","cheap","cheap"]]);
eq("内置固定小写名称",builtin.name,"smart");
// 默认步骤跟随维护者当前在用的那套：先用快过期/快重置的额度，再按总续航兜底。
eq("内置六条",builtin.steps.length,6);
eq("内置优先级",builtin.steps.map(s=>[s.billing,s.account,s.filter,s.sort]),[
 ["any","dropWeak","expiring24h","soonest"],
 ["freePlanAndPlan","dropWeak","expiring3d","expiringEnduranceMost"],
 ["freePlanAndPlan","any","expiring24h","soonest"],
 ["freeAndFreePlan","dropWeak","any","smartest"],
 ["freePlanAndPlan","any","expiring7d","expiringEnduranceMost"],
 ["any","any","any","totalEnduranceMost"]
]);
eq("内置名称不可被语言或草稿改写",normalizeSchemes([{...BUILTIN,name:"Smart IR"}])[0].name,"smart");
eq("四列规则",RULE_COLUMNS.map(c=>c.key),["billing","account","filter","sort"]);
// 免费模型参与四条到期筛选，排序时按不过期垫底，因此不再禁止这些组合。
eq("免费续航合法",validateScheme({name:"x",steps:[{billing:"free",account:"any",filter:"any",sort:"totalEnduranceMost"}]}),[]);
eq("免费到期合法",validateScheme({name:"x",steps:[{billing:"free",account:"any",filter:"expiring24h",sort:"soonest"}]}),[]);
eq("免费最聪明合法",validateScheme({name:"x",steps:[{billing:"free",account:"any",filter:"any",sort:"smartest"}]}),[]);
eq("空名称非法",validateScheme({name:"",steps:[{}]}).length>0,true);
eq("旧规则迁移",normalizeSchemes([{id:"x",name:"旧",steps:[{main:"paid",sub:"soon24h"}]}]).find(s=>s.id==="x").steps[0],{billing:"paid",account:"any",filter:"expiring24h",sort:"soonest"});

const now=Date.now(),H=3600000,D=86400000;
const infos=[
 {type:"free",price:0,intelligence:90,abilityRanks:{abilityIndex:10},context:300000,totalTokens:100,perUnit:100,ttft:50,account:"a"},
 {type:"free",price:0,intelligence:70,abilityRanks:{abilityIndex:40},context:200000,totalTokens:200,perUnit:200,ttft:20,account:"a"},
 {type:"freePlan",price:0.02,intelligence:80,abilityRanks:{abilityIndex:20},expireAt:now+H,expireLeft:10,expireTokens:1000,totalTokens:5000,account:"b"},
 {type:"plan",price:0.2,intelligence:75,abilityRanks:{abilityIndex:30},expireAt:now+2*D,expireLeft:20,expireTokens:2000,totalTokens:4000,account:"c"},
 {type:"paid",price:0.5,intelligence:65,abilityRanks:{abilityIndex:50},totalTokens:300,perUnit:500,account:"d"},
 {type:"paid",price:null,intelligence:null,totalTokens:null,perUnit:null,account:"e"}
];
function run(steps,indices=[0,1,2,3,4,5],src=infos){
 const bag={};indices.forEach((infoIndex,i)=>bag["p"+i]=src[infoIndex]);
 const s=make({providers:{},pools:{g:bag},schemes:[{slug:"s",name:"测试",enabled:true,steps}]}).s;
 return s("g",indices.map((_,i)=>({key:"p"+i})));
}
const step=(billing="any",account="any",filter="any",sort="order")=>({billing,account,filter,sort});
eq("免费最聪明",run([step("free","any","any","smartest")],[0,1]),[0,1]);
eq("上下文大于272k",run([step("any","any","contextOver272k","order")],[0,1]),[0,1]);
eq("上下文小于等于272k",run([step("any","any","contextMax272k","order")],[0,1]),[1,0]);
eq("24h最快到期",run([step("any","any","expiring24h","soonest")],[2,3]),[0,1]);
eq("到期续航最多",run([step("any","any","expiring7d","expiringEnduranceMost")],[2,3]),[1,0]);
eq("总续航最多",run([step("any","any","any","totalEnduranceMost")],[0,1]),[1,0]);
eq("总续航最少",run([step("any","any","any","totalEnduranceLeast")],[0,1]),[0,1]);
eq("最耐用",run([step("paid","any","any","durable")],[4,5]),[0,1]);
eq("速度最快",run([step("any","any","any","speed")],[0,1]),[1,0]);
eq("最贵缺数据最后",run([step("any","any","any","pricey")],[3,2,5]),[0,1,2]);
eq("最便宜缺数据最后",run([step("any","any","any","cheap")],[3,2,5]),[1,0,2]);
eq("最聪明缺数据最后",run([step("any","any","any","smartest")],[0,1,5]),[0,1,2]);
eq("无匹配按顺序",run([step("plan","any","contextOver272k","smartest")],[0,1]),[0,1]);
eq("并列按顺序",run([step("any","any","any","smartest")],[1,1]),[0,1]);
// 规则 4 只排序、不淘汰：每条规则把过滤后的全部候选按指标排进输出，并列与缺
// 指标保持路由组原顺序；后面的规则只处理剩下的模型。
// 0=C(强) 1=A 2=B(A=B 并列) 为免费；3=D 4=E 5=F 为付费。
const multiInfos=[
 {type:"free",price:0,intelligence:95,abilityRanks:{abilityIndex:5},account:"x"},
 {type:"free",price:0,intelligence:60,abilityRanks:{abilityIndex:60},account:"y"},
 {type:"free",price:0,intelligence:60,abilityRanks:{abilityIndex:60},account:"z"},
 {type:"paid",price:0.5,intelligence:70,abilityRanks:{abilityIndex:40},account:"p"},
 {type:"paid",price:0.2,intelligence:50,abilityRanks:{abilityIndex:70},account:"q"},
 {type:"paid",price:0.9,intelligence:40,abilityRanks:{abilityIndex:80},account:"r"},
];
eq("免费并列按原顺序，付费随后",run([step("free","any","any","smartest"),step("paid","any","any","order")],[0,1,2,3,4,5],multiInfos),[0,1,2,3,4,5]);
eq("后一条规则对剩余模型按指标重排",run([step("free","any","any","order"),step("paid","any","any","pricey")],[0,1,2,3,4,5],multiInfos),[0,1,2,5,3,4]);
eq("单条排序规则也输出全部候选",run([step("any","any","any","smartest")],[0,1,2,3,4,5],multiInfos),[0,3,1,2,4,5]);
const random=run([step("any","any","any","random")]);
eq("随机仍是完整排列",random.slice().sort(),[0,1,2,3,4,5]);
console.log("pass:",pass,"fail:",fail);
process.exit(fail?1:0);
