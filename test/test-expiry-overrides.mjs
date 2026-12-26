import assert from "node:assert/strict";
import { collect, emptyIndex } from "../lib/endurance.mjs";
import { createExpiryOverride, resolveExpiryOverride, normalizeExpiryOverrides, expiryAddMonths } from "../lib/expiry-overrides.mjs";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const DAY = 86400000;
const HOUR = 3600000;
const model = (id) => ({ id, apiId: id, name: id, rate: 1, cost: { input: 1, output: 1, cache: { read: 0, write: 0 } }, context: 1000 });
function ctx(extra = {}) {
  return {
    nowMs: NOW, ix: emptyIndex(),
    providersJson: { providers: [{ id: "p", models: ["m", "n"] }], groups: [] },
    pluginProviders: [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [model("m"), model("n")] }],
    quota: { "p/a": { quota: { windows: [{ name: "Credits", balance: 100, limit: 200 }] } } },
    quotaHistory: {}, creditsDaily: {}, settings: {},
    typeOverrides: {}, scopes: {}, quotaPicks: {}, perUnitDefaults: {},
    ...extra,
  };
}
const rowOf = (data) => data.rows[0];
const modelOf = (data, id) => rowOf(data).models.find((m) => m.id === id);

// 1) 四个预设与自定义小时数都是循环重置，过期后顺延到下一轮。
const five = createExpiryOverride("5h", "", NOW);
assert.equal(five.at, NOW + 5 * HOUR);
const day = createExpiryOverride("day", "", NOW);
assert.equal(day.at, NOW + DAY);
const week = createExpiryOverride("week", "", NOW);
assert.equal(week.at, NOW + 7 * DAY);
const month = createExpiryOverride("month", "", NOW);
assert.equal(month.at, expiryAddMonths(NOW, 1));
assert.equal(resolveExpiryOverride(day, NOW + 2 * DAY).at, NOW + 3 * DAY, "每天按周期顺延到下一次");
const custom = createExpiryOverride("custom", 2.5, NOW);
assert.equal(custom.at, NOW + 2.5 * HOUR);
assert.equal(custom.hours, 2.5);
const rolled = resolveExpiryOverride(custom, NOW + 90 * HOUR);
assert.ok(rolled.at > NOW + 90 * HOUR && rolled.at <= NOW + 92.5 * HOUR, "自定义小时数按周期顺延");
assert.equal(createExpiryOverride("custom", 0, NOW), null);
assert.equal(createExpiryOverride("custom", 876001, NOW), null);
assert.equal(createExpiryOverride("nope", 1, NOW), null);
assert.deepEqual(normalizeExpiryOverrides({ k: { unit: "day", at: NOW + DAY, extra: 1 }, bad: { unit: "x", at: NOW } }), { k: { unit: "day", at: NOW + DAY } });
assert.deepEqual(normalizeExpiryOverrides({ old: { unit: "custom", days: 2, at: NOW + 2 * DAY } }), { old: { unit: "custom", hours: 48, at: NOW + 2 * DAY } });

// 2) 账号级设置：账号行和下面所有模型都使用同一到期时间；额度取当前余额。
{
  const at = NOW + 3 * DAY;
  const data = collect(ctx({ expiryOverrides: { "p|a|@account": { unit: "day", at } } }));
  const row = rowOf(data), m = modelOf(data, "m");
  assert.equal(row.expiringAt, at);
  assert.equal(row.expiringLeft, row.totalLeft);
  assert.equal(m.expiringAt, at);
  assert.equal(m.expiringLeft, m.quotaLeft);
  assert.equal(m.expiryOverride.unit, "day");
  assert.equal(m.expiryOverride.inherited, true);
  assert.deepEqual(m.expiryAuto, { left: null, at: null, events: [] });
}

// 3) 模型级覆盖优先于账号级；同一行其它模型继续继承账号。
{
  const accountAt = NOW + 2 * DAY, modelAt = NOW + 5 * DAY;
  const data = collect(ctx({ expiryOverrides: {
    "p|a|@account": { unit: "day", at: accountAt },
    "p|a|m": { unit: "week", at: modelAt },
  } }));
  assert.equal(modelOf(data, "m").expiringAt, modelAt);
  assert.equal(modelOf(data, "m").expiryOverride.inherited, false);
  assert.equal(modelOf(data, "n").expiringAt, accountAt);
  assert.equal(modelOf(data, "n").expiryOverride.inherited, true);
}

// 4) 限时额度沿用额度自己的到期时间，手动设置不覆盖。
{
  const at = NOW + 4 * DAY;
  const entry = { quota: { windows: [
    { name: "Credits", balance: 1000, limit: 2000 },
    { name: "限时包", balance: 50, limit: 50, runsOutAt: new Date(at).toISOString() },
  ] } };
  const data = collect(ctx({ quota: { "p/a": entry }, scopes: { "p|a|m": { scope: "timed" } }, expiryOverrides: { "p|a|m": { unit: "day", at: NOW + DAY } } }));
  const m = modelOf(data, "m");
  assert.equal(m.expiryOverride, null);
  assert.equal(m.expiringAt, at, "限时额度保留自己的到期时间");
}

// 5) 专属额度：手动到期时间配当前选择的专属额度余额。
{
  const at = NOW + 6 * DAY;
  const entry = { quota: { windows: [
    { name: "Credits", balance: 100, limit: 200 },
    { name: "专属包", balance: 7, limit: 7, models: ["m"], resetsAt: NOW + 30 * DAY },
  ] }, spans: [{ notModels: ["m"] }, { models: ["m"] }] };
  const data = collect(ctx({ quota: { "p/a": entry }, scopes: { "p|a|m": { scope: "limited" } }, expiryOverrides: { "p|a|m": { unit: "custom", hours: 24, at } } }));
  const m = modelOf(data, "m");
  assert.equal(m.expiringLeft, 7);
  assert.equal(m.expiringAt, at);
  assert.equal(m.expiryOverride.unit, "custom");
}

console.log("expiry overrides: presets, rolling periods, custom, account inheritance, model precedence, timed skip and limited amount PASS");
