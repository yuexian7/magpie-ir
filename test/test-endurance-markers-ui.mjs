import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const app=readFileSync('page/app.js','utf8'), css=readFileSync('page/app.css','utf8');
const section=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert.ok(i>=0&&j>i);return app.slice(i,j);};
const state={perUnitDefaults:{}};
const ctx={state,finite:x=>typeof x==='number'&&Number.isFinite(x),esc:String,fmtTok:String,cnUnits:()=>false,UNESTIMABLE_ENDURANCE:'未知',INFINITE_ENDURANCE:'∞（无限多）',hasQuotaData:r=>!!r&&(Number.isFinite(r.totalLeft)||(Array.isArray(r.quotas)&&r.quotas.length>0)),perMix:m=>m.perUnitMix??m.perUnit};
vm.runInNewContext(section('  const usablePerUnit =','  function modelEndurance(')+section('  function basePerUnit(', '  function perColumn(')+section('  function perUnitChooser(', '  function provRow(')+section('  function modelEndurance(', '  function manualStar(')+';this.perCell=perCell;this.perUnitControl=perUnitControl;this.modelEndurance=modelEndurance;',ctx);
const row={key:'p|a',unit:'额度',models:[]};
const m=(source,extras={})=>({type:'plan',rate:2,perUnit:100,perUnitSource:source,...extras});
for(const source of ['measured','shared']){const model=m(source);row.models=[model];const out=ctx.perCell(row,model);assert.ok(out.includes('≈ 100'));assert.ok(!out.includes('manual-star')&&!out.includes('（近似）')&&!out.includes('（IR记录）'));}
for(const source of ['measured','shared']){const model=m('cached',{perUnitCachedSource:source});row.models=[model];const out=ctx.perCell(row,model);assert.ok(!out.includes('manual-star')&&!out.includes('（近似）')&&!out.includes('（IR记录）'));}
for(const source of ['inferred','cached']){const model=m(source,{perUnitCachedSource:'inferred',perUnitFrom:{id:'old-model',rate:1}});row.models=[model];const out=ctx.perCell(row,model);assert.ok(!out.includes('manual-star')&&!out.includes('（近似）')&&!out.includes('（IR记录）'),'倍率折算是 magpie 数据，不显示标记');}
{const model=m('measured',{perUnitFinalSource:'sample'});row.models=[model];const out=ctx.perCell(row,model);assert.ok(!out.includes('（近似）')&&!out.includes('（IR记录）'),'sample 最终口径不标');}
{const model=m('ir',{perUnitFinalSource:'ir'});row.models=[model];const out=ctx.perCell(row,model);assert.ok(out.includes('（IR记录）')&&!out.includes('（近似）')&&!out.includes('manual-star'),'IR 记录只标（IR记录）');}
state.perUnitDefaults[row.key]=200;
for(const source of ['manual','approx']){const model=m(source);row.models=[model];const out=ctx.perCell(row,model);assert.ok(out.includes('≈ 100'));assert.ok(out.includes('（近似）'));assert.ok(!out.includes('manual-star')&&!out.includes('（IR记录）'));}
for(const peer of ['measured','inferred']) for(const source of ['manual','approx']){const model=m(source,{rate:0,perUnit:200});row.models=[m(peer),model];const out=ctx.perCell(row,model);assert.ok(out.includes('≈ 200')&&out.includes('（近似）'));}
row.models=[m('measured'),m('manual')];assert.ok(ctx.perUnitControl(row).includes('（近似）'));row.models=[m('measured'),m('inferred')];assert.equal(ctx.perUnitControl(row),'');
delete state.perUnitDefaults[row.key];row.models=[m('measured'),m('approx')];assert.ok(ctx.perUnitControl(row).includes('请选择近似值'));const manual=m('manual',{perUnit:200});row.models=[m('measured'),manual];assert.ok(ctx.perCell(row,manual).includes('（近似）'));
const unknown=m('approx');row.models=[unknown];assert.ok(ctx.perCell(row,unknown).includes('≈ 15000'));assert.ok(ctx.perUnitControl(row).includes('请选择近似值'));assert.ok(!ctx.perUnitControl(row).includes('30000'));
assert.ok(!app.includes("const estimatedSpend ="),"样本消耗不由近似/倍率值反推");
assert.ok(app.includes('title="没有可用的样本数据">—</span>'),"没有样本时样本列显示破折号，不编数字");
assert.ok(app.includes('perUnitSample')&&app.includes('按基准模型样本 × 倍率换算'),"样本两列优先用 perUnitSample，说明来历");
assert.ok(!app.includes('fixedPerUnit')&&!app.includes('tokenUnit'),"token 单位固定 1:1 已删除");
row.unit='token';const fixed=ctx.perCell(row,m('inferred'));assert.ok(!fixed.includes('manual-star')&&!fixed.includes('（近似）')&&!fixed.includes('（IR记录）'),'token 单位也不再固定 1:1，按来源显示');
assert.ok(css.includes('.pu-unit {'));
assert.ok(app.includes('（近似）</span></button>'), '近似标记不再重复写 token 单位（表头已写明 tokens/1额度）');
assert.ok(app.includes('fmtExpiryCell') && app.includes('text = "今天"') && app.includes('return { text, tone: full.tone, full: full.text };'), '最快过期格只放短日期，完整时间留在 title');
row.unit='CNY';
const paid={type:'paid',rate:2,perUnit:100,perUnitSource:'manual',quotaLeft:4.5};
row.models=[paid];assert.ok(ctx.modelEndurance(row,paid).includes('≈ 450'));
row.models=[paid];delete paid.quotaLeft;delete paid.totalTokens;row.totalLeft=null;row.quotas=[];assert.ok(ctx.modelEndurance(row,paid).includes('未知'),'收费无余额数据显示未知');assert.ok(!ctx.modelEndurance(row,paid).includes('∞'));
row.models=[{type:'free'}];assert.ok(ctx.modelEndurance(row,{type:'free'}).includes('∞（无限多）'),'免费维持∞');
row.models=[paid];paid.quotaLeft=0;assert.ok(ctx.modelEndurance(row,paid).includes('0 token'));
console.log('Endurance source markers: magpie data unmarked, IR记录/近似 labels, sample dash PASS');
