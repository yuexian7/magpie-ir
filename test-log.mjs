// 日志：异步追加、错误序列化、坏路径不抛。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLogger } from "./lib/log.mjs";

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

const WORK = mkdtempSync(join(tmpdir(), "ir-log-"));
const file = join(WORK, "nested", "test.log");
const log = makeLogger(file, { mirror: false });
for (let i = 0; i < 40; i++) log.info("line " + i, { i });
await log.flush();
const txt = readFileSync(file, "utf8");
eq("line count", txt.split("\n").filter(Boolean).length, 40);
eq("has level", txt.includes("[info]"), true);
eq("has data", txt.includes('"i":39'), true);

log.error("boom", new Error("bad"));
await log.flush();
eq("error written", readFileSync(file, "utf8").includes("boom"), true);

const bad = makeLogger(join(WORK, "\u0000bad", "x.log"), { mirror: false });
bad.info("nope");
await bad.flush();
eq("bad path does not throw", true, true);

const cappedFile = join(WORK, "audit.log");
const capped = makeLogger(cappedFile, { mirror: false });
for (let i = 0; i < 600; i++) capped.op("test.operation", { i, pad: "x".repeat(1900) });
await capped.flush();
const audit = readFileSync(cappedFile, "utf8");
eq("audit is capped at 1 MiB", Buffer.byteLength(audit, "utf8") <= 1024 * 1024, true);
eq("newest audit entry survives", audit.includes('"i":599'), true);
eq("oldest audit entries were discarded", audit.includes('"i":0'), false);
eq("every retained line is complete", audit.split("\n").filter(Boolean).every((line) => /^\d{4}-\d{2}-\d{2}T.* \[op\] test\.operation \{.*\}$/.test(line)), true);

rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
