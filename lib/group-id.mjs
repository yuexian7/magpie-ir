import {isIRGroupId} from "./group-policy.mjs";
export function assertEditableGroupId(id){
  if(!isIRGroupId(id)||!/^IR-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))throw new Error("ID 必须以 IR- 开头，后缀只能包含字母、数字、点、下划线和短横线");
}
export function renameIRGroup(config,from,to,legacyCompress=false){
  const legacy=legacyCompress&&/^ir-compress(?:-[0-9]+)?$/.test(from)&&(config.groups||[]).some(g=>g.id===from&&g.note==="IR 插件：上下文压缩模型（自动维护）");
  if(!isIRGroupId(from)&&!legacy)throw new Error("只能修改 IR- 路由组的 ID");assertEditableGroupId(to);
  if(from===to)return JSON.parse(JSON.stringify(config));
  if((config.groups||[]).some(g=>g.id===to))throw new Error("路由组 ID 已存在："+to);
  if(!(config.groups||[]).some(g=>g.id===from))throw new Error("待修改的路由组不存在");
  const ref=value=>{if(typeof value!=="string")return value;const s=value.trim().replace(/^magpie\//,"");if(s!=="group/"+from&&!s.startsWith("group/"+from+":"))return value;const prefix=value.trim().startsWith("magpie/")?"magpie/":"";return prefix+"group/"+to+s.slice(("group/"+from).length);};
  const rewrite=value=>typeof value==="string"?ref(value):Array.isArray(value)?value.map(rewrite):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,rewrite(v)])):value;
  const next=JSON.parse(JSON.stringify(config));
  for(const g of next.groups||[]){
    const rewritten=rewrite(g);
    if(g.id!==from&&!isIRGroupId(g.id)&&JSON.stringify(rewritten)!==JSON.stringify(g))throw new Error("非 IR 路由组「"+(g.name||g.id)+"」仍引用此组，请先解除引用");
    if(isIRGroupId(g.id)||g.id===from)Object.assign(g,rewritten);if(g.id===from)g.id=to;
  }
  if(Array.isArray(next.groupOrder))next.groupOrder=next.groupOrder.map(id=>id===from?to:id);
  return next;
}
export function renameGroupState(state,from,to){
  if(from===to)return;
  for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders"]){
    if(state[key]&&Object.hasOwn(state[key],from)){state[key][to]=state[key][from];delete state[key][from];}
  }
  if(state.compressGroup===from)state.compressGroup=to;
}
