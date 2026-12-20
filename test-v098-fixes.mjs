import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createChatTransport} from './lib/fp-chat.mjs';
import {fakeGateway} from './research/fp-test-support.mjs';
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
// p/m is supported by its account but only other/m is offered by the chat picker.
for(const [options,expected] of [[{},true],[{servedModel:'m'},true],[{servedModel:'other/m'},false],[{chatStatus:404},false]]) {
  const gw=await fakeGateway({unlisted:true,...options});
  let transport;
  try {
    transport=await createChatTransport({url:gw.url,model:'p/m',accountPin:'p/selected'});
    const answer=await transport.ask({challenge:{prompt:'synthetic number selection',expected_count:310}});
    assert.equal(answer.ok,expected,answer.error);
    if(expected) assert.equal(answer.numbers,310);
    else if(options.chatStatus) assert.equal(answer.httpStatus,404);
    else assert.match(answer.error,/selected model/);
    assert.equal(gw.seen.chats,1);
    assert.equal(gw.seen.explicit,1);
    assert.equal(gw.seen.ordinary,0);
    assert.deepEqual(gw.seen.origins,[gw.url]);
    assert.deepEqual(gw.seen.models,['p/m']);
    assert.deepEqual(gw.seen.pins,['p%2Fselected']);
  } finally { await transport?.close(); await gw.close(); }
}
console.log('v0.9.8: UI fixes, unlisted same-name model uses pinned Messages once, wrong provider and 404 fail closed PASS');
