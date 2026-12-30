import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {planGroupModelSync,reconcileSelectedModels} from "../lib/group-models.mjs";
import {assertIRGroupIds,assertGroupSettingsPatch,isIRGroupId,deleteIRGroups} from "../lib/group-policy.mjs";
import {renameIRGroup} from "../lib/group-id.mjs";
// 专项回归：路由组「添加模型」面板顶部的全选。
// 顶层的全选语义是「这个组要整份模型库」，不是「当前过滤/搜索结果里的都勾上」：
// 库之后新增的供应商要自动跟上，关掉「过滤 N 个月」也不能漏掉被隐藏的老模型。
// 供应商/系列组名前的小全选不在这个语义里，它们仍然只影响自己那一片。
const now=new Date("2026-12-20T12:00:00Z").getTime();
const pub=(id,date)=>({id,providerId:id.split("/")[0],...(date?{releaseDate:date}:{})});
const entries=[pub("pub/old","2025-01-01"),pub("pub/recent","2026-11-01"),pub("pub/unknown")];
const mkRows=(list)=>[{providerId:"acc",models:list.map(m=>({id:m.id.split("/")[1],realModel:{id:m.id}}))}];
const rows=mkRows(entries);
const config=()=>({groups:[{id:"ir-all",members:[],placed:[]},{id:"ir-some",members:[],placed:[]}],groupOrder:["ir-all","ir-some"]});
const noFilter={noChat:false,imageOnly:false,filter:false};
const filters={noChat:false,imageOnly:false,filter:false};

// 一、顶层全选按整份模型库选中，而不是保存下来的那串 ID。
let out=planGroupModelSync({config:config(),selections:{"ir-all":[],"ir-some":[]},providers:{},filters:{"ir-all":filters,"ir-some":filters},ownership:{},rows,entries,now,rowsComplete:true,selectAll:{"ir-all":true}});
assert.deepEqual([...out.selections["ir-all"]].sort(),["pub/old","pub/recent","pub/unknown"],"全选组的选择结果就是整份模型库");
assert.deepEqual([...out.selections["ir-some"]],[],"没勾全选的组保持原样");
assert.deepEqual([...out.config.groups[0].members].sort(),["acc/old","acc/recent","acc/unknown"],"全选组把库里能映射到的模型全部加入");
assert.deepEqual([...out.config.groups[1].members],[],"同一次刷新里另一个组不被牵连");

// 二、模型库新增供应商/模型后自动跟上，不需要用户再勾一遍。
const entriesLater=[...entries,pub("pub2/fresh","2026-12-10")];
const rowsLater=mkRows(entriesLater);
const runAll=(cfg,sel,prov,own,filter)=>planGroupModelSync({config:cfg,selections:sel,providers:prov,filters:{"ir-all":filter,"ir-some":filter},ownership:own,rows:rowsLater,entries:entriesLater,now,rowsComplete:true,selectAll:{"ir-all":true}});
out=runAll(out.config,out.selections,out.providers,out.ownership,filters);
assert.ok(out.selections["ir-all"].includes("pub2/fresh"),"新增供应商的模型在全选组里自动被勾上");
assert.ok(out.config.groups[0].members.includes("acc/fresh"),"新增模型自动进入全选组");
const again=runAll(out.config,out.selections,out.providers,out.ownership,filters);
assert.deepEqual(again.selections,out.selections,"第二轮选择幂等");
assert.deepEqual(again.config.groups[0].members,out.config.groups[0].members,"第二轮成员幂等，不会反复改写配置");

// 三、年龄过滤只管成员，不管全选意图：开着过滤时老模型不进组，关掉就回来。
const ageOn={noChat:false,imageOnly:false,filter:true,months:6};
const filtered=runAll(again.config,again.selections,again.providers,again.ownership,ageOn);
assert.ok(filtered.selections["ir-all"].includes("pub/old"),"全选意图不受年龄过滤影响");
assert.equal(filtered.config.groups[0].members.includes("acc/old"),false,"年龄过滤仍然拦得住过旧成员");
assert.equal(filtered.config.groups[0].members.includes("acc/recent"),true,"过滤范围内的成员照常加入");
const reopened=runAll(filtered.config,filtered.selections,filtered.providers,filtered.ownership,filters);
assert.equal(reopened.config.groups[0].members.includes("acc/old"),true,"关掉「过滤 N 个月」后老模型回到全选组");

// 四、没有全选标记就恢复旧行为：新条目不会被偷偷勾上（否则手动选择会被越改越多）。
const plain=planGroupModelSync({config:config(),selections:{"ir-all":[]},providers:{},filters:{"ir-all":filters},ownership:{},rows:rowsLater,entries:entriesLater,now,rowsComplete:true});
assert.deepEqual([...plain.selections["ir-all"]],[],"没勾全选时不会自动选上整库");
assert.deepEqual([...plain.config.groups[0].members],[],"没勾全选的空选择组不会凭空长出成员");

// 五、宿主侧持久化：manageGroupEdit 保存标记、改名迁移、删组清理。
const host=readFileSync("host.js","utf8");
let text=JSON.stringify({providers:[],groups:[{id:"ir-all",members:[],placed:[]},{id:"ir-some",members:[],placed:[]}]});
let stored={},job;
const ctx={num:Number,loadState:async()=>stored,updateJob:async(_k,p)=>job={...job,...p},join:(...p)=>p.join("/"),
  readFile:async path=>path==="data"?"window.__IR_DATA__ = "+JSON.stringify({rows})+";":text,
  writeAtomic:async(_f,v)=>text=v,mkdir:async()=>{},writeFile:async()=>{},mutateState:async fn=>fn(stored),clearFileCache:()=>{},
  DIR:"fixture",DATA_DIR:"fixture",DATA_JS:"data",MODEL_LIBRARY:"library",readModelLibrary:async()=>({models:entries}),
  assertIRGroupIds,assertGroupSettingsPatch,isIRGroupId,deleteIRGroups,reconcileSelectedModels,renameIRGroup,GROUP_EDIT_FIELDS:[],groupModelsBusy:false,compressBusy:false,groupEditBusy:false};
vm.runInNewContext(host.slice(host.indexOf("async function manageGroupEdit("),host.indexOf("// ---------------------------------------------------------------- 模型指纹"))+";this.manage=manageGroupEdit",ctx);
// 宿主按 token 单调递增判重，测试也必须逐次递增，否则第二次调用会被当成重放直接返回。
let token=0;
const save=(req)=>ctx.manage({configDir:"fixture",irGroupEdit:{token:++token,patch:{},...req}},async()=>{});
await save({ids:["ir-all"],selectAll:{"ir-all":true}});
assert.equal(job.phase,"done",job.error);
assert.equal(stored.groupModelSelectAll["ir-all"],true,"宿主把全选标记写进状态");
assert.equal(stored.groupModelSelectAll["ir-some"],undefined,"没提交的组不受影响");
await save({ids:["ir-all"],selectAll:{"ir-all":false}});
assert.equal(stored.groupModelSelectAll["ir-all"],undefined,"取消全选时标记被删掉，不是留个 false");
await save({ids:["ir-all"],selectAll:{"ir-all":true}});
await save({ids:["ir-all"],renameTo:"ir-all2"});
assert.equal(stored.groupModelSelectAll["ir-all2"],true,"改名后全选标记跟着迁移");
assert.equal(stored.groupModelSelectAll["ir-all"],undefined,"旧 id 上不留残留");
await save({ids:["ir-all2"],delete:true});
assert.equal(job.phase,"done",job.error);
assert.equal(stored.groupModelSelectAll["ir-all2"],undefined,"删组时清理全选标记");
console.log("group select-all: whole-library pick, library growth, age filter toggle and host persistence PASS");