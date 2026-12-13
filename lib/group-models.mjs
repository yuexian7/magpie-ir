// Add reference selections to existing groups using only original gateway IDs.
export function addSelectedModels(config, selections, rows) {
  const next=JSON.parse(JSON.stringify(config)); let added=0;
  for(const g of next.groups || []) {
    const wanted=new Set(selections?.[g.id] || []); if(!wanted.size)continue;
    const members=new Set(g.members || []), placed=new Set(g.placed || []);
    for(const r of rows || []) for(const m of r.models || []) {
      if(m.off || m.disabled || !wanted.has(m.realModel?.id || m.libraryId))continue;
      const ref=r.providerId+"/"+(m.apiId||m.id);
      if(!members.has(ref) && !placed.has(ref)) {members.add(ref);placed.add(ref);added++;}
    }
    g.members=[...members];g.placed=[...placed];
  }
  return {config:next,added};
}

export function chatToolGroups(config, chatOnly, rows) {
  const next=JSON.parse(JSON.stringify(config));
  next.groups=(next.groups || []).filter(g=>g.note!=="ir-chat-tools-managed");
  if(Array.isArray(next.groupOrder))next.groupOrder=next.groupOrder.filter(id=>!String(id).startsWith("ir-tools-"));
  const targets={};
  for(const original of next.groups.slice()){
    const blocked=new Set((chatOnly?.[original.id]||[]).map(x=>x.replace("|","/")));
    if(!blocked.size || original.disabled || original.hidden)continue;
    const ids=rows?.[original.id] || [];
    const kept=ids.filter(id=>!blocked.has(id));
    if(!kept.length)continue;
    const id="ir-tools-"+original.id;
    const clone={...original,id,name:(original.name||original.id)+" · 工具",note:"ir-chat-tools-managed",members:kept,placed:kept,match:[],off:[],unlists:true};
    clone.rules=(original.rules||[]).map(r=>{const uses=[r.use,...(r.more||[])].filter(x=>kept.includes(x));return {...r,use:uses[0],more:uses.slice(1)};}).filter(r=>r.use);
    if(clone.pick && !kept.includes(clone.pick))delete clone.pick;
    if(clone.review && !kept.includes(clone.review))delete clone.review;
    next.groups.push(clone);if(!Array.isArray(next.groupOrder))next.groupOrder=[];next.groupOrder.push(id);targets[original.id]=id;
  }
  return {config:next,targets};
}
