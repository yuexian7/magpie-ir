import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const app=readFileSync('page/app.js','utf8'),css=readFileSync('page/app.css','utf8'),host=readFileSync('host.js','utf8'),classify=readFileSync('lib/classification-models.mjs','utf8');
const start=app.indexOf('  function newestModelFirst('),end=app.indexOf('  function searchableModelMenu(',start);
const ctx={};vm.runInNewContext(app.slice(start,end)+';this.sort=newestModelFirst;',ctx);
assert.deepEqual([{id:'old',releaseDate:'2025-01-01'},{id:'unknown'},{id:'new',releaseDate:'2026-02-01'}].sort(ctx.sort).map(m=>m.id),['new','old','unknown']);
ctx.groupModelReleasedAt=m=>Date.parse(m.releaseDate||'')||null;const a=app.indexOf('  function modelSeriesInfo('),b=app.indexOf('  function openGroupModelPicker(',a);vm.runInNewContext(app.slice(a,b)+';this.buckets=groupProviderBuckets;',ctx);
// Buckets rank by library abilityRanks (smaller wins); exponent values must not reorder them.
const buckets=ctx.buckets([{id:'a',providerId:'A',abilityIndex:99,abilityRanks:{abilityIndex:2},releaseDate:'2026-01-01'},{id:'b',providerId:'B',abilityIndex:10,abilityRanks:{abilityIndex:1},releaseDate:'2025-01-01'},{id:'c',providerId:'C',abilityIndex:50,abilityRanks:{abilityIndex:2},releaseDate:'2026-02-01'}]);
assert.equal(buckets.map(g=>g.id).join(','),'B,C,A');
assert.ok((host+classify).includes('m.realModelCandidates = matched.candidates'));
assert.ok(host.includes('visibleGroups.filter(g => g.hidden !== true)'));
assert.ok(host.includes('if(savedSelections)s.groupModelSelections=savedSelections'));
assert.ok(css.includes('border-bottom:1px solid var(--line-2); border-inline-end:1px solid var(--line-2)'));
assert.ok(app.includes('aria-label="启用路由组 '));
const picker=app.slice(app.indexOf('  function openGroupModelPicker('),app.indexOf('  async function saveGroupPatch('));
assert.ok(picker.includes('check.addEventListener("change"'));
assert.equal(picker.slice(picker.indexOf('check.addEventListener'),picker.indexOf('row.append')).includes('closeMenu'),false);
assert.ok(app.includes('balanceSettingsColumns();'));
// 指纹改走本机 DIC 会话后，页面不再按账号选择模型。
assert.equal(app.includes('id="fpAccount"'), false, '不再有账号选择');
assert.ok(app.includes('id="fpModel"'), '改为选择 DSH 模型');
console.log('v0.9.8: UI fixes ok');
