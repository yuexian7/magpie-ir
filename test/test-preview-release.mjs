// Fake GitHub: prove the preview path refuses existing releases and never edits one.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishPreview } from '../research/preview-release.mjs';
const dir=await mkdtemp(join(tmpdir(),'ir-preview-flow-'));
const tag='v0.9.6-preview.1', version=tag.slice(1), path='/repos/yuexian7/magpie-ir';
const old={id:1,tag_name:'v0.9.5',name:'stable',body:'stable',target_commitish:'main',published_at:'2026-01-01',draft:false,prerelease:false,assets:[]};
let releases=[old], calls=[];
const git=(...args)=>args[0]==='show'?'preview notes':'a'.repeat(40);
async function call(url,options={}) {
  calls.push([url,options]);
  if(options.method) throw Error('unexpected mutation');
  if(url===path+'/releases/latest')return old;
  if(url.startsWith(path+'/releases?'))return releases;
  if(url===path+'/git/matching-refs/tags/')return [{ref:'refs/tags/v0.9.5',object:{sha:'b'.repeat(40)}}];
  if(url===path+'/git/ref/heads/main')return {ref:'refs/heads/main',object:{sha:'a'.repeat(40)}};
  if(url===path+'/git/ref/tags/'+tag)return {object:{type:'commit',sha:'a'.repeat(40)}};
  throw Error('unexpected read '+url);
}
const args={call,git,path,tag,version,dir};
await publishPreview({...args,mode:'snapshot'});
const inventory=JSON.parse(await readFile(join(dir,'release-history.before.json'),'utf8'));
assert.equal(inventory.releases[0].tag,'v0.9.5');assert.equal(inventory.latestId,1);
await assert.rejects(publishPreview({...args,mode:'snapshot'}),e=>e.code==='EEXIST');
releases=[old,{...old,id:2,tag_name:tag}];
await assert.rejects(publishPreview({...args,mode:'release'}),/already exists/);
await assert.rejects(publishPreview({...args,version:'0.9.7',mode:'release'}),/manifest/);
assert(calls.every(([,o])=>!o.method));
console.log('Preview history/create-only guards passed; no old release mutated.');
