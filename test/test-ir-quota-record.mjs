// IR 自动记录额度：独立快照状态、区间唯一归因、异常值剔除与保留月数裁剪。
import assert from "node:assert/strict";
import { emptyIrQuotaRecord, recordIrQuotaSnapshot, learnIrQuotaSamples, learnIrQuotaIntervals, pruneIrQuotaRecord } from "../lib/ir-quota-record.mjs";

const t = Date.parse("2026-12-19T12:00:00Z");
const usage = (reqs, tokens, last = t) => ({ reqs, in: tokens, out: 0, cr: 0, cw: 0, last });
const snapshot = (at, balance, requests, extra = {}) => ({ provider: "p", account: "a", window: "Total", pool: "w0", unit: "积分", at, usageAt: at, balance, total: 100, epoch: "e", requests, ...extra });

const state = emptyIrQuotaRecord();
assert.equal(recordIrQuotaSnapshot(state, snapshot(t, 100, { B: usage(0, 0) })), true);
assert.equal(recordIrQuotaSnapshot(state, snapshot(t + 1000, 90, { B: usage(1, 100, t + 1000) })), true);
const samples = learnIrQuotaSamples(state);
assert.equal(samples.length, 1);
assert.deepEqual(Object.keys(samples[0]).sort(), ["account", "at", "credits", "model", "pool", "provider", "source", "tokens", "unit", "window"]);
assert.deepEqual(samples[0], { provider: "p", account: "a", window: "Total", unit: "积分", pool: "w0", model: "B", tokens: 100, credits: 10, at: t + 1000, source: "ir-record" });
assert.deepEqual(learnIrQuotaIntervals(state), samples);

// 同一额度区间里两个模型都有消耗时无法唯一归属，直接跳过。
const mixed = emptyIrQuotaRecord();
recordIrQuotaSnapshot(mixed, snapshot(t, 100, { A: usage(0, 0), B: usage(0, 0) }));
recordIrQuotaSnapshot(mixed, snapshot(t + 1000, 90, { A: usage(1, 100, t + 1000), B: usage(1, 300, t + 1000) }));
assert.equal(learnIrQuotaSamples(mixed).length, 0);

// 沿用 quota-learning 的异常值剔除：5 个区间中离群的第 5 个被剔除，保留 3 个。
const outliers = emptyIrQuotaRecord();
for (let i = 0; i < 5; i++) recordIrQuotaSnapshot(outliers, snapshot(t + i * 1000, 100 - i, { B: usage(i, i === 4 ? 10000 : i * 100, t + i * 1000) }));
const kept = learnIrQuotaSamples(outliers);
assert.equal(kept.length, 3);
assert.ok(kept.every((s) => s.source === "ir-record"));

// 保留月数（默认 3 个月，30 天/月）按 at 原地裁剪；旧快照删掉后不能再跨裁剪边界学习。
const now = Date.parse("2026-12-20T00:00:00Z");
const pruned = emptyIrQuotaRecord();
pruned.snapshots.push({ at: now - 100 * 86400000, identity: "old" }, { at: now - 60 * 86400000, identity: "keep" }, { at: now - 1000, identity: "new" });
assert.equal(pruneIrQuotaRecord(pruned, 3, now), 1);
assert.deepEqual(pruned.snapshots.map((s) => s.identity), ["keep", "new"]);
assert.equal(pruneIrQuotaRecord(pruned, 3, now), 0);
assert.equal(pruneIrQuotaRecord(pruned, undefined, now), 0);
const bridge = emptyIrQuotaRecord();
recordIrQuotaSnapshot(bridge, snapshot(now - 100 * 86400000, 100, { B: usage(0, 0, now - 100 * 86400000) }, { usageAt: now - 100 * 86400000 }));
recordIrQuotaSnapshot(bridge, snapshot(now - 1000, 90, { B: usage(1, 100, now - 1000) }, { usageAt: now - 1000 }));
assert.equal(pruneIrQuotaRecord(bridge, 3, now), 1);
assert.equal(learnIrQuotaSamples(bridge).length, 0);

console.log("IR quota record unique attribution, outlier and retention PASS");
