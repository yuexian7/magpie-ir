import assert from "node:assert/strict";
import {downloadModelLibrary,MODEL_LIBRARY_TIMEOUT_MS} from "../lib/model-library.mjs";
// 专项回归：模型库刷新的两份「用户能看懂」的保证。
// 1) 连接层瞬时失败必须自己重试，不能一次 10 秒的连接超时就判死刷新的整个流程；
//    2026-12-22 用户就是这样连点两次刷新都失败，页面只写「下载进程已退出」。
// 2) 非连接类错误（HTTP 4xx/5xx、响应不合法）不许重试：重试只会把错误放大成等待。
const payload=JSON.stringify({dataDate:"2026-12-22",models:[{main:{id:"m1",name:"M1",releaseDate:"2026-12-01"},info:{id:"m1",providerId:"p",providerName:"P"},index:{abilityIndex:50}}]});
const bodyResponse=()=>new Response(payload,{status:200,headers:{"content-type":"application/json"}});
const connectTimeout=()=>Object.assign(new TypeError("fetch failed"),{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});

// 一、第一次连接超时、第二次成功：结果必须是成功，且只报一次「重试」进度。
{
  let calls=0;const progress=[];
  const data=await downloadModelLibrary({
    fetchImpl:async()=>{calls++;if(calls===1)throw connectTimeout();return bodyResponse();},
    onProgress:p=>progress.push(p),
  });
  assert.equal(calls,2,"连接超时后必须再试一次");
  assert.equal(data.count,1);
  assert.ok(progress.some(p=>p.retried===true&&p.attempt===2),"重试时给出可见的进度，别让页面看起来卡死");
  assert.ok(progress.some(p=>p.phase==="done"),"重试成功后照常报完成");
}

// 二、连续连接失败：重试用完就抛原始错误，不能无限重试。
{
  let calls=0;
  await assert.rejects(
    () => downloadModelLibrary({fetchImpl:async()=>{calls++;throw connectTimeout();}}),
    (err)=>/fetch failed/.test(String(err?.message)),
  );
  assert.equal(calls,3,"最多三轮（原始 + 两次重试）");
}

// 三、HTTP 错误和坏响应不重试：那不是网络抖动。
{
  let calls=0;
  await assert.rejects(
    () => downloadModelLibrary({fetchImpl:async()=>{calls++;return new Response("boom",{status:503});}}),
    (err)=>/503/.test(String(err?.message)),
  );
  assert.equal(calls,1,"HTTP 503 只请求一次");
}
{
  let calls=0;
  await assert.rejects(
    () => downloadModelLibrary({fetchImpl:async()=>{calls++;return new Response(JSON.stringify({models:[]}),{status:200});}}),
    (err)=>/没有模型/.test(String(err?.message)),
  );
  assert.equal(calls,1,"响应里没有模型不重试");
}

// 四、已经收到正文才断的，不在这一层重试（避免把半截数据当成功）。
{
  let calls=0;
  // 假响应：先给一小段正文，再在同一个 reader 上抛连接重置。
  const partial=()=>({ok:true,status:200,headers:{get:()=>null},body:{getReader(){let n=0;return{async read(){if(n++===0)return{done:false,value:new TextEncoder().encode('{"models":[')};throw Object.assign(new Error("fetch failed"),{cause:{code:"ECONNRESET"}});}};}}});
  await assert.rejects(
    () => downloadModelLibrary({fetchImpl:async()=>{calls++;return partial();}}),
    (err)=>/fetch failed/.test(String(err?.message)),
  );
  assert.equal(calls,1,"已经开始收数据就不再重试");
}

// 五、取消不算失败：用户点了取消就是取消，不能落成 error。
{
  const ac=new AbortController();
  ac.abort();
  await assert.rejects(
    () => downloadModelLibrary({fetchImpl:async()=>bodyResponse(),signal:ac.signal}),
    (err)=>err?.name==="ModelLibraryCancelledError",
  );
}
console.log("library retry/self-heal: transient connect retry, bounded attempts, no retry on HTTP/bad body/partial body, cancel PASS");