import { normalizeSchemes, normalizeScheme, defaultName, validateSchemeName, validateScheme, BUILTIN, BUILTIN_ID } from "./lib/schemes.mjs";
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
// 内置恒为 endurance
eq("builtin slug", C.find(s=>s.id===BUILTIN_ID).slug, "Smart");
eq("builtin name", C.find(s=>s.id===BUILTIN_ID).name, "Smart");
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
// 旧内置 id 迁移
const migrated = normalizeScheme({id:"builtin-endurance",builtin:true,name:"智能路由",steps:[]},0,[]);
eq("old builtin id migrates", [migrated.id, migrated.name, migrated.slug], ["builtin-smart","Smart","Smart"]);
// 命名规则
eq("new1 when empty", defaultName([]), "new1");
eq("skip used", defaultName([{name:"new1"},{name:"new2"}]), "new3");
eq("reserved not offered", defaultName([{name:"new1"},{name:"new2"},{name:"endurance"}]), "new3");
for (const good of ["new1","Smart2","kimi.fast","a_b-c","9lives"]) eq("name ok " + good, validateSchemeName(good), "");
for (const bad of ["", "   ", "中文", "-abc", ".abc", "a b", "a/b", "a:b", "Smart", "endurance"]) {
  eq("name rejected " + JSON.stringify(bad), validateSchemeName(bad) !== "", true);
}
// 保存前挡住：validateScheme 也要报名字问题，内置方案不受影响
eq("validate blocks bad name", validateScheme({name:"中文方案",steps:[{billing:"any",account:"any",filter:"any",sort:"order"}]}).some(e=>e.includes("方案名只能用")), true);
eq("builtin name exempt", validateScheme({builtin:true,id:BUILTIN_ID,name:"Smart",steps:[{billing:"any",account:"any",filter:"any",sort:"order"}]}), []);
console.log("pass:",pass,"fail:",fail);
process.exit(fail?1:0);
