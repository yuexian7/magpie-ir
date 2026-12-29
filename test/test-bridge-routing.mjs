import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRecovery, prepareGroupRecovery, parseBridgeData } from "../lib/bridge-routing.mjs";
import { previewGroups } from "../lib/route-preview.mjs";
const root = await mkdtemp(join(tmpdir(), "ir-readonly-recovery-"));
const configDir = join(root,"cfg"), pluginDir = join(root,"plugin");
await mkdir(configDir); await mkdir(join(pluginDir,"page"),{recursive:true});
const cfg = join(configDir,"providers.json"), snap = join(pluginDir,"page","data.js");
const group = {id:"g",name:"Static",members:["p/bad","q/good","p/other"],placed:[],routing:"magpie-intelligent-routing/s",affinity:"off"};
const document = {providers:[{id:"p",chat:"https://example.invalid/v1",models:["bad","other"]},{id:"q",chat:"https://example.invalid/v1",models:["good"]}],groups:[group]};
const rows = [{providerId:"p",models:[{id:"bad"},{id:"other"}]},{providerId:"q",models:[{id:"good"}]}];
const metric = (model,intelligence) => ({model,apiId:model,type:"paid",intelligence});
const data = {rows,currentGroups:[structuredClone(group)],previewGroups:previewGroups([group],rows),routingPrefix:"magpie-intelligent-routing",routingData:{modelInfo:{"p|bad":metric("bad",99),"p|other":metric("other",30),"q|good":metric("good",50)},schemes:[{slug:"s",enabled:true,steps:[{billing:"any",account:"any",filter:"any",sort:"smartest"}]}]}};
const args = {configDir,pluginDir,askedModel:"group/g",provider:"p",model:"bad",requestId:"a".repeat(32),until:Date.now()+120000,visibleModels:["p/bad","p/other","q/good","group/g"],requestShape:{path:"/v1/chat/completions",basicChat:true,hasExplicitPin:false,hasRoutingOverrides:false,callerBinding:"b".repeat(64)}};
async function files(doc = document, payload = data) {await writeFile(cfg,JSON.stringify(doc)); await writeFile(snap,"window.__IR_DATA__ = "+JSON.stringify(payload)+";\n");}
async function run(patch = {}, doc = document, payload = data) {await files(doc,payload); return prepareRecovery({...args,...patch});}
let checks=0;
async function refuses(patch={},doc=document,payload=data) {const result=await run(patch,doc,payload); assert.equal(result.applied,false,JSON.stringify(result)); checks++; return result;}
await files();
const before = [await readFile(cfg,"utf8"),await readFile(snap,"utf8")];
const result = await prepareRecovery(args);
assert.equal(result.applied,true,result.reason); assert.deepEqual(result.ordered,["q/good","p/other","p/bad"]); assert.equal(result.routedModel,"q/good");
assert.deepEqual(await prepareRecovery(args),result); checks+=2;
assert.deepEqual([await readFile(cfg,"utf8"),await readFile(snap,"utf8")],before);
assert.deepEqual(await readdir(configDir),["providers.json"]); assert.deepEqual(await readdir(pluginDir),["page"]);
// 旧页面写过的 IR/<slug> 仍能恢复；当前真实前缀是包名。
const legacyGroup={...group,routing:"IR/s"};
const legacyDoc={...document,groups:[legacyGroup]},legacyData={...data,currentGroups:[legacyGroup],previewGroups:previewGroups([legacyGroup],rows)};
assert.deepEqual((await run({},legacyDoc,legacyData)).ordered,result.ordered); checks++;
// 文件夹安装时前缀是文件夹名；同一条路由键仍解析到同一个方案。
const folderGroup={...group,routing:"IR/s"};
const folderDoc={...document,groups:[folderGroup]},folderData={...data,routingPrefix:"IR",currentGroups:[folderGroup],previewGroups:previewGroups([folderGroup],rows)};
assert.deepEqual((await run({},folderDoc,folderData)).ordered,result.ordered); checks++;
for(const patch of [{askedModel:"p/bad"},{askedModel:"group/auto-g"},{requestId:""},{model:"missing"},{until:0},{until:Date.now()+4_000_000},{visibleModels:[]},{visibleModels:["group/g","p/bad"]},{visibleModels:args.visibleModels.concat("p/bad")},{visibleModels:[{id:"p/bad"}]},{requestShape:null}]) await refuses(patch);
for(const patch of [{path:"/v1/responses"},{path:"/v1/messages"},{basicChat:false},{hasExplicitPin:true},{hasRoutingOverrides:true},{callerBinding:""},{unknown:false}]) await refuses({requestShape:{...args.requestShape,...patch}});
const changedGroup = patch => ({...document,groups:[{...group,...patch}]});
for(const patch of [{rules:[{target:"q/good"}]},{match:["free:*"]},{match:["re:.*"]},{members:["group/nested","q/good"]},{members:["p/bad:high","q/good"]},{members:["p/bad@acct","q/good"]},{members:["p/bad"]},{keys:["hold"]},{accounts:["p/account"]},{effort:"high"},{redact:"on"},{context:128000},{compact:10},{sink:true},{affinity:"turn"},{affinity:""},{hidden:true},{disabled:true},{unknown:false},{routing:"pace"},{unlists:true},{auto:true},{template:"smart"},{off:["p/bad"]}]) await refuses({},changedGroup(patch));
for(const patch of [{fallback:["outside/model"]},{hidden:true},{off:true},{unlisted:true},{noModels:true},{models:[]},{pickedFrom:["bad"]},{models:["bad"]},{chat:""}]) await refuses({}, {...document,providers:[{...document.providers[0],...patch},document.providers[1]]});
for(const patch of [{currentGroups:[]},{previewGroups:[]},{previewGroups:[{...data.previewGroups[0],models:data.previewGroups[0].models.slice(1)}]},{routingData:{...data.routingData,modelInfo:{}}},{rows:[rows[1]]},{routingData:{...data.routingData,schemes:[{...data.routingData.schemes[0],steps:[{billing:"any",account:"any",filter:"any",sort:"random"}]}]}}]) await refuses({},document,{...data,...patch});
// caller/session, full directory, exact files, bad member and expiry all bind revision.
await files();
for(const patch of [{requestId:"c".repeat(32)},{until:args.until+1},{model:"other"},{visibleModels:args.visibleModels.concat("unrelated/model")},{requestShape:{...args.requestShape,callerBinding:"c".repeat(64)}}]) {
 const changed=await prepareRecovery({...args,...patch}); assert.equal(changed.applied,true,changed.reason); assert.notEqual(changed.revision,result.revision); checks++;
}
await writeFile(cfg,JSON.stringify(document)+" ");const whitespace=await prepareRecovery(args); assert.equal(whitespace.applied,true);assert.notEqual(whitespace.revision,result.revision);
// literal order obeys placed but never lets a stale placement introduce a member.
const literal={...group,routing:"order",placed:["p/other","p/bad","outside/model"]};
const literalDoc={...document,groups:[literal]}, literalData={...data,currentGroups:[literal],previewGroups:previewGroups([literal],rows)};
// A stale display snapshot that adds a placement cannot widen membership.
literalData.previewGroups[0].models.push({placed:"outside/model",provider:"outside",model:"model",via:null});
await refuses({},literalDoc,literalData);
literal.placed.pop();literalData.previewGroups=previewGroups([literal],rows);
const ordered=await run({},literalDoc,literalData);assert.equal(ordered.applied,true,ordered.reason);assert.deepEqual(ordered.ordered,["p/other","q/good","p/bad"]);
// Exact canonical metrics win over unrelated slash-key aliases.
const polluted={...data,routingData:{...data.routingData,modelInfo:{...data.routingData.modelInfo,"q/good":metric("wrong",1000)}}};
assert.deepEqual((await run({},document,polluted)).ordered,result.ordered);
// A named zero-limit group with omitted affinity is supported, not explicit turn.
const noAffinity={...literal};delete noAffinity.affinity;
assert.equal((await run({}, {...document,groups:[noAffinity]}, {...data,currentGroups:[noAffinity],previewGroups:previewGroups([noAffinity],rows)})).applied,true);
const emptyAffinity={...noAffinity,affinity:""};
assert.equal((await run({}, {...document,groups:[emptyAffinity]}, {...data,currentGroups:[emptyAffinity],previewGroups:previewGroups([emptyAffinity],rows)})).applied,true);
await refuses({},document,{...data,routingData:{...data.routingData,schemes:[{...data.routingData.schemes[0],steps:[{...data.routingData.schemes[0].steps[0],unknown:false}]}]}});
// Full '*' and scoped '*' only succeed with exact complete picks/rows/catalog.
for(const match of [["*"],["p/*","q/*"]]) {
 const wildcard={id:"g",name:"Wildcard",members:[],placed:["q/good"],match,routing:"order",affinity:"off"};
 const doc={...document,groups:[wildcard]}, payload={...data,currentGroups:[wildcard],previewGroups:previewGroups([wildcard],rows)};
 const got=await run({},doc,payload);assert.equal(got.applied,true,got.reason);assert.deepEqual(got.ordered,["q/good","p/other","p/bad"]);checks++;
 await refuses({visibleModels:["p/bad","q/good","group/g"]},doc,payload);
 await refuses({visibleModels:args.visibleModels.concat("p/unknown")},doc,payload);
 await refuses({},doc,{...payload,rows:[rows[1]]});
 if(match.includes("*"))await refuses({visibleModels:args.visibleModels.concat("bare-alias")},doc,payload);
}
assert.deepEqual(parseBridgeData("window.__IR_DATA__ = {} ;"),{});
for(const text of ["alert(1)","window.__IR_DATA__ = {}; alert(1)","window.__IR_DATA__ = (()=>({}))()","window.__IR_DATA__ = null;"]) assert.throws(()=>parseBridgeData(text));
await files(); await writeFile(snap,"window.__IR_DATA__ = (()=>({}))();");assert.equal((await prepareRecovery(args)).applied,false);
// IR 路由组（affinity=turn 等）由同一个 group/ 继续，交给 IR 中间件按 avoid 绕开坏模型。
const irGroup={...group,affinity:"turn"};
const irDoc={...document,groups:[irGroup]}, irData={...data,currentGroups:[irGroup],previewGroups:previewGroups([irGroup],rows)};
await files(irDoc,irData);
assert.equal((await prepareRecovery(args)).applied,false,"direct recovery still rejects affinity=turn");
const groupRecovery=await prepareGroupRecovery(args);
assert.equal(groupRecovery.applied,true,groupRecovery.reason);
assert.equal(groupRecovery.routedModel,"q/good");assert.deepEqual(groupRecovery.ordered,["q/good","p/other","p/bad"]);assert.equal(groupRecovery.groupId,"g");assert.equal(groupRecovery.scope,"one-ir-group-model");checks+=5;
assert.deepEqual(await prepareGroupRecovery(args),groupRecovery);checks++;
await files({...irDoc,groups:[{...irGroup,auto:true}]},irData);assert.equal((await prepareGroupRecovery(args)).applied,false);checks++;
await files(irDoc,{...irData,routingData:{...irData.routingData,schemes:[{...irData.routingData.schemes[0],enabled:false}]}});assert.equal((await prepareGroupRecovery(args)).applied,false);checks++;
await files({...irDoc,groups:[{...irGroup,members:["q/good"]}]},irData);assert.equal((await prepareGroupRecovery(args)).applied,false);checks++;
console.log("bridge-routing read-only recovery tests ok",checks,"matrix checks; retained fixtures",root);
