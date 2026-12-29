// IR groups use one real-model selection; unrelated native groups stay untouched.
import { isIRGroupId } from "./group-policy.mjs";
import { modelRef, normalizeModelRefs } from "./model-refs.mjs";
import { parseModelSeries } from "./model-series.mjs";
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
      const matches=(m)=>{const entryProvider=String(m.providerId||m.providerName||"unknown");if(sub.provider||sub.seriesKey)return entryProvider===String(sub.provider||entryProvider)&&(!sub.seriesKey||parseModelSeries(m).key===String(sub.seriesKey));if(provider===entryProvider)return true;return provider.startsWith(entryProvider+"|")&&parseModelSeries(m).key===provider.slice(entryProvider.length+1);};
      const current=entries.filter(matches).map(m=>m.id);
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
  // 组成员是 provider/model 粒度，不能表达账号隔离。只要该模型在任一可用账号
  // 被显式标成仅聊天，就从 noChat 组排除，避免 Magpie 选到受限账号。
  const chatRefs=new Set((rows||[]).flatMap(r=>(r.models||[]).filter(m=>m.callLimit==="chat").map(m=>modelRef(r,m))));
  for(const r of rows||[])for(const m of r.models||[]) {
    if(m.off||m.disabled||!wanted.has(m.realModel?.id||m.libraryId))continue;
    const ref=modelRef(r,m);
    if(filters.noChat&&chatRefs.has(ref))continue;
    if(filters.imageOnly&&!supportsImage(m))continue;
    refs.add(ref);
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

// Remove models that became chat-only from IR groups immediately.  This is
// separate from selection reconciliation because the member may have been
// entered manually (and therefore has no plugin ownership).  Match rules are
// kept intact; a model covered by a match rule receives a reversible automatic
// off entry so Magpie cannot add it back on the next request.
export function pruneChatOnlyMembers(config, rows = [], filters = {}, autoOff = {}, matchRefs = {}) {
  const next = JSON.parse(JSON.stringify(config || {}));
  const nextAuto = JSON.parse(JSON.stringify(autoOff || {}));
  const live = new Map();
  for (const row of rows || []) for (const model of row.models || []) {
    const ref = modelRef(row, model);
    const base = canonicalRef(ref, rows);
    if (!base) continue;
    const cell = live.get(base) || { total: 0, chat: 0 };
    cell.total++; if (model.callLimit === "chat") cell.chat++;
    live.set(base, cell);
  }
  let changed = false, removed = 0, addedOff = 0, restoredOff = 0;
  for (const g of next.groups || []) {
    const id = String(g?.id || "");
    if (!isIRGroupId(id)) continue;
    const noChat = filters?.[id]?.noChat === true;
    const previousAuto = new Set((nextAuto[id] || []).map(ref => canonicalRef(ref, rows)));
    const manualOff = new Set((g.off || []).map(ref => canonicalRef(ref, rows)));
    const covered = new Set((matchRefs?.[id] || []).map(ref => canonicalRef(ref, rows)));
    const currentAuto = new Set();
    const isChat = (raw) => { const cell = live.get(canonicalRef(raw, rows)); return !!cell && cell.chat > 0; };
    if (noChat) {
      for (const field of ["members", "placed"]) {
        if (!Array.isArray(g[field])) continue;
        const before = g[field].length;
        g[field] = g[field].filter(raw => {
          if (String(raw).startsWith("group/")) return true;
          if (!isChat(raw)) return true;
          removed++; return false;
        });
        if (g[field].length !== before) changed = true;
      }
      for (const raw of covered) {
        if (!isChat(raw)) continue;
        if (previousAuto.has(raw)) {
          currentAuto.add(raw);
          if (!Array.isArray(g.off)) g.off = [];
          if (!g.off.some(value => canonicalRef(value, rows) === raw)) { g.off.push(raw); changed = true; addedOff++; }
          continue;
        }
        if (manualOff.has(raw)) continue;
        if (!Array.isArray(g.off)) g.off = [];
        if (!g.off.some(value => canonicalRef(value, rows) === raw)) {
          g.off.push(raw); changed = true; addedOff++;
        }
        currentAuto.add(raw);
      }
    }
    if (!noChat && previousAuto.size && Array.isArray(g.off)) {
      const before = g.off.length;
      g.off = g.off.filter(raw => !previousAuto.has(canonicalRef(raw, rows)));
      if (g.off.length !== before) { changed = true; restoredOff += before - g.off.length; }
    }
    if (currentAuto.size) nextAuto[id] = [...currentAuto];
    else if (Object.hasOwn(nextAuto, id)) { delete nextAuto[id]; changed = true; }
  }
  return { config: next, autoOff: nextAuto, changed, removed, addedOff, restoredOff };
}

// Drop only previously auto-added match exclusions that are no longer needed.
// Manual off entries are never recorded in autoOff and remain untouched.
export function restoreChatOnlyAutoOff(config, rows = [], filters = {}, autoOff = {}, matchRefs = {}) {
  const next = JSON.parse(JSON.stringify(config || {}));
  const live = new Map();
  for (const row of rows || []) for (const model of row.models || []) {
    const ref = canonicalRef(modelRef(row, model), rows);
    if (ref) { const cell = live.get(ref) || { total: 0, chat: 0 }; cell.total++; if (model.callLimit === "chat") cell.chat++; live.set(ref, cell); }
  }
  const nextAuto = {}; let changed = false, restored = 0;
  for (const g of next.groups || []) {
    const id = String(g?.id || ""), prior = (autoOff?.[id] || []).map(ref => canonicalRef(ref, rows));
    if (!isIRGroupId(id) || !prior.length) continue;
    const match = new Set((matchRefs?.[id] || []).map(ref => canonicalRef(ref, rows)));
    const retain = new Set(prior.filter(ref => { const cell = live.get(ref); return filters?.[id]?.noChat === true && cell && cell.chat > 0 && match.has(ref); }));
    const stale = new Set(prior.filter(ref => !retain.has(ref)));
    if (Array.isArray(g.off) && stale.size) {
      const before = g.off.length;
      g.off = g.off.filter(ref => !stale.has(canonicalRef(ref, rows)));
      if (g.off.length !== before) { changed = true; restored += before - g.off.length; }
    }
    if (retain.size) nextAuto[id] = [...retain];
  }
  return { config: next, autoOff: nextAuto, changed, restored };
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
// Canonical identity ignores effort annotations; native stored values remain intact.
function canonicalRef(ref,rows=[]) {
  return normalizeModelRefs([String(ref).replace(/^magpie\//,"").replace(/:(none|minimal|low|medium|high|xhigh|max)(\+(?:none|minimal|low|medium|high|xhigh|max))*$/i,"")],rows)[0];
}
function uniqueRefs(values,rows) {
  const seen=new Set();return (values||[]).filter(ref=>{const key=canonicalRef(ref,rows);if(seen.has(key))return false;seen.add(key);return true;});
}
function effectiveRefs(g,rows,resolvedGroupRefs={}) {
  const off=new Set((g.off||[]).map(ref=>canonicalRef(ref,rows)));
  return [...new Set([...(g.members||[]),...(resolvedGroupRefs[g.id]||[])].map(ref=>canonicalRef(ref,rows)))].filter(ref=>!off.has(ref));
}
export function externalGroupModelRefs(config,ownership={},rows=[],resolvedGroupRefs={}) {
  return Object.fromEntries((config.groups||[]).filter(g=>isIRGroupId(g.id)).map(g=>{
    const owned=new Set((ownership[g.id]||[]).map(ref=>canonicalRef(ref,rows)));
    return [g.id,effectiveRefs(g,rows,resolvedGroupRefs).filter(ref=>!owned.has(ref)&&!ref.startsWith("group/"))];
  }));
}
// Host must reject owned refs; this API is only for explicit native deletion.
export function removeExternalGroupModel(config,id,ref,rows=[],resolvedGroupRefs={}) {
  const next=JSON.parse(JSON.stringify(config)),g=(next.groups||[]).find(g=>g.id===id);
  const key=canonicalRef(ref,rows);
  if(!g||!isIRGroupId(id)||g.hidden||g.note==="IR 插件：上下文压缩模型（自动维护）"||!key||key.startsWith("group/"))return {config:next,removed:0,ref:key};
  const named=[...(g.members||[]),...(g.placed||[])].some(value=>canonicalRef(value,rows)===key);
  const matched=(resolvedGroupRefs[id]||[]).some(value=>canonicalRef(value,rows)===key);
  if(!named&&!matched)return {config:next,removed:0,ref:key};
  for(const field of ["members","placed"])if(Array.isArray(g[field]))g[field]=uniqueRefs(g[field].filter(value=>canonicalRef(value,rows)!==key),rows);
  if(matched||(g.match||[]).length||(g.members||[]).some(value=>canonicalRef(value,rows).startsWith("group/")))g.off=uniqueRefs([...(g.off||[]),key],rows);
  return {config:next,removed:1,ref:key};
}
export function reconcileSelectedModels(config,selections,rows,ownership={},filters={},ids=Object.keys(selections||{}),entries=[],now=Date.now(),resolvedGroupRefs={}) {
  const next=JSON.parse(JSON.stringify(config)),owned=JSON.parse(JSON.stringify(ownership));let added=0,removed=0;
  const catalog=new Map(entries.map(m=>[m.id,m]));
  const liveRefs=new Set((rows||[]).flatMap(r=>(r.models||[]).filter(m=>!m.off&&!m.disabled).map(m=>modelRef(r,m))));
  for(const g of next.groups||[]) {
    if(!isIRGroupId(g.id)||!ids.includes(String(g.id))||g.hidden)continue;
    const previous=new Set(effectiveRefs(g,rows,resolvedGroupRefs));
    const priorOwned=new Set((ownership[g.id]||[]).map(ref=>canonicalRef(ref,rows)));
    const filter=filters[g.id]||{};
    const selected=(selections[g.id]||[]).filter(id=>groupModelWithinAge(catalog.get(id),filter,now));
    const off=new Set((g.off||[]).map(ref=>canonicalRef(ref,rows)));
    const matching=selectedOriginalRefs(selected,rows,filter).filter(ref=>!off.has(ref)),wanted=new Set(matching);
    // 完整有效目录里已不存在的成员也清理（包括 magpie 添加的成员）；嵌套组保持原样。
    const storedRefs=[...(g.members||[]),...(g.placed||[])].map(ref=>canonicalRef(ref,rows));
    const missing=storedRefs.filter(ref=>!ref.startsWith("group/")&&!liveRefs.has(ref));
    const deleted=new Set([...priorOwned].filter(ref=>!wanted.has(ref)).concat(missing));
    const additions=matching.filter(ref=>!previous.has(ref));
    removed+=[...deleted].filter(ref=>previous.has(ref)||storedRefs.includes(ref)).length;added+=additions.length;
    for(const field of ["members","placed"]) {
      if(Array.isArray(g[field])||additions.length)g[field]=uniqueRefs([...(g[field]||[]).filter(ref=>!deleted.has(canonicalRef(ref,rows))),...additions],rows);
    }
    owned[g.id]=[...new Set([...priorOwned].filter(ref=>wanted.has(ref)&&previous.has(ref)).concat(additions))];
    // Native match/off/fast/ultra/pick/review/rules and settings are opaque.
  }return {config:next,ownership:owned,added,removed};
}
// Legacy compatibility: never create tool-suffix groups.
export function addSelectedModels(config,selections,rows) {return reconcileSelectedModels(config,selections,rows);}
export function chatToolGroups(config) {return {config:JSON.parse(JSON.stringify(config)),targets:{}};}

// Refresh planner: no I/O; the host must only declare rowsComplete after a successful
// current-config collection. An incomplete library is not evidence of a deletion.
// Missing selections stay missing; native members never become IR ownership.
export function planGroupModelSync({config,selections={},providers={},rows,entries,ownership={},filters={},excludeIds=[],rowsComplete=false,libraryComplete=true,resolvedGroupRefs={},selectAll={},now=Date.now()}={}) {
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
      skipped.push({id:g.id,reason:"selection-not-configured"});continue;
    }
    if(!Array.isArray(nextSelections[g.id])){skipped.push({id:g.id,reason:"selection-invalid"});continue;}
    // Retain missing IDs in state: a catalog outage must not forget user intent.
    let picked=[...new Set(nextSelections[g.id].map(String))];
    // 「全选」模式：用户直接勾了「添加模型」面板顶部的全选，意图是「这个组要全部模型」。
    // 每次刷新都按整份模型库重算（不是拿上一轮结果），所以模型库新增条目、
    // 关掉「过滤 N 个月」都会自动跟上，且结果幂等，不会反复改写 providers.json。
    const allOn=!!(selectAll&&selectAll[g.id]===true);
    const pending=allOn?picked.filter(id=>!libraryIds.has(id)):[];
    if(allOn)picked=[...new Set([...picked.filter(id=>libraryIds.has(id)),...libraryIds])];
    if(picked.some(id=>!libraryIds.has(id))){skipped.push({id:g.id,reason:"selected-model-not-in-library"});continue;}
    const currentRefs=new Set(rows.flatMap(r=>(r.models||[]).map(m=>modelRef(r,m))));
    const effective=new Set(effectiveRefs(g,rows,resolvedGroupRefs));
    const filteredRefs = new Set(filters?.[g.id]?.noChat === true
      ? (rows || []).flatMap(r => (r.models || []).filter(m => m.callLimit === "chat").map(m => canonicalRef(modelRef(r, m), rows)))
      : []);
    // A still-live owned ref missing from the native group is external deletion.
    const deletedIds=new Set((nextOwnership[g.id]||[]).map(ref=>canonicalRef(ref,rows)).filter(ref=>currentRefs.has(ref)&&refs.has(ref)&&!effective.has(ref)&&!filteredRefs.has(ref)).map(ref=>refs.get(ref)));
    // 全选组不排除「原生里被删掉的成员」：用户要的是全部模型，
    // 若在这里排掉，下一轮又会被全选加回来，配置就会反复改写。
    if(!allOn)picked=picked.filter(id=>!deletedIds.has(id));
    const existing=normalizeModelRefs([...(g.members||[]),...(g.placed||[])],rows);
    if(picked.length&&[...existing,...(nextOwnership[g.id]||[]).map(ref=>canonicalRef(ref,rows))].some(ref=>currentRefs.has(ref)&&!refs.has(ref))){skipped.push({id:g.id,reason:"real-model-unresolved"});continue;}
    const advanced=advanceProviderSelections({[g.id]:picked},{[g.id]:nextProviders[g.id]||{}},entries,[g.id]);
    nextSelections[g.id]=allOn?[...new Set([...advanced.selections[g.id],...pending])]:advanced.selections[g.id].filter(id=>!deletedIds.has(id));
    if(Object.prototype.hasOwnProperty.call(nextProviders,g.id))nextProviders[g.id]=advanced.providers[g.id];
    ids.push(g.id);
  }
  const reconciled=reconcileSelectedModels(nextConfig,nextSelections,rows,nextOwnership,filters,ids,entries,now,resolvedGroupRefs);
  nextConfig=reconciled.config;nextOwnership=reconciled.ownership;
  return {...result(),added:reconciled.added,removed:reconciled.removed};
}
