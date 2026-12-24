import { normalizeSchemes, normalizeScheme, defaultName, validateSchemeName, validateScheme, BUILTIN, BUILTIN_ID, BUILTINS, BUILTIN_IDS, RESERVED_KEYS, defaultSchemes } from "../lib/schemes.mjs";
let pass=0,fail=0;
function eq(n,g,w){const o=JSON.stringify(g)===JSON.stringify(w);if(o)pass++;else{fail++;console.log("FAIL",n,"got",JSON.stringify(g),"want",JSON.stringify(w));}}
const mk=(id,name,en=true)=>({id,name,enabled:en,steps:[{main:"free",sub:null}]});
const A = normalizeSchemes([mk("s-aaa","方案A"), mk("s-bbb","方案B"), mk("s-ccc","方案C")]);
const slugA = A.find(s=>s.id==="s-aaa").slug;
const slugC = A.find(s=>s.id==="s-ccc").slug;
eq("A slug", slugA, "s-aaa");
eq("C slug", slugC, "s-ccc");
// 删掉 B：A 和 C 的 slug 必须不变
const B = normalizeSchemes([mk("s-aaa","方案A"), mk("s-ccc","方案C")]);
eq("A slug stable after delete", B.find(s=>s.id==="s-aaa").slug, slugA);
eq("C slug stable after delete", B.find(s=>s.id==="s-ccc").slug, slugC);
// 重排：slug 仍然跟着方案走
const C = normalizeSchemes([mk("s-ccc","方案C"), mk("s-aaa","方案A")]);
eq("A slug stable after reorder", C.find(s=>s.id==="s-aaa").slug, slugA);
eq("C slug stable after reorder", C.find(s=>s.id==="s-ccc").slug, slugC);
// 默认内置三套：id 稳定、名称与策略键全部小写、开关默认开。
const defs = defaultSchemes();
const rows = (s) => s.steps.map((x) => [x.billing, x.account, x.filter, x.sort]);
eq("three builtins", defs.map((s) => [s.id, s.name, s.slug]), [
  ["builtin-smart", "smart", "smart"],
  ["builtin-top", "top", "top"],
  ["builtin-cheap", "cheap", "cheap"],
]);
eq("builtin ids exported", BUILTIN_IDS, ["builtin-smart", "builtin-top", "builtin-cheap"]);
eq("BUILTINS exported", BUILTINS.map((s) => s.id), BUILTIN_IDS);
eq("builtins enabled by default", defs.map((s) => [s.builtin, s.enabled]), [[true, true], [true, true], [true, true]]);
eq("builtin names equal lower-case slugs", defs.every((s) => s.name === s.name.toLowerCase() && s.slug === s.name), true);
eq("legacy BUILTIN exports smart", [BUILTIN.id, BUILTIN_ID, BUILTIN.name], ["builtin-smart", "builtin-smart", "smart"]);
eq("smart default six steps", rows(defs[0]), [
  ["any", "dropWeak", "expiring24h", "soonest"],
  ["freePlanAndPlan", "dropWeak", "expiring3d", "expiringEnduranceMost"],
  ["freePlanAndPlan", "any", "expiring24h", "soonest"],
  ["freeAndFreePlan", "dropWeak", "any", "smartest"],
  ["freePlanAndPlan", "any", "expiring7d", "expiringEnduranceMost"],
  ["any", "any", "any", "totalEnduranceMost"],
]);
eq("top default five steps", rows(defs[1]), [
  ["any", "keepStrong", "expiring24h", "soonest"],
  ["freeAndFreePlan", "keepStrong", "any", "smartest"],
  ["any", "dropWeak", "expiring24h", "smartest"],
  ["freeAndFreePlan", "any", "any", "smartest"],
  ["any", "any", "any", "smartest"],
]);
eq("cheap default ten steps", rows(defs[2]), [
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
]);
// 全部 slug 唯一
const all = normalizeSchemes([mk("s-aaa","A"), mk("s-bbb","B"), mk("s-ccc","C"), mk("s-ddd","D")]);
eq("unique slugs", new Set(all.map(s=>s.slug)).size, all.length);
// 都合法
eq("all ascii", all.every(s=>/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s.slug)), true);
// 方案名就是 magpie 的策略键：合规的名字直接当键，magpie 里显示 IR/<名字>。
const named = normalizeSchemes([mk("s-1","kimi-fast"), mk("s-2","new2")]);
eq("ascii name becomes slug", named.filter(s=>!s.builtin).map(s=>s.slug), ["kimi-fast","new2"]);
// 中文名保留原来的键，已保存的路由组不会失效。
eq("chinese name keeps id slug", normalizeSchemes([mk("s-9","我的省钱方案")]).find(s=>s.id==="s-9").slug, "s-9");
// 重名 → 键加序号，但仍然合法
const dup = normalizeSchemes([mk("s-1","same"), mk("s-2","same")]).filter(s=>!s.builtin).map(s=>s.slug);
eq("dup slugs disambiguated", dup, ["same","same-2"]);
// 旧内置 id 迁移：不只是换 id，旧大写名称/slug 也必须收敛成小写 smart。
const migrated = normalizeScheme({id:"builtin-endurance",builtin:true,name:"智能路由",steps:[]},0,[]);
eq("old builtin id migrates", [migrated.id, migrated.name, migrated.slug], ["builtin-smart","smart","smart"]);
eq("old uppercase smart name migrates", normalizeSchemes([{id:"builtin-smart",name:"Smart",slug:"Smart",builtin:true,steps:[]}]).find((s) => s.id === "builtin-smart").name, "smart");
// 命名规则
eq("new1 when empty", defaultName([]), "new1");
eq("skip used", defaultName([{name:"new1"},{name:"new2"}]), "new3");
eq("reserved not offered", defaultName([{name:"new1"},{name:"new2"},{name:"endurance"}]), "new3");
for (const good of ["new1","Smart2","kimi.fast","a_b-c","9lives"]) eq("name ok " + good, validateSchemeName(good), "");
for (const bad of ["", "   ", "中文", "-abc", ".abc", "a b", "a/b", "a:b", "Smart", "endurance", "smart", "top", "cheap", "Top", "CHEAP"]) {
  eq("name rejected " + JSON.stringify(bad), validateSchemeName(bad) !== "", true);
}
eq("reserved keys cover builtins and history", ["smart", "top", "cheap", "Smart", "endurance"].every((k) => RESERVED_KEYS.includes(k)), true);
// 保存前挡住：validateScheme 也要报名字问题，内置方案不受影响
eq("validate blocks bad name", validateScheme({name:"中文方案",steps:[{billing:"any",account:"any",filter:"any",sort:"order"}]}).some(e=>e.includes("方案名只能用")), true);
eq("builtin name exempt", validateScheme({builtin:true,id:BUILTIN_ID,name:"Smart",steps:[{billing:"any",account:"any",filter:"any",sort:"order"}]}), []);
// 空配置直接得到三套默认内置（新安装用户）。
eq("empty config gets all three", normalizeSchemes([]).map((s) => s.id), BUILTIN_IDS);

// 缺失内置补在最前，已有的 steps/enabled 不被默认值覆盖。
const onlySmart = normalizeSchemes([{id:"builtin-smart",name:"Smart",builtin:true,enabled:false,steps:[{billing:"paid",account:"any",filter:"any",sort:"durable"}]}]);
eq("missing builtins filled in builtin order", onlySmart.map((s) => s.id), ["builtin-smart", "builtin-top", "builtin-cheap"]);
eq("saved builtin enabled preserved", onlySmart[0].enabled, false);
eq("saved builtin steps preserved", rows(onlySmart[0]), [["paid", "any", "any", "durable"]]);
eq("filled builtins use defaults", [onlySmart[1].steps.length, onlySmart[2].steps.length], [5, 10]);

// 真实旧配置：smart 是内置，top/cheap 是用户自建（id s-...）。升级时按名称收养，
// 不能再补一套同名的内置；原 steps 与 enabled 都保留，其余自定义方案仍可删除。
const real = normalizeSchemes([
  { id: "builtin-smart", name: "Smart", slug: "Smart", builtin: true, enabled: true, steps: [{ billing: "any", account: "dropWeak", filter: "expiring24h", sort: "soonest" }] },
  { id: "s-a7efvp4j", name: "top", slug: "top", builtin: false, enabled: false, steps: [{ billing: "any", account: "keepStrong", filter: "expiring24h", sort: "soonest" }] },
  { id: "s-c4twlmfl", name: "cheap", slug: "cheap", builtin: false, enabled: true, steps: [{ billing: "free", account: "dropWeak", filter: "any", sort: "smartest" }] },
  { id: "s-mine", name: "mine", slug: "mine", builtin: false, enabled: true, steps: [{ billing: "free", account: "any", filter: "any", sort: "smartest" }] },
]);
eq("real config becomes exactly three builtins plus custom", real.map((s) => s.id), ["builtin-smart", "builtin-top", "builtin-cheap", "s-mine"]);
eq("real top adopted with saved rules and switch", [real[1].builtin, real[1].enabled, real[1].slug, rows(real[1])[0]], [true, false, "top", ["any", "keepStrong", "expiring24h", "soonest"]]);
eq("real cheap adopted with saved rules", [real[2].builtin, real[2].slug, rows(real[2])[0]], [true, "cheap", ["free", "dropWeak", "any", "smartest"]]);
eq("real smart rules preserved", rows(real[0]), [["any", "dropWeak", "expiring24h", "soonest"]]);
eq("unrelated custom scheme stays deletable", [real[3].builtin, real[3].slug], [false, "mine"]);
eq("adopt by old slug too", normalizeSchemes([{id:"s-old",name:"代号",slug:"top",builtin:false,steps:[{}]}])[1].id, "builtin-top");
eq("all builtins present does not duplicate", normalizeSchemes(defs).map((s) => s.id), BUILTIN_IDS);
console.log("pass:",pass,"fail:",fail);
process.exit(fail?1:0);
