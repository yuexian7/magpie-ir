import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import vm from "node:vm";
import {ensureModelLibrary, readModelLibraryMeta, resolveRealModel} from "../lib/model-library.mjs";
import {isLibraryTerminal,newerLibraryJob,terminalLibraryJob} from "../lib/library-job.mjs";
const dir=await mkdtemp(join(tmpdir(),"ir-library-refresh-")),file=join(dir,"library.json");
const model=(id,score=70)=>({id,name:id,abilityIndex:score,context:100000,prices:{usd:{cacheRead:1}}});
const response=models=>async()=>({ok:true,headers:{get:()=>null},text:async()=>JSON.stringify({models,dataDate:"2026-12-14",updatedAt:"2026-12-15"})});
try {
  const first=await ensureModelLibrary({file,force:true,now:100,fetchImpl:response([model("a")])});
  assert.equal(first.data.fetchedAt,100);assert.equal(first.data.previousCount,null);assert.equal(first.data.countDelta,null);
  const added=await ensureModelLibrary({file,force:true,now:200,fetchImpl:response([model("a"),model("b")])});
  assert.equal(added.data.previousCount,1);assert.equal(added.data.countDelta,1);assert.equal(added.data.dataDate,"2026-12-14");
  const same=await ensureModelLibrary({file,force:true,now:300,fetchImpl:response([model("a"),model("b")])});
  assert.equal(same.data.countDelta,0);assert.equal((await readModelLibraryMeta(file)).fetchedAt,300);
  const sourceMeta=await readModelLibraryMeta(file);
  assert.equal(sourceMeta.dataDate,"2026-12-14");assert.equal(sourceMeta.updatedAt,"2026-12-15");
  assert.equal(sourceMeta.format,"deepsuck-models-main-info-index-v1");
  assert.equal(sourceMeta.sourceUrl,"https://deepsuck.icu/api/llm-ranking/models?date=all&info=1&index=1");
  const removed=await ensureModelLibrary({file,force:true,now:400,fetchImpl:response([model("a")])});assert.equal(removed.data.countDelta,-1);
  const failure=await ensureModelLibrary({file,force:true,now:500,fetchImpl:async()=>{throw new Error("offline");}});
  assert.equal(failure.data.fetchedAt,400);assert.equal(failure.data.countDelta,-1);assert.equal(failure.downloaded,false);
  const cached=await ensureModelLibrary({file,now:401,known:await readModelLibraryMeta(file),fetchImpl:async()=>{throw new Error("must not fetch");}});assert.equal(cached.data,null);
} finally { await rm(dir,{recursive:true,force:true}); }
const source={id:"deepseek-flash"};
const old={models:[model("deepseek-v4-flash")]},fresh={models:[model("deepseek-v4-flash"),model("deepseek-v4.1-flash",90)]};
assert.equal(resolveRealModel(source,old).model.id,"deepseek-v4-flash");
assert.equal(resolveRealModel(source,fresh).automatic.id,"deepseek-v4.1-flash");
const override={id:"deepseek-v4-flash",name:"Manual"};
assert.equal(resolveRealModel(source,fresh,override).model.id,override.id);
assert.equal(resolveRealModel(source,fresh,null).model.id,"deepseek-v4.1-flash");
const app=await readFile("page/app.js","utf8"),host=await readFile("host.js","utf8");
const block=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
const helpers=block("  function libraryCountChange(","  function renderSettings(");
const ctx={finite:Number.isFinite};vm.runInNewContext(helpers,ctx);
assert.equal(ctx.libraryCountChange({countDelta:0}),"与上次一致");
assert.equal(ctx.libraryCountChange({countDelta:2}),"比上次增加 2 个");
assert.equal(ctx.libraryCountChange({countDelta:-2}),"比上次减少 2 个");
assert.equal(ctx.libraryDisplayMeta({fetchedAt:10,count:1},{phase:"ready",fetchedAt:20,count:2,countDelta:1,dataDate:"new"}).fetchedAt,20);
assert.equal(ctx.libraryDisplayMeta({fetchedAt:10},{phase:"error",fetchedAt:20}).fetchedAt,10);
assert.equal(ctx.libraryDisplayMeta({fetchedAt:20,count:2},{phase:"ready",fetchedAt:20,count:2,dataDate:"new"}).dataDate,"new","同获取时间回执立即补源日期");
assert.equal(ctx.newerLibraryDisplayJob({phase:"downloading",token:1,updatedAt:100},{phase:"error",token:1,updatedAt:200}).phase,"error");
assert.equal(ctx.newerLibraryDisplayJob({phase:"cancelled",token:1,updatedAt:300},{phase:"downloading",token:1,updatedAt:200}).phase,"cancelled");
const m={id:"alias",apiId:"original",type:"paid",providerContext:50000,realModelAutomatic:{id:"new"},realModelCandidates:["old"]};
const r={providerId:"p",key:"p|account",models:[m]},state={actualModels:{"p||original":{id:"manual"},"p||alias":{id:"manual"},"p|account|alias":{id:"manual"}},dirtyKeys:{actualModels:new Set()},abilityScores:{},data:{rows:[r],modelLibraryEntries:[model("old",30),model("new",90),model("manual",50)]}};
const feedback=block("  function applyRealModelFeedback()","  function newestModelFirst(");
const feedbackCtx={state,realModelKey:()=>"p||original",modelKeyOf:()=>"ability",callLimitKeyOf:()=>"p|original",finite:Number.isFinite,asMap:x=>x,renderEndurance(){},renderGroups(){},previewState:{},touchConfig(){}};
vm.runInNewContext(feedback,feedbackCtx);feedbackCtx.applyRealModelFeedback();assert.equal(m.realModel.id,"manual");
feedbackCtx.chooseRealModel(r,m,null);assert.equal(Object.keys(state.actualModels).length,0);assert.equal(m.realModel.id,"new");assert.equal(m.intelligence,90);assert.equal(m.context,50000);
assert.ok(app.includes("await pullData();"));assert.ok(app.includes('if(state.tab==="settings")renderSettings();'));
assert.ok(app.includes("数据截止"));assert.ok(host.includes("s.libraryMeta = modelLibraryMeta"));
assert.ok(app.includes('lt = libraryNoticeKey(l)') && app.includes('function libraryNoticeKey(job)'),"每次手动任务单独显示失败或成功，且重试次数不会吞掉最终失败");
assert.ok(app.includes('+ ":" + (Number(job?.attempt) || 0)'),"提示键包含尝试次数");
const manageSource=host.slice(host.indexOf("async function manageModelLibrary("),host.indexOf("let groupBusy",host.indexOf("async function manageModelLibrary(")));
const managed={lastLibraryToken:5},meta={mtimeMs:7,size:20,fetchedAt:Date.now()},patches=[];
const manageCtx={libraryBusy:false,num:Number,loadState:async()=>managed,readJSONFile:async()=>({token:5,phase:"ready",fetchedAt:meta.fetchedAt,count:2}),readModelLibraryMeta:async()=>meta,
  MODEL_LIBRARY:"cache",MODEL_LIBRARY_TTL:604800000,DIR:"root",join:(...a)=>a.join("/"),LIBRARY_JOB:"root/.ir-library-job.json",LIBRARY_LOCK:"root/.ir-library-job.lock",LIBRARY_CANCEL:"root/.ir-library-cancel.json",
  updateJob:async(kind,p)=>patches.push(p),mutateState:async fn=>fn(managed),
  readLibraryProgress:async()=>null,writeLibraryJob:async()=>{},writeLibraryJobIfAllowed:async job=>{await manageCtx.writeLibraryJob(job);return true;},syncLibraryProgress:async()=>{},writeLibraryCancelMarker:async()=>{},
  readLibraryLock:async()=>null,libraryLockActive:()=>false,acquireLibraryLock:async()=>({token:5}),releaseLibraryLock:async()=>{},
  newerLibraryJob,isLibraryTerminal,terminalLibraryJob};
vm.runInNewContext(manageSource,manageCtx);
await manageCtx.manageModelLibrary({irLibraryRefreshAt:5},true,async()=>null);assert.equal(managed.lastLibraryApplied,undefined);
assert.equal(patches.at(-1).phase,"ready","重算忙不隐藏已下载的ready元数据");
await manageCtx.manageModelLibrary({irLibraryRefreshAt:5},true,async()=>{managed.libraryMeta=meta;return {};});assert.equal(managed.lastLibraryApplied,5);
assert.equal(patches.at(-1).count,2);
let runs=0;await manageCtx.manageModelLibrary({irLibraryRefreshAt:5},true,async()=>{runs++;return {};});assert.equal(runs,0);
// A living worker lock beats stale byte progress; do not cancel it at 90 seconds.
{
  const active={token:5,phase:"downloading",updatedAt:Date.now()-200000},livePatches=[];
  const liveCtx={...manageCtx,readJSONFile:async()=>active,readLibraryLock:async()=>({token:5,pid:123,beatAt:Date.now()}),libraryLockActive:()=>true,updateJob:async(_k,p)=>livePatches.push(p),writeLibraryCancelMarker:async()=>{throw Error("must not kill living worker");}};
  vm.runInNewContext(manageSource,liveCtx);await liveCtx.manageModelLibrary({irLibraryRefreshAt:6},true,async()=>null);
  assert.equal(livePatches.at(-1).phase,"downloading");
}
// Expired worker state must become terminal in the authoritative file so a new token can retry.
for(const phase of ["downloading","parsing"]){
  let authoritative={token:5,phase,updatedAt:Date.now()-200000},spawned=0;
  const retryState={lastLibraryToken:5},retryPatches=[],writes=[];
  const retryCtx={...manageCtx,loadState:async()=>retryState,readJSONFile:async()=>authoritative,
    writeLibraryJob:async(job)=>{writes.push(job);authoritative=job;},writeLibraryJobIfAllowed:async(job)=>{writes.push(job);authoritative=job;return true;},syncLibraryProgress:async()=>{},
    updateJob:async(kind,p)=>retryPatches.push(p),mutateState:async fn=>fn(retryState),open:async()=>({fd:2,close:async()=>{}}),log:{info(){}},
    workerSpawner:{spawn:(exe,args)=>{spawned++;assert.equal(args[1],"6");return {once(){},unref(){}};}},process:{versions:{},execPath:"node"}};
  const retrySource=manageSource.replace('const {spawn}=await import("node:child_process");',"const {spawn}=workerSpawner;");
  vm.runInNewContext(retrySource,retryCtx);
  await retryCtx.manageModelLibrary({irLibraryRefreshAt:6},true,async()=>null);
  assert.equal(authoritative.phase,"error");assert.equal(writes[0].phase,"error");assert.equal(spawned,0);
  await retryCtx.manageModelLibrary({irLibraryRefreshAt:6},true,async()=>null);
  assert.equal(spawned,1);assert.equal(retryState.lastLibraryToken,6);assert.equal(retryPatches.at(-1).phase,"downloading");
}
// Cancel: authoritative files become cancelled, no run()/no group write, no spawn, old cache untouched.
{
  const cancelState={lastLibraryToken:5,lastLibraryCancel:0},cancelWrites=[],cancelPatches=[];let cancelRuns=0,cancelSpawned=0;
  const cancelJob={token:5,phase:"downloading",receivedBytes:10,fetchedAt:1,count:2,updatedAt:Date.now()-1000};
  const cancelCtx={...manageCtx,loadState:async()=>cancelState,readJSONFile:async()=>cancelJob,
    readLibraryProgress:async()=>({...cancelJob,updatedAt:cancelJob.updatedAt-10}),
    writeLibraryJob:async(job)=>cancelWrites.push(job),syncLibraryProgress:async()=>{},writeLibraryCancelMarker:async()=>{},
    updateJob:async(k,p)=>cancelPatches.push(p),mutateState:async fn=>fn(cancelState),releaseLibraryLock:async()=>{},
    acquireLibraryLock:async()=>({token:5}),
    workerSpawner:{spawn:()=>{cancelSpawned++;return {once(){},unref(){}};}},process:{versions:{},execPath:"node"}};
  vm.runInNewContext(manageSource.replace('const {spawn}=await import("node:child_process");',"const {spawn}=workerSpawner;"),cancelCtx);
  await cancelCtx.manageModelLibrary({irLibraryRefreshAt:5,irLibraryCancelAt:99},true,async()=>{cancelRuns++;return {};});
  assert.equal(cancelWrites[0].phase,"cancelled");assert.equal(cancelWrites[0].token,5);assert.match(cancelWrites[0].error,/已取消/);
  assert.equal(cancelState.lastLibraryCancel,99);assert.equal(cancelState.lastLibraryToken,5);
  assert.equal(cancelRuns,0);assert.equal(cancelSpawned,0);assert.equal(cancelPatches.at(-1).phase,"cancelled");
}
console.log("library refresh: metadata, automatic/manual/default, ready application and stale running new-token retry PASS");
