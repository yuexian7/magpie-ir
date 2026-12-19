// IR groups use one real-model selection; unrelated native groups stay untouched.
import { isIRGroupId } from "./group-policy.mjs";
import { modelRef, normalizeModelRefs } from "./model-refs.mjs";
export { modelRef } from "./model-refs.mjs";
// Provider IDs here are model-library publishers, not local magpie accounts.
// A snapshot prevents re-adding a model the user deliberately unchecked.
export function advanceProviderSelections(selections={},providers={},entries=[],ids=Object.keys(providers)) {
  const next=JSON.parse(JSON.stringify(selections)),subscriptions=JSON.parse(JSON.stringify(providers));
  for(const id of ids) {
    if(!isIRGroupId(id))continue;
    const picked=new Set(next[id]||[]);
    for(const [provider,sub] of Object.entries(subscriptions[id]||{})) {
      if(!sub?.enabled)continue;
      const current=entries.filter(m=>String(m.providerId||m.providerName||"unknown")===provider).map(m=>m.id);
      const known=new Set(Array.isArray(sub.known)?sub.known:current);
      for(const model of current)if(!known.has(model))picked.add(model);
      sub.known=[...new Set([...known,...current])];
    }
    next[id]=[...picked];
  }
  return {selections:next,providers:subscriptions};
}
export function selectedOriginalRefs(selections,rows,filters={}) {
  const wanted=new Set(selections||[]),refs=new Set();
  for(const r of rows||[])for(const m of r.models||[]) {
    if(m.off||m.disabled||!wanted.has(m.realModel?.id||m.libraryId))continue;
    if(filters.noChat&&m.callLimit==="chat")continue;
    if(filters.imageOnly&&!supportsImage(m))continue;
    refs.add(modelRef(r,m));
  }return [...refs];
}
export function supportsImage(m) {
  // 只看 Magpie 自己的配置：enrichGroupFilterRows 写入的 magpieSupportsImage，
  // 或 Magpie 原模型显式给出的 image/vision/input。模型库的 realModel.input
  // 是目录能力，不代表这个账号实际开了图片输入，绝不能兜底。
  if(!m)return false;
  if(typeof m.magpieSupportsImage==="boolean")return m.magpieSupportsImage;
  const inputs=Array.isArray(m.input)?m.input:[];
  return m.image===true||m.vision===true||inputs.some(x=>/^(image|images|图片)$/i.test(String(x)));
}
export function groupModelWithinAge(model,filter={},now=Date.now()) {
  if(filter.filter!==true)return true;
  const raw=Number(model?.releasedAt),date=Number.isFinite(raw)&&raw>0?(raw<1e12?raw*1000:raw):Date.parse(String(model?.releaseDate||model?.publishedAt||""));
  const value=Number(filter.months),months=Number.isFinite(value)&&value>0?Math.min(100,Math.max(1,Math.trunc(value))):6;
  const cutoff=new Date(now),day=cutoff.getDate();
  cutoff.setDate(1);cutoff.setMonth(cutoff.getMonth()-months);
  cutoff.setDate(Math.min(day,new Date(cutoff.getFullYear(),cutoff.getMonth()+1,0).getDate()));
  return Number.isFinite(date)&&date>=cutoff.getTime()&&date<=now;
}
export function reconcileSelectedModels(config,selections,rows,ownership={},filters={},ids=Object.keys(selections||{}),entries=[],now=Date.now()) {
  const next=JSON.parse(JSON.stringify(config)),owned={...ownership};let added=0,removed=0;
  const catalog=new Map(entries.map(m=>[m.id,m]));
  for(const g of next.groups||[]) {
    if(!isIRGroupId(g.id)||!ids.includes(String(g.id))||g.hidden)continue;
    const previous=new Set([...(g.members||[]),...(g.placed||[])]);
    const filter=filters[g.id]||{};
    const selected=(selections[g.id]||[]).filter(id=>groupModelWithinAge(catalog.get(id),filter,now));
    const matching=selectedOriginalRefs(selected,rows,filter);
    const wanted=new Set(matching);
    removed+=[...previous].filter(ref=>!wanted.has(ref)).length;
    added+=matching.filter(ref=>!previous.has(ref)).length;
    g.members=[...matching];g.placed=[...matching];owned[g.id]=[...matching];
    // Match rules and nested/native references cannot silently re-add unchecked models.
    g.match=[];g.off=[];g.fast=[];g.ultra=[];
  }return {config:next,ownership:owned,added,removed};
}
// Legacy compatibility: never create tool-suffix groups.
export function addSelectedModels(config,selections,rows) {return reconcileSelectedModels(config,selections,rows);}
export function chatToolGroups(config) {return {config:JSON.parse(JSON.stringify(config)),targets:{}};}

// Refresh planner: no I/O; the host must only declare rowsComplete after a successful
// current-config collection. An incomplete library is not evidence of a deletion.
// Missing selections are bootstrapped from the group itself, never from the whole
// library or another group. Explicit [] remains a deliberate empty selection.
export function planGroupModelSync({config,selections={},providers={},rows,entries,ownership={},filters={},excludeIds=[],rowsComplete=false,libraryComplete=true,resolvedGroupRefs={},now=Date.now()}={}) {
  let nextConfig=JSON.parse(JSON.stringify(config||{}));
  let nextSelections=JSON.parse(JSON.stringify(selections||{}));
  let nextProviders=JSON.parse(JSON.stringify(providers||{}));
  let nextOwnership=JSON.parse(JSON.stringify(ownership||{}));
  const skipped=[],bootstrapped=[],ids=[];
  const eligible=(nextConfig.groups||[]).filter(g=>isIRGroupId(g.id)&&!g.hidden&&!excludeIds.includes(g.id));
  const result=()=>({config:nextConfig,selections:nextSelections,providers:nextProviders,ownership:nextOwnership,added:0,removed:0,skipped,bootstrapped,ids});
  if(!rowsComplete||!Array.isArray(rows)||libraryComplete===false||!Array.isArray(entries)||!entries.length){
    for(const g of eligible)skipped.push({id:g.id,reason:"snapshot-not-ready"});
    return result();
  }
  const libraryIds=new Set(entries.map(m=>m?.id).filter(Boolean).map(String));
  const refs=new Map(),ambiguous=new Set();
  for(const r of rows)for(const m of r.models||[]){
    const ref=modelRef(r,m),id=m.realModel?.id||m.libraryId;
    if(!id)continue;
    if(refs.has(ref)&&refs.get(ref)!==String(id))ambiguous.add(ref);
    refs.set(ref,String(id));
  }
  for(const ref of ambiguous)refs.delete(ref);
  for(const g of eligible){
    if(!Object.prototype.hasOwnProperty.call(nextSelections,g.id)){
      let original=resolvedGroupRefs[g.id];
      if(!Array.isArray(original)){
        original=[...new Set([...(g.members||[]),...(g.placed||[])])];
        if((g.match||[]).length||(g.off||[]).length||(g.fast||[]).length||(g.ultra||[]).length||original.some(ref=>typeof ref!=="string"||ref.replace(/^magpie\//,"").startsWith("group/")||ref.includes("*")||/^(re|free):/.test(ref))){
          skipped.push({id:g.id,reason:"selection-needs-resolved-refs"});continue;
        }
      }
      const normalized=normalizeModelRefs(original.map(ref=>String(ref).replace(/^magpie\//,"").replace(/:(none|minimal|low|medium|high|xhigh|max)(\+(?:none|minimal|low|medium|high|xhigh|max))*$/i,"")),rows);
      if(normalized.some(ref=>!refs.has(ref))){skipped.push({id:g.id,reason:"selection-unresolved"});continue;}
      nextSelections[g.id]=[...new Set(normalized.map(ref=>refs.get(ref)))];
      bootstrapped.push(g.id);
    }
    if(!Array.isArray(nextSelections[g.id])){skipped.push({id:g.id,reason:"selection-invalid"});continue;}
    // Retain missing IDs in state: a catalog outage must not forget user intent.
    const picked=[...new Set(nextSelections[g.id].map(String))];
    if(picked.some(id=>!libraryIds.has(id))){skipped.push({id:g.id,reason:"selected-model-not-in-library"});continue;}
    const currentRefs=new Set(rows.flatMap(r=>(r.models||[]).map(m=>modelRef(r,m))));
    const existing=normalizeModelRefs([...(g.members||[]),...(g.placed||[])],rows);
    if(picked.length&&existing.some(ref=>currentRefs.has(ref)&&!refs.has(ref))){skipped.push({id:g.id,reason:"real-model-unresolved"});continue;}
    const advanced=advanceProviderSelections({[g.id]:picked},{[g.id]:nextProviders[g.id]||{}},entries,[g.id]);
    nextSelections[g.id]=advanced.selections[g.id];
    if(Object.prototype.hasOwnProperty.call(nextProviders,g.id))nextProviders[g.id]=advanced.providers[g.id];
    ids.push(g.id);
  }
  const reconciled=reconcileSelectedModels(nextConfig,nextSelections,rows,nextOwnership,filters,ids,entries,now);
  nextConfig=reconciled.config;nextOwnership=reconciled.ownership;
  return {...result(),added:reconciled.added,removed:reconciled.removed};
}
