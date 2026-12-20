// Magpie groupOrder is authoritative; unlisted groups retain native array order.
export function orderNativeGroups(groups = [], groupOrder = []) {
  const ranks = new Map();
  for (const id of Array.isArray(groupOrder) ? groupOrder : []) if (!ranks.has(String(id))) ranks.set(String(id), ranks.size);
  return (Array.isArray(groups) ? groups : []).map((group, index) => ({ group, index }))
    .sort((a, b) => (ranks.get(String(a.group.id)) ?? Infinity) - (ranks.get(String(b.group.id)) ?? Infinity) || a.index - b.index)
    .map(item => item.group);
}
