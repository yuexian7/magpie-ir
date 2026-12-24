import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,utimes,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
import {pathToFileURL} from "node:url";
import {acquireLibraryLock,readLibraryLock,releaseLibraryLock,touchLibraryLock,withLibraryGuard} from "../lib/library-job.mjs";
const root=await mkdtemp(join(tmpdir(),"ir-lib-race-")),moduleURL=pathToFileURL(join(process.cwd(),"lib/library-job.mjs")).href;
const run=async(code)=>{const child=spawn(process.execPath,["--input-type=module","-e",code],{stdio:"inherit"});await new Promise((ok,bad)=>{child.once("error",bad);child.once("exit",c=>c===0?ok():bad(new Error("child exit "+c)));});};
try{
 const lock=join(root,"lock");
 await writeFile(lock,JSON.stringify({token:1,pid:0,beatAt:1}));await utimes(lock,new Date(0),new Date(0));
 const contenders=[2,3].map(t=>run(`import {acquireLibraryLock} from ${JSON.stringify(moduleURL)};import {writeFile} from "node:fs/promises";const r=await acquireLibraryLock(${JSON.stringify(lock)},${t},{now:Date.now(),pid:${process.pid}});await writeFile(${JSON.stringify(root)}+"/result-${t}",JSON.stringify(r));`));
 await Promise.all(contenders);
 const results=await Promise.all([2,3].map(t=>readFile(join(root,"result-"+t),"utf8").then(JSON.parse)));
 assert.equal(results.filter(Boolean).length,1,"stale recovery must produce exactly one claim");
 const owner=(await readLibraryLock(lock)).token;
 assert.equal(await acquireLibraryLock(lock,4,{now:1,pid:process.pid}),null,"queued caller stale clock must not reclaim a live lock");
 assert.equal((await readLibraryLock(lock)).token,owner);
 await releaseLibraryLock(lock,1);await touchLibraryLock(lock,1,{pid:123});
 assert.equal((await readLibraryLock(lock)).token,owner,"late release/touch must not mutate new owner");
 // dead guard ticket: ignored without deleting/replacing somebody else's guard.
 await writeFile(lock+".guard.99999999.1.dead",JSON.stringify({number:1,choosing:false,pid:99999999}));
 assert.equal(await withLibraryGuard(lock,async()=>true),true);
 const job=join(root,"job");await writeFile(job,JSON.stringify({token:1,phase:"downloading",updatedAt:1}));
 const writer=(token,phase,count)=>run(`import {withLibraryGuard,acceptLibraryJob} from ${JSON.stringify(moduleURL)};import {readFile,writeFile,rename} from "node:fs/promises";for(let i=0;i<${count};i++){await withLibraryGuard(${JSON.stringify(job)},async()=>{const old=JSON.parse(await readFile(${JSON.stringify(job)},"utf8"));const next={token:${token},phase:${JSON.stringify(phase)},updatedAt:Date.now()};if(!acceptLibraryJob(old,next))return;const tmp=${JSON.stringify(job)}+"."+process.pid;await writeFile(tmp,JSON.stringify(next));await rename(tmp,${JSON.stringify(job)});});}`);
 await Promise.all([writer(1,"downloading",30),writer(1,"cancelled",1)]);
 assert.equal(JSON.parse(await readFile(job,"utf8")).phase,"cancelled");
 await Promise.all([writer(1,"ready",30),writer(2,"downloading",1)]);
 assert.equal(JSON.parse(await readFile(job,"utf8")).token,2);
 console.log("library race: real processes stale-lock single claim, late release/touch, dead guard and progress/cancel/new-token PASS");
}finally{await rm(root,{recursive:true,force:true});}