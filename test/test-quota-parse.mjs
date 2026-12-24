import test from "node:test";
import assert from "node:assert/strict";
import { parseQuotaWindow } from "../lib/quota-parse.mjs";

// All cases are pinned to the audited supplier reading time.  The reader's
// timezone must not change the expected +08:00 calendar dates below.
const READ_AT = "2026-12-03T19:36:09+08:00";
const NOW = Date.parse(READ_AT);
const parse = (w, options = {}) => parseQuotaWindow(w, { nowMs: NOW, readAt: READ_AT, ...options });
const at = (s) => Date.parse(s);
const near = (got, want) => assert.ok(Math.abs(got - want) < 1e-6, `${got} != ${want}`);

function expiry(w, options) {
  const parsed = parse(w, options);
  const event = parsed.events.find((e) => e.kind === "expiry");
  assert.ok(event, "expected an expiry event");
  return { parsed, event };
}

test("structured runsOut overrides hovered left: Raccoon is 86, not 686", () => {
  const { parsed, event } = expiry({
    name: "Daily pool", display: "814 / 1500", amount: 814, limit: 1500, unit: "credits",
    runsOut: 86, runsOutAt: "2026-12-05T00:59:00+08:00",
  });
  near(event.amount, 86);
  assert.equal(event.amountBasis, "remaining");
  assert.equal(event.source, "structured");
  assert.equal(event.sourceField, "runsOutAt");
  assert.equal(parsed.expiryAmount, 86);
  assert.equal(parsed.expiryRemaining, true);
  near(parsed.left, 686);
  near(parsed.used, 814);
});

test("OfficeAce-style structured expiry is not replaced by the 4550 total", () => {
  const { parsed, event } = expiry({
    name: "总积分", display: "50 / 4550", amount: 4500, limit: 4550, unit: "积分",
    runsOut: 50, runsOutAt: "2026-12-06T15:59:59+08:00",
  });
  near(event.amount, 50);
  near(parsed.left, 50);
  near(parsed.used, 4500);
});

test("WorkBuddy keeps the earlier runsOutAt separate from the later reset", () => {
  const parsed = parse({
    name: "Total credits", display: "1624.9 / 3500", amount: 1624.89999938,
    limit: 3500, unit: "credits", outlasts: 300,
    runsOut: 75.10000062, runsOutAt: "2026-12-19T16:01:31+08:00",
    resetsAt: "2026-12-31T15:59:59+08:00",
  });
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].kind, "expiry");
  near(parsed.events[0].amount, 75.10000062);
  assert.equal(parsed.at, at("2026-12-19T16:01:31+08:00"));
  assert.equal(parsed.events[1].kind, "reset");
  near(parsed.events[1].amount, 1875.10000062);
});

test("structured runsOut is not clamped to a zero hovered remainder", () => {
  const { parsed, event } = expiry({
    name: "Credits", display: "100 / 100 · 0% left", amount: 100, limit: 100,
    runsOut: 100, runsOutAt: "2026-12-20T00:00:00+08:00",
  });
  near(parsed.left, 0);
  near(event.amount, 100);
});

test("tooltip explicit amount overrides panel amount and preserves raw substrings", () => {
  const { parsed, event } = expiry({
    name: "Daily pool", display: "814 / 1500 · 54.3% used", amount: 814, limit: 1500, unit: "credits",
    title: "814 / 1500 · 54.3% used\n86 credits expire Dec 5 00:59",
  });
  near(event.amount, 86);
  assert.equal(event.amountBasis, "remaining");
  assert.equal(event.source, "tooltip");
  assert.equal(event.amountRaw, "86");
  assert.equal(event.timeRaw, "Dec 5 00:59");
  assert.equal(event.raw, "86 credits expire Dec 5 00:59");
  assert.equal(parsed.labelRaw, event.raw);
  assert.equal(parsed.amountRaw, "86");
  assert.equal(parsed.timeRaw, "Dec 5 00:59");
  assert.equal(event.at, at("2026-12-05T00:59:00+08:00"));
});

test("tooltip without an amount falls back to hovered remaining", () => {
  const { event } = expiry({
    name: "Daily pool", display: "814 / 1500", amount: 814, limit: 1500, unit: "credits",
    tooltip: "Expires Dec 5 00:59",
  });
  near(event.amount, 686);
  assert.equal(event.amountBasis, "remaining");
});

test("tooltip amount wins when panel has a different explicit expiry amount", () => {
  const { event } = expiry({
    name: "Credits", display: "86 credits expire Dec 5 00:59", limit: 1000, amount: 0,
    tooltip: "100 credits expire Dec 5 00:59",
  });
  near(event.amount, 100);
  assert.equal(event.source, "tooltip");
});

test("consumed tooltip amount converts to remainder only with a known total", () => {
  const { parsed, event } = expiry({
    name: "Credits", display: "400 / 500", amount: 400, limit: 500,
    tooltip: "400 credits used; 100 credits expire tomorrow 00:00",
  });
  near(parsed.left, 100);
  // The second clause is explicit and wins over deriving 500-400 again.
  near(event.amount, 100);
  assert.equal(event.amountBasis, "remaining");

  const derived = expiry({
    name: "Credits", display: "100 / 500", amount: 100, limit: 500,
    tooltip: "400 credits used; expires tomorrow 00:00",
  }).event;
  near(derived.amount, 100);
  assert.equal(derived.amountBasis, "remaining");

  const unknown = expiry({
    name: "Credits", display: "400 credits used", tooltip: "expires tomorrow 00:00",
  }).event;
  assert.equal(unknown.amount, null);
  assert.equal(unknown.amountBasis, "consumed");
});

test("used and remaining ratio wording are distinguished", () => {
  const used = parse({ display: "400 / 500 credits · 80% used", amount: 400, limit: 500 });
  near(used.left, 100);
  near(used.used, 400);
  near(used.total, 500);

  const left = parse({ display: "剩 100 / 500 积分 · 80% used", amount: 400, limit: 500 });
  near(left.left, 100);
  near(left.used, 400);
  near(left.total, 500);

  const reverse = parse({ display: "剩 100 / 500 积分 · 20% used", amount: 400, limit: 500 });
  near(reverse.left, 100);
  near(reverse.used, 400);
});

test("panel unmarked amount is declared; marked remaining remains remaining", () => {
  const declared = expiry({ display: "300积分将于23:59过期", limit: 500, amount: 100 });
  near(declared.event.amount, 300);
  assert.equal(declared.event.amountBasis, "declared");
  assert.equal(declared.parsed.expiryRemaining, false);
  assert.equal(declared.event.at, at("2026-12-03T23:59:00+08:00"));

  const remaining = expiry({ display: "剩余300积分将于23:59过期", limit: 500, amount: 200 });
  near(remaining.event.amount, 300);
  assert.equal(remaining.event.amountBasis, "remaining");
  assert.equal(remaining.parsed.expiryRemaining, true);

  const hoveredEcho = expiry({ display: "剩余300积分将于23:59过期", limit: 500, amount: 200 }).event;
  near(hoveredEcho.amount, 300);
});

test("tooltip expiry wording defaults to remaining even without left/remaining", () => {
  const { event } = expiry({ name: "加量包", unit: "Credit", title: "73.83 Credit expire Dec 5 00:39" });
  near(event.amount, 73.83);
  assert.equal(event.amountBasis, "remaining");
});

test("expiry and reset keywords do not steal a total from another clause", () => {
  const { event } = expiry({
    name: "Daily pool", display: "814 / 1,500 credits · 54.3% used", amount: 814, limit: 1500,
    title: "814 / 1,500 credits · 54.3% used\n86 credits expire Dec 5 00:59",
  });
  near(event.amount, 86);
});

test("Chinese date clause does not steal the 3600 total", () => {
  const { event } = expiry({
    name: "积分余额", display: "3,593 / 3,600 · 3,593 将于 2026年12月12日 到期",
    amount: 7, limit: 3600, unit: "积分",
  });
  near(event.amount, 3593);
  assert.equal(event.amountBasis, "remaining");
  assert.equal(event.atPrecision, "day");
  assert.equal(event.timeRaw, "2026年12月12日");
  assert.equal(event.at, at("2026-12-12T23:59:59.999+08:00"));
});

test("MClaw reset uses 500,000 remaining, not the 6,500,000 total", () => {
  const parsed = parse({
    name: "MClaw tokens", unit: "tokens", amount: 6000000, limit: 6500000,
    display: "已用 6,000,000 / 6,500,000 tokens · 剩余 500,000 · 凭证至 12/6 · 重置于 12/9 19:33 · 最近 2026-11-20 23:07:22 外部应用-AI智能服务 -225,050tok（GLM-5.3 4.98×）",
  });
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].kind, "reset");
  near(parsed.events[0].amount, 500000);
  assert.equal(parsed.events[0].amountBasis, "remaining");
});

test("multi-line tiers never leak an amount from one line to another", () => {
  // Magpie's tiersText puts each tier's count/reset on the same line.  Counts
  // on a separate event-only line must not inherit the previous tier's count.
  const parsed = parse({
    name: "Gemini", display: "50 / 150 · 50 left", amount: 100, limit: 150,
    tooltip: [
      "Gemini Pro · 100 / 150 · 50 left · Resets Dec 5 00:59",
      "Gemini Flash · 20 / 30 · 10 left · Expires Dec 6 00:39",
    ].join("\n"),
  });
  assert.equal(parsed.events.length, 2);
  const reset = parsed.events.find((e) => e.kind === "reset");
  const exp = parsed.events.find((e) => e.kind === "expiry");
  near(reset.amount, 50);
  near(exp.amount, 10);
  assert.equal(exp.amountBasis, "remaining");
});

test("negation suppresses Chinese and English events", () => {
  for (const display of [
    "6,400 额度 · 长期保留，不会过期",
    "6,400 额度 · 不过期",
    "6,400 credits · never expires",
    "6,400 credits · no expiry",
  ]) {
    const parsed = parse({ name: "固定额度", display, balance: 6400 });
    assert.deepEqual(parsed.events, [], display);
    assert.equal(parsed.at, null);
    assert.equal(parsed.expiryAmount, null);
  }
});

test("quotas without a concrete time or date are omitted", () => {
  for (const display of [
    "0.15 / 2100.00 USD · 剩余 100.0%",
    "2小时后过期但没写金额",
    "剩 1,669 · 已领 21,500 · 过期 18,822（近期）",
    "18,822 积分近期过期",
  ]) {
    const parsed = parse({ display });
    // A duration is concrete, so only the duration case may produce an event.
    if (display.includes("2小时后")) {
      assert.equal(parsed.events.length, 1);
      assert.equal(parsed.events[0].at, NOW + 2 * 3_600_000);
      assert.equal(parsed.events[0].amount, null);
    } else {
      assert.deepEqual(parsed.events, [], display);
    }
  }
});

test("aside text without a date cannot attach itself to another window", () => {
  const parsed = parse({
    name: "活动积分", text: true, aside: true,
    display: "剩 1,669（2 个活动） · 已领 21,500 · 过期 18,822（近期）",
  });
  assert.deepEqual(parsed.events, []);
  assert.equal(parsed.expiryAmount, null);
});

test("space-grouped 1 000 and currency-prefixed $300 parse correctly", () => {
  const spaced = expiry({ display: "1 000 积分将于23:59过期" }).event;
  near(spaced.amount, 1000);
  assert.equal(spaced.amountBasis, "declared");

  const money = expiry({ display: "$300 expires tomorrow", unit: "USD" }).event;
  near(money.amount, 300);
  assert.equal(money.amountRaw, "$300");
  assert.equal(money.unit, "USD");
  assert.equal(money.at, at("2026-12-04T23:59:59.999+08:00"));
});

test("ISO, numeric, month-name, tomorrow, duration and time-only dates are supported", () => {
  const cases = [
    ["86 credits expire 2026-12-05 00:59", at("2026-12-05T00:59:00+08:00"), "minute"],
    ["86 credits expire 12/5 00:59", at("2026-12-05T00:59:00+08:00"), "minute"],
    ["86 credits expire 2026/12/5 00:59", at("2026-12-05T00:59:00+08:00"), "minute"],
    ["86 credits expire Dec 5 00:59", at("2026-12-05T00:59:00+08:00"), "minute"],
    ["86 credits expire tomorrow 02:30", at("2026-12-04T02:30:00+08:00"), "minute"],
    ["86 credits expire 明天 02:30", at("2026-12-04T02:30:00+08:00"), "minute"],
    ["86 credits expire 2小时后", NOW + 2 * 3_600_000, "minute"],
    ["86 credits expire 23:59", at("2026-12-03T23:59:00+08:00"), "minute"],
  ];
  for (const [tooltip, wantAt, precision] of cases) {
    const { event } = expiry({ display: "100 / 500", amount: 400, limit: 500, tooltip });
    assert.equal(event.at, wantAt, tooltip);
    assert.equal(event.atPrecision, precision, tooltip);
  }
});

test("time-only picks the next occurrence when today's clock has passed", () => {
  const { event } = expiry(
    { tooltip: "300 积分将于23:59过期" },
    { readAt: "2026-12-04T00:01:00+08:00", nowMs: at("2026-12-04T00:01:00+08:00") },
  );
  assert.equal(event.at, at("2026-12-04T23:59:00+08:00"));
});

test("今日/次日 reset uses 次日, and a check-in duration is not today's end", () => {
  const daily = parse({ display: "1,600 额度 · 今日有效，次日未用完清零", balance: 1600 });
  assert.equal(daily.events.length, 2);
  const exp = daily.events.find((e) => e.kind === "expiry");
  const reset = daily.events.find((e) => e.kind === "reset");
  assert.equal(exp.at, at("2026-12-03T23:59:59.999+08:00"));
  assert.equal(reset.at, at("2026-12-04T00:00:00+08:00"));

  const checkin = parse({ name: "每日签到", display: "今天已领，13 小时 29 分钟后可再领" });
  assert.equal(checkin.events.length, 1);
  assert.equal(checkin.events[0].kind, "reset");
  assert.equal(checkin.events[0].at, NOW + 13 * 3_600_000 + 29 * 60_000);
});

test("past events are omitted and invalid calendar dates are omitted", () => {
  assert.deepEqual(parse({ tooltip: "86 credits expired Dec 1 00:00", runsOutAt: "2026-12-01T00:00:00+08:00", runsOut: 86 }).events, []);
  assert.deepEqual(parse({ tooltip: "86 credits expire 2026-02-30 00:00" }).events, []);
});

test("resetsAt and resetSecs use hovered remaining when tooltip has no amount", () => {
  const resetAt = parse({ display: "400 / 500", amount: 400, limit: 500, resetsAt: "2026-12-10T00:00:00+08:00" });
  assert.equal(resetAt.events.length, 1);
  near(resetAt.events[0].amount, 100);
  assert.equal(resetAt.events[0].source, "structured");
  assert.equal(resetAt.events[0].sourceField, "resetsAt");

  const resetSecs = parse({ display: "剩 100 / 500", amount: 400, limit: 500, resetSecs: 3600 });
  assert.equal(resetSecs.events.length, 1);
  near(resetSecs.events[0].amount, 100);
  assert.equal(resetSecs.events[0].at, NOW + 3_600_000);
});

test("duration-only text is not mistaken for a money amount", () => {
  const parsed = parse({ display: "2小时后过期", limit: 100, amount: 0, unit: "积分" });
  assert.equal(parsed.events.length, 1);
  near(parsed.events[0].amount, 100);
  assert.equal(parsed.events[0].amountBasis, "remaining");
});

test("all tooltip aliases work and duplicate identical tooltip fields are ignored", () => {
  const fields = ["title", "tooltip", "tip", "description", "aside"];
  for (const field of fields) {
    const parsed = parse({ display: "100 / 500", amount: 400, limit: 500, [field]: "Expires Dec 5 00:39" });
    assert.equal(parsed.events.length, 1, field);
    assert.equal(parsed.events[0].sourceField, field);
  }
  const duplicate = parse({ display: "100 / 500", title: "Expires Dec 5 00:39", tooltip: "Expires Dec 5 00:39" });
  assert.equal(duplicate.events.length, 1);
});

test("kind, sourceIndex and supplier raw display are retained", () => {
  const parsed = parse({ name: "5 小时额度", display: "100 / 200", amount: 100, limit: 200, resetSecs: 18000 }, { index: 7 });
  assert.equal(parsed.kind, "5h");
  assert.equal(parsed.sourceIndex, 7);
  assert.equal(parsed.display, "100 / 200");
  assert.equal(parsed.labelRaw, parsed.events[0].raw || parsed.display);
});

test("input is not mutated and absent fields stay null", () => {
  const input = Object.freeze({ name: "Credits", display: "100 / 500", amount: 400, limit: 500 });
  const parsed = parse(input);
  assert.deepEqual(input, { name: "Credits", display: "100 / 500", amount: 400, limit: 500 });
  assert.equal(parsed.expirySource, null);
  assert.equal(parsed.expiryBasis, null);
  assert.equal(parsed.timeRaw, null);
  assert.equal(parsed.events.length, 0);
});

test("informational text rows are not synthetic credit windows", () => {
  const informational = [
    { name: "限速", text: true, display: "50 RPM · 2,000,000 TPM" },
    { name: "速率限制", text: true, aside: true, display: "10 次/分钟（每 Key） · 2 并发请求" },
    { name: "每日签到", text: true, aside: true, display: "今日已签 ✓ +200" },
    { name: "签到 · 连签 1 天", text: true, aside: true, display: "今日已签 · 累计 4,500 额度" },
    { name: "签到加成", text: true, aside: true, display: "今日签到 +50,000,000 tokens" },
    { name: "今日用量", text: true, aside: true, display: "今天用掉 4,664,162 tokens" },
    { name: "每日额度", text: true, display: "平台未发放（基础用户自 2026-11-11 起无每日赠送额度）" },
    { name: "套餐", text: true, display: "体验版 · 至 2026年12月13日" },
    { name: "邀请链接", text: true, aside: true, display: "https://example.test/invite/?code=ABC" },
    { name: "今日任务", text: true, aside: true, display: "2/9 已领取 · 待做：daily_comment" },
  ];
  for (const row of informational) assert.equal(parse(row), null, `${row.name}: ${row.display}`);
});

test("real aside text quantities remain parseable", () => {
  const cases = [
    ["99.93 积分", 99.93],
    ["5000 credits", 5000],
    ["0 credits", 0],
    ["2,000 积分/日", 2000],
    ["0.00 credit", 0],
    ["剩 1,669（2 个活动） · 已领 21,500 · 过期 18,822（近期）", 1669],
    ["剩 1,500（每日签到奖励） · 已领 46,000 · 过期 44,297（近期）", 1500],
  ];
  for (const [display, left] of cases) {
    const parsed = parse({ name: "活动积分", text: true, aside: true, display });
    assert.ok(parsed, display);
    near(parsed.left, left);
    near(parsed.total, left);
  }
  const activity = parse({
    name: "活动积分", text: true, aside: true,
    display: "剩 1,669（2 个活动） · 已领 21,500 · 过期 18,822（近期）",
  });
  assert.deepEqual(activity.events, []);
});

test("tooltip scalar quantity supplies a remaining event amount", () => {
  const scalarOnly = parse({ name: "Credits", tooltip: "8,000 额度" });
  near(scalarOnly.left, 8000);
  assert.equal(scalarOnly.events.length, 0);

  const { parsed, event } = expiry({
    name: "登录赠送积分", display: "剩 7,421 / 8,000 积分", amount: 579, limit: 8000, unit: "积分",
    tooltip: "8,000 额度 · expires Dec 5 00:00",
  });
  near(event.amount, 8000);
  assert.equal(event.amountBasis, "remaining");
  assert.equal(event.amountRaw, "8,000");
  near(parsed.left, 7421);
});

test("multiple textual expiries survive a different structured runsOutAt", () => {
  const parsed = parse({
    name: "Packages", display: "100 / 1000", amount: 900, limit: 1000, unit: "credits",
    tooltip: "100 credits expire Dec 5 00:59\n200 credits expire Dec 10 00:39",
    runsOut: 50, runsOutAt: "2026-12-06T00:00:00+08:00",
  });
  const expiries = parsed.events.filter((e) => e.kind === "expiry");
  assert.equal(expiries.length, 3);
  assert.deepEqual(expiries.map((e) => e.amount), [100, 50, 200]);
  assert.deepEqual(expiries.map((e) => e.source), ["tooltip", "structured", "tooltip"]);
  assert.equal(parsed.expiryAmount, 100);
  assert.equal(parsed.expirySource, "tooltip");
  assert.ok(expiries[1].raw.includes("50 credits"));
  assert.ok(expiries[1].raw.includes("2026-12-06T00:00:00+08:00"));
});

test("same-day textual expiry for another amount is retained", () => {
  const parsed = parse({
    name: "Packages", display: "100 / 1000", amount: 900, limit: 1000, unit: "credits",
    tooltip: "100 credits expire Dec 5 00:59",
    runsOut: 50, runsOutAt: "2026-12-05T01:00:00+08:00",
  });
  const expiries = parsed.events.filter((e) => e.kind === "expiry");
  assert.equal(expiries.length, 2);
  assert.deepEqual(expiries.map((e) => e.amount), [100, 50]);
});

test("structured events synthesize supplier wording and preserve exact raws", () => {
  const parsed = parse({
    name: "Daily pool", display: "814 / 1500", amount: 814, limit: 1500, unit: "credits",
    runsOut: 86, runsOutAt: "2026-12-05T00:59:00+08:00",
    resetsAt: "2026-12-04T00:00:00+08:00",
  });
  const exp = parsed.events.find((e) => e.kind === "expiry");
  const reset = parsed.events.find((e) => e.kind === "reset");
  assert.match(exp.raw, /^86 credits expire 2026-12-05T00:59:00\+08:00$/);
  assert.equal(exp.amountRaw, "86");
  assert.equal(exp.timeRaw, "2026-12-05T00:59:00+08:00");
  assert.match(reset.raw, /^Daily pool resets 2026-12-04T00:00:00\+08:00$/);
  assert.equal(reset.amountRaw, "686");
});

test("earliest reset owns label fields while expiry fields stay on expiry", () => {
  const parsed = parse({
    name: "Credits", display: "400 / 500", amount: 400, limit: 500, unit: "credits",
    runsOut: 100, runsOutAt: "2026-12-05T00:59:00+08:00",
    resetsAt: "2026-12-04T00:00:00+08:00",
  });
  assert.equal(parsed.events[0].kind, "reset");
  assert.equal(parsed.at, at("2026-12-04T00:00:00+08:00"));
  assert.equal(parsed.labelRaw, parsed.events[0].raw);
  assert.equal(parsed.amountRaw, parsed.events[0].amountRaw);
  assert.equal(parsed.timeRaw, parsed.events[0].timeRaw);
  assert.equal(parsed.expiryAmount, 100);
  assert.equal(parsed.expirySource, "structured");
  assert.equal(parsed.expiryBasis, "remaining");
});

test("date-only panel wording is replaced by a matching structured expiry", () => {
  const parsed = parse({
    name: "积分余额", display: "3,593 / 3,600 · 3,593 将于 2026年12月12日 到期",
    amount: 7, limit: 3600, unit: "积分", runsOut: 3593,
    runsOutAt: "2026-12-12T18:00:53+08:00",
  });
  const expiries = parsed.events.filter((e) => e.kind === "expiry");
  assert.equal(expiries.length, 1);
  assert.equal(expiries[0].source, "structured");
  assert.equal(expiries[0].amountRaw, "3,593");
  assert.equal(expiries[0].timeRaw, "2026年12月12日");
  assert.equal(expiries[0].raw, "3,593 将于 2026年12月12日 到期");
});

test("ambiguous informational names need real quota evidence", () => {
  for (const row of [
    { name: "免费模型", text: true, display: "这次没读到活动状态（上游慢），稍后刷新再看" },
    { name: "令牌用量", text: true, display: "上游状态未知" },
    { name: "套餐", text: true, display: "体验版" },
  ]) assert.equal(parse(row), null, row.name);
  const actual = parse({ name: "令牌用量", text: true, display: "10,000,000 可用 / 共 10,000,000", unit: "tokens" });
  assert.ok(actual);
  near(actual.left, 10000000);
});
