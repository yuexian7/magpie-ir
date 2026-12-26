import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const app = readFileSync('page/app.js', 'utf8');
const source = app.slice(app.indexOf('  function activityList('), app.indexOf('  function classificationSettingsHtml('));
const state = { tab: 'settings', data: { activity: {} }, settings: {} };
const timers = [];
const elements = [{ dataset: { activityRecords: 'upstream' }, innerHTML: '' }];
const context = { state, ROUTE_SCOPE_ITEMS: [{id:'upstream', name:'上游异常处理', note:''}], routeScopeOf: () => 'ir',
  esc: s => String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])),
  fmtTime: ms => ms ? '2026-12-16 01:06' : null, document: { hidden:false, addEventListener(){}, querySelectorAll:() => elements },
  addEventListener(){}, setTimeout(fn, delay){ timers.push({fn,delay}); return timers.length; }, clearTimeout(){},
  window: { __IR_ACTIVITY__: null }, inject: async () => {}, Date, Number, Set, JSON };
runInNewContext(source + ';globalThis.api={activityList,activityRows,routeScopeHtml,loadActivity,pollActivity,syncActivityPolling};', context);
const { api } = context;
const rows = Array.from({length:8}, (_,i) => ({at:i+1, model:'group/code', kind:'message', detail:'HTTP 400', ref:'ref-'+i}));
state.data.activity.upstream = [rows[0], rows[7], rows[2], rows[7], null, ...rows.slice(1,7)];
assert.deepEqual(Array.from(api.activityList('upstream'), x => x.at), [8,7,6,5,4]);
const html = api.activityRows('upstream', '还没有记录。');
assert.equal((html.match(/class="activity-row"/g) || []).length, 5);
assert.ok(html.includes('12-16 01:06</span>'));
assert.ok(html.includes('group/code · 错误（message） 异常 · HTTP 400'));
assert.ok(!html.includes('2026-12-16'));
assert.ok(!app.includes('<h3>已识别异常模型</h3>'));
assert.ok(!app.includes('+guardLogHtml()+'));
assert.ok(api.routeScopeHtml().includes('最近 5 条'));
assert.ok(api.routeScopeHtml().includes('data-activity-records="upstream"'));
state.data.activity.upstream = [{at:0, model:'<model>', kind:'content', detail:'命中「API不可调用」'}];
assert.ok(api.activityRows('upstream','empty').includes('—</span>'));
assert.ok(api.activityRows('upstream','empty').includes('&lt;model&gt; · 回复（content） 异常'));
context.window.__IR_ACTIVITY__ = {activity:{upstream:[rows[7]]}};
api.syncActivityPolling();
await new Promise(resolve => setImmediate(resolve));
assert.equal(state.data.activity.upstream.length, 1);
assert.ok(elements[0].innerHTML.includes('group/code'));
assert.ok(timers.some(t => t.delay === 5000));
const before = elements[0].innerHTML;
context.window.__IR_LIVE_ACTIVITY__ = { activity: { upstream: [{ at: 9999, model: 'live-model', kind: 'message', detail: 'HTTP 400' }] } };
const liveMerged = await api.loadActivity();
assert.equal(liveMerged.upstream[0].model, 'live-model', '实时上游记录排在宿主快照前面');
assert.ok(liveMerged.upstream.some((x) => x.model === 'group/code'), '实时记录不能冲掉已有观察');
state.tab = 'endurance';
api.syncActivityPolling();
context.window.__IR_ACTIVITY__ = {activity:{upstream:[]}};
await new Promise(resolve => setImmediate(resolve));
assert.equal(elements[0].innerHTML, before, '不在设置页时不拉取更新');
console.log('activity UI passed: five/latest/dedup/format/escaping/unknown time/single section/lightweight polling');
