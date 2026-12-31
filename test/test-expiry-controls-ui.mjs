import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const app = readFileSync("page/app.js", "utf8"), css = readFileSync("page/app.css", "utf8"), host = readFileSync("host.js", "utf8");
const section=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert.ok(i>=0&&j>i,a);return app.slice(i,j);};
const fn=(src,name)=>{const ctx={};vm.runInNewContext(src+";this.fn="+name+";",ctx);return ctx.fn;};

// 页面副本必须和宿主 helper 使用同一套三种设置：一次性到期 / 固定周期 / 锚点小时循环。
const pageExpiry=section("  const EXPIRY_FIXED_UNITS", "  // 账号默认只来自");
const expiryCtx={Date};vm.runInNewContext(pageExpiry+";this.create=createExpiryOverride;this.resolve=resolveExpiryOverride;this.label=expiryUnitLabel;this.normalize=normalizeExpiryOverride;this.local=expiryLocalTime;this.date=expiryDateValue;this.time=expiryTimeValue;",expiryCtx);
const now=Date.parse("2026-12-19T12:00:00Z"), HOUR=3600000;
const at=expiryCtx.create("at",now+2*HOUR,now);
assert.equal(at.at,now+2*HOUR);
assert.equal(expiryCtx.resolve(at,now+2*HOUR),null,"一次性设定到点过期");
assert.equal(expiryCtx.label(at),"设定时间过期");
assert.equal(expiryCtx.label(expiryCtx.create("week",null,now)),"固定时间重置 · 每周重置");
const localMs=(y,m,d,h=0,mi=0)=>new Date(y,m-1,d,h,mi).getTime();
const localTue=localMs(2026,12,15,12);
assert.equal(new Date(localTue).getDay(),2);
assert.equal(expiryCtx.create("day",null,localTue).at,localMs(2026,12,16));
assert.equal(expiryCtx.create("week",null,localTue).at,localMs(2026,12,21));
assert.equal(expiryCtx.create("month",null,localTue).at,localMs(2027,1,1));
assert.equal(expiryCtx.resolve({unit:"day",at:localTue+86400000},localMs(2026,12,16)).at,localMs(2026,12,17));
const dateOnly=expiryCtx.local("2026-12-20","",true);
const dateOnlyD=new Date(dateOnly);
assert.equal(dateOnlyD.getFullYear(),2026);assert.equal(dateOnlyD.getMonth(),11);assert.equal(dateOnlyD.getDate(),20);assert.equal(dateOnlyD.getHours(),23);assert.equal(dateOnlyD.getMinutes(),59);
const withTime=new Date(expiryCtx.local("2026-12-20","08:00",true));
assert.equal(withTime.getHours(),8);assert.equal(withTime.getMinutes(),0);
assert.ok(Number.isNaN(expiryCtx.local("2026-12-20","25:00",true)));

// 1) 指纹列表：不再用原生 select，选中项固定落在倒数第二行，且没有键盘/自动滚动。
assert.ok(app.includes("id=\"fpModel\"") && app.includes("class=\"fp-model-select\""));
assert.ok(!app.includes("<select id=\"fpModel\">"), "原生 select 已移除");
const layout=fn(section("  function fpModelMenuLayout(", "  function fpModelLabel("), "fpModelMenuLayout");
const big=layout({maxHeight:360,rowHeight:32,before:1000,after:300});
assert.equal(big.height,360);
assert.equal(big.scrollTop,1000-(360-64),"选中项停在倒数第二行");
const top=layout({maxHeight:360,rowHeight:32,before:40,after:900});
assert.equal(top.scrollTop,0,"靠近顶部时不塞空白");
assert.equal(top.height,360,"选中前几个模型时下拉框仍固定 360 高，不变扁");
assert.equal(top.height,big.height,"高度不随选中项位置变化");
assert.equal(layout({maxHeight:240,rowHeight:32,before:0,after:0}).height,240,"视口不够时按可用高度收缩");
const last=layout({maxHeight:360,rowHeight:32,before:900,after:0});
assert.equal(last.bottomPad,32,"最后一项留出一行，仍可停在倒数第二行");
const menu=section("  function openFpModelMenu(", "  document.addEventListener(\"click\", (e) => {");
assert.ok(!menu.includes("scrollIntoView") && !menu.includes("keydown"),"只靠滚轮，不自动拉列表");
assert.ok(menu.includes("options.scrollTop = layout.scrollTop"));
assert.ok(menu.includes("positionFpMenuBelow(anchor, el)") && !menu.includes("positionMenu(anchor, el)"),"下拉框始终在按钮下方展开，不再上下翻转");
assert.ok(section("  function positionFpMenuBelow(", "  function fpModelLabel(").includes("r.bottom + 4"),"下方定位固定 top = 按钮底部 + 4");
assert.ok(css.includes(".fp-model-options") && css.includes("overscroll-behavior:contain"),"滚动限制在列表内");

// 2) 最快过期选择框：空值透明、可点；模型级黄实线、继承账号黄虚线。
const cellCtx={state:{expirePicks:{}},finite:Number.isFinite,esc:(v)=>String(v),fmtExpiryCell:()=>null,fmtNumCell:(v)=>String(v),cnUnits:()=>false,expiryTextAvail:()=>100,estTextPx:(s)=>String(s).length*7,expiryCandidates:()=>[],expiryUnitLabel:()=> "每天"};
vm.runInNewContext(section(" function providerExpiryCell(", "  // 模型行的最快过期")+";this.provider=providerExpiryCell;",cellCtx);
const empty=cellCtx.provider({key:"p|a",unit:"积分",expiringLeft:null,expiryOverride:null});
assert.ok(empty.includes("data-expiry=\"p|a\"") && empty.includes("expiry-chip empty"),"没有最快过期也显示透明选择框");
assert.ok(!empty.includes("expiry-time") && !empty.includes("expiry-amount"),"空选择框不显示文字");
const manual=cellCtx.provider({key:"p|a",unit:"积分",expiringLeft:5,expiringAt:Date.now()+1000,expiryOverride:{unit:"at",at:Date.now()+86400000}});
assert.ok(manual.includes("manual") && manual.includes("expiry-amount"));
const modelCtx={finite:Number.isFinite,esc:(v)=>String(v),fmtExpiryCell:()=>null,fmtTok:()=> "1",fmtNumCell:(v)=>String(v),cnUnits:()=>false,shownPerUnit:()=>10,modelDomValue:()=>"k",m:{}};
vm.runInNewContext(section(" function modelExpiryCell(", "  // 「剩余额度」选择框")+";this.model=modelExpiryCell;",modelCtx);
const modelEmpty=modelCtx.model({}, {type:"paid",expiringLeft:null,expiryOverride:null});
assert.ok(modelEmpty.includes("model-expiry") && modelEmpty.includes("empty"));
const modelInherited=modelCtx.model({}, {type:"paid",expiringLeft:1,expiringAt:Date.now()+1000,expiryOverride:{unit:"day",at:Date.now()+1000,inherited:true}});
assert.ok(modelInherited.includes("manual") && modelInherited.includes("inherited"));
assert.ok(css.includes(".expiry-chip.empty") && css.includes("--shadow-choice") && css.includes(".ability.empty"),"空框悬浮阴影和能力空框");

// 3) 账号/模型菜单：主菜单先给三种设置 + 恢复默认；每个二级表单再显示对应选项/输入框。
const items=section("  function expirySettingItems(", "  function openExpiryMenu(");
assert.ok(items.includes("设定时间过期") && items.includes("固定时间重置") && items.includes("设定时间重置") && items.includes("恢复默认"));
assert.ok(items.indexOf('expiryMainLabel("at"') < items.indexOf('expiryMainLabel("fixed"') && items.indexOf('expiryMainLabel("fixed"') < items.indexOf('expiryMainLabel("reset"') && items.indexOf('expiryMainLabel("reset"') < items.indexOf('label: "恢复默认"'),"主菜单顺序：三种设置后紧跟恢复默认");
assert.ok(items.includes('opts.mode === "fixed"') && items.includes("EXPIRY_FIXED_LABELS[unit]"));
assert.ok(items.includes('opts.mode === "at"') && items.includes('{ name: "date", type: "date"') && items.includes('{ name: "time", type: "time"') && items.includes("时间不填默认当天 23:59:59"));
assert.ok(items.includes('opts.mode === "reset"') && items.includes("重置间隔（小时）") && items.includes("下次重置日期") && items.includes("下次重置时间") && items.includes("下次重置时间不能超过当前时间 +"));
assert.ok(items.includes('openExpiryMenu(btn, r, m, { mode: "at" })') && items.includes('openExpiryMenu(btn, r, m, { mode: "fixed" })') && items.includes('openExpiryMenu(btn, r, m, { mode: "reset" })'));
assert.ok(items.includes("恢复默认") && items.includes("setExpiryOverride(r, m, null)"));
assert.ok(app.includes("expiryOverrides: state.expiryOverrides || {}") && app.includes("CONFIG_MAPS = [") && app.includes("\"expiryOverrides\"") && app.includes("reconcileOverrideMap(\"expiryOverrides\""));
assert.ok(host.includes("normalizeExpiryOverrides") && host.includes("expiryOverrides") && host.includes("expiry-override.change"));
assert.ok(app.includes("it.form") && app.includes("menu-form") && css.includes(".menu .menu-form") && css.includes(".menu-field"),"二级多字段表单有实际渲染支持");

// 4) 模型选择框箭头换成真正的 SVG 居中；不再用字符基线对齐。
const real=section("  function realModelChip(", "  function chooseRealModel(");
assert.ok(real.includes("real-model-caret") && real.includes("<svg") && !real.includes("⌄"),"模型选择框箭头用 SVG");
assert.ok(css.includes(".real-model-caret") && css.includes("align-items:center"),"箭头垂直居中");

// 5) 模型库失败只在中途提示重试，不提前报失败。
assert.ok(app.includes("function libraryJobWillRetry") && app.includes("正在自动重试") && app.includes("library-retrying"));
assert.ok(host.includes("MAX_ATTEMPTS=3") && host.includes("RETRY_DELAY_MS=15000"));
assert.ok(!app.includes("模型库更新失败：\" + (l.error") || app.includes("else if (!seenNotice(lt))"));
console.log("expiry selectors, three-mode forms, inherited colors, fingerprint scroll layout, centered arrow and retry status PASS");
