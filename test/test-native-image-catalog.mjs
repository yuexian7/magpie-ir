import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readNativeModelImages, nativeImageMapOf } from '../lib/native-image-catalog.mjs';
const rows=[{providerId:'p',models:[{id:'internal',apiId:'api'},{id:'off'},{id:'unknown',realModel:{input:['image']}}]}];
const payload={version:'native',providers:{providers:[{id:'p',apiKey:'secret',models:[{id:'api',images:true,ownImages:false},{id:'off',images:false,ownImages:true}]}]}};
assert.deepEqual({...nativeImageMapOf(payload)},{'p/api':true,'p/off':false});
const dir=await mkdtemp(join(tmpdir(),'ir-native-images-'));
try{
  const path=join(dir,'providers-state.json');await writeFile(path,JSON.stringify(payload));
  const opts={cacheDir:dir};
  assert.deepEqual({...await readNativeModelImages(rows,opts)},{'p/internal':true,'p/api':true,'p/off':false});
  assert.deepEqual({...await readNativeModelImages(rows,opts)},{'p/internal':true,'p/api':true,'p/off':false},'unchanged cached read');
  assert.deepEqual({...await readNativeModelImages(rows,{...opts,modelImages:{'p/api':false,'p/off':true}})},{'p/internal':false,'p/api':false,'p/off':true},'live settings override cached native in both directions');
  payload.providers.providers[0].models[0].images=false;await writeFile(path,JSON.stringify(payload)+' ');
  assert.equal((await readNativeModelImages(rows,opts))['p/internal'],false,'size/mtime invalidates cache');
  await writeFile(path,'broken');
  const fallback={...opts,providersJson:{providers:[{id:'p',models:['internal','off']}]},pluginProviders:[{id:'p',models:[{id:'internal',image:true,imageSaid:true},{id:'off',image:false,imageSaid:true}]}]};
  assert.deepEqual({...await readNativeModelImages(rows,fallback)},{'p/internal':true,'p/api':true,'p/off':false},'corrupt state uses vendor metadata without library guess');
  assert.deepEqual({...await readNativeModelImages(rows,{...fallback,modelImages:{'p/unknown':true}})},{'p/internal':true,'p/api':true,'p/off':false,'p/unknown':true},'settings can turn unknown on');
  await rm(path);assert.equal((await readNativeModelImages(rows,fallback))['p/internal'],true,'deleted cache does not retain stale native');
  assert.equal(JSON.stringify(await readNativeModelImages(rows,fallback)).includes('secret'),false);
}finally{await rm(dir,{recursive:true,force:true});}
console.log('native image cache: whitelist + settings + invalidation PASS');
