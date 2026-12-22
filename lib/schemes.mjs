// 路由方案的四列规则词汇、迁移、校验与内置方案。
// 页面、宿主与中间件共用此文件，避免保存和执行使用不同语义。

export const BILLING = {
  any: { name: "不限制" },
  free: { name: "免费" },
  // 组合只用于规则 1 的候选匹配；数据里的 type 仍只有四种。
  freeAndFreePlan: { name: "免费+免费套餐" },
  freePlan: { name: "免费套餐" },
  freePlanAndPlan: { name: "免费套餐+订阅套餐" },
  plan: { name: "订阅套餐" },
  paid: { name: "按量付费" },
};
// 规则 2 按设置中已保存的价格/能力分界筛选，分类与规则预览共用。
// 默认缓存读取价：≥0.2 贵、≤0.03 便宜；按组能力维度排名：≤20 强、>40 弱。
// account* 三个键按账户去重：同一账户只保留一个代表（最贵 / 最强 / 最便宜），
// 其余模型不在本规则出现，留给后面的优先级。accountCheapest 是旧词汇，运行时
// 仍兼容，但不再出现在页面选项里。
export const MODEL_FILTER = {
  any: { name: "不限制" },
  dropPricey: { name: "去掉贵模型" },
  keepPricey: { name: "只留贵模型" },
  dropMidPrice: { name: "去掉中等价格模型" },
  keepMidPrice: { name: "只留中等价格模型" },
  dropCheap: { name: "去掉便宜模型" },
  keepCheap: { name: "只留便宜模型" },
  dropStrong: { name: "去掉强模型" },
  keepStrong: { name: "只留强模型" },
  dropMidAbility: { name: "去掉中等能力模型" },
  keepMidAbility: { name: "只留中等能力模型" },
  dropWeak: { name: "去掉弱模型" },
  keepWeak: { name: "只留弱模型" },
  accountPriciest: { name: "各账户只留最贵的模型" },
  accountSmartest: { name: "各账户只留最强的模型" },
};
// 旧名字保留为别名，避免第三方引用断裂；内容已是新的模型筛选。
export const ACCOUNT = MODEL_FILTER;
export const FILTER = {
  any: { name: "不限制" },
  expiring: { name: "有额度会过期/重置（包括免费）" },
  expiring24h: { name: "24h 内有额度会过期/重置（包括免费）" },
  expiring3d: { name: "3day 内有额度会过期/重置（包括免费）" },
  expiring7d: { name: "7day 内有额度会过期/重置（包括免费）" },
  contextOver272k: { name: "上下文长度＞272k" },
  contextMax272k: { name: "上下文长度≤272k" },
};
export const SORT = {
  order: { name: "按顺序" },
  soonest: { name: "最快过期/重置" },
  expiringEnduranceMost: { name: "最快过期/重置额度续航最多" },
  expiringEnduranceLeast: { name: "最快过期/重置额度续航最少" },
  totalEnduranceMost: { name: "总剩余额度续航最多" },
  totalEnduranceLeast: { name: "总剩余额度续航最少" },
  pricey: { name: "最贵" },
  cheap: { name: "最便宜" },
  smartest: { name: "最聪明" },
  speed: { name: "速度最快（沿用 magpie）" },
  durable: { name: "最耐用（1 额度约耗 token 数）" },
  random: { name: "随机" },
};
// 列名要能自解释：光写「规则 2 / 规则 3 / 规则 4」，看表的人无从下手（R18）。
// 规则序号保留在括号里，语义写在前面。
export const RULE_COLUMNS = [
  { key: "billing", label: "计费方式（规则 1）", options: BILLING },
  { key: "account", label: "模型筛选（规则 2）", options: MODEL_FILTER },
  { key: "filter", label: "额度筛选（规则 3）", options: FILTER },
  { key: "sort", label: "排序方式（规则 4）", options: SORT },
];

export const TYPES = ["free", "freePlan", "plan", "paid"];
export const TYPE_NAMES = { free: "免费", freePlan: "免费套餐", plan: "订阅套餐", paid: "按量付费" };

// 旧 data.js / 第三方调用仍可读这两个名字；新页面使用 RULE_COLUMNS。
export const MAIN = Object.fromEntries(Object.entries(BILLING).filter(([k]) => k !== "any").map(([k, v]) => [k, { name: "消耗类型 = " + v.name }]));
MAIN.any = { name: "不限制" };
export const SUB = SORT;

const keysOf = (obj) => Object.keys(obj);
export const BILLING_KEYS = keysOf(BILLING);
export const ACCOUNT_KEYS = keysOf(ACCOUNT);
export const FILTER_KEYS = keysOf(FILTER);
export const SORT_KEYS = keysOf(SORT);

// magpie 只接受这个形状的策略键（internal/gateway/middleware_points.go 的
// strategyName）。方案名同时也是策略键——magpie 的路由方式选择器直接显示
// "<插件>/<键>"，所以方案名必须按同一条规则起，中文进不去。
export const SCHEME_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// 内置方案占用的键；别人不能再叫这个名字，否则 strategies 里会撞车。
// 当前三套统一用小写名；仍保留历史 Smart/endurance，避免旧路由组/旧调用沿用旧键。
export const RESERVED_KEYS = ["Smart", "smart", "top", "cheap", "endurance"];
const step = (billing = "any", account = "any", filter = "any", sort = "order") => ({ billing, account, filter, sort });
// 内置方案固定三套，顺序就是页面默认展示顺序：smart 先清临期额度、top 保持强模型、
// cheap 从免费/订阅/付费逐级兜底。新用户安装后直接看到这三套，不必自己建。
// 每条 step 为 {billing, account, filter, sort}，直接对应 RULE_COLUMNS 四列。
export const BUILTINS = [
  {
    id: "builtin-smart",
    name: "smart",
    builtin: true,
    enabled: true,
    slug: "smart",
    // 维护者当前在用的那套：先清 24h/3d 临期额度，再用免费+免费套餐跑最聪明，
    // 最后按总续航兜底。其它人装完不需要再调一遍。
    steps: [
      step("any", "dropWeak", "expiring24h", "soonest"),
      step("freePlanAndPlan", "dropWeak", "expiring3d", "expiringEnduranceMost"),
      step("freePlanAndPlan", "any", "expiring24h", "soonest"),
      step("freeAndFreePlan", "dropWeak", "any", "smartest"),
      step("freePlanAndPlan", "any", "expiring7d", "expiringEnduranceMost"),
      step("any", "any", "any", "totalEnduranceMost"),
    ],
  },
  {
    id: "builtin-top",
    name: "top",
    builtin: true,
    enabled: true,
    slug: "top",
    // 只让强模型优先：先清临期额度中的强模型，再让免费/免费套餐跑最聪明兜底。
    steps: [
      step("any", "keepStrong", "expiring24h", "soonest"),
      step("freeAndFreePlan", "keepStrong", "any", "smartest"),
      step("any", "dropWeak", "expiring24h", "smartest"),
      step("freeAndFreePlan", "any", "any", "smartest"),
      step("any", "any", "any", "smartest"),
    ],
  },
  {
    id: "builtin-cheap",
    name: "cheap",
    builtin: true,
    enabled: true,
    slug: "cheap",
    // 便宜路线：免费/免费套餐优先，付费只作为最后兜底；同一档内按临期额度和耐用度选。
    steps: [
      step("free", "dropWeak", "any", "smartest"),
      step("freePlan", "any", "expiring24h", "soonest"),
      step("plan", "any", "expiring24h", "expiringEnduranceMost"),
      step("free", "any", "any", "smartest"),
      step("freePlan", "any", "expiring7d", "durable"),
      step("plan", "any", "expiring3d", "durable"),
      step("freePlan", "any", "any", "durable"),
      step("plan", "any", "any", "durable"),
      step("paid", "any", "any", "durable"),
      step("any", "any", "any", "durable"),
    ],
  },
];
// 供宿主/测试按 id 判断是否内置，不必让页面再解析名称。
export const BUILTIN_IDS = BUILTINS.map((b) => b.id);
// 旧代码只认识一套内置 Smart；保留同名导出，保证调用方与既有测试不用改。
export const BUILTIN = BUILTINS[0];
export const BUILTIN_ID = BUILTIN.id;
const BUILTIN_BY_ID = Object.fromEntries(BUILTINS.map((b) => [b.id, b]));
// 改名前的内置 id 统一升到新 id，避免同一份配置里出现两个内置方案。
const LEGACY_BUILTIN_IDS = { "builtin-endurance": BUILTIN_ID };
const builtinDefOf = (scheme) => {
  if (!scheme) return null;
  const id = String(scheme.id ?? "");
  const mapped = LEGACY_BUILTIN_IDS[id] || id;
  if (BUILTIN_BY_ID[mapped]) return BUILTIN_BY_ID[mapped];
  if (scheme.builtin === true) {
    const lower = String(scheme.name ?? "").trim().toLowerCase();
    const byName = BUILTINS.find((b) => b.name === lower);
    return byName || BUILTIN;
  }
  return null;
};
function isReservedKey(v) {
  const s = String(v ?? "").trim();
  if (!s) return false;
  return RESERVED_KEYS.some((k) => k.toLowerCase() === s.toLowerCase());
}

// 新方案默认叫 new1、new2…；跳过已被占用的名字和保留键。
export function defaultName(existing) {
  const used = new Set((existing || []).map((s) => String(s?.name ?? "").trim().toLowerCase()));
  let n = 1;
  const free = (k) => !used.has(k) && !isReservedKey(k);
  while (!free("new" + n)) n++;
  return "new" + n;
}

// 方案名同时是 magpie 的策略键：不符合规则就没法在 magpie 里选中它，
// 所以保存前必须挡下来，并把规则说清楚。
export function validateSchemeName(name) {
  const s = String(name == null ? "" : name).trim();
  if (!s) return "方案名不能为空";
  if (!SCHEME_KEY.test(s)) {
    return "方案名只能用字母、数字和 . _ -，并且要以字母或数字开头（例如 new1、kimi-fast）";
  }
  if (isReservedKey(s)) return "「" + s + "」是内置方案占用的名字，换一个";
  return "";
}

// magpie 的策略键只收 ASCII。显示名由 strategiesMeta 提供，不把插件名拼进方案名。
export function slugOf(scheme) {
  // 内置方案的键固定为小写名：即使旧数据里还写着 name/slug="Smart"，
  // 归一后也必须变成 smart，否则 magpie 里会注册不到新键、页面也还显示旧大写名。
  const builtin = builtinDefOf(scheme);
  if (builtin) return builtin.slug;
  const usable = (v) => SCHEME_KEY.test(v) && !isReservedKey(v);
  // 名字合规时直接拿名字当键：magpie 的路由方式里看到的就是它。
  const name = String(scheme?.name || "").trim();
  if (usable(name)) return name;
  // 老方案（中文名）保留原来的键，已保存的路由组才不会突然失效。
  // 这里不排除 endurance：它可能仍写在某些路由组里，由宿主补别名兜住。
  const s = String(scheme?.slug || "").trim().replace(/^ir-/, "");
  if (SCHEME_KEY.test(s)) return s;
  const base = String(scheme?.id || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "");
  const stable = base || "scheme";
  return usable(stable) ? stable : "scheme";
}

function migrateStep(st) {
  if (st && ("billing" in st || "account" in st || "filter" in st || "sort" in st)) {
    return {
      billing: BILLING_KEYS.includes(st.billing) ? st.billing : "any",
      account: ACCOUNT_KEYS.includes(st.account) ? st.account : "any",
      filter: FILTER_KEYS.includes(st.filter) ? st.filter : "any",
      sort: SORT_KEYS.includes(st.sort) ? st.sort : "order",
    };
  }
  // 0.4 主/副规则迁移。旧 soon24h 同时含时间筛选和最快过期排序。
  const oldMain = st?.main || "any";
  const billing = ["free", "freePlan", "plan", "paid"].includes(oldMain) ? oldMain : "any";
  const oldSub = st?.sub || null;
  let filter = "any";
  let sort = "order";
  if (oldSub === "soon24h" || oldSub === "soon3d" || oldSub === "soon7d") {
    filter = oldSub === "soon24h" ? "expiring24h" : oldSub === "soon3d" ? "expiring3d" : "expiring7d";
    sort = "soonest";
  } else if (oldSub === "soonAny") sort = "soonest";
  else if (oldSub === "e5Most" || oldSub === "e7Most") sort = "totalEnduranceMost";
  else if (oldSub === "e5Least" || oldSub === "e7Least") sort = "totalEnduranceLeast";
  else if (oldSub && SORT_KEYS.includes(oldSub)) sort = oldSub;
  return step(billing, "any", filter, sort);
}

export function normalizeScheme(s, index, existing) {
  const def = builtinDefOf(s);
  const rawSteps = Array.isArray(s?.steps) ? s.steps : [];
  const list = rawSteps.map(migrateStep);
  // 内置方案的名字与 slug 由代码固定，用户只能改规则/开关；`builtin-smart`
  // 与旧的 `builtin-endurance` 都收敛到同一套，避免同一份配置里出现两个内置。
  if (def) {
    return {
      id: def.id,
      name: def.name,
      builtin: true,
      enabled: s?.enabled !== false,
      slug: def.slug,
      // 已保存的内置方案配置是权威输入；只有完全缺少 steps 时才用内置默认值。
      // 否则页面/外部工具手动覆盖内置规则后，下一次归一又会被旧默认值盖掉。
      steps: list.length ? list : def.steps.map((x) => ({ ...x })),
    };
  }
  const name = String(s?.name || defaultName(existing)).trim().slice(0, 40) || defaultName(existing);
  return {
    id: String(s?.id || "s-" + Math.random().toString(36).slice(2, 9)),
    name,
    builtin: false,
    enabled: s?.enabled !== false,
    slug: slugOf({ ...s, name, builtin: false }),
    steps: list.length ? list : [step()],
  };
}

export function validateScheme(s) {
  const errors = [];
  const builtin = !!builtinDefOf(s);
  if (!builtin) {
    const bad = validateSchemeName(s?.name);
    if (bad) errors.push(bad);
  } else if (!String(s?.name || "").trim()) errors.push("方案名称不能为空");
  const steps = Array.isArray(s?.steps) ? s.steps : [];
  if (!steps.length) errors.push("至少需要一条优先级规则");
  // 免费模型现在也参与四条到期筛选；排序时按“不过期”排在最后。
  // 因此不再禁止“免费 + 到期/续航”的组合，保留校验循环给将来的规则检查。
  steps.forEach((raw, i) => {
    migrateStep(raw);
  });
  return errors;
}

export function defaultSchemes() {
  return BUILTINS.map((def, i) => normalizeScheme({ ...def, enabled: true }, i, []));
}

export function normalizeSchemes(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const slugs = new Set();
  const out = [];
  // 先把已有内置按真实 id 找出来；再按名称收养旧版本里由用户自己建的 top/cheap。
  // 旧版只内置 smart，top/cheap 在用户配置里是 builtin:false；若不收养，升级后会
  // 同时出现内置 top/cheap 和同名自定义方案，旧 slug 还会被挤成 top-2/cheap-2，
  // 已保存的路由组就找不到原方案了。只收养 name 或 slug（忽略大小写）恰好
  // 匹配的条目，其余自定义方案一律保留，仍可在页面删除。
  const saved = new Map();
  const used = new Set();
  arr.forEach((s, i) => {
    const def = builtinDefOf(s);
    if (def && !saved.has(def.id)) { saved.set(def.id, s); used.add(i); }
  });
  for (const def of BUILTINS) {
    if (saved.has(def.id)) continue;
    const i = arr.findIndex((s, idx) => !used.has(idx) && (
      String(s?.name ?? "").trim().toLowerCase() === def.name ||
      String(s?.slug ?? "").trim().toLowerCase() === def.name
    ));
    if (i >= 0) { saved.set(def.id, arr[i]); used.add(i); }
  }
  // 内置方案始终排在最前，顺序就是 BUILTINS；缺失的用默认规则补齐——用户已经
  // 保存过的那套则保留已有的 steps 与 enabled，不会被新版默认值盖掉。
  for (const def of BUILTINS) {
    const prev = saved.get(def.id);
    const n = normalizeScheme(prev ? { ...prev, id: def.id, builtin: true } : { ...def, enabled: true }, out.length, out);
    seen.add(n.id);
    slugs.add(n.slug);
    out.push(n);
  }
  // 自定义方案保留原顺序与 id；撞名/撞键时只给后来者加序号，不改变已保存的键。
  arr.forEach((s, i) => {
    if (used.has(i)) return;
    const n = normalizeScheme(s, i, out);
    if (seen.has(n.id)) {
      let k = 2;
      while (seen.has(n.id + "-" + k)) k++;
      n.id = n.id + "-" + k;
    }
    seen.add(n.id);
    // 方案名撞车时键也会撞车，直接改键会破坏已保存的组，这里只给后来者加序号。
    if (slugs.has(n.slug)) {
      let k = 2;
      while (slugs.has(n.slug + "-" + k)) k++;
      n.slug = n.slug + "-" + k;
    }
    slugs.add(n.slug);
    out.push(n);
  });
  return out;
}
