import assert from "node:assert/strict";
import { collect, emptyIndex } from "../lib/endurance.mjs";
import { createExpiryOverride, resolveExpiryOverride, normalizeExpiryOverrides, expiryAddMonths } from "../lib/expiry-overrides.mjs";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const DAY = 86400000, HOUR = 3600000;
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

// 1) 设定时间过期：到绝对时间就算到期；过期后解析为 null，规范化会清掉。
const oneShot = createExpiryOverride("at", NOW + 3 * HOUR, NOW);
assert.deepEqual(oneShot, { unit: "at", at: NOW + 3 * HOUR });
assert.deepEqual(resolveExpiryOverride(oneShot, NOW + HOUR), oneShot);
assert.equal(resolveExpiryOverride(oneShot, NOW + 3 * HOUR), null, "到点即过期");
assert.equal(resolveExpiryOverride(oneShot, NOW + 4 * HOUR), null, "过期后清除，不滚动");
assert.equal(createExpiryOverride("at", NOW, NOW), null);
assert.deepEqual(normalizeExpiryOverrides({ old: oneShot }, NOW + 4 * HOUR), {});
assert.deepEqual(normalizeExpiryOverrides({ live: oneShot }, NOW + HOUR), { live: oneShot });

// 2) 固定时间重置：到下一个自然周期起点，不是保存后固定小时数。
const localMs = (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();
const tueNoon = localMs(2026, 12, 15, 12); // 2026-12-15 周二
try { assert.equal(new Date(tueNoon).getDay(), 2); } catch { throw new Error('test fixture must be Tuesday'); }
const day = createExpiryOverride("day", null, tueNoon);
assert.equal(day.at, localMs(2026, 12, 16), "每天 → 次日 00:00");
assert.equal(createExpiryOverride("week", null, tueNoon).at, localMs(2026, 12, 21), "每周 → 下周一 00:00");
assert.equal(createExpiryOverride("month", null, tueNoon).at, localMs(2027, 1, 1), "每月 → 下月 1 日 00:00");
assert.equal(resolveExpiryOverride(day, localMs(2026, 12, 16, 0)).at, localMs(2026, 12, 17, 0), "刚好在边界时进入下一天");
const oldWeek = { unit: "week", at: localMs(2026, 12, 19, 20) };
assert.equal(resolveExpiryOverride(oldWeek, tueNoon).at, localMs(2026, 12, 21), "旧任意时刻也归到下一个自然周界");
assert.equal(resolveExpiryOverride({ unit: "month", at: tueNoon }, localMs(2027, 1, 1, 0)).at, localMs(2027, 2, 1), "月边界继续滚动");

// 3) 设定时间重置：首次锚点必须晚于现在且不超过当前+小时数；之后每 N 小时滚动。
const reset = createExpiryOverride("reset", { hours: 24, at: NOW + 2 * HOUR }, NOW);
assert.deepEqual(reset, { unit: "reset", hours: 24, at: NOW + 2 * HOUR });
assert.equal(resolveExpiryOverride(reset, NOW + HOUR).at, NOW + 2 * HOUR, "到锚点就算过期重置");
assert.equal(resolveExpiryOverride(reset, NOW + 2 * HOUR).at, NOW + 26 * HOUR, "到点后的下一次是明天同一时刻");
assert.equal(resolveExpiryOverride(reset, NOW + 30 * HOUR).at, NOW + 50 * HOUR);
assert.equal(createExpiryOverride("reset", { hours: 24, at: NOW + 25 * HOUR }, NOW), null, "下次重置不能超过输入小时");
assert.equal(createExpiryOverride("reset", { hours: 24, at: NOW }, NOW), null);
assert.equal(createExpiryOverride("reset", { hours: 0, at: NOW + HOUR }, NOW), null);
assert.equal(createExpiryOverride("reset", { hours: 876001, at: NOW + HOUR }, NOW), null);

// 4) 旧数据兼容：旧 5h/自定义小时折算为 reset 锚点；旧自定义天数 ×24；未知项丢弃。
assert.deepEqual(normalizeExpiryOverrides({ k: { unit: "5h", at: NOW + HOUR } }, NOW), { k: { unit: "reset", hours: 5, at: NOW + HOUR } });
assert.deepEqual(normalizeExpiryOverrides({ k: { unit: "custom", days: 2, at: NOW + 2 * DAY } }, NOW), { k: { unit: "reset", hours: 48, at: NOW + 2 * DAY } });
assert.deepEqual(normalizeExpiryOverrides({ k: { unit: "day", at: NOW + DAY, extra: 1 }, bad: { unit: "x", at: NOW } }, NOW), { k: { unit: "day", at: NOW + DAY } });

// 5) 账号级设置：账号行和下面所有模型都使用同一到期时间；额度取当前余额。
{
  const at = NOW + 3 * DAY;
  const data = collect(ctx({ expiryOverrides: { "p|a|@account": { unit: "at", at } } }));
  const row = rowOf(data), m = modelOf(data, "m");
  assert.equal(row.expiringAt, at);
  assert.equal(row.expiringLeft, row.totalLeft);
  assert.equal(m.expiringAt, at);
  assert.equal(m.expiringLeft, m.quotaLeft);
  assert.equal(m.expiryOverride.unit, "at");
  assert.equal(m.expiryOverride.inherited, true);
  assert.deepEqual(m.expiryAuto, { left: null, at: null, events: [] });
}

// 6) 模型级覆盖优先于账号级；同一行其它模型继续继承账号。
{
  const accountAt = NOW + 2 * DAY, modelAt = NOW + 5 * DAY;
  const data = collect(ctx({ expiryOverrides: {
    "p|a|@account": { unit: "reset", hours: 24, at: accountAt },
    "p|a|m": { unit: "reset", hours: 24, at: modelAt },
  } }));
  assert.equal(modelOf(data, "m").expiringAt, modelAt);
  assert.equal(modelOf(data, "m").expiryOverride.inherited, false);
  assert.equal(modelOf(data, "n").expiringAt, accountAt);
  assert.equal(modelOf(data, "n").expiryOverride.inherited, true);
}

// 7) 限时额度沿用额度自己的到期时间，手动设置不覆盖。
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

// 8) 专属额度：设定时间重置配当前选择的专属额度余额。
{
  const at = NOW + 6 * DAY;
  const entry = { quota: { windows: [
    { name: "Credits", balance: 100, limit: 200 },
    { name: "专属包", balance: 7, limit: 7, models: ["m"], resetsAt: NOW + 30 * DAY },
  ] }, spans: [{ notModels: ["m"] }, { models: ["m"] }] };
  const data = collect(ctx({ quota: { "p/a": entry }, scopes: { "p|a|m": { scope: "limited" } }, expiryOverrides: { "p|a|m": { unit: "reset", hours: 24, at } } }));
  const m = modelOf(data, "m");
  assert.equal(m.expiringLeft, 7);
  assert.equal(m.expiringAt, at);
  assert.equal(m.expiryOverride.unit, "reset");
}

console.log("expiry overrides: one-shot expiry, fixed day/week/month, anchored hour reset, legacy migration, account/model precedence, timed skip PASS");
