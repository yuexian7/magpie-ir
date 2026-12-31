import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fpBankAutoPlan, FP_BANK_TTL_MS, FP_BANK_AUTO_RETRY_MS } from "../lib/fp-bank-schedule.mjs";

const now = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
assert.equal(FP_BANK_TTL_MS, 7 * DAY);
assert.equal(FP_BANK_AUTO_RETRY_MS, 6 * HOUR);

// 手动按钮永远优先，并且旧的手动 token 不重跑。
assert.deepEqual(fpBankAutoPlan({ state: { lastFpBankToken: 100 }, manualToken: 200, now }), { token: 200, automatic: false });
assert.equal(fpBankAutoPlan({ state: { lastFpBankToken: 200, fpBank: { builtAt: "x", at: now } }, manualToken: 150, now }), null);

// 从未下载过 → 自动下载一次。
assert.deepEqual(fpBankAutoPlan({ state: {}, now }), { token: now, automatic: true });

// 7 天内不重复自动更新。
assert.equal(fpBankAutoPlan({ state: { lastFpBankToken: 100, fpBank: { builtAt: "x", at: now - DAY } }, now }), null);

// 满 7 天 → 自动更新。
assert.deepEqual(fpBankAutoPlan({ state: { lastFpBankToken: 100, fpBank: { builtAt: "x", at: now - 7 * DAY } }, now }), { token: now, automatic: true });

// 自动更新失败后 6 小时内不重试，过了 6 小时再试。
const stale = { builtAt: "x", at: now - 8 * DAY };
assert.equal(fpBankAutoPlan({ state: { lastFpBankToken: 100, fpBankAutoAt: now - HOUR, fpBank: stale }, now }), null);
assert.deepEqual(fpBankAutoPlan({ state: { lastFpBankToken: 100, fpBankAutoAt: now - 6 * HOUR, fpBank: stale }, now }), { token: now, automatic: true });

// 上一个自动 token 被宿主重启打断：沿用同一 token 续跑，才能计入 FP_BANK_TRIES。
assert.deepEqual(fpBankAutoPlan({ state: { lastFpBankToken: 100, fpBankAutoToken: 555, fpBankAutoAt: now - HOUR, fpBank: stale }, now }), { token: 555, automatic: true });

const host = readFileSync("host.js", "utf8");
assert.ok(host.includes("fpBankAutoPlan") && host.includes("FP_BANK_TTL"), "宿主使用共享的 7 天调度");
assert.ok(host.includes("s.fpBankAutoAt = now") && host.includes("s.fpBankAutoToken = token"), "宿主记录自动尝试时间与续跑 token");
assert.ok(host.includes("fpBankAutoPlan({ state: st, manualToken"), "manageFpBank 手动优先、自动到期");
console.log("fingerprint bank auto schedule: 7-day TTL, manual priority, resume token, 6h backoff PASS");