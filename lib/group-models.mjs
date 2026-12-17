// IR groups use one real-model selection; unrelated native groups stay untouched.
import { isIRGroupId } from "./group-policy.mjs";
import { modelRef } from "./model-refs.mjs";
export { modelRef } from "./model-refs.mjs";
// Provider IDs here are model-library publishers, not local magpie accounts.
// A snapshot prevents re-adding a model the user deliberately unchecked.
export function advanceProviderSelections(selections={},providers={},entries=[],ids=Object.keys(providers)) {
  const next=JSON.parse(JSON.stringify(selections)),subscriptions=JSON.parse(JSON.stringify(providers));
  for(const id of ids) {
    const picked=new Set(next[id]||[]);
    for(const [provider,sub] of Object.entries(subscriptions[id]||{})) {
      if(!sub?.enabled)continue;
      const current=entries.filter(m=>String(m.providerId||m.providerName||"unknown")===provider).map(m=>m.id);
      const known=new Set(sub.known||current);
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
export function reconcileSelectedModels(config,selections,rows,ownership={},filters={},ids=Object.keys(selections||{})) {
  const next=JSON.parse(JSON.stringify(config)),owned={...ownership};let added=0,removed=0;
  for(const g of next.groups||[]) {
    if(!isIRGroupId(g.id)||!ids.includes(String(g.id))||g.hidden)continue;
    const previous=new Set([...(g.members||[]),...(g.placed||[])]);
    const filter=filters[g.id]||{};
    const matching=selectedOriginalRefs(selections[g.id],rows,filter);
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
