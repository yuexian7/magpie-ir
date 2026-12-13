// Reference selection owns only the members it actually added; native members stay native.
export const modelRef=(r,m)=>r.providerId+"/"+(m.apiId||m.id);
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
  const inputs=m.realModel?.input||m.input||[];
  return inputs.some(x=>/^(image|images|图片)$/i.test(String(x)))||m.image===true||m.vision===true;
}
export function reconcileSelectedModels(config,selections,rows,ownership={},filters={},ids=Object.keys(selections||{})) {
  const next=JSON.parse(JSON.stringify(config)),owned={...ownership};let added=0,removed=0;
  for(const g of next.groups||[]) {
    if(!ids.includes(String(g.id))||g.hidden)continue;
    const previous=new Set(ownership[g.id]||[]);
    const native=[...new Set([...(g.members||[]),...(g.placed||[])])].filter(x=>!previous.has(x));
    const filter=filters[g.id]||{};
    const excluded=new Set(filter.excluded||[]);
    const acceptable=new Set(selectedOriginalRefs((rows||[]).flatMap(r=>(r.models||[]).map(m=>m.realModel?.id||m.libraryId)),rows,filter));
    const matching=selectedOriginalRefs(selections[g.id],rows,filter).filter(ref=>!excluded.has(ref));
    const wanted=new Set(matching),keep=ref=>(!previous.has(ref)||wanted.has(ref))&&(!filter.noChat&&!filter.imageOnly||acceptable.has(ref)||!rows.some(r=>(r.models||[]).some(m=>modelRef(r,m)===ref)));
    const members=(g.members||[]).filter(keep),placed=(g.placed||[]).filter(keep);
    removed+=(g.members||[]).filter(x=>!keep(x)).length;
    for(const ref of matching)if(!native.includes(ref)&&!members.includes(ref)){members.push(ref);if(!placed.includes(ref))placed.push(ref);added++;}
    g.members=members;g.placed=placed;owned[g.id]=matching.filter(x=>!native.includes(x));
  }return {config:next,ownership:owned,added,removed};
}
// Legacy compatibility: never create tool-suffix groups.
export function addSelectedModels(config,selections,rows) {return reconcileSelectedModels(config,selections,rows);}
export function chatToolGroups(config) {return {config:JSON.parse(JSON.stringify(config)),targets:{}};}
