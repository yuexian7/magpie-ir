// usage 索引：增量、缓存、半行、截断重建。全部在临时目录里跑。
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsageIndex, resetUsageIndexCache } from "./lib/endurance.mjs";

const WORK = mkdtempSync(join(tmpdir(), "ir-idx-"));
const USAGE = join(WORK, "usage.jsonl");
const IDX = join(WORK, "index.json");
const accountOf = () => "";
let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };
const row = (p, m, t, n) => JSON.stringify({ provider: p, providerAccount: "", served: m, t, in: n, out: 0, cache_read: 0, cache_write: 0, ms: 1, ttft_ms: 1 }) + "\n";

let lines = "";
for (let i = 0; i < 100; i++) lines += row("p1", "m1", "2026-01-02T10:00:00Z", 10);
for (let i = 0; i < 50; i++) lines += row("p2", "m2", "2026-01-03T10:00:00Z", 20);
writeFileSync(USAGE, lines);

resetUsageIndexCache();
const ix1 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000 });
eq("p1 reqs", ix1.days["2026-01-02"]["p1||m1"].reqs, 100);
eq("p2 reqs", ix1.days["2026-01-03"]["p2||m2"].reqs, 50);
eq("offset = size", ix1.offset, Buffer.byteLength(lines));

const t0 = Date.now();
const ix2 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
const ms = Date.now() - t0;
eq("no new data returns same object", ix2 === ix1, true);
eq("no new data is fast", ms < 50, true);

appendFileSync(USAGE, row("p1", "m1", "2026-01-02T11:00:00Z", 10));
const ix3 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("incremental add", ix3.days["2026-01-02"]["p1||m1"].reqs, 101);

appendFileSync(USAGE, JSON.stringify({ provider: "p1", providerAccount: "", served: "m1", t: "2026-01-02T12:00:00Z", in: 10 }));
const ix4 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("partial line not counted", ix4.days["2026-01-02"]["p1||m1"].reqs, 101);
appendFileSync(USAGE, "\n");
const ix5 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("partial line counted after newline", ix5.days["2026-01-02"]["p1||m1"].reqs, 102);

writeFileSync(USAGE, row("p3", "m3", "2026-01-04T10:00:00Z", 5));
const ix6 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("truncated file resets", ix6.days["2026-01-04"] && ix6.days["2026-01-04"]["p3||m3"].reqs, 1);
eq("truncated file clears old days", !!ix6.days["2026-01-02"], false);

rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
