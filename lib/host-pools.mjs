// 从 host.js 拆出的模块：Magpie 会把插件入口模块导出的每个函数都当成
// 插件函数调用，所以 host.js 只能保留默认导出，辅助函数放到这里给宿主与测试共用。
import { groupRoutingLayout } from "./route-preview.mjs";

// 一个供应商在一个池子里的代表信息（供策略决策）
function seatInfo(m) {
  if (!m) return null;
  // 这些值会进 routing.mjs。取整到有意义的粒度，避免「ttft 变了 0.1ms」
  // 就让中间件重载、宿主重启：路由策略只需要粗排。
  const q = (v, step) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v / step) * step : null);
  // collect 的行是唯一事实来源：实测、共享、手动基线、倍率折算都参与路由；
  // 只有缺失/非正数/非有限值才是未知。5h/7day 已由「最快过期」取代。
  // 小额度模型的 perUnit/expireLeft 可能小于 1 token（甚至小于 0.5 USD），
  // 不能按整数取整，否则有效值会变成 0/null。大幅值才做粗取整。
  const positive = (v) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    const rounded = v < 1 ? Number(v.toPrecision(3)) : v < 100 ? Math.round(v * 100) / 100 : q(v, 1);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : v;
  };
  const left = positive(m.totalTokens) ?? (positive(m.perUnit) && positive(m.quotaLeft) ? positive(m.perUnit * m.quotaLeft) : null);
  const expireTokens = positive(m.expiringTokens) ?? (positive(m.perUnit) && positive(m.expiringLeft) ? positive(m.perUnit * m.expiringLeft) : null);
  return {
    type: m.type,
    rate: positive(m.rate),
    expireAt: q(m.expiringAt, 3600_000),
    expireLeft: positive(m.expiringLeft),
    expireTokens,
    totalTokens: left,
    perUnit: positive(m.perUnit),
    context: m.context,
    price: m.price,
    inputPrice: m.inputPrice,
    outputPrice: m.outputPrice,
    intelligence: m.intelligence,
    abilityScores: m.abilityScores,
    abilityRanks: m.abilityRanks,
    releasedAt: m.releasedAt ?? null,
    account: m.account,
    model: m.id || m.apiId,
    id: m.id,
    apiId: m.apiId || m.id,
    ttft: q(m.ttft, 10),
    tps: positive(m.tps),
    left,
  };
}

// 组池：key = "group/<gid>"，按成员供应商 id 索引。
// 运行时 Magpie 只按供应商选择账号与上游，所以每组/供应商仍只留一个代表；
// 全部模型另外写入 modelInfo，供页面预览逐模型计算顺序。
export function buildPools(providersJson, rows) {
  const byProvider = new Map();
  const rowsByProvider = new Map();
  for (const r of rows) {
    let same = rowsByProvider.get(r.providerId);
    if (!same) rowsByProvider.set(r.providerId, same = []);
    same.push(r);
    const cur = byProvider.get(r.providerId);
    // 同一供应商多账号/多货币时，取总额度最宽的那个当代表（策略只做粗排）
    if (!cur || (r.totalLeft || 0) > (cur.totalLeft || 0)) byProvider.set(r.providerId, r);
  }
  const modelInfo = {};
  // 先放 Magpie 内部模型键，再补 apiId 旧别名；别名不覆盖另一模型。
  for (const row of rows) for (const m of row.models || []) {
    const info = seatInfo(m);
    if (!info) continue;
    const model = m.id || m.apiId;
    modelInfo[row.providerId + "|" + model] = info;
  }
  for (const row of rows) for (const m of row.models || []) {
    const model = m.id || m.apiId;
    if (!m.apiId || m.apiId === model) continue;
    const alias = row.providerId + "|" + m.apiId;
    if (!modelInfo[alias]) modelInfo[alias] = seatInfo(m);
  }

  const pools = {};
  // 成员来源按 Magpie 语义：members + match；placed 只负责排序，不是成员清单。
  // 旧数据只有 placed 时仍按 placed 当成员，避免历史组全部失去模型信息。
  const groupLayout = groupRoutingLayout(providersJson?.groups || [], rows);
  for (const g of providersJson?.groups || []) {
    // 隐藏的路由组不读、不算、不进路由数据（R4）。
    if (g.hidden === true) continue;
    const bag = {};
    for (const item of groupLayout["group/" + g.id] || []) {
      if (!item || item.t !== "m" || !item.p) continue;
      const slug = item.p + "/" + (item.m || "");
      const i = slug.indexOf("/");
      const pid = i < 0 ? slug : slug.slice(0, i);
      const mid = i < 0 ? "" : slug.slice(i + 1);
      const row = rowsByProvider.get(pid)?.find((r) => r.models.some((x) => x.id === mid || x.apiId === mid));
      if (!row) continue;
      const m = row.models.find((x) => x.id === mid) || row.models.find((x) => x.apiId === mid);
      const info = seatInfo(m);
      if (!info) continue;
      // 同一供应商在组里只留一个（键会撞），取额度大的
      if (!bag[pid] || (info.left || 0) > (bag[pid].left || 0)) bag[pid] = info;
    }
    if (Object.keys(bag).length) pools["group/" + g.id] = bag;
  }
  const provs = {};
  for (const [pid, row] of byProvider) {
    const m = row.models.slice().sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0))[0];
    const info = seatInfo(m);
    if (info) provs[pid] = info;
  }
  return { pools, provs, modelInfo, groupLayout };
}
