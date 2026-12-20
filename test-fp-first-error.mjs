import assert from "node:assert/strict";
import { join } from "node:path";
import { runPageWorker } from "./lib/fp-service.mjs";
import { prepare, putOnce, dir } from "./lib/fp-mailbox.mjs";
import { tempRoot, request, json } from "./research/fp-test-support.mjs";
const root=tempRoot(), token=Date.now(); prepare(root,token);
putOnce(join(dir(root,token),"request.json"),{target:request(token),gateway:"http://127.0.0.1:3425",at:Date.now()});
let count=0;
await runPageWorker({root,token,preflight:async()=>({ok:true,pin:"fixture",model:"p/m",account:"a"}),detectorLoader:async()=>({builtAt:"fixture",detector:{}}),
 ask:async()=>++count===1?{ok:false,code:"http",httpStatus:400,error:"first real rejection"}:{ok:true,text:"1, 2, 3"},
 runner:async({sampleTransport})=>{
  const signal=new AbortController().signal;
  await sampleTransport({challenge:{prompt:"fixture"},round:1,index:0,signal});
  await sampleTransport({challenge:{prompt:"fixture"},round:1,index:1,signal});
  return {error:"fixture stopped",samples:[],decision:"unscorable"};
 }});
const job=json(join(dir(root,token),"terminal.json")).job;
assert.equal(job.httpStatus,400); assert.equal(job.rawError,"first real rejection"); assert.equal(job.failureCode,"http");
console.log("fingerprint first rejection survives later concurrent success PASS");
