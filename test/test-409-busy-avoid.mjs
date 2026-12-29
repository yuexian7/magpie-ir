// 所有异常统一排队尾 1 小时：持久/预览避让表、运行时内存避让、以及下发中间件的
// DATA.avoid 三条路径都要一致；409 模型繁忙（model_at_capacity）单次即生效。
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentProviderAvoidInfo, recentProviderAvoid, latestMessageFailureAt } from "../lib/usage-avoid.mjs";
import { make, noteUsage, modelAvoidUntil } from "../routing-core.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-30T05:00:00.000Z");
const dir = await mkdtemp(join(tmpdir(), "ir-409-busy-"));
const file = join(dir, "usage.jsonl");
const line = (ageMin, provider, model, status, errType) => JSON.stringify({
  t: new Date(NOW - ageMin * MIN).toISOString(), provider, model, status,
  err_type: errType || "", err: status === 409 ? "FreePi: This model is busy right now." : "",
}) + "\n";
const write = (rows) => writeFile(file, rows.join(""));
try {
  // 单次 409 模型繁忙：立刻进避让表，统一 1 小时 TTL，模型级、不牵连同供应商其它模型。
  await write([line(1, "freepi", "deepseek-v4.1-flash", 409, "free_pi_error")]);
  const one = await recentProviderAvoidInfo(file, NOW);
  assert.ok(one["freepi|deepseek-v4.1-flash"], "单次 409 必须进避让表");
  assert.equal(one["freepi|deepseek-v4.1-flash"].status, 409);
  assert.equal(one["freepi|deepseek-v4.1-flash"].hard, false);
  assert.equal(one["freepi|deepseek-v4.1-flash"].until, NOW + HOUR - MIN, "409 统一 1 小时 TTL，锚定失败时间");
  assert.equal(one["freepi|other-model"], undefined, "不牵连同供应商其它模型");
  assert.ok((await recentProviderAvoid(file, NOW))["freepi|deepseek-v4.1-flash"] > NOW);

  // 重复读同一批日志不得延长时间；1 小时边界才过期。
  assert.equal((await recentProviderAvoidInfo(file, NOW + 30 * MIN))["freepi|deepseek-v4.1-flash"].until, NOW + HOUR - MIN);
  assert.equal((await recentProviderAvoidInfo(file, NOW + HOUR - MIN))["freepi|deepseek-v4.1-flash"], undefined, "1 小时边界过期");

  // 400 与 409 统一为 1 小时。
  await write([line(1, "p", "hard", 400), line(1, "p", "busy", 409)]);
  const mix = await recentProviderAvoidInfo(file, NOW);
  assert.equal(mix["p|hard"].until, NOW + HOUR - MIN);
  assert.equal(mix["p|hard"].hard, true);
  assert.equal(mix["p|busy"].until, NOW + HOUR - MIN);
  assert.equal(mix["p|busy"].hard, false);

  // 406 不属于「繁忙」：单次不进表，累积两次才避让（其它错误累计两次的规则不变）。
  await write([line(1, "p", "nm", 406)]);
  assert.equal((await recentProviderAvoidInfo(file, NOW))["p|nm"], undefined, "单次 406 仍不避让");
  await write([line(2, "p", "nm", 406), line(1, "p", "nm", 406)]);
  assert.ok((await recentProviderAvoidInfo(file, NOW))["p|nm"], "两次 406 才避让");

  // 真正下发给中间件的 DATA.avoid：单次 409 的模型排到队尾。
  await write([line(1, "freepi", "deepseek-v4.1-flash", 409, "free_pi_error")]);
  const avoid = Object.fromEntries(Object.entries(await recentProviderAvoidInfo(file, NOW)).map(([k, v]) => [k, v.until]));
  const data = { pools: { g: { freepi: { type: "free", model: "deepseek-v4.1-flash" } } }, providers: {}, avoid,
    schemes: [{ slug: "s", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] }] };
  const realNow = Date.now;
  try {
    Date.now = () => NOW;
    const seats = [{ key: "freepi", provider: "freepi", model: "deepseek-v4.1-flash" }, { key: "freepi", provider: "freepi", model: "good-model" }];
    assert.deepEqual(make(data).s("g", seats), [1, 0], "单次 409 的模型被排到队尾");
    Date.now = () => NOW + HOUR - MIN;
    assert.deepEqual(make(data).s("g", seats), [0, 1], "1 小时后同一份 DATA.avoid 自动恢复");
  } finally { Date.now = realNow; }

  // 运行时内存避让：noteUsage 也是 1 小时，与持久表一致。
  const t = Date.now();
  noteUsage({ provider: "rt", model: "busy", status: 409, err_type: "free_pi_error" });
  assert.ok(modelAvoidUntil("rt", "busy") - t > HOUR - MIN, "noteUsage 单次 409 即避让约 1 小时");

  // 监视器助手：只认 message 类错误时间，忽略 429/200。
  await write([
    line(0.5, "p", "m", 409),
    line(0.6, "p", "m", 429),
    JSON.stringify({ t: new Date(NOW - 0.4 * MIN).toISOString(), provider: "p", model: "m", status: 200 }) + "\n",
  ]);
  assert.equal(await latestMessageFailureAt(file, NOW - 2 * MIN), NOW - 0.5 * MIN, "取最新的 message 错误时间");
  assert.equal(await latestMessageFailureAt(file, NOW + MIN), 0, "没有更新的错误返回 0");
} finally { await rm(dir, { recursive: true, force: true }); }
console.log("unified 1h avoid: single 409 defer, 1h TTL, provider isolation, DATA.avoid recovery, runtime consistency, watcher helper ok");
