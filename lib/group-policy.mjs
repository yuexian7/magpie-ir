// Route-group writes are restricted to plugin-owned, case-sensitive IDs.
export const isIRGroupId = id => typeof id === "string" && id.startsWith("IR-");
export const GROUP_MEMBER_FIELDS = new Set(["id", "members", "placed", "match", "off", "fast", "ultra", "pick", "review", "weights", "effortMaps", "rules", "classifier", "classifierMore"]);
export function assertIRGroupIds(ids) {
  if (ids.some(id => !isIRGroupId(id))) throw new Error("只能修改严格 IR- 开头的路由组");
}
export function assertGroupSettingsPatch(patch) {
  const blocked = Object.keys(patch || {}).find(key => GROUP_MEMBER_FIELDS.has(key));
  if (blocked) throw new Error("组成员只能按真实模型统一选择，禁止直接修改 " + blocked);
}
export function createIRGroup(config) {
  const next = JSON.parse(JSON.stringify(config));
  next.groups ||= [];
  const used = new Set(next.groups.map(g => String(g.id)));
  let n = 1;
  for (const id of used) { const hit = /^IR-new([0-9]+)$/.exec(id); if (hit) n = Math.max(n, Number(hit[1]) + 1); }
  while (used.has("IR-new" + n)) n++;
  const id = "IR-new" + n;
  next.groups.push({id, name:id, members:[], placed:[]});
  next.groupOrder = [...new Set([...(next.groupOrder || []), id])];
  return {config:next, id};
}