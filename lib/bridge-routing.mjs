// One authenticated continuation can request one concrete, independently visible
// model. This module only reads: no group, lock, backup, credential or resume state
// is written here. Reserving the nonce and checking a *fresh* revision at dispatch
// are the proxy's responsibility. The result is not a Magpie failover/serving ACK.
import { open } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { computeRoutePreview } from "./route-preview.mjs";
import { BILLING, MODEL_FILTER, FILTER, SORT, TYPES } from "./schemes.mjs";
import { isRequestId } from "./bridge-protocol.mjs";

const MAX_FILE = 32 * 1024 * 1024, MAX_CATALOG = 100_000, MAX_MEMBERS = 512, MAX_TTL = 3_900_000;
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const own = (x, k) => Object.prototype.hasOwnProperty.call(x, k);
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const fail = reason => ({ applied: false, reason });
class Refusal extends Error {}
const check = (ok, reason) => { if (!ok) throw new Refusal(reason); };
const digest = s => createHash("sha256").update(s).digest("hex");
const segment = s => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s) && !own(Object.prototype, s) && s !== "prototype";
const providerId = s => segment(s) && !["group", "auto", "magpie"].includes(s.toLowerCase());
const modelId = s => typeof s === "string" && s.length <= 512 && s.split("/").every(segment);
function leaf(ref) {
  if (typeof ref !== "string") return false;
  const i = ref.indexOf("/");
  return i > 0 && providerId(ref.slice(0, i)) && modelId(ref.slice(i + 1));
}
function list(x, reason, max = MAX_CATALOG) {
  check(Array.isArray(x) && x.length <= max && x.every(v => typeof v === "string" && v && v.length <= 768) && new Set(x).size === x.length, reason);
  return x;
}
function only(list, predicate, reason) {
  check(Array.isArray(list), reason);
  const found = list.filter(predicate);
  check(found.length === 1, reason);
  return found[0];
}

export function parseBridgeData(text) {
  check(typeof text === "string" && text.length <= MAX_FILE, "invalid_snapshot");
  const match = /^\s*window\.__IR_DATA__\s*=\s*([\s\S]*?)\s*;?\s*$/.exec(text);
  check(match, "invalid_snapshot");
  let data;
  try { data = JSON.parse(match[1]); } catch { throw new Refusal("invalid_snapshot"); }
  check(object(data), "invalid_snapshot");
  return data;
}

function schemeSlug(routing, prefix = "IR") {
  const raw = String(routing || "");
  for (const head of [...new Set([String(prefix || "IR"), "IR", "magpie-intelligent-routing"])]) {
    if (raw.startsWith(head + "/")) return raw.slice(head.length + 1);
  }
  return "";
}

// Fail closed on any unknown group field, even one presently empty. An explicit
// effort, agent/folder rule, account/key hold, redaction, context, sink, etc. is
// meaningful when asking the group but is not inherited by a direct model request.
const neutralFields = {
  list: "off rules keys accounts levels fast ultra standard former seen matched classifierMore",
  string: "pick review classifier classifyPrompt effort speed family redact template",
  bool: "sink hidden disabled auto unlists classifyImage",
  zero: "firstToken patience compact context",
  object: "weights effortMaps",
};
const neutral = { list: x => Array.isArray(x) && x.length === 0, string: x => x === "", bool: x => x === false, zero: x => x === 0, object: x => object(x) && !Object.keys(x).length };
const groupCheck = new Map(Object.entries(neutralFields).flatMap(([type, fields]) => fields.split(" ").map(k => [k, neutral[type]])));
const ordinary = new Set(["id", "name", "note", "routedAt", "routing", "affinity", "members", "placed", "match"]);
function simpleGroup(g, prefix = "IR", allowIrAffinity = false) {
  for (const [k, v] of Object.entries(g)) {
    if (ordinary.has(k)) continue;
    if (k === "intentSure" && v === null) continue;
    if (k === "noSink" && typeof v === "boolean") continue;
    check(groupCheck.has(k), "unknown_group_option");
    check(groupCheck.get(k)(v), "group_has_restrictions");
  }
  check((allowIrAffinity ? [undefined, "", "off", "turn", "session"] : [undefined, "", "off"]).includes(g.affinity), "group_affinity");
  const slug = g.routing === "order" ? "" : schemeSlug(g.routing, prefix);
  check(typeof g.routing === "string" && (g.routing === "order" || (!!slug && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug))), "unsupported_routing");
  check(["name", "note", "routedAt"].every(k => !own(g, k) || typeof g[k] === "string"), "invalid_group");
}

// IR 路由组不需要预先算出一条具体的直连模型：继续请求仍然发到同一个
// group/，由 IR 中间件按最新规则和避让表选路。这里只证明组本身仍存在、
// 确实由 IR 路由，并且失败模型属于这个组；真正绕开坏模型由 avoid 日志负责。
export async function prepareGroupRecovery(args = {}) {
  try {
    checkRequest(args, Date.now());
    const visible = list(args.visibleModels, "invalid_visible_models").slice();
    check(visible.includes(args.askedModel), "group_not_visible");
    check([args.configDir, args.pluginDir].every(d => typeof d === "string" && isAbsolute(d)), "invalid_directories");
    const paths = [join(args.configDir, "providers.json"), join(args.pluginDir, "page", "data.js")];
    const [cfg, snap] = await Promise.all(paths.map(boundedFile));
    const document = JSON.parse(cfg.toString("utf8")), data = parseBridgeData(snap.toString("utf8"));
    const g = only(document?.groups, x => object(x) && x.id === args.askedModel.slice(6), "unknown_group");
    const prefix = typeof data.routingPrefix === "string" && data.routingPrefix ? data.routingPrefix : "IR";
    const slug = g.routing === "order" ? "" : schemeSlug(g.routing, prefix);
    check(slug, "unsupported_routing");
    check(g.disabled !== true && g.hidden !== true && g.auto !== true, "unsupported_group");
    const schemes = Array.isArray(data.routingData?.schemes) ? data.routingData.schemes : [];
    let scheme = schemes.find(s => object(s) && s.slug === slug) || null;
    if (!scheme && ["smart", "endurance"].includes(slug) && Array.isArray(data.routingData?.aliases) && data.routingData.aliases.includes(slug)) {
      scheme = schemes.find(s => object(s) && s.slug === "Smart") || null;
    }
    check(!scheme || scheme.enabled !== false, "scheme_disabled");
    const bad = args.provider + "/" + args.model;
    const named = [...(Array.isArray(g.members) ? g.members : []), ...(Array.isArray(g.placed) ? g.placed : [])];
    const patterns = Array.isArray(g.match) ? g.match : [];
    const member = named.includes(bad) || patterns.includes("*") || patterns.some(p => p === bad || (typeof p === "string" && p.endsWith("/*") && p.slice(0, -2) === args.provider));
    check(member, "actual_model_not_member");
    // 优先算出一条具体的替代模型，续发时直接把 group/ 重写成它，避免网关
    // 的 routing.mjs 还没等到宿主刷新 avoid 时又撞回坏模型。
    try {
      const refs = sourceMembers(g, document, data, visible);
      check(refs.length >= 2, "no_supported_alternatives");
      check(refs.includes(bad), "actual_model_not_member");
      snapshotMembers(g, refs, data);
      const order = originalOrder(g, refs, data.routingData, prefix);
      const ordered = order.filter(x => x !== bad).concat(bad);
      check(ordered[0] !== bad && visible.includes(ordered[0]), "no_visible_alternative");
      const revision = digest(JSON.stringify(["ir-group-direct-v1", args.requestId, args.askedModel, bad, args.until, args.requestShape.callerBinding, digest(cfg), ordered]));
      const cfgAgain = await boundedFile(paths[0]);
      check(cfg.equals(cfgAgain), "snapshot_changed");
      check(args.until > Date.now(), "invalid_expiry");
      return { applied: true, routedModel: ordered[0], ordered, until: args.until, revision, groupId: g.id, scope: "one-ir-group-model" };
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
    }
    // 目录不足或动态供应商无法证明具体次序时，退回同一个 group/；IR 中间件
    // 使用最新 avoid 日志选路。这里至少要求组里存在坏模型以外的成员。
    check(named.some(x => x !== bad) || patterns.length > 0, "no_visible_alternative");
    const revision = digest(JSON.stringify(["ir-group-v1", args.requestId, args.askedModel, bad, args.until, args.requestShape.callerBinding, digest(cfg), g.id, g.routing]));
    const cfgAgain = await boundedFile(paths[0]);
    check(cfg.equals(cfgAgain), "snapshot_changed");
    check(args.until > Date.now(), "invalid_expiry");
    return { applied: true, routedModel: args.askedModel, ordered: [args.askedModel], until: args.until, revision, groupId: g.id, scope: "one-ir-group" };
  } catch (e) { return fail(e instanceof Refusal ? e.message : "snapshot_unavailable"); }
}

function checkRequest(args, now) {
  const { askedModel, provider, model, until, requestShape: s } = args;
  check(typeof askedModel === "string" && /^group\/[a-z0-9][a-z0-9.-]{0,127}$/.test(askedModel) && !askedModel.startsWith("group/auto-"), "not_named_group");
  check(providerId(provider) && modelId(model) && isRequestId(args.requestId), "invalid_request");
  check(Number.isSafeInteger(until) && until > now && until <= now + MAX_TTL, "invalid_expiry");
  check(object(s) && Object.keys(s).every(k => ["path","basicChat","hasExplicitPin","hasRoutingOverrides","callerBinding"].includes(k)) &&
    s.path === "/v1/chat/completions" && s.basicChat === true && s.hasExplicitPin === false && s.hasRoutingOverrides === false, "unsupported_request");
  check(typeof s.callerBinding === "string" && /^[a-f0-9]{64}$/.test(s.callerBinding), "caller_unbound");
}

function sourceMembers(g, raw, data, visible) {
  const named = list(g.members ?? [], "invalid_members", MAX_MEMBERS), placed = list(g.placed ?? [], "invalid_placement", MAX_MEMBERS);
  check(named.every(leaf) && placed.every(leaf), "unsupported_member"); // no effort/account suffixes, patterns in members, or nesting
  const patterns = list(g.match ?? [], "invalid_patterns", MAX_MEMBERS);
  const all = patterns.includes("*");
  check(patterns.every(x => x === "*" || (x.endsWith("/*") && providerId(x.slice(0, -2)))), "unsupported_pattern");
  const wanted = new Set(named), namedProviders = new Set(named.map(x => x.split("/")[0]));
  const scopes = new Set(patterns.filter(p => p !== "*").map(p => p.slice(0, -2)));
  const relevant = pid => all || scopes.has(pid) || namedProviders.has(pid);
  const matches = ref => all || scopes.has(ref.slice(0, ref.indexOf("/")));
  check(Array.isArray(raw.providers) && raw.providers.every(p => object(p) && providerId(p.id)) && new Set(raw.providers.map(p => p.id)).size === raw.providers.length, "invalid_providers");
  const picks = new Set(), configured = new Set();
  for (const p of raw.providers) {
    if (!relevant(p.id)) continue;
    if (p.off === true || p.noModels === true) continue;
    // A missing explicit pick list can mean a live vendor catalog, not no models.
    // A provider fallback is ignored by groups but could take a direct request
    // outside this plan. We do not select providers with that difference.
    check(!p.hidden && !p.disabled && !p.unlisted && !p.noStandIn && !p.switchOnly && !p.remoteMagpie &&
      [p.fallback, p.autoInclude, p.pickedFrom, p.delisted].every(v => v === undefined || neutral.list(v)), "unsupported_provider");
    check(typeof p.chat === "string" && /^https?:\/\//i.test(p.chat), "not_static_chat_provider");
    const ids = list(p.models, "unknown_live_models");
    check(ids.length && ids.every(modelId), "unknown_live_models");
    configured.add(p.id);
    for (const id of ids) picks.add(p.id + "/" + id);
  }
  check([...scopes, ...namedProviders].every(id => configured.has(id)), "unknown_live_provider");
  const rows = new Set();
  check(Array.isArray(data.rows), "missing_rows");
  for (const row of data.rows) {
    check(object(row) && providerId(row.providerId), "invalid_rows");
    if (!relevant(row.providerId)) continue;
    check(Array.isArray(row.models) && !row.hidden && !row.disabled && !row.off, "invalid_rows");
    for (const m of row.models) {
      check(object(m) && !m.disabled && !m.off && modelId(m.apiId || m.id), "invalid_rows");
      rows.add(row.providerId + "/" + (m.apiId || m.id));
    }
  }
  const catalog = new Set(visible);
  check(named.every(ref => picks.has(ref) && rows.has(ref) && catalog.has(ref)), "member_not_directly_visible");
  if (!patterns.length) return [...new Set(placed.filter(x => wanted.has(x)).concat(named))];
  // For a wildcard, never take the intersection of a restricted caller catalog
  // and cached rows. Unknown bare aliases, a missing public leaf, or a dynamic
  // provider mean that we cannot attest to the entire expansion.
  const direct = [];
  for (const ref of visible) {
    if (ref.startsWith("group/") || ref.startsWith("auto/")) continue;
    if (!leaf(ref)) { check(!all && !scopes.has(ref.split("/")[0]), "ambiguous_catalog"); continue; }
    if (matches(ref)) direct.push(ref);
  }
  const same = set => { const expected = [...set].filter(matches); return expected.length === direct.length && expected.every(id => catalog.has(id)); };
  check(same(picks) && same(rows), "incomplete_wildcard_catalog");
  for (const id of direct) wanted.add(id);
  const complete = [...wanted];
  // Official withMatches/placedIn only reorders current named+matched members.
  // Stale placed refs add nothing; the matched tail follows the catalog's order.
  const first = placed.filter(x => wanted.has(x));
  return [...new Set(first.concat(complete))];
}

function snapshotMembers(g, refs, data) {
  const sameId = x => object(x) && x.id === g.id;
  const current = only(data.currentGroups, sameId, "stale_group_snapshot");
  check(!current.disabled && !current.hidden && current.routing === g.routing && (current.affinity || "") === (g.affinity || "") &&
    ["members", "match", "placed"].every(k => Array.isArray(current[k] ?? []) && eq(current[k] ?? [], g[k] ?? [])), "stale_group_snapshot");
  const preview = only(data.previewGroups, sameId, "missing_group_snapshot");
  check(preview.routing === g.routing && Array.isArray(preview.models) && preview.models.length === refs.length &&
    preview.models.every((m, i) => object(m) && !m.via && m.placed === refs[i] && m.provider + "/" + m.model === m.placed), "membership_mismatch");
}

function originalOrder(g, refs, routingData, prefix = "IR") {
  const metrics = routingData?.modelInfo, verifiedMetrics = {};
  check(object(metrics), "missing_model_metrics");
  for (const ref of refs) {
    const i = ref.indexOf("/"), key = ref.slice(0, i) + "|" + ref.slice(i + 1), x = metrics[key];
    check(own(metrics, key) && object(x) && x.model === ref.slice(i + 1) && (!own(x,"apiId") || x.apiId === x.model) && TYPES.includes(x.type) &&
      ["price","intelligence","context","rate","ttft","tps","perUnit","totalTokens","expireAt"].some(k => Number.isFinite(x[k])), "missing_model_metrics");
    verifiedMetrics[key] = x;
  }
  if (g.routing === "order") return refs;
  let slug = schemeSlug(g.routing, prefix);
  check(slug, "unsupported_routing");
  const schemes = routingData.schemes;
  check(Array.isArray(schemes), "unknown_scheme");
  if (!schemes.some(s => s?.slug === slug) && ["smart","endurance"].includes(slug) && Array.isArray(routingData.aliases) && routingData.aliases.includes(slug)) slug = "Smart";
  const scheme = only(schemes, s => object(s) && s.slug === slug, "unknown_scheme");
  check(segment(slug) && scheme.enabled === true && Array.isArray(scheme.steps) && scheme.steps.length > 0 && scheme.steps.length <= 128 &&
    scheme.steps.every(s => object(s) && Object.keys(s).every(k => ["billing","account","filter","sort"].includes(k)) && own(BILLING, s.billing) && (own(MODEL_FILTER, s.account) || s.account === "accountCheapest") && own(FILTER, s.filter) && own(SORT, s.sort) && s.sort !== "random"), "unsupported_scheme");
  // Only the exact verified leaves enter the shared simulator. For recovery its
  // fail-open display fallback is not evidence: require every rule to have run.
  const out = computeRoutePreview({ groups: [{ id: g.id, members: refs }], groupId: g.id, routingData: { ...routingData, modelInfo: verifiedMetrics }, schemes: [scheme] });
  const order = out?.orders[slug];
  check(out?.stages[slug]?.length === scheme.steps.length && Array.isArray(order) && order.length === refs.length && new Set(order).size === refs.length &&
    order.every(i => Number.isInteger(i) && i >= 0 && i < refs.length) && eq(out.models.map(m => m.placed), refs), "incomplete_simulation");
  return order.map(i => refs[i]);
}

async function boundedFile(path) {
  const fh = await open(path, "r");
  try {
    const st = await fh.stat();
    check(st.isFile() && st.size > 0 && st.size <= MAX_FILE, "invalid_file_size");
    const bytes = await fh.readFile();
    check(bytes.length === st.size, "snapshot_changed");
    return bytes;
  } finally { await fh.close(); }
}

/** Prepare (or re-prepare at consume time) a one-shot, direct-leaf choice.
 * Never call with a guest-supplied catalog or shape. The proxy must obtain the
 * complete Chat catalog with the same upstream identity, bind session + caller,
 * reserve the original requestId once, recheck revision/until/routedModel and
 * submit just ordered[0] under those very same credentials. No model is probed. */
export async function prepareRecovery(args = {}) {
  try {
    checkRequest(args, Date.now());
    const visible = list(args.visibleModels, "invalid_visible_models").slice();
    check(visible.includes(args.askedModel), "group_not_visible");
    check([args.configDir,args.pluginDir].every(d => typeof d === "string" && isAbsolute(d)), "invalid_directories");
    const paths = [join(args.configDir,"providers.json"), join(args.pluginDir,"page","data.js")];
    const [cfg, snap] = await Promise.all(paths.map(boundedFile));
    const document = JSON.parse(cfg.toString("utf8")), data = parseBridgeData(snap.toString("utf8"));
    const g = only(document?.groups, x => object(x) && x.id === args.askedModel.slice(6), "unknown_group");
    const prefix = typeof data.routingPrefix === "string" && data.routingPrefix ? data.routingPrefix : "IR";
    simpleGroup(g, prefix);
    const refs = sourceMembers(g, document, data, visible);
    check(refs.length >= 2 && refs.length <= MAX_MEMBERS, "no_supported_alternatives");
    const bad = args.provider + "/" + args.model;
    check(refs.includes(bad), "actual_model_not_member");
    snapshotMembers(g, refs, data);
    const order = originalOrder(g, refs, data.routingData, prefix);
    const ordered = order.filter(x => x !== bad).concat(bad);
    check(ordered[0] !== bad && visible.includes(ordered[0]), "no_visible_alternative");
    const revision = digest(JSON.stringify(["ir-direct-v1", args.requestId, args.askedModel, bad, args.until, args.requestShape.callerBinding,
      digest(cfg), digest(snap), visible, ordered]));
    const [cfgAgain, snapAgain] = await Promise.all(paths.map(boundedFile));
    check(cfg.equals(cfgAgain) && snap.equals(snapAgain), "snapshot_changed");
    check(args.until > Date.now(), "invalid_expiry");
    return { applied: true, routedModel: ordered[0], ordered, until: args.until, revision, scope: "one-direct-model" };
  } catch (e) { return fail(e instanceof Refusal ? e.message : "snapshot_unavailable"); }
}
