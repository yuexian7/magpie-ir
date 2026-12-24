import assert from "node:assert/strict";
import {copyFile,mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
const source=await readFile("lib/library-worker.mjs","utf8");
const root=await mkdtemp(join(tmpdir(),"ir-worker-io-"));
const payload=JSON.stringify({dataDate:"2026-12-16",models:[{id:"io-model",name:"IO",evidence:"x".repeat(600000)}]});
const server=createServer((req,res)=>{
  let offset=0;
  const tick=()=>{if(res.destroyed)return;if(offset>=payload.length){res.end();return;}res.write(payload.slice(offset,offset+8192));offset+=8192;setTimeout(tick,10);};
  res.setHeader("content-type","application/json");
  if(req.url.startsWith("/heartbeat"))setTimeout(tick,6500);else tick();
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const url="http://127.0.0.1:"+server.address().port;
async function run(mode,urlOverride=url){
  const dir=join(root,mode);await mkdir(join(dir,"lib"),{recursive:true});await mkdir(join(dir,"page"));
  for(const name of ["model-library.mjs","ability-sources.mjs","ability-ranks.mjs","library-job.mjs"])await copyFile(join("lib",name),join(dir,"lib",name));
  const injected=["let injected=0;","async function rename(from,to){","  if(to.endsWith(\".ir-library-job.json\")){","    const job=JSON.parse(await readFile(from,\"utf8\"));","    const active=[\"downloading\",\"parsing\"].includes(job.phase)&&job.receivedBytes>0;","    if(MODE===\"stale-fallback\"&&injected===13){","      const newer={token:124,phase:\"cancelled\",updatedAt:Date.now()+10000};","      await writeFile(to,JSON.stringify(newer));","      await writeFile(join(root,\"page/library-progress.js\"),\"window.__IR_LIBRARY_PROGRESS__ = \"+JSON.stringify(newer)+\";\");","    }","    if((MODE===\"transient\"&&active&&injected<2)||(MODE===\"progress-permanent\"&&active)||(MODE===\"all-permanent\"||MODE===\"stale-fallback\")){","      injected++;await writeFile(join(root,\"injected.json\"),JSON.stringify({injected}));","      throw Object.assign(new Error(\"injected Windows rename contention\"),{code:injected%2?\"EPERM\":\"EBUSY\"});","    }","  }","  if(to.endsWith(\"library-progress.js\")){","    if((MODE===\"display-transient\"&&injected<5)||MODE===\"display-permanent\"){","      injected++;await writeFile(join(root,\"injected.json\"),JSON.stringify({injected}));","      throw Object.assign(new Error(\"injected Windows progress contention\"),{code:injected%2?\"EPERM\":\"EBUSY\"});","    }","  }","  return fsRename(from,to);","}"].join(String.fromCharCode(10)).replaceAll("MODE",JSON.stringify(mode));
  const code=["live","heartbeat"].includes(mode)?source:source.replace("{readFile,writeFile,rename,unlink}","{readFile,writeFile,rename:fsRename,unlink}").replace("async function atomic(path,text,attempts=6){",injected+String.fromCharCode(10)+"async function atomic(path,text,attempts=6){");
  // ES import aliases use `as`, not object destructuring syntax.
  await writeFile(join(dir,"lib/library-worker.mjs"),code.replace("rename:fsRename","rename as fsRename"));
  const old=JSON.stringify({v:1,fetchedAt:1,dataDate:"2026-12-13",count:1,models:[{id:"old"}]});
  await writeFile(join(dir,".ir-model-library.json"),old);
  const child=spawn(process.execPath,[join(dir,"lib/library-worker.mjs"),"123","manual"],{cwd:dir,stdio:["ignore","ignore","pipe"],env:{...process.env,IR_MODEL_LIBRARY_URL:urlOverride}});
  let stderr="";child.stderr.on("data",chunk=>{stderr+=chunk;});
  let heartbeatSeen=false;
  const observer=mode==="heartbeat"?setInterval(async()=>{
    try{const j=JSON.parse(await readFile(join(dir,".ir-library-job.json"),"utf8"));
      const p=await readFile(join(dir,"page/library-progress.js"),"utf8");
      if(j.phase==="downloading"&&j.receivedBytes===0&&j.updatedAt>=started+4000&&p.includes(String(j.updatedAt)))heartbeatSeen=true;
    }catch{}
  },100):null;
  const started=Date.now();
  const result=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(new Error(mode+" timed out"));},60000);child.once("error",reject);child.once("exit",(code,signal)=>{clearTimeout(timer);resolve({code,signal});});});
  clearInterval(observer);
  await assert.rejects(readFile(join(dir,".ir-library-job.lock"),"utf8"),error=>error.code==="ENOENT","worker must release its lock after every terminal");
  assert.doesNotMatch(stderr,/UnhandledPromiseRejection|triggerUncaughtException/);
  const cache=JSON.parse(await readFile(join(dir,".ir-model-library.json"),"utf8"));
  let job;try{job=JSON.parse(await readFile(join(dir,".ir-library-job.json"),"utf8"));}catch{}
  const logText=await readFile(join(dir,".ir-log.txt"),"utf8").catch(()=>"");
  if(["transient","live","heartbeat","progress-permanent","display-transient","display-permanent"].includes(mode)){
    assert.equal(result.code,0,stderr);assert.equal(job.phase,"ready");assert.equal(cache.dataDate,mode==="live"?job.dataDate:"2026-12-16");assert.ok(cache.fetchedAt>1);
    if(mode==="transient")assert.equal(JSON.parse(await readFile(join(dir,"injected.json"),"utf8")).injected,2);
    if(mode==="heartbeat")assert.equal(heartbeatSeen,true,"live header wait must update job and progress heartbeat before bytes arrive");
    assert.equal(job.format,"deepsuck-models-main-info-index-v1");
    assert.equal(job.sourceUrl,cache.sourceUrl);
    if(mode==="progress-permanent"||mode==="display-transient"||mode==="display-permanent"){
      assert.match(stderr,/状态写入失败|进度终态写入失败|进度写入失败/,"stderr must carry the worker write failure");
      assert.match(logText,/ \[op\] library\.worker\./,"op log must carry the worker write failure");
      assert.match(logText,/\(EPERM\)|\(EBUSY\)|状态写入失败/);
    }
  }else{
    if(mode==="stale-fallback"){assert.equal(result.code,0);assert.equal(job.token,124);assert.equal(job.phase,"cancelled");const text=await readFile(join(dir,"page/library-progress.js"),"utf8");assert.match(text,/"token":124/);assert.match(text,/"phase":"cancelled"/);assert.doesNotMatch(text,/终态写入失败/);}
    else{
      // 权威 job 文件全写不进去时，下载缓存已经成功，展示兜底必须写出 ready。
      assert.equal(cache.dataDate,"2026-12-16");
      assert.equal(result.code,1);assert.match(stderr,/终态写入失败/);
      const progress=await readFile(join(dir,"page/library-progress.js"),"utf8");assert.match(progress,/"phase":"ready"/);
      assert.match(logText,/ \[op\] library\.worker\./);
    }
  }
  console.log(mode+": "+JSON.stringify({code:result.code,phase:job?.phase,dataDate:cache.dataDate,bytes:job?.receivedBytes}));
}
try{
  await run("transient");await run("progress-permanent");await run("display-transient");await run("display-permanent");await run("all-permanent");await run("stale-fallback");
  await run("heartbeat",url+"/heartbeat");
  if(process.env.IR_TEST_LIVE_LIBRARY==="1")await run("live","https://deepsuck.icu/api/llm-ranking/models");
  console.log("library worker IO: transient retry, non-fatal progress/display failures, terminal retry fallback, observed failure log PASS");
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});}
