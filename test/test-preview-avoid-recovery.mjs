import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentProviderAvoidInfo } from "../lib/usage-avoid.mjs";
import { make } from "../routing-core.mjs";

const MIN = 60_000;
const NOW = Date.parse("2026-12-24T05:00:00.000Z");
const dir = await mkdtemp(join(tmpdir(), "ir-preview-avoid-ttl-"));
const file = join(dir, "usage.jsonl");
const line = (ageMin, provider, model, status) => JSON.stringify({ t: new Date(NOW - ageMin * MIN).toISOString(), provider, model, status }) + String.fromCharCode(10);
const write = rows => writeFile(file, rows.join(""));
try {
  // Hard rejection: one failure suffices. Repeated reads must not renew it.
  await write([line(6, "hard", "m", 403)]);
  const first = await recentProviderAvoidInfo(file, NOW);
  assert.equal(first["hard|m"].until, NOW + 54 * MIN, "expiry is event timestamp plus TTL, not refresh timestamp");
  assert.equal((await recentProviderAvoidInfo(file, NOW + 8 * MIN))["hard|m"].until, NOW + 54 * MIN);
  assert.equal((await recentProviderAvoidInfo(file, NOW + 54 * MIN))["hard|m"], undefined, "expires at TTL boundary");

  // Soft failure: requires two failures, expiry follows the latest actual failure.
  await write([line(9, "soft", "m", 500), line(4, "soft", "m", 503), line(12, "soft", "old", 500), line(5, "soft", "old", 500)]);
  const soft = await recentProviderAvoidInfo(file, NOW);
  assert.equal(soft["soft|m"].until, NOW + 56 * MIN);
  assert.equal(soft["soft|old"].until, NOW + 55 * MIN);
  assert.equal(soft["soft|m"].status, 503);
  assert.equal((await recentProviderAvoidInfo(file, NOW + 9 * MIN))["soft|m"].until, NOW + 56 * MIN);
  assert.equal((await recentProviderAvoidInfo(file, NOW + 56 * MIN))["soft|m"], undefined);

  // Out-of-order rows, future timestamps, and old single soft failures cannot renew avoidance.
  await write([line(3, "soft", "m", 503), line(7, "soft", "m", 500), JSON.stringify({ t: new Date(NOW + MIN).toISOString(), provider: "future", model: "m", status: 500 }), line(4, "once", "m", 500)]);
  const ordered = await recentProviderAvoidInfo(file, NOW);
  assert.equal(ordered["soft|m"].until, NOW + 57 * MIN);
  assert.equal(ordered["soft|m"].status, 503);
  assert.equal(ordered.future, undefined);
  assert.equal(ordered["once|m"], undefined);

  // The real middleware consumes DATA.avoid directly. It must recover with this expiry.
  await write([line(6, "hard", "m", 403)]);
  const avoid = Object.fromEntries(Object.entries(await recentProviderAvoidInfo(file, NOW)).map(([key, info]) => [key, info.until]));
  // Model avoidance is keyed by supplier, so this uses the same provider and two seats.
  const data = { pools: { g: { p: { type: "paid", model: "m" } } }, providers: {}, avoid, schemes: [{ slug: "s", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] }]};
  const realNow = Date.now;
  try {
    const seats = [{ key: "hard", provider: "hard", model: "m" }, { key: "hard", provider: "hard", model: "n" }];
    Date.now = () => NOW;
    assert.deepEqual(make(data).s("g", seats), [1, 0], "active expiry postpones failed model");
    Date.now = () => NOW + 54 * MIN;
    assert.deepEqual(make(data).s("g", seats), [0, 1], "same DATA.avoid recovers without a fresh refresh");
  } finally { Date.now = realNow; }
} finally { await rm(dir, { recursive: true, force: true }); }
console.log("preview avoid recovery: real timestamps, repeated refresh, expiry boundary, middleware recovery ok");
