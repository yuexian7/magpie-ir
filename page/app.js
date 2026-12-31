// 智能路由插件的页面逻辑。
// 页面的世界是沙箱：没有网络、没有文件，数据只有 window.__IR_DATA__，
// 配置经 magpie.options 读写。所有动作都以「不崩」为先。
(() => {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  // ── 崩溃留痕 ────────────────────────────────────────
  const ERR_KEY = "ir.errors";
  function note(err) {
    try {
      const cur = JSON.parse(localStorage.getItem(ERR_KEY) || "[]");
      cur.unshift({ at: Date.now(), msg: String(err && err.message || err), stack: String(err && err.stack || "").slice(0, 600) });
      localStorage.setItem(ERR_KEY, JSON.stringify(cur.slice(0, 8)));
    } catch {}
  }
  addEventListener("error", (e) => note(e.error || e.message));
  addEventListener("unhandledrejection", (e) => note(e.reason));

  // ── 小工具 ──────────────────────────────────────────
  const store = {
    get(k, d) { try { const v = localStorage.getItem("ir." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("ir." + k, JSON.stringify(v)); } catch {} },
  };

  function fmtTok(n, cn) {
    if (n == null || !isFinite(n)) return null;
    const a = Math.abs(n);
    if (n === 0) return "0";
    if (a < 1) return n.toFixed(4).replace(/\.?0+$/, "");
    if (cn) {
      if (a >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, "") + " 亿";
      if (a >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, "") + " 万";
      return Math.round(n).toLocaleString("zh-CN");
    }
    if (a >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, "") + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return String(Math.round(n));
  }

  // 货币数量：小额要留小数，大额按万/亿压缩
  function fmtNum(n, cn) {
    if (n == null || !isFinite(n)) return null;
    const a = Math.abs(n);
    if (cn && a >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, "") + " 亿";
    if (cn && a >= 1e4) return (n / 1e4).toFixed(2).replace(/\.?0+$/, "") + " 万";
    if (a >= 1000) return n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
    if (a >= 10) return n.toFixed(2).replace(/\.?0+$/, "");
    if (a >= 1) return n.toFixed(2).replace(/\.?0+$/, "");
    if (a <= 0) return "0";
    return n.toFixed(4).replace(/\.?0+$/, "");
  }

  // 表格里的数量：列宽固定，四位以上不再带两位小数（完整值仍在 title / aria 里）。
  function fmtNumCell(n, cn) {
    if (n == null || !isFinite(n)) return null;
    const a = Math.abs(n);
    // 万/亿本身已经压缩过一次，小数位再按量级收：额度格放不下「9682.39 万」这种。
    if (cn && a >= 1e8) return (n / 1e8).toFixed(a >= 1e9 ? 0 : 2).replace(/\.?0+$/, "") + " 亿";
    if (cn && a >= 1e4) return (n / 1e4).toFixed(a >= 1e6 ? 0 : 1).replace(/\.0$/, "") + " 万";
    if (a >= 1000) return Math.round(n).toLocaleString("zh-CN");
    // 三位数只留一位小数：整数部分已经三位，再加两位小数放不进额度格。
    if (a >= 100) return n.toFixed(1).replace(/.0$/, "");
    return fmtNum(n, cn);
  }

  function fmtTime(ms, nowMs = Date.now()) {
    if (!ms) return null;
    const d = new Date(ms);
    if (!isFinite(d.getTime())) return null;
    const p = (n) => String(n).padStart(2, "0");
    const now = new Date(nowMs);
    const same = d.getFullYear() === now.getFullYear();
    const head = (same ? "" : d.getFullYear() + "-") + p(d.getMonth() + 1) + "-" + p(d.getDate());
    return head + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  // 最快过期：今天 / 明天用自然日名称，仍保留具体时分；其余日期保持原格式。
  function fmtExpiry(ms, nowMs = Date.now()) {
    let text = fmtTime(ms, nowMs);
    if (!text) return null;
    const d = new Date(ms), now = new Date(nowMs);
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(d) - day(now)) / 86400000);
    if (days === 0 || days === 1) text = (days === 0 ? "今天 " : "明天 ") + text.slice(-5);
    const left = ms - nowMs;
    const tone = left <= 86400000 ? "expiry-danger" : left <= 259200000 ? "expiry-warning" : "";
    return { text, tone };
  }

  // 「最快过期」单元格里的短日期：只保留今天/明天或月-日，具体时分放进 title。
  // 列宽只有 100 多像素，完整时间（MM-DD HH:MM）会把额度数字挤没。
  function fmtExpiryCell(ms, nowMs = Date.now()) {
    const full = fmtExpiry(ms, nowMs);
    if (!full) return null;
    const d = new Date(ms), now = new Date(nowMs);
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(d) - day(now)) / 86400000);
    const p = (n) => String(n).padStart(2, "0");
    let text;
    if (days === 0) text = "今天";
    else if (days === 1) text = "明天";
    else text = (d.getFullYear() === now.getFullYear() ? "" : String(d.getFullYear()).slice(2) + "-") + p(d.getMonth() + 1) + "-" + p(d.getDate());
    return { text, tone: full.tone, full: full.text };
  }

  function fmtPct(v) {
    if (v == null || !isFinite(v)) return null;
    return Math.round(v * 100) + "%";
  }

  // ── 全局状态 ────────────────────────────────────────
  const state = {
    data: null,
    // ?tab=fingerprint 这类地址可以直达某一页（宿主与离线预览都靠它）。
    tab: (() => {
      const allowed = ["endurance", "rules", "groups", "fingerprint", "settings"];
      if (allowed.includes(window.__IR_TAB__)) return window.__IR_TAB__;
      try {
        const q = new URLSearchParams(location.search).get("tab");
        if (allowed.includes(q)) return q;
      } catch {}
      return store.get("tab", "endurance");
    })(),
    open: new Set(store.get("open", [])),
    // 每个模型选的额度类型（R15）
    scopes: store.get("scopes", {}),
    // 每个账号选作「总剩余额度」的窗口（R12）
    quotaPicks: store.get("quotaPicks", {}),
    // 每个账号「最快过期」显示哪一份额度（页面本地选择，无需写回宿主）
    expirePicks: store.get("expirePicks", {}),
    // 手动最快过期：账号级默认 + 模型级覆盖（provider|account|...）。
    expiryOverrides: {},
    // 上下文压缩要用的模型：以宿主保存的清单为准，页面只在本地改草稿。
    compressModels: [],
    compressSaved: null,
    compressLoaded: false,
    // 账号级「每单位 token」近似值；宿主用它派生各模型当前值与倍率值。
    perUnitDefaults: store.get("perUnitDefaults", {}),
    typeOverrides: {},
    schemes: [],
    schemePending: new Set(),
    deletedSchemes: new Set(),
    openSchemes: new Set(),
    unsavedSchemes: new Set(),
    groupPlans: [],
    dirtyPlans: new Set(),
    deletedPlans: new Set(),
    groupView: "plans",
    openPlans: new Set(),
    // 「当前 magpie 路由组」的多选与批量编辑草稿（页面本地，不写进配置）
    groupSelected: new Set(),
    batchEdit: {},
    // 指纹测试：实际模型映射写进配置，历史记录由宿主下发
    actualModels: {},
    // 人工能力指数（provider|apiId）及模型库依赖；停用供应商时不删除。
    abilityScores: {},
    // 调用限制（provider|apiId）保存模型标记；只有支持请求级提示的网关执行置后。
    callLimits: {},
    // 200/200 等无方向等额比例的「反算修正」：键为 provider|account|quotaId。
    quotaFlips: {},
    fingerprints: [],
    fpBusy: false,
    settings: {},
    options: {},
    dirtyKeys: {
      typeOverrides: new Set(),
      scopes: new Set(),
      quotaPicks: new Set(),
      expiryOverrides: new Set(),
      perUnitDefaults: new Set(),
      actualModels: new Set(),
      abilityScores: new Set(),
      quotaFlips: new Set(),
      callLimits: new Set(),
    },
    editRevision: 0,
    savedRevision: -1,
    irConfigChangedAt: 0,
    loading: false,
    refreshAt: 0,
    version: null,
    at: null,
    checked: 0,
    ok: true,
    error: "",
    reason: "",
    logFile: "",
    // 只保留模型库和路由组保存任务；模型探测已从页面移除。
    jobs: {},
    dirty: false,
    optsLoaded: false,
    loaded: false,
  };

  const PAGES = ["endurance", "rules", "groups", "fingerprint", "settings"];
  const cnUnits = () => !!(state.data && state.data.units && state.data.units.chinese);

  // ── 方案归一（与 lib/schemes.mjs 对齐） ──────────────────
  // options 里可能还留着 0.4 的 main/sub 老格式。宿主会在 data.js 里给出
  // 归一后的 schemes，页面优先用它；这里只是「还没拿到 data.js」时的兜底。
  const BUILTIN_SCHEME_ID = "builtin-smart";
  const OLD_BUILTIN_SCHEME_ID = "builtin-endurance";
  // 内置方案固定三套，顺序即页面展示顺序；name/slug 全小写，与 lib/schemes.mjs BUILTINS 对齐。
  const BUILTIN_SCHEME_IDS = ["builtin-smart", "builtin-top", "builtin-cheap"];
  // 与 lib/schemes.mjs 同一条规则：方案名就是 magpie 的策略键，保留名大小写不敏感。
  const SCHEME_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  const RESERVED_KEYS = ["Smart", "smart", "top", "cheap", "endurance"];
  const isReservedKey = (v) => RESERVED_KEYS.some((k) => k.toLowerCase() === String(v == null ? "" : v).trim().toLowerCase());
  const COLS4 = ["billing", "account", "filter", "sort"];
  const COL_DEFAULTS = { billing: "any", account: "any", filter: "any", sort: "order" };
  const ABILITY_SOURCE_LABELS = { abilityIndex: "能力指数", intelligenceScore: "智力 · 综合分", productivityScore: "生产 · 综合分", coding: "编程", reasoning: "推理", agentic: "智能体", knowledge: "知识", safety: "安全与校准", multimodal: "多模态", software: "软件工程", visual: "视觉设计", agentWorkflow: "Agent 工作流", dataAnalysis: "数据分析", deepResearch: "深度研究", contentCreation: "创意内容" };
  function groupAbilitySource(group) {
    const source = group?.abilitySource ?? group?.routingData?.groupAbilitySources?.["group/" + group.id] ?? (typeof state !== "undefined" ? state.data?.routingData?.groupAbilitySources?.["group/" + group.id] : undefined);
    return typeof source === "string" && Object.prototype.hasOwnProperty.call(ABILITY_SOURCE_LABELS, source) ? source : "abilityIndex";
  }
  function groupAbilityValue(info, source) {
    const value = info?.abilityRanks?.[source];
    return typeof value === "number" && Number.isFinite(value) && value >= 1 && Number.isInteger(value) ? value : null;
  }
  // 预览能力列同时显示分数和名次：只看名次不知道分差，只看分数不知道排第几。
  // 分数的口径与 lib/ability-sources.mjs 一致：总能力指数取续航页那个值（含人工分），
  // 其它来源只读模型库维度分，缺失时不借总分冒充。
  function groupAbilityScore(info, source) {
    if (!info) return null;
    const key = Object.prototype.hasOwnProperty.call(ABILITY_SOURCE_LABELS, source) ? source : "abilityIndex";
    if (key === "abilityIndex") return finite(info.intelligence) ? info.intelligence : null;
    const value = info.abilityScores && info.abilityScores[key];
    return finite(value) ? value : null;
  }
  // 与续航页 fmtAbility 同口径：最多一位小数，整数不带小数点。
  function groupAbilityScoreText(value) {
    if (!finite(value)) return "";
    const n = +Number(value).toFixed(1);
    return String(Number.isInteger(n) ? n : n.toFixed(1));
  }
  // 三套内置的默认规则（与 lib/schemes.mjs BUILTINS 的 steps 逐条对齐）：
  // smart 6 步先清临期、top 5 步只看强模型、cheap 10 步逐级兜底。
  const builtinSteps = (rows) => rows.map((row) => ({ billing: row[0], account: row[1], filter: row[2], sort: row[3] }));
  const BUILTIN_STEPS_BY_ID = {
    "builtin-smart": builtinSteps([
      ["any", "dropWeak", "expiring24h", "soonest"],
      ["freePlanAndPlan", "dropWeak", "expiring3d", "expiringEnduranceMost"],
      ["freePlanAndPlan", "any", "expiring24h", "soonest"],
      ["freeAndFreePlan", "dropWeak", "any", "smartest"],
      ["freePlanAndPlan", "any", "expiring7d", "expiringEnduranceMost"],
      ["any", "any", "any", "totalEnduranceMost"],
    ]),
    "builtin-top": builtinSteps([
      ["any", "keepStrong", "expiring24h", "soonest"],
      ["freeAndFreePlan", "keepStrong", "any", "smartest"],
      ["any", "dropWeak", "expiring24h", "smartest"],
      ["freeAndFreePlan", "any", "any", "smartest"],
      ["any", "any", "any", "smartest"],
    ]),
    "builtin-cheap": builtinSteps([
      ["free", "dropWeak", "any", "smartest"],
      ["freePlan", "any", "expiring24h", "soonest"],
      ["plan", "any", "expiring24h", "expiringEnduranceMost"],
      ["free", "any", "any", "smartest"],
      ["freePlan", "any", "expiring7d", "durable"],
      ["plan", "any", "expiring3d", "durable"],
      ["freePlan", "any", "any", "durable"],
      ["plan", "any", "any", "durable"],
      ["paid", "any", "any", "durable"],
      ["any", "any", "any", "durable"],
    ]),
  };
  const BUILTIN_DEFS = {
    "builtin-smart": { id: "builtin-smart", name: "smart", slug: "smart" },
    "builtin-top": { id: "builtin-top", name: "top", slug: "top" },
    "builtin-cheap": { id: "builtin-cheap", name: "cheap", slug: "cheap" },
  };
  // 兼容旧引用名：没指定套别时的兜底步数取 smart 那套。
  const BUILTIN_STEPS = BUILTIN_STEPS_BY_ID[BUILTIN_SCHEME_ID];

  function columnKeys(key) {
    const cols = (state.data && state.data.ruleColumns) || [];
    const col = cols.find((c) => c.key === key);
    return col && col.options ? Object.keys(col.options) : null;
  }
  function pickVal(key, v) {
    const keys = columnKeys(key);
    if (keys) return keys.indexOf(v) >= 0 ? v : COL_DEFAULTS[key];
    return typeof v === "string" && v ? v : COL_DEFAULTS[key];
  }
  function migrateStep4(st) {
    if (st && ("billing" in st || "account" in st || "filter" in st || "sort" in st)) {
      return { billing: pickVal("billing", st.billing), account: pickVal("account", st.account), filter: pickVal("filter", st.filter), sort: pickVal("sort", st.sort) };
    }
    const oldMain = (st && st.main) || "any";
    const oldSub = (st && st.sub) || null;
    let filter = "any";
    let sort = "order";
    if (oldSub === "soon24h" || oldSub === "soon3d" || oldSub === "soon7d") {
      filter = oldSub === "soon24h" ? "expiring24h" : oldSub === "soon3d" ? "expiring3d" : "expiring7d";
      sort = "soonest";
    } else if (oldSub === "soonAny") sort = "soonest";
    else if (oldSub === "e5Most" || oldSub === "e7Most") sort = "totalEnduranceMost";
    else if (oldSub === "e5Least" || oldSub === "e7Least") sort = "totalEnduranceLeast";
    else if (oldSub) sort = pickVal("sort", oldSub);
    return { billing: pickVal("billing", oldMain), account: "any", filter, sort };
  }
  function slugUsable(v) { return SCHEME_KEY.test(v) && !isReservedKey(v); }
  function schemeSlug(raw, id) {
    const name = String((raw && raw.name) || "").trim();
    if (slugUsable(name)) return name;
    const s = String((raw && raw.slug) || "").trim().replace(/^ir-/, "");
    if (SCHEME_KEY.test(s)) return s;
    const base = String(id || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "");
    return slugUsable(base) ? base : "scheme";
  }
  // 方案名必须能直接当 magpie 的策略键，否则保存后在 magpie 里选不到它。
  function schemeNameError(name, selfId) {
    const s = String(name == null ? "" : name).trim();
    if (!s) return "方案名不能为空";
    if (!SCHEME_KEY.test(s)) return "方案名只能用字母、数字和 . _ -，并且要以字母或数字开头（例如 new1、kimi-fast）";
    if (isReservedKey(s)) return "「" + s + "」是内置方案占用的名字，换一个";
    if (state.schemes.some((x) => x.id !== selfId && x.name === s)) return "方案名不能重复";
    return "";
  }
  function nextSchemeName() {
    const used = new Set(state.schemes.map((x) => String(x.name || "")));
    let n = 1;
    while (used.has("new" + n) || isReservedKey("new" + n)) n++;
    return "new" + n;
  }
  // 认出一条旧数据属于哪套内置：先按 id（builtin-endurance 是 smart 的前身），
  // 再按 builtin:true 时的名字/slug 收养旧 top/cheap。三套都认不出兜底为 smart。
  function builtinDefOfLocal(s) {
    if (!s) return null;
    let id = String(s.id || "");
    if (id === OLD_BUILTIN_SCHEME_ID) id = BUILTIN_SCHEME_ID;
    if (BUILTIN_DEFS[id]) return BUILTIN_DEFS[id];
    if (s.builtin === true) {
      const lower = String(s.name || "").trim().toLowerCase();
      const byName = BUILTIN_SCHEME_IDS.find((x) => BUILTIN_DEFS[x].name === lower);
      if (byName) return BUILTIN_DEFS[byName];
      const slugLower = String(s.slug || "").trim().toLowerCase();
      const bySlug = BUILTIN_SCHEME_IDS.find((x) => BUILTIN_DEFS[x].slug === slugLower);
      if (bySlug) return BUILTIN_DEFS[bySlug];
      return BUILTIN_DEFS[BUILTIN_SCHEME_ID];
    }
    return null;
  }
  function normalizeSchemesLocal(raw) {
    const arr = Array.isArray(raw) ? raw : [];
    // 三套内置始终排在最前；旧数据里同套的那条被收养（保留用户改过的 steps/enabled），
    // 缺的用默认规则补齐。不管 options 里存没存过，页面上都先有这三套。
    const used = new Set();
    const head = BUILTIN_SCHEME_IDS.map((bid) => {
      const def = BUILTIN_DEFS[bid];
      const found = arr.find((s) => { const d = builtinDefOfLocal(s); return d && d.id === bid && !used.has(s); });
      if (found) used.add(found);
      return found || { id: bid, name: def.name, slug: def.slug, builtin: true, enabled: true };
    });
    const rest = arr.filter((s) => !used.has(s) && !builtinDefOfLocal(s));
    const list = head.concat(rest);
    const seen = new Set();
    const slugs = new Set();
    return list.map((s, i) => {
      const def = builtinDefOfLocal(s);
      const builtin = !!def;
      let id = String((s && s.id) || "s-" + i);
      if (id === OLD_BUILTIN_SCHEME_ID) id = BUILTIN_SCHEME_ID;
      if (builtin) id = def.id;
      if (seen.has(id)) id = id + "-" + i;
      seen.add(id);
      const rawSteps = Array.isArray(s && s.steps) ? s.steps : [];
      const steps = rawSteps.map(migrateStep4);
      let slug = builtin ? def.slug : schemeSlug(s, id);
      if (slugs.has(slug)) { let k = 2; while (slugs.has(slug + "-" + k)) k++; slug = slug + "-" + k; }
      slugs.add(slug);
      return {
        id,
        name: builtin ? def.name : String((s && s.name) || "new" + (i + 1)).trim().slice(0, 40) || "new" + (i + 1),
        builtin,
        enabled: !(s && s.enabled === false),
        slug,
        steps: steps.length ? steps : (builtin ? BUILTIN_STEPS_BY_ID[def.id].map((x) => ({ ...x })) : [{ ...COL_DEFAULTS }]),
      };
    });
  }
  // data.js 里的方案是宿主归一过的，比 options 里的老格式可靠。
  function reconcileSchemes() {
    const fromData = state.data && Array.isArray(state.data.schemes) && state.data.schemes.length
      ? JSON.parse(JSON.stringify(state.data.schemes)) : null;
    if (!fromData) { state.schemes = normalizeSchemesLocal(state.schemes); return; }
    const out = [];
    for (const s of fromData) {
      const local = state.schemes.find((x) => x.id === s.id);
      out.push(local && (state.unsavedSchemes.has(s.id) || state.schemePending.has(s.id)) ? local : s);
    }
    // 本地新建、还没被宿主写进 data.js 的方案也要留着。
    for (const s of state.schemes) {
      if (!s.builtin && !out.some((x) => x.id === s.id) && !state.deletedSchemes.has(s.id)) out.push(s);
    }
    // 宿主已经反映的删除，不必一直挡着之后的刷新。
    for (const id of state.deletedSchemes) {
      if (!fromData.some((s) => s.id === id)) state.deletedSchemes.delete(id);
    }
    state.schemes = out;
  }

  // ── toast ───────────────────────────────────────────
  // 任何修改操作都给一个悬浮反馈，3 秒后自动消失。
  let toastTimer = 0;
  function toast(msg, tone) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("show", "bad", "good");
    if (tone === "bad" || tone === "good") el.classList.add(tone);
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3000);
  }

  // ── 二次确认（R7）────────────────────────────────────
  // 所有删除按钮都要再点一次确认才真正执行。
  let confirmResolve = null;
  function closeConfirm(result) {
    const el = $("#confirm");
    if (!el || el.hidden) return;
    el.hidden = true;
    const done = confirmResolve;
    confirmResolve = null;
    if (done) done(result === true);
  }
  function confirmAction(opts) {
    const o = opts || {};
    return new Promise((resolve) => {
      const el = $("#confirm");
      if (!el) { resolve(false); return; }
      closeMenu();
      $("#confirmTitle").textContent = o.title || "确认删除";
      $("#confirmBody").textContent = o.body || "";
      const ok = $("#confirmOk");
      ok.textContent = o.confirmLabel || "删除";
      confirmResolve = resolve;
      el.hidden = false;
      requestAnimationFrame(() => { (o.focus === "cancel" ? $("#confirmCancel") : ok).focus(); });
    });
  }
  $("#confirmCancel").addEventListener("click", () => closeConfirm(false));
  $("#confirmOk").addEventListener("click", () => closeConfirm(true));
  $("#confirm").addEventListener("click", (e) => { if (e.target.id === "confirm") closeConfirm(false); });
  addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#confirm") && !$("#confirm").hidden) closeConfirm(false); });

  // ── 菜单（点外面收回）──────────────────────────────
  const menu = { el: null, owner: null };
  function closeMenu() {
    if (!menu.el) return;
    const owner = menu.owner;
    menu.el.hidden = true;
    menu.el.classList.remove("group-model-picker", "real-model-picker", "fp-model-picker");
    menu.el.style.maxHeight="";menu.el.style.bottom="auto";
    if (owner) { owner.classList.remove("on"); if (owner.id === "fpModel") owner.setAttribute("aria-expanded", "false"); }
    menu.el = null;
    menu.owner = null;
  }
  function openMenu(anchor, items) {
    closeMenu();
    const el = $("#menu");
    el.innerHTML = "";
    for (const it of items) {
      if (it.sep) { const d = document.createElement("div"); d.className = "sep"; el.appendChild(d); continue; }
      if (it.form) {
        const form = document.createElement("div");
        form.className = "menu-form";
        const spec = it.form || {};
        if (spec.title) {
          const title = document.createElement("div"); title.className = "menu-form-title"; title.textContent = spec.title; form.appendChild(title);
        }
        if (spec.hint) {
          const hint = document.createElement("div"); hint.className = "menu-form-hint"; hint.textContent = spec.hint; form.appendChild(hint);
        }
        const inputs = {};
        for (const field of (spec.fields || [])) {
          const label = document.createElement("label"); label.className = "menu-field";
          const caption = document.createElement("span"); caption.textContent = field.label || field.name || ""; label.appendChild(caption);
          const input = document.createElement("input");
          input.type = field.type || "text";
          input.name = field.name || "";
          if (field.value != null && field.value !== "") input.value = String(field.value);
          if (field.placeholder) input.placeholder = field.placeholder;
          if (field.min != null) input.min = String(field.min);
          if (field.max != null) input.max = String(field.max);
          if (field.step != null) input.step = String(field.step);
          if (field.required) input.required = true;
          input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") ev.preventDefault(); });
          label.appendChild(input); form.appendChild(label); inputs[input.name] = input;
        }
        if (spec.note) {
          const note = document.createElement("div"); note.className = "menu-form-hint"; note.textContent = spec.note; form.appendChild(note);
        }
        const actions = document.createElement("div"); actions.className = "menu-form-actions";
        const ok = document.createElement("button"); ok.type = "button"; ok.className = "btn"; ok.textContent = spec.okLabel || "保存";
        ok.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const values = {}; for (const [name, input] of Object.entries(inputs)) values[name] = input.value;
          try {
            const result = spec.pick(values);
            if (result === true) closeMenu();
            else if (typeof result === "string" && result) toast(result, "bad");
          } catch (err) { note(err); toast("操作失败", "bad"); }
        });
        actions.appendChild(ok);
        if (typeof spec.onBack === "function") {
          const back = document.createElement("button"); back.type = "button"; back.className = "btn secondary"; back.textContent = "返回";
          back.addEventListener("click", (ev) => { ev.stopPropagation(); closeMenu(); spec.onBack(); });
          actions.appendChild(back);
        }
        form.appendChild(actions); el.appendChild(form);
        continue;
      }
      if (it.custom) {
        const wrap = document.createElement("div");
        wrap.className = "menu-custom";
        const spec = it.custom && typeof it.custom === "object" ? it.custom : {};
        const input = document.createElement("input");
        input.type = "number";
        input.min = String(spec.min != null ? spec.min : 1);
        input.max = spec.max != null ? String(spec.max) : "";
        input.step = String(spec.step != null ? spec.step : "any");
        if (spec.value != null && spec.value !== "") input.value = String(spec.value);
        input.placeholder = spec.placeholder || it.placeholder || "自定义数值";
        const ok = document.createElement("button");
        ok.type = "button"; ok.className = "btn"; ok.textContent = spec.okLabel || "使用";
        ok.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeMenu();
          try { it.pick(input.value); } catch (err) { note(err); toast("操作失败"); }
        });
        input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") ok.click(); });
        wrap.appendChild(input); wrap.appendChild(ok); el.appendChild(wrap);
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "it" + (it.on ? " on" : "") + (it.disabled ? " disabled" : "");
      b.innerHTML = esc(it.label) + (it.on ? '<span class="tick">✓</span>' : "");
      b.disabled = !!it.disabled;
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (it.disabled) return;
        closeMenu();
        try { it.pick(); } catch (err) { note(err); toast("操作失败"); }
      });
      el.appendChild(b);
    }
    el.hidden = false;
    positionMenu(anchor,el);
    menu.el = el;
    menu.owner = anchor;
    anchor.classList.add("on");
  }
  function positionMenu(anchor,el) {
    const r = anchor.getBoundingClientRect();
    el.style.left = "0px"; el.style.top = "0px"; el.style.right = "auto"; el.style.bottom = "auto";
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = r.left;
    if (left + w > innerWidth - 8) left = Math.max(8, innerWidth - w - 8);
    let top = r.bottom + 4;
    if (top + h > innerHeight - 8) top = Math.max(8, r.top - h - 4);
    el.style.left = left + "px";
    el.style.top = top + "px";
  }
  function positionPersistentMenu(anchor,el) {
    const r=anchor.getBoundingClientRect(),cap=Math.min(600,innerHeight*0.7);
    const below=Math.max(0,innerHeight-r.bottom-4),above=Math.max(0,r.top-4);
    const openAbove=Math.min(cap,above)>Math.min(cap,below),room=Math.max(120,Math.min(cap,openAbove?above:below));
    el.style.maxHeight=room+"px";
    el.style.top=openAbove?"auto":(r.bottom+4)+"px";
    el.style.bottom=openAbove?(innerHeight-r.top+4)+"px":"auto";
    let left=r.left;const w=el.offsetWidth;
    if(left+w>innerWidth-8)left=Math.max(8,innerWidth-w-8);
    el.style.left=left+"px";
  }
  addEventListener("click", (e) => { if (menu.el && !menu.el.contains(e.target)) closeMenu(); }, true);
  addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  addEventListener("resize", closeMenu);
  addEventListener("scroll", (event) => {
    // Capture sees scrolls inside a menu too. Keep searchable/group pickers open
    // while their own list is being scrolled; only page/anchor scrolling dismisses.
    if (menu.el && menu.el.contains(event.target)) return;
    closeMenu();
  }, true);

  // ── 配置持久化 ──────────────────────────────────────
  // magpie.options.set 会整份替换 options 并重启宿主。写入必须串行，
  // 每次真正调用 set 前都重新克隆一份快照，确保排队的保存也写最新草稿。
  const clone = (v) => JSON.parse(JSON.stringify(v));
  let classificationDraft = null;
  let classificationSaving = null;
  const classificationConfig = () => window.IRClassification.normalizeClassification(state.settings?.classification);
  const CONFIG_MAPS = ["typeOverrides", "scopes", "quotaPicks", "quotaFlips", "perUnitDefaults", "actualModels", "abilityScores", "callLimits", "expiryOverrides"];
  let saveTimer = 0;
  let saveChain = Promise.resolve();

  function markEdited() {
    state.editRevision = (state.editRevision || 0) + 1;
    state.dirty = true;
  }

  // 宿主监听这个轻量时间戳，配置一生效就重算路由数据。
  function touchConfig() {
    state.irConfigChangedAt = Math.max(Date.now(), (Number(state.irConfigChangedAt) || 0) + 1);
    state.options = { ...state.options, irConfigChangedAt: state.irConfigChangedAt };
    scheduleSave();
  }

  // 自动保存是后台行为，不弹提示；只有明确点「保存」才报结果。
  function scheduleSave() {
    markEdited();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      flushSave(false);
    }, 450);
  }

  function sameValue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function clearReflectedDirtyKeys(options) {
    for (const name of CONFIG_MAPS) {
      const host = options && typeof options[name] === "object" ? options[name] : {};
      for (const key of Array.from(state.dirtyKeys[name])) {
        const localHas = Object.prototype.hasOwnProperty.call(state[name], key);
        const hostHas = Object.prototype.hasOwnProperty.call(host, key);
        if (localHas === hostHas && (!localHas || sameValue(state[name][key], host[key]))) {
          state.dirtyKeys[name].delete(key);
        }
      }
    }
  }

  function optionsSnapshot() {
    return clone({
      ...state.options,
      irRefreshAt: state.refreshAt,
      irConfigChangedAt: state.irConfigChangedAt || state.options.irConfigChangedAt || 0,
      schemes: state.schemes,
      groupPlans: cleanGroupPlans(),
      typeOverrides: state.typeOverrides || {},
      scopes: state.scopes || {},
      quotaPicks: state.quotaPicks || {},
      expiryOverrides: state.expiryOverrides || {},
      perUnitDefaults: state.perUnitDefaults || {},
      actualModels: state.actualModels || {},
      abilityScores: state.abilityScores || {},
      callLimits: state.callLimits || {},
      quotaFlips: state.quotaFlips || {},
      settings: classificationSaving ? { ...state.settings, classification: classificationSaving } : state.settings || {},
    });
  }

  // reason 是这次真正在写的东西（"方案"、"设置"…）。后台自动保存不传，
  // 所以改一个开关、切一次近似值不会突然冒出「正在保存」；只有点「保存」
  // 这类显式动作才会先报「正在保存X…」再报结果，失败永远说话。
  function flushSave(reason) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    const label = typeof reason === "string" ? reason.trim() : "";
    if (label) toast("正在保存" + label + "…");
    const run = saveChain.catch(() => {}).then(async () => {
      // 快照必须发生在这一次 set 调用前，而不是第一次排队时；否则旧排队
      // 会把后来新增的方案、默认值或设置覆盖掉。
      const next = optionsSnapshot();
      const revision = state.editRevision;
      const callLimitSave = state.dirtyKeys.callLimits.size > 0;
      try {
        const got = await window.magpie.options.set(next);
        // 保存返回时如果又有编辑，这份响应已经过期：不能把 state.options
        // 换回旧快照，也不能把新编辑标成干净。
        if (state.editRevision === revision) {
          state.options = { ...(got && typeof got === "object" ? got : {}), ...next };
          state.savedRevision = revision;
          state.dirty = false;
          clearReflectedDirtyKeys(state.options);
        } else {
          state.dirty = true;
        }
        if (label) toast(label + "已保存" + (state.dirty ? "，更新仍在同步" : ""), "good");
        // callLimits also drive IR group membership. Pull the host's fresh
        // payload after the options write so the group view reflects the
        // persisted prune without requiring a manual refresh.
        if (callLimitSave) void (async () => {
          await pullData();
          await new Promise(resolve => setTimeout(resolve, 1000));
          await pullData();
        })();
        return true;
      } catch (err) {
        note(err);
        state.dirty = true;
        toast("保存失败：改动还在页面上，稍后再试一次", "bad");
        return false;
      }
    });
    saveChain = run;
    return run;
  }

  // ── 数据加载 ────────────────────────────────────────
  function inject(src, id) {
    return new Promise((resolve, reject) => {
      const old = document.getElementById(id);
      if (old) old.remove();
      const s = document.createElement("script");
      s.id = id;
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("load " + src));
      document.body.appendChild(s);
    });
  }

  async function loadData(bust) {
    const q = bust ? "?_=" + Date.now() : "";
    await inject("data.js" + q, "ir-data");
  }

  // 读版本/状态文件（很小）：hash 变了才需要重新载入 data.js。
  async function loadVersion() {
    await inject("data-version.js?_=" + Date.now(), "ir-ver");
    return {
      hash: window.__IR_DATA_V__ || "",
      at: window.__IR_DATA_AT__ || "",
      checked: window.__IR_DATA_CHECKED__ || 0,
      ok: window.__IR_DATA_OK__ !== false,
      reason: window.__IR_DATA_REASON__ || "",
      ms: window.__IR_DATA_MS__ || 0,
      error: window.__IR_DATA_ERR__ || "",
      logFile: window.__IR_LOG_FILE__ || "",
    };
  }

  // 把版本文件里的元信息并进页面状态（不动 data.js）
  function applyVersion(v) {
    if (!v) return;
    if (v.at) state.at = v.at;
    if (v.checked) state.checked = v.checked;
    state.ok = v.ok !== false;
    state.reason = v.reason || state.reason;
    state.error = v.error || "";
    if (v.logFile) state.logFile = v.logFile;
  }

  function asMap(v) {
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  }

  function reconcileOverrideMap(name, incoming, initial) {
    const local = asMap(state[name]);
    const host = asMap(incoming);
    const dirty = state.dirtyKeys[name];
    if (initial) {
      state[name] = clone(host);
      for (const key of dirty) {
        if (Object.prototype.hasOwnProperty.call(local, key)) state[name][key] = clone(local[key]);
      }
      return;
    }
    const next = {};
    // 宿主反映过的干净条目以宿主为准，包括删除本地已经过期的键。
    for (const [key, value] of Object.entries(host)) next[key] = clone(value);
    // 尚未落盘的本地编辑不会被后续快照擦掉。
    for (const key of dirty) {
      if (Object.prototype.hasOwnProperty.call(local, key)) next[key] = clone(local[key]);
      else delete next[key];
    }
    state[name] = next;
  }

  function applyConfirmedGroupDeletes(){
    const job=state.jobs?.groupsEdit;
    if(job?.phase!=="done"||!state.data)return;
    const ids=(job.deletedIds||[]).filter(id=>typeof id==="string"&&id.startsWith("ir-"));
    if(!ids.length)return;
    state.data={...state.data,currentGroups:(state.data.currentGroups||[]).filter(g=>!ids.includes(g.id)),previewGroups:(state.data.previewGroups||[]).filter(g=>!ids.includes(g.id))};
    for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders"]){state.data[key]={...(state.data[key]||{})};for(const id of ids)delete state.data[key][id];}
  }
  // 把新数据并进来。本地脏编辑优先，干净条目由宿主快照 authoritative 覆盖。
  function applyData() {
    const d = window.__IR_DATA__;
    if (!d || !Array.isArray(d.rows)) return false;
    state.data = d;
    applyConfirmedGroupDeletes();
    if (d.logFile) state.logFile = d.logFile;
    // 离线预览用：一次性展开所有账号，方便逐行核对渲染。
    if (window.__IR_OPEN_ALL__) for (const r of d.rows) state.open.add(r.key);

    if (Array.isArray(d.groupPlans)) {
      if (!state.optsLoaded && !state.loaded) {
        state.groupPlans = clone(d.groupPlans);
      } else {
        const local = state.groupPlans;
        const host = d.groupPlans;
        const merged = host.map((fresh) => {
          const old = local.find((x) => x.id === fresh.id);
          return old && state.dirtyPlans.has(old.id) ? old : clone(fresh);
        });
        for (const old of local) {
          if (state.dirtyPlans.has(old.id) && !merged.some((x) => x.id === old.id)) merged.push(old);
        }
        state.groupPlans = merged;
        for (const id of state.dirtyPlans) {
          if (host.some((x) => x.id === id)) state.dirtyPlans.delete(id);
        }
      }
    }

    // options.get 是页面能拿到的最新真值；没读到 options 时才用 data.js 补。
    const compressHadDraft = state.compressLoaded && (compressDirty() || !!state.compressSaving);
    const compressDraftOn = state.settings.compressOn === true;
    const initial = !state.loaded;
    if (initial && !state.optsLoaded) {
      reconcileOverrideMap("typeOverrides", d.typeOverrides, true);
      reconcileOverrideMap("scopes", d.scopes, true);
      reconcileOverrideMap("quotaPicks", d.quotaPicks, true);
      reconcileOverrideMap("expiryOverrides", d.expiryOverrides, true);
      reconcileOverrideMap("perUnitDefaults", d.perUnitDefaults, true);
      reconcileOverrideMap("actualModels", d.actualModels, true);
      reconcileOverrideMap("abilityScores", d.abilityScores, true);
      reconcileOverrideMap("callLimits", d.callLimits, true);
      reconcileOverrideMap("quotaFlips", d.quotaFlips, true);
      state.settings = asMap(d.settings);
      state.irConfigChangedAt = Number(d.irConfigChangedAt) || 0;
      state.refreshAt = Number(d.irRefreshAt) || state.refreshAt;
      if (!state.schemes.length && Array.isArray(d.schemes)) state.schemes = clone(d.schemes);
    } else if (state.optsLoaded) {
      // 宿主刚写完配置后的 data.js 可以清掉本地已经同步的旧键。
      // 若本地仍有脏键，reconcileOverrideMap 会把它们覆盖回去。
      reconcileOverrideMap("typeOverrides", d.typeOverrides ?? state.options.typeOverrides, false);
      reconcileOverrideMap("scopes", d.scopes ?? state.options.scopes, false);
      reconcileOverrideMap("quotaPicks", d.quotaPicks ?? state.options.quotaPicks, false);
      reconcileOverrideMap("expiryOverrides", d.expiryOverrides ?? state.options.expiryOverrides, false);
      reconcileOverrideMap("perUnitDefaults", d.perUnitDefaults ?? state.options.perUnitDefaults, false);
      reconcileOverrideMap("actualModels", d.actualModels ?? state.options.actualModels, false);
      // 宿主会按最新模型库依赖换算人工能力值；这里是只读快照，用户下次
      // 保存任一项配置时一并落盘，后台刷新不会自己重启宿主打断指纹测试。
      reconcileOverrideMap("abilityScores", d.abilityScores ?? state.options.abilityScores, false);
      reconcileOverrideMap("callLimits", d.callLimits ?? state.options.callLimits, false);
      reconcileOverrideMap("quotaFlips", d.quotaFlips ?? state.options.quotaFlips, false);
      if (d.settings && typeof d.settings === "object") state.settings = clone(d.settings);
      const stamp = Number(d.irConfigChangedAt ?? state.options.irConfigChangedAt) || 0;
      if (stamp > state.irConfigChangedAt) state.irConfigChangedAt = stamp;
    }
    state.loaded = true;
    applyOverridesToRows();
    // 压缩模型：首次加载读宿主保存的清单（本机状态），之后只在页面没有
    // 未保存改动时跟随宿主。勾选草稿不会因为一次数据刷新被清掉。
    if (d.compressSaved && typeof d.compressSaved === "object") {
      const saved = {
        on: d.compressSaved.on === true,
        models: Array.isArray(d.compressSaved.models) ? d.compressSaved.models.map(String) : [],
        group: d.compressSaved.group === true,
        effort: normalizeCompressEffort(d.compressSaved.effort),
      };
      state.compressSaved = saved;
      if (!state.compressLoaded || !compressHadDraft) {
        state.compressModels = saved.models.slice();
        state.compressEffort = saved.effort;
        state.settings = { ...state.settings, compressOn: saved.on };
        state.compressLoaded = true;
      } else {
        state.settings = { ...state.settings, compressOn: compressDraftOn };
      }
    }
    return true;
  }

  // ── 导航 ────────────────────────────────────────────
  function go(page) {
    if (!PAGES.includes(page)) page = "endurance";
    if (state.tab !== page) closeRuleMenu();
    // 记住上一页阅读位置
    const cur = $("#page-" + state.tab);
    if (cur) store.set("scroll." + state.tab, cur.scrollTop);
    state.tab = page;
    store.set("tab", page);
    for (const p of PAGES) {
      const el = $("#page-" + p);
      if (el) el.classList.toggle("on", p === page);
    }
    for (const b of $$("[data-go]")) b.classList.toggle("on", b.dataset.go === page);
    if(page === "settings") { renderSettings(); void readBridgeOnce(); }
    // 指纹历史在宿主那边，进这个标签页时才去读一次。
    if (page === "fingerprint") {
      if (!state.fingerprintsLoaded) {
        state.fingerprintsLoaded = true;
        loadFingerprints().then(() => { if (state.tab === "fingerprint") renderFingerprint(); });
      }
      // 每次进入都按当前快照重画：模型目录是 DIC 上报的，随时可能更新。
      renderFingerprint();
      // 再读一次最新任务快照，别让刚连通的目录等到下次轮询才出现。
      void loadJobs().then(() => { if (state.tab === "fingerprint") renderFingerprint(); });
    }
    // 设置页没有菜单栏，只留一个页标题（R10）
    $("#tabs").style.display = "";
    const t = $("#pageTitle");
    if (t) t.hidden = true;
    requestAnimationFrame(() => {
      const el = $("#page-" + page);
      if (!el) return;
      el.scrollTop = store.get("scroll." + page, 0) || 0;
      moveInk();
    });
  }

  function moveInk() {
    const on = $(".tab.on");
    const ink = $("#ink");
    if (!on || !ink) return;
    ink.style.width = on.offsetWidth + "px";
    ink.style.transform = "translateX(" + on.offsetLeft + "px)";
    ink.style.opacity = state.tab === "settings" ? "0" : "1";
  }

  addEventListener("click", (e) => {
    const b = e.target.closest("[data-go]");
    if (!b) return;
    e.preventDefault();
    go(b.dataset.go);
  });

  // ── 续航估算 ────────────────────────────────────────
  // 一行 = 一个供应商的一个账号（R15：不再按货币拆成多行）
  const ROW_KEY = (r) => r.providerId + "|" + r.account;

  const TYPE_ORDER = ["free", "freePlan", "plan", "paid"];
  function typeName(t) {
    return (state.data && state.data.typeNames && state.data.typeNames[t]) || t || "未设置";
  }

  // 适用额度类型（R15）
  const SCOPES = [
    { id: "general", name: "通用额度", cls: "general" },
    { id: "timed", name: "限时额度", cls: "timed" },
    { id: "limited", name: "专属额度", cls: "limited" },
  ];
  // 手动「最快过期」：账号级默认 + 模型级覆盖，规则和宿主 lib/expiry-overrides.mjs 一致。
  const EXPIRY_FIXED_UNITS = ["day", "week", "month"];
  const EXPIRY_FIXED_LABELS = { day: "每天重置", week: "每周重置", month: "每月重置" };
  const EXPIRY_HOUR = 3600000;
  function expiryAddMonths(ms, months) {
    const d = new Date(ms), day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() + (months || 1));
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return d.getTime();
  }
  function nextFixedBoundary(unit, fromMs) {
    const d = new Date(Number(fromMs));
    if (unit === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    if (unit === "week") {
      const addDays = ((8 - d.getDay()) % 7) || 7;
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays).getTime();
    }
    if (unit === "month") return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    return NaN;
  }
  function normalizeExpiryOverride(cfg) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
    const at = Number(cfg.at);
    if (!(at > 0) || !Number.isFinite(at)) return null;
    if (cfg.unit === "5h" || cfg.unit === "custom") {
      const hours = cfg.unit === "5h" ? 5 : Number(cfg.hours) > 0 ? Number(cfg.hours) : Number(cfg.days) > 0 ? Number(cfg.days) * 24 : 0;
      if (!(hours > 0) || !Number.isFinite(hours) || hours > 876000) return null;
      return { unit: "reset", hours: Math.round(hours * 100) / 100, at: Math.round(at) };
    }
    if (cfg.unit === "reset") {
      const hours = Number(cfg.hours) > 0 ? Number(cfg.hours) : Number(cfg.days) > 0 ? Number(cfg.days) * 24 : 0;
      if (!(hours > 0) || !Number.isFinite(hours) || hours > 876000) return null;
      return { unit: "reset", hours: Math.round(hours * 100) / 100, at: Math.round(at) };
    }
    if (cfg.unit === "at" || EXPIRY_FIXED_UNITS.includes(cfg.unit)) return { unit: cfg.unit, at: Math.round(at) };
    return null;
  }
  function createExpiryOverride(unit, value, nowMs = Date.now()) {
    const now = Number(nowMs);
    if (!(now > 0) || !Number.isFinite(now)) return null;
    if (unit === "at") {
      const at = Number(value);
      if (!(at > now) || !Number.isFinite(at)) return null;
      return { unit: "at", at: Math.round(at) };
    }
    if (unit === "reset") {
      const hours = Number(value?.hours), at = Number(value?.at);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 876000) return null;
      if (!(at > now) || !Number.isFinite(at) || at > now + hours * EXPIRY_HOUR) return null;
      return { unit: "reset", hours: Math.round(hours * 100) / 100, at: Math.round(at) };
    }
    if (!EXPIRY_FIXED_UNITS.includes(unit)) return null;
    return { unit, at: nextFixedBoundary(unit, now) };
  }
  function resolveExpiryOverride(cfg, nowMs = Date.now()) {
    const value = normalizeExpiryOverride(cfg);
    if (!value) return null;
    let at = value.at;
    const now = Number(nowMs) || 0;
    if (value.unit === "at") return at > now ? { unit: "at", at } : null;
    if (value.unit === "reset") {
      const step = value.hours * EXPIRY_HOUR;
      let guard = 0;
      while (at <= now && guard++ < 100000) at += step;
      return { unit: "reset", hours: value.hours, at: Math.round(at) };
    }
    return { unit: value.unit, at: nextFixedBoundary(value.unit, now) };
  }
  function expiryOverrideOf(r, m) {
    const ownKey = modelKeyOf(r, m), accountKey = accountOptionKey(r);
    const own = state.expiryOverrides?.[ownKey] || null;
    const account = state.expiryOverrides?.[accountKey] || null;
    if (own && resolveExpiryOverride(own)) return { cfg: normalizeExpiryOverride(own), inherited: false, key: ownKey };
    if (account && resolveExpiryOverride(account)) return { cfg: normalizeExpiryOverride(account), inherited: true, key: accountKey };
    return null;
  }
  function expiryUnitLabel(cfg) {
    const value = normalizeExpiryOverride(cfg);
    if (!value) return "";
    if (value.unit === "at") return "设定时间过期";
    if (value.unit === "reset") return "设定时间重置 · 每 " + value.hours + " 小时";
    return "固定时间重置 · " + (EXPIRY_FIXED_LABELS[value.unit] || "");
  }
  function expiryModeOf(cfg) {
    const value = normalizeExpiryOverride(cfg);
    if (!value) return "";
    return value.unit === "at" ? "at" : value.unit === "reset" ? "reset" : "fixed";
  }
  // 本地日期/时间表单值（不要用 UTC，否则用户看到的 8:00 会差时区）。
  function expiryPad2(n) { return String(n).padStart(2, "0"); }
  function expiryDateValue(ms) {
    const d = new Date(Number(ms) || 0);
    return d.getFullYear() + "-" + expiryPad2(d.getMonth() + 1) + "-" + expiryPad2(d.getDate());
  }
  function expiryTimeValue(ms) {
    const d = new Date(Number(ms) || 0);
    return expiryPad2(d.getHours()) + ":" + expiryPad2(d.getMinutes());
  }
  function expiryLocalTime(dateText, timeText, defaultEndOfDay) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText || ""));
    if (!m) return NaN;
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
    let h = defaultEndOfDay ? 23 : 0, mi = defaultEndOfDay ? 59 : 0, sec = defaultEndOfDay ? 59 : 0;
    const rawTime = String(timeText || "").trim();
    if (rawTime) {
      const t = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(rawTime);
      if (!t) return NaN;
      h = Number(t[1]); mi = Number(t[2]); sec = t[3] ? Number(t[3]) : 0;
    }
    const d = new Date(y, mo - 1, day, h, mi, sec, 0);
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== day || h > 23 || mi > 59 || sec > 59) return NaN;
    return d.getTime();
  }
  // 账号默认只来自账号行亲自设置；聚合值永不写回这个稳定键。
  const accountOptionKey = (r) => r.providerId + "|" + (r.account || "") + "|@account";
  const optionOf = (map, r, m) => map?.[modelKeyOf(r, m)] || map?.[accountOptionKey(r)] || null;
  const scopeOf = (r, m) => optionOf(state.scopes, r, m);
  const callLimitOf = (r, m) => optionOf(state.callLimits, r, m) || state.callLimits[r.providerId + "|" + (m.apiId || m.id)] || state.callLimits[r.providerId + "|" + m.id] || null;
  function modelOptionStatus(r, m, mapName) {
    const map = state[mapName] || {};
    const own = map[modelKeyOf(r, m)] || (mapName === "callLimits" ? map[r.providerId + "|" + (m.apiId || m.id)] || map[r.providerId + "|" + m.id] : null);
    const account = map[accountOptionKey(r)];
    // 旧共享调用标记的优先级低于账号默认，和 callLimitOf 保持一致。
    const direct = map[modelKeyOf(r, m)] || (!account ? own : null);
    const cfg = mapName === "callLimits" ? callLimitOf(r, m) : optionOf(map, r, m);
    const automatic = mapName === "typeOverrides" ? m.typeAuto || m.type : mapName === "callLimits" ? (m.callLimitAuto === "chat" ? "chat" : "none") : m.scopeAuto || "general";
    let value = mapName === "typeOverrides" ? (cfg?.type && cfg.type !== "auto" ? cfg.type : automatic) : mapName === "callLimits" ? (cfg === "chat" || cfg?.limit === "chat" ? "chat" : "none") : cfg?.scope || automatic;
    if (mapName === "scopes" && (value === "timed" && !(r.timedChoices || []).length || value === "limited" && !(r.limitedChoices || []).length)) value = "general";
    const autoWindows = Array.isArray(m.scopeWindowsAuto) ? m.scopeWindowsAuto : null;
    const windows = Array.isArray(cfg?.windows) ? cfg.windows : null;
    const sameWindows = windows === null && autoWindows === null || windows !== null && autoWindows !== null && windows.length === autoWindows.length && windows.every(id => autoWindows.includes(id));
    const manual = value !== automatic || (mapName === "scopes" && value !== "general" && !sameWindows);
    const inherited = !!account && !direct && manual;
    return { cfg, value, automatic, manual, inherited, direct: !!direct, account: !!account };
  }
  const modelOptionClass = (r, m, mapName) => {
    const status = modelOptionStatus(r, m, mapName);
    return (status.manual ? " manual" : "") + (status.inherited ? " inherited" : "");
  };

  // num：数值格。未知值一律使用业务文案，绝不画占位横线。
  function cellNum(html, sub, subClass, align, extra = "", metric = "") {
    const cls = "sub" + (subClass ? " " + subClass : "");
    return '<div role="cell" class="num' + (align === "r" ? " n" : "") + extra + '"' + (metric ? ' data-metric="' + metric + '"' : "") + '>' + (html == null ? "" : html) + (sub ? '<span class="' + cls + '">' + sub + "</span>" : "") + "</div>";
  }

  // 长账户名中间省略：首尾各留至少 4 个字符，中间用 … 代替。
  // 形如 0a1b2c3d4e5f60718293a4b5c6d7e8f9 → 0a1b…e8f9
  function midEllipsis(s, keep) {
    const str = String(s || "");
    const n = keep || 4;
    if (str.length <= n * 2 + 1) return str;
    return str.slice(0, n) + "…" + str.slice(-n);
  }

  // 账号名保尾 4 位、头部可再压缩：名字放不下时先缩字号，再从这里让位。
  function midEllipsisTail(s, head = 4) {
    const str = String(s || "");
    const h = Math.max(0, head);
    if (str.length <= h + 4 + 1) return str;
    return str.slice(0, h) + "…" + str.slice(-4);
  }

  // 固定列宽里的文字宽度估算（CJK 记 1em，ASCII 按大小写分档）。
  // 行高固定、单元格一律 nowrap，等浏览器溢出再处理就晚了，所以先估再选字号/省略。
  function estTextPx(s, fontPx) {
    let em = 0;
    for (const ch of String(s || "")) {
      const c = ch.codePointAt(0);
      // 系数按本页实际字体校准过（浏览器实测比 1em/0.55em 宽 10%~20%）：
      // 估窄了会把账号挤出格子，估宽了只是少显示几个账号字符，后者更安全。
      if (c >= 0x2e80 || (c >= 0xff01 && c <= 0xff60)) em += 1.2;
      else if (c === 0x2026) em += 0.7;
      else if (c >= 48 && c <= 57) em += 0.64;
      else if (c >= 65 && c <= 90) em += 0.72;
      else if (c >= 97 && c <= 122) em += 0.61;
      else if (ch === " ") em += 0.35;
      else em += 0.5;
    }
    return em * fontPx;
  }

  // 供应商名一格里能用的宽度：列宽 − 展开箭头、内边距与名字/账号间距。
  // 读不到 DOM（离线单测）时按 CSS 里的 --name-width 缺省值算。
  function providerNameAvail() {
    const fallback = 150;
    try {
      if (typeof document === "undefined" || !document.querySelector) return fallback - 28;
      const tbl = document.querySelector(".tbl");
      if (!tbl || typeof getComputedStyle !== "function") return fallback - 28;
      const v = parseFloat(getComputedStyle(tbl).getPropertyValue("--name-width"));
      return Math.max(72, (Number.isFinite(v) && v > 0 ? v : fallback) - 28);
    } catch { return fallback - 28; }
  }

  // 「最快过期」一格能放文字的宽度：列宽 − 单元格内边距 − 选择框内边距。
  function expiryTextAvail() {
    const fallback = 122;
    try {
      if (typeof document === "undefined" || !document.querySelector) return fallback - 22;
      const tbl = document.querySelector(".tbl");
      if (!tbl || typeof getComputedStyle !== "function") return fallback - 22;
      const v = parseFloat(getComputedStyle(tbl).getPropertyValue("--expiry-width"));
      return Math.max(56, (Number.isFinite(v) && v > 0 ? v : fallback) - 22);
    } catch { return fallback - 22; }
  }

  // 供应商单元格排版：名字优先，放不下按 13→10px 缩字号；账号只在名字选定字号后
  // 先保证和名字同一行；一行怎么都塞不下时退成两行（账号掉到第二行，由 CSS 换行），
  // 不再整段隐藏——超长名字的账号以前就是这么彻底看不见的。
  function providerLabelFit(name, account) {
    // 留 4px 余量：估算永远比真实排版略窄，宁可早一步缩字号也别让账号挤出格子。
    const avail = providerNameAvail() - 6;
    const nm = String(name || "");
    const acct = String(account || "");
    // 最小只到 10.5px：再小就算塞得下也看不清，超长名字宁可省略（title 里有全名）。
    const nameSteps = [[13, ""], [12.5, " nm-s1"], [12, " nm-s2"], [11.5, " nm-s3"], [11, " nm-s4"], [10.5, " nm-s5"]];
    const acctSteps = acct
      ? [[acct, 10.5], [midEllipsisTail(acct, 4), 10.5], [midEllipsisTail(acct, 2), 10.5], [midEllipsisTail(acct, 0), 10], [null, 10]]
      : [[null, 10]];
    for (const [size, cls] of nameSteps) {
      const w = estTextPx(nm, size);
      for (const [text, asize] of acctSteps) {
        const total = w + (text ? 5 + estTextPx(text, asize) : 0);
        if (total <= avail) return { cls, size, account: text, accountSize: asize };
      }
    }
    // 两行保底：名字仍按宽度缩字号，账号整段留给第二行（先保尾 4 位，放不下再交给 CSS 省略）。
    const second = acct ? (estTextPx(midEllipsisTail(acct, 4), 10.5) <= avail ? midEllipsisTail(acct, 4) : acct) : null;
    for (const [size, cls] of nameSteps) if (estTextPx(nm, size) <= avail) return { cls, size, account: second, accountSize: 10.5 };
    return { cls: " nm-s5", size: 10.5, account: second, accountSize: 10.5 };
  }

  // ∞ 只用于免费模型；收费模型没有余额数据时不能假装无限。
  const INFINITE_ENDURANCE = '<span class="unknown-endurance">∞（无限多）</span>';
  const UNESTIMABLE_ENDURANCE = '<span class="dim">未知</span>';
  // 样本、缓存都没有时后台按这一档继续算；页面上仍写「请选择近似值」。
  const DEFAULT_PER_UNIT = 30000;
  // 内置近似值：按额度类型分档，档位名直接说清它适合什么额度。
  const PER_UNIT_CHOICES = [
    { label: "1", value: 1, hint: "token 类额度" },
    { label: "3 万", value: 30000, hint: "积分类额度" },
    { label: "50 万", value: 500000, hint: "请求次数类额度" },
    { label: "200 万", value: 2000000, hint: "$ 类额度" },
  ];
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const rowKeyOf = (r, m) => r.key || (r.providerId + "|" + r.account);
  const modelKeyOf = (r, m) => r.providerId + "|" + r.account + "|" + m.id;
  // 新设置按账号隔离；读取兼容旧的供应商/API模型级标记。
  const callLimitKeyOf = (r, m) => modelKeyOf(r, m);
  const usablePerUnit = (m) => !!m && m.type !== "free" && finite(m.perUnit) && m.perUnit > 0;
  // 样本来源：magpie 实测/共享分摊/沿用上次刷新（measured/shared/cached）、
  // 按同行倍率折算（inferred）、IR 自动记录的额度样本（ir）、宿主最终口径 sample。
  // 额度单位是 token 也不再固定 1:1——页面不自己造换算率，值只来自样本或近似档。
  const SAMPLE_SOURCES = ["measured", "shared", "cached", "inferred", "ir", "sample"];
  const samplePerUnit = (m) => usablePerUnit(m) && (SAMPLE_SOURCES.includes(m.perUnitSource) || SAMPLE_SOURCES.includes(m.perUnitFinalSource));
  const rowHasSample = (r) => (r?.models || []).some((m) => samplePerUnit(m));
  const hasQuotaData = (r) => !!r && (finite(r.totalLeft) || (Array.isArray(r.quotas) && r.quotas.length > 0));
  // 最终来源口径：优先宿主的 perUnitFinalSource，没有才回退 perUnitSource（旧数据）。
  const perUnitFinalSourceOf = (m) => (m && (m.perUnitFinalSource || m.perUnitSource)) || "";
  function modelEndurance(r, m) {
    if (!m || m.type === "free") return INFINITE_ENDURANCE;
    const quota = finite(m.quotaLeft) ? m.quotaLeft : finite(r?.totalLeft) ? r.totalLeft : null;
    if (quota == null && !hasQuotaData(r)) return UNESTIMABLE_ENDURANCE;
    // 余额真的是 0 时续航就是 0；模型自己的专属额度不为 0 时按专属额度算，
    // 这条已经在 m.quotaLeft 里（recomputeScope 按适用额度重算过）。
    const per = shownPerUnit(r, m);
    // 宿主的 totalTokens 按它自己的算法算（样本 / 后台默认档）；
    // 页面手选近似值时算法不同，必须用 quota × 页面折算值重算，不能沿用宿主值。
    const hostBasis = samplePerUnit(m);
    let tokens = hostBasis && finite(m.totalTokens) && m.totalTokens > 0 ? m.totalTokens : null;
    if (tokens == null && quota != null && quota > 0 && per > 0) tokens = quota * per;
    if (quota === 0) return '<span class="mono" title="0 token">0</span>';
    if (tokens == null) return UNESTIMABLE_ENDURANCE;
    // 单位由表头副文案「续航tokens」承担，列里只留数字，避免被截断。
    return '<span class="mono" title="≈ ' + esc(fmtTok(tokens, cnUnits())) + ' token">≈ ' + esc(fmtTok(tokens, cnUnits())) + "</span>";
  }

  function manualStar(title) {
    return '<span class="manual-star" role="note" aria-label="' + esc(title) + '" title="' + esc(title) + '">*</span>';
  }

  function timeValue(v) {
    if (finite(v) && v > 0) return v > 1e12 ? v : v * 1000;
    if (typeof v === "string" && v.trim()) {
      const t = Date.parse(v);
      if (Number.isFinite(t)) return t;
    }
    return null;
  }

  function eventAmount(event) {
    const raw = String(event?.amountRaw || event?.expiryAmountRaw || event?.expiringAmountRaw || "").trim();
    if (raw) return raw;
    if (finite(event?.amount)) return fmtNum(event.amount, cnUnits());
    if (finite(event?.expiryAmount)) return fmtNum(event.expiryAmount, cnUnits());
    if (finite(event?.expiringLeft)) return fmtNum(event.expiringLeft, cnUnits());
    if (finite(event?.expiringRaw)) return fmtNum(event.expiringRaw, cnUnits());
    return null;
  }

  function eventTimeRaw(event) {
    return String(event?.timeRaw || event?.expiryTimeRaw || event?.expiringTimeRaw || "").trim();
  }

  function eventTime(event) {
    const at = timeValue(event?.at);
    if (at != null) return fmtExpiry(at)?.text || fmtTime(at) || "无";
    return eventTimeRaw(event) || "无";
  }

  function normalizeExpiryEvent(event, fallback) {
    if (!event || typeof event !== "object") return null;
    const at = timeValue(event.at ?? event.expiringAt ?? event.expiryAt);
    // 必须能落到具体时间点。只有「近期」「长期」这类说明的额度不进最快过期；
    // 页面对应格显示「无」，而不是挂一条不可执行的事件。
    if (at == null) return null;
    const amountRaw = String(event.amountRaw || event.expiryAmountRaw || event.expiringAmountRaw || "").trim();
    const amountValue = finite(event.amount) ? event.amount
      : finite(event.expiryAmount) ? event.expiryAmount
        : finite(event.expiringLeft) ? event.expiringLeft
          : finite(event.expiringRaw) ? event.expiringRaw : null;
    const labelRaw = String(event.labelRaw || event.raw || event.expiryLabel || event.expiringLabel || fallback?.labelRaw || fallback?.expiryLabel || fallback?.name || fallback?.display || "").trim();
    const kind = String(event.kind || fallback?.kind || "expiry");
    return { ...event, ...(fallback || {}), at, amount: eventAmount(event), amountValue, amountRaw, labelRaw, kind };
  }

  function concreteExpiryEvents(source) {
    if (!source || typeof source !== "object") return [];
    let list = source.expiringEvents ?? source.expiryEvents ?? source.events;
    if (!Array.isArray(list) || !list.length) {
      if (Array.isArray(source.quotas)) {
        list = source.quotas.flatMap((quota) => {
          if (!quota || typeof quota !== "object") return [];
          const events = Array.isArray(quota.events) ? quota.events : [];
          if (events.length) return events.map((event) => normalizeExpiryEvent(event, quota));
          return [normalizeExpiryEvent(quota, quota)];
        });
      }
    }
    if (!Array.isArray(list) || !list.length) list = [normalizeExpiryEvent(source, source)];
    return list.map((event) => normalizeExpiryEvent(event, source)).filter(Boolean).sort((a, b) => {
      if (a.at != null && b.at != null) return a.at - b.at;
      if (a.at != null) return -1;
      if (b.at != null) return 1;
      return 0;
    });
  }

  function mergeExpiryEvents(...lists) {
    const out = [], seen = new Set();
    for (const list of lists) for (const event of (Array.isArray(list) ? list : [])) {
      const key = [event.kind, event.at ?? "", event.amountRaw || event.amountValue || "", event.labelRaw].join("|");
      if (seen.has(key)) continue;
      seen.add(key); out.push(event);
    }
    return out.sort((a, b) => {
      if (a.at != null && b.at != null) return a.at - b.at;
      if (a.at != null) return -1;
      if (b.at != null) return 1;
      return 0;
    });
  }

  function fmtExpiryEvent(event, nowMs = Date.now()) {
    const amountText = event.amount != null
      ? String(event.amount) + (event.unit ? " " + String(event.unit).trim() : "")
      : "";
    const fe = event.at != null ? fmtExpiry(event.at, nowMs) : null;
    return { amountText, timeText: fe ? fe.text : (eventTimeRaw(event) || "无"), tone: fe ? fe.tone : "" };
  }

 function expiryMarkup(source) {
   const events = concreteExpiryEvents(source);
    // 没有最快过期就留空：写「无」在整列里是噪音，也和「未知额度」的占位混在一起。
    if (!events.length) return "";
    return events.map((event) => {
      const f = fmtExpiryEvent(event);
      return '<span class="expiry-event">' +
        (f.amountText ? '<span class="expiry-amount">' + esc(f.amountText) + "</span>" : "") +
        '<span class="expiry-time ' + f.tone + '">' + esc(f.timeText) + "</span>" +
        "</span>";
    }).join("");
  }

  // 供应商行的最快过期：可像「剩余额度」一样选择用哪份额度。
  // 不展开时直接显示自动识别或用户手动选中的那一份，不再重复供应商原文。
  function expiryCandidates(r) {
    const amountOf = (q) => (q.expiringLeft == null ? q.left : q.expiringLeft);
    const seen = new Set();
    const out = [];
    for (const q of r.quotas || []) {
      if (q.scope === "limited" || q.at == null || !(amountOf(q) > 0)) continue;
      // 同一份额度常常同时被写成「今日发放」和「合计」两条窗口，
      // 金额和到期时间都一样时只保留第一条，避免下拉里出现两个相同选项。
      const key = q.at + "|" + amountOf(q) + "|" + (q.unit || r.unit || "");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(q);
    }
    return out.sort((a, b) => a.at - b.at);
  }
 function providerExpiryCell(r) {
   const cands = expiryCandidates(r);
    const override = r.expiryOverride;
    const picked = state.expirePicks[r.key];
    const chosen = cands.find((q) => q.id === picked) || cands[0] || null;
    const fe = fmtExpiryCell(override ? override.at : chosen?.at);
    const amount = override ? r.expiringLeft : (chosen ? (chosen.expiringLeft == null ? chosen.left : chosen.expiringLeft) : null);
    const unit = (chosen?.unit || r.unit || "").trim();
    const numText = finite(amount) ? (fmtNumCell(amount, cnUnits()) || "") : "";
    // 一格里同时有额度、单位和到期日：按可用宽度从「数字+单位」往后退，
    // 到期日永远保留（列的含义），单位实在放不下时退到 title。
    const timeText = fe ? fe.text : "";
    const avail = expiryTextAvail() - 16 - (timeText ? 4 + estTextPx(timeText, 12) : 0);
    const withUnit = numText ? numText + (unit ? " " + unit : "") : "";
    const text = estTextPx(withUnit, 12) <= avail ? withUnit : estTextPx(numText, 12) <= avail ? numText : "";
    const inner = (text ? '<span class="expiry-amount">' + esc(text) + "</span>" : "") +
      (timeText ? '<span class="expiry-time ' + (fe ? fe.tone : "") + '">' + esc(timeText) + "</span>" : "");
    const full = override
      ? "手动最快过期（" + expiryUnitLabel(override) + "）：额度 " + (withUnit || numText || "未设置") + "，到期 " + ((fe && fe.full) || "未知")
      : chosen
        ? "额度 " + (withUnit || numText) + "，到期 " + ((fe && fe.full) || "未知") + "（精确到分钟见这里，单元格只显示日期）"
        : "没有自动识别到最快过期，可手动设置";
    const classes = "expiry-chip" + (override || (picked && picked !== cands[0]?.id) ? " manual" : "") + (timeText || text ? "" : " empty");
    return '<button class="' + classes + '" type="button" data-expiry="' + esc(r.key) + '" aria-label="' + esc((timeText || text ? "修改最快过期；当前 " : "设置最快过期；") + full) + '" title="' + esc(full + "。点击设置或修改最快过期") + '">' +
      inner + '<svg class="expiry-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>';
  }

  // 模型行的最快过期：按 tokens/1额度 估算这份最快过期额度还能跑多少 token。
  function modelExpiryCell(r, m) {
    if (m.type === "free") return "";
    // 供应商改了「tokens/1额度」后，续航 token 要跟着一起折算，
    // 不能还亮着宿主上一次按旧基线算出来的数。
    const per = shownPerUnit(r, m);
    const estimable = per > 0;
    const tokens = finite(m.expiringLeft) && per > 0 ? m.expiringLeft * per : (estimable ? m.expiringTokens : null);
    const fe = m.expiringAt ? fmtExpiryCell(m.expiringAt) : null;
    const hasTokens = finite(tokens) && tokens > 0;
    const hasAmount = finite(m.expiringLeft);
    const content = hasTokens
      ? '<span class="expiry-tokens">≈ ' + esc(fmtTok(tokens, cnUnits())) + " token</span>"
      : hasAmount
        ? '<span class="expiry-amount">' + esc(fmtNumCell(m.expiringLeft, cnUnits())) + (m.unit ? " " + esc(m.unit) : "") + "</span>"
        : "";
    const empty = !content && !fe;
    const title = (hasTokens ? "≈ " + fmtTok(tokens, cnUnits()) + " token" : hasAmount ? fmtNumCell(m.expiringLeft, cnUnits()) + " " + (m.unit || "额度") : "没有自动识别到最快过期") +
      (fe?.full ? "，到期 " + fe.full : "") + "。点击设置或修改这个模型的最快过期";
    const inherited = m.expiryOverride?.inherited === true;
    const classes = "expiry-chip model-expiry" + (m.expiryOverride ? " manual" : "") + (inherited ? " inherited" : "") + (empty ? " empty" : "");
    return '<button class="' + classes + '" type="button" data-expiry-model="' + esc(modelDomValue(r, m)) + '" aria-label="' + esc(title) + '" title="' + esc(title) + '">' +
      content + (fe ? '<span class="expiry-time ' + fe.tone + '">' + esc(fe.text) + "</span>" : "") +
      '<svg class="expiry-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>';
  }

  // 「剩余额度」选择框：按钮本身就是剩余额度（数字 + 单位），
  // 不再上面一个大数字、下面再一个选择框把单位显示两遍；明细放进 title / aria。
  function quotaChip(r) {
    const cn = cnUnits();
    const list = r.quotas || [];
    const q = list.find((x) => x.id === r.quotaPick) || null;
    if (!finite(r.totalLeft)) return "";
    const unitText = String((q ? q.unit : "") || r.unit || "").trim();
    // 用户手选的额度恰好就是自动默认那一份时，它仍然是“自动”，不能显示成手动金色。
    const autoId = r.quotaAuto || (list.find((x) => x.isDefault) || list[0] || {}).id || null;
    const manual = state.quotaPicks[r.key] && state.quotaPicks[r.key] !== autoId ? " manual" : "";
    const numHtml = '<b>' + esc(fmtNumCell(r.totalLeft, cn)) + "</b>" + (unitText ? '<span class="amt-unit">' + esc(unitText) + "</span>" : "");
    if (list.length < 2) {
      // 没有可切换的明细就不装选择框：直接报数。
      return '<span class="qchip static' + manual + '" title="' + esc("没有更细的额度明细，这里就是总剩余额度" + (r.unit ? "（单位 " + r.unit + "）" : "")) + '">' + numHtml + "</span>";
    }
    const detail = q && q.used != null && q.total != null
      ? "已消耗 " + fmtNum(q.used, cn) + " / " + fmtNum(q.total, cn)
      : "剩余 " + fmtNum(q ? q.left : r.totalLeft, cn) + (unitText ? " " + unitText : "");
    const name = String((q || list[0]).name || "额度");
    return '<button class="qchip on' + manual + '" type="button" data-quota="' + esc(r.key) + '" aria-label="' +
      esc("剩余额度 " + fmtNum(r.totalLeft, cn) + (unitText ? " " + unitText : "") + "，取自「" + name + "」：" + detail + "；点击可以换一份额度") + '" title="' +
      esc("剩余取自「" + name + "」：" + detail + "。点击可以换一份额度") + '">' + numHtml + "</button>";
  }

  // 「请选择近似值」：样本算不出换算率时的选择框。点开是四档内置近似值。
  function perUnitChooser(r, label) {
    return '<button class="perunit-choice ask" type="button" data-perunit-pick="' + esc(r.key) + '" aria-label="为 ' + esc(r.providerName || r.providerId) + ' 选择 tokens/1额度" title="数据不足，选一个近似值继续估算">' + esc(label || "请选择近似值") + "</button>";
  }

  // 供应商行的续航 tokens（tokens/1额度）选择框：
  //   所有模型都有样本估算数据 → 整格留空（模型行直接报估算值，不需要再选）；
  //   用户选过近似值          → 选择框显示所选数值；
  //   其余                    → 选择框显示「请选择近似值」。
  // 不再有「额度单位是 token 就固定 1:1」：值只来自样本或近似档。
  // 选择框只放在供应商行：模型行按「近似值 × 倍率」折算，不各自再选一次。
  function perUnitControl(r) {
    const models = (r.models || []).filter((m) => m.type !== "free");
    if (!models.length) return "";
    // 所有模型都有自身/倍率/IR 样本时才收起选择框。
    // 混合行的缺口仍可选择或修改近似值，不覆盖其它模型的样本。
    if (models.every((m) => samplePerUnit(m))) return "";
    const chosen = Number(state.perUnitDefaults[r.key]);
    if (finite(chosen) && chosen > 0) {
      return '<button class="perunit-choice on' + (chosen!==30000?" manual":"") + '" type="button" data-perunit-pick="' + esc(r.key) + '" aria-label="tokens/1额度：' + esc(fmtTok(chosen, cnUnits())) + ' token，点击修改" title="手动指定的近似值；点开可修改">' +
        "≈ " + esc(fmtTok(chosen, cnUnits())) + '<span class="pu-unit">（近似）</span></button>';
    }
    return perUnitChooser(r, "请选择近似值");
  }

  // 样本两列的取值：宿主给的 perUnitSample（tokens/spend/from）优先，
  // 没有时回退行内 m.tokens/m.spend——但只在最终来源是非近似时才算数，
  // 近似值算出的数不能冒充样本消耗。
  function modelSampleOf(m) {
    const samp = m && m.perUnitSample && typeof m.perUnitSample === "object" ? m.perUnitSample : null;
    if (samp && (finite(samp.tokens) || finite(samp.spend))) return samp;
    if (["measured", "shared", "inferred", "cached", "ir", "sample"].includes(perUnitFinalSourceOf(m))) {
      return finite(m.tokens) || finite(m.spend) ? { tokens: m.tokens, spend: m.spend, from: "self" } : null;
    }
    return null;
  }
  // 供应商行合计不能重复累加倍率推算借来的基准样本：IR/其它模型
  // 样本仅解释换算率，合计使用当前模型自己的真实记录。
  function sampleTotalsOf(r) {
    let tokens = null, spend = null;
    for (const m of r.models || []) {
      const s = modelSampleOf(m);
      if (!s) continue;
      const borrowed = !!s.from && s.from !== "self";
      const tok = borrowed ? (finite(m.tokens) ? m.tokens : null) : (finite(s.tokens) ? s.tokens : null);
      const spd = borrowed ? (finite(m.spend) ? m.spend : null) : (finite(s.spend) ? s.spend : null);
      if (tok != null) tokens = (tokens || 0) + tok;
      if (spd != null) spend = (spend || 0) + spd;
    }
    return { tokens, spend };
  }

  function provRow(r) {
    const open = state.open.has(r.key);
    const cn = cnUnits();
    // 数字和单位各自不可分割，只有换行点落在两者之间，不会把「墨点」拆开。
    // 剩余额度：有可切换的明细时就是一个选择框（数字 + 单位一体），
    // 没有明细时直接报数；不再数字和选择框上下摆两遍。
    const total = quotaChip(r) ||
      (finite(r.totalLeft)
        ? '<span class="mono amount"><b>' + esc(fmtNum(r.totalLeft, cn)) + "</b>" + (r.unit ? '<span class="amt-unit">' + esc(r.unit) + "</span>" : "") + "</span>"
        : !hasQuotaData(r) && (r.models || []).length > 0 && r.models.every(m => m.type === "free") ? INFINITE_ENDURANCE : UNESTIMABLE_ENDURANCE);
    const quota = null;
    const perUnit = perUnitControl(r);
    // 供应商名按像素宽度选字号（不是按字符数：中文 4 个字比英文 10 个字母还宽），
    // 名字优先，账号只在放得下时显示（保尾 4 位）；完整名与账号都在 title 里。
    const multiAccount = (state.data?.rows || []).filter((row) => row.providerId === r.providerId).length > 1;
    const accountLabel = multiAccount ? String(r.account || "") : "";
    const label = providerLabelFit(r.providerName, accountLabel);
    if (multiAccount && accountLabel) label.account = accountLabel.length > 5 ? accountLabel.slice(0, 2) + "…" + accountLabel.slice(-2) : accountLabel;
    const totals = sampleTotalsOf(r);
    return (
      '<div class="row prow' + (open ? " open" : "") + '" data-row="' + esc(r.key) + '" role="row">' +
        '<div class="pname" role="rowheader"><button class="p-toggle" type="button" aria-expanded="' + open + '" aria-label="展开或收起 ' + esc(r.providerName || r.providerId) + ' 的模型">' +
          '<svg class="caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 5 4.5-5 4.5"/></svg>' +
          '<span class="txt"><span class="nm' + label.cls + '" title="' + esc(r.providerName + (r.account ? " · " + r.account : "")) + '">' + esc(r.providerName) + "</span>" +
          (label.account ? '<span class="acct" title="' + esc(r.account) + '">' + esc(label.account) + "</span>" : "") + "</span>" +
        "</button></div>" +
        cellNum(total, quota, "", "r", " balance", "total") +
        cellNum(providerExpiryCell(r), null, null, "l", " group-start", "expiry") +
        cellNum(perUnit || null, null, null, "l", " group-start", "perUnit") +
        '<div class="num" role="cell"></div>' +
        '<div class="num group-start" role="cell"></div>' +
        cellNum(accountOptionChip(r, "typeOverrides")) +
        cellNum(accountOptionChip(r, "callLimits")) +
        cellNum(accountOptionChip(r, "scopes")) +
        cellNum(totals.tokens != null ? '<span class="mono">' + esc(fmtTok(totals.tokens, cn)) + "</span>" : '<span class="dim" title="没有可用的样本数据">—</span>', null, null, "r") +
        cellNum(totals.spend != null ? '<span class="mono" title="' + esc(String(totals.spend)) + '">' + esc(fmtNumCell(totals.spend, cn)) + "</span>" : '<span class="dim" title="没有可用的样本数据">—</span>', null, null, "r") +
      "</div>"
    );
  }
  function accountOptionSummary(r, mapName) {
    const models = r.models || [];
    const statuses = models.map(m => modelOptionStatus(r, m, mapName));
    const values = statuses.map(s => s.value);
    // 同一种额度下选了不同窗口也属于自定义，不能伪装成统一的账号默认。
    const signatures = statuses.map(s => s.value + (mapName === "scopes" && s.value !== "general" ? "|" + (Array.isArray(s.cfg?.windows) ? s.cfg.windows.slice().sort().join("\u0001") : "@all") : ""));
    const fallback = state[mapName]?.[accountOptionKey(r)];
    const value = values.length ? (signatures.every(v => v === signatures[0]) ? values[0] : "custom") : (mapName === "typeOverrides" ? fallback?.type || "auto" : mapName === "callLimits" ? fallback?.limit || "none" : fallback?.scope || "general");
    const manual = statuses.some(s => s.manual) || (!models.length && !!fallback && (mapName === "typeOverrides" ? fallback.type !== "auto" : mapName === "callLimits" ? fallback.limit === "chat" : fallback.scope !== "general"));
    // 自定义只能来自模型聚合，不能在账号菜单中亲自选中：偏离自动时始终是金虚线。
    const inherited = manual && (value === "custom" || !fallback);
    const label = value === "custom" ? "自定义" : mapName === "typeOverrides" ? (value === "auto" ? "自动" : typeName(value)) : mapName === "callLimits" ? (value === "chat" ? "仅聊天" : "无") : (SCOPES.find(s => s.id === value)?.name || "通用额度");
    return { value, label, manual, inherited, direct: !!fallback };
  }
  function accountOptionChip(r, mapName) {
    const summary = accountOptionSummary(r, mapName);
    const cls = mapName === "typeOverrides" ? "chip" : mapName === "callLimits" ? "calllimit" : "scope";
    return '<button type="button" class="' + cls + " account-option" + (summary.manual ? " manual" : "") + (summary.inherited ? " inherited" : "") + '" data-account-option="' + esc(encodeURIComponent(rowKeyOf(r)) + "|" + mapName) + '" title="' + (summary.inherited ? "当前模型聚合值（未设置账号默认）；" : "") + '选择后统一应用于该账号所有模型，包括未来新增模型；模型仍可单独修改">' + esc(summary.label) + "</button>";
  }
  function setAccountOption(r, mapName, value) {
    if (!["typeOverrides", "callLimits", "scopes"].includes(mapName)) return;
    const map = state[mapName] = asMap(state[mapName]);
    const key = accountOptionKey(r);
    if (value == null) delete map[key];
    else map[key] = mapName === "typeOverrides" ? { type: value } : mapName === "callLimits" ? { limit: value } : { scope: value, windows: null };
    state.dirtyKeys[mapName].add(key);
    // 清除该账号的模型例外，让本次统一设置真正覆盖现有模型，并保持未来继承。
    const prefix = r.providerId + "|" + r.account + "|";
    for (const modelKey of Object.keys(map)) if (modelKey.startsWith(prefix) && modelKey !== key) {
      delete map[modelKey]; state.dirtyKeys[mapName].add(modelKey);
    }
    touchConfig(); applyOverridesToRows(); renderEndurance(); renderGroups();
    toast(mapName === "callLimits" ? (value === "chat" ? "账号已设为仅聊天；禁止仅聊天模型的 IR 组将自动移除这些模型" : "账号仅聊天标记已更新") : value == null ? "该账号已恢复自动默认" : "已统一设置该账号所有模型，未来新增模型也会继承", "good");
  }
  function accountOptionMenu(anchor, r, mapName) {
    const summary = accountOptionSummary(r, mapName);
    const options = mapName === "typeOverrides" ? TYPE_ORDER.map(value => ({ value, label: typeName(value) })) : mapName === "callLimits" ? [{ value: "none", label: "无" }, { value: "chat", label: "仅聊天" }] : SCOPES.map(s => ({ value: s.id, label: s.name, disabled: s.id === "timed" ? !(r.timedChoices || []).length : s.id === "limited" ? !(r.limitedChoices || []).length : false }));
    openMenu(anchor, [...options.map(o => ({ label: o.label, disabled: o.disabled, on: summary.value === o.value, pick: () => setAccountOption(r, mapName, o.value) })), { sep: true }, { label: "恢复自动默认", on: !summary.direct, pick: () => setAccountOption(r, mapName, null) }]);
  }
  document.addEventListener("click", (e) => {
    const anchor = e.target.closest("[data-account-option]"); if (!anchor) return;
    e.stopPropagation();
    const [encodedKey, mapName] = anchor.dataset.accountOption.split("|");
    let key; try { key = decodeURIComponent(encodedKey); } catch { return; }
    const row = (state.data?.rows || []).find(r => rowKeyOf(r) === key);
    if (row) accountOptionMenu(anchor, row, mapName);
  });

  function scopeChip(r, m) {
    const sc = scopeOf(r, m);
    const pool = (id) => (id === "timed" ? (r.timedChoices || []) : id === "limited" ? (r.limitedChoices || []) : []);
    let s = SCOPES.find((x) => x.id === (sc && sc.scope)) || SCOPES[0];
    // 之前选的限时/专属窗口已经不存在（额度刷新后消失）：显示回落到通用额度，
    // 按钮始终可点，用户不会再卡在改不动的状态里。
    const stale = s.id !== "general" && !pool(s.id).length;
    if (stale) s = SCOPES[0];
    const status = modelOptionStatus(r, m, "scopes");
    const manual = status.manual ? manualStar(status.inherited ? "继承账号指定的适用额度" : "手动指定的适用额度") : "";
    const note = stale ? "（原选额度已失效）" : "";
    return '<button class="scope ' + s.cls + modelOptionClass(r, m, "scopes") + (stale ? " stale-scope" : "") + '" type="button" data-scope="' + esc(modelDomValue(r, m)) + '"' +
      ' aria-label="适用额度：' + esc(s.name + note) + '，点击修改" title="' + esc("点击修改这个模型按哪一份额度估算" + note) + '">' +
      '<span class="dot" aria-hidden="true"></span>' + esc(s.name) + manual + "</button>";
  }

  // 「每单位 token」使用宿主归一化后的值；原始换算率仍用于续航。
  function perMix(m) { return m.perUnitMix != null ? m.perUnitMix : m.perUnit; }
  function modelDomKey(r, m) { return rowKeyOf(r, m) + "\u0001" + m.id; }
  function modelDomValue(r, m) {
    const key = modelDomKey(r, m);
    return String(key).split("\u0001").map(encodeURIComponent).join("|");
  }
  function parseModelDomKey(value) {
    return String(value).split("|").map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
  }
  function findModelDom(r, key) {
    const [rowKey, mid] = parseModelDomKey(key);
    return rowKeyOf(r, null) === rowKey ? (r.models || []).find((m) => String(m.id) === mid) : null;
  }

  // 供应商这排填的是「倍率 1 的每单位 token」。它一填，整排都按 基线 / 倍率
  // 折算，和宿主 lib/endurance.mjs 的算法一致；宿主算完之前页面也能立刻显示。
  function basePerUnit(r) {
    if (!r || rowHasSample(r)) return null;
    const chosen = Number(state.perUnitDefaults[r.key]);
    if (finite(chosen) && chosen > 0) return chosen;
    // 默认近似只参与计算，选择框仍提示用户选择；样本和历史倍率优先。
    return 30000;
  }
  function shownPerUnit(r, m) {
    if (!m || m.type === "free") return null;
    // 宿主已经给出最终来源：样本 / 缓存 / 折算 / IR 记录 / 手动近似，页面只负责显示。
    // 只有宿主用兜底近似档（approx）时，才让用户在供应商行选近似值覆盖。
    // 额度单位是 token 也不固定 1:1，值只来自样本、倍率折算或近似档。
    if (samplePerUnit(m) || perUnitFinalSourceOf(m) === "manual") return perMix(m);
    if (perUnitFinalSourceOf(m) === "approx" || !m.perUnitSource) {
      const chosen = Number(state.perUnitDefaults[r.key]);
      const base = finite(chosen) && chosen > 0 ? chosen : 30000;
      return finite(m.rate) && m.rate > 0 ? base / m.rate : base;
    }
    return null;
  }
  function shownPerUnitTitle(r, m) {
    if (perUnitFinalSourceOf(m) !== "approx") return perMixTitle(m);
    const chosen = Number(state.perUnitDefaults[r.key]);
    const base = finite(chosen) && chosen > 0 ? chosen : 30000;
    const rate = finite(m.rate) && m.rate > 0 ? "×" + (+m.rate.toFixed(3)) : "×1（没有倍率）";
    const kind = state.perUnitDefaults[r.key] > 0 ? "当前近似值" : "默认近似值";
    return "按供应商基准 " + fmtTok(base, cnUnits()) + " token / 额度（" + kind + "）÷ 倍率 " + rate + " 换算" +
      (samplePerUnit(m) ? "；该模型另有实测值 " + fmtTok(m.perUnit, cnUnits()) + " token" : "；没有可用样本");
  }

  function perMixTitle(m) {
    const raw = finite(m.perUnit) ? fmtTok(m.perUnit, cnUnits()) : "无";
    const f = m.perUnitMixFactor;
    return "按缓存读 99%、输入输出 1:1 统一换算后的每单位 token；换算前为 " + raw +
      (finite(f) && Math.abs(f - 1) > 0.005 ? "（系数 " + (+f.toFixed(3)) + "×）" : "") + "。" +
      "统一换算只用于横向比较，可用量仍按实际换算率计算。";
  }
  function manualSourceTitle(source) {
    if (source === "manual") return "手动指定的近似数值，标注（近似）";
    if (source === "approx") return "样本不足时后台按默认近似档（3 万 token / 额度）计算；页面上仍是「请选择近似值」";
    if (source === "cached") return "沿用上一次刷新保存的本模型样本估算值";
    if (source === "ir") return "IR 自动记录的额度样本换算，标注（IR记录）";
    if (source === "shared") return "根据本模型消耗数据与每日额度账本估算";
    if (source === "inferred") return "按同供应商其它模型的历史样本与倍率换算";
    return "根据请求与额度样本实测";
  }
  // 模型这一格：样本（含沿用的估算与倍率折算）→ 手选近似值 × 倍率 → 未知。
  // 选择框不在模型行：供应商行选一次，整排按倍率折算，避免每行各选各的。
  // 值下方小字只标两种例外：近似档/手动近似标（近似），IR 自动记录标（IR记录）；
  // magpie 样本、共享、缓存与倍率折算都是 magpie 数据，不标，避免满屏记号。
  function perCell(r, m) {
    if (m.type === "free") return '<span class="free-value" title="免费模型不消耗额度">免费</span>';
    // 未选择也先用默认 3 万计算，不把近似档伪装成实测。
    const shown = shownPerUnit(r, m);
    if (!(shown > 0)) return UNESTIMABLE_ENDURANCE;
    const num = '<span class="mono" title="' + esc(shownPerUnitTitle(r, m)) + '">≈ ' + esc(fmtTok(shown, cnUnits())) + "</span>";
    const fin = perUnitFinalSourceOf(m);
    // .num 是纵向 flex，数字和标记必须包在一行里，否则会被上下堆成两行顶破固定行高。
    if (fin === "approx" || fin === "manual") return '<span class="perv">' + num +
      '<span class="pu-unit" title="手动指定的近似值">（近似）</span></span>';
    if (fin === "ir") return '<span class="perv">' + num +
      '<span class="pu-unit" title="IR 自动记录的额度样本换算">（IR记录）</span></span>';
    return num;
  }
  function perColumn(r, m) {
    return cellNum(perCell(r, m), null, null, "l", " group-start", "perUnit");
  }

  // 能力指数（R12）：人工填 0–100 后，模型库刷新会按依赖比例同步；没填时直接
  // 显示模型库成绩。只有人工值才挂“可编辑”样式，避免把库值也误读成手动。
  const fmtAbility = (v) => {
    if (!finite(v)) return "无";
    return groupAbilityScoreText(v);
  };
  function abilityCell(r, m) {
    const key = modelKeyOf(r, m);
    const cfg = state.abilityScores[key];
    const manual = !!(cfg && finite(Number(cfg.value)));
    const value = manual ? Number(cfg.value) : m.intelligence;
    if (!finite(value)) return '<button class="ability empty" type="button" data-ability="' + esc(modelDomValue(r, m)) + '" aria-label="能力评分：未设置，点击填写" title="没有模型库能力评分，点击填写 0–100 的人工值"></button>';
    const title = manual
      ? "人工能力评分 " + fmtAbility(value) + "；参照模型库 " + esc(cfg.depKey || "无") + "（" + fmtAbility(cfg.depScore) + "）。模型库更新时按参照比例同步，点按修改"
      : "模型库能力评分 " + fmtAbility(value) + "。点按可填写 0–100 的人工值，并选择最接近的模型库参照";
    return '<button class="ability' + (manual ? " manual" : "") + '" type="button" data-ability="' + esc(modelDomValue(r, m)) + '"' +
      ' aria-label="能力评分：' + esc(fmtAbility(value)) + '，点击修改" title="' + esc(title) + '">' +
      '<span class="mono">' + esc(fmtAbility(value)) + "</span>" + (manual ? manualStar("人工能力评分，模型库更新时按参照比例同步") : "") + "</button>";
  }

  function setAbility(r, m, value) {
    const key = modelKeyOf(r, m);
    state.abilityScores = asMap(state.abilityScores);
    if (value == null || value === "" || !finite(Number(value))) {
      delete state.abilityScores[key];
      m.intelligence = finite(m.libraryAbility) ? m.libraryAbility : null;
      m.abilitySource = finite(m.libraryAbility) ? "library" : "";
    } else {
      const score = Math.max(0, Math.min(100, Math.round(Number(value))));
      state.abilityScores[key] = {
        value: score,
        providerId: r.providerId,
        modelId: m.id,
        depKey: "",
        depScore: null,
        at: Date.now(),
      };
      m.intelligence = score;
      m.abilitySource = "manual";
    }
    state.dirtyKeys.abilityScores.add(key);
    touchConfig();
    const wrap = document.querySelector('[data-wrap="' + CSS.escape(r.key) + '"]');
    if (wrap) wrap.innerHTML = r.models.map((x) => modelRow(r, x)).join("");
    toast(value == null || value === "" || !finite(Number(value)) ? "已恢复模型库能力评分" : "能力评分已保存为" + Math.max(0, Math.min(100, Math.round(Number(value)))));
  }

  function abilityMenu(chip, r, m) {
    const cfg = state.abilityScores[modelKeyOf(r, m)];
    const items = [{
      custom: {
        value: cfg && finite(Number(cfg.value)) ? cfg.value : "",
        min: 0, max: 100, step: 1, okLabel: "保存",
        placeholder: "0–100 能力评分",
        pick: (v) => setAbility(r, m, v),
      },
    }];
    items.push({ sep: true });
    items.push({ label: "恢复模型库值", on: !(cfg && finite(Number(cfg.value))), pick: () => setAbility(r, m, null) });
    openMenu(chip, items);
  }

  function typeChip(r, m) {
    const status = modelOptionStatus(r, m, "typeOverrides");
    const manual = status.manual;
    const cls = m.type === "free" ? " free" : "";
    return '<button class="chip' + cls + modelOptionClass(r, m, "typeOverrides") + '" type="button" data-type="' +
      esc(modelDomValue(r, m)) + '" aria-label="计费方式：' + esc(typeName(m.type)) + '，点击修改" title="' +
      esc("消耗类型：" + typeName(m.type) + (manual ? status.inherited ? "（继承账号设置）" : "（手动指定）" : "（与自动判断一致）")) + '，点击修改">' +
      esc(typeName(m.type)) + "</button>";
  }

  // 调用限制只保存配置标记；实际尝试顺序取决于网关和当前请求。
  function callLimitChip(r, m) {
    const chat = m.callLimit === "chat";
    const title = chat
      ? "仅聊天：配套实验网关在带工具请求中优先尝试同级的其他模型，失败时仍可尝试本模型；原版网关只保存标记"
      : "未设置仅聊天标记；是否可调用仍由 Magpie 路由与供应商能力决定";
    return '<button class="calllimit' + (chat ? " chat" : "") + modelOptionClass(r, m, "callLimits") + '" type="button" data-calllimit="' + esc(modelDomValue(r, m)) + '"' +
      ' aria-label="调用限制：' + (chat ? "仅聊天" : "无") + '，点击修改" title="' + esc(title) + '">' +
      (chat ? "仅聊天" : "无") + "</button>";
  }
  function setCallLimit(r, m, limit) {
    const key = callLimitKeyOf(r, m);
    state.callLimits = asMap(state.callLimits);
    if (limit != null) {
      state.callLimits[key] = { limit: limit === "chat" ? "chat" : "none", providerId: r.providerId, modelId: m.id, apiId: m.apiId || m.id, at: Date.now() };
    } else {
      delete state.callLimits[key];
    }
    state.dirtyKeys.callLimits.add(key);
    touchConfig();
    m.callLimit = limit === "chat" ? "chat" : "";
    applyOverridesToRows(); renderEndurance();
     toast(limit == null ? "调用限制已恢复账号默认 / 自动" : limit === "chat" ? "已设为仅聊天；禁止仅聊天模型的 IR 组将自动移除该模型" : "已清除仅聊天标记");
  }
  function callLimitMenu(anchor, r, m) {
    const chat = m.callLimit === "chat";
    openMenu(anchor, [
      { label: "无", on: !chat, pick: () => setCallLimit(r, m, "none") },
      { label: "仅聊天", on: chat, pick: () => setCallLimit(r, m, "chat") },
      { label: "恢复账号默认 / 自动", pick: () => setCallLimit(r, m, null) },
    ]);
  }

  // 模型倍率：供应商给的倍率直接用；供应商没给时由模型库缓存读取价推出
  // （同供应商里价格最低的记 1 倍），鼠标悬停说明它是怎么来的。
  function rateCell(m) {
    if (!(finite(m.rate) && m.rate > 0)) return '<span class="mono dim">无</span>';
    const text = "×" + (+m.rate.toFixed(3));
    const title = m.rateSource === "library"
      ? "供应商没提供倍率，按模型库的缓存读取价推算：同一供应商里价格最低的模型记 1 倍，其余按价格比例放大"
      : "供应商提供的模型倍率";
    return '<span class="mono dim" title="' + esc(title) + '">' + esc(text) + "</span>";
  }

  function realModelKey(r,m) { return r.providerId + "||" + (m.apiId || m.id); }
  function realModelSelection(r,m) {
    const direct = state.actualModels[realModelKey(r,m)] || state.actualModels[r.providerId+"||"+m.id] || state.actualModels[r.key+"|"+m.id];
    const entries = state.data?.modelLibraryEntries || [];
    const account = state.actualModels[accountOptionKey(r)];
    // 账号继承只能指向仍合法的库条目；失效配置保留以便库恢复，但不应用。
    const inheritedEntry = account?.id ? entries.find(x=>x.id===account.id||x.canonicalModelId===account.id) : null;
    const manual = direct || (inheritedEntry ? account : null);
    const automatic = entries.find(x=>x.id===(m.realModelAutomatic?.id||m.realModelCandidates?.[0])) || m.realModelAutomatic || null;
    const current = manual ? entries.find(x=>x.id===manual.id||x.canonicalModelId===manual.id) || manual : m.realModel || automatic;
    const changed = !!manual && current?.id !== automatic?.id;
    return { manual, automatic, current, changed, inherited: !direct && !!inheritedEntry && changed, direct: !!direct };
  }
  function realModelOptions(r,m) {
    const entries = state.data?.modelLibraryEntries || [], seen = new Set();
    const candidates = (m.realModelCandidates||[]).map(id=>entries.find(x=>x.id===id)).filter(x=>{
      if(!x || seen.has(x.id))return false; seen.add(x.id); return true;
    }).slice(0,5);
    return { candidates, ...realModelSelection(r,m) };
  }
  function realModelChip(r,m) {
    const { changed, inherited } = realModelSelection(r,m);
    // 框外始终保留供应商身份；真实模型只用于框内勾选和能力/价格比较。
    const shownName = m.name || m.apiId || m.id;
    const shownId = m.apiId || m.id;
    const title = ["模型名称："+shownName, "模型 ID："+shownId, "点击选择用于后台比较的真实模型"].join(String.fromCharCode(10));
    // ID 与名字相同（或只是名字加后缀）时不再重复占位：固定行高的窄列里，
    // 重复的 ID 只会把名字挤成省略号。
    const nameFits = estTextPx(String(shownName), 13) <= providerNameAvail() - 40;
    const sameLabel = !shownId || shownId === shownName || !nameFits;
    return '<button type="button" class="expiry-chip real-model-chip'+(changed?" manual":"")+(inherited?" inherited":"")+'" title="'+esc(title)+'" data-real-model="'+esc(modelDomValue(r,m))+'" data-model-label="'+esc(providerModelLabel(m))+'">'+'<span class="txt"><span class="nm">'+esc(shownName)+'</span>'+(sameLabel?'':'<span class="id">'+esc(shownId)+'</span>')+'</span><span class="real-model-caret" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg></span></button>';
  }
  function applyRealModelFeedback() {
    // 与 isRankingVariant 使用同一词边界；只看供应商原始身份，不能用自动候选洗掉变种标记。
    const isOriginalRankingVariant = model => [model?.name, model?.id, model?.apiId].some(name => /(?:^|[\s/_.()\[\]-])(?:fast|high[\s_-]*speed|ultra[\s_-]*speed|legal|health[\s_-]*care|medical|mopd)(?=$|[\s/_.()\[\]-])/i.test(String(name || "")));
    const entries=state.data?.modelLibraryEntries||[];
    for(const r of state.data?.rows||[])for(const m of r.models||[]) {
      const account=state.actualModels[r.providerId+"|"+(r.account||"")+"|@account"];
      const manual=state.actualModels[realModelKey(r,m)]||state.actualModels[r.providerId+"||"+m.id]||state.actualModels[r.key+"|"+m.id]||(account?.id&&entries.some(x=>x.id===account.id||x.canonicalModelId===account.id)?account:null);
      const automatic=entries.find(x=>x.id===(m.realModelAutomatic?.id||m.realModelCandidates?.[0]))||null;
      const manualEntry=manual?.id?entries.find(x=>x.id===manual.id||x.canonicalModelId===manual.id):null;
      const entry=manualEntry||automatic;
      m.actual=manual||null;m.realModel=entry;m.libraryId=entry?.id||null;
      // 排名只取实际匹配库条目；人工指数不参与排名，未收录变种无排名。
      m.abilityRanks = entry?.abilityRanks ? { ...entry.abilityRanks } : {};
      // 库外 fast 等变种仍可借自动匹配读取指数/价格，但只有明确且有效的人工实际模型映射能取得排名。
      if (!manualEntry && isOriginalRankingVariant(m)) m.abilityRanks = {};
      // 指数仍用于续航页展示，手动评分仅覆盖总能力，不覆写维度。
      m.abilityScores={abilityIndex:finite(entry?.abilityIndex)?entry.abilityIndex:null,intelligenceScore:finite(entry?.intelligenceScore)?entry.intelligenceScore:null,productivityScore:finite(entry?.productivityScore)?entry.productivityScore:null};
      for(const key of ["coding","reasoning","agentic","knowledge","safety","multimodal"]){const v=entry?.dimensions?.intellect?.[key];m.abilityScores[key]=finite(v)?v:null;}
      for(const key of ["software","visual","agentWorkflow","dataAnalysis","deepResearch","contentCreation"]){const v=entry?.dimensions?.production?.[key];m.abilityScores[key]=finite(v)?v:null;}
      // Mirror modelMetrics: automatic matching keeps provider cost priority; manual comparison uses library prices.
      const providerCost=manualEntry?null:m.cost;
      const providerRead=finite(providerCost?.cache?.read)&&providerCost.cache.read>0?providerCost.cache.read:null;
      const libraryRead=finite(entry?.prices?.usd?.cacheRead)&&entry.prices.usd.cacheRead>0?entry.prices.usd.cacheRead:null;
      const free=m.type==="free"||m.free===true;
      m.price=free?0:providerRead??libraryRead;
      m.inputPrice=free?0:(finite(providerCost?.input)?providerCost.input:finite(entry?.prices?.usd?.input)?entry.prices.usd.input:null);
      m.outputPrice=free?0:(finite(providerCost?.output)?providerCost.output:finite(entry?.prices?.usd?.output)?entry.prices.usd.output:null);
      if(!entry){const ability=state.abilityScores[modelKeyOf(r,m)]||state.abilityScores[callLimitKeyOf(r,m)];m.libraryAbility=null;m.intelligence=ability&&finite(Number(ability.value))?Number(ability.value):null;m.abilitySource=ability?"manual":"";m.context=m.providerContext??null;m.releaseDate="";m.releasedAt=null;continue;}
      m.libraryAbility=finite(entry.abilityIndex)?entry.abilityIndex:null;
      const ability=state.abilityScores[modelKeyOf(r,m)]||state.abilityScores[callLimitKeyOf(r,m)];
      m.intelligence=ability&&finite(Number(ability.value))?Number(ability.value):m.libraryAbility;
      m.abilitySource=ability?"manual":"library";
      m.context=manualEntry?entry.context??m.providerContext:m.providerContext??entry.context;m.releaseDate=entry.releaseDate||"";m.releasedAt=Date.parse(entry.releaseDate||"")||null;
    }
  }
  function chooseRealModel(r,m,entry) {
    const key=realModelKey(r,m);
    state.actualModels=asMap(state.actualModels);
    for(const legacy of [r.key+"|"+m.id,r.providerId+"||"+m.id]){delete state.actualModels[legacy];state.dirtyKeys.actualModels.add(legacy);}
    if(entry) state.actualModels[key]={id:entry.id,name:entry.name,at:Date.now()}; else delete state.actualModels[key];
    state.dirtyKeys.actualModels.add(key); applyRealModelFeedback(); renderEndurance(); renderGroups(); if(previewState.scheme)renderRoutePreviewBody(); touchConfig();
  }
  function newestModelFirst(a,b) {
    const at=m=>Number(m.releasedAt)||Date.parse(m.releaseDate||"")||0;
    return at(b)-at(a)||String(a.id).localeCompare(String(b.id));
  }
  function realModelMenuLabel(m) {
    const name = String(m.name || "").trim() || String(m.id || "");
    const provider = String(m.providerName || m.providerId || "").trim();
    // 名称先读到；ID仅补充识别重名，存储和勾选仍使用模型ID。
    return [name, provider, m.id && m.id !== name ? m.id : ""].filter(Boolean).join(" · ");
  }
  function searchableModelMenu(anchor, candidates, select, reset, autoId, selected) {
    const current=selected || (state.data?.modelLibraryEntries||[]).find(m=>m.id===autoId);
    const seen=new Set();
    candidates=candidates.filter(m=>{if(!m?.id||seen.has(m.id))return false;seen.add(m.id);return true;});
    if(current&&!candidates.some(m=>m.id===autoId))candidates=candidates.concat(current);
    const items=candidates.map(m=>({label:realModelMenuLabel(m),on:m.id===autoId,pick:()=>select(m)}));
    if(reset)items.push({sep:true},{label:"恢复默认（自动匹配）",pick:reset});
    openMenu(anchor,items);
    const menu=$("#menu"), input=document.createElement("input"), results=document.createElement("div");
    menu.classList.add("real-model-picker");
    input.type="search"; input.placeholder="输入供应商、模型名"; input.setAttribute("aria-label",input.placeholder); input.className="model-search";
    menu.prepend(input);menu.append(results);
    input.addEventListener("input",()=>{
      for(const node of Array.from(menu.children)) if(node!==input && node!==results)node.hidden=!!input.value.trim();
      results.replaceChildren(); const q=input.value.trim().toLowerCase();if(!q)return;
      for(const m of (state.data?.modelLibraryEntries||[]).slice().sort(newestModelFirst).filter(m=>[m.id,m.canonicalModelId,m.name,m.providerId,m.providerName].join(" ").toLowerCase().includes(q))){
        const b=document.createElement("button");b.type="button";b.className="it";b.textContent=realModelMenuLabel(m);if(m.id===autoId){b.classList.add("on");b.title="当前勾选的真实模型";const tick=document.createElement("span");tick.className="tick";tick.textContent="✓";b.append(tick);}b.addEventListener("click",()=>{closeMenu();select(m);});results.append(b);
      }
      if(!results.children.length)results.textContent="没有匹配的模型";
      positionMenu(anchor,menu);
    });positionMenu(anchor,menu);input.focus();
  }
  $("#tbody").addEventListener("click",e=>{
    const anchor=e.target.closest("[data-real-model]");if(!anchor)return;e.stopPropagation();
    const [key]=parseModelDomKey(anchor.dataset.realModel);const r=(state.data?.rows||[]).find(r=>rowKeyOf(r,null)===key);if(!r)return;
    const m=findModelDom(r,anchor.dataset.realModel);if(!m)return;
    const { candidates, current } = realModelOptions(r,m);
    searchableModelMenu(anchor,candidates,entry=>chooseRealModel(r,m,entry),()=>chooseRealModel(r,m,null),current?.id,current);
  });
  function modelRow(r, m) {
    const cn = cnUnits();
    const per = shownPerUnit(r, m);
    const poor = m.type !== "free" && !(per > 0);
    const poorFlag = poor ? '<span class="warnflag" title="没有可用的实际用量或近似值，无法计算 tokens/1额度；请在供应商行选择近似值">数据不足</span>' : "";
    // 样本两列：优先宿主 perUnitSample（tokens/spend/from），回退行内 m.tokens/m.spend；
    // 非近似来源却没有样本时显示「—」，不拿换算率反推出数字冒充样本消耗。
    // inferred 的值来自基准模型样本 × 倍率，title 说明来历；from 记录样本出处。
    const samp = modelSampleOf(m);
    const sampFrom = samp && samp.from ? String(samp.from) : "";
    const sampTitle = (what) => {
      if (perUnitFinalSourceOf(m) === "inferred") {
        const f = m.perUnitFrom;
      return "按基准模型样本 × 倍率换算" + (f && f.id ? "（基准 " + f.id + "）" : "") + "；本格是样本" + what;
      }
      return "样本" + what + (sampFrom && sampFrom !== "self" ? "（来源 " + sampFrom + "）" : "");
    };
    const tokVal = samp && finite(samp.tokens) ? samp.tokens : null;
    const spendVal = samp && finite(samp.spend) ? samp.spend : null;
    const spend = spendVal != null ? '<span class="mono" title="' + esc(sampTitle("消耗额度")) + '">' + esc(fmtNumCell(spendVal, cn)) + "</span>"
      : m.type === "free" ? '<span class="mono" title="免费模型不消耗额度">0</span>'
      : '<span class="dim" title="没有可用的样本数据">—</span>';
    const tok = tokVal != null ? '<span class="perv"><span class="mono" title="' + esc(sampTitle("消耗 token")) + '">' + esc(fmtTok(tokVal, cn)) + "</span></span>"
      : m.type === "free" && finite(m.tokens) && m.tokens > 0 ? '<span class="perv"><span class="mono">' + esc(fmtTok(m.tokens, cn)) + "</span></span>"
      : '<span class="dim" title="没有可用的样本数据">—</span>';
    const { total } = modelWindows(r, m, cn);
    const freeTag = m.type === "free" ? '<span class="free-tag" title="免费模型，不消耗额度">免费</span>' : "";
    // 指纹页指定过实际模型的，模型行上留个记号，免得看到能力/价格对不上时莫名其妙。
    const actualTag = m.actual
      ? '<span class="actual-tag" title="' + esc("测试时指定的实际模型：" + (m.actual.name || m.actual.id) + "；能力与价格按它比对") + '">实际模型</span>'
      : "";
    return (
      '<div class="row mrow" data-mrow="' + esc(modelDomValue(r, m)) + '" role="row">' +
        '<div class="mname" role="rowheader"><div class="txt"><div class="nmrow">' +
          realModelChip(r, m) + freeTag + poorFlag +
        "</div></div></div>" +
        total + cellNum(modelExpiryCell(r, m), null, null, "l", " group-start", "expiry") +
        perColumn(r, m) + cellNum(abilityCell(r, m), null, null, "r", " group-start", "ability") +
        // 计费与额度这组从左到右：模型倍率、计费方式、调用限制、适用额度。
        // 倍率是纯数据，靠 CSS 让这一列居中；其它三列是可点的选择框。
        '<div class="num group-start" role="cell">' + rateCell(m) + "</div>" +
        '<div class="num" role="cell">' + typeChip(r, m) + "</div>" +
        '<div class="num" role="cell">' + callLimitChip(r, m) + "</div>" +
        '<div class="num" role="cell">' + scopeChip(r, m) + "</div>" +
        cellNum(tok, null, null, "r") + cellNum(spend, null, null, "r") +
      "</div>"
    );
  }

  // 模型行的「剩余额度」= 该模型按适用额度还能跑多少 token。
  function modelWindows(r, m, cn) {
    return { total: cellNum(modelEndurance(r, m), null, null, "r", " balance", "total") };
  }

  function confTitle(m) {
    const c = m.confidence;
    if (!c) return "样本不足";
    if (c.level === "good") return "数据充足（" + c.reqs + " 次请求）";
    return "目前只有 " + c.reqs + " 次请求，少于 " + c.min + " 次，估算误差较大";
  }
  function inferredTitle(m) {
    const f = m.perUnitFrom;
    const head = "按同行模型的倍率换算：同一份额度里「每单位 token × 倍率」接近常数。";
    if (!f || !(f.rate > 0)) return head + "这条模型没有实测数据，数字是估算值。";
    return head + "这里参照 " + f.id + "（×" + (+f.rate.toFixed(3)) + "，每单位 " + fmtTok(f.perUnit, cnUnits()) + " token）换算，不是实测值。";
  }

  // 把本地覆盖映射回行数据，供表格与预览共用。
  function rowExpiryOverride(r) {
    const cfg = state.expiryOverrides?.[accountOptionKey(r)];
    return cfg ? { cfg, key: accountOptionKey(r) } : null;
  }
  function refreshRowExpiry(r, soon) {
    const previous = r.expiryAuto;
    const autoLeft = soon ? (soon.expiringLeft == null ? soon.left : soon.expiringLeft) : (previous?.left ?? null);
    const autoAt = soon ? soon.at : (previous?.at ?? null);
    const autoEvents = soon
      ? concreteExpiryEvents(soon)
      : (Array.isArray(previous?.events) ? previous.events : concreteExpiryEvents(r));
    r.expiryAuto = { left: autoLeft, at: autoAt, events: autoEvents };
    const edit = rowExpiryOverride(r);
    const resolved = edit ? resolveExpiryOverride(edit.cfg) : null;
    if (resolved) {
      r.expiringLeft = r.totalLeft;
      r.expiringAt = resolved.at;
      r.expiringEvents = [];
      r.expiryOverride = { ...resolved, inherited: false };
    } else {
      r.expiringLeft = autoLeft;
      r.expiringAt = autoAt;
      r.expiringEvents = autoEvents;
      r.expiryOverride = null;
    }
    r.expiringRaw = r.expiringLeft;
  }
  function applyOverridesToRows() {
    applyRealModelFeedback();
    for (const r of (state.data?.rows || [])) {
      // 限时/专属额度暂时不在列表里时，配置只显示“已失效”，绝不删除：
      // 供应商或账户恢复后，完全相同的窗口 ID 要能直接重新生效。
      for (const m of r.models || []) {
        const type = optionOf(state.typeOverrides, r, m)?.type;
        if (type && type !== "auto") { m.type = type; m.typeOverride = type; }
        else { m.type = m.typeAuto || m.type; m.typeOverride = null; }
        const cfg = scopeOf(r, m);
        m.scope = cfg?.scope || "general";
        m.scopeWindows = Array.isArray(cfg?.windows) ? cfg.windows.slice() : null;
        const callCfg = callLimitOf(r, m);
        m.callLimit = callCfg === "chat" || callCfg?.limit === "chat" ? "chat" : "";
      }
      const qid = state.quotaPicks[r.key] || r.quotaAuto || r.quotaPick;
      const q = (r.quotas || []).find((x) => x.id === qid) || null;
      r.quotaPick = q?.id || null;
      r.totalLeft = q ? q.left : null;
      r.totalQuota = q ? q.total : null;
      r.totalUsed = q ? q.used : null;
      const soon = (r.quotas || []).filter((x) => x.scope !== "limited" && x.at != null && (x.expiringLeft == null ? x.left : x.expiringLeft) > 0)
        .sort((a, b) => (a.at - b.at) || ((a.id === qid ? 1 : 0) - (b.id === qid ? 1 : 0)))[0] || null;
      refreshRowExpiry(r, soon);
      applyManualPerUnit(r, Number(state.perUnitDefaults[r.key]));
      for (const m of r.models || []) recomputeScope(r, m);
    }
  }

  function renderEndurance() {
    const d = state.data;
    const tbody = $("#tbody");
    const empty = $("#empty");
    if (!d) {
      tbody.innerHTML = "";
      empty.hidden = false;
      empty.innerHTML = state.loading
        ? '<div class="empty-card"><span class="t">正在读取 magpie 的数据…</span></div>'
        : '<div class="empty-card"><span class="t">还没有数据</span><span class="d">插件正在读取 magpie 的请求记录，稍等片刻。</span></div>';
      return;
    }
    let html = "";
    let shown = 0;
    for (const r of d.rows) {
      let models = r.models;
      if (!models.length) continue;
      shown++;
      html += provRow(r);
      // 模型行按需生成：展开时再填，避免一次铺开几千个节点
      html += '<div class="mwrap" role="presentation" data-wrap="' + esc(r.key) + '"' + (state.open.has(r.key) ? "" : " hidden") + "></div>";
    }
    withScrollAnchor(() => {
      tbody.innerHTML = html;
      for (const key of state.open) fillWrap(key);
    });
    empty.hidden = shown > 0;
    if (!shown) {
      empty.innerHTML = '<div class="empty-card"><span class="t">还没有可估算的供应商</span>' +
        '<span class="d">在 magpie 的「用量 · 请求」里打开「请求存档」，并让请求正常经过 magpie。攒够几次请求后这里会自动出现。</span></div>';
    }
    const n = d.rows.reduce((s2, r) => s2 + r.models.length, 0);
    const at = state.at ? Date.parse(state.at) : NaN;
    let meta = "检查于 " + (fmtTime(state.checked || at) || "尚未获取");
    if (!state.ok) meta += " · 上次刷新失败";
    meta += " · " + d.rows.length + " 个账号 · " + n + " 个模型";
    const el = $("#meta");
    el.textContent = meta;
    el.title = state.error ? ("刷新失败：" + state.error) : (state.logFile ? ("日志：" + state.logFile) : "");
  }

  // 重新铺表格时保持视口位置：以当前第一行可见的供应商为锚点。
  // 否则展开/收起、20 秒轮询重绘都会把读者正在看的那一段顶走。
  function withScrollAnchor(mutate) {
    const tbody = $("#tbody");
    const scroller = tbody ? tbody.closest(".tbl") : null;
    if (!scroller) { mutate(); return; }
    const top = scroller.getBoundingClientRect().top;
    let anchorKey = null, anchorDy = 0;
    for (const row of $$("#tbody .prow")) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top + 1) { anchorKey = row.dataset.row; anchorDy = box.top - top; break; }
    }
    const keep = scroller.scrollTop;
    mutate();
    if (anchorKey) {
      const again = document.querySelector('#tbody .prow[data-row="' + CSS.escape(anchorKey) + '"]');
      if (again) {
        const delta = (again.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - anchorDy;
        if (Math.abs(delta) >= 0.5) scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        return;
      }
    }
    if (scroller.scrollTop !== keep) scroller.scrollTop = keep;
  }

  function findRow(key) {
    return (state.data ? state.data.rows : []).find((r) => r.key === key) || null;
  }
  function findRowByDomKey(value) {
    const key = parseModelDomKey(value)[0];
    return findRow(key) || null;
  }
  function findModel(row, mid) {
    return row ? row.models.find((m) => m.id === mid) || null : null;
  }

  // 填一个供应商的模型区（只在第一次展开时做）
  function fillWrap(key) {
    const wrap = document.querySelector('[data-wrap="' + CSS.escape(key) + '"]');
    const r = findRow(key);
    if (!wrap || !r || wrap.dataset.filled === "1") return wrap;
    let html = "";
    for (const m of r.models) html += modelRow(r, m);
    wrap.innerHTML = html;
    wrap.dataset.filled = "1";
    return wrap;
  }

  // 行点击：展开 / 收起。R7：展开一个就收起其他所有
  document.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest("[data-account-option],[data-real-model],[data-type],[data-scope],[data-calllimit],[data-quota],[data-perunit-pick],[data-expiry],[data-expiry-model],.menu")) return;
    const pr = t.closest(".prow");
    if (!pr) return;
    const key = pr.dataset.row;
    const open = !state.open.has(key);
    // 记下这一行在视口里的位置：展开/收起后补回同样的偏移，
    // 读者正在看的那一行就不会因为「别的行长了/缩了」而上下跳。
    const scroller = pr.closest(".tbl");
    const beforeTop = pr.getBoundingClientRect().top;
    // 收起别的行会让整张表变矮，浏览器在布局时就先把 scrollTop 夹回范围内；
    // 所以要提前记下滚动位置，否则补偿量会按夹紧后的 0 计算，行就跳了。
    const beforeScroll = scroller ? scroller.scrollTop : 0;
    if (open) {
      state.open.clear();
      state.open.add(key);
      store.set("open", Array.from(state.open));
      // 收起其他供应商的模型区
      for (const el of document.querySelectorAll(".mwrap")) {
        if (el.dataset.wrap !== key) el.hidden = true;
      }
      for (const other of document.querySelectorAll(".prow")) {
        if (other.dataset.row !== key && other.classList.contains("open")) {
          other.classList.remove("open");
          $(".p-toggle", other).setAttribute("aria-expanded", "false");
        }
      }
    } else {
      state.open.delete(key);
      store.set("open", Array.from(state.open));
    }
    pr.classList.toggle("open", open);
    $(".p-toggle", pr).setAttribute("aria-expanded", String(open));
    const w = open ? fillWrap(key) : document.querySelector('[data-wrap="' + CSS.escape(key) + '"]');
    if (w) w.hidden = !open;
    if (scroller) {
      const delta = pr.getBoundingClientRect().top - beforeTop;
      if (Math.abs(delta) >= 0.5) {
        const next = beforeScroll + delta;
        // 最前面几条已经没有上方空间可借，按用户要求可以不迁就。
        if (next >= 0 && next <= scroller.scrollHeight - scroller.clientHeight) scroller.scrollTop = next;
      }
    }
  });

  // 换一份额度 → 账号余额、最快过期和每个模型的续航全部重算。
  function applyQuota(r, qid) {
    const pick = qid ? (r.quotas || []).find((x) => x.id === qid) || null : null;
    r.quotaPick = pick ? pick.id : null;
    r.totalLeft = pick ? pick.left : null;
    r.totalQuota = pick ? pick.total : null;
    r.totalUsed = pick ? pick.used : null;
    // 账号行只报非专属额度；模型专属窗口留在对应模型行。
    const soon = (r.quotas || [])
      .filter((q) => q.scope !== "limited" && q.at != null && (q.expiringLeft == null ? q.left : q.expiringLeft) > 0)
      .sort((a, b) => (a.at - b.at) || ((a.id === pick?.id ? 1 : 0) - (b.id === pick?.id ? 1 : 0)))[0] || null;
    // 换额度后若当前候选没有任何事件，保留宿主给的事件，避免「最快过期」被清空。
    refreshRowExpiry(r, soon);
    for (const m of r.models || []) recomputeScope(r, m);
  }

  // 「额度反算修正」：200/200 没有方向，宿主按同账号的其它额度推断读法；
  // 推断错了就由用户按住这一条，把这条额度的已用/剩余反过来读。
  function setQuotaFlip(r, q, on) {
    const key = q.flipKey || (r.providerId + "|" + r.account + "|" + q.id);
    state.quotaFlips = asMap(state.quotaFlips);
    if (on) state.quotaFlips[key] = true;
    else delete state.quotaFlips[key];
    state.dirtyKeys.quotaFlips.add(key);
    // 本地立刻反转数字与到期金额，下一次宿主刷新按同一份配置重算。
    if (finite(q.left) && finite(q.used)) {
      const left = q.left; q.left = q.used; q.used = left;
      q.flipped = !q.flipped;
      const raw = q.ambiguousRatio;
      if (raw) {
        const tmp = raw.leftIfRemaining; raw.leftIfRemaining = raw.leftIfConsumed; raw.leftIfConsumed = tmp;
        const tu = raw.usedIfRemaining; raw.usedIfRemaining = raw.usedIfConsumed; raw.usedIfConsumed = tu;
      }
      for (const ev of r.expiringEvents || []) if (ev.quotaId === q.id) ev.amount = q.left;
      r.totalLeft = q.left;
      r.totalUsed = q.used;
      for (const m of r.models || []) recomputeScope(r, m);
      renderEndurance();
      touchConfig();
      toast(on ? "已按反向读数重算这条额度" : "已取消反向读数");
      return;
    }
    touchConfig();
    toast("已记录，刷新后生效");
  }

  function setQuota(r, qid) {
    if (qid) state.quotaPicks[r.key] = qid;
    else delete state.quotaPicks[r.key];
    state.dirtyKeys.quotaPicks.add(r.key);
    touchConfig();
    applyQuota(r, qid);
    renderEndurance();
    toast("总额度已切换");
  }

    // 局部重算只更新当前列；列移动时不再依赖 DOM 下标。
  function updateModelWindows(rowEl, r, model) {
    const previous = $('[data-metric="total"]', rowEl);
    if (previous) previous.outerHTML = modelWindows(r, model, cnUnits()).total;
  }

  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-quota]");
    if (!c) return;
    e.stopPropagation();
    const r = findRow(c.dataset.quota);
    if (!r || !(r.quotas || []).length) return;
    const cn = cnUnits();
    const items = r.quotas.map((q) => ({
      label: esc(q.name || "未命名额度") + "  " +
        (q.used != null && q.total != null ? fmtNum(q.used, cn) + " / " + fmtNum(q.total, cn) : fmtNum(q.left, cn)) +
        " " + esc(q.unit || r.unit),
      on: q.id === r.quotaPick,
      pick: () => setQuota(r, q.id),
    }));
    // 选中的正是 200/200 这类无方向等额比例时，在“恢复默认”上方给出反算入口。
    const picked = (r.quotas || []).find((x) => x.id === r.quotaPick) || null;
    if (picked && (picked.ratioAmbiguous || picked.flipAvailable)) {
      items.push({ sep: true });
      const active = !!(state.quotaFlips[picked.flipKey] || picked.flipActive);
      items.push({
        label: active ? "取消额度反向读数" : "额度反向读数",
        on: active,
        pick: () => setQuotaFlip(r, picked, !active),
      });
    }
    items.push({ sep: true });
    items.push({ label: "恢复默认", on: !state.quotaPicks[r.key], pick: () => setQuota(r, r.quotaAuto || null) });
    openMenu(c, items);
  });

  // ── 适用额度类型（R15）
  function setScope(r, m, scope, wins) {
    const key = modelKeyOf(r, m);
    if (scope == null) delete state.scopes[key];
    else state.scopes[key] = { scope, windows: wins == null ? null : wins.slice() };
    state.dirtyKeys.scopes.add(key);
    touchConfig();
    m.scope = scope;
    m.scopeWindows = wins == null ? null : wins.slice();
    recomputeScope(r, m);
    applyOverridesToRows(); renderEndurance();
    const sc = SCOPES.find((x) => x.id === scope);
    toast(scope == null ? "适用额度已恢复账号默认 / 自动" : "适用额度已改为" + (sc ? sc.name : scope));
  }

  // 按所选额度重算 quotaLeft 与剩余 token。
  // 模型自己的到期事件以宿主下发为准（宿主已按 scope 选好窗口）；
  // 只有用户改成限时 / 专属额度时才按所选窗口重算，选不中时回退宿主值。
  function recomputeScope(r, m) {
    if (!m.expiryBase) {
      const auto = m.expiryAuto && typeof m.expiryAuto === "object" ? m.expiryAuto : null;
      m.expiryBase = auto ? {
        left: auto.left ?? null,
        at: auto.at ?? null,
        events: Array.isArray(auto.events) ? auto.events.slice() : concreteExpiryEvents(m),
      } : {
        left: m.expiringLeft ?? null,
        at: m.expiringAt ?? null,
        events: concreteExpiryEvents(m),
      };
    }
    const pick = (r.quotas || []).find((x) => x.id === r.quotaPick) || null;
    let left = pick ? pick.left : null;
    let expLeft = m.expiryBase.left, expAt = m.expiryBase.at;
    let expEvents = m.expiryBase.events.slice();
    if (m.scope === "timed" || m.scope === "limited") {
      const pool = m.scope === "timed" ? (r.timedChoices || []) : (r.limitedChoices || []);
      const ids = m.scopeWindows;
      const use = Array.isArray(ids) ? pool.filter((c) => ids.includes(c.id)) : pool;
      left = use.length ? use.reduce((s, c) => s + (c.left || 0), 0) : null;
      const soon = use.filter((c) => c.at != null && (c.expiringLeft == null ? c.left : c.expiringLeft) > 0).sort((a, b) => a.at - b.at)[0] || null;
      const chosen = concreteExpiryEvents(soon || {});
      if (chosen.length) {
        expLeft = soon ? (soon.expiringLeft == null ? soon.left : soon.expiringLeft) : m.expiryBase.left;
        expAt = soon ? soon.at : m.expiryBase.at;
        expEvents = chosen;
      } else {
        expLeft = m.expiryBase.left;
        expAt = m.expiryBase.at;
        expEvents = m.expiryBase.events.slice();
      }
    }
    let override = null;
    const edit = expiryOverrideOf(r, m);
    if (edit && m.type !== "free" && m.scope !== "timed") {
      const resolved = resolveExpiryOverride(edit.cfg);
      if (resolved) {
        expLeft = left;
        expAt = resolved.at;
        expEvents = [];
        override = { ...resolved, inherited: edit.inherited };
      }
    }
    m.quotaLeft = left != null ? left : null;
    m.expiringLeft = expLeft;
    m.expiringAt = expAt;
    m.expiringEvents = expEvents;
    m.expiryOverride = override;
    m.expiringLabel = expEvents[0]?.labelRaw || null;
    // 显示用的每单位 token 与表格一致：固定值 → 样本 → 用户近似值 → 默认近似值。
    const per = shownPerUnit(r, m);
    // 极小余额乘每单位 token 可能不足 1，四舍五入会把可用续航抹成 0。
    // 余额正好是 0 时续航就是 0，不能和「算不出来」共用 null。
    const tk = (v) => {
      if (per == null || v == null || !Number.isFinite(v) || !(per > 0)) return null;
      if (v === 0) return 0;
      if (!(v > 0)) return null;
      const value = v * per;
      return Number.isFinite(value) ? Number(value.toPrecision(6)) : null;
    };
    m.totalTokens = tk(left);
    m.expiringTokens = tk(expLeft);
  }

  function scopeMenu(anchor, r, m) {
    openMenu(anchor, scopeItems(r, m));
  }

  // 限时 / 专属额度的多选清单：完全照供应商给的原文显示
  function liveAnchor(r, m) {
    return document.querySelector('[data-scope="' + CSS.escape(modelDomValue(r, m)) + '"]');
  }

  function windowMenu(anchor, r, m, pool) {
    const cfg = scopeOf(r, m);
    const picked = new Set(cfg && Array.isArray(cfg.windows) ? cfg.windows : pool.map((c) => c.id));
    const items = pool.map((c) => ({
      label: esc(c.name || "未命名额度") + "  " + esc(c.display || (fmtNum(c.left, cnUnits()) + " " + esc(c.unit || r.unit))) + (c.at ? "  ·  " + esc(fmtTime(c.at) || "") : ""),
      on: picked.has(c.id),
      pick: () => {
        if (picked.has(c.id)) picked.delete(c.id); else picked.add(c.id);
        setScope(r, m, cfg && cfg.scope || "timed", Array.from(picked));
        const live = liveAnchor(r, m) || anchor;
        if (live && live.isConnected) windowMenu(live, r, m, pool);
      },
    }));
    items.push({ sep: true });
    items.push({ label: "确认", on: false, pick: () => { const a2 = liveAnchor(r, m) || anchor; if (a2) openMenu(a2, scopeItems(r, m)); } });
    if (anchor && anchor.isConnected) openMenu(anchor, items);
  }
  function scopeItems(r, m) {
    const cfg = scopeOf(r, m);
    const items = SCOPES.map((x) => ({
      label: x.name,
      on: (!cfg && x.id === "general") || (cfg && cfg.scope) === x.id,
      disabled: (x.id === "timed" && !(r.timedChoices || []).length) || (x.id === "limited" && !(r.limitedChoices || []).length),
      pick: () => setScope(r, m, x.id, null),
    }));
    items.push({ sep: true });
    if (cfg && cfg.scope !== "general") {
      const pool = cfg.scope === "timed" ? (r.timedChoices || []) : (r.limitedChoices || []);
      if (pool.length) items.push({ label: "选择额度…", on: false, pick: () => windowMenu(liveAnchor(r, m), r, m, pool) });
    }
    items.push({ label: "恢复账号默认 / 自动", on: !state.scopes[modelKeyOf(r, m)], pick: () => setScope(r, m, null, null) });
    return items;
  }

  document.addEventListener("click", (e) => {
    const cl = e.target.closest("[data-calllimit]");
    if (!cl) return;
    e.stopPropagation();
    const r = findRowByDomKey(cl.dataset.calllimit);
    const m = r && findModelDom(r, cl.dataset.calllimit);
    if (!r || !m) return;
    callLimitMenu(cl, r, m);
  });

  document.addEventListener("click", (e) => {
    const sc = e.target.closest("[data-scope]");
    if (!sc) return;
    e.stopPropagation();
    const r = findRowByDomKey(sc.dataset.scope);
    const m = r && findModelDom(r, sc.dataset.scope);
    if (!r || !m) return;
    scopeMenu(sc, r, m);
  });

  // 计费方式：修改立即作用于数据、免费标和整个展开区。
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-ability]");
    if (!chip) return;
    e.stopPropagation();
    const r = findRowByDomKey(chip.dataset.ability);
    const m = r && findModelDom(r, chip.dataset.ability);
    if (!r || !m) return;
    abilityMenu(chip, r, m);
  });

  document.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-type]");
    if (!chip) return;
    e.stopPropagation();
    const r = findRowByDomKey(chip.dataset.type);
    const m = r && findModelDom(r, chip.dataset.type);
    if (!r || !m) return;
    const pick = (t) => {
      const k = modelKeyOf(r, m);
      state.typeOverrides = asMap(state.typeOverrides);
      if (!t) delete state.typeOverrides[k];
      else state.typeOverrides[k] = { type: t };
      state.dirtyKeys.typeOverrides.add(k);
      m.type = t || m.typeAuto;
      m.typeOverride = t || null;
      touchConfig();
      // 计费方式同时影响免费标、每单位 token 和续航，必须整块重画。
      applyOverridesToRows(); renderEndurance();
      const perUnitCell = document.querySelector('.prow[data-row="' + CSS.escape(r.key) + '"] [data-metric="perUnit"]');
      if (perUnitCell) perUnitCell.outerHTML = cellNum(perUnitControl(r) || null, null, null, "l", " group-start", "perUnit");
      toast(t ? "计费方式已改为" + typeName(t) : "计费方式已恢复默认");
    };
    const items = TYPE_ORDER.map((t) => ({ label: typeName(t) + (t === m.typeAuto ? "（自动）" : ""), on: m.type === t, pick: () => pick(t) }));
    items.push({ sep: true });
    items.push({ label: "恢复默认", on: !m.typeOverride, pick: () => pick(null) });
    openMenu(chip, items);
  });

  // 账号级近似换算率：UI 立即派生 default/rate，不等宿主刷新。
  // 优先级：样本（含倍率折算与 IR 记录）＞ 手选近似值。不再有 token 单位固定 1:1。
  function applyManualPerUnit(r, baseline) {
    if (!finite(baseline) || baseline <= 0) return;
    for (const m of r.models || []) {
      if (m.type === "free") continue;
      if (samplePerUnit(m)) continue;
      const per = finite(m.rate) && m.rate > 0 ? baseline / m.rate : baseline;
      if (!finite(per) || per <= 0) continue;
      m.perUnit = per;
      m.perUnitMix = per;
      m.perUnitMixFactor = 1;
      m.perUnitSource = "manual";
      m.perUnitFinalSource = "manual";
      m.perUnitManual = baseline;
      m.perUnitFrom = null;
      recomputeScope(r, m);
    }
  }

  function choosePerUnit(key, value) {
    const n = Number(value);
    const r = findRow(key);
    if (!r || !finite(n) || n <= 0) { toast("请输入大于 0 的近似值"); return false; }
    state.perUnitDefaults = asMap(state.perUnitDefaults);
    state.perUnitDefaults[r.key] = n;
    state.dirtyKeys.perUnitDefaults.add(r.key);
    store.set("perUnitDefaults", state.perUnitDefaults);
    applyManualPerUnit(r, n);
    touchConfig();
    renderEndurance();
    toast("近似值已设为 ≈ " + fmtTok(n, cnUnits()) + " token / 额度");
    return true;
  }
  document.addEventListener("click", (e) => {
    const picker = e.target.closest("[data-perunit-pick]");
    if (!picker) return;
    e.stopPropagation();
    const r = findRow(picker.dataset.perunitPick);
    if (!r) return;
    const cur = Number(state.perUnitDefaults[r.key]);
    const items = PER_UNIT_CHOICES.map((choice) => ({
      label: "≈ " + choice.label + " token / 额度（" + choice.hint + "）",
      on: finite(cur) && cur === choice.value,
      pick: () => choosePerUnit(r.key, choice.value),
    }));
    items.push({ sep: true });
    items.push({ custom: true, placeholder: "自定义 token 数", pick: (v) => choosePerUnit(r.key, v) });
    openMenu(picker, items);
  });

  // 最快过期：账号行设置对下面所有模型生效，模型行只覆盖自己。
  function expiryOverrideText(cfg, nowMs = Date.now()) {
    const value = normalizeExpiryOverride(cfg);
    if (!value) return "";
    const resolved = resolveExpiryOverride(value, nowMs);
    if (!resolved) return "";
    if (value.unit === "at") return "设定时间过期（" + (fmtTime(value.at, nowMs) || "所选时间") + " 到期，之后清除设置）";
    if (value.unit === "reset") return "设定时间重置（每 " + value.hours + " 小时，下次 " + (fmtTime(resolved.at, nowMs) || "所选时间") + "）";
    return "固定时间重置（" + (EXPIRY_FIXED_LABELS[value.unit] || expiryUnitLabel(value)) + "）";
  }
  function setExpiryOverride(r, m, cfg) {
    const key = m ? modelKeyOf(r, m) : accountOptionKey(r);
    state.expiryOverrides = asMap(state.expiryOverrides);
    let normalized = null;
    if (cfg != null) {
      normalized = normalizeExpiryOverride(cfg);
      if (!normalized || !resolveExpiryOverride(normalized)) {
        toast("最快过期设置无效或时间已过，请重新选择", "bad");
        return false;
      }
      state.expiryOverrides[key] = normalized;
    } else {
      delete state.expiryOverrides[key];
    }
    state.dirtyKeys.expiryOverrides.add(key);
    if (!m && cfg == null) {
      state.expirePicks = asMap(state.expirePicks);
      delete state.expirePicks[r.key];
      store.set("expirePicks", state.expirePicks);
    }
    touchConfig();
    applyOverridesToRows();
    renderEndurance();
    toast(cfg == null
      ? (m ? "已恢复账号的最快过期设置" : "已恢复自动识别的最快过期")
      : "最快过期已设为" + expiryOverrideText(normalized) + (m ? "（仅此模型）" : "（本账号所有模型）"));
    return true;
  }
  function expiryMainLabel(mode, own) {
    if (mode === "at") return "设定时间过期" + (own?.unit === "at" ? "（当前：" + (fmtTime(own.at) || "已设定") + "）" : "");
    if (mode === "reset") return "设定时间重置" + (own?.unit === "reset" ? "（当前：每 " + own.hours + " 小时）" : "");
    if (mode === "fixed") return "固定时间重置" + (own && EXPIRY_FIXED_UNITS.includes(own.unit) ? "（当前：" + (EXPIRY_FIXED_LABELS[own.unit] || "") + "）" : "");
    return "固定时间重置";
  }
  function expirySettingItems(r, m, btn, opts = {}) {
    const ownKey = m ? modelKeyOf(r, m) : accountOptionKey(r);
    const ownRaw = state.expiryOverrides?.[ownKey] || null;
    const own = normalizeExpiryOverride(ownRaw);
    const activeOwn = own && resolveExpiryOverride(own) ? own : null;
    const accountRaw = m ? normalizeExpiryOverride(state.expiryOverrides?.[accountOptionKey(r)] || null) : null;
    const account = accountRaw && resolveExpiryOverride(accountRaw) ? accountRaw : null;
    const items = [];
    if (m && m.scope === "timed") {
      items.push({ label: "当前适用额度为限时额度，按额度自带的到期时间计算", disabled: true });
      if (ownRaw) items.push({ sep: true }, { label: "清除此模型的手动设置", pick: () => setExpiryOverride(r, m, null) });
      return items;
    }
    if (opts.mode === "fixed") {
      items.push({ label: "固定时间重置 · 选择周期", disabled: true });
      for (const unit of EXPIRY_FIXED_UNITS) {
        items.push({
          label: EXPIRY_FIXED_LABELS[unit],
          on: activeOwn?.unit === unit,
          pick: () => { setExpiryOverride(r, m, createExpiryOverride(unit, null)); },
        });
      }
      items.push({ sep: true }, { label: "返回", pick: () => openExpiryMenu(btn, r, m) });
      return items;
    }
    if (opts.mode === "at") {
      const now = Date.now();
      const current = activeOwn?.unit === "at" ? activeOwn : null;
      items.push({ form: {
        title: "设定时间过期",
        hint: "日期必填；时间不填默认当天 23:59:59。到这个时间就算到期，过期后自动清除本次设置。",
        fields: [
          { name: "date", type: "date", label: "过期日期", value: current ? expiryDateValue(current.at) : "", min: expiryDateValue(now), required: true },
          { name: "time", type: "time", label: "过期时间（可不填）", value: current ? expiryTimeValue(current.at) : "", step: 1 },
        ],
        okLabel: "保存",
        pick: (v) => {
          if (!v.date) return "请选择过期日期";
          const at = expiryLocalTime(v.date, v.time, true);
          if (!Number.isFinite(at)) return "日期或时间格式不正确";
          if (!(at > Date.now())) return "过期时间必须晚于当前时间";
          const cfg = createExpiryOverride("at", at, Date.now());
          if (!cfg) return "过期时间设置无效";
          return setExpiryOverride(r, m, cfg) ? true : "设置失败";
        },
        onBack: () => openExpiryMenu(btn, r, m),
      } });
      return items;
    }
    if (opts.mode === "reset") {
      const old = activeOwn?.unit === "reset" ? activeOwn : null;
      const resolved = old ? resolveExpiryOverride(old) : null;
      const hours = old ? old.hours : "";
      items.push({ form: {
        title: "设定时间重置",
        hint: "填写重置间隔（小时）和下次重置时间。下次重置必须晚于现在，且不能超过当前时间 + 所填小时数。到点后按该小时数循环，例如每 24 小时。",
        fields: [
          { name: "hours", type: "number", label: "重置间隔（小时）", value: hours, min: 0.01, max: 876000, step: 0.01, placeholder: "例如 24", required: true },
          { name: "date", type: "date", label: "下次重置日期", value: resolved ? expiryDateValue(resolved.at) : "", required: true },
          { name: "time", type: "time", label: "下次重置时间", value: resolved ? expiryTimeValue(resolved.at) : "", step: 1 },
        ],
        okLabel: "保存",
        pick: (v) => {
          const h = Number(v.hours);
          if (!Number.isFinite(h) || h <= 0 || h > 876000) return "小时数需大于 0，最多 876000";
          if (!v.date) return "请选择下次重置日期";
          const at = expiryLocalTime(v.date, v.time, true);
          if (!Number.isFinite(at)) return "日期或时间格式不正确";
          const now = Date.now();
          if (!(at > now)) return "下次重置时间必须晚于当前时间";
          if (at > now + h * EXPIRY_HOUR) return "下次重置时间不能超过当前时间 + " + h + " 小时";
          const cfg = createExpiryOverride("reset", { hours: h, at }, now);
          if (!cfg) return "重置时间设置无效";
          return setExpiryOverride(r, m, cfg) ? true : "设置失败";
        },
        onBack: () => openExpiryMenu(btn, r, m),
      } });
      return items;
    }
    const mode = expiryModeOf(activeOwn);
    // 主菜单先给三种手动设置，恢复默认紧随其后；自动识别候选放到分隔线后。
    items.push({ label: expiryMainLabel("at", activeOwn), on: mode === "at", pick: () => openExpiryMenu(btn, r, m, { mode: "at" }) });
    items.push({ label: expiryMainLabel("fixed", activeOwn), on: mode === "fixed", pick: () => openExpiryMenu(btn, r, m, { mode: "fixed" }) });
    items.push({ label: expiryMainLabel("reset", activeOwn), on: mode === "reset", pick: () => openExpiryMenu(btn, r, m, { mode: "reset" }) });
    items.push({ sep: true }, { label: "恢复默认", pick: () => setExpiryOverride(r, m, null) });
    if (m && account) items.push({ sep: true }, { label: "继承账号设置：" + expiryUnitLabel(account), disabled: true });
    if (!m) {
      const cands = expiryCandidates(r);
      if (!activeOwn && cands.length > 1) {
        const picked = state.expirePicks[r.key];
        items.push({ sep: true }, { label: "自动识别（选择候选额度）", disabled: true });
        for (const q of cands) {
          const fe = fmtExpiry(q.at);
          const amount = q.expiringLeft == null ? q.left : q.expiringLeft;
          const unit = q.unit || r.unit || "";
          items.push({
            label: "自动 · " + (q.name || "未命名额度") + "  " + fmtNum(amount, cnUnits()) + (unit ? " " + unit : "") + "  ·  " + (fe ? fe.text : ""),
            on: q.id === (picked || cands[0].id),
            pick: () => {
              state.expirePicks = asMap(state.expirePicks);
              state.expirePicks[r.key] = q.id;
              store.set("expirePicks", state.expirePicks);
              renderEndurance();
              toast("最快过期已切换");
            },
          });
        }
      }
    }
    return items;
  }
  function openExpiryMenu(btn, r, m, opts = {}) {
    const items = expirySettingItems(r, m, btn, opts);
    if (items.length) openMenu(btn, items);
  }
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-expiry]");
    if (!btn) return;
    e.stopPropagation();
    const r = findRow(btn.dataset.expiry);
    if (r) openExpiryMenu(btn, r, null);
  });
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-expiry-model]");
    if (!btn) return;
    e.stopPropagation();
    const r = findRowByDomKey(btn.dataset.expiryModel);
    const m = r ? findModelDom(r, btn.dataset.expiryModel) : null;
    if (r && m) openExpiryMenu(btn, r, m);
  });

  // 页面点出来的动作（写压缩规则、识别图片…）先记成本地「进行中」。
  // 宿主的 jobs.js 可能还没写上这一项，直接整份替换会把本地状态冲掉，
  // 页面就永远收不到结果：按钮一直转、提示一直停在「正在取消」。
  const pendingJobs = new Map();     // kind → { token, at }
  // 超时放弃的任务：记下它的 token，之后宿主再写回旧 token 的结果也不提示，
  // 免得用户看到的是上一次动作的结论。新一次动作 token 更大，照常处理。
  const abandonedJobs = new Map();   // kind → token
  const PENDING_MS = 25000;
  function markPending(kind, token) { pendingJobs.set(kind, { token, at: Date.now() }); }
  let jobsRead = null;
  // 改名完成后立即保留该组已保存的能力来源；随后 pullData 以宿主回传为准。
  function applyGroupRename(renamed) {
    if (!renamed?.group || !isIRGroupId(renamed.group.id)) return;
    const from = renamed.from, to = renamed.group.id;
    const previous = state.data?.currentGroups?.find(g => g.id === to) || state.data?.currentGroups?.find(g => g.id === from);
    const maps = state.data?.routingData?.groupAbilitySources;
    const source = renamed.group.abilitySource ?? previous?.abilitySource ?? maps?.["group/" + to] ?? maps?.["group/" + from];
    const group = source === undefined ? renamed.group : { ...renamed.group, abilitySource: source };
    state.data = { ...state.data, currentGroups: [...(state.data?.currentGroups || []).filter(g => g.id !== from && g.id !== to), group] };
    if (from !== to && maps) {
      const next = { ...maps };
      delete next["group/" + from];
      if (source !== undefined) next["group/" + to] = source;
      state.data.routingData = { ...state.data.routingData, groupAbilitySources: next };
    }
    if (groupSettingsOpen.has(from)) { groupSettingsOpen.delete(from); groupSettingsOpen.add(to); }
  }
  function readJobsSnapshot() {
    if (!jobsRead) jobsRead = inject("jobs.js?_=" + Date.now(), "ir-jobs")
      .then(() => ({ ...(window.__IR_JOBS__ || {}) })).finally(() => { jobsRead = null; });
    return jobsRead;
  }
  async function loadJobs() {
    try {
      const host = await readJobsSnapshot();
      delete host.probe;
      try{
        await inject("library-progress.js?_="+Date.now(),"ir-library-progress");
        const job=window.__IR_LIBRARY_PROGRESS__;
        const show=job&&(Number(job.token)===Number(state.options.irLibraryRefreshAt) || job.automatic&&!(pendingJobs.has("library")));
        // 进度脚本不一定是更新的那一份：只在新于 jobs.js 时才采用。
        if(show && newerLibraryDisplayJob(job,host.library)===job)host.library=job;
      }catch{}
      const merged = { ...host };
      // 取消后先保住本地的 cancelled，别让尚未处理取消的旧 downloading 闪回。
      const localCancel=state.jobs?.library;
      if(localCancel?.phase==="cancelled" && Number(localCancel.cancelAt||0) &&
          Number(merged.library?.token||0)<=Number(localCancel.token||0) &&
          Number(state.options.irLibraryRefreshAt||0)<=Number(localCancel.token||0) &&
          merged.library?.phase!=="ready") merged.library=localCancel;
      // 放弃过的旧任务：宿主后来补写的旧结果直接忽略，不再混进本轮提示。
      for (const [kind, token] of abandonedJobs) {
        const h = merged[kind];
        if (h && Number(h.token || 0) <= Number(token)) delete merged[kind];
        const previous = state.jobs?.[kind];
        if (kind === "library" && Number(previous?.token) === Number(token) && previous.phase === "cancelled") merged[kind] = previous;
        if (kind === "fingerprint" && Number(previous?.token) === Number(token) && ["error", "timeout"].includes(previous.phase)) merged[kind] = previous;
      }
      for (const [kind, p] of pendingJobs) {
        const h = merged[kind];
        const sameToken = h && Number(h.token) === Number(p.token);
        const terminal = sameToken && (h.phase === "done" || h.phase === "error" || h.phase === "cancelled" || kind === "library" && h.phase === "ready" || kind === "bridge" && ["connected", "disconnected"].includes(h.phase));
        // 指纹测试要先等宿主替换完成（宿主里是 35 秒保护，还会写心跳；页面另外有 60 秒兜底）。
        const expired = kind === "fingerprint" ? Date.now() - p.at > Math.max(PENDING_MS, 60000) : Date.now() - p.at > PENDING_MS;
        if (terminal) { pendingJobs.delete(kind); continue; }
        // 只有 jobs.js 对本 token 的新鲜后台心跳才算已接单；本地 running
        // 或 previous 回填的状态不能证明进程存活，也不能无限挡住启动超时。
        const backend = host[kind];
        const backendBeat = Number(backend?.beat || 0);
        const beatAge = Date.now() - backendBeat;
        if (kind === "fingerprint" && Number(backend?.token) === Number(p.token) &&
            backend.phase === "running" && !backend.local && Number.isFinite(backendBeat) &&
            backendBeat > 0 && beatAge >= 0 && beatAge <= 15000) {
          pendingJobs.delete(kind);
          continue;
        }
        if (expired) {
          pendingJobs.delete(kind);
          abandonedJobs.set(kind, p.token);
          // 宿主没回话（可能刚被 magpie 重启、或这次动作没被读到）：给出明确结论，
          // 不再让按钮和提示永远停在「进行中」。
          merged[kind] = { phase: kind === "bridge" ? "error" : "timeout", connected: false, token: p.token, error: "插件后台没有回应这次操作，可能刚重启过；再点一次就会重试" };
          continue;
        }
        merged[kind] = { ...(h || {}), phase: kind === "bridge" ? "testing" : "running", token: p.token, local: true };
      }
      state.jobs = merged;
      applyConfirmedGroupDeletes();
    } catch {}
    return state.jobs;
  }
  // 主动拉一次最新数据（版本号变了才真的重载）。
  async function pullData() {
    for (let i = 0; i < 6; i++) {
      try {
        const v = await loadVersion();
        applyVersion(v);
        if (v.hash && v.hash !== state.version) {
          state.version = v.hash;
          await loadData(true);
          if (applyData()) renderAll();
          return true;
        }
      } catch { /* 拉不到就再试；这是一次显式拉取，不启动后台轮询 */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }
  let jobPollTimer = 0;
  // 每个任务按 token + phase 只弹一次结果提示。以前用一个字符串互相覆盖，
  // 压缩规则和图片识别几乎同时结束时会来回冲掉标记、重复弹窗。
  const seenNotices = new Set();
  function seenNotice(key) {
    if (seenNotices.has(key)) return true;
    seenNotices.add(key);
    return false;
  }
  // 页面启动时先把「已经结束的旧任务」标记成已读：否则第一次 pollJobs 会把
  // 上一次压缩规则写入、模型库更新之类的旧结果当成刚发生，弹在指纹测试旁边。
  // 仍在 running 的任务不标记，等它真的结束再提示。
  function primeSeenNotices() {
    const j = state.jobs || {};
    const add = (key) => { if (key) seenNotices.add(key); };
    const g = j.groups;
    if (g && (g.phase === "done" || g.phase === "error")) add("g" + g.token);
    const l = j.library;
    if (l && ["done","ready","error","cancelled"].includes(l.phase) && !libraryJobWillRetry(l)) add(libraryNoticeKey(l));
    const ge = j.groupsEdit;
    if (ge && (ge.phase === "done" || ge.phase === "error")) add("ge" + (ge.token || 0) + (ge.phase || ""));
    const f = j.fingerprint;
    if (f && ["done", "error", "cancelled"].includes(f.phase)) add("f" + (f.token || 0) + (f.phase || ""));
    const fb = j.fpbank;
    if (fb && (fb.phase === "done" || fb.phase === "error")) add("fb" + (fb.token || 0) + (fb.phase || ""));
    const cp = j.compress;
    if (cp && ["done", "error", "timeout"].includes(cp.phase)) add("cp" + (cp.token || 0) + (cp.phase || ""));
    const fa = j.fingerprints;
    if (fa && fa.phase === "done") add("fa" + (fa.updatedAt || 0));
  }
  // 长任务卡住时页面自救：宿主被 magpie 重启后可能压根没再起来（页面只读静态
  // 文件、没人叫它就不跑）。页面写一个 irResumeAt 选项，magpie 因此启动宿主，
  // 新宿主的 boot 会从运行文件接着跑。任务在跑时宿主每 5 秒写一次心跳，
  // 所以只有「确实很久没动静」才催，而且最多催 6 次。
  const RESUME_AFTER_MS = 15000;
  const nudgeCounts = new Map();
  let lastNudgeAt = 0;
  function maybeResumeStaleJobs() {
    const now = Date.now();
    let stale = 0;
    // 指纹由独立后台维护；前端只读进度，不自动写选项唤醒或重发。
    for (const kind of ["fpbank"]) {
      const j = state.jobs?.[kind];
      if (!j || j.phase !== "running") { nudgeCounts.delete(kind); continue; }
      const beat = Number(j.beat || j.updatedAt || 0);
      if (beat && now - beat <= RESUME_AFTER_MS) { nudgeCounts.delete(kind); continue; }
      const key = kind + ":" + (j.token || 0);
      const n = nudgeCounts.get(key) || 0;
      if (n >= 6) {
        // 催了 6 次都没人应答：给个明确结论，别让按钮一直转。丢掉这个任务，
        // 宿主之后补写的旧结果也不会再混进提示（abandonedJobs 那套机制）。
        nudgeCounts.delete(key);
        abandonedJobs.set(kind, Number(j.token) || 0);
        const next = { ...state.jobs };
        delete next[kind];
        state.jobs = next;
        if (kind === "fingerprint") state.fpBusy = false;
        toast(kind === "fingerprint"
          ? "测试没有等到插件后台的回应（magpie 可能没有重新启动插件后台）。做一次其它操作，再点一次「开始测试」即可。"
          : "参考数据更新没有等到插件后台的回应。再点一次「更新参考数据」即可。", "bad");
        continue;
      }
      nudgeCounts.set(key, n + 1);
      stale++;
    }
    if (!stale || now - lastNudgeAt < RESUME_AFTER_MS) return;
    lastNudgeAt = now;
    // 只加一个时间戳：宿主看到它就把没跑完的任务接着跑，不动任何设置。
    state.options = { ...state.options, irResumeAt: now };
    void flushSave(false);
  }

  let fpCatalogSeenAt = 0;
  async function pollJobs() {
    clearTimeout(jobPollTimer);
    const before = JSON.stringify(state.jobs || {});
    const settingsBefore = JSON.stringify([state.jobs?.compress || null, state.jobs?.library || null, state.jobs?.bridge || null]);
    await loadJobs();
    maybeResumeStaleJobs();
    const after = JSON.stringify(state.jobs || {});
    if (before !== after) {
      // 设置页只关心压缩、模型库和本机桥接任务；指纹在后台跑时不必每 700ms
      // 重画整页（会打断用户正在勾选的压缩模型列表）。
      if (state.tab === "settings" && settingsBefore !== JSON.stringify([state.jobs?.compress || null, state.jobs?.library || null, state.jobs?.bridge || null])) renderSettings();
      if (state.tab === "fingerprint" && Number(state.jobs?.fpCatalog?.at || 0) !== fpCatalogSeenAt) { fpCatalogSeenAt = Number(state.jobs?.fpCatalog?.at || 0); renderFingerprint(); }
      const g = state.jobs?.groups;
      if (g && g.phase === "done" && !seenNotice("g" + g.token)) { toast("路由组已保存"); }
      if (g && g.phase === "error" && !seenNotice("g" + g.token)) { toast(g.error || "路由组保存失败"); }
      const l = state.jobs?.library, lt = libraryNoticeKey(l);
      if (l && ["done","ready"].includes(l.phase) && !seenNotice(lt)) {
        toast("模型库已更新" + (l.count ? "（" + l.count + " 个模型，" + libraryCountChange(l) + "）" : ""));
        state.data={...state.data,modelLibrary:libraryDisplayMeta(state.data?.modelLibrary,l)};
        if(state.tab==="settings")renderSettings();
        await pullData();
        if(state.tab==="settings")renderSettings();
      }
      if (l && l.phase === "error") {
        const retry = libraryJobWillRetry(l);
        if (retry) {
          if (!seenNotice(lt + ":retry")) toast("模型库下载波动，正在自动重试（第 " + Math.min(Number(l.maxAttempts) || 0, (Number(l.attempt) || 0) + 1) + " / " + (Number(l.maxAttempts) || 0) + " 次）…");
        } else if (!seenNotice(lt)) {
          toast("模型库更新失败：" + (l.error || "未知错误"), "bad");
        }
      }
      const ge = state.jobs?.groupsEdit, get = "ge" + (ge?.token || 0) + (ge?.phase || "");
      if (ge && ge.phase === "done" && !seenNotice(get)) {
        const created=ge.createdGroup;
        const renamed=ge.renamedGroup;
        const applyRename=()=>{if(!renamed?.group||!isIRGroupId(renamed.group.id))return;
          applyGroupRename(renamed);
        };
        applyRename();
        const deleted=(ge.deletedIds||[]).filter(isIRGroupId);
        const removeDeleted=()=>{
          if(!deleted.length)return;
          state.data={...state.data,currentGroups:(state.data?.currentGroups||[]).filter(g=>!deleted.includes(g.id)),previewGroups:(state.data?.previewGroups||[]).filter(g=>!deleted.includes(g.id))};
          for(const key of ["groupModelSelections","groupModelOwnership","groupModelFilters","groupModelProviders","groupModelSelectAll"]){
            state.data[key]={...(state.data[key]||{})};for(const id of deleted)delete state.data[key][id];
          }
          for(const id of deleted){groupSettingDrafts.delete(id);groupModelDrafts.delete(id);groupProviderDrafts.delete(id);groupFilterDrafts.delete(id);groupMemberRefsDrafts.delete(id);if(typeof groupSelectAllDrafts!=="undefined")groupSelectAllDrafts.delete(id);}
        };
        removeDeleted();
        if(created && isManagedGroup(created)){
          state.data={...state.data,currentGroups:[...(state.data?.currentGroups||[]).filter(g=>g.id!==created.id),created]};
          if(ge.createdModelFilters)state.data.groupModelFilters={...(state.data.groupModelFilters||{}),[created.id]:ge.createdModelFilters};
          state.groupView="plans";
        }
        toast(deleted.length?"已删除 "+deleted.length+" 个路由组":created?"已新建路由组「"+created.id+"」":"已更新 " + (ge.count || 0) + " 个路由组", "good");
        if (state.tab === "groups") renderGroups();
        for(const id of state.options.irGroupEdit?.ids||[]){groupSettingDrafts.delete(id);groupModelDrafts.delete(id);groupProviderDrafts.delete(id);groupFilterDrafts.delete(id);groupMemberRefsDrafts.delete(id);if(typeof groupSelectAllDrafts!=="undefined")groupSelectAllDrafts.delete(id);}
        await pullData();
        applyRename();
        removeDeleted();
        // An unread older data hash must not erase a group whose write is already confirmed.
        if(created && isManagedGroup(created) && !(state.data?.currentGroups||[]).some(g=>g.id===created.id)){
          state.data={...state.data,currentGroups:[...(state.data?.currentGroups||[]),created]};
        }
        if(created && ge.createdModelFilters && !state.data?.groupModelFilters?.[created.id])state.data={...state.data,groupModelFilters:{...(state.data?.groupModelFilters||{}),[created.id]:ge.createdModelFilters}};
        state.batchEdit = {};
        state.groupSelected = new Set();
        if (state.tab === "groups") renderGroups();
      }
      if (ge && ["error","timeout"].includes(ge.phase) && !seenNotice(get)) {
        toast(ge.error || "路由组操作失败", "bad");
        if (state.tab === "groups") renderGroups();
      }
      // 指纹测试：跑的时候更新进度，结束就读回历史记录。
      const f = state.jobs?.fingerprint, ft = "f" + (f?.token || 0) + (f?.phase || "");
      if (f && f.phase === "done" && !seenNotice(ft)) {
        state.fpBusy = false;
        fpState.cancelling = false;
        toast("测试完成：" + fpDecisionName(f.decision), ["unscorable", "not_model", "unknown"].includes(f.decision) ? "bad" : "good");
        fpState.open = null;
        void loadFingerprints().then(() => { if (state.tab === "fingerprint") renderFingerprint(); });
      }
      if (f && ["error", "timeout"].includes(f.phase) && !seenNotice(ft)) {
        state.fpBusy = false;
        fpState.cancelling = false;
        toast("测试失败：" + (f.error || "未知错误"), "bad");
        void loadFingerprints().then(() => { if (state.tab === "fingerprint") renderFingerprint(); });
      }
      if (f && f.phase === "cancelled" && !seenNotice(ft)) {
        state.fpBusy = false;
        fpState.cancelling = false;
        toast("已取消测试");
        if (state.tab === "fingerprint") renderFingerprint();
      }
      if (f && f.phase === "running" && state.tab === "fingerprint") {
        // 逐条样本事件：完成数与每条样本状态立即重画；纯心跳不改变数字，不必重画。
        renderFingerprint();
      }
      // 参考库更新是真正的下载请求，进度和结果都要说清。
      const fb = state.jobs?.fpbank, fbt = "fb" + (fb?.token || 0) + (fb?.phase || "");
      if (fb && fb.phase === "done" && !seenNotice(fbt)) {
        const when = fmtTime(fb.builtAt) || "";
        toast(fb.changed ? "参考数据已更新" + (when ? "（" + when + "）" : "") : "参考数据已是最新" + (when ? "（" + when + "）" : ""), "good");
        if (state.tab === "fingerprint") renderFingerprint();
        void refresh(true);
      }
      if (fb && fb.phase === "error" && !seenNotice(fbt)) {
        toast("参考数据更新失败：" + (fb.error || "未知错误"), "bad");
        if (state.tab === "fingerprint") renderFingerprint();
      }
      if (fb && fb.phase === "running" && state.tab === "fingerprint") renderFingerprint();
      const cp = state.jobs?.compress, cpt = "cp" + (cp?.token || 0) + (cp?.phase || "");
      if (cp && cp.phase === "done" && !seenNotice(cpt)) {
        const saving = state.compressSaving;
        if (saving && saving.token === cp.token) {
          // 成功快照记录这次提交，随后修改的草稿仍显示未保存。
          const savedModels = Array.isArray(cp.models) ? cp.models.map(String) : saving.models.filter(ref => !(cp.dropped || []).includes(ref));
          state.compressSaved = { on: cp.on === true, models: savedModels, effort: normalizeCompressEffort(cp.effort ?? saving.effort), group: cp.on === true && (cp.count || 0) > 0 };
          state.compressSaving = null;
        }
        toast(cp.on ? "压缩模型已保存（" + (cp.count || 0) + " 个）" : "已关闭压缩模型", "good");
        if (state.tab === "settings") renderSettings();
      }
      if (cp && cp.phase === "error" && !seenNotice(cpt)) {
        state.compressSaving = null;
        toast("压缩模型保存失败：" + (cp.error || "未知错误"), "bad");
        if (state.tab === "settings") renderSettings();
      }
      if (cp && cp.phase === "timeout" && !seenNotice(cpt)) {
        state.compressSaving = null;
        toast(cp.error || "插件后台没有回应这次操作", "bad");
        if (state.tab === "settings") renderSettings();
      }
      const fa = state.jobs?.fingerprints, fat = "fa" + (fa?.updatedAt || 0);
      if (fa && fa.phase === "done" && !seenNotice(fat)) {
        void loadFingerprints().then(() => { if (state.tab === "fingerprint") renderFingerprint(); });
      }
    }
    const l = state.jobs?.library, g = state.jobs?.groups, ge = state.jobs?.groupsEdit, f = state.jobs?.fingerprint, fb = state.jobs?.fpbank;
    const active = ["running", "downloading", "parsing"].includes(l?.phase) || libraryJobWillRetry(l) || g?.phase === "saving" || ["saving","running"].includes(ge?.phase) || f?.phase === "running" || fb?.phase === "running" || state.jobs?.compress?.phase === "running" || state.jobs?.bridge?.phase === "testing" || pendingJobs.size > 0;
    // 没有进行中的任务就停掉轮询；页面不再周期性重读任何数据。
    if (active) jobPollTimer = setTimeout(pollJobs, 2000);
  }

  // ── 路由规则 ────────────────────────────────────────
  const newStep = () => ({ billing: "any", account: "any", filter: "any", sort: "order" });
  function schemeOf(id) { return state.schemes.find((s) => s.id === id) || null; }
  function schemeErrors(s) {
    const errors = [];
    const nameError = s && s.builtin ? "" : schemeNameError(s && s.name, s && s.id);
    if (nameError) errors.push(nameError);
    for (let i = 0; i < (s?.steps || []).length; i++) {
      const st = s.steps[i], expiry = ["expiring", "expiring24h", "expiring3d", "expiring7d"].includes(st.filter);
      const expirySort = ["soonest", "expiringEnduranceMost", "expiringEnduranceLeast"].includes(st.sort);
      const endurance = ["expiringEnduranceMost", "expiringEnduranceLeast", "totalEnduranceMost", "totalEnduranceLeast"].includes(st.sort);
      if (st.billing === "free" && (expiry || expirySort || endurance)) errors.push("第 " + (i + 1) + " 条：免费模型没有套餐额度，不能组合到期或可用量规则");
    }
    return errors;
  }
  function markScheme(s) { state.unsavedSchemes.add(s.id); touchConfig(); }
  const ruleMenu = $("#ruleMenu");
  let ruleAnchor = null;
  function closeRuleMenu(restoreFocus = false) {
    if (!ruleAnchor) return;
    const anchor = ruleAnchor;
    ruleAnchor = null;
    anchor.setAttribute("aria-expanded", "false");
    ruleMenu.hidden = true;
    ruleMenu.replaceChildren();
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }
  function ruleTarget(anchor) {
    const index = Number(anchor.closest("[data-step]").dataset.step);
    const scheme = schemeOf(anchor.closest("[data-card]").dataset.card);
    const column = state.data?.ruleColumns?.find((col) => col.key === anchor.dataset.column);
    return { scheme, index, column };
  }
  function ruleCell(col, value, readOnly) {
    const label = col.options?.[value]?.name || "未设置";
    const attrs = ' data-column="' + esc(col.key) + '" data-value="' + esc(value) + '" title="' + esc(label) + '"';
    // 内置方案也可以改四列规则：插件本地配置是权威输入，不改 magpie 原始供应商数据。
    return '<div class="rule-cell"><span class="rule-mobile-label" aria-hidden="true">' + esc(col.label) + '</span>' +
      '<button class="rule-select" type="button"' + attrs + ' aria-label="' + esc(col.label + "：" + label) + '"' +
      ' aria-haspopup="menu" aria-expanded="false" aria-controls="ruleMenu"><span>' + esc(label) + '</span>' +
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button></div>';
  }
  function openRuleMenu(anchor, fromEnd = false) {
    const { scheme, index, column } = ruleTarget(anchor);
    if (!scheme || !scheme.steps[index] || !column) return;
    const choices = Object.entries(column.options || {});
    if (!choices.length) return;
    closeRuleMenu();
    ruleMenu.setAttribute("aria-label", column.label);
    for (const [value, choice] of choices) {
      const option = document.createElement("button");
      const selected = value === scheme.steps[index][column.key];
      option.type = "button";
      option.tabIndex = -1;
      option.className = "it";
      option.dataset.value = value;
      option.setAttribute("role", "menuitemradio");
      option.setAttribute("aria-checked", String(selected));
      option.textContent = choice.name;
      ruleMenu.append(option);
    }
    ruleAnchor = anchor;
    anchor.setAttribute("aria-expanded", "true");
    const rect = anchor.getBoundingClientRect();
    const gutter = 8, gap = 4;
    const width = Math.min(Math.max(rect.width, 224), innerWidth - gutter * 2);
    const below = innerHeight - rect.bottom - gap - gutter;
    const above = rect.top - gap - gutter;
    ruleMenu.style.width = width + "px";
    ruleMenu.style.maxHeight = "";
    ruleMenu.style.left = Math.max(gutter, Math.min(rect.left, innerWidth - width - gutter)) + "px";
    ruleMenu.style.top = "0px";
    ruleMenu.hidden = false;
    const opensUp = ruleMenu.offsetHeight > below && above > below;
    ruleMenu.style.maxHeight = Math.max(0, Math.min(innerHeight * .6, opensUp ? above : below)) + "px";
    ruleMenu.style.top = Math.max(gutter, opensUp ? rect.top - gap - ruleMenu.offsetHeight : rect.bottom + gap) + "px";
    const selected = $('[aria-checked="true"]', ruleMenu);
    focusRuleOption(fromEnd ? ruleMenu.lastElementChild : (selected || ruleMenu.firstElementChild));
  }
  function focusRuleOption(option) {
    option.focus({ preventScroll: true });
    const rect = option.getBoundingClientRect(), viewport = ruleMenu.getBoundingClientRect();
    if (rect.top < viewport.top) ruleMenu.scrollTop += rect.top - viewport.top;
    else if (rect.bottom > viewport.bottom) ruleMenu.scrollTop += rect.bottom - viewport.bottom;
  }
  function findRuleButton(schemeId, index, column) {
    const card = $('[data-card="' + CSS.escape(schemeId) + '"]', $("#cards"));
    return card && $('[data-step="' + index + '"] button[data-column="' + CSS.escape(column) + '"]', card);
  }
  ruleMenu.addEventListener("click", (e) => {
    const option = e.target.closest('[role="menuitemradio"]');
    if (!ruleAnchor || !option) return;
    const { scheme, index, column } = ruleTarget(ruleAnchor);
    const value = option.dataset.value;
    if (!scheme || !scheme.steps[index] || !column || !Object.hasOwn(column.options, value)) return;
    if (scheme.steps[index][column.key] === value) { closeRuleMenu(true); return; }
    scheme.steps[index][column.key] = value;
    markScheme(scheme);
    closeRuleMenu();
    renderRules();
    findRuleButton(scheme.id, index, column.key)?.focus({ preventScroll: true });
  });
  ruleMenu.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { closeRuleMenu(true); return; }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeRuleMenu(true); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const first = ruleMenu.firstElementChild, last = ruleMenu.lastElementChild;
    const current = document.activeElement;
    focusRuleOption(e.key === "Home" ? first : e.key === "End" ? last :
      e.key === "ArrowDown" ? (current.nextElementSibling || first) : (current.previousElementSibling || last));
  });
  function dismissRuleMenuOutside(e) {
    if (ruleAnchor && !ruleMenu.contains(e.target) && !ruleAnchor.contains(e.target)) closeRuleMenu();
  }
  addEventListener("pointerdown", dismissRuleMenuOutside, true);
  addEventListener("focusin", dismissRuleMenuOutside);
  addEventListener("resize", () => closeRuleMenu(ruleMenu.contains(document.activeElement)));
  addEventListener("scroll", (e) => {
    if (!(e.target instanceof Node && ruleMenu.contains(e.target))) closeRuleMenu(ruleMenu.contains(document.activeElement));
  }, true);
  $("#cards").addEventListener("keydown", (e) => {
    const anchor = e.target.closest("button[data-column]");
    if (!anchor || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    openRuleMenu(anchor, e.key === "ArrowUp");
  });
  function renderRules() {
    const reopenFocus = ruleAnchor && ruleMenu.contains(document.activeElement) ? ruleTarget(ruleAnchor) : null;
    closeRuleMenu();
    const cards = $("#cards"), columns = state.data?.ruleColumns || [];
    cards.innerHTML = state.schemes.map((s) => {
      const open = state.openSchemes.has(s.id), errors = schemeErrors(s), unsaved = state.unsavedSchemes.has(s.id);
      const head = '<div class="step head"><span></span><span></span>' +
        columns.map((col) => '<span class="rule-head">' + esc(col.label) + "</span>").join("") +
        "<span></span><span></span></div>";
      const steps = (s.steps || []).map((st, j) => {
        const selects = columns.map((col) => ruleCell(col, st[col.key], false)).join("");
        return '<div class="step" data-step="' + j + '">' +
          '<span class="drag-handle" draggable="true" title="拖动调整优先级" aria-hidden="true"><svg viewBox="0 0 12 20"><g fill="currentColor" stroke="none"><circle cx="3" cy="5" r="1.2"/><circle cx="9" cy="5" r="1.2"/><circle cx="3" cy="10" r="1.2"/><circle cx="9" cy="10" r="1.2"/><circle cx="3" cy="15" r="1.2"/><circle cx="9" cy="15" r="1.2"/></g></svg></span>' +
          '<span class="idx">' + (j + 1) + '</span>' + selects +
          '<button class="icon-btn" type="button" data-act="copystep" title="复制这条优先级" aria-label="复制优先级"><svg viewBox="0 0 20 20"><rect x="7" y="7" width="9" height="9" rx="1"/><path d="M13 7V4H4v9h3"/></svg></button><button class="icon-btn danger" type="button" data-act="delstep" title="删除这条优先级" aria-label="删除优先级"><svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2m-7 0 1 10h8l1-10M9 9v4m2-4v4"/></svg></button>' +
          '</div>';
      }).join("");
      return '<section class="card scheme-card' + (s.builtin ? " builtin" : "") + (s.enabled === false ? " off" : "") + '" data-card="' + esc(s.id) + '">' +
        '<div class="card-head">' +
          '<button class="disclosure" type="button" data-act="collapse" aria-expanded="' + open + '"><svg class="caret" viewBox="0 0 16 16"><path d="m6 3.5 5 4.5-5 4.5"/></svg></button>' +
          (s.builtin ? '<span class="scheme-name">' + esc(s.name) + ' <span class="builtin-label">内置</span></span>' : '<input class="nm" data-act="rename" value="' + esc(s.name) + '" maxlength="40" aria-label="方案名称">') +
          (unsaved ? '<span class="unsaved">未保存</span>' : "") +
          '<span class="spacer"></span>' +
          '<button class="switch' + (s.enabled !== false ? " on" : "") + '" type="button" data-act="toggle" title="启用方案" aria-label="启用方案"></button>' +
          '<button class="btn" type="button" data-act="preview" title="看清楚这个方案在 magpie 现有路由组里会怎么排">预览路由顺序</button>' +
          '<button class="btn" type="button" data-act="copy">复制</button>' +
          (unsaved ? '<button class="btn primary" type="button" data-act="save"' + (errors.length ? " disabled" : "") + '>保存</button>' : "") +
          (s.builtin ? "" : '<button class="btn danger-text" type="button" data-act="del">删除</button>') +
        '</div>' +
        (open ? '<div class="steps">' + head + steps + '<div class="addstep"><button class="mini" type="button" data-act="addstep">+ 优先级</button></div></div>' : "") +
        (errors.length ? '<div class="rule-errors">' + errors.map(esc).join("<br>") + '</div>' : "") +
        '</section>';
    }).join("");
    if (reopenFocus?.scheme && reopenFocus.column) {
      findRuleButton(reopenFocus.scheme.id, reopenFocus.index, reopenFocus.column.key)?.focus({ preventScroll: true });
    }
  }
  async function saveScheme(s) {
    const errors = schemeErrors(s);
    if (errors.length) {
      const nameBad = s && s.builtin ? "" : schemeNameError(s && s.name, s && s.id);
      renderRules();
      toast(nameBad || "请先修正规则冲突");
      return;
    }
    state.schemes = state.schemes.map((x) => x.id === s.id ? clone(s) : x);
    state.unsavedSchemes.delete(s.id);
    state.schemePending.add(s.id);
    touchConfig();
    const revision = state.editRevision;
    await flushSave("方案");
    if (state.editRevision === revision) state.schemePending.delete(s.id);
    renderRules();
  }
  $("#cards").addEventListener("click", async (e) => {
    const anchor = e.target.closest("button[data-column]");
    if (anchor) {
      if (anchor === ruleAnchor) closeRuleMenu(true); else openRuleMenu(anchor);
      return;
    }
    const card = e.target.closest("[data-card]"), act = e.target.closest("[data-act]");
    if (!card || !act) return;
    const s = schemeOf(card.dataset.card); if (!s) return;
    const a = act.dataset.act;
    try {
      if (a === "collapse") {
        if (state.openSchemes.has(s.id)) state.openSchemes.delete(s.id); else state.openSchemes.add(s.id);
        renderRules();
      } else if (a === "copy") {
        const cp = clone(s); cp.id = "s-" + Math.random().toString(36).slice(2, 10); cp.builtin = false; cp.slug = "";
        let n = 1; do { cp.name = s.name + " 副本" + (n > 1 ? " " + n : ""); n++; } while (state.schemes.some((x) => x.name === cp.name));
        cp.enabled = true; state.schemes.push(cp); state.unsavedSchemes.add(cp.id); state.openSchemes.add(cp.id); touchConfig(); renderRules();
        toast("已复制为「" + cp.name + "」，改完点保存");
      } else if (a === "del" && !s.builtin) {
        const ok = await confirmAction({ title: "删除路由方案", body: "确定删除方案「" + s.name + "」吗？magpie 里正在使用这个方案的路由组会回到默认方式。", confirmLabel: "删除方案" });
        if (!ok) return;
        state.schemes = state.schemes.filter((x) => x.id !== s.id);
        state.deletedSchemes.add(s.id);
        state.unsavedSchemes.delete(s.id);
        state.schemePending.delete(s.id);
        touchConfig();
        await flushSave(false); renderRules();
        toast("已删除方案「" + s.name + "」");
      } else if (a === "preview") openRoutePreview(s);
      else if (a === "save") await saveScheme(s);
      else if (a === "toggle") { s.enabled = s.enabled === false; markScheme(s); renderRules(); toast(s.enabled === false ? "方案已停用" : "方案已启用"); }
      else if (a === "addstep") { s.steps.push(newStep()); markScheme(s); state.openSchemes.add(s.id); renderRules(); }
      else if (a === "delstep" || a === "copystep") {
        const j = Number(act.closest("[data-step]").dataset.step);
        if (a === "copystep") s.steps.splice(j + 1, 0, clone(s.steps[j]));
        else {
          const ok = await confirmAction({ title: "删除优先级", body: "确定删除第 " + (j + 1) + " 条优先级吗？", confirmLabel: "删除" });
          if (!ok) return;
          s.steps.splice(j, 1); if (!s.steps.length) s.steps.push(newStep());
        }
        markScheme(s); renderRules();
      }
    } catch (err) { note(err); toast("操作失败"); }
  });
  // ── 预览路由顺序 ─────────────────────────────────────
  // 打开时只列组，不预选、不排序；点击后才在浏览器内按当前方案与本地覆盖计算。
  // locked：从路由组页打开，组和路由方式都已确定，面板不再列组，只画这个组。
  // native：这个组用的是 magpie 自带路由方式，插件规则不参与，没有可预览的顺序。
  // draft：路由组页打开时带过来的未保存草稿（目前只有能力来源）。
  const previewState = { scheme: null, group: null, loading: false, timer: 0, locked: false, native: false, draft: null };
  const hasOwn = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);

  function visiblePreviewGroups() {
    const groups = Array.isArray(state.data?.previewGroups) ? state.data.previewGroups : [];
    // 所有已启用、未隐藏的路由组都要列出；空组显示「无模型」，
    // 否则用户会以为组没有被方案覆盖。
    return groups.filter((g) => g && g.hidden !== true && g.enabled !== false);
  }

  function samePreviewModel(info, mid) {
    if (!info) return false;
    if (!mid) return true;
    if (info.model === mid || info.apiId === mid) return true;
    return String(info.model || "").endsWith("/" + mid) || String(info.apiId || "").endsWith("/" + mid);
  }

  function previewModelInfo(entry, group, routingData) {
    const modelInfo = routingData.modelInfo || {};
    if (hasOwn(modelInfo, entry.placed)) return modelInfo[entry.placed];
    if (hasOwn(modelInfo, entry.provider + "|" + entry.model)) return modelInfo[entry.provider + "|" + entry.model];
    let providerHasModelInfo = false;
    for (const key of Object.keys(modelInfo)) {
      const sep = key.indexOf("|");
      if (sep < 0 || key.slice(0, sep) !== entry.provider) continue;
      providerHasModelInfo = true;
      const info = modelInfo[key];
      if (info && (info.model === entry.model || info.apiId === entry.model || info.id === entry.model)) return info;
    }
    // 宿主已有该供应商的逐模型信息，但这个模型没有：保留未知指标，
    // 不能借同供应商另一个模型的额度或续航冒充它。
    if (providerHasModelInfo) return null;
    const pools = routingData.pools || {};
    const keys = [];
    if (hasOwn(pools, "group/" + group.id)) keys.push("group/" + group.id);
    for (const key of Object.keys(pools)) if (!keys.includes(key)) keys.push(key);
    for (const key of keys) {
      const info = pools[key]?.[entry.provider];
      if (samePreviewModel(info, entry.model)) return info;
    }
    const provider = routingData.providers?.[entry.provider];
    if (samePreviewModel(provider, entry.model) || provider) return provider;
    return pools["group/" + group.id]?.[entry.provider] || null;
  }

  function previewRowFor(entry, info, rows) {
    let candidates = rows.filter((r) => r.providerId === entry.provider || r.providerName === entry.provider);
    if (info?.account) {
      const exact = candidates.filter((r) => r.account === info.account);
      if (exact.length) candidates = exact;
    }
    return candidates.find((r) => (r.models || []).some((m) => m.id === entry.model || m.apiId === entry.model || m.name === entry.model)) || candidates[0] || null;
  }

  function previewModelFor(row, entry) {
    return row?.models?.find((m) => m.id === entry.model || m.apiId === entry.model || m.name === entry.model) || null;
  }

  // 纯函数：group 由调用方附上 routingData / rows / overrides / nowMs / ruleColumns。
  // 不读写 DOM，不调用宿主，也不修改任何输入。
  function computeGroupPreview(group, scheme) {
    // 每次预览独立取组的库排名；旧方案来源和未保存的组草稿均无效。
    const sources = ["abilityIndex","intelligenceScore","productivityScore","coding","reasoning","agentic","knowledge","safety","multimodal","software","visual","agentWorkflow","dataAnalysis","deepResearch","contentCreation"];
    const source = group.abilitySource ?? group.routingData?.groupAbilitySources?.["group/" + group.id];
    const abilitySource = typeof source === "string" && sources.includes(source) ? source : "abilityIndex";
    const abilityOf = (info) => { const v = info?.abilityRanks?.[abilitySource]; return finite(v) && v >= 1 && Number.isInteger(v) ? v : null; };
    const routingData = group.routingData || {};
    const classification = group.classification || routingData.classification;
    const rows = Array.isArray(group.rows) ? group.rows : [];
    const overrides = group.overrides || {};
    const nowMs = finite(group.nowMs) ? group.nowMs : Date.now();
    const models = (group.models || []).map((entry) => {
      const original = previewModelInfo(entry, group, routingData);
      const row = previewRowFor(entry, original, rows);
      const model = previewModelFor(row, entry);
      const info = { ...(original || {}) };
      if (row && model) {
        const key = modelKeyOf(row, model);
        const accountKey = row.providerId + "|" + row.account + "|@account";
        const typeOverride = (overrides.typeOverrides?.[key] || overrides.typeOverrides?.[accountKey])?.type;
        const scopeOverride = overrides.scopes?.[key] || overrides.scopes?.[accountKey];
        const type = typeOverride === "auto" ? model.typeAuto || model.type || info.type : typeOverride || model.type || info.type;
        let perUnit = usablePerUnit(model) ? model.perUnit : null;
        let perSource = model.perUnitSource || info.perUnitSource || "none";
        let perUnitMix = model.perUnitMix ?? perUnit;
        let perUnitFrom = info.perUnitFrom || model.perUnitFrom || null;
        // 与额度页同一算法：这一行只要有任何样本估算数据，就不再采用手选
        // 近似值或默认近似值；样本这次没读到，才回到近似值。
        // 额度单位是 token 也不固定 1:1，预览和续航页用同一套口径。
        const rowSample = !!(row && Array.isArray(row.models) && row.models.some((x) => samplePerUnit(x)));
        const chosen = Number(overrides.perUnitDefaults?.[row.key]);
        const sample = usablePerUnit(model) ? model.perUnit : null;
        const sampleSource = model.perUnitSource || model.perUnitFinalSource || info.perUnitSource || "none";
        const keepSample = sample != null && SAMPLE_SOURCES.includes(sampleSource);
        const baseline = keepSample ? null
          : finite(chosen) && chosen > 0 ? chosen : DEFAULT_PER_UNIT;
        if (type !== "free" && !keepSample && finite(baseline) && baseline > 0) {
          perUnit = finite(model.rate) && model.rate > 0 ? baseline / model.rate : baseline;
          perUnitMix = perUnit;
          perSource = finite(chosen) && chosen > 0 ? "manual" : "approx";
          perUnitFrom = null;
        } else if (keepSample) {
          perUnit = sample; perSource = sampleSource;
        }
        const scope = scopeOverride?.scope || model.scope || "general";
        let quotaLeft = model.quotaLeft ?? model.totalLeft ?? info.totalLeft ?? row.totalLeft ?? row.totalQuota;
        let expireAt = model.expiringAt ?? row.expiringAt;
        let expireLeft = model.expiringLeft ?? row.expiringLeft;
        if (scope === "timed" || scope === "limited") {
          const pool = scope === "timed" ? (row.timedChoices || []) : (row.limitedChoices || []);
          const ids = scopeOverride?.windows || model.scopeWindows;
          const use = Array.isArray(ids) ? pool.filter((q) => ids.includes(q.id)) : pool;
          quotaLeft = use.length ? use.reduce((sum, q) => sum + (q.left || 0), 0) : null;
          const soon = use.filter((q) => q.at != null && (q.expiringLeft == null ? q.left : q.expiringLeft) > 0).sort((a, b) => a.at - b.at)[0] || null;
          expireAt = soon?.at ?? null;
          expireLeft = soon ? (soon.expiringLeft == null ? soon.left : soon.expiringLeft) : null;
        }
        // 极小额度 × 极小换算率可能不足 1，整数四舍五入会把可用续航抹成 0。
        const product = (a, b) => {
          if (a == null || b == null || !(a > 0) || !(b > 0)) return null;
          const value = a * b;
          return Number.isFinite(value) ? Number(value.toPrecision(6)) : null;
        };
        const totalTokens = product(quotaLeft, perUnit);
        const expireTokens = product(expireLeft, perUnit);
        Object.assign(info, {
          type,
          account: row.account || info.account || entry.provider,
          model: entry.model || model.apiId || model.id,
          rate: finite(model.rate) ? model.rate : info.rate,
          perUnit,
          perUnitMix,
          perUnitSource: perSource,
          perUnitFrom,
          totalTokens,
          expireAt,
          expireLeft,
          expireTokens,
          quotaLeft,
          left: totalTokens,
          context: model.context ?? info.context,
          price: model.price,
          inputPrice: model.inputPrice ?? info.inputPrice,
          outputPrice: model.outputPrice ?? info.outputPrice,
          intelligence: model.intelligence,
          abilityScores: model.abilityScores ?? info.abilityScores,
          abilityRanks: model.abilityRanks || {},
          ttft: model.ttft ?? info.ttft,
          tps: model.tps ?? info.tps,
          releasedAt: model.releasedAt ?? info.releasedAt,
        });
      }
      // entry.model 是原始模型 ID；行内匹配结果叫 model，另存一份 ID 供标签兜底。
      return { ...entry, entryModel: typeof entry.model === "string" ? entry.model : "", info, row, model };
    });

    const DAY = 86400000;
    // 与 routing-core.mjs 对齐：免费没有套餐到期时间，仍算“有额度”，
    // 只是规则 4 排序时按不过期垫底。
    const hasExpiry = (info) => !!(info && info.type !== "free" && finite(info.expireAt) && info.expireAt > nowMs &&
      (!finite(info.expireLeft) || info.expireLeft > 0) && (info.expireLeft == null || info.expireLeft > 0));
    // 规则 1 的组合计费只匹配它列出的两种 type。
    const matchBilling = (rule, info) => {
      if (rule === "any") return true;
      if (!info) return false;
      if (rule === "freeAndFreePlan") return info.type === "free" || info.type === "freePlan";
      if (rule === "freePlanAndPlan") return info.type === "freePlan" || info.type === "plan";
      return info.type === rule;
    };
    const matchFilter = (rule, info) => {
      if (rule === "any") return true;
      if (!info) return false;
      if (rule === "contextOver272k") return finite(info.context) && info.context > 272000;
      if (rule === "contextMax272k") return finite(info.context) && info.context <= 272000;
      const expiryRule = rule === "expiring" || rule === "expiring24h" || rule === "expiring3d" || rule === "expiring7d";
      if (!expiryRule) return false;
      if (info.type === "free") return true;
      if (!hasExpiry(info)) return false;
      if (rule === "expiring") return true;
      const span = rule === "expiring24h" ? DAY : rule === "expiring3d" ? 3 * DAY : rule === "expiring7d" ? 7 * DAY : 0;
      return span > 0 && info.expireAt - nowMs <= span;
    };
    const priceTierOf = (info) => {
      return window.IRClassification.priceTier(info, classification);
    };
    const abilityTierOf = (info) => {
      return window.IRClassification.abilityTier({ abilityRank: abilityOf(info), abilityScore: abilitySource === "abilityIndex" ? (finite(info?.intelligence) ? info.intelligence : null) : (finite(info?.abilityScores?.[abilitySource]) ? info.abilityScores[abilitySource] : null) }, classification);
    };
    const MODEL_FILTER_TIER = {
      Pricey: ["price", "pricey"], MidPrice: ["price", "mid"], Cheap: ["price", "cheap"],
      Strong: ["ability", "strong"], MidAbility: ["ability", "mid"], Weak: ["ability", "weak"],
    };
    // 缺价格/能力数据时 keep 和 drop 都不能放它过去。
    const matchModelFilter = (rule, info) => {
      if (rule === "any") return true;
      const m = /^(keep|drop)([A-Za-z]+)$/.exec(String(rule || ""));
      if (!m || !hasOwn(MODEL_FILTER_TIER, m[2])) return true;
      const spec = MODEL_FILTER_TIER[m[2]];
      const tier = spec[0] === "price" ? priceTierOf(info) : abilityTierOf(info);
      if (tier == null) return false;
      return m[1] === "keep" ? tier === spec[1] : tier !== spec[1];
    };
    const metric = (rule, info) => {
      if (!info) return null;
      if (rule === "soonest") return hasExpiry(info) ? info.expireAt : null;
      if (rule === "expiringEnduranceMost") return hasExpiry(info) && finite(info.expireTokens) && info.expireTokens > 0 ? -info.expireTokens : null;
      if (rule === "expiringEnduranceLeast") return hasExpiry(info) && finite(info.expireTokens) && info.expireTokens > 0 ? info.expireTokens : null;
      const total = finite(info.totalTokens) ? info.totalTokens : info.left;
      if (rule === "totalEnduranceMost") return finite(total) && total > 0 ? -total : null;
      if (rule === "enduranceMost") { if (info.type === "free") return -1e15; return finite(total) && total > 0 ? -total : null; }
      if (rule === "totalEnduranceLeast") return finite(total) && total > 0 ? total : null;
      if (rule === "pricey") return finite(info.price) ? -info.price : info.type === "free" ? 0 : null;
      if (rule === "cheap") return info.type === "free" ? 0 : finite(info.price) ? info.price : null;
      if (rule === "smartest") return abilityOf(info);
      if (rule === "speed") return finite(info.ttft) && info.ttft > 0 ? info.ttft : null;
      if (rule === "durable") return finite(info.perUnit) && info.perUnit > 0 ? -info.perUnit : null;
      return null;
    };
    const accountOf = (model) => model.info?.account || model.row?.account || model.provider;
    // 缺指标时的稳定伪随机：同一组候选每次刷新都一样，但不用第一个冒充随机。
    const stablePick = (indices) => {
      let best = indices[0], bestHash = 0;
      indices.forEach((idx, i) => {
        const m = models[idx];
        const text = String(accountOf(m) || "") + "|" + String(m.info?.model || m.entryModel || m.provider || idx);
        let h = 2166136261;
        for (let c = 0; c < text.length; c++) { h ^= text.charCodeAt(c); h = (h * 16777619) >>> 0; }
        if (i === 0 || h < bestHash) { best = idx; bestHash = h; }
      });
      return best;
    };
    const accountFallback = (sort, indices) => {
      let best = null, candidates = [];
      if (sort === "pricey" || sort === "cheap") {
        indices.forEach((idx) => {
          const rate = models[idx].info?.rate;
          if (!finite(rate) || rate <= 0) return;
          if (best == null || (sort === "pricey" ? rate > best : rate < best)) { best = rate; candidates = [idx]; }
          else if (rate === best) candidates.push(idx);
        });
      } else if (sort === "smartest") {
        indices.forEach((idx) => {
          const at = models[idx].info?.releasedAt;
          if (!finite(at) || at <= 0) return;
          if (best == null || at > best) { best = at; candidates = [idx]; }
          else if (at === best) candidates.push(idx);
        });
      }
      return candidates.length ? stablePick(candidates) : stablePick(indices);
    };
    // 规则 2：模型筛选先剔档，account* 再按账户留一个代表；代表缺指标时
    // 用倍率 / 发布日期兜底，最后才稳定伪随机，保证每个账户至少留一个。
    const accountFilter = (rule, candidates) => {
      if (rule === "any") return candidates.slice();
      if (!/^account/.test(String(rule || ""))) return candidates.filter((idx) => matchModelFilter(rule, models[idx].info));
      const sort = rule === "accountSmartest" ? "smartest" : rule === "accountPriciest" ? "pricey" : "cheap";
      const byAccount = new Map(), order = [];
      for (const idx of candidates) {
        const key = accountOf(models[idx]);
        const value = metric(sort, models[idx].info);
        if (!byAccount.has(key)) { byAccount.set(key, { idx, value }); order.push(key); continue; }
        const cur = byAccount.get(key);
        if (value != null && (cur.value == null || value < cur.value)) { cur.idx = idx; cur.value = value; }
      }
      return order.map((key) => {
        const group = byAccount.get(key);
        return group.value == null
          ? accountFallback(sort, candidates.filter((idx) => accountOf(models[idx]) === key))
          : group.idx;
      });
    };
    // 规则 4 只排序：已知指标升序；五指标并列先比最快到期/重置；
    // 缺主指标不借其它指标重排，升序降序都稳定留在本规则末尾。
    const sortedCandidates = (rule, candidates) => {
      if (rule === "order" || rule === "random") return candidates.slice();
      const tieMetrics = ["pricey", "cheap", "smartest", "speed", "durable"].includes(rule);
      const known = [], missing = [];
      candidates.forEach((idx, pos) => {
        const value = metric(rule, models[idx].info);
        if (value == null || !Number.isFinite(value)) missing.push(idx);
        else known.push({ idx, value, pos });
      });
      const expiryRank = (idx) => (hasExpiry(models[idx].info) ? models[idx].info.expireAt : Infinity);
      const tail = (a, b) => (expiryRank(a.idx) - expiryRank(b.idx)) || a.pos - b.pos;
      known.sort((a, b) => (a.value - b.value) || (tieMetrics ? tail(a, b) : a.pos - b.pos));
      return known.map((x) => x.idx).concat(missing);
    };
    const ruleColumns = Array.isArray(group.ruleColumns) ? group.ruleColumns : [];
    const ruleLabel = (step) => ruleColumns.map((col) => {
      const value = step?.[col.key];
      return { key: col.key, label: col.label || col.key, value: col.options?.[value]?.name || value || "不限制" };
    });
    const steps = Array.isArray(scheme?.steps) && scheme.steps.length ? scheme.steps : [{ billing: "any", account: "any", filter: "any", sort: "order" }];
    const used = new Set(), order = [], stepAt = [], rules = [], stages = [];
    steps.forEach((rawStep, index) => {
      const step = { billing: "any", account: "any", filter: "any", sort: "order", ...rawStep };
      const all = models.map((_, idx) => idx);
      const input = all.filter((idx) => !used.has(idx));
      // 四列按 1→2→3→4 串联：后列只缩小前列结果，不能用额度筛选
      // 先替账户代表挑另一个模型，也不能把规则 1 未允许的模型带回来。
      const billed = input.filter((idx) => matchBilling(step.billing, models[idx].info));
      const represented = accountFilter(step.account, billed);
      const filtered = represented.filter((idx) => matchFilter(step.filter, models[idx].info));
      const candidates = sortedCandidates(step.sort, filtered);
      const selected = candidates.slice();
      for (const idx of selected) if (!used.has(idx)) { used.add(idx); order.push(idx); stepAt[idx] = index; }
      // applicable 只用于“适用模型是否已被前序规则选走”的提示，同样按四列串联。
      const applicable = sortedCandidates(step.sort, accountFilter(step.account, all.filter((idx) => matchBilling(step.billing, models[idx].info)))
        .filter((idx) => matchFilter(step.filter, models[idx].info)));
      rules.push({ index, step, label: ruleLabel(step), applicable, remaining: candidates, candidates, selected, runtimeSelected: candidates[0] ?? null, runtimeRandom: step.sort === "random" });
      stages.push({ index, input, billing: billed, account: represented, filter: filtered, sort: candidates, final: [] });
    });
    const fallback = [];
    // 前三列都没命中的模型按组内原顺序兜底，不因缺排序指标被丢掉。
    for (let idx = 0; idx < models.length; idx++) if (!used.has(idx)) fallback.push(idx);
    for (const idx of fallback) { order.push(idx); stepAt[idx] = -1; }
    // 与运行时一致：正在暂停使用/休息的模型排到最后，但不会丢失模型。
    // AVOID/MODEL_AVOID 是中间件进程内状态，页面只有 DATA.avoid 与 resting。
    const avoid = routingData.avoid || {};
    const avoidInfo = routingData.avoidInfo || {};
    // 为什么排队尾：magpie 的 usage.jsonl 错误状态（429/5xx/硬拒绝）或插件的上游异常保护。
    const avoidWhy = (info) => {
      if (!info || typeof info !== "object") return "近期请求出错，暂时排在最后";
      if (info.source === "plugin") {
        // 防御旧宿主/缓存：只回显插件固定分类，绝不显示任意上游错误正文。
        const reason = typeof info.reason === "string" ? info.reason : "";
        if (reason === "插件判定上游异常（回复正文）") return reason;
        const wrapped = /^插件判定上游异常（[^（]*?(?: · HTTP ([1-5][0-9]{2}))?）$/.exec(reason);
        return wrapped ? "插件判定上游异常" + (wrapped[1] ? "（HTTP " + wrapped[1] + "）" : "") : "插件判定上游异常";
      }
      const status = Number(info.status) || 0;
      if (status === 429) return "magpie 记录到 429 限流";
      if (status === 409) return "magpie 记录到 409 模型繁忙";
      if (Number.isInteger(status) && status >= 500 && status <= 599) return "magpie 记录到 HTTP " + status + " 错误";
      if (status === 0) return "magpie 记录到连接失败";
      if (Number.isInteger(status) && status >= 400 && status <= 499) return "magpie 记录到 HTTP " + status + (info.hard ? "（上游拒绝）" : "");
      return "magpie 记录到上游错误";
    };
    const kept = [], deferred = [];
    const deferredWhy = {};
    for (const idx of order) {
      const pid = models[idx].provider;
      const mm = models[idx].model;
      const mid = models[idx].entryModel || (typeof mm === "string" ? mm : (mm?.id || mm?.apiId || models[idx].info?.model || ""));
      const providerAvoided = finite(avoid[pid]) && avoid[pid] > nowMs;
      const modelAvoided = !!(mid && finite(avoid[pid + "|" + mid]) && avoid[pid + "|" + mid] > nowMs);
      if (modelAvoided || providerAvoided) {
        // 两级都命中时以更晚的有效截止为准，原因与这个真实生效的记录一起显示。
        const key = modelAvoided && (!providerAvoided || avoid[pid + "|" + mid] >= avoid[pid]) ? pid + "|" + mid : pid;
        const until = avoid[key], date = new Date(until);
        const expiry = Number.isFinite(date.getTime()) ? "；本次队尾保留至：" + date.toLocaleString("zh-CN", { hour12: false }) : "";
        deferred.push(idx); deferredWhy[idx] = avoidWhy(avoidInfo[key]) + expiry;
      }
      else if (models[idx].resting) { deferred.push(idx); deferredWhy[idx] = "在 magpie 里暂停使用"; }
      else kept.push(idx);
    }
    const finalOrder = kept.concat(deferred);
    for (const stage of stages) stage.final = finalOrder.filter((idx) => stage.sort.includes(idx));
    return { ...group, models, rules, stages, order: finalOrder, steps: finalOrder.map((idx) => stepAt[idx] ?? -1), fallback, deferred, deferredWhy };
  }

  function previewGroupContext(group, draft) {
    const savedGroup = state.data?.currentGroups?.find(g => String(g.id) === String(group.id));
    return {
      ...group,
      abilitySource: draft?.abilitySource ?? savedGroup?.abilitySource ?? group.abilitySource,
      routingData: state.data?.routingData || {},
      classification: classificationConfig(),
      rows: state.data?.rows || [],
      overrides: {
        typeOverrides: state.typeOverrides,
        scopes: state.scopes,
        quotaPicks: state.quotaPicks,
        perUnitDefaults: state.perUnitDefaults,
      },
      ruleColumns: state.data?.ruleColumns || [],
      nowMs: Date.now(),
    };
  }

  function previewModelLabel(model) {
    const row = model?.row;
    const info = model?.info || {};
    // entry.model 是字符串；entry.modelInfo 才是对象。两者都要能安全取名字。
    const entryModel = model?.entryModel || (typeof model?.model === "string" ? model.model : model?.model?.name);
    const provider = row?.providerName || model?.provider || "未知供应商";
    const account = row?.account || info.account || "";
    // 供应商目录的原名称优先；真实模型匹配仅影响指标，不替换这里的身份。
    const name = model?.model?.name || model?.model?.apiId || model?.model?.id || entryModel || info.model || info.apiId || "未知模型";
    return { provider, account, name: String(name) };
  }

  function previewModelCell(model) {
    const label = previewModelLabel(model);
    return '<span class="rp-pn">' + esc(label.provider) + "</span>" +
      (label.account && label.account !== label.provider ? '<span class="rp-acct" title="' + esc(label.account) + '">' + esc(label.account) + "</span>" : "") +
      '<span class="rp-model">' + esc(label.name) + (finite(model.info?.tps) && model.info.tps > 0 ? '<span class="rp-speed"> ' + Math.round(model.info.tps) + 'tok/s</span>' : '') + "</span>" +
      (model.via ? '<span class="rp-via">子路由组 ' + esc(model.via) + "</span>" : "");
  }

  function previewQuotaCell(model) {
    const row = model.row, m = model.model, info = model.info || {};
    const left = info.quotaLeft ?? m?.quotaLeft ?? m?.totalLeft ?? row?.totalLeft;
    if (!finite(left)) return UNESTIMABLE_ENDURANCE;
    const total = m?.totalQuota ?? row?.totalQuota;
    const unit = row?.unit || m?.unit || "";
    return '<span class="mono">' + esc(fmtNum(left, cnUnits())) + "</span>" +
      (finite(total) ? ' <span class="dim">/ ' + esc(fmtNum(total, cnUnits())) + "</span>" : "") + (unit ? " " + esc(unit) : "");
  }

  function previewPerUnitCell(model) {
    const m = model.model, info = model.info || {};
    if (info.type === "free" || m?.type === "free") return "免费";
    const value = info.perUnitMix ?? info.perUnit ?? (usablePerUnit(m) ? perMix(m) : null);
    if (!finite(value) || value <= 0) return '<span class="dim">未选定</span>';
    const source = info.perUnitSource || m?.perUnitSource;
    const why = source === "inferred" ? inferredTitle({ ...m, perUnitFrom: info.perUnitFrom || m?.perUnitFrom }) : manualSourceTitle(source);
    const star = ["manual", "shared", "inferred"].includes(source) ? manualStar(why) : "";
    return '<span class="perv"><span class="mono">' + esc(fmtTok(value, cnUnits())) + "</span>" + star + "</span>";
  }

  function previewExpirySource(model) {
    if (model.model) return model.model;
    if (model.row) return model.row;
    if (concreteExpiryEvents(model.info).length || finite(model.info?.expireAt)) {
      return { ...model.info, at: model.info.expireAt, amount: model.info.expireLeft };
    }
    return model.info || {};
  }

  // 预览的「最快过期」与模型行一致：先给这份额度按 1 额度约耗 token 折算的续航，
  // 再给到期时间；没有可用换算率时退回额度数量。
 function previewExpiryCell(model) {
   const info = model.info || {};
    if (info.type === "free") return "";
    const fe = finite(info.expireAt) ? fmtExpiry(info.expireAt) : null;
    if (finite(info.expireTokens) && info.expireTokens > 0) {
      return '<span class="expiry-event"><span class="expiry-tokens">≈ ' + esc(fmtTok(info.expireTokens, cnUnits())) + " token</span>" +
        (fe ? '<span class="expiry-time ' + fe.tone + '">' + esc(fe.text) + "</span>" : "") + "</span>";
    }
   const source = previewExpirySource(model);
    if (!concreteExpiryEvents(source).length) return "";
    return expiryMarkup(source);
  }

  function renderRoutePreviewBody() {
    const s = previewState.scheme, list = $("#rpList"), det = $("#rpDetail");
    if (!s) return;
    const all = visiblePreviewGroups();
    const groups = previewState.locked ? all.filter((g) => String(g.id) === String(previewState.group)) : all;
    const previewDialog = $("#routePreview");
    if (previewDialog?.classList) previewDialog.classList.toggle("rp-locked", !!previewState.locked);
    $("#rpScheme").textContent = s.name;
    list.innerHTML = previewState.locked ? "" : groups.map((g) => {
      const n = Number.isFinite(g.modelCount) ? g.modelCount : (g.models || []).length;
      const on = previewState.group === g.id;
      const busy = on && previewState.loading;
      return '<button class="rp-item' + (on ? " on" : "") + (busy ? " loading" : "") + '" type="button" data-rp="' + esc(g.id) + '" aria-pressed="' + on + '">' +
        '<span class="rp-nm"><span class="rp-name">' + esc(g.name || g.id) + '</span><span class="rp-count" title="' + n + ' 个模型">' + n + "</span>" + (busy ? '<span class="rp-spin" aria-hidden="true"></span>' : "") + "</span>" +
        '<span class="rp-meta">' + esc(routeDisplay(g.routing)) + (busy ? " · 计算中…" : "") + "</span></button>";
    }).join("");
    if (previewState.native) {
      det.innerHTML = '<div class="rp-instruction"><h3>' + esc(s.name) + '</h3><p>这个路由组现在用的是 magpie 自带路由方式，插件的路由规则不参与排序，所以没有可预览的顺序。</p>' +
        (((groups.find((x)=>String(x.id)===String(previewState.group))||{}).ruleShadowNotices||[]).map(t=>'<div class="rp-warn" role="note">⚠ '+esc(t)+'</div>').join("")) +
        '<p class="rp-note">把路由方式改成 IR 方案后，这里会按每条规则列出完整顺序。</p></div>';
      return;
    }
    if (!groups.length) {
      det.innerHTML = previewState.locked
        ? '<div class="empty-card"><span class="t">这个路由组现在不能预览</span><span class="d">它在 magpie 里已停用或已隐藏；启用后重新打开即可。</span></div>'
        : '<div class="empty-card"><span class="t">还没有可预览的路由组</span><span class="d">在 magpie 里启用并显示路由组后，这里会列出它们。</span></div>';
      return;
    }
    const raw = groups.find((x) => String(x.id) === String(previewState.group));
    if (!raw) {
      det.innerHTML = '<div class="rp-instruction"><h3>选择一个路由组</h3><p>点击左侧的路由组，按当前方案、额度选择和手动覆盖计算完整模型顺序。</p>' +
        '<p class="rp-note">预览按模型逐个计算；magpie 运行时以供应商为单位选择账号与上游，不能在供应商内指定具体模型。最终请求使用哪个模型由供应商配置决定。</p>' +
        '<p class="rp-note">magpie 路由组页面对插件方案不会运行本插件策略，只按成员的列出顺序显示；那里的顺序不是这里的实际顺序。实际顺序由本页按当前额度数据临时计算，刷新后可能变化。</p></div>';
      return;
    }
    // 顺序只在点开某个组时才临时计算；先用转圈把这一帧交还给页面，避免大组
    // 卡住界面时看起来像没反应。
    if (previewState.loading) {
      det.innerHTML = '<div class="rp-instruction"><h3>' + esc(raw.name || raw.id) + '</h3><div class="rp-progress"><span class="rp-spin" aria-hidden="true"></span><span>正在按当前额度、路由规则和页面上没保存的改动计算模型顺序…</span></div></div>';
      return;
    }
    const context = previewGroupContext(raw, previewState.draft), abilitySource = groupAbilitySource(context);
    const preview = computeGroupPreview(context, s);
    if (!preview.models.length) {
      det.innerHTML = '<div class="empty-card"><span class="t">' + esc(raw.name || raw.id) + ' 里还没有模型</span><span class="d">把模型放进这个路由组后即可预览。</span></div>';
      return;
    }
    const deferred = new Set(preview.deferred || []);
    // 能力列：分数和最近一年名次一起显示（例如 90/排名1）。只看名次不知道分差，
    // 只看分数不知道排第几；缺一项时只显示另一项，两项都没有才是未知。
    const previewAbilityCell = (info) => {
      const source = ABILITY_SOURCE_LABELS[abilitySource] || ABILITY_SOURCE_LABELS.abilityIndex;
      const score = groupAbilityScore(info, abilitySource), rank = groupAbilityValue(info, abilitySource);
      if (!finite(score) && !finite(rank)) return '<span class="dim">—</span>';
      const scoreText = finite(score) ? groupAbilityScoreText(score) : "";
      const text = finite(score) && finite(rank) ? scoreText + "/排名" + rank : scoreText || "排名" + rank;
      const hint = finite(score) && finite(rank) ? "分数 " + scoreText + "，最近一年排名 " + rank
        : finite(score) ? "分数 " + scoreText + "，没有最近一年排名" : "没有分数，只有最近一年排名 " + rank;
      return '<span title="' + esc(source + "：" + hint + "。名次越小越优") + '">' + esc(text) + "</span>";
    };
    const mkRow = (idx, k, final, origin) => {
      const model = preview.models[idx];
      const position = final ? preview.order.indexOf(idx) + 1 : k + 1;
      const from = preview.steps[position - 1];
      const originLabel = origin ? '<span class="rp-via">来自' + (from >= 0 ? "第 " + (from + 1) + " 条规则" : "剩余顺序") + "</span>" : "";
      const why = deferred.has(idx) ? String(preview.deferredWhy?.[idx] || "") : "";
      const whyLabel = why ? '<span class="rp-why">排队尾：' + esc(why) + '</span>' : "";
      return '<tr><td class="rp-i">' + position + '</td><td class="rp-p">' + previewModelCell(model) + originLabel + whyLabel + '</td>' +
        '<td class="rp-q">' + previewQuotaCell(model) + '</td><td class="rp-u">' + previewPerUnitCell(model) + '</td>' +
        '<td class="rp-e">' + previewExpiryCell(model) + '</td><td class="rp-ability">' + previewAbilityCell(model.info) + '</td></tr>';
    };
    const headFor = () => '<tr><th>#</th><th>供应商 / 账户/模型</th><th>账号额度</th><th>1 额度约合 token</th><th>最快过期</th><th>' + esc(ABILITY_SOURCE_LABELS[abilitySource]) + '</th></tr>';
    const tableFor = (indices, final = false, origin = false) => '<table class="rp-table"><colgroup><col class="rp-i"><col class="rp-p"><col class="rp-q"><col class="rp-u"><col class="rp-e"><col class="rp-ability"></colgroup><thead>' + headFor() + '</thead><tbody>' + indices.map((idx, k) => mkRow(idx, k, final, origin)).join('') + '</tbody></table>';
    const stageNames = [['billing', '1 · 计费方式'], ['account', '2 · 账户/模型'], ['filter', '3 · 适用额度'], ['sort', '4 · 最终排序']];
    const ruleSections = (preview.rules || []).map((rule) => {
      const stage = preview.stages?.[rule.index] || {};
      const phases = stageNames.map(([key, title]) => {
        // 暂时暂停使用的模型单列尾段，默认展开的各段直接拼接就是全局最终序。
        const indices = key === "sort" ? (stage.final || []).filter((idx) => !deferred.has(idx)) : stage[key] || [];
        const option = rule.label?.find((item) => item.key === key)?.value || rule.step?.[key] || "不限制";
        const empty = key === "sort" ? ((stage.final || []).length ? "该规则的模型已移至末尾「暂时暂停使用」" : "该规则没有新增模型" + (rule.applicable.length ? "（适用模型已被前序规则选走）" : "（没有适用模型）")) : "这一列没有适用模型";
        const runtime = key === "sort" && rule.runtimeRandom ? '<p class="rp-runtime">实际请求随机选择；此处保持组内原顺序，暂停使用中的模型延后。</p>' : "";
        return '<details class="rp-stage" data-rp-stage="' + key + '"' + (key === "sort" ? " open" : "") + '><summary><span class="rp-stage-title">' + title +
          '</span><span class="rp-stage-option">' + esc(option) + '</span><span class="rp-stage-count">' + indices.length + ' 个模型</span></summary>' + runtime +
          (indices.length ? tableFor(indices, key === "sort") : '<p class="rp-note">' + empty + '</p>') + '</details>';
      }).join('');
      return '<section class="rp-rule"><h4>第 ' + (rule.index + 1) + ' 条规则</h4>' + phases + '</section>';
    }).join('');
    const fallback = preview.order.filter((idx) => preview.fallback.includes(idx) && !deferred.has(idx));
    const fallbackSection = fallback.length ? '<section class="rp-rule rp-fallback"><h4>剩余顺序</h4><p class="rp-runtime">没有被任何规则选中的模型。</p>' + tableFor(fallback, true) + '</section>' : '';
    const deferredSection = preview.deferred.length ? '<section class="rp-rule rp-fallback"><h4>暂时暂停使用</h4><p class="rp-runtime">当前还在报错或正在暂停使用的模型统一排到最后（模型名下方是排队尾的原因），保留它们在原规则里的相对顺序；每个模型只在此处列出一次。</p>' + tableFor(preview.deferred, true, true) + '</section>' : '';
    const now = routeDisplay(raw.routing);
    const same = now === s.name;
    const note = same
      ? '<p class="rp-note">这个组现在就在用「' + esc(s.name) + '」。下面是按每条规则排列的完整模型顺序。</p>'
      : '<p class="rp-note">这个组现在用的是「' + esc(now) + '」。下面是换成「' + esc(s.name) + '」之后按规则排列的完整模型顺序。</p>';
    det.innerHTML = '<div class="rp-head"><h3>' + esc(raw.name || raw.id) + "</h3>" +
      '<span class="dim">' + esc(now) + " · 会话保持 " + esc(raw.affinity || "自动") + " · 上下文 " + esc(raw.context || "自动") + " · 共 " + preview.order.length + " 个模型</span></div>" +
      (raw.ruleShadowNotices||[]).map(t=>'<div class="rp-warn" role="note">⚠ '+esc(t)+'</div>').join("") +
      note +
      ruleSections + fallbackSection + deferredSection +
      '<p class="rp-note">依次连接各规则默认展开的子规则 4、「剩余顺序」与「暂时暂停使用」，就是整个路由组的最终顺序。前三条子规则依次缩小候选，没有数据的稳定放在本规则末尾；已知数据并列时按规则比较到期时间。预览包含页面上没保存的改动，不代表插件后台最后保存的状态。</p>' +
      '<p class="rp-note">最后一列按这个组的能力来源同时显示分数和名次，例如「90/排名1」：斜线前是分数，总能力指数的分数就是续航页显示的那个值（含人工分）；斜线后是最近 1 年发布模型中的排名，名次越小越优。缺一项就只显示另一项。</p>' +
      '<p class="rp-note">预览按模型逐个计算；magpie 运行时以供应商为单位选择账号与上游，不能在供应商内指定具体模型。最终请求使用哪个模型由供应商配置决定。</p>' +
      '<p class="rp-note">magpie 路由组页面对插件方案不会运行本插件策略，只按成员的列出顺序显示；那里的顺序不是这里的实际顺序。实际顺序由本页按当前额度数据临时计算，刷新后可能变化。</p>';
    if (previewState.locked) det.innerHTML += '<p class="rp-note">这是从路由组页打开的预览：只显示当前这个组和它的路由方式；成员按 magpie 里已保存的组成员计算，页面上没保存的模型勾选不会体现在这里。</p>';
  }

  function openRoutePreview(scheme, options) {
    const o = options || {};
    clearTimeout(previewState.timer);
    previewState.scheme = scheme;
    previewState.locked = o.group != null;
    previewState.native = !!o.native;
    previewState.draft = o.draft || null;
    previewState.group = o.group != null ? String(o.group) : null;
    previewState.loading = false;
    $("#routePreview").hidden = false;
    renderRoutePreviewBody();
    $("#rpClose").focus({ preventScroll: true });
  }
  function closeRoutePreview() {
    clearTimeout(previewState.timer);
    $("#routePreview").hidden = true;
    previewState.scheme = null;
    previewState.group = null;
    previewState.loading = false;
    previewState.locked = false;
    previewState.native = false;
    previewState.draft = null;
  }
  $("#routePreview").addEventListener("click", (e) => {
    if (e.target === $("#routePreview") || e.target.closest("#rpClose")) { closeRoutePreview(); return; }
    const item = e.target.closest("[data-rp]");
    if (!item || previewState.locked) return;
    const id = item.dataset.rp;
    if (previewState.group === id && !previewState.loading) return;
    clearTimeout(previewState.timer);
    previewState.group = id;
    previewState.loading = true;
    renderRoutePreviewBody();
    // 延迟一拍让 spinner 先绘制；真正顺序在回调里即时计算，不提前缓存结果。
    previewState.timer = setTimeout(() => {
      previewState.loading = false;
      renderRoutePreviewBody();
    }, 40);
  });
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#routePreview").hidden) { e.preventDefault(); closeRoutePreview(); }
  });

  $("#cards").addEventListener("input", (e) => {
    const nm = e.target.closest('input[data-act="rename"]'); if (!nm) return;
    const card0 = nm.closest("[data-card]");
    const s = schemeOf(card0.dataset.card); if (!s || s.builtin) return;
    s.name = nm.value.slice(0, 40); markScheme(s);
    const card = card0;
    const errors = schemeErrors(s);
    // 名字本身不合规时先说清楚，别等点保存才报错。
    const nameBad = schemeNameError(s.name, s.id);
    nm.classList.toggle("invalid", !!nameBad);
    nm.setAttribute("aria-invalid", nameBad ? "true" : "false");
    if (nameBad) nm.title = nameBad; else nm.removeAttribute("title");
    let hint = card.querySelector(".name-error");
    if (nameBad) {
      if (!hint) { hint = document.createElement("div"); hint.className = "name-error"; card.querySelector(".card-head").after(hint); }
      hint.textContent = nameBad;
    } else if (hint) hint.remove();
    let save = card.querySelector('[data-act="save"]');
    if (!save) {
      // 第一次编辑才出现「保存」按钮；不重画卡片，避免输入框失焦。
      save = document.createElement("button");
      save.className = "btn primary";
      save.type = "button";
      save.dataset.act = "save";
      save.textContent = "保存";
      const del = card.querySelector('[data-act="del"]');
      if (del) del.before(save); else card.querySelector(".card-head").appendChild(save);
      if (!card.querySelector(".unsaved")) {
        const u = document.createElement("span");
        u.className = "unsaved"; u.textContent = "未保存";
        card.querySelector(".card-head .spacer")?.before(u);
      }
    }
    save.disabled = errors.length > 0;
  });
  let dragScheme = "", dragIndex = -1;
  $("#cards").addEventListener("dragstart", (e) => {
    const step = e.target.closest("[data-step]"), card = e.target.closest("[data-card]");
    if (!step || !card || !schemeOf(card.dataset.card)) { e.preventDefault(); return; }
    dragScheme = card.dataset.card; dragIndex = Number(step.dataset.step); step.classList.add("dragging"); e.dataTransfer.effectAllowed = "move";
  });
  $("#cards").addEventListener("dragover", (e) => { if (e.target.closest("[data-step]")) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } });
  $("#cards").addEventListener("drop", (e) => {
    const step = e.target.closest("[data-step]"), card = e.target.closest("[data-card]");
    if (!step || !card || card.dataset.card !== dragScheme) return;
    e.preventDefault(); const s = schemeOf(dragScheme), to = Number(step.dataset.step);
    if (s && dragIndex >= 0 && dragIndex !== to) { const moved = s.steps.splice(dragIndex, 1)[0]; s.steps.splice(to, 0, moved); markScheme(s); }
    dragIndex = -1; dragScheme = ""; renderRules();
  });
  $("#cards").addEventListener("dragend", () => { dragIndex = -1; dragScheme = ""; renderRules(); });
  $("#addScheme").addEventListener("click", () => {
    const name = nextSchemeName();
    const s = { id: "s-" + Math.random().toString(36).slice(2, 10), name, builtin: false, enabled: true, slug: name, steps: [newStep()] };
    state.schemes.push(s); state.unsavedSchemes.add(s.id); state.openSchemes.add(s.id); touchConfig(); renderRules();
    toast("已新建方案「" + s.name + "」");
  });

  // ── 路由组批量方案 ──────────────────────────────────
  const GROUP_MODES = [["model","按模型名"],["price","按高、中、低三档价格"],["ability","按强、中、弱三档能力排名"],["intelligence","按模型智力排名（综合 + 6 维，仅收录模型）"],["productivity","按应用场景排名（综合 + 6 维，仅收录模型）"]];
  const REASONING_LEVELS = ["none","minimal","low","medium","high","xhigh","max"];
  function cleanGroupPlans() {
    return state.groupPlans.map((p) => ({ id:p.id, name:p.name, mode:p.mode, useGroups:p.useGroups===true, collapsed:p.collapsed!==false,
      selectedGroupIds:p.selectedGroupIds||null, config:p.config||{} }));
  }
  // magpie 的路由方式 ID 只能是 ASCII（strategyName 校验 ^[A-Za-z0-9][A-Za-z0-9._-]*$），
  // 而且它显示的是 "<插件前缀>/<键>"、不读策略自己的名字。前缀由 magpie 按
  // 插件来源决定：npm/git 安装是包名 magpie-intelligent-routing，文件夹安装是
  // 文件夹名（开发目录里是 IR）。宿主在 data.routingPrefix 里把真实前缀交给页面。
  function pluginRoutingPrefix() {
    const raw = String(state.data?.routingPrefix || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return raw || "IR";
  }
  function schemeRoutingId(slug) {
    const s = String(slug || "").trim();
    return s ? pluginRoutingPrefix() + "/" + s : "";
  }
  function schemeSlugOf(id) {
    const raw = String(id == null ? "" : id).trim();
    if (!raw) return "";
    for (const head of [...new Set([pluginRoutingPrefix(), "IR", "magpie-intelligent-routing"])]) {
      const part = head + "/";
      if (raw.startsWith(part)) return raw.slice(part.length);
    }
    if (!raw.includes("/") && state.schemes.some((s) => String(s.slug) === raw)) return raw;
    return "";
  }
  function routeDisplay(id) {
    const raw = String(id == null ? "" : id);
    if (!raw) return "按顺序";
    const slug = schemeSlugOf(raw);
    if (slug) {
      const hit = state.schemes.find((x) => String(x.slug).toLowerCase() === slug.toLowerCase());
      if (hit && hit.name) return hit.name;
      // 旧键显示新名：endurance 是 smart 的前身；压缩策略不是方案，按它的名字显示。
      if (slug.toLowerCase() === "smart" || slug === "endurance") return "smart";
      if (slug.toLowerCase() === "ircompact") return "压缩续航优先";
      // 方案被删掉或键对不上：说实话，别拿别的名字糊过去。
      return "未识别的方案（" + slug + "）";
    }
    if (/^(endurance|smart)$/i.test(raw)) return "smart";
    const builtin = { order: "按顺序", rotate: "轮询", usage: "用量", pace: "周期续航", weight: "权重", free: "免费优先" };
    return builtin[raw] || raw;
  }
  // magpie 可能把路由方式存成裸 slug（例如 "endurance"），旧页面也可能留下
  // "IR/<slug>"。下拉框的选项键统一是当前真实前缀 + "/<slug>"，这里折算，
  // 否则明明在用这个方案却选不中任何一项。
  function routeValue(raw) {
    const v = String(raw == null ? "" : raw);
    const slug = schemeSlugOf(v);
    if (slug) {
      const hit = state.schemes.find((s) => String(s.slug).toLowerCase() === slug.toLowerCase());
      if (hit) return schemeRoutingId(hit.slug);
      if (slug.toLowerCase() === "smart" || slug === "endurance") return schemeRoutingId("smart");
      return schemeRoutingId(slug);
    }
    if (/^(endurance|smart)$/i.test(v)) return schemeRoutingId("smart");
    if (state.schemes.some((s) => s.slug === v)) return schemeRoutingId(v);
    return v;
  }

  const groupModelDrafts = new Map(), groupSettingDrafts = new Map(), groupProviderDrafts = new Map();
  const groupSettingsOpen=new Set();
  $("#groupPlans").addEventListener("toggle",e=>{const panel=e.target.closest?.("details[data-group-settings]");if(!panel)return;const id=panel.dataset.groupSettings;if(panel.open)groupSettingsOpen.add(id);else groupSettingsOpen.delete(id);},true);
  const GROUP_LIST_KEYS = new Set(["members","placed","match","levels","off","fast","ultra","classifierMore"]);
  const GROUP_JSON_KEYS = new Set(["rules","weights","effortMaps"]);
  const GROUP_NUMBER_KEYS = new Set(["context","firstToken","patience","compact"]);
  const GROUP_BOOL_KEYS = new Set(["unlists","hidden","sink","noSink","classifyImage","disabled"]);
  const groupFilterDrafts=new Map();
  // 过滤开关会立即保存；连续点两个开关时合并成一次请求，宿主忙时稍后重试。
  const groupFilterSaveTimers=new Map();
  const groupMemberRefsDrafts=new Map();
  // 「全选」草稿：勾了面板顶部全选的组，这个标记就是 true。
  // 它和供应商/系列小全选是两回事：小全选只是批量勾选，不会改这个标记。
  const groupSelectAllDrafts=new Map();
  const isIRGroupId=id=>typeof id==="string"&&id.startsWith("ir-");
  // 压缩组由「压缩模型设置」维护，不在路由组页出现，避免两条写入口互相覆盖。
  const COMPRESS_NOTE="IR 插件：上下文压缩模型（自动维护）";
  const isManagedGroup=g=>isIRGroupId(g?.id)&&g?.hidden!==true&&g?.note!=="IR 插件：上下文压缩模型（自动维护）";
  function groupBaseSelection(g) {
    const gid=String(g.id);
    // 「全选」模式的基准选择就是整份模型库：库之后新增的条目也算勾上，
    // 所以不能拿保存下来的那串 ID 当基准（那样新模型会静默漏掉）。
    const allOn=typeof groupSelectAllDrafts!=="undefined"?(groupSelectAllDrafts.has(gid)?groupSelectAllDrafts.get(gid)===true:state.data?.groupModelSelectAll?.[gid]===true):state.data?.groupModelSelectAll?.[gid]===true;
    if(allOn)return [...new Set([...(state.data?.groupModelSelections?.[gid]||[]),...(state.data?.modelLibraryEntries||[]).map(m=>String(m.id)).filter(Boolean)])];
    const saved=state.data?.groupModelSelections||{},id=String(g.id);
    if(Object.prototype.hasOwnProperty.call(saved,id))return saved[id]||[];
    const refs=new Set(groupResolvedView(g).models.map(x=>groupCanonicalRef(x.placed)));
    return [...new Set((state.data?.rows||[]).flatMap(r=>(r.models||[]).filter(m=>refs.has(r.providerId+"/"+(m.id||m.apiId))).map(m=>m.realModel?.id||m.libraryId)).filter(Boolean))];
  }
  const groupMemberFields=new Set(["members","placed","match","off","fast","ultra","pick","review","weights","effortMaps","rules","classifier","classifierMore"]);
  const groupSchema=()=>(state.data?.groupSettingsSchema||[]).filter(x=>!groupMemberFields.has(x.key));
  function groupSettingValue(g,k) {return groupSettingDrafts.get(String(g.id))?.[k]??(k==="abilitySource"?groupAbilitySource(g):k==="sinkMode"?(g.sink?"sink":g.noSink?"":"def"):g[k]??({routing:"",affinity:"",unlists:false,firstToken:0,patience:0,noReroute:false,effort:"",speed:"",levels:[]}[k]));}
  function groupSettingField(g,k) {
    const spec=groupSchema().find(x=>x.key===k);if(!spec)return "";
    const value=groupSettingValue(g,k),attr=' data-group-field="'+esc(k)+'" data-group-id="'+esc(g.id)+'"';let ctl;
    let choices=spec.choices||[];if(k==="routing")choices=choices.concat(state.schemes.filter(s=>s.enabled!==false).map(s=>({value:schemeRoutingId(s.slug),label:s.name})));
    if(spec.type==="segments"||spec.type==="multi")ctl='<div class="native-segments">'+choices.map(c=>{const on=spec.type==="multi"?(value||[]).includes(c.value):(k==="routing"?routeValue(value)===String(c.value):String(value??"")===String(c.value));return '<button type="button" class="btn native-pill'+(on?" on":"")+'" data-group-choice="'+esc(k)+'" data-group-id="'+esc(g.id)+'" data-value="'+esc(JSON.stringify(c.value))+'" aria-pressed="'+on+'">'+esc(c.label)+'</button>';}).join("")+'</div>';
    else if(k==="context") {const mode=Number(value)===-1?"smallest":Number(value)>0?"custom":"largest";ctl='<div class="native-segments">'+[["largest","最大模型的"],["smallest","最小模型的"],["custom","自定义"]].map(([v,label])=>'<button type="button" class="btn native-pill'+(mode===v?" on":"")+'" data-group-context="'+v+'" data-group-id="'+esc(g.id)+'" aria-pressed="'+(mode===v)+'">'+label+'</button>').join("")+'</div>'+(mode==="custom"?'<input'+attr+' type="number" min="1" value="'+esc(value)+'" aria-label="自定义上下文窗口">':"");}
    else if(k==="firstToken") {const preset=[0,-1,30,60,120],mode=preset.includes(Number(value)||0)?Number(value)||0:"custom";ctl='<div class="native-segments">'+choices.map(c=>'<button type="button" class="btn native-pill'+(mode===c.value?" on":"")+'" data-group-first="'+esc(c.value)+'" data-group-id="'+esc(g.id)+'" aria-pressed="'+(mode===c.value)+'">'+esc(c.label)+'</button>').join("")+'</div>'+(mode==="custom"?'<input data-group-first-minutes="'+esc(g.id)+'" type="number" min="0.01" step="0.01" value="'+esc(Number((Number(value)/60).toFixed(2)))+'" aria-label="分钟"> 分钟':"");}
    else if(k==="id")ctl='<div class="group-id-input"><span>ir-</span><input'+attr+' type="text" value="'+esc(String(value||g.id).slice(3))+'" aria-label="路由组 ID 后缀" pattern="[a-z0-9][a-z0-9._-]*"></div>';
    else ctl='<input'+attr+' type="'+(spec.type==="number"?"number":"text")+'" value="'+esc(spec.type==="number"&&(!value||value===0)?"":value??"")+'"'+(k==="context"?' placeholder="272000（默认 272K）"':spec.type==="number"?' placeholder="magpie 默认"':"")+(spec.type==="readonly"?" readonly":"")+'>';
    const note=k==="abilitySource"?'<p class="setting-note">任意 IR 路由方式中的强、中、弱、最聪明和每账户最强均按本组所选维度比较；同组所有方案共用，保存后生效。可按排名或分数判定强弱，续航页能力指数不变。</p>':"";
    return '<div class="native-setting"><label>'+esc(spec.label)+'</label><div>'+ctl+note+'</div></div>';
  }
  // magpie 的组成员 = members 里点名的 + match 规则匹配到的，嵌套组（group/<id>）再展开。
  // 宿主已经把这些解析进 previewGroups（含 source/staleMembers），页面照它显示；
  // 以前这里只数 members ∪ placed，match 组就全显示成 0 个模型。
  function groupResolvedView(g) {
    const hit=(state.data?.previewGroups||[]).find(x=>String(x.id)===String(g.id));
    if(hit&&Array.isArray(hit.models))return {models:hit.models,staleMembers:Array.isArray(hit.staleMembers)?hit.staleMembers:[]};
    // 旧宿主没有 previewGroups：至少把点名的成员显示出来，别把整组藏成 0。
    return {models:[...new Set([...(g.members||[]),...(g.placed||[])])].map(ref=>({placed:ref,source:"named",via:null})),staleMembers:[]};
  }
  // 比较/删除用 canonical provider/内部模型 ID，兼容旧 apiId 引用和 effort 后缀。
  function groupCanonicalRef(raw) {
    const s=String(raw||"").trim().replace(/^magpie\//,"");if(s.startsWith("group/"))return s;
    const base=s.replace(/:(?:none|minimal|low|medium|high|xhigh|max)(?:\+(?:none|minimal|low|medium|high|xhigh|max))*$/i,"");
    const rows=state.data?.rows||[];
    for(const r of rows)for(const m of r.models||[])if(base===r.providerId+"/"+(m.id||m.apiId))return base;
    const aliases=new Set();
    for(const r of rows)for(const m of r.models||[])if(base===r.providerId+"/"+m.apiId)aliases.add(r.providerId+"/"+(m.id||m.apiId));
    if(aliases.size===1)return [...aliases][0];
    return base;
  }
  function groupDraftView(g) {
    const id=String(g.id),selected=groupModelDrafts.get(id)||groupBaseSelection(g),filters=groupFilterDrafts.get(id)||state.data?.groupModelFilters?.[id]||{};
    const models=(state.data?.rows||[]).filter(r=>!r.off&&!r.disabled).flatMap(r=>(r.models||[]).filter(m=>!m.off&&!m.disabled).map(m=>({ref:r.providerId+"/"+(m.id||m.apiId),display:providerModelLabel(m)+" · "+(r.providerName||r.providerId),m})));
    const byRef=new Map();for(const x of models)if(!byRef.has(x.ref))byRef.set(x.ref,x);
    const allowed=m=>!m.off&&!m.disabled&&!(filters.noChat&&m.callLimit==="chat")&&!(filters.imageOnly&&m.magpieSupportsImage!==true);
    const ageAllowed=filters.filter===true?new Set(groupPickerModels(state.data?.modelLibraryEntries||[],"",Date.now(),{filter:true,months:filters.months}).map(m=>m.id)):null;
    const picked=new Set(models.filter(x=>selected.includes(x.m.realModel?.id||x.m.libraryId)&&allowed(x.m)&&(filters.filter!==true||ageAllowed.has(x.m.realModel?.id||x.m.libraryId))).map(x=>x.ref));
    const owned=new Set((state.data?.groupModelOwnership?.[id]||[]).map(groupCanonicalRef)),off=new Set((g.off||[]).map(groupCanonicalRef));
    const resolved=groupResolvedView(g),external=[...new Set(resolved.models.map(x=>groupCanonicalRef(x.placed)).filter(ref=>ref&&byRef.has(ref)&&!owned.has(ref)&&!off.has(ref)))];
    let chips=external.map(ref=>({ref,source:"external"})).concat([...picked].filter(ref=>!external.includes(ref)&&!off.has(ref)).map(ref=>({ref,source:"picked"})));
    const memberDraft=groupMemberRefsDrafts.get(id);if(memberDraft){const keep=new Set(memberDraft);chips=chips.filter(c=>keep.has(c.ref));}
    // 有效模型常显：本组/原生添加蓝色，未添加随后，被过滤的红框并排最后。
    const externalRefs=new Set(chips.filter(c=>c.source==="external").map(c=>c.ref));
    const pickedRefs=new Set(chips.filter(c=>c.source==="picked").map(c=>c.ref));
    const filteredOut=m=>(filters.noChat&&m.callLimit==="chat")||(filters.imageOnly&&m.magpieSupportsImage!==true);
    // 同一供应商的多个账号可暴露同一个 provider/model；展示按每条有效模型记录列出，
    // 不能按 ref 合并成一条。refs/chips 仍去重，组员写入和实际路由语义不变。
    const list=[];
    const add=(ref,state)=>list.push({ref,state});
    for(const x of models){
      if(filteredOut(x.m))add(x.ref,"filtered");
      else if(externalRefs.has(x.ref))add(x.ref,"external");
      else if(pickedRefs.has(x.ref)&&!off.has(x.ref))add(x.ref,"picked");
      else add(x.ref,"idle");
    }
    const order={picked:0,external:1,idle:2,filtered:3};
    list.sort((a,b)=>order[a.state]-order[b.state]);
    return {id,selected,filters,models,byRef,refs:chips.map(c=>c.ref),chips,picked,list};
  }
  function groupChanged(g) {
    const id=String(g.id),v=groupDraftView(g),base=groupBaseSelection(g);
    // 「全选」标记本身也是改动：全选组的勾选集合等于整份库，
    // 集合比较分不出「刚勾上全选」和「本来就是全选」，必须单独比标记。
    const selectAllDraft=typeof groupSelectAllDrafts!=="undefined"?groupSelectAllDrafts.get(id):undefined,savedSelectAll=state.data?.groupModelSelectAll?.[id]===true;
    return groupMemberRefsDrafts.has(id)||JSON.stringify(v.selected)!==JSON.stringify(base)||JSON.stringify(groupProviderDrafts.get(id)||state.data?.groupModelProviders?.[id]||{})!==JSON.stringify(state.data?.groupModelProviders?.[id]||{})||JSON.stringify(v.filters)!==JSON.stringify(state.data?.groupModelFilters?.[id]||{})||(selectAllDraft!=null&&selectAllDraft!==savedSelectAll)||Object.keys(groupSettingDrafts.get(id)||{}).some(k=>JSON.stringify(groupSettingDrafts.get(id)[k])!==JSON.stringify(groupSettingValue({...g,id:"__base"},k)));
  }
  // 路由组页的「预览路由顺序」：组和路由方式都已确定，只画这个组的详情。
  function groupPreviewScheme(g) {
    const raw = String(groupSettingValue(g, "routing") ?? "");
    let slug = schemeSlugOf(raw);
    if (!slug && /^(endurance|smart)$/i.test(raw)) slug = "smart";
    if (!slug) return null;
    return state.schemes.find((s) => String(s.slug).toLowerCase() === slug.toLowerCase()) || null;
  }
  function openGroupRoutePreview(id) {
    const g = (state.data?.currentGroups || []).find((x) => String(x.id) === String(id) && isManagedGroup(x));
    if (!g) return;
    const draft = groupSettingDrafts.get(String(id));
    const scheme = groupPreviewScheme(g);
    if (!scheme) { openRoutePreview({ name: routeDisplay(groupSettingValue(g, "routing")) }, { group: id, native: true }); return; }
    openRoutePreview(scheme, { group: id, draft: { abilitySource: draft?.abilitySource } });
  }
  function renderExistingGroups(box) {
    for(const details of box.querySelectorAll?.("details[data-group-settings]")||[]){const id=details.dataset.groupSettings;if(details.open)groupSettingsOpen.add(id);else groupSettingsOpen.delete(id);}
    const groups=(state.data?.currentGroups||[]).filter(isManagedGroup);
    box.innerHTML=groups.map(g=>{const v=groupDraftView(g),disabled=groupSettingDrafts.get(v.id)?.disabled??g.disabled;
      const chipTitle={picked:"在「添加模型」里勾选并加入本组的模型；取消勾选请点「添加模型」",external:"Magpie 添加的模型；不会因插件选择不匹配而删除",idle:"已启用但还没加进本组的模型",filtered:"被「禁止添加仅聊天模型」或「仅添加支持图片输入的模型」过滤，不会加入本组"};
      const chips=v.list.map(c=>'<span class="group-chip '+c.state+'" title="'+esc(chipTitle[c.state]||"")+'">'+esc(v.byRef.get(c.ref)?.display||c.ref)+(c.state==="external"?'<button type="button" data-group-external-remove="'+esc(c.ref)+'" data-group-id="'+esc(v.id)+'" aria-label="删除模型 '+esc(c.ref)+'">✕</button>':"")+'</span>').join("");
      const clearModels=(v.chips.some(c=>c.source==="external")||groupMemberRefsDrafts.has(v.id))?'<button type="button" class="btn danger-text" data-group-clear-models="'+esc(v.id)+'">删除所有模型</button>':"";
      const head='<div class="card-head group-head"><div class="group-head-row"><h3>'+esc(groupSettingValue(g,"name")||g.id)+'</h3><span class="dim" title="在全部设置中修改 ID 后缀；ir- 前缀固定">'+esc(g.id)+'</span><span class="dim">'+v.refs.length+' 个模型</span><span class="spacer"></span><button class="btn" data-group-add="'+esc(v.id)+'">添加模型</button><button class="btn primary" data-group-model-save="'+esc(v.id)+'"'+(groupChanged(g)?"":" hidden")+'>保存</button>'+clearModels+'<button type="button" class="btn danger-text" data-group-delete="'+esc(v.id)+'"'+(pendingJobs.has("groupsEdit")?" disabled":"")+'>删除路由组</button><button type="button" class="switch'+(!disabled?" on":"")+'" aria-label="启用路由组 '+esc(g.name||g.id)+'" aria-checked="'+(!disabled)+'" data-group-enable="'+esc(v.id)+'"></button></div>'+
        '<div class="group-head-row group-head-tools"><label class="group-filter" title="勾选后不添加 调用限制为仅聊天的模型"><input type="checkbox" data-group-filter="noChat" data-group-id="'+esc(v.id)+'"'+(v.filters.noChat?" checked":"")+'>禁止添加仅聊天模型</label><label class="group-filter"><input type="checkbox" data-group-filter="imageOnly" data-group-id="'+esc(v.id)+'"'+(v.filters.imageOnly?" checked":"")+'>仅添加支持图片输入的模型</label><button type="button" class="btn" data-group-preview="'+esc(v.id)+'">预览路由顺序</button></div></div>';
      const shadowHtml=(g.ruleShadowNotices||[]).map(t=>'<div class="rp-warn" role="note">⚠ '+esc(t)+'</div>').join("");
      return '<section class="card existing-group" data-existing-group="'+esc(v.id)+'">'+head+shadowHtml+'<div class="plan-body"><div class="group-preview">'+chips+'</div><details class="native-settings-panel" data-group-settings="'+esc(v.id)+'"'+(groupSettingsOpen.has(v.id)?" open":"")+'><summary><span class="settings-gear">⚙</span>全部设置<span class="dim">名称、备注、路由与推理档位</span><span class="settings-chevron">⌄</span></summary><div class="group-settings">'+groupSchema().map(x=>groupSettingField(g,x.key)).join("")+'</div></details></div></section>';
    }).join("")||'<div class="empty-card">还没有可见的 ir- 路由组</div>';
  }
  function groupModelReleasedAt(model) {
    const raw=Number(model?.releasedAt);
    if(Number.isFinite(raw)&&raw>0)return raw<1e12?raw*1000:raw;
    const date=Date.parse(String(model?.releaseDate||model?.publishedAt||""));
    return Number.isFinite(date)?date:null;
  }
  // 仅新建路由组初始化最近 6 个月；面板读取本组保存的过滤开关与月份。
  // 勾选“过滤N个月前的模型”控制是否启用，
  // N 是 1–100 的整数输入。搜索只在当前过滤范围内查找，取消过滤后才看全部模型。
  function groupPickerMonths(value) {
    if(String(value??"").trim()==="")return 6;
    const n=Number(value);
    if(!Number.isFinite(n))return 6;
    return Math.min(100,Math.max(1,Math.trunc(n)));
  }
  function groupPickerCutoff(now,months) {
    const cutoff=new Date(now),day=cutoff.getDate();
    cutoff.setDate(1);cutoff.setMonth(cutoff.getMonth()-months);
    const lastDay=new Date(cutoff.getFullYear(),cutoff.getMonth()+1,0).getDate();
    cutoff.setDate(Math.min(day,lastDay));
    return cutoff.getTime();
  }
  function groupPickerModels(entries,query="",now=Date.now(),options={}) {
    const q=String(query||"").trim().toLowerCase();
    const filter=options.filter!==false,months=groupPickerMonths(options.months??6);
    const cutoff=groupPickerCutoff(now,months);
    return entries.filter(m=>{
      const searchable=[m.id,m.canonicalModelId,m.name,m.providerId,m.providerName].join(" ").toLowerCase();
      if(q&&!searchable.includes(q))return false;
      if(!filter)return true;
      const released=groupModelReleasedAt(m);
      return released!=null&&released>=cutoff&&released<=now;
    });
  }
  function modelSeriesInfo(model) {
    const suffixWords = new Set(["health", "healthcare", "preview", "priview", "prime", "next", "legal", "latest", "fast", "ultraspeed", "mopd", "vl", "omni", "instruct", "vision", "highspeed", "full", "open", "chat", "audio", "image", "multimodal", "search", "research", "tools", "tool"]);
    const tierWords = new Set(["luna", "astra", "neon", "pro", "flash", "lite", "max", "ultra", "mini", "plus", "turbo", "turbol", "sol", "terra", "small", "medium", "large", "air", "bolt", "super", "nano", "spark", "cyber"]);
    const text = typeof model === "string" ? model : String(model?.name || model?.id || model?.canonicalModelId || "");
    const tokens = text.replace(/[^\p{L}\p{N}.]+/gu, " ").split(/\s+/).map((token) => token.replace(/^\.+|\.+$/g, "")).filter(Boolean);
    const standard = { vendor: null, version: null, series: null, tier: null, label: "标准系列", key: "standard" };
    if (!tokens.length) return standard;
    const wordKey = (token) => String(token || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const isParamTier = (token) => /^\d+(?:\.\d+)?[bt]$/i.test(token);
    const isArchSuffix = (token) => /^[a-z]\d+[a-z]*[bt]$/i.test(token) || /^\d+[a-z]\d+[bt]$/i.test(token);
    const isVersionToken = (token) => {
      if (isParamTier(token) || isArchSuffix(token)) return false;
      return /^v?\d+(?:\.\d+)?$/i.test(token) || /^v\d+[a-z0-9.]*$/i.test(token) || /^[a-z]+\d+(?:\.\d+)?[a-z]*$/i.test(token) || /^\d+[a-z][a-z0-9.]*$/i.test(token);
    };
    const splitVersionToken = (token) => {
      const numeric = token.match(/^(v?\d+(?:\.\d+)?)([a-z].*)$/i);
      if (numeric) return [numeric[1], numeric[2]];
      const alpha = token.match(/^([a-z]+\d+(?:\.\d+)?)([a-z].*)$/i);
      return alpha ? [alpha[1], alpha[2]] : [token, null];
    };
    const isTierCandidate = (token) => {
      if (isParamTier(token)) return true;
      const key = wordKey(token);
      if (!key || suffixWords.has(key) || isArchSuffix(token) || /^\d+$/.test(key)) return false;
      return /\d/.test(key) ? tierWords.has(key) : true;
    };
    let vendor = tokens[0], version = null, attached = false;
    const attachedExtra = [];
    const firstAttached = vendor.match(/^([\p{L}]+?)(\d.*)$/u);
    if (firstAttached) {
      const rest = firstAttached[2].match(/^(\d+(?:\.\d+)?)(.*)$/);
      if (rest) { vendor = firstAttached[1]; version = rest[1]; attached = true; if (rest[2]) attachedExtra.push(rest[2]); }
    }
    let seriesToken = null, candidates = [];
    if (attached) {
      candidates = attachedExtra.map((token) => ({ token })).concat(tokens.slice(1).map((token) => ({ token })));
    } else {
      let versionIndex = -1, versionExtra = null;
      for (let i = 1; i < tokens.length; i++) {
        if (!isVersionToken(tokens[i])) continue;
        versionIndex = i;
        const split = splitVersionToken(tokens[i]); version = split[0]; versionExtra = split[1]; break;
      }
      const segmentEnd = versionIndex >= 0 ? versionIndex : tokens.length;
      const segment = tokens.slice(1, segmentEnd).map((token, offset) => ({ token, index: offset + 1 }));
      const seriesEntry = segment.find((entry) => !isParamTier(entry.token) && !isArchSuffix(entry.token));
      if (seriesEntry) seriesToken = seriesEntry.token;
      candidates = tokens.slice(1).map((token, offset) => ({ token, index: offset + 1 }))
        .filter((entry) => entry.index !== versionIndex && entry.token !== seriesToken);
      if (versionExtra) candidates.unshift({ token: versionExtra });
    }
    let tierToken = candidates.find((entry) => isTierCandidate(entry.token))?.token || null;
    if (seriesToken && tierToken && wordKey(seriesToken) === wordKey(tierToken)) tierToken = null;
    const parts = [];
    if (seriesToken) parts.push(seriesToken + "系列");
    if (tierToken) parts.push(tierToken + "系列");
    return { vendor, version, series: seriesToken, tier: tierToken, label: parts.length ? parts.join(" ") : "标准系列", key: [seriesToken ? wordKey(seriesToken) : null, tierToken ? wordKey(tierToken) : null].filter(Boolean).join("|") || "standard" };
  }
  function groupModelOutputPrice(m) {
    const value = Number.isFinite(m?.outputPrice) ? m.outputPrice : Number.isFinite(m?.prices?.usd?.output) ? m.prices.usd.output : Number.isFinite(m?.prices?.cny?.output) ? m.prices.cny.output : Number.isFinite(m?.cost?.output) ? m.cost.output : null;
    return value != null && Number.isFinite(value) ? value : null;
  }
  function groupSeriesBuckets(models) {
    const byKey = new Map();
    for (const m of models) {
      const info = modelSeriesInfo(m);
      if (!byKey.has(info.key)) byKey.set(info.key, { id: info.key, label: info.label, series: info.series, tier: info.tier, models: [], latestAt: -1, latestOutputPrice: null });
      const bucket = byKey.get(info.key);
      const at = groupModelReleasedAt(m) ?? -1;
      if (!bucket.models.length || at > bucket.latestAt) { bucket.latestAt = at; bucket.latestOutputPrice = groupModelOutputPrice(m); }
      bucket.models.push(m);
    }
    return [...byKey.values()].sort((a, b) => (b.latestOutputPrice ?? -Infinity) - (a.latestOutputPrice ?? -Infinity) || b.latestAt - a.latestAt || a.label.localeCompare(b.label, "zh"));
  }
  function groupProviderBuckets(entries) {    const buckets=new Map();
    for(const m of entries){const key=m.providerId||m.providerName||"unknown";if(!buckets.has(key))buckets.set(key,{id:key,name:m.providerName||key,models:[]});buckets.get(key).models.push(m);}
    const best=g=>Math.min(Infinity,...g.models.map(m=>{const rank=m.abilityRanks?.abilityIndex;return Number.isInteger(rank)&&rank>0?rank:Infinity;}));
    const latest=g=>Math.max(0,...g.models.map(m=>Number(m.releasedAt)||Date.parse(m.releaseDate||"")||0));
    return [...buckets.values()].sort((a,b)=>best(a)-best(b)||latest(b)-latest(a)||a.id.localeCompare(b.id)).map(g=>{const sorted=g.models.sort(newestModelFirst);return {...g,models:sorted,series:groupSeriesBuckets(sorted)};});
  }
  function updateGroupSave(id) {const g=state.data?.currentGroups?.find(g=>String(g.id)===id);const button=document.querySelector('[data-group-model-save="'+CSS.escape(id)+'"]');if(button&&g)button.hidden=!groupChanged(g);}
  function groupSelectProvider(picked,providerModels,on) {const next=new Set(picked);for(const m of providerModels){if(on)next.add(m.id);else next.delete(m.id);}return next;}
  function groupProviderToggle(subscriptions,provider,enabled,providerModels) {return {...subscriptions,[provider]:{enabled,known:providerModels.map(m=>m.id)}};}
  function groupSeriesToggle(subscriptions,provider,seriesKey,enabled,seriesModels) {return {...subscriptions,[provider+"|"+seriesKey]:{enabled,known:seriesModels.map(m=>m.id),provider,seriesKey}};}
  function openGroupModelPicker(anchor,id) {
    const savedFilters=groupFilterDrafts.get(id)||state.data?.groupModelFilters?.[id]||{};
    openMenu(anchor,[]);const menu=$("#menu");menu.classList.add("group-model-picker");
    const input=document.createElement("input"),list=document.createElement("div"),head=document.createElement("div"),done=document.createElement("button");
    const filterLabel=document.createElement("label"),filterCheck=document.createElement("input"),monthsInput=document.createElement("input");
    const allLabel=document.createElement("label"),allCheck=document.createElement("input");
    head.className="group-picker-head";list.className="group-picker-list";input.type="search";input.className="model-search";input.placeholder="输入供应商、模型名";
    filterLabel.className="group-picker-filter";filterCheck.type="checkbox";filterCheck.checked=savedFilters.filter===true;filterCheck.setAttribute("aria-label","过滤指定月数前发布的模型");
    monthsInput.type="number";monthsInput.min="1";monthsInput.max="100";monthsInput.step="1";monthsInput.value=savedFilters.months==null?"":String(groupPickerMonths(savedFilters.months));monthsInput.className="group-picker-months";monthsInput.setAttribute("aria-label","过滤多少个月前的模型");
    filterLabel.append(filterCheck,document.createTextNode("过滤"),monthsInput,document.createTextNode("个月前的模型"));
    allLabel.className="group-picker-selectall";allCheck.type="checkbox";allCheck.setAttribute("aria-label","全选全部模型：模型库之后新增的模型也会自动跟上");allLabel.append(allCheck,document.createTextNode("全选"));
    const currentGroup=state.data?.currentGroups?.find(g=>String(g.id)===id&&isManagedGroup(g));if(!currentGroup){closeMenu();return;}
    const picked=new Set(groupModelDrafts.get(id)||groupBaseSelection(currentGroup)),expanded=new Set(),collapsedSeries=new Set();
    let subscriptions=JSON.parse(JSON.stringify(groupProviderDrafts.get(id)||state.data?.groupModelProviders?.[id]||{}));
    const allEntries=state.data?.modelLibraryEntries||[];
    // 「全选」标记的读写：草稿优先，没有草稿才用宿主持久化的值。
    // 顶部全选勾上之后，这个标记就是 true：宿主每次刷新都按它把整份模型库算进本组，
    // 模型库之后新增的条目、关掉「过滤 N 个月」，都不会把已勾的模型漏掉。
    const selectAllOn=()=>typeof groupSelectAllDrafts!=="undefined"?(groupSelectAllDrafts.has(id)?groupSelectAllDrafts.get(id)===true:state.data?.groupModelSelectAll?.[id]===true):state.data?.groupModelSelectAll?.[id]===true;
    const setSelectAll=on=>{if(typeof groupSelectAllDrafts!=="undefined")groupSelectAllDrafts.set(id,on===true);};
    // 取消勾选任何模型都表示「不再是全部都要」：清掉标记，
    // 否则宿主下次刷新会把刚被取消的模型又加回来。
    const dropSelectAll=()=>{if(selectAllOn())setSelectAll(false);};
    const providerKeyOf=m=>m.providerId||m.providerName||"unknown";
    const providerModelsOf=provider=>allEntries.filter(m=>providerKeyOf(m)===provider);
    const seriesModelsOf=(provider,seriesKey)=>allEntries.filter(m=>providerKeyOf(m)===provider&&modelSeriesInfo(m).key===seriesKey);
    const visibleEntries=()=>groupPickerModels(allEntries,input.value.trim(),Date.now(),{filter:filterCheck.checked,months:groupPickerMonths(monthsInput.value)});
    const remember=()=>{groupModelDrafts.set(id,[...picked]);groupProviderDrafts.set(id,subscriptions);if(typeof groupMemberRefsDrafts!=="undefined"&&groupMemberRefsDrafts.has(id)){const rows=state.data?.rows||[],owned=new Set(state.data?.groupModelOwnership?.[id]||[]),retained=groupMemberRefsDrafts.get(id).filter(ref=>!owned.has(ref)||rows.some(r=>(r.models||[]).some(m=>r.providerId+"/"+m.id===ref&&picked.has(m.realModel?.id||m.libraryId)))),refs=rows.flatMap(r=>(r.models||[]).filter(m=>picked.has(m.realModel?.id||m.libraryId)&&!m.off&&!m.disabled).map(m=>r.providerId+"/"+m.id));groupMemberRefsDrafts.set(id,[...new Set(retained.concat(refs))]);}updateGroupSave(id);};
    const rememberFilters=()=>{groupFilterDrafts.set(id,{...savedFilters,filter:filterCheck.checked,months:groupPickerMonths(monthsInput.value)});updateGroupSave(id);};
    const syncSelectAll=()=>{const visible=visibleEntries(),count=visible.filter(m=>picked.has(m.id)).length;allCheck.disabled=visible.length===0;allCheck.checked=visible.length>0&&count===visible.length;allCheck.indeterminate=count>0&&count<visible.length;};
    let positioned=false;
    const draw=()=>{const scrollTop=list.scrollTop||0;const staging=document.createElement("div");const q=input.value.trim().toLowerCase();let entries=visibleEntries();
      // 渲染、计数与批量选择共用过滤结果；隐藏选择保留但不参与当前操作。
      for(const g of groupProviderBuckets(entries)){
        const section=document.createElement("section"),heading=document.createElement("div"),check=document.createElement("input"),toggle=document.createElement("button"),autoLabel=document.createElement("label"),auto=document.createElement("input");
        section.className="group-provider-section";heading.className="group-provider-row";
        const providerModels=g.models,count=providerModels.filter(m=>picked.has(m.id)).length;
        check.type="checkbox";check.checked=count===providerModels.length&&count>0;check.indeterminate=count>0&&count<providerModels.length;check.setAttribute("aria-label","全选或取消 "+g.name+" 的所有模型");
        check.addEventListener("change",()=>{const next=groupSelectProvider(picked,providerModels,check.checked);picked.clear();for(const model of next)picked.add(model);if(!check.checked)dropSelectAll();subscriptions=groupProviderToggle(subscriptions,g.id,check.checked,providerModelsOf(g.id));remember();draw();});
        toggle.type="button";toggle.addEventListener("mousedown",e=>e.preventDefault());toggle.className="group-provider-toggle";toggle.textContent=(expanded.has(g.id)?"▾ ":"▸ ")+g.name+" · "+count+"/"+providerModels.length;toggle.setAttribute("aria-expanded",String(expanded.has(g.id)||!!q));toggle.addEventListener("click",()=>{if(expanded.has(g.id))expanded.delete(g.id);else expanded.add(g.id);draw();});
        auto.type="checkbox";auto.checked=subscriptions[g.id]?.enabled===true;auto.addEventListener("change",()=>{subscriptions=groupProviderToggle(subscriptions,g.id,auto.checked,providerModelsOf(g.id));remember();draw();});
        autoLabel.className="group-provider-auto";autoLabel.title="保存后，下次刷新自动添加该发布厂商新增的真实模型；仍遵循路由组过滤规则";autoLabel.append(auto,document.createTextNode("自动添加新发布模型"));heading.append(check,toggle,autoLabel);section.append(heading);
        if(expanded.has(g.id)||q)for(const series of g.series){
          const seriesSection=document.createElement("section"),seriesHeading=document.createElement("div"),seriesCheck=document.createElement("input"),seriesToggle=document.createElement("button"),seriesAutoLabel=document.createElement("label"),seriesAuto=document.createElement("input");
          seriesSection.className="group-series-section";seriesHeading.className="group-series-row";
          const seriesModels=series.models,seriesCount=seriesModels.filter(m=>picked.has(m.id)).length,seriesStateKey=g.id+"\u0000"+series.id,seriesOpen=!!q||!collapsedSeries.has(seriesStateKey),subKey=g.id+"|"+series.id;
          seriesCheck.type="checkbox";seriesCheck.checked=seriesCount===seriesModels.length&&seriesCount>0;seriesCheck.indeterminate=seriesCount>0&&seriesCount<seriesModels.length;seriesCheck.setAttribute("aria-label","全选或取消 "+series.label+" 的所有模型");
          seriesCheck.addEventListener("change",()=>{const next=groupSelectProvider(picked,seriesModels,seriesCheck.checked);picked.clear();for(const model of next)picked.add(model);if(!seriesCheck.checked)dropSelectAll();subscriptions=groupSeriesToggle(subscriptions,g.id,series.id,seriesCheck.checked,seriesModelsOf(g.id,series.id));remember();draw();});
          seriesToggle.type="button";seriesToggle.addEventListener("mousedown",e=>e.preventDefault());seriesToggle.className="group-series-toggle";seriesToggle.textContent=(seriesOpen?"▾ ":"▸ ")+series.label+" · "+seriesCount+"/"+seriesModels.length;seriesToggle.setAttribute("aria-expanded",String(seriesOpen));seriesToggle.addEventListener("click",()=>{if(collapsedSeries.has(seriesStateKey))collapsedSeries.delete(seriesStateKey);else collapsedSeries.add(seriesStateKey);draw();});
          seriesAuto.type="checkbox";seriesAuto.checked=subscriptions[subKey]?.enabled===true;seriesAuto.addEventListener("change",()=>{subscriptions=groupSeriesToggle(subscriptions,g.id,series.id,seriesAuto.checked,seriesModelsOf(g.id,series.id));remember();draw();});
          seriesAutoLabel.className="group-provider-auto group-series-auto";seriesAutoLabel.title="保存后，下次刷新自动添加该系列新增的真实模型；仍遵循路由组过滤规则";seriesAutoLabel.append(seriesAuto,document.createTextNode("自动添加新发布模型"));seriesHeading.append(seriesCheck,seriesToggle,seriesAutoLabel);seriesSection.append(seriesHeading);section.append(seriesSection);
          if(seriesOpen)for(const m of series.models){const row=document.createElement("label"),modelCheck=document.createElement("input"),label=document.createElement("span");row.className="group-model-option";modelCheck.type="checkbox";modelCheck.checked=picked.has(m.id);label.textContent=m.name+" · "+m.id;modelCheck.addEventListener("change",()=>{if(modelCheck.checked)picked.add(m.id);else{picked.delete(m.id);dropSelectAll();}remember();draw();});row.append(modelCheck,label);seriesSection.append(row);}
        }
        staging.append(section);
      }const empty=!staging.children.length,emptyText=q?"没有匹配的模型":filterCheck.checked?"没有近 "+groupPickerMonths(monthsInput.value)+" 个月发布的模型；取消勾选可查看全部模型":"没有模型";
      if(empty)staging.textContent=emptyText;
      // 一次性换上完整列表并保留同一像素视角；不重算菜单锚点、不聚焦新节点。
      list.replaceChildren(...staging.children);if(empty)list.textContent=emptyText;list.scrollTop=scrollTop;syncSelectAll();
      if(!positioned){positionPersistentMenu(anchor,menu);positioned=true;}
    };
    filterCheck.addEventListener("change",()=>{if(filterCheck.checked)monthsInput.value=String(groupPickerMonths(monthsInput.value));rememberFilters();draw();});
    monthsInput.addEventListener("input",()=>{rememberFilters();draw();});
    monthsInput.addEventListener("change",()=>{monthsInput.value=String(groupPickerMonths(monthsInput.value));rememberFilters();draw();});
    // 顶部全选 = 「这个组要全部模型」：
    // 勾上时选的是整份模型库（不只是当前过滤或搜索结果），并记下「全选」标记，
    // 之后模型库新增的条目、关掉「过滤 N 个月」都会自动跟上；
    // 取消则取消当前可见结果的勾选并退出「全选」模式，隐藏的已选模型按原规则保留。
    allCheck.addEventListener("change",()=>{const targets=visibleEntries();if(!targets.length){syncSelectAll();return;}const on=allCheck.checked;if(on){for(const m of allEntries)picked.add(m.id);setSelectAll(true);}else{for(const m of targets)picked.delete(m.id);setSelectAll(false);}for(const provider of new Set(targets.map(providerKeyOf)))subscriptions=groupProviderToggle(subscriptions,provider,on,providerModelsOf(provider));const seenSeries=new Set();for(const m of targets){const provider=providerKeyOf(m),seriesKey=modelSeriesInfo(m).key,seenKey=provider+"\u0000"+seriesKey;if(seenSeries.has(seenKey))continue;seenSeries.add(seenKey);subscriptions=groupSeriesToggle(subscriptions,provider,seriesKey,on,seriesModelsOf(provider,seriesKey));}remember();draw();});
    done.className="btn primary picker-done";done.type="button";done.textContent="完成";done.addEventListener("click",()=>{closeMenu();renderGroups();});input.addEventListener("input",draw);head.append(input,filterLabel,allLabel,done);menu.append(head,list);draw();input.focus();
  }
  async function saveGroupPatch(id,patch,selections,filters,providers,nextId,selectAll) {
    if(pendingJobs.has("groupsEdit")){toast("路由组操作正在进行，请稍候");return false;}
    const token=Date.now();state.options={...state.options,irGroupEdit:{token,ids:[id],patch,...(nextId?{renameTo:nextId}:{}),...(groupMemberRefsDrafts.has(id)?{modelRefs:{[id]:groupMemberRefsDrafts.get(id)}}:{}),...(selections?{selections}:{}),...(filters?{filters}:{}),...(providers?{providers}:{}),...(selectAll?{selectAll}:{})}};markPending("groupsEdit",token);state.jobs={...state.jobs,groupsEdit:{phase:"saving",token}};
    if(!await flushSave(false)){pendingJobs.delete("groupsEdit");toast("保存失败，请重试","bad");return false;}pollJobs();return true;
  }
  $("#groupPlans").addEventListener("input",e=>{
    const minutes=e.target.closest("[data-group-first-minutes]");if(minutes){const id=minutes.dataset.groupFirstMinutes,n=Number(minutes.value);if(n>0&&Number.isFinite(n))groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),firstToken:Math.round(n*60)});updateGroupSave(id);return;}
    const ctl=e.target.closest("[data-group-field]");if(!ctl||ctl.readOnly)return;const id=ctl.dataset.groupId,k=ctl.dataset.groupField,spec=groupSchema().find(x=>x.key===k);
    const value=k==="id"?"ir-"+ctl.value.trim().toLowerCase():(spec?.type==="number"||k==="context")?(ctl.value===""?0:Number(ctl.value)):ctl.value;groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),[k]:value});updateGroupSave(id);
  });
  $("#groupPlans").addEventListener("change",e=>{
    const ctl=e.target.closest("[data-group-filter]");if(!ctl)return;const id=ctl.dataset.groupId,g=state.data?.currentGroups?.find(x=>String(x.id)===id);if(!g)return;
    const filters={...(groupFilterDrafts.get(id)||state.data?.groupModelFilters?.[id]||{}),[ctl.dataset.groupFilter]:ctl.checked};
    groupFilterDrafts.set(id,filters);renderGroups();
    // 只提交已保存的模型选择/供应商快照，不把其它尚未保存的草稿一起提交。
    const prior=groupFilterSaveTimers.get(id);if(prior)clearTimeout(prior);
    let attempt=0;
    const queue=()=>{
      const tryNo=attempt++;
      const timer=setTimeout(async()=>{
        groupFilterSaveTimers.delete(id);
        const group=state.data?.currentGroups?.find(x=>String(x.id)===id);if(!group)return;
        if(pendingJobs.has("groupsEdit")){if(tryNo<5)queue();return;}
        const current=groupFilterDrafts.get(id)||state.data?.groupModelFilters?.[id]||{};
        const ok=await saveGroupPatch(id,{}, {[id]:groupBaseSelection(group)}, {[id]:current}, {[id]:state.data?.groupModelProviders?.[id]||{}});
        if(!ok&&tryNo<5)queue();
      },tryNo?700:350);
      groupFilterSaveTimers.set(id,timer);
    };
    queue();
  });
  $("#groupPlans").addEventListener("click",async e=>{
    const external=e.target.closest("[data-group-external-remove]"),clearModels=e.target.closest("[data-group-clear-models]");if(external||clearModels){const id=external?.dataset.groupId||clearModels.dataset.groupClearModels,g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g||pendingJobs.has("groupsEdit"))return;const refs=groupDraftView(g).refs;groupMemberRefsDrafts.set(id,clearModels?[]:refs.filter(ref=>ref!==external.dataset.groupExternalRemove));if(clearModels){groupModelDrafts.set(id,[]);const subs=groupProviderDrafts.get(id)||state.data?.groupModelProviders?.[id]||{};groupProviderDrafts.set(id,Object.fromEntries(Object.entries(subs).map(([key,value])=>[key,{...value,enabled:false}])));}renderGroups();return;}
    const first=e.target.closest("[data-group-first]");if(first){const id=first.dataset.groupId,g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g)return;const value=first.dataset.groupFirst,old=Number(groupSettingValue(g,"firstToken"));groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),firstToken:value==="custom"?(old>0&&![30,60,120].includes(old)?old:300):Number(value)});renderGroups();return;}
    const context=e.target.closest("[data-group-context]");if(context){const id=context.dataset.groupId,g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g)return;const mode=context.dataset.groupContext,old=Number(groupSettingValue(g,"context"));groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),context:mode==="largest"?0:mode==="smallest"?-1:old>0?old:200000});renderGroups();return;}
    const remove=e.target.closest("[data-group-delete]");if(remove){await deleteRouteGroups([remove.dataset.groupDelete]);return;}
    const choice=e.target.closest("[data-group-choice]");if(choice){const id=choice.dataset.groupId,k=choice.dataset.groupChoice,spec=groupSchema().find(x=>x.key===k),g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g)return;const value=JSON.parse(choice.dataset.value),old=groupSettingValue(g,k)||[];const next=spec.type==="multi"?(old.includes(value)?old.filter(x=>x!==value):old.concat(value)):value;groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),[k]:next});if(k==="sinkMode")groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),sink:value==="sink",noSink:value===""});renderGroups();return;}
    const enable=e.target.closest("[data-group-enable]");if(enable){const id=enable.dataset.groupEnable,g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g)return;const old=groupSettingDrafts.get(id)?.disabled??g.disabled;groupSettingDrafts.set(id,{...groupSettingDrafts.get(id),disabled:!old});renderGroups();return;}
    const previewBtn=e.target.closest("[data-group-preview]");if(previewBtn){openGroupRoutePreview(previewBtn.dataset.groupPreview);return;}
    const add=e.target.closest("[data-group-add]"),save=e.target.closest("[data-group-model-save]");if(add){openGroupModelPicker(add,add.dataset.groupAdd);return;}
    if(save){const id=save.dataset.groupModelSave,g=state.data?.currentGroups?.find(g=>String(g.id)===id);if(!g)return;const v=groupDraftView(g),patch={...groupSettingDrafts.get(id)};delete patch.sinkMode;
      const nextId=patch.id;delete patch.id;
      if(nextId&&!/^ir-[a-z0-9][a-z0-9._-]*$/.test(nextId)){toast("ID 后缀不能为空，只能使用字母、数字、点、下划线和短横线","bad");return;}
      const memberChanged=groupModelDrafts.has(id)||groupFilterDrafts.has(id)||groupProviderDrafts.has(id);
      // 「全选」标记和选择一起提交：它决定宿主以后是否按整份模型库算本组。
      const selectAllChanged=typeof groupSelectAllDrafts!=="undefined"&&groupSelectAllDrafts.has(id)&&groupSelectAllDrafts.get(id)!==(state.data?.groupModelSelectAll?.[id]===true);
      const selections=memberChanged?{[id]:v.selected}:null,filters=memberChanged?{[id]:v.filters}:null,providers=memberChanged?{[id]:groupProviderDrafts.get(id)||state.data?.groupModelProviders?.[id]||{}}:null,selectAll=selectAllChanged?{[id]:groupSelectAllDrafts.get(id)===true}:null;await saveGroupPatch(id,patch,selections,filters,providers,nextId,selectAll);
    }
  });
  function renderGroups() {
    const box=$("#groupPlans"), current=state.groupView==="current";
    $("#groupTitle").textContent=current?"批量编辑 IR 路由组":"IR 路由组";
    $("#toggleGroups").textContent=current?"返回路由组":"批量编辑";
    $("#addGroupPlan").hidden=false;
    const creating=state.options.irGroupEdit?.create===true && pendingJobs.has("groupsEdit");
    $("#addGroupPlan").disabled=pendingJobs.has("groupsEdit");
    $("#addGroupPlan").textContent=creating?"正在新建…":"新建路由组";
    if(current){
      renderCurrentGroups(box);
      return;
    }
    renderExistingGroups(box); return;
    box.innerHTML=state.groupPlans.map((p)=>{
      const open=state.openPlans.has(p.id), config=p.config||{};
      const routingOptions=[["order","按顺序"],["rotate","轮询"],["usage","用量"],["pace","周期续航"],["free","免费优先"]].concat(state.schemes.filter((s)=>s.enabled!==false).map((s)=>[schemeRoutingId(s.slug),s.name]));
      const groups=(p.groups||[]).map((g)=>'<span class="group-chip">'+esc(g.name)+'<b>'+esc(g.count||0)+'</b></span>').join("");
      return '<section class="card plan-card" data-plan="'+esc(p.id)+'">'+
        '<div class="card-head"><span class="drag-handle plan-drag" draggable="true" title="拖动调整整个方案的顺序"><svg viewBox="0 0 12 20"><g fill="currentColor" stroke="none"><circle cx="3" cy="5" r="1.2"/><circle cx="9" cy="5" r="1.2"/><circle cx="3" cy="10" r="1.2"/><circle cx="9" cy="10" r="1.2"/><circle cx="3" cy="15" r="1.2"/><circle cx="9" cy="15" r="1.2"/></g></svg></span>'+
        '<button class="disclosure" type="button" data-plan-act="collapse" aria-expanded="'+open+'"><svg class="caret" viewBox="0 0 16 16"><path d="m6 3.5 5 4.5-5 4.5"/></svg></button>'+
        '<input class="nm" data-plan-field="name" value="'+esc(p.name)+'" maxlength="60" aria-label="路由组方案名称">'+
        (p.modified?'<span class="modified">已在 magpie 中修改</span>':"")+'<span class="spacer"></span>'+
        '<button class="btn primary" type="button" data-plan-act="save">保存</button><button class="btn" type="button" data-plan-act="copy">复制</button><button class="btn danger-text" type="button" data-plan-act="delete">删除</button></div>'+
        (open?'<div class="plan-body"><div class="plan-grid">'+
          '<label>创建方式<select data-plan-field="mode">'+GROUP_MODES.map(([v,n])=>'<option value="'+v+'"'+(p.mode===v?" selected":"")+'>'+n+'</option>').join("")+'</select></label>'+
          '<label>路由方式<select data-config="routing">'+routingOptions.map(([v,n])=>'<option value="'+esc(v)+'"'+(routeValue(config.routing)===v?" selected":"")+'>'+esc(n)+'</option>').join("")+'</select></label>'+
          '<label>模型列表显示<select data-config="unlists"><option value="true"'+(config.unlists!==false?" selected":"")+'>以路由组显示</option><option value="false"'+(config.unlists===false?" selected":"")+'>展开为模型</option></select></label>'+
          '<label>上下文窗口<input type="number" min="0" max="10000000" step="1000" data-config="context" value="'+esc(config.context??272000)+'"></label>'+
          '<label>会话保持<select data-config="affinity"><option value=""'+(!config.affinity?" selected":"")+'>自动</option><option value="session"'+(config.affinity==="session"?" selected":"")+'>整个会话</option><option value="turn"'+(config.affinity==="turn"?" selected":"")+'>单轮内</option></select></label>'+
          '</div><p class="setting-note">压缩阈值由 magpie 全局设置管理；当前路由组协议没有独立字段。</p><label class="check-line"><input type="checkbox" data-plan-field="useGroups"'+(p.useGroups?" checked":"")+'>以路由组配置而不是模型（仅识别名称为模型名的现有路由组）</label>'+
          '<div class="levels-field"><span>推理档位</span>'+REASONING_LEVELS.map((l)=>'<label><input type="checkbox" data-level="'+l+'"'+((config.levels||REASONING_LEVELS).includes(l)?" checked":"")+'>'+l+'</label>').join("")+'</div>'+
          '<div class="group-preview">'+groups+'</div>'+(!(p.groups||[]).length?'<div class="rule-errors">尚未匹配到路由组。请先获取模型库并检查创建方式；空方案不会写入。</div>':"")+
          '</div>':"")+'</section>';
    }).join("");
    if(!state.groupPlans.length)box.innerHTML='<div class="empty-card"><span class="t">还没有批量创建方案</span><span class="d">新建一个方案，按模型名或能力档位批量生成路由组，保存后写入 magpie。</span></div>';
  }
  function planOf(id){return state.groupPlans.find((p)=>p.id===id)||null;}
  // ── 当前 magpie 路由组：多选 + 批量编辑（R7）
  // magpie 自带 10 种路由方式（smart/order/rotate/usage/pace/weight/free/fast/cheap/drain）
  // 加上插件自己的方案。以前只列了 5 种，用户找不到 weight/fast/cheap/drain。
  const GROUP_ROUTING_CHOICES = () => [
    ["smart","智能（magpie 默认）"],["order","按顺序"],["rotate","轮询"],["usage","用量优先"],
    ["pace","周期续航"],["weight","按权重"],["free","免费优先"],["fast","最快优先"],
    ["cheap","最便宜优先"],["drain","先用快过期的"],
  ].concat(state.schemes.filter((s)=>s.enabled!==false).map((s)=>[schemeRoutingId(s.slug),s.name]));
  const BATCH_FIELD_NAMES = {
    abilitySource:"模型强弱采用维度",
    routing:"路由方式", affinity:"会话保持", context:"上下文窗口", unlists:"模型列表显示", hidden:"隐藏",
    match:"匹配规则", levels:"推理档位", note:"说明", family:"家族", effort:"推理强度",
    classifier:"分类器", classifierMore:"分类器追加", classifyPrompt:"分类提示",
    pick:"首选模型", review:"复核模型", sink:"负责压缩", noSink:"不负责压缩",
    firstToken:"首字等待", patience:"耐心", classifyImage:"图片分类", compact:"压缩阈值",
    off:"停用成员", fast:"快速成员", ultra:"极速成员",
    disabled:"停用路由组", redact:"脱敏", template:"模板", rules:"规则", weights:"权重", effortMaps:"档位映射",
  };
  function affinityLabel(v) {
    return v === "session" ? "整个会话" : v === "turn" ? "单轮内" : v === "off" ? "关闭" : v === "strict" ? "严格绑定" : "自动";
  }
  function renderCurrentGroups(box) {
    const groups = (state.data?.currentGroups || []).filter(isManagedGroup);
    // 已经不在 magpie 里的选中项直接丢掉，避免批量编辑打到不存在的组。
    const alive = new Set(groups.map((g) => String(g.id)));
    for (const id of Array.from(state.groupSelected)) if (!alive.has(id)) state.groupSelected.delete(id);
    const b = state.batchEdit;
    const select = (key, current, choices, allLabel) =>
      '<select data-batch="'+key+'" aria-label="批量设置'+esc(allLabel)+'">' +
      '<option value="__ir_no_change__"'+(!Object.prototype.hasOwnProperty.call(b,key)?" selected":"")+'>'+esc(allLabel)+'</option>' +
      choices.map(([v,n]) => '<option value="'+esc(JSON.stringify(v))+'"'+(Object.prototype.hasOwnProperty.call(b,key)&&JSON.stringify(current)===JSON.stringify(v)?" selected":"")+'>'+esc(n)+'</option>').join("") +
      '</select>';
    const rows = groups.map((g) => {
      const id = String(g.id);
      return '<div class="group-tr group-pick' + (state.groupSelected.has(id) ? " on" : "") + '">' +
        '<label class="pick"><input type="checkbox" data-group-pick="'+esc(id)+'"'+(state.groupSelected.has(id)?" checked":"")+' aria-label="选择路由组 '+esc(g.name||g.id)+'"></label>' +
        '<span class="gname" title="'+esc(id)+'">'+esc(g.name||g.id)+'</span>' +
        '<span>'+esc(Number.isFinite(g.modelCount) ? g.modelCount : (g.placed||[]).length)+'</span>' +
        '<span>'+esc(routeDisplay(g.routing))+'</span>' +
        '<span>'+esc(affinityLabel(g.affinity))+'</span>' +
        '<span>'+esc(g.context===-1?"最小模型的":g.context>0?"自定义 · "+String(g.context):"最大模型的")+'</span>' +
        '</div>';
    }).join("");
    const allOn = groups.length > 0 && groups.every((g) => state.groupSelected.has(String(g.id)));
    box.innerHTML =
      '<div class="batch-bar' + (state.groupSelected.size ? " on" : "") + '">' +
        '<div class="batch-head"><span class="count">已选 ' + state.groupSelected.size + ' 个</span><span class="spacer"></span>' +
          '<button class="btn primary" type="button" data-batch-apply'+(state.groupSelected.size?"":" disabled")+'>应用到所选</button>' +
          '<button class="btn danger-text" type="button" data-batch-delete'+(state.groupSelected.size?"":" disabled")+'>删除所选</button>' +
          '<button class="btn" type="button" data-batch-clear'+(state.groupSelected.size?"":" disabled")+'>取消选择</button></div>' +
        '<div class="batch-grid">'+groupSchema().filter(s=>s.type!=="readonly").map(s=>{
          const key=s.key,choices=key==="routing"?(s.choices||[]).concat(state.schemes.filter(x=>x.enabled!==false).map(x=>({value:schemeRoutingId(x.slug),label:x.name}))):s.choices||[];
          if(key==="firstToken")return '<label class="batch-field">'+esc(s.label)+select(key,b[key],(s.choices||[]).map(c=>[c.value,c.label]),"不修改")+(b[key]==="custom"?'<input data-batch="firstTokenMinutes" type="number" min="0.01" step="0.01" value="'+esc(b.firstTokenMinutes??5)+'" aria-label="分钟"> 分钟':"")+'</label>';
          if(key==="context")return '<label class="batch-field">'+esc(s.label)+select(key,b[key],[[0,"最大模型的"],[-1,"最小模型的"],["custom","自定义"]],"不修改")+(b[key]==="custom"?'<input data-batch="contextValue" type="number" min="1" value="'+esc(b.contextValue??200000)+'" aria-label="自定义上下文窗口">':"")+'</label>';
          if(s.type==="multi")return '<label class="batch-field">'+esc(s.label)+'<div class="native-segments">'+choices.map(c=>'<button type="button" class="btn native-pill'+((b[key]||[]).includes(c.value)?" on":"")+'" data-batch-level="'+esc(c.value)+'">'+esc(c.label)+'</button>').join("")+'</div></label>';
          return '<label class="batch-field">'+esc(s.label)+(choices.length?select(key,b[key],choices.map(c=>[c.value,c.label]),"不修改"):'<input data-batch="'+esc(key)+'" type="'+(s.type==="number"?"number":"text")+'" value="'+esc(b[key]??"")+'" placeholder="不修改">')+'</label>';
        }).join("")+'</div>' +
      '</div>' +
      '<div class="group-table">' +
        '<div class="group-tr group-th group-pick"><span class="pick"><input type="checkbox" data-group-pick-all'+(allOn?" checked":"")+(groups.length?"":" disabled")+' aria-label="全选路由组"></span><span>路由组</span><span>模型数</span><span>路由方式</span><span>会话保持</span><span>上下文窗口</span></div>' +
        rows +
      '</div>' +
      '<p class="setting-note">勾选后在上方选要改的设置项，再点「应用到所选」。只改勾中的路由组，写前会备份 providers.json；隐藏的分组不会出现在这里。</p>';
    if(!groups.length) box.innerHTML = '<div class="empty-card"><span class="t">还没有可见的 ir- 路由组</span><span class="d">点击「新建路由组」，再按真实模型选择成员。这里只显示严格 ir- 开头的路由组。</span></div>';
  }
  function groupBatchPatch(b, schema) {
    const patch = {};
    for(const spec of schema) {
      const key=spec.key;
      if(spec.type==="readonly"||groupMemberFields.has(key)||!Object.prototype.hasOwnProperty.call(b,key))continue;
      if(key==="firstToken"&&b.firstToken==="custom"){const n=Number(b.firstTokenMinutes);if(!Number.isFinite(n)||n<=0)throw new Error("分钟不是有效数值");patch.firstToken=Math.round(n*60);continue;}
      if(key==="context"){const n=Number(b.context==="custom"?b.contextValue:b.context);if(!Number.isFinite(n)||n<-1||(b.context==="custom"&&n<=0))throw new Error("上下文窗口不是有效数值");patch.context=Math.round(n);continue;}
      const value=b[key];
      if(key==="sinkMode") {
        if(!["def","","sink"].includes(value))throw new Error("未知的被限流设置");
        patch.sink=value==="sink";patch.noSink=value==="";
      } else if(spec.type==="number"||typeof spec.choices?.[0]?.value==="number") {
        if(value===""||value==null)continue;
        const n=Number(value),min=["context","firstToken","patience"].includes(key)?-1:0;
        if(!Number.isFinite(n)||n<min)throw new Error(spec.label+"不是有效数值");
        patch[key]=Math.round(n);
      } else if(spec.type==="multi") {
        if(!Array.isArray(value))throw new Error(spec.label+"不是有效列表");
        patch[key]=[...value];
      } else if(typeof spec.choices?.[0]?.value==="boolean") {
        if(typeof value!=="boolean")throw new Error(spec.label+"不是有效开关");
        patch[key]=value;
      } else {
        if(typeof value!=="string")throw new Error(spec.label+"不是有效文本");
        patch[key]=value.trim();
      }
    }
    return patch;
  }
  async function applyBatchEdit() {
    if(pendingJobs.has("groupsEdit")){toast("路由组操作正在进行，请稍候");return;}
    const ids = Array.from(state.groupSelected);
    if(ids.some(id=>!isIRGroupId(id))){toast("只能批量编辑 ir- 路由组","bad");return;}
    if (!ids.length) { toast("请先勾选路由组"); return; }
    let patch;
    try {patch=groupBatchPatch(state.batchEdit,groupSchema());}
    catch(err){toast(err.message,"bad");return;}
    if (!Object.keys(patch).length) { toast("还没有选择要修改的设置项"); return; }
    const names = Object.keys(patch).map((k) => BATCH_FIELD_NAMES[k] || k).join("、");
    const ok = await confirmAction({ title: "批量修改路由组", body: "把所选 " + ids.length + " 个路由组的" + names + "写入 magpie？写入前会自动备份 providers.json。", confirmLabel: "应用", focus: "cancel" });
    if (!ok || pendingJobs.has("groupsEdit")) return;
    const token = Date.now();
    state.options = { ...state.options, irGroupEdit: { token, ids, patch } };
    markPending("groupsEdit",token);
    state.jobs = { ...state.jobs, groupsEdit: { phase: "saving", token, error: "" } };
    toast("正在把" + names + "写入 magpie 的路由组…");
    if(!await flushSave(false)){pendingJobs.delete("groupsEdit");toast("批量修改请求保存失败，请重试","bad");return;}
    clearTimeout(jobPollTimer);
    pollJobs();
  }
  let groupPreviewTimer=0;
  async function deleteRouteGroups(ids){
    if(pendingJobs.has("groupsEdit")){toast("路由组操作正在进行，请稍候");return;}
    const groups=ids.map(id=>(state.data?.currentGroups||[]).find(g=>g.id===id&&isManagedGroup(g)));
    if(!ids.length||groups.some(g=>!g)){toast("只能删除当前可见的 ir- 路由组","bad");return;}
    const ok=await confirmAction({title:"删除路由组",body:"确定从 magpie 删除「"+groups.map(g=>g.name||g.id).join("、")+"」？这不是停用或删除草稿；未保存的修改也会丢弃。供应商和模型不会删除。写入前会备份配置；其它路由组仍引用它时会拒绝删除。",confirmLabel:"删除路由组",focus:"cancel"});
    if(!ok||pendingJobs.has("groupsEdit"))return;
    const token=Date.now();state.options={...state.options,irGroupEdit:{token,delete:true,ids,patch:{}}};
    markPending("groupsEdit",token);state.jobs={...state.jobs,groupsEdit:{phase:"saving",token}};
    renderGroups();toast("正在删除路由组…");
    if(!await flushSave(false)){pendingJobs.delete("groupsEdit");renderGroups();toast("删除请求保存失败，请重试","bad");return;}
    void pollJobs();
  }
  function savePlanDraft(){
    for (const p of state.groupPlans) state.dirtyPlans.add(p.id);
    touchConfig();
    clearTimeout(groupPreviewTimer);
    groupPreviewTimer=setTimeout(()=>{pollOnce().catch(()=>{});},1200);
  }
  async function commitPlans(){
    const token=Date.now(),plans=cleanGroupPlans();
    state.options={...state.options,irGroupCommit:{token,plans}};
    touchConfig();
    state.jobs={...state.jobs,groups:{phase:"saving",token,error:""}};
    await flushSave(false);await loadJobs();clearTimeout(jobPollTimer);pollJobs();
  }
  $("#addGroupPlan").addEventListener("click",async()=>{
    if(pendingJobs.has("groupsEdit")){toast("路由组操作正在进行，请稍候");return;}
    const token=Date.now();state.options={...state.options,irGroupEdit:{token,create:true,ids:[],patch:{}}};
    markPending("groupsEdit",token);state.jobs={...state.jobs,groupsEdit:{phase:"saving",token}};
    state.groupView="plans";renderGroups();toast("正在新建路由组…");
    if(!await flushSave(false)){pendingJobs.delete("groupsEdit");renderGroups();toast("新建失败，请重试","bad");return;}
    void pollJobs();
  });
  $("#toggleGroups").addEventListener("click",()=>{state.groupView=state.groupView==="current"?"plans":"current";renderGroups();});
  // 当前路由组：勾选、批量设置与应用
  $("#groupPlans").addEventListener("change",(e)=>{
    const pick=e.target.closest("[data-group-pick]");
    if(pick){
      const id=pick.dataset.groupPick;
      if(pick.checked)state.groupSelected.add(id);else state.groupSelected.delete(id);
      renderGroups();return;
    }
    const all=e.target.closest("[data-group-pick-all]");
    if(all){
      const groups=(state.data?.currentGroups||[]).filter(isManagedGroup);
      state.groupSelected=all.checked?new Set(groups.map((g)=>String(g.id))):new Set();
      renderGroups();return;
    }
    const field=e.target.closest("[data-batch]");
    if(field){
      const key=field.dataset.batch;
      state.batchEdit={...state.batchEdit};
      if(field.tagName==="SELECT") {
        if(field.value==="__ir_no_change__")delete state.batchEdit[key];
        else state.batchEdit[key]=JSON.parse(field.value);
      } else state.batchEdit[key]=field.value;
      renderGroups();
    }
  });
  $("#groupPlans").addEventListener("click",(e)=>{
    const level=e.target.closest("[data-batch-level]");if(level){const values=new Set(state.batchEdit.levels||[]);values.has(level.dataset.batchLevel)?values.delete(level.dataset.batchLevel):values.add(level.dataset.batchLevel);state.batchEdit.levels=[...values];renderGroups();return;}
    if(e.target.closest("[data-batch-apply]")){applyBatchEdit();return;}
    if(e.target.closest("[data-batch-delete]")){void deleteRouteGroups([...state.groupSelected]);return;}
    if(e.target.closest("[data-batch-clear]")){state.groupSelected=new Set();renderGroups();}
  });
  $("#groupPlans").addEventListener("click",async(e)=>{
    const act=e.target.closest("[data-plan-act]"),card=e.target.closest("[data-plan]");if(!act||!card)return;
    const p=planOf(card.dataset.plan);if(!p)return;const a=act.dataset.planAct;
    if(a==="collapse"){if(state.openPlans.has(p.id))state.openPlans.delete(p.id);else state.openPlans.add(p.id);p.collapsed=!state.openPlans.has(p.id);savePlanDraft();renderGroups();}
    else if(a==="copy"){const cp=clone(p);cp.id="gp-"+Math.random().toString(36).slice(2,10);cp.name=p.name+" 副本";cp.groups=[];cp.modified=false;state.groupPlans.push(cp);state.openPlans.add(cp.id);savePlanDraft();renderGroups();}
    else if(a==="delete"){
      const ok=await confirmAction({title:"删除路由组方案",body:"确定删除方案「"+p.name+"」吗？已写入 magpie 的路由组不会被撤销，这里只删掉插件里的草稿。",confirmLabel:"删除方案"});
      if(!ok)return;
      state.groupPlans=state.groupPlans.filter((x)=>x.id!==p.id);
      // 方案只是插件自己的草稿：删掉它不需要重写 providers.json，也不再等一轮完整刷新。
      await flushSave(false);
      renderGroups();
      toast("已删除方案「"+p.name+"」","good");
    }
    else if(a==="save"){
      if(!p.name.trim()){toast("方案名称不能为空");return;}
      if(!(p.groups||[]).length){toast("没有可保存的路由组");return;}
      await commitPlans();p.modified=false;renderGroups();
    }
  });
  $("#groupPlans").addEventListener("change",(e)=>{
    const card=e.target.closest("[data-plan]");if(!card)return;const p=planOf(card.dataset.plan);if(!p)return;
    const pf=e.target.closest("[data-plan-field]"),cf=e.target.closest("[data-config]"),level=e.target.closest("[data-level]");
    if(pf){p[pf.dataset.planField]=pf.type==="checkbox"?pf.checked:pf.value;if(pf.dataset.planField==="mode"||pf.dataset.planField==="useGroups")p.groups=[];}
    if(cf){p.config={...p.config,[cf.dataset.config]:cf.type==="number"?Number(cf.value):cf.value==="true"?true:cf.value==="false"?false:cf.value};}
    if(level){const set=new Set(p.config.levels||REASONING_LEVELS);if(level.checked)set.add(level.dataset.level);else set.delete(level.dataset.level);p.config={...p.config,levels:REASONING_LEVELS.filter((l)=>set.has(l))};}
    savePlanDraft();renderGroups();
  });
  $("#groupPlans").addEventListener("input",(e)=>{const f=e.target.closest('[data-plan-field="name"]');if(!f)return;const p=planOf(f.closest("[data-plan]").dataset.plan);if(p){p.name=f.value.slice(0,60);savePlanDraft();}});
  let dragPlan="";
  $("#groupPlans").addEventListener("dragstart",(e)=>{const c=e.target.closest("[data-plan]");if(!c)return;dragPlan=c.dataset.plan;e.dataTransfer.effectAllowed="move";});
  $("#groupPlans").addEventListener("dragover",(e)=>{if(e.target.closest("[data-plan]"))e.preventDefault();});
  $("#groupPlans").addEventListener("drop",async(e)=>{const c=e.target.closest("[data-plan]");if(!c||!dragPlan||c.dataset.plan===dragPlan)return;e.preventDefault();const from=state.groupPlans.findIndex((p)=>p.id===dragPlan),to=state.groupPlans.findIndex((p)=>p.id===c.dataset.plan);const moved=state.groupPlans.splice(from,1)[0];state.groupPlans.splice(to,0,moved);dragPlan="";await commitPlans();renderGroups();});

  // ── 模型指纹（经本机 DSH「IR连接」的 3 个聊天会话执行）──────────────
  // 由 IR 生成题目并选择请求模型与思考档位，经本机桥接交给 DIC；DIC 在默认
  // 工作区开 3 个聊天模式会话作答，回答原样交回 IR 用 lmfpd 参考库比对。
  // 测试内容（题目）与测试结果（回答）分字段保存，界面上也分开显示。
  const fpState = {
    key: store.get("fp.modelKey", ""),
    effort: store.get("fp.effort", ""),
    rounds: [1, 2, 3].includes(Number(store.get("fp.rounds", 1))) ? Number(store.get("fp.rounds", 1)) : 1,
    confirming: false,
    open: null,
    cancelling: false,
    retrying: null,
  };
  function fpCatalog() {
    const cat = fpCatalogBest();
    return cat && Array.isArray(cat.providers) ? cat.providers : [];
  }
  // 指纹目录优先读本地缓存（data.js 的 fpCatalog，宿主启动就发布）；jobs.fpCatalog
  // 只有在 at 更晚时才用——点「刷新模型列表」后新列表先落到 jobs，data.js 还没有重算。
  // 目录不再靠定时轮询：进入指纹页读一次 jobs，点按钮才 bounded 轮询等新 at。
  function fpCatalogBest() {
    const pick = (cat) => (cat && Array.isArray(cat.providers) && cat.providers.length ? cat : null);
    const local = pick(state.data?.fpCatalog);
    const live = pick(state.jobs?.fpCatalog);
    if (local && live) return Number(live.at || 0) > Number(local.at || 0) ? live : local;
    return local || live || state.jobs?.fpCatalog || state.data?.fpCatalog || null;
  }
  function fpFlatModels() {
    const out = [];
    for (const p of fpCatalog()) for (const m of (p.models || [])) out.push({ provider: p.id, providerName: p.name || p.id, model: m.id, name: m.name || m.id, efforts: Array.isArray(m.efforts) ? m.efforts : [], defaultEffort: m.defaultEffort || "" });
    return out;
  }
  const fpKeyOf = (row) => row.provider + "|" + row.model;
  function fpSelection() {
    const list = fpFlatModels();
    let row = list.find((x) => fpKeyOf(x) === fpState.key) || null;
    if (!row && list.length) { row = list[0]; fpState.key = fpKeyOf(row); }
    return row;
  }
  function fpEffortOf(row) {
    const efforts = row?.efforts || [];
    const chosen = efforts.find((e) => e.id === fpState.effort) || efforts.find((e) => e.id === row?.defaultEffort) || efforts[0] || null;
    return chosen ? chosen.id : "";
  }
  function fpModelMenuEntries() {
    const out = [];
    for (const p of fpCatalog()) {
      const models = (p.models || []).map((m) => ({
        key: fpKeyOf({ provider: p.id, model: m.id }),
        label: providerModelLabel({ apiId: m.id, id: m.id, name: m.name }),
      }));
      if (!models.length) continue;
      out.push({ group: true, label: p.name || p.id });
      for (const model of models) out.push(model);
    }
    return out;
  }
  // 下拉框高度固定：不随选中项位置或前几个模型变矮；打开时把选中项滚到可见区
  // 倒数第二行（下面至少留一行）。只有视口本身放不下时才按可用高度收缩。
  function fpModelMenuLayout({ maxHeight = 360, rowHeight = 32, before = 0, after = 0 } = {}) {
    const row = Math.max(20, Number(rowHeight) || 32);
    const cap = Math.max(2 * row, Number(maxHeight) || 360);
    const height = Math.min(360, cap);
    const scrollTop = Math.max(0, before - (height - 2 * row));
    return { height, bottomPad: row, scrollTop };
  }
  // 指纹页模型下拉框始终在按钮下方展开（不再翻到上面），左侧对齐并夹在视口内。
  function positionFpMenuBelow(anchor, el) {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    let left = r.left;
    if (left + w > innerWidth - 8) left = Math.max(8, innerWidth - w - 8);
    el.style.left = left + "px";
    el.style.top = (r.bottom + 4) + "px";
    el.style.right = "auto";
    el.style.bottom = "auto";
  }
  function fpModelLabel(row) {
    return row && row.name && row.name !== row.model ? row.name + " · " + row.model : row?.model || "选择模型";
  }
  // 只显示供应商原名称和调用 ID；真实模型映射留在后台或专用选择菜单。
  function providerModelLabel(m) {
    const id = String(m?.apiId || m?.id || "");
    const name = String(m?.name || id);
    return name && id && name !== id ? name + " · " + id : name || id;
  }
  async function loadFingerprints() {
    try {
      await inject("fingerprints.js?_=" + Date.now(), "ir-fingerprints");
      const data = window.__IR_FINGERPRINTS__;
      state.fingerprints = data && Array.isArray(data.records) ? data.records : [];
    } catch { state.fingerprints = state.fingerprints || []; }
    return state.fingerprints;
  }
  function fpScore(result) {
    // 只显示闭集归一化值；不能将无界的原始排名分数当成百分比。
    const value = result.probability;
    if (!Number.isFinite(value) || value < 0 || value > 1) return "相似度不可用";
    return "相似度 " + String(Number((value * 100).toFixed(4))) + "%";
  }
  function fpCombinedCandidate(candidate) {
    if (!candidate) return false;
    if (candidate.combined === true || candidate.ambiguous === true) return true;
    if ([candidate.models, candidate.model_ids, candidate.candidates].some((v) => Array.isArray(v) && v.length > 1)) return true;
    const model = String(candidate.model || ""), display = String(candidate.display_name || "");
    if (model && display !== model && display.startsWith(model + "/")) return true;
    return /[+|]|\s\/\s/.test(String(candidate.model || "")) || /[+|]|\s\/\s/.test(String(candidate.display_name || ""));
  }
  function fpCandidateName(candidate) {
    const label = candidate?.display_name || candidate?.model || "未知候选";
    return fpCombinedCandidate(candidate) ? "不可区分的组合候选：" + label : "候选：" + label;
  }
  function fpDecisionName(decision) {
    const labels = { scored: "已生成候选排名", partial: "部分样本候选排名", unknown: "未匹配到已知型号", ambiguous: "型号不可区分", unscorable: "有效样本不足，无法评分", not_model: "不像模型输出" };
    return labels[decision] || (decision ? "未知判定（" + decision + "）" : "未提供判定");
  }
  // 指纹页匹配 magpie 已启用模型：DSH 目录里的模型 id 形如 "freepi/deepseek-v4.1-flash"
  // 或裸 id；用 provider 前缀（去掉 -plugin、忽略大小写）+ 模型名（忽略大小写、
  // 把 . _ 当 -、去掉日期/租户后缀后相等优先，其次包含匹配）在 rows 里找已启用模型。
  // DSH 官方模型或用户自配模型匹配不到时显示 "-"，而不是硬套到某个 magpie 模型上。
  function fpNormId(value) { return String(value ?? "").toLowerCase().replace(/[._/]+/g, "-"); }
  function fpCoreModelId(modelId) {
    // 去掉租户后缀（@/# 之后）和日期后缀（-1017 / -20260101）。
    const plain = fpNormId(modelId).replace(/[@#].*$/, "");
    const stripped = plain.replace(/-(\d{4,})(?:-\d{2,})*$/, "");
    return stripped && stripped !== plain ? stripped : plain;
  }
  function fpTrimProvider(value) {
    // 去掉 -plugin、忽略大小写与空格，兼容 "FreePi" 这种显示名。
    return String(value ?? "").trim().toLowerCase().replace(/\s+/g, "").replace(/-plugin$/, "");
  }
  function fpFindMagpieModel(providerId, modelId) {
    const raw = String(modelId ?? "");
    const slash = raw.lastIndexOf("/");
    const plain = fpNormId(slash >= 0 ? raw.slice(slash + 1) : raw);
    if (!plain) return null;
    const core = fpCoreModelId(plain);
    // 模型 id 自带的前缀优先（freepi/deepseek...）；多级前缀取最后一段；裸 id 用 DSH provider id。
    const wanted = [];
    const addProvider = (value) => { const text = fpTrimProvider(value); if (text && !wanted.includes(text)) wanted.push(text); };
    if (slash > 0) { const prefix = raw.slice(0, slash); addProvider(prefix); addProvider(prefix.slice(prefix.lastIndexOf("/") + 1)); }
    addProvider(providerId);
    const providerMatch = (r) => !wanted.length || wanted.includes(fpTrimProvider(r.providerId)) || wanted.includes(fpTrimProvider(r.providerName));
    let strippedHit = null, containsHit = null;
    for (const r of state.data?.rows || []) {
      if (!providerMatch(r)) continue;
      for (const m of r.models || []) {
        if (m.off || m.disabled) continue;
        const ids = [m.apiId, m.id].filter(Boolean).map((x) => fpNormId(x));
        if (ids.includes(plain)) return { r, m };
        if (!strippedHit && ids.some((id) => fpCoreModelId(id) === core || fpNormId(id) === core)) strippedHit = { r, m };
        if (!containsHit) {
          for (const id of ids) { if (id && (plain.includes(id) || id.includes(plain) || core.includes(id) || id.includes(core))) { containsHit = { r, m }; break; } }
        }
      }
    }
    return strippedHit || containsHit;
  }
  function fpActualNameOfModel(m) {
    if (!m) return "-";
    if (m.actual?.name) return m.actual.name;
    if (m.actual?.id) return m.actual.id;
    if (m.realModel?.name) return m.realModel.name;
    if (m.realModel?.id) return m.realModel.id;
    const entries = state.data?.modelLibraryEntries || [];
    const autoIds = [Array.isArray(m.realModelCandidates) ? m.realModelCandidates[0] : null, m.realModelAutomatic?.id].filter(Boolean);
    for (const autoId of autoIds) {
      const entry = entries.find((x) => x.id === autoId);
      if (entry?.name) return entry.name;
      if (entry?.id) return entry.id;
    }
    return "-";
  }
  function fingerActualModel(row) {
    if (!row) return "-";
    // row 已经是 magpie 模型对象时直接取它的实际模型；指纹选择行/测试记录则先匹配。
    if (row.actual || row.realModel || row.realModelAutomatic || (Array.isArray(row.realModelCandidates) && row.realModelCandidates.length)) return fpActualNameOfModel(row);
    const hit = fpFindMagpieModel(row.providerId || row.provider, row.modelId || row.model);
    return hit ? fpActualNameOfModel(hit.m) : "-";
  }
  // 当前实际模型仅展示；设置动作属于下面每个候选；
  function fpActualRowHtml(record) {
    const hit = fpFindMagpieModel(record?.providerId || record?.provider, record?.modelId || record?.model);
    if (!hit) return "";
    const { r, m } = hit;
    const name = fpActualNameOfModel(m);
    return '<div class="fp-actual"><span>实际模型：' + esc(name) + '</span></div>';
  }
  function fpSetActualFromRecord(record) {
    const hit = fpFindMagpieModel(record?.providerId || record?.provider, record?.modelId || record?.model);
    if (!hit) return false;
    const { r, m } = hit;
    const name = fpActualNameOfModel(m);
    if (!name || name === "-") return false;
    const entryId = m.actual?.id || m.realModel?.id || m.realModelAutomatic?.id || (Array.isArray(m.realModelCandidates) ? m.realModelCandidates[0] : null);
    const entry = entryId ? (state.data?.modelLibraryEntries || []).find((x) => x.id === entryId) : null;
    const key = realModelKey(r, m);
    state.actualModels = asMap(state.actualModels);
    for (const legacy of [r.key + "|" + m.id, r.providerId + "||" + m.id]) { delete state.actualModels[legacy]; state.dirtyKeys.actualModels.add(legacy); }
    state.actualModels[key] = { id: entry?.id || entryId || name, name: entry?.name || name, at: Date.now() };
    state.dirtyKeys.actualModels.add(key);
    applyRealModelFeedback(); renderEndurance(); renderGroups(); if (previewState.scheme) renderRoutePreviewBody(); touchConfig();
    return true;
  }
  function fpRecordByActualKey(key) {
    for (const record of state.fingerprints || []) {
      const hit = fpFindMagpieModel(record.providerId || record.provider, record.modelId || record.model);
      if (hit && realModelKey(hit.r, hit.m) === key) return record;
    }
    return null;
  }
  function fpCandidateEntry(candidate) {
    if (fpCombinedCandidate(candidate)) return null;
    const id = String(candidate?.model || "");
    if (!id) return null;
    return (state.data?.modelLibraryEntries || []).find((x) => x.id === id || x.canonicalModelId === id) || null;
  }
  function fpSetCandidateActual(record, candidate) {
    const hit = fpFindMagpieModel(record?.providerId || record?.provider, record?.modelId || record?.model);
    const entry = fpCandidateEntry(candidate);
    if (!hit || !entry) return false;
    const { r, m } = hit, key = realModelKey(r, m);
    state.actualModels = asMap(state.actualModels);
    for (const legacy of [r.key + "|" + m.id, r.providerId + "||" + m.id]) { delete state.actualModels[legacy]; state.dirtyKeys.actualModels.add(legacy); }
    state.actualModels[key] = { id: entry.id, name: entry.name || entry.id, at: Date.now() };
    state.dirtyKeys.actualModels.add(key);
    applyRealModelFeedback(); renderEndurance(); renderGroups(); if (previewState.scheme) renderRoutePreviewBody(); touchConfig();
    return true;
  }
  async function fpStart() {
    if (state.fpBusy || fpState.confirming) return;
    const row = fpSelection();
    if (!row) { toast("还没有可测试的模型：请确认本机 DSH 的「IR连接」插件已连通"); return; }
    const effort = fpEffortOf(row);
    const rounds = fpState.rounds;
    fpState.confirming = true;
    let ok;
    try {
      ok = await confirmAction({
        title: "开始测试",
        body: "将在本机 DSH 的默认工作区开 3 个聊天模式会话，用「" + (row.providerName || row.provider) + " / " + (row.name || row.model) + "」" + (effort ? "（思考档位 " + effort + "）" : "") + " 发 " + rounds + " 轮、共 " + (rounds * 3) + " 个数字题。会消耗该模型额度；同一轮的三个会话同时回答，下一轮在相同会话继续。测试完成后三个会话会直接归档。连接中断时会自动尝试恢复，恢复后接着这次测试继续。",
        confirmLabel: "开始测试",
        focus: "cancel",
      });
    } finally { fpState.confirming = false; }
    if (!ok || state.fpBusy) return;
    const priorTokens = [state.options.irFingerprint?.token, state.options.irFingerprintCancel?.of, state.jobs?.fingerprint?.token, abandonedJobs.get("fingerprint")].map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
    const token = Math.max(Date.now(), ...priorTokens) + 1;
    const model = { provider: row.provider, model: row.model, label: row.name || row.model, ...(effort ? { reasoningEffort: effort } : {}) };
    fpState.cancelling = false;
    state.options = { ...state.options, irFingerprint: { token, ...model, rounds } };
    state.jobs = { ...state.jobs, fingerprint: { phase: "running", token, round: 1, rounds, total: rounds, requestsDone: 0, requestsTotal: rounds * 3, stage: "start", dialogue: [], model, beat: Date.now() } };
    state.fpBusy = true;
    markPending("fingerprint", token);
    renderFingerprint();
    clearTimeout(jobPollTimer);
    pollJobs();
    toast("正在启动测试…");
    try {
      const saved = await flushSave(false);
      if (!saved) throw new Error("启动请求没有保存成功");
    } catch (err) {
      if (Number(abandonedJobs.get("fingerprint") || 0) >= token || Number(state.jobs?.fingerprint?.token) !== token) return;
      pendingJobs.delete("fingerprint");
      abandonedJobs.set("fingerprint", token);
      state.fpBusy = false;
      state.jobs = { ...state.jobs, fingerprint: { phase: "error", token, error: String(err?.message || err) } };
      renderFingerprint();
      toast("测试没能启动：" + String(err?.message || err), "bad");
    }
  }
  async function fpRetry() {
    const job = state.jobs?.fingerprint;
    if (!job || !["error", "timeout"].includes(job.phase) || state.fpBusy || fpState.confirming) return;
    const request = state.options.irFingerprint;
    if (request && Number(request.token) === Number(job.token)) {
      fpState.key = String(request.provider || "") + "|" + String(request.model || "");
      fpState.effort = String(request.reasoningEffort || "");
      fpState.rounds = [1, 2, 3].includes(Number(request.rounds)) ? Number(request.rounds) : 1;
    }
    await fpStart();
  }
  // 单题重试：把 seq/token/round/slot 写进 options，宿主让 DIC 删掉这道题的
  // 旧错误会话、新建会话重发同一道题；这里 bounded 轮询 jobs 快照等结果。
  async function fpRetryQuestion(round, slot) {
    const job = state.jobs?.fingerprint || {};
    if (!job.token || job.phase !== "done" || job.stage !== "done" || fpState.retrying) return;
    const seq = Date.now();
    const key = Number(round) + ":" + Number(slot);
    fpState.retrying = key;
    state.options = { ...state.options, irFpRetry: { seq, token: Number(job.token), round: Number(round), slot: Number(slot) } };
    renderFingerprint();
    try {
      await flushSave(false);
      toast("已请求重试这道题：DIC 会删除旧会话并新建会话重新作答…");
      const deadline = Date.now() + 150000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        let snap = null;
        try { snap = await readJobsSnapshot(); } catch { continue; }
        const next = snap?.fingerprint;
        if (!next) continue;
        state.jobs = { ...state.jobs, fingerprint: next };
        if (state.tab === "fingerprint") renderFingerprint();
        const retry = next.retry;
        if (retry && Number(retry.seq) === seq) {
          if (retry.state === "error") { toast("重试失败：" + (retry.error || "未知原因"), "bad"); return; }
          if (retry.state === "done") {
            await loadFingerprints();
            if (state.tab === "fingerprint") renderFingerprint();
            toast("这道题已重试完成");
            return;
          }
        }
      }
      toast("重试还在等待结果，稍后再看看，或再点一次重试", "bad");
    } finally {
      fpState.retrying = null;
      if (state.tab === "fingerprint") renderFingerprint();
    }
  }
  // 取消正在跑的测试：取消意图写进 options，宿主轮询时看到就会请求 DIC 中断并归档。
  function fpCancel() {
    const job = state.jobs?.fingerprint || {};
    const token = Number(job.token) || 0;
    if (!token) {
      fpState.cancelling = false;
      clearTimeout(fpState.cancelTimer);
      renderFingerprint();
      toast("现在没有正在跑的测试，不用取消");
      return;
    }
    abandonedJobs.set("fingerprint", token);
    pendingJobs.delete("fingerprint");
    const next = { ...state.jobs };
    delete next.fingerprint;
    state.jobs = next;
    state.fpBusy = false;
    fpState.cancelling = false;
    clearTimeout(fpState.cancelTimer);
    clearTimeout(jobPollTimer);
    renderFingerprint();
    state.options = { ...state.options, irFingerprintCancel: { token: Date.now(), of: token } };
    void flushSave(false).then(() => { pollJobs(); });
    toast("已取消测试，DIC 会中断当前回答并把三个会话归档", "good");
  }
  // 手动更新参考库：下载到临时文件再替换，失败不动旧缓存。
  // 点「刷新模型列表」才重新问 DIC 一次：写新的 irFpCatalogAt 后最多轮询 10 秒读 jobs 快照，
  // 看到 fpCatalog.at 变化（或新目录）就重画；没有变化也不常驻定时器，下次点按钮再来。
  async function fpCatalogRefresh() {
    const beforeAt = Number(fpCatalogCacheAt() || 0);
    const token = Date.now();
    state.options = { ...state.options, irFpCatalogAt: token };
    await flushSave(false);
    toast("正在获取模型列表…");
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      let snap = null;
      try { snap = await readJobsSnapshot(); } catch { continue; }
      const next = snap?.fpCatalog || null;
      if (next && Array.isArray(next.providers) && next.providers.length) {
        state.jobs = { ...state.jobs, fpCatalog: next };
        if (Number(next.at || 0) !== beforeAt) { if (state.tab === "fingerprint") renderFingerprint(); toast("模型列表已更新"); return; }
      }
      if (state.tab !== "fingerprint") return;
    }
    if (state.tab === "fingerprint") renderFingerprint();
  }
  function fpCatalogCacheAt() {
    return Number(fpCatalogBest()?.at || 0);
  }
  async function fpBankRefresh() {
    const job = state.jobs?.fpbank || {};
    if (job.phase === "running") return;
    const token = Date.now();
    state.options = { ...state.options, irFpBankRefreshAt: token };
    state.jobs = { ...state.jobs, fpbank: { phase: "running", token, stage: "download", beat: Date.now() } };
    await flushSave(false);
    renderFingerprint();
    toast("正在下载参考数据…");
    clearTimeout(jobPollTimer);
    pollJobs();
  }
  function fpBankLabel() {
    const b = state.data?.fpBank;
    if (b && b.builtAt) return fmtTime(b.builtAt) || String(b.builtAt);
    return "";
  }
  const fpBankCount = () => {
    const n = Number(state.data?.fpBank?.count ?? state.data?.fpBank?.models);
    return Number.isFinite(n) && n > 0 ? n : "";
  };
  function renderFingerprint() {
    const box = $("#fingerprint");
    if (!box) return;
    const models = fpFlatModels();
    const job = state.jobs?.fingerprint || {};
    const bankJob = state.jobs?.fpbank || {};
    const bankBusy = bankJob.phase === "running";
    // 「恢复中」也是进行中：断线的测试任务要继续显示，不能因为断了就消失。
    const resuming = job.phase === "reconnecting";
    const running = job.phase === "running" || resuming || fpState.cancelling;
    const records = state.fingerprints || [];
    const bankHead = '<span class="fp-bank">参考数据 ' + (fpBankLabel() ? '<b>' + esc(fpBankLabel()) + '</b>' : "尚未下载") + (fpBankCount() ? ' · <b>' + esc(fpBankCount()) + '</b> 个模型' : "") + '</span>' +
      '<button class="btn" type="button" data-fp-catalog-refresh title="重新向 DIC 获取模型列表并保存到本机">刷新模型列表</button>' +
      '<button class="btn" type="button" data-fp-bank' + (bankBusy ? " disabled" : "") + ' title="' + esc(bankBusy ? "正在下载参考数据" : "参考数据每 7 天自动更新；点此立即下载最新参考数据并缓存到插件目录") + '">' + (bankBusy ? (bankJob.stage === "download" ? "下载中…" : "更新中…") : "更新参考数据") + '</button>';
    const openRecord = fpState.open == null ? (records[0] || null) : (records.find((r) => r.at === fpState.open) || null);
    if (!models.length) {
      const emptyText = state.jobs?.bridge?.connected === true
        ? "还没获取模型列表：点右上角「刷新模型列表」重新获取。"
        : "还没获取模型列表：先在本机 DSH 启用「IR连接」（DIC），点「刷新模型列表」重试";
      box.innerHTML = '<section class="fp-card"><div class="fp-head"><h2>模型指纹</h2><div class="fp-head-side">' + bankHead + '</div></div>' +
        '<div class="empty-card"><span class="t">还没有可测试的模型</span><span class="d">' + emptyText + '</span></div></section>' +
        (openRecord ? fpResultCard(openRecord) : "") + (records.length ? fpHistoryCard(records) : "");
      return;
    }
    const selected = fpSelection();
    const effort = fpEffortOf(selected);
    const selectedLabel = fpModelLabel(selected);
    const efforts = selected?.efforts || [];
    const effortOptions = efforts.length
      ? efforts.map((e) => '<option value="' + esc(e.id) + '"' + (e.id === effort ? " selected" : "") + '>' + esc(e.name || e.id) + '</option>').join("")
      : '<option value="">默认</option>';
    const stage = job.stage || "";
    const round = Number(job.round) || 1, rounds = Number(job.rounds || job.total) || fpState.rounds;
    const answered = Number(job.requestsDone) || 0, asked = Number(job.requestsTotal) || rounds * 3;
    const jobModel = job.model || null;
    const jobLabel = jobModel ? ((jobModel.label || jobModel.model || "") + (jobModel.reasoningEffort ? " · 思考 " + jobModel.reasoningEffort : "")) : "";
    const progressText = () => {
      if (fpState.cancelling) return "正在取消，DIC 会中断当前回答并把三个会话归档…";
      if (resuming) return "连接中断，正在尝试恢复…恢复后会自动接着这次测试继续（进度已保留）。";
      if (stage === "start") return "正在确认 IR连接 连通，并把请求模型、思考档位、测试内容交给 DIC…";
      if (stage === "bank") return "正在读取本地参考数据；普通测试不会联网更新。";
      if (stage === "open") return "DIC 正在默认工作区创建 3 个聊天模式会话…";
      if (stage === "retry") {
        const r = job.retrying;
        return r ? "正在重试第 " + r.round + " 轮 · 题 " + (Number(r.slot) + 1) + "：DIC 已删除旧的错误会话，正在新建会话重新作答…" : "正在重试这道题…";
      }
      if (stage === "ask") return "第 " + round + " / " + rounds + " 轮 · DIC 正在 3 个聊天会话里作答 · 已完成 " + answered + " / " + asked + " 个请求" + (jobLabel ? " · " + jobLabel : "");
      if (stage === "archive") return "比对完成，IR 已通知 DIC 结束，正在归档三个会话…";
      if (stage === "done") return "测试结束";
      return "正在等待 DIC…" + (jobLabel ? " · " + jobLabel : "");
    };
    const progress = running
      ? '<div class="fp-progress"><span class="fp-spin" aria-hidden="true"></span><span class="fp-progress-text">' + esc(progressText()) + '</span></div>'
      : job.phase === "cancelled" ? '<div class="fp-progress"><span class="dim">上次测试已取消</span></div>'
      : ["error", "timeout"].includes(job.phase) ? '<div class="fp-error">测试失败：' + esc(job.error || "未知错误") + ' <button class="btn" id="fpRetry" type="button">重试测试</button></div>' : "";
    const dialogue = Array.isArray(job.dialogue) ? job.dialogue : [];
    // 单题重试只对「整次测试已结束、这一题确实失败」的行提供：DIC 会删掉
    // 这题的旧错误会话、新建一个同模型会话重发同一道题。
    const retryingKey = job.retrying ? job.retrying.round + ":" + job.retrying.slot : (fpState.retrying || "");
    const canRetryQuestion = job.phase === "done" && job.stage === "done" && Boolean(job.token);
    const dialogueHtml = dialogue.length ? '<div class="fp-dialogue"><h3>测试内容与结果（' + dialogue.length + ' 条）</h3>' + dialogue.map((d) => {
      const name = d.state === "done" && d.interrupted
        ? (d.interrupted === "max-tokens" ? "已返回（被输出上限截断）" : "已返回（空闲超时中断）")
        : ({ running: "等待回答", done: "已返回", failed: "未成功", cancelled: "已中断", queued: "排队中" }[d.state] || "准备中");
      const answer = d.state === "done" ? (d.answer || "（空回答）") : (d.error || name);
      const key = d.round + ":" + d.slot;
      const retryButton = d.state === "failed" && canRetryQuestion
        ? '<button class="btn fp-retry" type="button" data-fp-retry="' + esc(key) + '"' + (retryingKey ? " disabled" : "") + ' title="删除这道题的旧错误会话并新建会话重新作答">' + (retryingKey === key ? "重试中…" : "重试") + '</button>'
        : "";
      return '<div class="fp-turn-wrap"><details class="fp-turn"' + (d.state === "failed" ? " open" : "") + '><summary>第 ' + esc(d.round) + ' 轮 · 题 ' + (Number(d.slot) + 1) + ' · ' + name + '</summary>' +
        '<p><b>测试内容：</b>' + esc(d.prompt || "") + '</p>' +
        '<p><b>测试结果：</b>' + esc(answer) + '</p></details>' + retryButton + '</div>';
    }).join("") + '</div>' : "";
    box.innerHTML =
      '<section class="fp-card">' +
        '<div class="fp-head"><h2>模型指纹</h2><div class="fp-head-side">' + bankHead + '</div></div>' +
      '<p class="setting-note">通过本机 DSH 的「IR连接」（DIC）插件测试：IR 把所选模型、思考档位和测试内容交给 DIC，DIC 在默认工作区开 3 个聊天模式会话作答，回答原样交回，由本地参考库比对。每轮 3 个请求，默认 1 轮，可设 2–3 轮并在同一会话继续；全部结束后三个会话直接归档。会消耗额度。连接中断时会自动尝试恢复，恢复后接着这次测试继续（进度已保留）；确实失败后可以点「重试测试」再试一次。测试前不会改动 magpie 的任何配置。</p>' +
        '<div class="fp-controls">' +
          '<div class="fp-field"><span>模型（DSH）</span><button class="fp-model-select" id="fpModel" type="button" aria-haspopup="listbox" aria-expanded="false" title="' + esc(selectedLabel) + '"><span class="fp-model-current">' + esc(selectedLabel) + '</span><svg class="fp-select-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button></div>' +
          '<label class="fp-field">思考档位<select id="fpEffort"' + (efforts.length ? "" : " disabled") + '>' + effortOptions + '</select></label>' +
          '<label class="fp-field">轮数<select id="fpRounds">' + [1, 2, 3].map((n) => '<option value="' + n + '"' + (fpState.rounds === n ? " selected" : "") + '>' + n + " 轮（" + (n * 3) + " 个请求）</option>").join("") + '</select></label>' +
          '<button class="btn primary" id="fpStart" type="button"' + (running ? " disabled" : "") + '>' + (fpState.cancelling ? "正在取消…" : running ? "测试中…" : "开始测试") + '</button>' +
          (running ? '<button class="btn danger-text" id="fpCancel" type="button"' + (fpState.cancelling ? " disabled" : "") + '>' + (fpState.cancelling ? "正在取消…" : "取消测试") + '</button>' : "") +
        '</div>' +
        (selected ? '<p class="fp-pin">当前设置的实际模型为：<b>' + esc(fingerActualModel({ providerId: selected.provider, modelId: selected.model })) + '</b>' + (effort ? ' · 思考档位 <b>' + esc(effort) + '</b>' : ' · 默认思考档位') + '</p>' : "") +
        progress + dialogueHtml +
      '</section>' +
      (openRecord ? fpResultCard(openRecord)
        : '<div class="empty-card"><span class="t">还没有测试结果</span><span class="d">选定模型后点「开始测试」，完成后这里会列出与参考数据最相似的前 10 个模型。测试前不会改动 magpie 的任何配置。</span></div>') +
      (records.length ? fpHistoryCard(records) : "");
  }
  function fpResultCard(record) {
    const results = Array.isArray(record.results) ? record.results : [];
    const rows = results.map((r, i) => {
      const combined = fpCombinedCandidate(r);
      const hit = fpFindMagpieModel(record?.providerId || record?.provider, record?.modelId || record?.model);
      const entry = fpCandidateEntry(r);
      const current = hit && (state.actualModels || {})[realModelKey(hit.r, hit.m)];
      const already = entry && current?.id === entry.id;
      const button = hit ? '<button class="btn" type="button" data-fp-candidate-record="' + esc(record.at) + '" data-fp-candidate="' + i + '"' + (!entry || already ? " disabled" : "") + ' title="' + esc(combined ? "组合候选不能设为单一实际模型" : !entry ? "候选尚未收录于模型库" : "将此候选设为当前模型的实际模型") + '">' + (already ? "已是实际模型" : "设置为实际模型") + '</button>' : "";
      return '<div class="fp-result">' +
        '<span class="rank">' + (i + 1) + '</span>' +
        '<span class="who"><b>' + esc(fpCandidateName(r)) + '</b><span class="mono">' + esc(r.model) + (r.family_name ? " · " + esc(r.family_name) : "") + '</span></span>' +
        '<span class="score">' + esc(fpScore(r)) + (r.rounds > 1 ? '<span class="dim"> ' + r.rounds + ' 轮</span>' : "") + '</span>' +
        button +
        '</div>';
    }).join("");
    // 失败样本也能直接重试：只有当前这次测试（token 相同）且整次已结束时才给按钮。
    const job = state.jobs?.fingerprint || {};
    const canRetrySample = job.phase === "done" && job.stage === "done" && record.requestToken && Number(job.token) === Number(record.requestToken);
    const retryingKey = job.retrying ? job.retrying.round + ":" + job.retrying.slot : (fpState.retrying || "");
    const samples = (record.samples || []).map((s) => {
      const key = s.round + ":" + s.slot;
      const retry = !s.ok && canRetrySample && Number.isInteger(s.round) && Number.isInteger(s.slot)
        ? '<button class="btn fp-retry" type="button" data-fp-retry="' + esc(key) + '"' + (retryingKey ? " disabled" : "") + ' title="删除这道题的旧错误会话并新建会话重新作答">' + (retryingKey === key ? "重试中…" : "重试") + '</button>'
        : "";
      const note = s.ok ? "已返回 " + s.numbers + " 个数字" + (s.interrupted === "max-tokens" ? "（被输出上限截断）" : s.interrupted === "idle" ? "（空闲超时中断）" : "") : s.error || "失败";
      return '<span class="fp-sample' + (s.ok ? "" : " bad") + '" title="' + esc(note) + '">' + (s.ok ? s.numbers : "×") + "/" + esc(s.expected_count) + '</span>' + retry;
    }).join("");
    return '<section class="fp-card">' +
      '<div class="fp-head"><h2>测试结果</h2><span class="dim">' + esc(fmtTime(record.at) || "") + ' · ' + esc(record.modelName || record.modelId) + (record.reasoningEffort ? ' · 思考档位 ' + esc(record.reasoningEffort) : "") + ' · ' + esc(fpDecisionName(record.decision)) + '</span></div>' +
      '<p class="setting-note">相似度仅表示参考库内的匹配程度，不代表实际型号已确认，也不包含参考库外模型。组合候选表示这些型号不可区分，并非同时检测到两个模型。</p>' +
      fpActualRowHtml(record) +
      (results.length ? '<div class="fp-results">' + rows + '</div>' : '<p class="setting-note">这一轮没有得出可比对的模型：' + esc(fpDecisionName(record.decision)) + '。</p>') +
      (samples ? '<div class="fp-samples"><span class="dim">每次回答的数字数 / 要求数</span>' + samples + '</div>' : "") +
      '</section>';
  }
  function fpHistoryCard(records) {
    const rows = records.slice(0, 100).map((r) => {
      const top = (r.results || [])[0];
      return '<div class="fp-history-row' + (fpState.open === r.at ? " on" : "") + '">' +
        '<button class="fp-history-main" type="button" data-fp-open="' + esc(r.at) + '">' +
          '<span class="when">' + esc(fmtTime(r.at) || "") + '</span>' +
          '<span class="who">' + esc(r.providerId) + ' · ' + esc(r.modelName || r.modelId) + (r.reasoningEffort ? '<span class="dim"> · 思考 ' + esc(r.reasoningEffort) + '</span>' : "") + '</span>' +
          '<span class="out">' + esc(fpDecisionName(r.decision) + (top ? " · " + fpCandidateName(top) : "")) + '</span>' +
          '<span class="dim">' + esc(r.rounds + " 轮") + '</span>' +
        '</button>' +
        '<button class="icon-btn danger" type="button" data-fp-del="' + esc(r.at) + '" aria-label="删除这条记录" title="删除这条记录"><svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2m-7 0 1 10h8l1-10M9 9v4m2-4v4"/></svg></button>' +
        '</div>';
    }).join("");
    return '<section class="fp-card">' +
      '<div class="fp-head"><h2>最近记录</h2><span class="dim">最多保留 100 条</span><span class="spacer"></span>' +
      '<button class="btn" type="button" data-fp-clear>清空记录</button></div>' +
      '<div class="fp-history">' + rows + '</div>' +
      '</section>';
  }
  function fpChooseModel(key) {
    if (!key) return;
    if (state.jobs?.fingerprint?.phase === "running") fpCancel();
    fpState.key = key;
    fpState.effort = "";
    store.set("fp.modelKey", fpState.key);
    store.set("fp.effort", "");
    renderFingerprint();
  }
  function openFpModelMenu(anchor) {
    closeMenu();
    const el = $("#menu");
    if (!el) return;
    el.innerHTML = "";
    el.classList.add("fp-model-picker");
    const options = document.createElement("div");
    options.className = "fp-model-options";
    options.setAttribute("role", "listbox");
    options.setAttribute("aria-label", "模型（DSH）");
    const top = document.createElement("div"); top.className = "fp-model-spacer";
    const content = document.createElement("div"); content.className = "fp-model-content";
    const currentKey = fpSelection() ? fpKeyOf(fpSelection()) : "";
    for (const entry of fpModelMenuEntries()) {
      if (entry.group) {
        const head = document.createElement("div");
        head.className = "fp-model-group";
        head.textContent = entry.label;
        content.appendChild(head);
        continue;
      }
      const option = document.createElement("button");
      option.type = "button";
      option.className = "it fp-model-option" + (entry.key === currentKey ? " on" : "");
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(entry.key === currentKey));
      option.dataset.fpModelKey = entry.key;
      option.textContent = entry.label;
      option.title = entry.label;
      content.appendChild(option);
    }
    const bottom = document.createElement("div"); bottom.className = "fp-model-spacer";
    options.append(top, content, bottom);
    el.appendChild(options);
    el.hidden = false;
    const selected = content.querySelector('[aria-selected="true"]') || content.querySelector(".fp-model-option");
    const rowHeight = selected && selected.offsetHeight > 0 ? Math.max(20, selected.offsetHeight) : 32;
    const before = selected ? selected.offsetTop : 0;
    const after = selected ? Math.max(0, content.offsetHeight - before - selected.offsetHeight) : 0;
    // 固定 360 高；只有按钮下方视口空间不足时才收缩，永远在下方展开。
    const rect = anchor.getBoundingClientRect();
    const roomBelow = Math.max(2 * rowHeight, innerHeight - rect.bottom - 16);
    const layout = fpModelMenuLayout({ maxHeight: Math.min(360, roomBelow), rowHeight, before, after });
    options.style.height = layout.height + "px";
    bottom.style.height = layout.bottomPad + "px";
    positionFpMenuBelow(anchor, el);
    options.scrollTop = layout.scrollTop;
    menu.el = el;
    menu.owner = anchor;
    anchor.classList.add("on");
    anchor.setAttribute("aria-expanded", "true");
  }
  $("#fingerprint").addEventListener("change", (e) => {
    const effort = e.target.closest("#fpEffort");
    if (effort) { fpState.effort = effort.value; store.set("fp.effort", fpState.effort); renderFingerprint(); return; }
    const rounds = e.target.closest("#fpRounds");
    if (rounds) { fpState.rounds = [1, 2, 3].includes(Number(rounds.value)) ? Number(rounds.value) : 1; store.set("fp.rounds", fpState.rounds); }
  });
  document.addEventListener("click", (e) => {
    const pick = e.target.closest("[data-fp-model-key]");
    if (!pick) return;
    e.stopPropagation();
    const key = pick.dataset.fpModelKey;
    closeMenu();
    fpChooseModel(key);
  });
  $("#fingerprint").addEventListener("click", async (e) => {
    if (e.target.closest("#fpModel")) { openFpModelMenu(e.target.closest("#fpModel")); return; }
    if (e.target.closest("#fpStart")) { fpStart(); return; }
    if (e.target.closest("#fpRetry")) { fpRetry(); return; }
    const retryQuestion = e.target.closest("[data-fp-retry]");
    if (retryQuestion) {
      if (retryQuestion.disabled) return;
      const [round, slot] = String(retryQuestion.dataset.fpRetry || "").split(":");
      void fpRetryQuestion(Number(round), Number(slot));
      return;
    }
    if (e.target.closest("#fpCancel")) { fpCancel(); return; }
    if (e.target.closest("[data-fp-catalog-refresh]")) { void fpCatalogRefresh(); return; }
    const candidateButton = e.target.closest("[data-fp-candidate]");
    if (candidateButton) {
      if (candidateButton.disabled) return;
      const record = (state.fingerprints || []).find((r) => r.at === Number(candidateButton.dataset.fpCandidateRecord));
      const candidate = record?.results?.[Number(candidateButton.dataset.fpCandidate)];
      if (record && candidate && fpSetCandidateActual(record, candidate)) { toast("已设为实际模型", "good"); renderFingerprint(); }
      return;
    }
    const setActual = e.target.closest("[data-fp-set-actual]");
    if (setActual) {
      const record = fpRecordByActualKey(setActual.dataset.fpSetActual);
      if (record && fpSetActualFromRecord(record)) { toast("已设为实际模型", "good"); renderFingerprint(); }
      return;
    }
    if (e.target.closest("[data-fp-bank]")) { fpBankRefresh(); return; }
    const open = e.target.closest("[data-fp-open]");
    if (open) { fpState.open = fpState.open === Number(open.dataset.fpOpen) ? null : Number(open.dataset.fpOpen); renderFingerprint(); return; }
    const del = e.target.closest("[data-fp-del]");
    if (del) {
      const ok = await confirmAction({ title: "删除测试记录", body: "确定删除这条测试记录吗？", confirmLabel: "删除" });
      if (!ok) return;
      state.fingerprints = (state.fingerprints || []).filter((r) => r.at !== Number(del.dataset.fpDel));
      if (fpState.open === Number(del.dataset.fpDel)) fpState.open = null;
      state.options = { ...state.options, irFingerprintAction: { token: Date.now(), action: "delete", at: Number(del.dataset.fpDel) } };
      touchConfig();
      renderFingerprint();
      toast("已删除测试记录");
      return;
    }
    if (e.target.closest("[data-fp-clear]")) {
      const ok = await confirmAction({ title: "清空测试记录", body: "确定清空全部 " + (state.fingerprints || []).length + " 条测试记录吗？", confirmLabel: "清空" });
      if (!ok) return;
      state.fingerprints = [];
      state.options = { ...state.options, irFingerprintAction: { token: Date.now(), action: "clear" } };
      touchConfig();
      renderFingerprint();
      toast("已清空测试记录");
    }
  });


  // ── 上下文压缩：本机保存的模型清单 ───────────────────
  // 勾选键用 Magpie 目录的 provider/内部模型 ID，apiId 仅供上游调用；多账号去重。
  // 保存后宿主把它写成插件自己的压缩模型组；页面不再从路由组 compact 规则反推。
  function compressChoices() {
    const map = new Map();
    const infos = state.data?.routingData?.modelInfo || {};
    for (const r of state.data?.rows || []) for (const m of r.models || []) {
      const ref = r.providerId + "/" + (m.id || m.apiId);
      let x = map.get(ref);
      if (!x) { x = { ref, r, m, accounts: [], tps: null, left: -1, free: false }; map.set(ref, x); }
      if (r.account && !x.accounts.includes(r.account)) x.accounts.push(r.account);
      if ((r.totalLeft || 0) > x.left) { x.left = r.totalLeft || 0; x.r = r; x.m = m; }
      const info = infos[r.providerId + "|" + m.id] || infos[r.providerId + "|" + (m.apiId || m.id)];
      const tps = Number.isFinite(info?.tps) && info.tps > 0 ? info.tps : null;
      if (tps != null && (x.tps == null || tps > x.tps)) x.tps = tps;
      if (m.type === "free") x.free = true;
    }
    return [...map.values()].sort((a, b) => {
      const av = a.tps == null ? Infinity : -a.tps, bv = b.tps == null ? Infinity : -b.tps;
      if (av !== bv) return av - bv;
      return a.ref.localeCompare(b.ref);
    });
  }
  function compressSavedModels() {
    return Array.isArray(state.compressSaved?.models) ? state.compressSaved.models : [];
  }
  function normalizeCompressEffort(value) {
    return ["none","minimal","low","medium","high","xhigh","max"].includes(value) ? value : "low";
  }
  function compressDirty() {
    const saved = state.compressSaved || { on: false, models: [], group: false };
    const cur = Array.isArray(state.compressModels) ? state.compressModels : [];
    const on = state.settings.compressOn === true;
    const same = cur.length === compressSavedModels().length && cur.every((x) => compressSavedModels().includes(x));
    return on !== (saved.on === true) || !same || normalizeCompressEffort(state.compressEffort) !== normalizeCompressEffort(saved.effort) || (on && cur.length > 0 && saved.group !== true);
  }
  // 操作行只显示数量；具体顺序固定说明，不把模型名挤成一长串。
  function compressSummaryText() {
    const n = Array.isArray(state.compressModels) ? state.compressModels.length : 0;
    const stateText = compressDirty() ? "未保存" : "已保存";
    return (n ? "已勾选 " + n + " 个模型" : "还没勾选模型") + " · " + stateText + " · 按可用量从多到少尝试";
  }
  function updateCompressSummary() {
    const el = $("#compressSummary");
    if (el) el.textContent = compressSummaryText();
    const btn = $("[data-compress-apply]");
    if (btn) {
      const busy = state.jobs?.compress?.phase === "running";
      btn.hidden = !compressDirty() && !busy;
      btn.disabled = busy;
      btn.textContent = busy ? "保存中…" : "保存";
    }
  }




  // ── 设置 ────────────────────────────────────────────
  // 本机 DSH 连通状态与指纹模型目录都只读 state.jobs 快照：
  //   · 进入设置页只读一次 jobs（go() 里调用 readBridgeOnce）；点「测试连通性」后
  //     最多轮询 10 秒等结果，没有常驻定时器；
  //   · 指纹目录来自 data.js 的本地缓存（state.data.fpCatalog）与 jobs.fpCatalog，
  //     进入指纹页只读一次 jobs，点「刷新模型列表」才写 token 并 bounded 轮询。
  // 之前每 5 秒/4 秒的轮询会让 DIC 的 health 改写 jobs、模型列表闪烁，也违背
  // 「连上就停」的宿主约定（宿主不再发无谓的健康检查）。
  let bridgeReadSeq = 0;
  let bridgeTestSeq = 0;
  let bridgeMarkup = "";
  const BRIDGE_TEST_WAIT_MS = 10000;
  const BRIDGE_TEST_POLL_MS = 1000;
  function updateBridgeStatus() {
    const el = document.getElementById("bridgeStatus");
    if (!el) return;
    const next = bridgeStatusMarkup();
    if (next !== bridgeMarkup) { el.innerHTML = next; bridgeMarkup = next; }
  }
  // 进入设置页只读一次 jobs：拿到宿主最新写下的 bridge 就重画这一块。
  async function readBridgeOnce() {
    const seq = ++bridgeReadSeq;
    if (state.tab !== "settings") return;
    try {
      const snapshot = await readJobsSnapshot();
      if (seq !== bridgeReadSeq || state.tab !== "settings") return;
      if (!pendingJobs.has("bridge")) state.jobs = { ...state.jobs, bridge: snapshot.bridge || null };
    } catch { /* 保留旧状态，不假装掉线也不伪造已连接。 */ }
    if (seq !== bridgeReadSeq || state.tab !== "settings") return;
    updateBridgeStatus();
  }
  // 点了「测试连通性」后最多等 10 秒：读 jobs 快照，直到同一个 token 的测试结果落地。
  // 没有常驻定时器；超时给明确结论并清掉待回音，之后可再点按钮重试。
  async function pollBridgeStatus(token) {
    const seq = ++bridgeTestSeq;
    const deadline = Date.now() + BRIDGE_TEST_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, BRIDGE_TEST_POLL_MS));
      if (seq !== bridgeTestSeq) return;
      let snapshot = null;
      try { snapshot = await readJobsSnapshot(); } catch { continue; }
      if (seq !== bridgeTestSeq) return;
      const b = snapshot?.bridge || null;
      if (!b || Number(b.token || 0) !== Number(token)) continue;
      state.jobs = { ...state.jobs, bridge: b };
      if (b.phase !== "testing") { pendingJobs.delete("bridge"); updateBridgeStatus(); return; }
      updateBridgeStatus();
    }
    if (seq !== bridgeTestSeq) return;
    pendingJobs.delete("bridge");
    state.jobs = { ...state.jobs, bridge: { ...(state.jobs?.bridge || {}), phase: "error", connected: false, error: "连通性测试超时：本机 DSH 没有在 10 秒内回应，再点一次「测试连通性」重试" } };
    updateBridgeStatus();
    toast("连通性测试超时，请再点一次「测试连通性」", "bad");
  }
  function bridgeStatusMarkup() {
    const bridge = state.jobs?.bridge || {};
    const testing = bridge.phase === "testing";
    const online = !testing && bridge.connected === true;
    // 只有宿主明确写 phase=error 才是「连接异常」；正常的未连通 phases=disconnected，
    // 即使 error 里带着「未连接」也不该把灯打红。
    const failed = !testing && !online && bridge.phase === "error";
    const text = testing ? "正在测试" : online ? "已连接" : failed ? "连接异常" : "未连接";
    const checked = fmtTime(bridge.checkedAt) || "";
    const errorText = String(bridge.error || "");
    const detail = online
      ? '<p class="setting-note bridge-detail">已连接' + (bridge.peer ? ' · ' + esc(bridge.peer) : '') + (checked ? ' · 检查时间 ' + esc(checked) : '') + '</p>'
      : testing
        ? '<p class="setting-note bridge-detail">正在测试本机 DSH 的「IR连接」（DIC）连通性，最多等 10 秒。</p>'
        : '<p class="setting-note bridge-detail">需在本机 DSH 安装并启用 DIC 插件（点名称打开仓库）</p>';
    return '<div class="bridge-status" role="status" aria-live="polite"><span class="bridge-lamp' + (online ? ' online' : failed ? ' error' : '') + '" aria-hidden="true"></span>' +
      '<a class="link bridge-name" href="https://github.com/yuexian7/dsh-ir-connect" target="_blank" rel="noopener noreferrer">IR连接（DIC）</a>' +
      '<span class="bridge-text">' + text + '</span>' +
      '<button class="btn" type="button" data-bridge-test' + (testing ? ' disabled' : '') + '>' + (testing ? '<span class="rp-spin" aria-hidden="true"></span> 测试中…' : '测试连通性') + '</button></div>' +
      detail +
      (!online && !testing && errorText && errorText !== "未连接" ? '<p class="setting-note warning-note">' + esc(errorText) + '</p>' : '') +
      (!online && !testing ? '<p class="setting-note">测试仅检查本机服务，不请求模型、不消耗账号额度。</p>' : '');
  }
  // ── 路由范围配置与最近观察记录（R20）
  // 范围是保存的配置，不是执行凭证；观察记录必须与实际动作区分。
  const ROUTE_SCOPE_ITEMS = [
    { id: "chatLimit", name: "调用限制", note: "带工具时置后但不跳过模型，需配套实验网关；此处只显示配置匹配" },
    { id: "compress", name: "上下文压缩模型", note: "压缩请求改走插件维护的压缩组" },
    { id: "upstream", name: "上游异常处理", note: "识别到异常后把模型排到队尾或暂停使用" },
    { id: "image", name: "图片预处理", note: "移除重复图片、修整非常规 JPEG" },
  ];
  const ROUTE_SCOPE_DEFAULT = { chatLimit: "all", compress: "all", upstream: "ir", image: "ir" };
  function routeScopeOf(id) {
    const cfg = state.settings && state.settings.routeScopes;
    const v = cfg && typeof cfg === "object" ? cfg[id] : null;
    if (v === "all" || v === "ir") return v;
    return ROUTE_SCOPE_DEFAULT[id] || "all";
  }
  // 宿主把归档观察等记录存进插件日志；不回显旧记录里未经证明的执行结论。
  function activityList(id) {
    const list = state.data && state.data.activity && state.data.activity[id];
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    return list.filter((x) => x && typeof x === "object").slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)).filter((x) => {
      const key = JSON.stringify([x.ref || "", x.at || 0, x.provider || "", x.model || "", x.kind || "", x.detail || ""]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 5);
  }
  function activityDetail(id, x) {
    if (id === "upstream") {
      const kind = x && x.kind === "message" ? "错误（message）" : x && x.kind === "content" ? "回复（content）" : "未知种类";
      return String((x && x.model) || "未知模型") + " · " + kind + " 异常" + (x && x.detail ? " · " + String(x.detail) : "");
    }
    if (id === "chatLimit") {
      return x && x.kind === "configured-match"
        ? String(x.detail || "按当前配置匹配；不代表历史请求已置后或跳过")
        : "旧版调用限制记录：缺少实际尝试顺序证据，不能确认已置后或跳过";
    }
    return String((x && x.detail) || "");
  }
  function activityRows(id, empty) {
    const list = activityList(id);
    if (!list.length) return '<p class="setting-note activity-empty">' + esc(empty) + "</p>";
    return '<div class="activity">' + list.map((x) =>
      '<div class="activity-row"><span class="when">' + esc((fmtTime(x && x.at) || "—").replace(/^\d{4}-/, "")) + '</span>' +
      '<span class="what">' + esc(activityDetail(id, x)) + "</span></div>").join("") + "</div>";
  }
  // 所有观察记录统一放在路由范围板块，不把归档命中声称为已执行排队/暂停。
  function guardLogHtml() {
    return activityRows("upstream", "还没有识别到异常。");
  }
  let activityPollTimer = 0;
  let activityPollGeneration = 0;
  let activityRead = null;
  function activityPageVisible() { return state.tab === "settings" && !document.hidden; }
  function loadActivity() {
    if (!activityRead) activityRead = (async () => {
      const stamp = Date.now();
      await Promise.allSettled([
        inject("observations.js?_=" + stamp, "ir-observations"),
        inject("live-observations.js?_=" + stamp, "ir-live-observations"),
      ]);
      const snapshot = window.__IR_ACTIVITY__;
      const base = snapshot && typeof snapshot === "object" ? (snapshot.activity || snapshot) : null;
      const liveSnapshot = window.__IR_LIVE_ACTIVITY__;
      const live = liveSnapshot && typeof liveSnapshot === "object" ? (liveSnapshot.activity || liveSnapshot) : null;
      if (!base && !live) return null;
      const merged = base && typeof base === "object" ? { ...base } : {};
      for (const [id, list] of Object.entries(live || {})) {
        if (!Array.isArray(list)) continue;
        merged[id] = [...list, ...(Array.isArray(merged[id]) ? merged[id] : [])];
      }
      return merged;
    })().finally(() => { activityRead = null; });
    return activityRead;
  }
  async function pollActivity(generation) {
    if (generation !== activityPollGeneration || !activityPageVisible()) return;
    try {
      const activity = await loadActivity();
      if (generation !== activityPollGeneration || !activityPageVisible()) return;
      if (activity && state.data) {
        state.data.activity = activity;
        document.querySelectorAll("[data-activity-records]").forEach((el) => {
          const html = activityRows(el.dataset.activityRecords, "还没有记录。");
          if (el.innerHTML !== html) el.innerHTML = html;
        });
      }
    } catch { /* 旧版本或未生成文件时保留现有记录，不用当前时间伪造新事件。 */ }
    if (generation === activityPollGeneration && activityPageVisible()) activityPollTimer = setTimeout(() => pollActivity(generation), 5000);
  }
  function syncActivityPolling() {
    clearTimeout(activityPollTimer);
    const generation = ++activityPollGeneration;
    if (activityPageVisible()) void pollActivity(generation);
  }
  document.addEventListener("visibilitychange", syncActivityPolling);
  addEventListener("pagehide", () => { clearTimeout(activityPollTimer); activityPollGeneration++; });
  addEventListener("pageshow", syncActivityPolling);
  function routeScopeHtml() {
    // 设置页渲染后启动轻量文件读取：不触发宿主刷新，不重算额度，不重画设置页。
    clearTimeout(activityPollTimer);
    activityPollGeneration++;
    activityPollTimer = setTimeout(syncActivityPolling, 0);
    const items = ROUTE_SCOPE_ITEMS.map((it) => {
      const v = routeScopeOf(it.id);
      return '<div class="scope-item"><div class="set-row"><div class="lbl"><b>' + esc(it.name) + "</b><span>" + esc(it.note) + "</span></div>" +
        '<select data-routescope="' + it.id + '" aria-label="' + esc(it.name) + '的范围配置">' +
        '<option value="all"' + (v === "all" ? " selected" : "") + ">配置范围：全部路由方式</option>" +
        '<option value="ir"' + (v === "ir" ? " selected" : "") + ">配置范围：仅 IR 路由方式</option>" +
        '</select></div><div data-activity-records="' + it.id + '">' + activityRows(it.id, "还没有记录。") + "</div></div>";
    }).join("");
    return '<section class="set-group scope-group"><div class="set-group-head"><h2>路由范围配置与观察记录</h2></div>' +
      '<div class="set-group-body"><p class="setting-note">这里保存各项功能的适用范围配置，不是执行状态。调用限制需配套实验网关：带工具时优先尝试同级的其他模型，失败时仍可尝试本模型；原版网关只保存标记，不执行置后。</p>' +
      items + '<p class="setting-note">每项最多显示最近 5 条观察记录，按真实事件时间排序。记录由插件后台补采归档后写入日志，页面每 5 秒读取已生成的观察文件，并非请求实时触发回执。调用限制按当前配置匹配历史请求，不代表当时配置、实际尝试顺序或已执行置后；旧版记录也不作为执行证据。</p></div></section>';
  }

  function classificationSettingsHtml() {
    const c = classificationDraft || classificationConfig();
    const dirty = !sameValue(c, classificationConfig());
    const scoreMode = c.abilityMode === "score";
    const row = (key, title, high, price) => {
      const equal = c[key + "Equal"] === true;
      const source = c[key + "Source"];
      const select = price ? '<select data-classification="' + key + 'Source" aria-label="' + title + '价格来源">' + [["cacheRead", "缓存读取价"], ["input", "输入价"], ["output", "输出价"]].map(([v, t]) => '<option value="' + v + '"' + (source === v ? " selected" : "") + ">" + t + "</option>").join("") + "</select>" : "";
      const hint = price ? "美元 / 百万 token" : scoreMode ? "所选模型维度分数 · 0–100" : "所选模型维度排名 · 正整数，名次越小越优";
      const upward = price ? high : scoreMode ? key === "strong" : key !== "strong";
      return '<div class="set-row classification-row"><div class="lbl"><b>' + title + "</b><span>" + hint + "</span></div>" + select +
        '<select data-classification="' + key + 'Equal" aria-label="' + title + '边界是否含等号"><option value="false"' + (!equal ? " selected" : "") + ">" + (upward ? "&gt;" : "&lt;") + '</option><option value="true"' + (equal ? " selected" : "") + ">" + (upward ? "≥" : "≤") + "</option></select>" +
        '<input type="number" data-classification="' + key + '" value="' + esc(c[key]) + '"' + (price ? ' min="0" step="any"' : scoreMode ? ' min="0" max="100" step="any"' : ' min="1" step="1"') + ' aria-label="' + title + '分界值"></div>';
    };
    return '<section class="set-group classification-group"><div class="set-group-head"><h2>模型分类与强弱判定</h2><button class="btn primary" type="button" data-classification-save' + (dirty || classificationSaving ? "" : " hidden") + (classificationSaving ? " disabled" : "") + ">" + (classificationSaving ? "保存中…" : "保存") + "</button></div>" +
      '<div class="set-group-body"><div class="classification-mode" role="group" aria-label="模型强弱判定方式"><span>强弱模型设置方式</span><button type="button" data-classification-mode="rank" aria-pressed="' + !scoreMode + '" class="' + (!scoreMode ? "on" : "") + '">按排名</button><button type="button" data-classification-mode="score" aria-pressed="' + scoreMode + '" class="' + (scoreMode ? "on" : "") + '">按分数</button></div>' +
      (scoreMode ? '<p class="setting-note classification-defaults">分数默认：强模型 ≥85，弱模型 &lt;70。</p>' : '<p class="setting-note classification-defaults">排名默认：强模型 ≤20，弱模型 &gt;40；只对最近 1 年发布的模型排名。</p>') +
      row("strong", scoreMode ? "强模型分数" : "强模型排名", false, false) + row("weak", scoreMode ? "弱模型分数" : "弱模型排名", true, false) + row("pricey", "贵模型", true, true) + row("cheap", "便宜模型", false, true) +
      '<p class="setting-note" id="classificationSummary">' + (dirty ? "未保存：修改仅为草稿，点保存后生效。" : "已保存：路由规则与分类共用当前分界。") + "</p>" +
      '<p class="setting-note">按排名或按所选模型维度的分数判定强、弱；两种模式分别保存阈值，切换不会丢失。排名只统计最近 1 年发布的模型，更早发布的模型不参与排名；发布日期来自模型库接口。中间范围为中能力。向强的方向包含分界，向弱的方向不包含分界：排名强 ≤20、弱 &gt;40；分数强 ≥85、弱 &lt;70。贵与便宜可分别选价格来源，两边同时命中时归为贵。缺少所选维度或价格的模型归为未知，免费模型始终归为便宜。贵 ≥0.2、便宜 ≤0.03（缓存读取价）。</p></div></section>';
  }
  function classificationInput(e) {
    const el = e.target.closest("[data-classification]");
    if (!el || classificationSaving) return;
    const key = el.dataset.classification;
    const value = key.endsWith("Equal") ? el.value === "true" : key.endsWith("Source") ? el.value : el.value === "" ? null : Number(el.value);
    const next = { ...(classificationDraft || classificationConfig()), [key]: value };
    if (["strong", "weak", "strongEqual", "weakEqual"].includes(key) && next.profiles?.[next.abilityMode]) next.profiles = { ...next.profiles, [next.abilityMode]: { ...next.profiles[next.abilityMode], [key]: value } };
    classificationDraft = next;
    const dirty = !sameValue(classificationDraft, classificationConfig());
    const btn = $("[data-classification-save]"); if (btn) btn.hidden = !dirty;
    const label = $("#classificationSummary"); if (label) label.textContent = dirty ? "未保存：修改仅为草稿，点保存后生效。" : "已保存：路由规则与分类共用当前分界。";
  }


  function balanceSettingsColumns() {
    const root=$("#settings"),cols=Array.from(root.querySelectorAll(".settings-col"));if(cols.length!==2)return;
    const cards=cols.flatMap(col=>Array.from(col.children)),heights=cards.map(card=>card.getBoundingClientRect().height+16);
    let left=0,right=0;cards.forEach((card,i)=>{const side=left<=right?0:1;cols[side].append(card);if(side===0)left+=heights[i];else right+=heights[i];});
  }
  function libraryJobWillRetry(job, nowMs = Date.now()) {
    if (!job || job.phase !== "error") return false;
    const attempt = Number(job.attempt), max = Number(job.maxAttempts), at = Number(job.finishedAt ?? job.updatedAt ?? 0);
    if (!Number.isFinite(attempt) || !Number.isFinite(max) || attempt <= 0 || max <= attempt) return false;
    // 宿主长时间没来接重试时，不让旧错误永远伪装成「正在重试」。
    return at > 0 && nowMs - at < 5 * 60_000;
  }
  function libraryNoticeKey(job) {
    return "l" + (job?.token || job?.fetchedAt || 0) + ":" + (job?.phase || "") + ":" + (Number(job?.attempt) || 0);
  }
  function libraryCountChange(meta) {
    const delta=meta.countDelta;
    return !finite(delta)?"首次获取":delta===0?"与上次一致":delta>0?"比上次增加 "+delta+" 个":"比上次减少 "+Math.abs(delta)+" 个";
  }
  function libraryDisplayMeta(data, job) {
    const newer=["ready","done"].includes(job?.phase)&&(job.fetchedAt||0)>0&&(job.fetchedAt||0)>=(data?.fetchedAt||0);
    return newer?{...data,...job,dataDate:job.dataDate??data?.dataDate,updatedAt:job.updatedAtSource??data?.updatedAt}:data||{};
  }
  // 与宿主/worker 同一套单调规则：先比 updatedAt，再让终态优先。旧版只看
  // token 和有没有自动任务，于是 library-progress.js 里残留的 downloading
  // 会盖掉 jobs.js 里更新的 error/cancelled，按钮永远停在「更新中…」。
  function newerLibraryDisplayJob(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const stamp = (j) => Number(j?.updatedAt ?? j?.finishedAt ?? j?.startedAt ?? 0) || 0;
    const rank = (j) => ["ready", "error", "cancelled", "done"].includes(j?.phase) ? 2 : j?.phase === "parsing" ? 1 : 0;
    const ta = stamp(a), tb = stamp(b);
    if (ta !== tb) return ta > tb ? a : b;
    if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b;
    return (Number(a.token) || 0) >= (Number(b.token) || 0) ? a : b;
  }
  // 模型库刷新结果按宿主写的 phase 如实显示：成功/失败的时间统一用 finishedAt ?? updatedAt，
  // 不用 fetchedAt（那是数据源自身的抓取时间）。失败时旧缓存的信息仍取 modelLibrary。
  function libraryDeltaText(delta) {
    const n = Number(delta);
    if (delta == null || !Number.isFinite(n)) return "较上次 —";
    return "较上次 " + (n > 0 ? "+" : "") + n;
  }
  function libraryResultHtml(job, lib) {
    const when = fmtTime(job.finishedAt ?? job.updatedAt) || "时间未知";
    if (job.phase === "ready" || job.phase === "done") {
      const count = job.count != null ? job.count : lib?.count;
      let delta = finite(job.countDelta) ? job.countDelta : null;
      if (delta == null && finite(job.previousCount) && finite(count)) delta = count - job.previousCount;
      return '<p class="setting-note library-result library-ok">上次刷新成功 · ' + esc(when) + ' · ' + esc(count != null ? count : "?") + '个模型已更新能力指数（' + esc(libraryDeltaText(delta)) + '）· 数据截止 ' + esc(job.dataDate || lib?.dataDate || "暂无数据日期") + '</p>';
    }
    if (job.phase === "error") {
      if (libraryJobWillRetry(job)) {
        const attempt = Number(job.attempt) || 1, max = Number(job.maxAttempts) || attempt + 1;
        return '<p class="setting-note library-result library-retrying">模型库下载波动，正在自动重试（第 ' + esc(Math.min(max, attempt + 1)) + ' / ' + esc(max) + ' 次）…</p>';
      }
      if (!(lib?.fetchedAt > 0)) return '<p class="setting-note warning-note library-result library-bad">上次刷新失败：' + esc(job.error || "未知错误") + '（' + esc(when) + '），尚无可用模型库数据，请重试</p>';
      const oldAt = fmtTime(lib?.fetchedAt) || "尚未获取";
      const oldCount = lib?.count != null ? "，" + lib.count + " 个模型" : "";
      return '<p class="setting-note warning-note library-result library-bad">上次刷新失败：' + esc(job.error || "未知错误") + '（' + esc(when) + '），正在使用 ' + esc(oldAt) + ' 的旧数据' + esc(oldCount) + '（数据截止 ' + esc(lib?.dataDate || "暂无数据日期") + '）</p>';
    }
    if (job.phase === "cancelled") {
      if (!(lib?.fetchedAt > 0)) return '<p class="setting-note library-result library-cancelled">上次刷新已取消（' + esc(when) + '），尚无可用模型库数据</p>';
      return '<p class="setting-note library-result library-cancelled">上次刷新已取消（' + esc(when) + '），正在使用 ' + esc(fmtTime(lib?.fetchedAt) || "尚未获取") + ' 的旧数据</p>';
    }
    return "";
  }
  function renderSettings(focusKey) {
    // 开关/写入状态变化会整块重画设置页；记住滚动位置，避免用户在长列表
    // 里改一个开关就被弹回顶部。勾选压缩模型不再走整页重画。
    const pageEl = $("#page-settings");
    const scrollTop = pageEl ? pageEl.scrollTop : 0;
    const d=state.data,st=state.settings||{},cn=cnUnits(),job=state.jobs?.library||{},lib=libraryDisplayMeta(d?.modelLibrary,job);
    // 上下文压缩模型：同一个模型多账号只列一次；按速度从快到慢排。
    const compressOn = state.settings.compressOn === true;
    const compressBusy = state.jobs?.compress?.phase === "running";
    const compressPicked = new Set(Array.isArray(state.compressModels) ? state.compressModels : []);
    const compressRows = compressChoices().map((x) => {
      const n = x.accounts.length;
      const accountText = n > 1 ? " · " + n + " 个账号" : (x.r.account ? " · " + x.r.account : "");
      const speed = x.tps == null ? "速度 —" : Math.round(x.tps) + " token/s";
      return '<label class="compress-row"><input type="checkbox" data-compress="' + esc(x.ref) + '"' + (compressPicked.has(x.ref) ? " checked" : "") + ' aria-label="把 ' + esc(x.m.name || x.m.id) + ' 用于上下文压缩">' +
        '<span class="compress-ident"><span class="who">' + esc(x.r.providerName || x.r.providerId) + '<span class="dim">' + esc(accountText) + '</span></span>' +
        '<span class="mono myc">' + esc(providerModelLabel(x.m)) + '</span></span>' +
        '<span class="compress-figures"><span class="dim">剩余 ' + esc(finite(x.r.totalLeft) ? fmtNum(x.r.totalLeft, cnUnits()) + (x.r.unit ? " " + x.r.unit : "") : "—") + '</span>' +
        '<span class="dim">可用量 ' + modelEndurance(x.r, x.m) + '</span>' +
        '<span class="dim num-sp">' + speed + '</span></span></label>';
    }).join("");
    const compressDirtyNow = compressDirty();
    // 旧版把模型写进了各路由组；这次保存会撤掉插件写过的那些规则。
    // 用户或第三方写的不动，仍按 magpie 的组级压缩规则优先。
    const compressNote = state.compressSaved && state.compressSaved.group !== true && (state.compressSaved.models.length || compressPicked.size)
      ? '<p class="setting-note">压缩组需要同步或修复模型引用。点击保存后会按当前勾选写入正确的模型 ID，并撤掉插件旧压缩规则；其它路由组自己的压缩规则不会被改动。</p>'
      : "";
    // 只去掉同一 session 后续请求中重复附带的图片；识图仍完全由 magpie 负责。
    const imgOn = state.settings.imageDedupe !== false;
    const normalizeOn = state.settings.imageNormalize === true;
    // 设置页只保留一个「显示」分组：原来的「数据」「写入」并入这里；已撤下的旧开关不再出现。
    const autoRefreshOn = st.magpieAutoRefresh === true;
    const quotaReadOn = st.magpieQuotaRead !== false;
    const quotaRecordOn = st.irQuotaRecord === true;
    const quotaMonths = [1, 2, 3, 6, 12].includes(Number(st.irQuotaRecordMonths)) ? Number(st.irQuotaRecordMonths) : 3;
    const switchRow = (k, label, note, on) => '<div class="set-row"><div class="lbl"><b>' + esc(label) + '</b><span>' + note + '</span></div><button class="switch' + (on ? " on" : "") + '" type="button" role="switch" aria-checked="' + (on ? "true" : "false") + '" data-set="' + k + '" aria-label="' + esc(label) + '"></button></div>';
    // magpie额度读取关闭时，子项（自动记录额度、时效）整套不显示：它们只在这条数据链路里生效。
    const quotaRecordHtml = quotaReadOn
      ? '<div class="set-subrows">' +
      switchRow("irQuotaRecord", "IR自动记录额度", "开启后，每次 magpie 额度刷新后自动记录每个供应商账户的额度，并按请求记录判断是否是该模型的消耗额度，填入续航估算的样本数据，估算出更准确的「tokens/1额度」。", quotaRecordOn) +
        '<div class="set-row set-subrow' + (quotaRecordOn ? "" : " is-off") + '"><div class="lbl"><b>自动记录计算时效</b><span>' + quotaMonths + ' 个月前的额度记录自动删除，且不再参与估算</span></div>' +
        '<select data-quota-months aria-label="自动记录计算时效"' + (quotaRecordOn ? "" : " disabled") + '>' + [1, 2, 3, 6, 12].map((n) => '<option value="' + n + '"' + (n === quotaMonths ? " selected" : "") + '>' + n + ' 个月</option>').join("") + '</select></div>' +
        '</div>'
      : "";
    const displaySection = '<section class="set-group set-display-group"><div class="set-group-head"><h2>显示</h2></div><div class="set-group-body">' +
      '<div class="set-row"><div class="lbl"><b>数字单位</b><span>跟随 magpie 设置</span></div><span class="val">' + esc(cn ? "万 / 亿" : "K / M / B") + '</span></div>' +
      switchRow("magpieAutoRefresh", "magpie用量自动刷新", "刷新插件数据时，先让 magpie 刷新一遍全部供应商额度，结束后再重新读取插件数据", autoRefreshOn) +
      switchRow("magpieQuotaRead", "magpie额度读取", "开启后才会读取 magpie 记录的供应商账号的模型消耗数据并进行用量估算；关闭后不读取、不统计样本数据，「tokens/1额度」只看近似值。", quotaReadOn) +
      quotaRecordHtml +
      '<div class="set-row"><div class="lbl"><b>插件版本</b><span>检查时间 ' + esc(fmtTime(state.checked) || "尚未获取") + '</span></div><span class="val">' + esc(d ? d.v : "尚未获取") + '</span></div>' +
      '<div class="set-row"><div class="lbl"><b>日志</b><span>记录所有插件动作与时间；上限 10000 条，满了先删最旧的 5000 条</span></div><button class="btn" type="button" data-open-log-dir>打开日志文件夹</button></div>' +
      '</div></section>';
    let progress="等待下载";
    // 上游不返回 content-length，所以多数时候只有「已接收」没有总量；
    // 到 MB 就换单位，别让用户读一串五位数 KB。
    const sizeText=(bytes)=>{const kb=(Number(bytes)||0)/1024;return kb>=1024?(kb/1024).toFixed(1)+" MB":Math.round(kb)+" KB";};
    if(job.phase==="downloading")progress=(job.retrying&&!(job.receivedBytes>0)?"连接中断，正在重试 · ":"已接收 ")+sizeText(job.receivedBytes)+(job.totalBytes?" / "+sizeText(job.totalBytes):"");
    else if(job.phase==="parsing")progress="正在解析";
    else if(job.phase==="cancelled")progress="已取消，继续使用原有数据";
    else if(job.phase==="error")progress=libraryJobWillRetry(job)?("网络波动，正在自动重试（第 "+Math.min(Number(job.maxAttempts)||0,(Number(job.attempt)||0)+1)+" / "+(Number(job.maxAttempts)||0)+" 次）"):("下载失败："+(job.error||"未知错误")+(job.hasCache?"，继续使用旧缓存":""));
    else if(lib.count!=null)progress=lib.count+"个模型已更新能力指数 · "+libraryCountChange(lib);
    const busy=job.phase==="downloading"||job.phase==="parsing"||libraryJobWillRetry(job);
    const cancelBtn=busy?'<button class="btn" type="button" data-library-cancel>取消更新</button>':"";
    const pct=job.phase==="downloading"&&job.totalBytes>0?Math.min(100,Math.round((job.receivedBytes||0)/job.totalBytes*100)):(job.phase==="parsing"?100:null);
    const bar=busy?'<div class="progress'+(pct==null?" indeterminate":"")+'" role="progressbar" aria-valuemin="0" aria-valuemax="100"'+(pct!=null?' aria-valuenow="'+pct+'"':"")+'><span style="width:'+(pct==null?35:pct)+'%"></span></div>':"";
    const guardOn=st.upstreamGuard===true;
    const keywords=Array.isArray(st.upstreamKeywords)?st.upstreamKeywords:["API不可调用"];
    // 只呈现旧配置有效值；渲染绝不自动写入设置。
    const messageOn=st.messageGuard===true;
    const messageKeywords=Array.isArray(st.messageKeywords)?st.messageKeywords:[];
    $("#settings").innerHTML=
      '<div class="settings-col settings-col-left">' +
      displaySection +
      '<section class="set-group"><div class="set-group-head"><h2>模型库数据</h2><span class="set-head-actions">'+cancelBtn+'<button class="btn" type="button" data-library-refresh'+(busy?" disabled":"")+'>'+(busy?"更新中…":"手动刷新")+"</button></span></div>"+
      '<div class="set-group-body"><div class="library-stats"><span>上次获取</span><b>'+esc(fmtTime(lib.fetchedAt||job.fetchedAt)||"尚未获取")+'</b><span>模型数量</span><b>'+esc(lib.count!=null?lib.count+' 个 · '+libraryCountChange(lib):'尚未获取')+'</b><span>数据截止</span><b>'+esc(lib.dataDate||'暂无数据日期')+'</b><span>状态</span><b>'+esc(progress)+'</b></div>'+bar+libraryResultHtml(job,lib)+
      '<p class="setting-note">首次加载自动下载，之后每 7 天更新。价格与评分来自 <a class="link" href="https://deepsuck.icu/llm-ranking/" target="_blank" rel="noopener noreferrer">deepsuck.icu</a> 模型库；刷新完成后会提示模型数量。</p>'+
      '<p class="setting-note"><b>能力评分</b>：可用量页可以手工填 0–100。没有模型库成绩的模型，保存时会挑一个库成绩最接近的模型当参照；之后每次刷新模型库，按 新参照分 ÷ 旧参照分 × 原值（四舍五入、夹在 0–100）同步，并重新挑参照。例：A=60，参照 B=59；B 降到 57 后 A=round(57/59×60)=58。</p></div></section>'+
      '<section class="set-group bridge-group"><div class="set-group-head"><h2>IR连接（DIC）</h2></div><div class="set-group-body" id="bridgeStatus">'+bridgeStatusMarkup()+'</div></section>'+
'<section class="set-group"><div class="set-group-head"><h2>上下文压缩模型设置</h2><button class="switch'+(compressOn?" on":"")+'" type="button" role="switch" aria-checked="'+(compressOn?"true":"false")+'" data-set="compressOn" aria-label="上下文压缩模型设置"></button></div>'+
      '<div class="set-group-body'+(compressOn?"":" is-off")+'"><p class="setting-note">magpie 判断为「压缩上下文」的请求（<code>/compact</code>、自动压缩）按这个顺序选模型：路由组自己为压缩直接指定了具体模型 → 用组里的；只命中意图规则、或压缩规则只指向另一个路由组 → 仍用下面勾选的模型，按可用量从多到少依次尝试；都没设置 → 保持 magpie 原本的模型。勾选优先于其它路由规则，但不会改动别的路由组。</p>'+
      '<div class="compress-list">'+(compressRows||'<span class="setting-note">还没有可选的模型。</span>')+'</div>'+compressNote+
      '<div class="set-row"><div class="lbl"><b>思考档位</b><span>压缩模型的推理强度，默认 low；点击保存生效</span></div><select data-compress-effort aria-label="上下文压缩模型思考档位">'+REASONING_LEVELS.map(level=>'<option value="'+level+'"'+(normalizeCompressEffort(state.compressEffort)===level?" selected":"")+'>'+level+'</option>').join("")+'</select></div>'+
      '<div class="set-actions"><span class="dim" id="compressSummary">'+esc(compressSummaryText())+'</span><button class="btn" type="button" data-compress-apply'+(compressBusy?" disabled":"")+(compressDirtyNow||compressBusy?"":" hidden")+'>'+(compressBusy?"保存中…":"保存")+'</button></div>'+
      '<p class="setting-note">勾选清单保存在本机，重新打开页面会读回来；有改动才出现「保存」。保存只维护插件自己的压缩模型组，不会给其它路由组写压缩规则。这里只计算已启用供应商的已启用 LLM 模型。</p></div></section>'+
      '<section class="set-group image-group"><div class="set-group-head"><h2>图片预处理</h2></div><div class="set-subsection"><div class="set-subhead"><h3>图片重复请求</h3><button class="switch'+(imgOn?" on":"")+'" type="button" role="switch" aria-checked="'+(imgOn?"true":"false")+'" data-set="imageDedupe" aria-label="图片重复请求"></button></div>'+
      '<div class="set-group-body"><p class="setting-note">同一 magpie 会话中，首轮图片原样发送；请求成功完成后，后续轮次重复附带的同一张图片会被移除。新图片保留；同轮重复的新图只留最后一份。文字、工具结果和消息顺序不变。</p><p class="setting-note">同一批旧图首次移除会改变缓存前缀，之后相同变换可保持稳定；每张新图、记录淘汰或插件重载仍可能再次改变前缀，实际缓存命中由上游决定。缓存不是图片记忆：后续仍要看图或切换模型时请关闭本项；再次主动附上同图也会被去掉。</p></div></div>'+
      '<div class="set-subsection"><div class="set-subhead"><h3>JPEG 标准化</h3><button class="switch'+(normalizeOn?" on":"")+'" type="button" role="switch" aria-checked="'+(normalizeOn?"true":"false")+'" data-set="imageNormalize" aria-label="JPEG 标准化"></button></div>'+
      '<div class="set-group-body"><p class="setting-note">发送前把采样异常的 JPEG 重新编码为标准 4:2:0，兼容拒绝非标准采样的接口；其它图片格式不改。</p>'+
      '<p class="setting-note">两个开关各管各的：标准化只修 JPEG 编码，重复处理只删重复的图片。重复判定按标准化后的真实字节计算，所以同一张坏图修好后仍会被正确去重。识图模型与结果缓存由 magpie 负责，插件不更换识图模型。</p></div></div></section>' +
      routeScopeHtml() +
      classificationSettingsHtml() +
      '</div><div class="settings-col settings-col-right">' +
      '<section class="set-group upstream-group"><div class="set-group-head"><h2>上游异常处理</h2></div><div class="set-subsection"><div class="set-subhead"><h3>上游回复（content）异常时跳过</h3><button class="switch'+(guardOn?" on":"")+'" type="button" role="switch" aria-checked="'+(guardOn?"true":"false")+'" data-set="upstreamGuard" aria-label="上游回复（content）异常时跳过"></button></div>'+
      '<div class="set-group-body'+(guardOn?"":" is-off")+'"><div class="set-row"><div class="lbl"><b>检测上限</b><span>仅扫描回复开头，超出后停止检测</span></div><input type="number" data-set="upstreamLimit" value="'+esc(st.upstreamLimit||100)+'" min="1" max="10000"'+(guardOn?"":" disabled")+'><span class="unit-label">token</span></div>'+
      '<div class="keyword-add"><label for="newKeyword">关键词</label><input id="newKeyword" type="text" placeholder="例如：API 不可调用"'+(guardOn?"":" disabled")+'><button class="btn" type="button" data-keyword-add'+(guardOn?"":" disabled")+'>添加</button></div>'+
      '<div class="keywords">'+keywords.map((k,i)=>'<span class="keyword">'+esc(k)+'<button type="button" data-keyword-del="'+i+'" aria-label="删除关键词"'+(guardOn?"":" disabled")+'>×</button></span>').join("")+'</div>'+
      '<p class="setting-note">'+(guardOn?"命中关键词且整段回复没有任何工具调用时，把该模型排到队尾；下一次请求按路由规则换下一个模型。不会改写回复正文。":"关闭时不检测回复内容，上面的关键词先留着，打开开关后生效；不影响下面的上游错误处理。")+'</p></div></div>'+
      '<div class="set-subsection"><div class="set-subhead"><h3>上游错误（message）处理</h3><button class="switch'+(messageOn?" on":"")+'" type="button" role="switch" aria-checked="'+(messageOn?"true":"false")+'" data-set="messageGuard" aria-label="上游错误（message）处理"></button></div>'+
      '<div class="set-group-body'+(messageOn?"":" is-off")+'"><p class="setting-note">识别包在这些字段里的错误（<code>error.message</code>、<code>detail</code>、SSE error 事件）和 400/401/402/403/404/406/409/422 状态。这里的错误关键词只用于包在这些字段里的错误，和上面的正文关键词各管各的；命中的模型会排到队尾，并计入下一次请求的暂停使用。任何异常（400/401/402/403/404/406/409/422、5xx、连接失败、插件判定的上游异常）出现后，都把该模型排到队尾 1 小时再恢复；其中 400/403/404/422/409 一次即生效，其它错误累计两次。408 超时与 429 限流由 magpie 自己换候选，不算在内。408 超时、429 限流、5xx 和连接中断不算：magpie 自己会换下一个模型，插件不重复插手。</p>'+
      '<div class="keyword-add"><label for="newMessageKeyword">错误关键词</label><input id="newMessageKeyword" type="text" placeholder="例如：尚不支持原生工具调用"'+(messageOn?"":" disabled")+'><button class="btn" type="button" data-message-keyword-add'+(messageOn?"":" disabled")+'>添加</button></div>'+
      '<div class="keywords">'+(messageKeywords.length?messageKeywords.map((k,i)=>'<span class="keyword">'+esc(k)+'<button type="button" data-message-keyword-del="'+i+'" aria-label="删除错误关键词"'+(messageOn?"":" disabled")+'>×</button></span>').join(""):'<span class="setting-note">内置关键词始终生效；这里只列你额外添加的词。</span>')+'</div>'+
      '<p class="setting-note">IR连接（上游异常自动继续）需要本机 DSH 连通，并以本机连接服务执行结果为准；离线时仅检测异常并记录暂停使用，不推断同文本请求是重试，不承诺当次换到别的模型。</p></div></div>'+
      '</section>'+
            '</div>';
    balanceSettingsColumns();
    bridgeMarkup = bridgeStatusMarkup();
    // 重画完成后把滚动位置放回去。下一帧只在「确实被布局夹回 0」时补一次：
    // 不能无条件写回，否则用户在这一帧里滚到别处也会被拽回旧位置。
    if (pageEl) {
      pageEl.scrollTop = scrollTop;
      requestAnimationFrame(() => { if (pageEl.scrollTop === 0 && scrollTop > 0) pageEl.scrollTop = scrollTop; });
    }
    if (focusKey) {
      const btn = document.querySelector('[data-set="' + focusKey + '"]');
      if (btn) btn.focus({ preventScroll: true });
    }
  }
  $("#settings").addEventListener("click",async(e)=>{
    const modeButton = e.target.closest("[data-classification-mode]");
    if (modeButton) {
      if (classificationSaving || (modeButton.dataset.classificationMode === classificationConfig().abilityMode && classificationDraft == null)) return;
      classificationDraft = window.IRClassification.switchAbilityMode(classificationDraft || classificationConfig(), modeButton.dataset.classificationMode);
      renderSettings();
      return;
    }
    if(e.target.closest("[data-classification-save]")){
      if (classificationSaving) return;
      const next = { ...(classificationDraft || classificationConfig()) };
      const error = window.IRClassification.validateClassification(next);
      if (error) { toast(error, "bad"); return; }
      classificationSaving = next;
      state.irConfigChangedAt = Math.max(Date.now(), (Number(state.irConfigChangedAt) || 0) + 1);
      markEdited();
      renderSettings();
      const saved = await flushSave(false);
      if (saved) {
        state.settings = { ...state.settings, classification: next };
        if (sameValue(classificationDraft, next)) classificationDraft = null;
        toast("分类分界已保存并生效", "good");
        renderRules();
      }
      classificationSaving = null;
      renderSettings();
      return;
    }
    if(e.target.closest("[data-bridge-test]")){
      const token=Date.now();
      state.options={...state.options,irBridgeTestAt:token};
      markPending("bridge",token);
      state.jobs={...state.jobs,bridge:{...state.jobs?.bridge,phase:"testing",token}};
      renderSettings();
      const saved=await flushSave(false);
      if(!saved){pendingJobs.delete("bridge");state.jobs={...state.jobs,bridge:{phase:"error",connected:false,error:"连通性测试请求未保存，请重试",token}};renderSettings();return;}
      // 只为自己这次测试做最多 10 秒的有界轮询；不启动通用任务轮询，避免常驻定时器。
      void pollBridgeStatus(token);return;
    }
    if(e.target.closest("[data-open-log-dir]")){
      // 只写 token，真实路径不进页面；宿主认到新 token 就打开文件夹（同一 token 只开一次）。
      state.options={...state.options,irOpenLogDir:Date.now()};
      await flushSave(false);toast("已请求打开日志文件夹");return;
    }
    if(e.target.closest("[data-library-cancel]")){
      const job={...(state.jobs?.library||{})},previousOptions=state.options,cancelAt=Date.now();
      const token=Number(job.token||state.options.irLibraryRefreshAt||0);
      state.options={...state.options,irLibraryCancelAt:cancelAt};
      if(token)abandonedJobs.set("library",token);
      pendingJobs.delete("library");
      // 立即恢复：按钮和状态不再等下一次轮询；旧数据继续显示。
      state.jobs={...state.jobs,library:{...job,phase:"cancelled",token,cancelAt,updatedAt:cancelAt,error:"已取消，继续使用原有数据"}};
      renderSettings();toast("已取消更新，继续使用原有数据");
      if(!await flushSave(false)){
        state.options=previousOptions;
        state.jobs={...state.jobs,library:job};
        toast("取消请求未保存，请重试","bad");renderSettings();return;
      }
      clearTimeout(jobPollTimer);pollJobs();return;
    }
    if(e.target.closest("[data-library-refresh]")){
      const token=Date.now();state.options={...state.options,irLibraryRefreshAt:token};
      state.jobs={...state.jobs,library:{phase:"downloading",token,receivedBytes:0,totalBytes:null}};
      markPending("library",token);renderSettings();toast("正在获取模型库…");
      if(!await flushSave(false)){pendingJobs.delete("library");state.jobs.library={phase:"error",token,error:"刷新请求未保存，请重试"};renderSettings();return;}
      clearTimeout(jobPollTimer);pollJobs();return;
    }
    if(e.target.closest("[data-keyword-add]")){
      const input=$("#newKeyword"),value=String(input.value||"").trim();if(!value)return;
      const cur=Array.isArray(state.settings.upstreamKeywords)?state.settings.upstreamKeywords:["API不可调用"];
      if(!cur.includes(value))state.settings={...state.settings,upstreamKeywords:cur.concat(value)};
      touchConfig();renderSettings();toast("已添加关键词「"+value+"」");return;
    }
    if(e.target.closest("[data-compress-apply]")){
      if(pendingJobs.has("compress") || state.compressSaving){toast("压缩模型正在保存，请稍候");return;}
      const picked=Array.isArray(state.compressModels)?state.compressModels.slice():[];
      const on=state.settings.compressOn===true;
      const effort=normalizeCompressEffort(state.compressEffort);
      if(on&&!picked.length){toast("先勾选至少一个压缩模型");return;}
      // 路由组里的成员顺序就是同一供应商内的尝试顺序；保存时按当前续航
      // 从多到少排好，跨供应商部分再由 IRCompact 按额度排序。
      const byRef=new Map(compressChoices().map((x)=>[x.ref,x]));
      const endurance=(ref)=>{const x=byRef.get(ref);if(!x)return -1;if(x.free)return Number.MAX_SAFE_INTEGER;const n=Number(x.m.totalTokens);return Number.isFinite(n)&&n>0?n:-1;};
      const models=picked.map((ref,i)=>({ref,i})).sort((a,b)=>endurance(b.ref)-endurance(a.ref)||a.i-b.i).map((x)=>x.ref);
      if(!compressDirty())return;
      const ok = await confirmAction({
        title: on ? "保存压缩模型" : "关闭压缩模型",
        body: on
          ? "保存后，压缩请求会按可用量从多到少依次尝试这 " + models.length + " 个模型；路由组自己为压缩指定的具体模型规则仍然优先。只会更新插件创建的压缩模型组，不会改动其它路由组。"
          : "关闭后不再接管压缩请求；已勾选的模型会保留，下次打开可以直接再启用。",
        confirmLabel: "保存",
        focus: "cancel",
      });
      if(!ok)return;
      const token=Date.now();
      if(pendingJobs.has("compress") || state.compressSaving)return;
      state.compressSaving={token,on,models:models.slice(),effort};
      state.options={...state.options,irCompressRule:{token,enabled:on,models,effort}};
      markPending("compress", token);
      state.jobs={...state.jobs,compress:{phase:"running",token}};
      if(!await flushSave(false)){pendingJobs.delete("compress");state.compressSaving=null;state.jobs.compress={phase:"error",token,error:"保存请求未写入，请重试"};toast("压缩模型保存失败，请重试","bad");renderSettings();return;}
      toast(on?"正在保存压缩模型…":"正在关闭压缩模型…");
      clearTimeout(jobPollTimer);pollJobs();renderSettings();return;
    }
    if(e.target.closest("[data-message-keyword-add]")){
      const input=$("#newMessageKeyword"),value=String(input.value||"").trim();if(!value)return;
      const cur=Array.isArray(state.settings.messageKeywords)?state.settings.messageKeywords:[];
      if(!cur.includes(value))state.settings={...state.settings,messageKeywords:cur.concat(value)};
      touchConfig();renderSettings();toast("已添加错误关键词「"+value+"」");return;
    }
    const msgDel=e.target.closest("[data-message-keyword-del]");
    if(msgDel){
      const cur=Array.isArray(state.settings.messageKeywords)?state.settings.messageKeywords:[];
      const word=cur[Number(msgDel.dataset.messageKeywordDel)];
      const ok=await confirmAction({title:"删除错误关键词",body:"确定删除「"+(word||"")+"」吗？",confirmLabel:"删除"});
      if(!ok)return;
      cur.splice(Number(msgDel.dataset.messageKeywordDel),1);state.settings={...state.settings,messageKeywords:cur};touchConfig();renderSettings();toast("已删除错误关键词「"+(word||"")+"」");return;}
    const del=e.target.closest("[data-keyword-del]");
    if(del){
      const cur=Array.isArray(state.settings.upstreamKeywords)?state.settings.upstreamKeywords:["API不可调用"];
      const word=cur[Number(del.dataset.keywordDel)];
      const ok=await confirmAction({title:"删除关键词",body:"确定删除「"+(word||"")+"」吗？",confirmLabel:"删除"});
      if(!ok)return;
      cur.splice(Number(del.dataset.keywordDel),1);state.settings={...state.settings,upstreamKeywords:cur};touchConfig();renderSettings();toast("已删除关键词「"+(word||"")+"」");return;}
    const b=e.target.closest('button[data-set]');if(!b)return;
    const k=b.dataset.set;
    // 每个开关只写自己那一个键：上游正文检测（upstreamGuard）与错误处理
    // （messageGuard）互不牵连，想只开一个就只开一个。
    const previous = (k === "imageDedupe"||k === "retryRoute"||k === "magpieQuotaRead") ? state.settings[k] !== false : state.settings[k] === true;
    state.settings={...state.settings,[k]:!previous};
    b.classList.toggle("on", state.settings[k]===true);
    // 压缩开关也是草稿：只改本地，点「保存」才写宿主；避免勾一下就跑一次刷新。
    if(k==="compressOn"){
      renderSettings(k);
      toast("压缩模型"+(state.settings[k]?"已启用":"已关闭")+"，点「保存」生效");
      return;
    }
    touchConfig();
    if(k==="upstreamGuard"||k==="messageGuard"||k==="imageDedupe"||k==="imageNormalize"||k==="retryRoute"||k==="magpieQuotaRead"||k==="irQuotaRecord")renderSettings(k);
    const SWITCH_NAMES={magpieQuotaRead:"magpie额度读取",magpieAutoRefresh:"magpie用量自动刷新",irQuotaRecord:"IR自动记录额度",upstreamGuard:"上游回复异常跳过",messageGuard:"上游错误处理",compressOn:"上下文压缩模型",imageDedupe:"图片重复发送",imageNormalize:"JPEG 标准化",retryRoute:"重发时自动换模型"};
    const on=state.settings[k]===true;
    toast((SWITCH_NAMES[k]||"设置")+(on?"已开启":"已关闭"));
  });
  $("#settings").addEventListener("change",(e)=>{
    if (e.target.closest("[data-classification]")) { classificationInput(e); return; }
    const quotaMonthsSel=e.target.closest("[data-quota-months]");
    if(quotaMonthsSel){
      const months=Number(quotaMonthsSel.value);
      if([1,2,3,6,12].includes(months)){state.settings={...state.settings,irQuotaRecordMonths:months};touchConfig();toast("自动记录计算时效已改为 "+months+" 个月");}
      return;
    }
    const effort=e.target.closest("[data-compress-effort]");
    if(effort){state.compressEffort=normalizeCompressEffort(effort.value);effort.value=state.compressEffort;updateCompressSummary();return;}
    const pick=e.target.closest("[data-compress]");
    if(pick){
      // 只改本地草稿和计数：这里不重画设置页（否则长列表会被拉回顶部），
      // 也不写 options（没必要为一次勾选重启 magpie 宿主，指纹测试会被打断）。
      // compressModels 只在点「保存」时随 irCompressRule 一起写回宿主。
      const key=pick.dataset.compress;
      const cur=Array.isArray(state.compressModels)?state.compressModels.slice():[];
      const i=cur.indexOf(key);
      if(pick.checked&&i<0)cur.push(key);else if(!pick.checked&&i>=0)cur.splice(i,1);
      state.compressModels=cur;updateCompressSummary();return;
    }
    const inp=e.target.closest("input[data-set]");if(!inp)return;
    const k=inp.dataset.set;let v=Number(inp.value);const min=Number(inp.min),max=Number(inp.max);
    if(!isFinite(v))v=min;v=Math.min(max,Math.max(min,Math.round(v)));inp.value=v;
    state.settings={...state.settings,[k]:v};touchConfig();
  });
  // 生效范围是下拉框，用 change 而不是 click：键盘选择也要能保存。
  $("#settings").addEventListener("input", classificationInput);
  $("#settings").addEventListener("change",(e)=>{
    const sel=e.target.closest("[data-routescope]");
    if(!sel)return;
    const id=sel.dataset.routescope;
    const value=sel.value==="ir"?"ir":"all";
    const scopes={...((state.settings&&state.settings.routeScopes)||{})};
    if(value===ROUTE_SCOPE_DEFAULT[id])delete scopes[id];
    else scopes[id]=value;
    state.settings={...state.settings,routeScopes:scopes};
    touchConfig();
    const item=ROUTE_SCOPE_ITEMS.find((x)=>x.id===id);
    toast((item?item.name:"范围配置")+"的范围配置已改为"+(value==="ir"?"仅 IR 路由方式":"全部路由方式")+(id==="chatLimit"?"；工具请求使用专用路由组":""));
  });

  // ── 刷新 ────────────────────────────────────────────
  // 手动刷新：把时间戳写进 options，宿主看到后做一次全量重算；
  // 页面在这期间继续显示缓存，右上角按钮一直转，等宿主写回新的版本号。
  async function waitForVersion(since, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1000));
      let v = null;
      try { v = await loadVersion(); } catch { continue; }
      applyVersion(v);
      if (v.checked && v.checked >= since) return v;
    }
    return null;
  }

  async function refresh(manual) {
    if (state.loading) return;
    state.loading = true;
    const btn = $("#reload");
    btn.classList.add("spinning");
    try {
      if (manual) {
        state.refreshAt = Date.now();
        // 读数据不弹「正在保存」：转的是右上角那个按钮，失败才说话。
        await flushSave(false);
        const v = await waitForVersion(state.refreshAt, 30000);
        if (v) {
          state.version = v.hash;
          await loadData(true);
          if (applyData()) renderAll();
          if (!v.ok) toast("刷新失败，仍显示上次的数据", "bad");
        } else {
          toast("刷新超时：插件后台没有响应，稍后再试", "bad");
        }
      } else {
        await loadData(true);
        if (applyData()) renderAll();
      }
    } catch (err) {
      note(err);
      if (manual) toast("刷新失败", "bad");
    } finally {
      state.loading = false;
      setTimeout(() => btn.classList.remove("spinning"), 300);
    }
  }
  $("#reload").addEventListener("click", () => refresh(true));

  // ── 渲染总入口 ──────────────────────────────────────
  function renderAll() {
    try { renderEndurance(); } catch (err) { note(err); }
    try { renderRules(); } catch (err) { note(err); }
    try { renderGroups(); } catch (err) { note(err); }
    try { renderFingerprint(); } catch (err) { note(err); }
    try { renderSettings(); } catch (err) { note(err); }
    moveInk();
  }

  // ── 版本检查：只在显式操作后调用，不做周期轮询 ──
  function visible() {
    if (document.visibilityState && document.visibilityState !== "visible") return false;
    if (window.magpie && window.magpie.visible === false) return false;
    return true;
  }
  async function pollOnce() {
    if (!visible()) return false;
    const v = await loadVersion();
    applyVersion(v);
    if (v.hash && v.hash !== state.version) {
      state.version = v.hash;
      await loadData(true);
      if (applyData()) renderAll();
      return true;
    }
    return false;
  }

  // ── 启动 ────────────────────────────────────────────
  async function boot() {
    try { if (window.magpie && window.magpie.ready) await window.magpie.ready; } catch {}
    try {
      const opts = await window.magpie.options.get();
      if (opts && typeof opts === "object") {
        state.options = clone(opts);
        state.optsLoaded = true;
        // options 可能是 0.4 的老格式（main/sub），先归一成四列。
        if (Array.isArray(opts.schemes) && opts.schemes.length) state.schemes = normalizeSchemesLocal(opts.schemes);
        if (Array.isArray(opts.groupPlans)) state.groupPlans = clone(opts.groupPlans);
        if (opts.typeOverrides && typeof opts.typeOverrides === "object") state.typeOverrides = clone(opts.typeOverrides);
        if (opts.scopes && typeof opts.scopes === "object") state.scopes = clone(opts.scopes);
        if (opts.quotaPicks && typeof opts.quotaPicks === "object") state.quotaPicks = clone(opts.quotaPicks);
        if (opts.perUnitDefaults && typeof opts.perUnitDefaults === "object") state.perUnitDefaults = clone(opts.perUnitDefaults);
        if (opts.actualModels && typeof opts.actualModels === "object") state.actualModels = clone(opts.actualModels);
        if (opts.abilityScores && typeof opts.abilityScores === "object") state.abilityScores = clone(opts.abilityScores);
        if (opts.callLimits && typeof opts.callLimits === "object") state.callLimits = clone(opts.callLimits);
        if (opts.quotaFlips && typeof opts.quotaFlips === "object") state.quotaFlips = clone(opts.quotaFlips);
        if (opts.settings && typeof opts.settings === "object") state.settings = clone(opts.settings);
        state.refreshAt = Math.max(Number(opts.irRefreshAt) || 0, state.refreshAt);
        state.irConfigChangedAt = Math.max(Number(opts.irConfigChangedAt) || 0, state.irConfigChangedAt);
      }
    } catch (err) { note(err); }
    // 每次加载 IR 页面都自动让宿主刷新一次模型列表；只有完整读到 options 才写，
    // 避免 options.get 失败时用半份快照覆盖用户配置。
    if (!window.__IR_FP_CATALOG_ASKED__) { window.__IR_FP_CATALOG_ASKED__ = true; if (state.optsLoaded) { state.options = { ...state.options, irFpCatalogAt: Date.now() }; void flushSave(false); } }
    // 先显示上次缓存（index.html 里已经加载过 data.js），再试一次带缓存最新的数据。
    state.loaded = false;
    applyData();
    try {
      state.loading = true;
      await loadData(true);
      const v = await loadVersion();
      applyVersion(v);
      state.version = v.hash;
      applyData();
    } catch (err) { note(err); } finally { state.loading = false; }
    // 宿主的 data.js 已经把 options 归一过；以它为准，页面自己再兜一层。
    reconcileSchemes();
    renderAll();
    go(state.tab);
    // 宿主可能还没写第一份 data.js：稍后重试，不打扰用户。
    if (!state.data) setTimeout(async () => {
      try {
        await loadData(true);
        const v = await loadVersion();
        applyVersion(v);
        if (applyData()) renderAll();
      } catch {}
    }, 2000);
    // 窗口大小变了，下划线要跟着走
    new ResizeObserver(() => moveInk()).observe($("#tabs"));
    setTimeout(() => { moveInk(); }, 60);
    const want = store.get("open", []);
    if (Array.isArray(want) && want.length && state.data) {
      const valid = want.filter((k) => state.data.rows.some((r) => r.key === k));
      if (valid.length) { state.open = new Set(valid); renderEndurance(); }
    }
    await loadJobs();
    // 首次 renderAll 发生在 loadJobs 之前，指纹页那时还没有模型目录；这里补画一次。
    if (state.tab === "fingerprint") renderFingerprint();
    // 先给旧结果「销账」，第一次 pollJobs 只负责显示，不再补弹旧提示。
    if(state.tab==="groups")renderGroups();
    primeSeenNotices();
    pollJobs();
    // 页面要离开时，把没落盘的配置写完
    addEventListener("beforeunload", () => { if (saveTimer) { clearTimeout(saveTimer); flushSave(false); } });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
