// magpie 中间件策略核心。moejs 只支持保守 ES6：不使用展开、可选链、Map/Set。
// DATA 由 host.js 生成；本文件不做 IO，单次决策只遍历当前候选模型。
import { priceTier as classifyPrice, abilityTier as classifyAbility } from "./lib/classification.mjs";
import { abilityRankValue, abilityValue, normalizeAbilitySource } from "./lib/ability-sources.mjs";
var HOUR = 3600000;
var DAY = 86400000;

function stripKey(k) {
  if (typeof k !== "string") return "";
  // magpie 的 rest 身份：单 key 是 provider，多 key 是 provider#keyid，
  // 订阅账户是 provider@account。模型 restID 另为 key/model，不在 seat.key。
  var i = k.indexOf("#"), a = k.indexOf("@");
  if (a >= 0 && (i < 0 || a < i)) i = a;
  return i < 0 ? k : k.slice(0, i);
}

function providerOf(seat) {
  if (seat && seat.provider) return String(seat.provider);
  return stripKey(seat && seat.key);
}

// 上游异常避让：同一进程里 onUsage 写、order 读（两者共用一个运行时）。
// 只按供应商聚合；供应商级候选共享这份避让状态。
var AVOID = {};
// 模型级避让：上游正文命中关键词且整段回复没有任何工具调用时，
// 只把「这个模型」排到队尾；供应商级避让仍用于 429/5xx。
var MODEL_AVOID = {};
export function markAvoid(provider, ms) {
  var p = String(provider || "");
  if (!p) return;
  var until = Date.now() + (ms > 0 ? ms : 3600000);
  if (!(AVOID[p] > until)) AVOID[p] = until;
}
export function markModelAvoid(provider, model, ms) {
  var p = String(provider || ""), m = String(model || "");
  if (!p || !m) return;
  var until = Date.now() + (ms > 0 ? ms : 3600000);
  var k = p + "|" + m;
  if (!(MODEL_AVOID[k] > until)) MODEL_AVOID[k] = until;
}
// 上游正文命中且无工具调用：只避让这个模型，不牵连同供应商的其它模型。
export function markGuardHit(provider, model, ms) {
  markModelAvoid(provider, model, ms);
}
// A previously generated routing.mjs may still import these names during an
// upgrade. They are inert: no request preference is stored in the strategy.
export function clearChatOnly() {}
export function markChatOnly() {}
export function modelAvoidUntil(provider, model) {
  var k = String(provider || "") + "|" + String(model || "");
  return MODEL_AVOID[k] || 0;
}
// usage 行里的失败：供应商用 200 包一条错误、或返回 400/401/403/404 这类
// 「这个模型不能用」时，不能让它继续挡在队列最前。
// 429 限流、408 超时、5xx、连接中断（status 0）不在这里处理：magpie 自己会
// 换下一个候选，插件再罚一次就是同一个失败算两遍。
export function noteUsage(row) {
  if (!row) return;
  var st = Number(row.status) || 0;
  var err = String(row.errType || row.errorType || row.err_type || row.error_type || row.kind || "").toLowerCase();
  var failed = st >= 400 || /error|fail|refus|reject|invalid|denied|unavailable|quota/.test(err);
  var model = row.served || row.model || "";
  if (st === 0 || st === 408 || st === 429 || st >= 500) return;
  // 所有异常类型统一：命中的模型排到队尾 1 小时再恢复，下次请求先试别的模型。
  if (failed && model) markModelAvoid(row.provider, model, 3600000);
}
export function avoidUntil(provider) {
  var p = String(provider || "");
  return p && AVOID[p] ? AVOID[p] : 0;
}
function has(obj, k) { return obj != null && Object.prototype.hasOwnProperty.call(obj, k); }
function finite(v) { return typeof v === "number" && isFinite(v); }
function validStep(st) {
  st = st || {};
  // 兼容直接传给 make 的旧测试/旧快照；正常保存前 host 已完成迁移。
  if (!st.billing && st.main && (st.main === "free" || st.main === "freePlan" || st.main === "plan" || st.main === "paid")) st.billing = st.main;
  if (!st.sort) {
    st.sort = "order";
    if (st.sub === "soonAny") st.sort = "soonest";
    else if (st.sub === "e7Most" || st.sub === "e5Most") st.sort = "totalEnduranceMost";
    else if (st.sub === "e7Least" || st.sub === "e5Least") st.sort = "totalEnduranceLeast";
    else if (st.sub === "speed" || st.sub === "cheap" || st.sub === "pricey") st.sort = st.sub;
  }
  if (!st.filter) {
    st.filter = "any";
    if (st.sub === "soon24h" || st.sub === "soon3d" || st.sub === "soon7d") {
      st.filter = st.sub === "soon24h" ? "expiring24h" : st.sub === "soon3d" ? "expiring3d" : "expiring7d";
      st.sort = "soonest";
    }
  }
  return st;
}

export function make(DATA) {
  var pools = (DATA && DATA.pools) || {};
  var provs = (DATA && DATA.providers) || {};
  var schemes = (DATA && DATA.schemes) || [];
  // 每个路由组的直接成员布局：模型或子路由组。子路由组只有一个
  // 供应商级座位（Magpie 用它的第一个候选当代表），IR 必须把它排到队尾。
  var groupLayout = (DATA && DATA.groupLayout) || {};
  // 逐模型信息：宿主按 Magpie 的额度行写出，键为 "provider|model"。运行时
  // Magpie 给策略的 seat 只有供应商/账号 rest key；组池又是供应商级，同一
  // 供应商的多个模型会拿到同一份代表信息。这里按组布局把 seat 还原回成员
  // 模型，再用逐模型信息排序，避让也能按真实模型名匹配。
  var modelInfoTable = (DATA && DATA.modelInfo) || {};
  var modelInfoIndex = {};
  var modelInfoProviders = {};
  for (var miKey in modelInfoTable) {
    if (!Object.prototype.hasOwnProperty.call(modelInfoTable, miKey)) continue;
    var miVal = modelInfoTable[miKey], miSep = miKey.indexOf("|");
    if (miSep < 0) continue;
    var miPid = miKey.slice(0, miSep), miMid = miKey.slice(miSep + 1);
    modelInfoProviders[miPid] = true;
    modelInfoIndex[miPid + "|" + miMid] = miVal;
    if (miVal && miVal.model) modelInfoIndex[miPid + "|" + miVal.model] = miVal;
    if (miVal && miVal.apiId) modelInfoIndex[miPid + "|" + miVal.apiId] = miVal;
    if (miVal && miVal.id) modelInfoIndex[miPid + "|" + miVal.id] = miVal;
  }
  // 宿主算出的「最近一直在报错的供应商」：一段时间内排到最后。
  var avoidTable = (DATA && DATA.avoid) || {};

  function poolName(value) {
    return String(value || "").replace(/^\x00peek\x00/, "").replace(/^\/+/, "");
  }

  function hasLayout(p) {
    return groupLayout != null && Object.prototype.hasOwnProperty.call(groupLayout, p);
  }

  function infoOf(pool, seat, model) {
    // magpie 的组预览用 "\x00peek\x00" + 池名干跑策略（internal/routes/peek.go）。
    // 页面预览自己建池，不会带这个前缀；但兼容它，策略即使被干跑也按同一份池算。
    pool = poolName(pool);
    var raw = seat && seat.key;
    var key = stripKey(raw);
    // 已还原出成员模型时优先用逐模型信息。宿主有该供应商的逐模型数据但
    // 没有这个模型的数据时，按「未知」处理，不能借供应商代表模型的指标。
    if (model) {
      var mpid = providerOf(seat);
      if (has(modelInfoIndex, mpid + "|" + model)) return modelInfoIndex[mpid + "|" + model];
      if (modelInfoProviders[mpid]) return null;
    }
    var bag = has(pools, pool) ? pools[pool] : null;
    if (bag && has(bag, raw)) return bag[raw];
    if (bag && has(bag, key)) return bag[key];
    if (has(provs, raw)) return provs[raw];
    if (has(provs, key)) return provs[key];
    return null;
  }
  // 组池 seat → 成员模型。Magpie 的组策略按成员表顺序（带 match 的组是
  // placedIn(members + matched, placed) 之后）逐个成员、再逐个别名/账号展开；
  // groupLayout 与它同序，直接模型条目里的 n 就是这个成员会占的 seat 数。
  // 只在没有子路由组、且同一供应商的 seat 数与预期席位总数一致时还原；
  // 不一致（有成员不可用/被停用）就整供应商退回旧逻辑，宁可不排也不能把
  // 指标安到另一个模型头上。
  function groupSeatModels(pool, seats) {
    var p = poolName(pool), n = seats.length, i;
    if (!hasLayout(p) || !n) return null;
    var layout = groupLayout[p] || [];
    if (!layout.length) return null;
    var expectedBy = {}, actualBy = {};
    for (i = 0; i < layout.length; i++) {
      var entry = layout[i] || {};
      if (entry.t !== "m" || !entry.m) return null;
      var expected = entry.n > 0 ? entry.n : 1;
      expectedBy[entry.p] = (expectedBy[entry.p] || 0) + expected;
    }
    for (i = 0; i < n; i++) {
      var k = stripKey(seats[i] && seats[i].key);
      actualBy[k] = (actualBy[k] || 0) + 1;
    }
    var pos = 0, models = [];
    for (i = 0; i < layout.length && pos < n; i++) {
      var en = layout[i] || {}, exp = en.n > 0 ? en.n : 1, got = 0;
      var safe = expectedBy[en.p] === actualBy[en.p];
      while (got < exp && pos < n && stripKey(seats[pos] && seats[pos].key) === en.p) {
        if (safe) models[pos] = en.m;
        pos++;
        got++;
      }
    }
    return pos === n ? models : null;
  }
  function hasExpiry(x) {
    // 免费模型没有套餐额度，即使上游给了 expireAt 也不参与“最快过期”；
    // 它必须作为不过期的兜底排在后面。
    if (!x || x.type === "free") return false;
    return !!(finite(x.expireAt) && x.expireAt > Date.now() && (!finite(x.expireLeft) || x.expireLeft > 0) && (x.expireLeft == null || x.expireLeft > 0));
  }
  function matchBilling(rule, info) {
    if (rule === "any") return true;
    if (!info) return false;
    // 规则 1 的组合计费：只匹配列出的类型，不把它们误当成一个真实 type。
    if (rule === "freeAndFreePlan") return info.type === "free" || info.type === "freePlan";
    if (rule === "freePlanAndPlan") return info.type === "freePlan" || info.type === "plan";
    return info.type === rule;
  }
  function matchFilter(rule, info) {
    if (rule === "any") return true;
    if (!info) return false;
    if (rule === "contextOver272k") return finite(info.context) && info.context > 272000;
    if (rule === "contextMax272k") return finite(info.context) && info.context <= 272000;
    // 四条额度时间筛选都包含免费模型；免费没有到期时间，仍属于“有额度”的
    // 候选，只是规则 4 排序时按不过期放到最后。
    var expiryRule = rule === "expiring" || rule === "expiring24h" || rule === "expiring3d" || rule === "expiring7d";
    if (!expiryRule) return false;
    if (info.type === "free") return true;
    if (!hasExpiry(info)) return false;
    if (rule === "expiring") return true;
    var span = rule === "expiring24h" ? DAY : rule === "expiring3d" ? 3 * DAY : rule === "expiring7d" ? 7 * DAY : 0;
    return span > 0 && info.expireAt - Date.now() <= span;
  }
  function metric(rule, seat, x, abilitySource) {
    if (!x) return null;
    if (rule === "soonest") return hasExpiry(x) ? x.expireAt : null;
    if (rule === "expiringEnduranceMost") return hasExpiry(x) && finite(x.expireTokens) && x.expireTokens > 0 ? -x.expireTokens : null;
    if (rule === "expiringEnduranceLeast") return hasExpiry(x) && finite(x.expireTokens) && x.expireTokens > 0 ? x.expireTokens : null;
    var total = finite(x.totalTokens) ? x.totalTokens : x.left;
    if (rule === "totalEnduranceMost") return finite(total) && total > 0 ? -total : null;
    // 压缩模型：免费/不限量视为最大续航，有限额度按剩余总量降序，未知垫底。
    if (rule === "enduranceMost") {
      if (x.type === "free") return -1e15;
      return finite(total) && total > 0 ? -total : null;
    }
    if (rule === "totalEnduranceLeast") return finite(total) && total > 0 ? total : null;
    if (rule === "pricey") return finite(x.price) ? -x.price : x.type === "free" ? 0 : null;
    if (rule === "cheap") return x.type === "free" ? 0 : finite(x.price) ? x.price : null;
    if (rule === "smartest") {
      return abilityRankValue(x, abilitySource);
    }
    if (rule === "speed") return finite(x.ttft) && x.ttft > 0 ? x.ttft : null;
    if (rule === "durable") return finite(x.perUnit) && x.perUnit > 0 ? -x.perUnit : null;
    return null;
  }
  function accountOf(seat, x) {
    if (x && x.account) return String(x.account);
    if (seat && seat.account) return String(seat.account);
    return stripKey(seat && seat.key);
  }
  // 规则 2「模型筛选」：按价格档 / 能力档剔除或只留。
  // 采用设置中已保存的分类分界；默认缓存读取价 ≥0.2 贵、≤0.03 便宜，
  // 排名前20强、40之后弱。两条方向都必须
  // 过滤缺数据的模型；未知价格/能力不能被当成“反正不属于这一档”。
  function priceTier(x) {
    return classifyPrice(x, DATA && DATA.classification);
  }
  function abilityTier(x, abilitySource) {
    // 只投影本次方案的排名，不改共享模型的指数。
    return classifyAbility({ abilityRank: abilityRankValue(x, abilitySource), abilityScore: abilityValue(x, abilitySource) }, DATA && DATA.classification);
  }
  var MODEL_FILTER_TIER = {
    Pricey: ["price", "pricey"], MidPrice: ["price", "mid"], Cheap: ["price", "cheap"],
    Strong: ["ability", "strong"], MidAbility: ["ability", "mid"], Weak: ["ability", "weak"],
  };
  function modelFilterPass(rule, x, abilitySource) {
    var m = /^(keep|drop)([A-Za-z]+)$/.exec(String(rule || ""));
    if (!m || !has(MODEL_FILTER_TIER, m[2])) return true;
    var spec = MODEL_FILTER_TIER[m[2]];
    var tier = spec[0] === "price" ? priceTier(x) : abilityTier(x, abilitySource);
    // 价格/能力缺数据时不能靠“不属于这一档”漏进“去掉某档”的规则；
    // 只有各账户代表筛选有明确的倍率/发布日期兜底。
    if (tier == null) return false;
    return m[1] === "keep" ? tier === spec[1] : tier !== spec[1];
  }
  // 缺失数据的兜底采用稳定伪随机：同一组候选的预览不会每次刷新都跳，
  // 但也没有拿组内第一个冒充“随机”。
  function stablePick(indices, seats, infos, account) {
    var best = indices[0], bestHash = 0, i, idx, x, text, h, c;
    for (i = 0; i < indices.length; i++) {
      idx = indices[i]; x = infos[idx] || {};
      text = String(account || "") + "|" + String((seats[idx] && seats[idx].model) || x.model || (seats[idx] && seats[idx].key) || idx);
      h = 2166136261;
      for (c = 0; c < text.length; c++) { h ^= text.charCodeAt(c); h = (h * 16777619) >>> 0; }
      if (i === 0 || h < bestHash) { best = idx; bestHash = h; }
    }
    return best;
  }
  function accountFallback(sort, indices, seats, infos, account) {
    var best = null, candidates = [], i, idx, x, v;
    if (sort === "pricey" || sort === "cheap") {
      // 没有价格时先比模型倍率；倍率也缺才随机。
      for (i = 0; i < indices.length; i++) {
        idx = indices[i]; x = infos[idx] || {};
        if (!finite(x.rate) || x.rate <= 0) continue;
        if (best == null || (sort === "pricey" ? x.rate > best : x.rate < best)) { best = x.rate; candidates = [idx]; }
        else if (x.rate === best) candidates.push(idx);
      }
    } else if (sort === "smartest") {
      // 没有能力排名时取模型库里的发布日期，越新越强；发布日期也缺才随机。
      for (i = 0; i < indices.length; i++) {
        idx = indices[i]; x = infos[idx] || {};
        if (!finite(x.releasedAt) || x.releasedAt <= 0) continue;
        if (best == null || x.releasedAt > best) { best = x.releasedAt; candidates = [idx]; }
        else if (x.releasedAt === best) candidates.push(idx);
      }
    }
    return candidates.length ? stablePick(candidates, seats, infos, account) : stablePick(indices, seats, infos, account);
  }
  function accountFilter(rule, cand, seats, infos, abilitySource) {
    if (rule === "any") return cand;
    // 新词汇：按模型筛选，直接保留/剔除候选。
    if (!/^account/.test(rule)) {
      var kept = [], i2;
      for (i2 = 0; i2 < cand.length; i2++) if (modelFilterPass(rule, infos[cand[i2]], abilitySource)) kept.push(cand[i2]);
      return kept;
    }
    // account* 三个键按账户去重：每个账户只保留一个代表——accountPriciest 取
    // 最贵（pricey）、accountSmartest 取最强（smartest）、accountCheapest 取最便宜
    // （cheap，旧词汇仍兼容）。没有价格/能力时按倍率、发布日期兜底，最后才随机，
    // 保证每个有候选的账户至少留下一个模型；其余模型仍进入后面的优先级。
    var byAccount = {}, order = [], i, idx, key, x, v;
    var sort = rule === "accountSmartest" ? "smartest" : rule === "accountPriciest" ? "pricey" : "cheap";
    for (i = 0; i < cand.length; i++) {
      idx = cand[i]; x = infos[idx]; key = accountOf(seats[idx], x);
      if (!has(byAccount, key)) { byAccount[key] = { idx: idx, value: metric(sort, seats[idx], x, abilitySource), members: [idx] }; order.push(key); continue; }
      var cur = byAccount[key];
      cur.members.push(idx);
      v = metric(sort, seats[idx], x, abilitySource);
      // 有可靠指标的优先；指标相同保留路由组原顺序。
      if (v != null && (cur.value == null || v < cur.value)) { cur.idx = idx; cur.value = v; }
    }
    var out = [];
    for (i = 0; i < order.length; i++) {
      var group = byAccount[order[i]];
      out.push(group.value == null ? accountFallback(sort, group.members, seats, infos, order[i]) : group.idx);
    }
    return out;
  }
  // 预览规则需要展示全部候选：已知指标升序，缺指标的原候选顺序垫底。
  // 不在这里淘汰缺指标模型；它们仍会进入规则候选和最终完整排列。
  function sortedCandidates(rule, cand, seats, infos, abilitySource) {
    if (rule === "order" || rule === "random") return cand.slice();
    var tieMetrics = rule === "pricey" || rule === "cheap" || rule === "smartest" || rule === "speed" || rule === "durable";
    // 到期、续航、价格、速度等排序主指标并列时，先选更强的模型；不能退回
    // 成员表顺序，否则同周期免费的 smart 子组看起来就是按名单逐项排队。
    var tieRank = function (idx) {
      var r = abilityRankValue(infos[idx], abilitySource);
      return finite(r) ? r : Infinity;
    };
    var known = [], missing = [], i, idx, v;
    for (i = 0; i < cand.length; i++) {
      idx = cand[i]; v = metric(rule, seats[idx], infos[idx], abilitySource);
      if (v == null || !isFinite(v)) missing.push(idx);
      else known.push({ idx: idx, value: v, pos: i });
    }
    var expiryRank = function (idx) {
      return hasExpiry(infos[idx]) ? infos[idx].expireAt : Infinity;
    };
    var tail = function (a, b) {
      var ea = expiryRank(a.idx), eb = expiryRank(b.idx);
      if (ea < eb) return -1;
      if (ea > eb) return 1;
      return a.pos - b.pos;
    };
    known.sort(function (a, b) {
      if (a.value < b.value) return -1;
      if (a.value > b.value) return 1;
      if (rule !== "smartest") {
        var ra = tieRank(a.idx), rb = tieRank(b.idx);
        if (ra < rb) return -1;
        if (ra > rb) return 1;
      }
      // 强弱也并列时，再比最快到期/重置；免费和没有到期的模型垫底。
      return tieMetrics || rule !== "smartest" ? tail(a, b) : a.pos - b.pos;
    });
    // 缺少主指标时不借其它指标重排：升序/降序都稳定留在本规则末尾。
    var out = [];
    for (i = 0; i < known.length; i++) out.push(known[i].idx);
    for (i = 0; i < missing.length; i++) out.push(missing[i]);
    return out;
  }
  // 子路由组座位识别。Magpie 只把「组的第一个候选」的供应商 key 交给策略，
  // 不告诉 JS 哪个座位来自 group/xxx；DATA.groupLayout 保存了该组的直接成员
  // 顺序，因此按座位 key 和成员顺序做一次动态规划匹配：
  //   · 直接模型占 0..n 个同供应商座位，匹配到该成员得一个直接模型分；
  //   · 子路由组占 0 或 1 个供应商属于该子组的座位，匹配到得一个子组匹配分。
  // 依次优先保证直接模型不被误判、直接模型的预期席位尽可能坐满，最后才匹配
  // 子组。识别失败时退化为「只标记不可能属于直接成员的座位」，宁可少移也不
  // 把直接模型错误地移到子路由组后面。
  function groupAccepts(entry, key) {
    var ps = entry && entry.ps || [];
    for (var i = 0; i < ps.length; i++) if (ps[i] === key) return true;
    return false;
  }

  function fallbackNested(layout, keys) {
    var direct = {}, nested = {}, hasNested = false, i, j;
    for (i = 0; i < layout.length; i++) {
      var entry = layout[i] || {};
      if (entry.t === "m" && entry.p) direct[entry.p] = true;
      if (entry.t === "g") {
        hasNested = true;
        var ps = entry.ps || [];
        for (j = 0; j < ps.length; j++) nested[ps[j]] = true;
      }
    }
    if (!hasNested) return null;
    var marks = [], found = false;
    for (i = 0; i < keys.length; i++) {
      if (!direct[keys[i]] && nested[keys[i]]) { marks[i] = true; found = true; }
      else marks[i] = false;
    }
    return found ? marks : null;
  }

  function nestedSeats(pool, seats) {
    var p = poolName(pool);
    if (!hasLayout(p) || !seats.length) return null;
    var layout = groupLayout[p] || [], n = seats.length, m = layout.length, i, j, k;
    var keys = [], hasGroup = false;
    for (i = 0; i < n; i++) keys.push(stripKey(seats[i] && seats[i].key));
    for (i = 0; i < m; i++) if (layout[i] && layout[i].t === "g") hasGroup = true;
    if (!hasGroup) return null;
    // 1e9 / 1e6 把三项分数分开：直接模型数 > 直接席位填充数 > 子组匹配数。
    var BIG = 1000000000, MID = 1000000;
    var dp = [], pick = [];
    for (i = 0; i <= m; i++) {
      dp[i] = []; pick[i] = [];
      for (j = 0; j <= n; j++) { dp[i][j] = -1; pick[i][j] = null; }
    }
    dp[0][0] = 0;
    for (i = 0; i < m; i++) {
      var entry = layout[i] || {};
      for (j = 0; j <= n; j++) {
        if (dp[i][j] < 0) continue;
        // 成员本轮没有座位（不可用、被停用、模型目录里没有）：跳过。
        if (dp[i][j] > dp[i + 1][j]) { dp[i + 1][j] = dp[i][j]; pick[i + 1][j] = { from: j, k: 0 }; }
        if (entry.t === "m") {
          var provider = entry.p || "";
          var expected = entry.n > 0 ? entry.n : 1;
          for (k = 1; j + k <= n; k++) {
            if (keys[j + k - 1] !== provider) break;
            var modelScore = dp[i][j] + BIG + (k < expected ? k : expected) * MID;
            if (modelScore > dp[i + 1][j + k]) {
              dp[i + 1][j + k] = modelScore;
              pick[i + 1][j + k] = { from: j, k: k };
            }
          }
        } else if (j < n && groupAccepts(entry, keys[j])) {
          var groupScore = dp[i][j] + 1;
          if (groupScore > dp[i + 1][j + 1]) {
            dp[i + 1][j + 1] = groupScore;
            pick[i + 1][j + 1] = { from: j, k: 1 };
          }
        }
      }
    }
    if (dp[m][n] < 0) return fallbackNested(layout, keys);
    var marks = [];
    i = m; j = n;
    while (i > 0) {
      var step = pick[i][j];
      if (!step) return fallbackNested(layout, keys);
      if (layout[i - 1] && layout[i - 1].t === "g" && step.k === 1) marks[j - 1] = true;
      j = step.from; i--;
    }
    return marks;
  }

  // 子路由组整体移到队尾：直接模型（包括正在避让/休息的）都排在它们前面，
  // 只有直接模型全部不可用时 Magpie 才会继续走向子路由组。
  function deferNested(pool, seats, out) {
    var marks = nestedSeats(pool, seats);
    if (!marks) return out;
    var direct = [], nested = [], i;
    for (i = 0; i < out.length; i++) {
      if (marks[out[i]]) nested.push(out[i]); else direct.push(out[i]);
    }
    return direct.concat(nested);
  }

  // why 非空时顺便记下每个模型被第几条规则选中（预览页要用）。
  // 规则 4 只排序、不淘汰：前三列过滤后留下的全部候选都按该列的指标
  // 排进这条优先级，指标相同保持路由组原顺序，缺指标的按原顺序垫底。
  // 仍未被任何规则选中的模型才进入后面的优先级，最后统一兜底。
  function order(scheme, pool, seats, why, preview, ruleReports, stageReports) {
    // Capability belongs to the route group, never to the strategy.
    var p = String(pool || "").replace(/^\x00peek\x00/, "").replace(/^\/+/, "");
    var abilitySource = normalizeAbilitySource(DATA && DATA.groupAbilitySources && DATA.groupAbilitySources[p]);
    var n = seats.length, all = [], infos = [], used = [], unknown = [], out = [], i, j;
    var seatModels = groupSeatModels(pool, seats);
    for (i = 0; i < n; i++) { all.push(i); infos.push(infoOf(pool, seats[i], seatModels ? seatModels[i] : "")); used.push(false); }
    if (!n) return [];
    var steps = scheme && scheme.steps && scheme.steps.length ? scheme.steps : [{ billing: "any", account: "any", filter: "any", sort: "order" }];
    for (j = 0; j < steps.length; j++) {
      var st = validStep(steps[j]), cand = [], matching = [], billed = [], available = [], input = [];
      var billing = st.billing || "any", filter = st.filter || "any", account = st.account || "any", sort = st.sort || "order";
      // 四列按 1→2→3→4 串联；后列只缩小前列的结果，不能用额度筛选
      // 先替账户代表挑一个其它模型，也不能把规则 1 未允许的免费重新引入。
      for (i = 0; i < n; i++) {
        if (!used[i]) input.push(i);
        if (matchBilling(billing, infos[i])) { billed.push(i); if (!used[i]) available.push(i); }
      }
      var represented = accountFilter(account, available, seats, infos, abilitySource);
      for (i = 0; i < represented.length; i++) if (matchFilter(filter, infos[represented[i]])) cand.push(represented[i]);
      var allShown = [];
      if (preview) {
        matching = accountFilter(account, billed, seats, infos, abilitySource);
        var applicable = [];
        for (i = 0; i < matching.length; i++) if (matchFilter(filter, infos[matching[i]])) applicable.push(matching[i]);
        allShown = sortedCandidates(sort, applicable, seats, infos, abilitySource);
      }
      var shown = sortedCandidates(sort, cand, seats, infos, abilitySource);
      // 随机只在真实运行时打乱；预览保持稳定，便于和规则逐条对照。
      // 交换下标用独立变量 r，不能复用外层规则序号 j，否则会打乱后续规则。
      if (sort === "random" && !preview) {
        shown = cand.slice();
        var r, tmp;
        for (i = shown.length - 1; i > 0; i--) { r = Math.floor(Math.random() * (i + 1)); tmp = shown[i]; shown[i] = shown[r]; shown[r] = tmp; }
      }
      var selected = shown.slice();
      for (i = 0; i < shown.length; i++) {
        if (used[shown[i]]) continue;
        out.push(shown[i]); used[shown[i]] = true; if (why) why[shown[i]] = j;
      }
      if (preview && ruleReports) ruleReports.push({ index: j, candidates: allShown, remaining: shown.slice(), selected: selected });
      if (preview && stageReports) stageReports.push({ index: j, input: input.slice(), billing: available.slice(), account: represented.slice(), filter: cand.slice(), sort: shown.slice() });
    }
    // 前三列没有命中的模型按路由组原顺序兜底；缺排序指标不等于
    // 可以跳过这条优先级，它已经在对应规则里按原顺序排在已知指标之后。
    for (i = 0; i < n; i++) if (!used[i]) out.push(i);
    // 上游异常 / magpie 自己标记休息的模型排到最后：能换就换，换不了仍保留在顺序里。
    var now = Date.now(), kept = [], deferred = [];
    for (i = 0; i < out.length; i++) {
      var seat = seats[out[i]];
      var pid = providerOf(seat);
      // magpie 传给策略的 seat 只有 rest key，没有模型名；优先用按组布局
      // 还原出的成员模型，回退到池子里的代表模型，模型级避让才不会失效。
      var seatModel = String((seat && seat.model) || (seatModels && seatModels[out[i]]) || (infos[out[i]] && infos[out[i]].model) || "");
      var skip = !!(seat && seat.resting) || !!(avoidTable[pid] > now) || !!(AVOID[pid] > now) ||
        !!(seatModel && avoidTable[pid + "|" + seatModel] > now) ||
        !!(seatModel && MODEL_AVOID[pid + "|" + seatModel] > now);
      if (skip) deferred.push(out[i]); else kept.push(out[i]);
    }
    // 子路由组永远排在直接模型（包括正在避让/休息的直接模型）之后。
    return deferNested(pool, seats, kept.concat(deferred));
  }

  var strategies = {};
  function strategyFor(scheme) {
    var fn = function (pool, seats) { return order(scheme, pool, seats, null, false, null); };
    fn.displayName = scheme.name;
    fn.strategyName = scheme.name;
    fn.label = scheme.name;
    fn.title = scheme.name;
    // 预览用：seq/steps 是稳定完整排列；rules 列出每条规则的全部候选。
    // rules[i] = { index, candidates:[modelIndex...], remaining:[...], selected:[...] }。
    // candidates 是全部适用模型；remaining 是尚未被更早规则选中的模型。
    fn.explain = function (pool, seats) {
      var why = {}, ruleReports = [], stageReports = [], i;
      var seq = order(scheme, pool, seats, why, true, ruleReports, stageReports);
      var steps = [];
      for (i = 0; i < seq.length; i++) steps.push(why[seq[i]] == null ? -1 : why[seq[i]]);
      // sort 是规则排序（避让前）；final 是本规则候选在最终下发排列中的
      // 相对顺序。最终排列仍可因正当的休息/上游避让跨优先级延后。
      for (i = 0; i < stageReports.length; i++) {
        var members = stageReports[i].sort;
        stageReports[i].final = seq.filter(function (idx) { return members.indexOf(idx) >= 0; });
      }
      return { seq: seq, steps: steps, rules: ruleReports, stages: stageReports, fallback: seq.filter(function (idx) { return why[idx] == null; }), randomized: !!(scheme && scheme.steps && scheme.steps.some(function (st) { return st.sort === "random"; })) };
    };
    return fn;
  }
  for (var s = 0; s < schemes.length; s++) {
    var sc = schemes[s];
    if (!sc || !sc.enabled || !sc.slug) continue;
    strategies[sc.slug] = strategyFor(sc);
  }
  // 插件自用的压缩策略：不在方案列表里出现，但路由组的 routing 可以直接指向它。
  // 只按续航排序，免费/不限量优先；上游异常仍由 order 的避让表压到最后。
  var compactStrategy = strategies.ircompact;
  if (!compactStrategy) {
    // 键必须可枚举：magpie 通过枚举 strategies 注册路由方式。新键统一小写，
    // 与三套方案名一致；非枚举的话组里的 .../ircompact 会找不到。
    compactStrategy = strategyFor({ slug: "ircompact", name: "压缩续航优先", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "enduranceMost" }] });
    strategies.ircompact = compactStrategy;
  }
  // 旧路由组/旧快照里仍写着 IRCompact：补一个非枚举别名，运行时仍命中同一策略，
  // 但 magpie 枚举时不看它，路由方式选择器不会再多出一个旧键。
  if (!Object.prototype.hasOwnProperty.call(strategies, "IRCompact")) {
    Object.defineProperty(strategies, "IRCompact", { value: compactStrategy, enumerable: false, configurable: true, writable: true });
  }
  return strategies;
}
