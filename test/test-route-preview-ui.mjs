import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { make } from "../routing-core.mjs";
import * as IRClassification from "../lib/classification.mjs";
import { modelCatalog, previewGroups } from "../lib/route-preview.mjs";
const app = readFileSync("page/app.js", "utf8");
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const computeSource = app.slice(app.indexOf("  function samePreviewModel("), app.indexOf("  function previewGroupContext("));
const compute = new Function("finite", "hasOwn", "window", computeSource + ";return computeGroupPreview;")(finite, hasOwn, { IRClassification });
const labelSource = app.slice(app.indexOf("  function previewModelLabel("), app.indexOf("  function previewModelCell("));
const label = new Function(labelSource + ";return previewModelLabel;")();
assert.equal(label({ model: {name:"供应商原名称", realModel:{name:"真实匹配名"}, actual:{name:"人工匹配名"}}, entryModel:"original-id" }).name, "供应商原名称");
assert.equal(label({ model: {id:"internal", apiId:"upstream"}, entryModel:"entry" }).name, "upstream");
const abilitySource = app.slice(app.indexOf("  const ABILITY_SOURCE_LABELS ="), app.indexOf("  const BUILTIN_STEPS ="));
const renderSource = abilitySource + app.slice(app.indexOf("  function renderRoutePreviewBody("), app.indexOf("  function openRoutePreview("));
const now = Date.now(), H = 3600000;
const step = (billing="any", account="any", filter="any", sort="order") => ({billing, account, filter, sort});
function fixture(infos, steps, avoid={}, resting=[], avoidInfo={}) {
  const models = infos.map((info, i) => ({provider:"p"+i, model:"m"+i, placed:"p"+i+"/m"+i, resting:resting.includes(i)}));
  const modelInfo = Object.fromEntries(models.map((m,i) => [m.placed, infos[i]]));
  const group = {id:"g", name:"G", routing:"s", models, nowMs:now, routingData:{modelInfo, avoid, avoidInfo}};
  const scheme = {name:"s", steps};
  const preview = compute(group, scheme);
  const seats = models.map(m=>({key:m.provider,provider:m.provider,model:m.model,resting:m.resting}));
  const core = make({pools:{g:Object.fromEntries(infos.map((info,i)=>["p"+i, info]))},avoid,schemes:[{slug:"s",enabled:true,steps}]}).s;
  const ex = core.explain("g", seats);
  assert.deepEqual(preview.order, ex.seq);
  if (!steps.some(s=>s.sort === "random")) assert.deepEqual(preview.order, core("g", seats));
  assert.deepEqual(preview.stages, ex.stages);
  const nodes = {"#rpList":{}, "#rpDetail":{}, "#rpScheme":{}, "#routePreview":{classList:{toggle(){}}}};
  const previewState = {scheme, group:"g"};
  const render = new Function("previewState", "$", "visiblePreviewGroups", "routeDisplay", "computeGroupPreview", "previewGroupContext", "finite", "esc", "previewModelCell", "previewQuotaCell", "previewPerUnitCell", "previewExpiryCell", renderSource + ";return renderRoutePreviewBody;")(
    previewState, key=>nodes[key], ()=>[group], x=>x, compute, x=>x, finite, esc,
    m=>'<b data-model="'+m.placed+'">'+esc(m.placed)+"</b>", ()=>"", ()=>"", ()=>""
  );
  render();
  const html = nodes["#rpDetail"].innerHTML;
  const sections = [...html.matchAll(/<section class="rp-rule[^"]*">(.*?)<[/]section>/gs)].map(m=>m[1]);
  const ruleSections = sections.slice(0, steps.length);
  const visible = [];
  ruleSections.forEach((section, i) => {
    const details = [...section.matchAll(/<details class="rp-stage" data-rp-stage="([a-z]+)"( open)?>(.*?)<[/]details>/gs)];
    assert.deepEqual(details.map(m=>m[1]), ["billing","account","filter","sort"]);
    assert.deepEqual(details.map(m=>!!m[2]), [false,false,false,true]);
    const indices = [...details[3][3].matchAll(/data-model="([^"]+)"/g)].map(m=>models.findIndex(x=>x.placed===m[1]));
    assert.deepEqual(indices, preview.stages[i].final.filter(idx=>!preview.deferred.includes(idx)));
    visible.push(...indices);
    assert.equal(section.replace(/<details.*?<[/]details>/gs, "").includes("rp-table"), false, "外层不重复绘制模型列表");
  });
  for (const section of sections.slice(steps.length)) visible.push(...[...section.matchAll(/data-model="([^"]+)"/g)].map(m=>models.findIndex(x=>x.placed===m[1])));
  assert.deepEqual(visible, preview.order, "规则4与尾段直接拼接必须准确等于核心最终顺序");
  assert.equal(new Set(visible).size, models.length, "默认可见模型不重复不遗漏");
  assert.equal(html.includes("rp-ruleset"), false);
  assert.equal(html.includes("rp-final"), false);
  assert.equal(html.includes("最终顺序 · 逐模型模拟"), false);
  return {preview, html, previewState, nodes, render};
}
const infos = [{type:"plan",intelligence:90}, {type:"free",intelligence:70}, {type:"paid",intelligence:80}, {type:"paid"}];
fixture(infos, [step("plan"),step("free"),step("paid","any","any","smartest"),step()]);
const crossed = fixture(infos, [step("plan"),step("free"),step("paid")], {p0:now+H, "p3|m3":now+H});
assert.deepEqual(crossed.preview.order, [1,2,0,3]);
assert.ok(crossed.html.includes("来自第 1 条规则") && crossed.html.includes("来自第 3 条规则"));
fixture(infos, [step("free"), step("free")], {}, [0,2]);
fixture(infos, [step("plan"), step("free"), step("paid")], {p0:now+H,p1:now+H,p2:now+H,p3:now+H});
fixture(infos, [step("free","keepStrong"),step("plan","any","expiring24h")]);
fixture(infos, [step("any","any","any","random")]);
const rows = [{providerId:"p",models:[{id:"internal",apiId:"upstream"},{id:"internal2",apiId:"second"},{apiId:"fallback"}]}];
assert.deepEqual(modelCatalog(rows).map(x=>[x.placed,x.model,x.aliases]), [["p/internal","internal",["internal","upstream"]],["p/internal2","internal2",["internal2","second"]],["p/fallback","fallback",["fallback"]]]);
assert.deepEqual(previewGroups([{id:"g",members:["p/upstream:high","p/internal"],match:["p/*"],placed:["p/second","p/upstream"]}],rows)[0].models.map(m=>m.placed),["p/internal2","p/internal","p/fallback"]);
console.log("route-preview UI: four subrules, default expansion, global concatenation, deferred dedupe, original labels, internal ids ok");
const sharedRows = [{providerId:"p",models:[{id:"one",apiId:"shared"},{id:"two",apiId:"shared"},{id:"shared",apiId:"other"}]}];
assert.deepEqual(previewGroups([{id:"g",members:["p/one","p/two","p/shared"],match:["p/*"]}],sharedRows)[0].models.map(m=>m.placed),["p/one","p/two","p/shared"]);

// 0.18.7：当前错误状态与插件上游异常保护的模型排到最后，并写明简洁原因。
const reasons = fixture(
  [{type:"plan",intelligence:90,model:"m0"},{type:"paid",intelligence:80,model:"m1"},{type:"paid",intelligence:70,model:"m2"}],
  [step()], {"p1|m1": now + H, p2: now + H}, [], {
    "p1|m1": {until: now + H, status: 429, source: "magpie"},
    p2: {until: now + H, source: "plugin", reason: "插件判定上游异常（回复正文）"},
  }
);
assert.deepEqual(Array.from(reasons.preview.order), [0,1,2], "避让的模型都排到最下面");
assert.ok(reasons.html.includes("排队尾：magpie 记录到 429 限流"), "429 限流的原因要显示");
assert.ok(reasons.html.includes("排队尾：插件判定上游异常（回复正文）"), "插件判定上游异常的原因要显示");
assert.ok(reasons.html.includes("暂时暂停使用"), "排队尾模型放在底部段");
// 从路由组页打开：组已确定，不画侧边组列表。
reasons.previewState.locked = true;
reasons.render();
assert.equal(reasons.nodes["#rpList"].innerHTML, "", "锁定预览不列表组");
assert.ok(reasons.nodes["#rpDetail"].innerHTML.includes("这是从路由组页打开的预览"), "锁定预览有说明");
assert.ok(reasons.nodes["#rpDetail"].innerHTML.includes("排队尾：magpie 记录到 429 限流"), "锁定预览也显示排队尾原因");
