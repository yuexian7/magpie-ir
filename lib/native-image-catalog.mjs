// Magpie's native effective images already include catalog majority/normalization.
// Do not duplicate a version-dependent catalog algorithm or use IR realModel.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { magpieCapabilityOf } from './group-filter-enrich.mjs';
const files=new Map();
const arr=v=>Array.isArray(v)?v:[];
export function nativeImageMapOf(payload){
  const out=Object.create(null);
  const ps=Array.isArray(payload)?payload:arr(payload?.providers?.providers||payload?.providers);
  for(const p of ps)if(p?.id!=null)for(const m of arr(p.models))
    if(m?.id!=null&&typeof m.images==='boolean')out[String(p.id)+'/'+String(m.id)]=m.images;
  return out;
}
async function cached(path){
  try{
    const s=await stat(path),key=s.mtimeMs+':'+s.ctimeMs+':'+s.size;
    const old=files.get(path);if(old?.key===key)return await old.value;
    // Store only a capability whitelist, never the parsed provider/credential data.
    const cell={key,value:(async()=>nativeImageMapOf(JSON.parse(await readFile(path,'utf8'))))()};
    files.set(path,cell);
    try{return await cell.value;}catch{if(files.get(path)===cell)files.delete(path);return null;}
  }catch{files.delete(path);return null;}
}
// Host supplies native cacheDir (Windows: ~/.cache/magpie). No HTTP or writes.
// Missing/corrupt state falls back to vendor-only; no guessed catalog defaults.
export async function readNativeModelImages(rows,{cacheDir=join(process.env.XDG_CACHE_HOME||join(homedir(),'.cache'),'magpie'),providersJson={},pluginProviders=[],modelImages={}}={}){
  const out=Object.create(null),dir=String(cacheDir||'').replace(/[\/]+$/,'');
  const native=dir?await cached(dir+'/providers-state.json')||{}:{};
  const ps=new Map();
  for(const p of arr(pluginProviders))if(p?.id!=null)ps.set(String(p.id),new Map(arr(p.models).filter(m=>m&&typeof m==='object').map(m=>[String(m.id),m])));
  for(const p of arr(providersJson?.providers)){
    if(p?.id==null)continue;const index=ps.get(String(p.id))||new Map();
    for(const m of arr(p.models))if(m&&typeof m==='object'){const id=String(m.id);index.set(id,{...index.get(id),...m});}
    ps.set(String(p.id),index);
  }
  for(const r of arr(rows))for(const m of arr(r.models)){
    const pid=String(r.providerId||r.key||'unknown'),ids=[...new Set([m.id,m.apiId].filter(x=>x!=null).map(String))];let value;
    for(const id of ids)if(typeof native[pid+'/'+id]==='boolean'){value=native[pid+'/'+id];break;}
    if(value===undefined){const index=ps.get(pid);let raw;for(const id of ids){raw=index?.get(id);if(raw)break;}const cap=magpieCapabilityOf(raw);if(cap)value=cap.supportsImage===true;}
    for(const id of ids)if(typeof modelImages?.[pid+'/'+id]==='boolean'){value=modelImages[pid+'/'+id];break;}
    // Unknown is omitted so enrichGroupFilterRows retains its vendor-only fallback.
    if(typeof value==='boolean')for(const id of ids)out[pid+'/'+id]=value;
  }return out;
}
