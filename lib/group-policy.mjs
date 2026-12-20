// Route-group writes are restricted to plugin-owned, case-sensitive IDs.
export const isIRGroupId = id => typeof id === "string" && id.startsWith("ir-");
export const GROUP_MEMBER_FIELDS = new Set(["id", "members", "placed", "match", "off", "fast", "ultra", "pick", "review", "weights", "effortMaps", "rules", "classifier", "classifierMore"]);
export function assertIRGroupIds(ids) {
  if (ids.some(id => !isIRGroupId(id))) throw new Error("只能修改严格 ir- 开头的路由组");
}
export function assertGroupSettingsPatch(patch) {
  const blocked = Object.keys(patch || {}).find(key => GROUP_MEMBER_FIELDS.has(key));
  if (blocked) throw new Error("组成员只能按真实模型统一选择，禁止直接修改 " + blocked);
}
export function createIRGroup(config) {
  const next = JSON.parse(JSON.stringify(config));
  next.groups ||= [];
  const used = new Set(next.groups.map(g => String(g.id).toLowerCase()));
  let n = 1;
  for (const id of used) { const hit = /^ir-new([0-9]+)$/.exec(id); if (hit) n = Math.max(n, Number(hit[1]) + 1); }
  while (used.has("ir-new" + n)) n++;
  const id = "ir-new" + n;
  next.groups.push({id, name:id, members:[], placed:[], context:0, levels:["none","minimal","low","medium","high","xhigh","max"]});
  next.groupOrder = [...new Set([...(next.groupOrder || []), id])];
  return {config:next, id};
}
export function deleteIRGroups(config, ids) {
  assertIRGroupIds(ids);
  const selected=new Set(ids);
  if(!selected.size)throw new Error("没有选中路由组");
  for(const id of selected){
    const group=(config.groups||[]).find(g=>g.id===id&&g.hidden!==true);
    if(!group)throw new Error("选中的 ir- 路由组已隐藏或删除");
    if(group.note==="IR 插件：上下文压缩模型（自动维护）")throw new Error("压缩组请在压缩模型设置中管理");
  }
  const referenced=value=>{
    if(typeof value==="string"){const ref=value.trim().replace(/^magpie\//,"");return [...selected].some(id=>ref==="group/"+id||ref.startsWith("group/"+id+":"));}
    return Array.isArray(value)?value.some(referenced):value&&typeof value==="object"?Object.values(value).some(referenced):false;
  };
  const dependent=(config.groups||[]).find(g=>!selected.has(g.id)&&referenced(g));
  if(dependent)throw new Error("路由组「"+(dependent.name||dependent.id)+"」仍引用待删除组，请先解除引用");
  const next=JSON.parse(JSON.stringify(config));
  next.groups=(next.groups||[]).filter(g=>!selected.has(g.id));
  if(Array.isArray(next.groupOrder))next.groupOrder=next.groupOrder.filter(id=>!selected.has(id));
  return next;
}
