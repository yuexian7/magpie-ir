// Upload the exact local v0.12.5 commit through official Git Database APIs.
// Main fast-forward only; no force/delete. Object writes are sequential and journaled.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
const base='f40a3ece6f2d7aa354630f7d432e69e124d55c8f', head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(), commits=[head];
const repo='/repos/yuexian7/magpie-ir', api='https://api.github.com';
const git=(...args)=>execFileSync('git',args,{stdio:['ignore','pipe','pipe']});
assert.equal(git('remote','get-url','origin').toString().trim(),'https://github.com/yuexian7/magpie-ir.git');
assert.equal(git('rev-parse','HEAD').toString().trim(),head);
const credential=execFileSync('git',['credential','fill'],{input:'protocol=https\nhost=github.com\npath=yuexian7/magpie-ir.git\n\n',encoding:'utf8',timeout:10000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}});
const secret=credential.split(/\r?\n/).find(s=>s.startsWith('password='))?.slice(9);assert(secret);
const log=new URL('./ir-0125-push-receipts.jsonl',import.meta.url);
async function call(endpoint,json) {
 const method=json?(endpoint==='/git/refs/heads/main'?'PATCH':'POST'):'GET';
 const r=await fetch(api+repo+endpoint,{method,signal:AbortSignal.timeout(30000),headers:{Authorization:'Bearer '+secret,Accept:'application/vnd.github+json','User-Agent':'ir-exact-git-objects','X-GitHub-Api-Version':'2022-11-28',...(json?{'Content-Type':'application/json'}:{})},body:json?JSON.stringify(json):undefined});
 if(!json&&r.status===404)return null;
 assert(r.ok,method+' '+endpoint+' HTTP '+r.status);const value=await r.json();
 if(json)await appendFile(log,JSON.stringify({endpoint,sha:value.sha??value.object?.sha,ref:value.ref})+'\n');
 return value;
}
assert.equal((await call('/git/ref/heads/main')).object.sha,base);
const branch='refs/heads/main',tag='refs/tags/v0.12.5';
assert.equal(git('rev-parse','HEAD^').toString().trim(),base);const priorTag=await call('/git/ref/tags/v0.12.5');if(priorTag)assert.equal(priorTag.object.sha,head);
// Parent is already verified on remote main, so all its blobs/trees exist.
const uploaded=new Set(git("ls-tree","-r","-t",base).toString().split("\n").filter(Boolean).map(line=>line.split("\t")[0].split(" ")[2]));
function entries(tree){return git('ls-tree','-z',tree).toString().split('\0').filter(Boolean).map(s=>{const [meta,path]=s.split('\t');const [mode,type,sha]=meta.split(' ');return {path,mode,type,sha};});}
async function treeObject(sha) {
 if(uploaded.has(sha))return;
 const existing=await call('/git/trees/'+sha);if(existing){assert.equal(existing.sha,sha);uploaded.add(sha);return;}
 const tree=entries(sha);
 for(const e of tree) {
  if(e.type==='tree')await treeObject(e.sha);
  else {
   assert(e.type==='blob' && ['100644','100755'].includes(e.mode));
   if(!uploaded.has(e.sha)) {
    const exists=await call('/git/blobs/'+e.sha);
    if(exists)assert.equal(exists.sha,e.sha);
    else assert.equal((await call('/git/blobs',{encoding:'base64',content:git('cat-file','blob',e.sha).toString('base64')})).sha,e.sha);
    uploaded.add(e.sha);
   }
  }
 }
 assert.equal((await call('/git/trees',{tree})).sha,sha,'tree changed');uploaded.add(sha);
}
function person(line) {
 const m=/^(?:author|committer) (.*) <([^>]+)> (\d+) ([+-])(\d{2})(\d{2})$/.exec(line);assert(m);
 const offset=(+m[5]*60 + +m[6])*60000*(m[4]==='+'?1:-1);
 return {name:m[1],email:m[2],date:new Date(+m[3]*1000+offset).toISOString().slice(0,19)+m[4]+m[5]+':'+m[6]};
}
for(const sha of commits) {
 if(await call('/git/commits/'+sha))continue;
 const raw=git('cat-file','commit',sha).toString();const split=raw.indexOf('\n\n');const headers=raw.slice(0,split).split('\n');
 assert(headers.length===4);const tree=headers[0].slice(5),parents=[headers[1].slice(7)];await treeObject(tree);
 const created=await call('/git/commits',{tree,parents,message:raw.slice(split+2),author:person(headers[2]),committer:person(headers[3])});
 assert.equal(created.sha,sha,'API changed exact commit identity; stop before refs');console.log('exact commit',sha);
}
for(const ref of [branch,tag]){
 const old=await call('/git/ref/'+ref.slice(5));
 if(ref===branch){if(old.object.sha!==head){assert.equal(old.object.sha,base);assert.equal((await call('/git/refs/heads/main',{sha:head,force:false})).object.sha,head);}} else if(old)assert.equal(old.object.sha,head);
 else assert.equal((await call('/git/refs',{ref,sha:head})).object.sha,head);
 console.log(ref,head);
}
assert.equal((await call('/git/ref/heads/main')).object.sha,head);
console.log('Exact release commit, tree, v0.12.5 tag and main published; no force.');