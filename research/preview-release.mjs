// Create-only preview flow. Before publishing, compare the previous release and tag
// inventory and bind every upload to the receipt for this particular new draft.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const byId = (a,b) => a.id-b.id;

export async function publishPreview({call,git,path,tag,version,mode,dir}) {
  assert(dir && version==='0.9.6-preview.1' && path==='/repos/yuexian7/magpie-ir' && tag==='v'+version,'provide the reviewed preview manifest for this version');
  async function list(endpoint) {
    const out=[];
    for(let page=1;;page++) {
      const rows=await call(path+endpoint+'?per_page=100&page='+page);
      assert(Array.isArray(rows)); out.push(...rows); if(rows.length<100)return out;
    }
  }
  async function refs() {
    const tags=await call(path+'/git/matching-refs/tags/');
    const main=await call(path+'/git/ref/heads/main');
    assert(Array.isArray(tags) && tags.length && main.ref==='refs/heads/main');
    return [main,...tags].map(r=>r.object.sha+' '+r.ref).sort();
  }
  const latest=()=>call(path+'/releases/latest');
  async function describe(r) {
    const a=r.assets.length<30 ? r.assets : await list('/releases/'+r.id+'/assets');
    return {id:r.id,tag:r.tag_name,target:r.target_commitish,name:r.name,bodyHash:sha(r.body||''),published:r.published_at,draft:r.draft,pre:r.prerelease,
      assets:a.map(a=>({id:a.id,name:a.name,size:a.size,digest:a.digest??null,state:a.state})).sort(byId)};
  }
  const history=join(dir,'release-history.before.json'), receipt=join(dir,'preview-draft.json');
  const releases=await list('/releases');
  if(mode==='snapshot') {
    const l=await latest(), before=await refs();
    assert(!releases.some(r=>r.tag_name===tag) && !before.some(s=>s.endsWith('refs/tags/'+tag)), 'tag or release already exists');
    assert(!l.draft && !l.prerelease && releases.some(r=>r.id===l.id));
    const all=[]; for(const r of releases)all.push(await describe(r));
    await mkdir(dir,{recursive:true});
    await writeFile(history,JSON.stringify({path,tag,latestId:l.id,latest:l.tag_name,refs:before,releases:all.sort(byId)},null,2)+'\n',{flag:'wx'});
    console.log(JSON.stringify({action:mode,latest:l.tag_name,releases:all.length,refs:before.length}));return;
  }
  const old=JSON.parse(await readFile(history,'utf8'));
  assert(old.path===path && old.tag===tag,'wrong inventory');
  const head=git('rev-parse','HEAD'); assert.equal(git('rev-parse',tag+'^{commit}'),head);
  const ref=await call(path+'/git/ref/tags/'+encodeURIComponent(tag));
  const remoteHead=ref.object.type==='tag'?(await call(path+'/git/tags/'+ref.object.sha)).object.sha:ref.object.sha;
  assert.equal(remoteHead,head,'wrong remote tag');
  const title='IR '+version+' · Windows x64 配套网关试用版', notes=git('show',head+':releases/'+tag+'.md');
  const same=releases.filter(r=>r.tag_name===tag);assert(same.length<=1);let rel=same[0];
  if(mode==='release') {
    assert(!rel && !old.releases.some(r=>r.tag===tag),'stop: release already exists');
    assert.equal((await latest()).id,old.latestId);
    rel=await call(path+'/releases',{method:'POST',json:{name:title,tag_name:tag,target_commitish:head,body:notes,draft:true,prerelease:true,make_latest:'false'}});
    assert(rel.draft && rel.prerelease && rel.tag_name===tag);
    await writeFile(receipt,JSON.stringify({id:rel.id,tag,head})+'\n',{flag:'wx'});
  } else {
    const own=JSON.parse(await readFile(receipt,'utf8'));
    assert(rel && own.id===rel.id && own.head===head && own.tag===tag && rel.prerelease && rel.name===title && rel.body?.replace(/\r\n/g,'\n')===notes.replace(/\r\n/g,'\n') && !old.releases.some(r=>r.id===rel.id),'not the expected new preview');
    assert(mode==='verify'?!rel.draft:rel.draft,'unexpected draft state');
    const payload=['magpie-intelligent-routing-'+version+'.tgz','magpie-windows-amd64-v0.1.6211-ir-preview.1.zip','magpie-v0.1.6211-ir-preview.1.patch'];
    const sums=(await readFile(join(dir,'SHA256SUMS.txt'),'utf8')).trimEnd().split(/\r?\n/).map(s=>/^([a-f0-9]{64})  ([-\w.]+)$/.exec(s));
    assert(sums.every(Boolean));assert.deepEqual(sums.map(x=>x[2]).sort(),[...payload].sort());
    const names=[...payload,'SHA256SUMS.txt'], assets=await list('/releases/'+rel.id+'/assets');
    assert(assets.every(a=>names.includes(a.name)),'unexpected asset');
    for(const name of names) {
      const bytes=await readFile(join(dir,name)), digest=sha(bytes); assert(bytes.length>0);
      if(name!=='SHA256SUMS.txt')assert.equal(digest,sums.find(x=>x[2]===name)[1]);
      let a=assets.find(a=>a.name===name);
      if(!a && mode==='assets') {
        const url=new URL(rel.upload_url.split('{')[0]);
        assert(url.origin==='https://uploads.github.com' && url.pathname===path+'/releases/'+rel.id+'/assets');
        url.searchParams.set('name',name);
        a=await call(url.href,{method:'POST',bytes,type:name.endsWith('.tgz')?'application/gzip':name.endsWith('.zip')?'application/zip':'text/plain'});
      }
      assert(a?.state==='uploaded' && a.digest==='sha256:'+digest && a.size===bytes.length,'missing or mismatched asset; never clobber: '+name);
      console.log(name,a.size,a.digest);
    }
    if(mode==='publish' || mode==='verify') {
      assert.equal((await latest()).id,old.latestId,'previous Latest changed');
      const now=await refs();for(const r of old.refs)assert(now.includes(r),'old ref changed: '+r);
      for(const r of old.releases) {const c=releases.find(x=>x.id===r.id);assert(c,'missing '+r.tag);assert.deepEqual(await describe(c),r);}
      if(mode==='publish') {
        rel=await call(path+'/releases/'+own.id,{method:'PATCH',json:{draft:false,prerelease:true,make_latest:'false'}});
        assert(rel.id===own.id && !rel.draft && rel.prerelease);
      }
      console.log('Previous releases:',old.releases.length,'; stable Latest:',old.latest);
    }
  }
  console.log(JSON.stringify({action:mode,tag,head,id:rel.id,draft:rel.draft,prerelease:rel.prerelease,url:rel.html_url}));
}
