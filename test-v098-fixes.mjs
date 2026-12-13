import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createChatTransport} from './lib/fp-chat.mjs';
import {fakeGateway} from './research/fp-test-support.mjs';
const app=readFileSync('page/app.js','utf8'),css=readFileSync('page/app.css','utf8'),host=readFileSync('host.js','utf8');
const start=app.indexOf('  function newestModelFirst('),end=app.indexOf('  function searchableModelMenu(',start);
const ctx={};vm.runInNewContext(app.slice(start,end)+';this.sort=newestModelFirst;',ctx);
assert.deepEqual([{id:'old',releaseDate:'2025-01-01'},{id:'unknown'},{id:'new',releaseDate:'2026-02-01'}].sort(ctx.sort).map(m=>m.id),['new','old','unknown']);
const a=app.indexOf('  function groupProviderBuckets('),b=app.indexOf('  function openGroupModelPicker(',a);vm.runInNewContext(app.slice(a,b)+';this.buckets=groupProviderBuckets;',ctx);
const buckets=ctx.buckets([{id:'a',providerId:'A',abilityIndex:80,releaseDate:'2026-01-01'},{id:'b',providerId:'B',abilityIndex:90,releaseDate:'2025-01-01'},{id:'c',providerId:'C',abilityIndex:80,releaseDate:'2026-02-01'}]);
assert.equal(buckets.map(g=>g.id).join(','),'B,C,A');
assert.ok(host.includes('m.realModelCandidates = matched.candidates'));
assert.ok(host.includes('visibleGroups.filter(g => g.hidden !== true)'));
assert.ok(host.includes('if(savedSelections)s.groupModelSelections=savedSelections'));
assert.ok(css.includes('border-bottom:1px solid var(--line-2); border-inline-end:1px solid var(--line-2)'));
assert.ok(app.includes('aria-label="启用路由组 '));
const picker=app.slice(app.indexOf('  function openGroupModelPicker('),app.indexOf('  async function saveGroupPatch('));
assert.ok(picker.includes('check.addEventListener("change"'));
assert.equal(picker.slice(picker.indexOf('check.addEventListener'),picker.indexOf('row.append')).includes('closeMenu'),false);
assert.ok(app.includes('balanceSettingsColumns();'));
for(const servedModel of [undefined,'other/m']){
 const gw=await fakeGateway({unlisted:true,servedModel});let transport;
 try{transport=await createChatTransport({url:gw.url,model:'p/m',accountPin:'fixture-pin-0'});const answer=await transport.ask({challenge:{prompt:'synthetic number selection',expected_count:310}});assert.equal(answer.ok,false);assert.match(answer.error,/selected model/);assert.equal(gw.seen.chats,1);assert.equal(gw.seen.explicit,0);assert.equal(gw.seen.ordinary,0);assert.equal(gw.seen.models[0],'p/m');assert.equal(gw.seen.pins[0],'fixture-pin-0');}finally{await transport?.close();await gw.close();}
}
console.log('v0.9.8: newest search, provider ranking, candidate wiring, editable groups, persistent multi-select, balanced settings, unlisted explicit Anthropic transport PASS');
