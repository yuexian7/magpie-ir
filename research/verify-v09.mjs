// Bounded, serial regression runner. No background job duplication or shell pipelines.
import { readdirSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
// Release mode: test the exact Git index (not ignored caches in the working tree),
// with a fresh home/config and generated historical usage. Never read the user's accounts.
if (process.argv.includes('--staged')) {
  const temp = mkdtempSync(join(tmpdir(),'ir-v09-release-')), work=join(temp,'package'), home=join(temp,'home'), cfg=join(home,'.config','magpie');
  mkdirSync(work); mkdirSync(cfg,{recursive:true});
  // Chrome resolves its default Windows profile from USERPROFILE/AppData. A
  // synthetic home must be structurally valid or debugging rejects every profile.
  mkdirSync(join(home,'AppData','Local'),{recursive:true});
  mkdirSync(join(home,'AppData','Roaming'),{recursive:true});
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const tree=git('write-tree'); git('checkout-index','--all','--prefix='+work.split('\\').join('/')+'/');
  if(tree!==git('write-tree'))throw new Error('index changed while exporting');
  const forbidden=['.ir-usage-index.json','.ir-bridge-token','.ir-fingerprints.json','page/data.js','page/jobs.js','page/fp-progress.js'];
  if(forbidden.some(path=>existsSync(join(work,path))))throw new Error('unexpected private files in index');
  const save=(name,data)=>writeFileSync(join(cfg,name),JSON.stringify(data));
  const ps=Array.from({length:48},(_,i)=>({id:'fixture-'+i,models:['basic','plus'],off:i===47}));
  save('providers.json',{providers:ps,groups:[]});
  save('plugin-providers.json',ps.map(p=>({id:p.id,name:p.id,accounts:[{accountId:'sample'}],models:p.models.map((id,i)=>({id,name:id,rate:i+1}))})));
  save('quotas.json',Object.fromEntries(ps.map(p=>[p.id+'/sample',{quota:{windows:[{name:'通用',limit:1000,amount:800,display:'800 积分'}]}}])));
  for(const name of ['quota-history.json','credits-daily.json','settings.json'])save(name,{});
  save('plugins.json',{plugins:[]});
  const t=Date.now(), usage=[];
  for(let i=0;i<ps.length-1;i++)for(let j=0;j<40;j++)usage.push(JSON.stringify({provider:ps[i].id,providerAccount:'sample',served:ps[i].models[j%2],t:new Date(t-(40-j)*60000).toISOString(),in:1000,out:250,ms:800,ttft_ms:200,credits:j%2+1}));
  writeFileSync(join(cfg,'usage.jsonl'),usage.join('\n')+'\n');
  const {readUsageIndex}=await import(pathToFileURL(join(work,'lib','endurance.mjs')));
  await readUsageIndex(join(work,'.ir-usage-index.json'),join(cfg,'usage.jsonl'),()=> 'sample',{forceSave:true});
  console.log('RELEASE_TREE',tree,'SYNTHETIC_ROWS',usage.length,'OUTPUT',work);
  const r=spawnSync(process.execPath,[join(work,'research','verify-v09.mjs')],{cwd:work,stdio:'inherit',env:{...process.env,HOME:home,USERPROFILE:home,IR_CFG:cfg},timeout:10*60_000});
  if(r.error || r.signal || r.status!==0)process.exitCode=1;
} else {
const dir = join(root, 'research', 'test-logs'); mkdirSync(dir, { recursive: true });
const files = (path) => readdirSync(path,{withFileTypes:true}).flatMap(d=>d.isDirectory()?files(join(path,d.name)):/\.(mjs|js)$/.test(d.name)?[join(path,d.name)]:[]);
const syntax = ['host.js','routing-core.mjs','bridge-run.mjs', ...readdirSync(join(root,'page')).filter(s=>s.endsWith('.js')).filter(s=>!['data.js','jobs.js','fingerprints.js','fp-progress.js','data-version.js','fp-service.js'].includes(s)).map(s=>join('page',s)), ...files(join(root,'lib')), ...readdirSync(root).filter(s=>/^test-.*\.mjs$/.test(s))];
for (const path of syntax) {
  const r=spawnSync(process.execPath,['--check',path],{cwd:root,encoding:'utf8',timeout:10000});
  if(r.status!==0 || r.signal || r.error){console.error('SYNTAX FAIL',path,r.stderr,r.error?.code);process.exit(1);}
}
console.log('SYNTAX',syntax.length,'PASS');
const tests=readdirSync(root).filter(n=>/^test-.*\.mjs$/.test(n)).sort(); const results=[];
for(const name of tests){
  const r=spawnSync(process.execPath,[name],{cwd:root,encoding:'utf8',timeout:45000,maxBuffer:4*1024*1024});
  const row={name,status:r.status,signal:r.signal,error:r.error?.code,skipped:/^SKIP /m.test(r.stdout||'')}; results.push(row);
  writeFileSync(join(dir,name+'.log'),(r.stdout||'')+'\n'+(r.stderr||''));
  console.log(JSON.stringify({...row,...(r.status===0?{}:{output:((r.stdout||'')+'\n'+(r.stderr||'')).slice(-1800)})}));
}
writeFileSync(join(dir,'v09-results.json'),JSON.stringify(results,null,2));
const failed=results.filter(r=>r.status!==0 || r.signal || r.error),skipped=results.filter(r=>r.skipped);
console.log('SUMMARY',tests.length,'failed='+failed.length,'skipped='+skipped.length);
process.exitCode=failed.length || skipped.length ? 1 : 0;
}
