// 日志轮转：10000 行上限，到顶一次删 5000 行；op 不丢、坏路径不抛、半行不残留。
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLogger, readOps } from "../lib/log.mjs";

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };
const WORK = mkdtempSync(join(tmpdir(), "ir-log-rotate-"));
const file = join(WORK, "rotate.log");
const complete = (line) => /^\d{4}-\d{2}-\d{2}T.* \[op\] test\.operation \{"i":\d+\}$/.test(line);

// 用 op 写出全部记录：用户操作优先级高于普通调试日志的队列上限，不能被挤掉。
const log = makeLogger(file, { mirror: false });
for (let i = 0; i < 9999; i++) log.op("test.operation", { i });
await log.flush();
const before = readFileSync(file, "utf8").split("\n").filter(Boolean);
eq("9999 条时不提前轮转", before.length, 9999);

log.op("test.operation", { i: 9999 });
await log.flush();
const atCap = readFileSync(file, "utf8").split("\n").filter(Boolean);
eq("到 10000 条一次删 5000 条", atCap.length, 5000);
eq("删的是最旧 5000 条", atCap[0].includes('"i":5000'), true);

log.op("test.operation", { i: 10000 });
await log.flush();
const after = readFileSync(file, "utf8");
const lines = after.split("\n").filter(Boolean);
eq("再写一条从 5000 变为 5001", lines.length, 5001);
eq("最新记录保留", lines[lines.length - 1].includes('"i":10000'), true);
eq("每条都是完整记录", lines.every(complete), true);
eq("文件以换行结束，没有半行", after.endsWith("\n"), true);
const latest = await readOps(file, "test.operation", 1);
eq("readOps 仍能读到最新 op", latest[0] && latest[0].i, 10000);
eq("轮转不残留临时文件", readdirSync(WORK).filter((name) => name.endsWith(".tmp")), []);

// 崩溃留下的半行：下一次写入先修掉，不会把新时间戳接在半行后面。
const partialFile = join(WORK, "partial.log");
writeFileSync(partialFile, "2026-12-22T00:00:00.000Z [info] old\n2026-12-22T00:00:01.000Z [info] half");
const partial = makeLogger(partialFile, { mirror: false });
partial.info("next");
await partial.flush();
const repaired = readFileSync(partialFile, "utf8");
const repairedLines = repaired.split("\n").filter(Boolean);
eq("半行被清掉，只留完整旧行和新行", repairedLines.length, 2);
eq("完整旧行保留", repairedLines[0], "2026-12-22T00:00:00.000Z [info] old");
eq("新记录完整且没有接在半行后", /^\d{4}-\d{2}-\d{2}T.* \[info\] next$/.test(repairedLines[1]), true);
eq("修复后每个记录都有时间戳", repairedLines.every((line) => /^\d{4}-\d{2}-\d{2}T/.test(line)), true);
eq("修复后末尾是完整换行", repaired.endsWith("\n"), true);

// 写失败永远不能抛：这里让日志路径本身是目录，append/rename 都会失败。
const dirAsFile = join(WORK, "not-a-file");
const failed = makeLogger(dirAsFile, { mirror: false });
let threw = false;
try { failed.info("nope"); await failed.flush(); } catch { threw = true; }
eq("写失败不抛", threw, false);

rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
