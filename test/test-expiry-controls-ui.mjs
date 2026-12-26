import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const app = readFileSync("page/app.js", "utf8"), css = readFileSync("page/app.css", "utf8"), host = readFileSync("host.js", "utf8");
const section=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert.ok(i>=0&&j>i,a);return app.slice(i,j);};
const fn=(src,name)=>{const ctx={};vm.runInNewContext(src+";this.fn="+name+";",ctx);return ctx.fn;};

// 页面副本必须和宿主 helper 使用同一套周期语义（5h/天/周/月/自定义小时）。
const pageExpiry=section("  const EXPIRY_UNIT_LABELS", "  // 账号默认只来自");
const expiryCtx={Date};vm.runInNewContext(pageExpiry+";this.create=createExpiryOverride;this.resolve=resolveExpiryOverride;this.label=expiryUnitLabel;",expiryCtx);
const now=Date.parse("2026-12-19T12:00:00Z"), HOUR=3600000;
assert.equal(expiryCtx.create("5h","",now).at,now+5*HOUR);
const custom=expiryCtx.create("custom",2.5,now);
assert.equal(custom.hours,2.5);
assert.ok(expiryCtx.resolve(custom,now+90*HOUR).at>now+90*HOUR,"页面自定义周期继续循环");
assert.equal(expiryCtx.label({unit:"5h"}),"每 5 小时重置");
assert.equal(expiryCtx.label({unit:"custom",hours:6.5}),"每 6.5 小时重置");

// 1) 指纹列表：不再用原生 select，选中项固定落在倒数第二行，且没有键盘/自动滚动。
assert.ok(app.includes("id=\"fpModel\"") && app.includes("class=\"fp-model-select\""));
assert.ok(!app.includes("<select id=\"fpModel\">"), "原生 select 已移除");
const layout=fn(section("  function fpModelMenuLayout(", "  function fpModelLabel("), "fpModelMenuLayout");
const big=layout({maxHeight:360,rowHeight:32,before:1000,after:300});
assert.equal(big.height,360);
assert.equal(big.scrollTop,1000-(360-64),"选中项停在倒数第二行");
const top=layout({maxHeight:360,rowHeight:32,before:40,after:900});
assert.equal(top.scrollTop,0,"靠近顶部时不塞空白");
assert.equal(top.height,104,"菜单按已选项收缩，选中项仍是倒数第二行");
const last=layout({maxHeight:360,rowHeight:32,before:900,after:0});
assert.equal(last.bottomPad,32,"最后一项留出一行，仍可停在倒数第二行");
const menu=section("  function openFpModelMenu(", "  document.addEventListener(\"click\", (e) => {");
assert.ok(!menu.includes("scrollIntoView") && !menu.includes("keydown"),"只靠滚轮，不自动拉列表");
assert.ok(menu.includes("options.scrollTop = layout.scrollTop"));
assert.ok(css.includes(".fp-model-options") && css.includes("overscroll-behavior:contain"),"滚动限制在列表内");

// 2) 最快过期选择框：空值透明、可点；模型级黄实线、继承账号黄虚线。
const cellCtx={state:{expirePicks:{}},finite:Number.isFinite,esc:(v)=>String(v),fmtExpiryCell:()=>null,fmtNumCell:(v)=>String(v),cnUnits:()=>false,expiryTextAvail:()=>100,estTextPx:(s)=>String(s).length*7,expiryCandidates:()=>[],expiryUnitLabel:()=> "每天"};
vm.runInNewContext(section(" function providerExpiryCell(", "  // 模型行的最快过期")+";this.provider=providerExpiryCell;",cellCtx);
const empty=cellCtx.provider({key:"p|a",unit:"积分",expiringLeft:null,expiryOverride:null});
assert.ok(empty.includes("data-expiry=\"p|a\"") && empty.includes("expiry-chip empty"),"没有最快过期也显示透明选择框");
assert.ok(!empty.includes("expiry-time") && !empty.includes("expiry-amount"),"空选择框不显示文字");
const manual=cellCtx.provider({key:"p|a",unit:"积分",expiringLeft:5,expiringAt:Date.now()+1000,expiryOverride:{unit:"day",at:Date.now()+86400000}});
assert.ok(manual.includes("manual") && manual.includes("expiry-amount"));
const modelCtx={finite:Number.isFinite,esc:(v)=>String(v),fmtExpiryCell:()=>null,fmtTok:()=> "1",fmtNumCell:(v)=>String(v),cnUnits:()=>false,shownPerUnit:()=>10,modelDomValue:()=>"k",m:{}};
vm.runInNewContext(section(" function modelExpiryCell(", "  // 「剩余额度」选择框")+";this.model=modelExpiryCell;",modelCtx);
const modelEmpty=modelCtx.model({}, {type:"paid",expiringLeft:null,expiryOverride:null});
assert.ok(modelEmpty.includes("model-expiry") && modelEmpty.includes("empty"));
const modelInherited=modelCtx.model({}, {type:"paid",expiringLeft:1,expiringAt:Date.now()+1000,expiryOverride:{unit:"day",at:Date.now()+1000,inherited:true}});
assert.ok(modelInherited.includes("manual") && modelInherited.includes("inherited"));
assert.ok(css.includes(".expiry-chip.empty") && css.includes("--shadow-choice") && css.includes(".ability.empty"),"空框悬浮阴影和能力空框");

// 3) 账号/模型菜单：内置每天/每周/每月、自定义输入、恢复默认；恢复走持久化映射。
const items=section("  function expirySettingItems(", "  function openExpiryMenu(");
assert.ok(items.includes("[\"5h\", \"day\", \"week\", \"month\"]") && items.includes("EXPIRY_UNIT_LABELS[unit]"));
assert.ok(items.includes("自定义重置（单位：小时）") && items.includes("placeholder: \"例如 6.5\"") && items.includes("max: 876000"));
assert.ok(items.includes("openExpiryMenu(btn, r, m, { custom: true })"),"自定义重置点击后出现小时输入框");
assert.ok(items.includes("恢复默认") && items.includes("setExpiryOverride(r, m, null)"));
assert.ok(app.includes("expiryOverrides: state.expiryOverrides || {}") && app.includes("CONFIG_MAPS = [") && app.includes("\"expiryOverrides\"") && app.includes("reconcileOverrideMap(\"expiryOverrides\""));
assert.ok(host.includes("normalizeExpiryOverrides") && host.includes("expiryOverrides") && host.includes("expiry-override.change"));

// 4) 模型选择框箭头换成真正的 SVG 居中；不再用字符基线对齐。
const real=section("  function realModelChip(", "  function chooseRealModel(");
assert.ok(real.includes("real-model-caret") && real.includes("<svg") && !real.includes("⌄"),"模型选择框箭头用 SVG");
assert.ok(css.includes(".real-model-caret") && css.includes("align-items:center"),"箭头垂直居中");

// 5) 模型库失败只在中途提示重试，不提前报失败。
assert.ok(app.includes("function libraryJobWillRetry") && app.includes("正在自动重试") && app.includes("library-retrying"));
assert.ok(host.includes("MAX_ATTEMPTS=3") && host.includes("RETRY_DELAY_MS=15000"));
assert.ok(!app.includes("模型库更新失败：\" + (l.error") || app.includes("else if (!seenNotice(lt))"));
console.log("expiry selectors, inherited colors, fingerprint scroll layout, centered arrow and retry status PASS");
