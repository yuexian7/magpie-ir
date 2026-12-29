import {isIRGroupId} from "./group-policy.mjs";
export function assertEditableGroupId(id){
  if(!isIRGroupId(id)||!/^ir-[a-z0-9][a-z0-9._-]*$/.test(id))throw new Error("ID 必须以 ir- 开头，后缀只能包含小写字母、数字、点、下划线和短横线");
}
export function renameIRGroup(config,from,to,legacyCompress=false){
  const legacy=legacyCompress&&/^ir-compress(?:-[0-9]+)?$/.test(from)&&(config.groups||[]).some(g=>g.id===from&&g.note==="IR 插件：上下文压缩模型（自动维护）");
  if(!isIRGroupId(from)&&!legacy)throw new Error("只能修改 ir- 路由组的 ID");assertEditableGroupId(to);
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
  for(const key of GROUP_STATE_MAPS){
    if(state[key]&&Object.hasOwn(state[key],from)){state[key][to]=state[key][from];delete state[key][from];}
  }
  if(state.compressGroup===from)state.compressGroup=to;
}

const GROUP_STATE_MAPS = ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupModelSelectAll","groupModelChatOff","groupAbilitySources","groupModelAbilitySources"];
const legacyId = id => typeof id === "string" && id.startsWith("IR-");
const clone = value => JSON.parse(JSON.stringify(value));
// Older snapshots used group/<id> map keys and a separate ability-source map.
// Missing is not empty: only fill absent keys; []/false/null remain authoritative.
function normalizeGroupStateMaps(state) {
  for(const key of GROUP_STATE_MAPS) {
    const map=state[key];if(!map||typeof map!=="object"||Array.isArray(map))continue;
    for(const from of Object.keys(map)) {
      const to=from.replace(/^(?:magpie\/)?group\//,"");
      if(from===to||(!isIRGroupId(to)&&!legacyId(to)))continue;
      if(Object.hasOwn(map,to))map[to]=fillMissing(map[to],map[from]);else map[to]=map[from];
      delete map[from];
    }
  }
  const legacy=state.groupModelAbilitySources;
  if(legacy&&typeof legacy==="object"&&!Array.isArray(legacy)) {
    const current=state.groupAbilitySources;
    if(current==null)state.groupAbilitySources={...legacy};
    else if(typeof current==="object"&&!Array.isArray(current))fillMissing(current,legacy);
  }
}
// Only group references are rewritten, including object keys used by native rules.
function migrateRefs(value, ids) {
  if(typeof value === "string")return value.replace(/^(\s*(?:magpie\/)?group\/)([^:\s]+)(?=:|\s*$)/, (all,prefix,id)=>ids.has(id)?prefix+ids.get(id):all);
  if(Array.isArray(value))return value.map(v=>migrateRefs(v,ids));
  if(value && typeof value === "object")return Object.fromEntries(Object.entries(value).map(([key,v])=>[migrateRefs(key,ids),migrateRefs(v,ids)]));
  return value;
}
// Lowercase state is authoritative even for []/false/null. Fill only missing object
// fields; never union selections/ownership, which would undo native removals.
function fillMissing(authority, legacy) {
  if(authority && legacy && typeof authority === "object" && typeof legacy === "object" && !Array.isArray(authority) && !Array.isArray(legacy)) {
    for(const [key,value] of Object.entries(legacy)) {
      if(!Object.hasOwn(authority,key))authority[key]=value;
      else authority[key]=fillMissing(authority[key],value);
    }
  }
  return authority;
}
// Pure compatibility migration; the host persists both snapshots before syncing.
export function migrateLegacyIRGroupIds(config, state = {}) {
  const next=clone(config||{}),nextState=clone(state||{}),ids=new Map(),conflicts=[];
  normalizeGroupStateMaps(nextState);
  const remember=id=>{if(legacyId(id))ids.set(id,id.toLowerCase());};
  const rememberRefs=value=>{
    if(typeof value==="string"){const hit=/^\s*(?:magpie\/)?group\/([^:\s]+)(?=:|\s*$)/.exec(value);if(hit)remember(hit[1]);}
    else if(Array.isArray(value))value.forEach(rememberRefs);
    else if(value && typeof value==="object")for(const [key,v] of Object.entries(value)){rememberRefs(key);rememberRefs(v);}
  };
  rememberRefs(next.groups);
  for(const g of next.groups||[])remember(g.id);
  for(const id of next.groupOrder||[])remember(id);
  for(const key of GROUP_STATE_MAPS){for(const id of Object.keys(nextState[key]||{}))remember(id);rememberRefs(nextState[key]);}
  remember(nextState.compressGroup);
  if(!ids.size){const stateChanged=JSON.stringify(nextState)!==JSON.stringify(state||{});return {config:next,state:nextState,changed:stateChanged,configChanged:false,stateChanged,renamed:[],conflicts};}
  const occupied=new Set((next.groups||[]).filter(g=>!legacyId(g.id)).map(g=>g.id));
  if(Array.isArray(next.groups))next.groups=next.groups.filter(g=>{
    if(!ids.has(g.id))return true;
    const to=ids.get(g.id);
    if(occupied.has(to)){conflicts.push({from:g.id,to,kind:"group",policy:"lowercase-authoritative"});return false;}
    occupied.add(to);g.id=to;return true;
  }).map(g=>migrateRefs(g,ids));
  if(Array.isArray(next.groupOrder)){
    const targets=new Set(ids.values()),seen=new Set();
    next.groupOrder=next.groupOrder.map(id=>ids.get(id)||id).filter(id=>{if(!targets.has(id))return true;if(seen.has(id))return false;seen.add(id);return true;});
  }
  for(const key of GROUP_STATE_MAPS) {
    const map=nextState[key];if(!map || typeof map!=="object" || Array.isArray(map))continue;
    for(const [from,to] of ids)if(Object.hasOwn(map,from)) {
      if(Object.hasOwn(map,to)){map[to]=fillMissing(map[to],map[from]);conflicts.push({from,to,kind:key,policy:"lowercase-authoritative-fill-missing"});}
      else map[to]=map[from];
      delete map[from];
    }
    nextState[key]=migrateRefs(map,ids);
  }
  if(ids.has(nextState.compressGroup))nextState.compressGroup=ids.get(nextState.compressGroup);
  const configChanged=JSON.stringify(next)!==JSON.stringify(config||{}),stateChanged=JSON.stringify(nextState)!==JSON.stringify(state||{});
  return {config:next,state:nextState,changed:configChanged||stateChanged,configChanged,stateChanged,renamed:[...ids].map(([from,to])=>({from,to})),conflicts};
}
