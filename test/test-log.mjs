// 日志：异步追加、错误序列化、坏路径不抛。
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLogger, readOps } from "../lib/log.mjs";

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

// 字节上限只做兜底：正常日志按行数轮转，异常巨行/小上限时才按字节从最旧完整行丢弃。
const cappedFile = join(WORK, "audit.log");
const byteLimit = 64 * 1024;
const capped = makeLogger(cappedFile, { mirror: false, maxBytes: byteLimit });
for (let i = 0; i < 200; i++) capped.op("test.operation", { i, pad: "x".repeat(1900) });
await capped.flush();
const audit = readFileSync(cappedFile, "utf8");
eq("byte fallback cap honored", Buffer.byteLength(audit, "utf8") <= byteLimit, true);
eq("newest audit entry survives", audit.includes('"i":199'), true);
eq("oldest audit entries were discarded", audit.includes('"i":0'), false);
eq("every retained line is complete", audit.split("\n").filter(Boolean).every((line) => /^\d{4}-\d{2}-\d{2}T.* \[op\] test\.operation \{.*\}$/.test(line)), true);

const observations = join(WORK, "observations.log");
const row = (at, detail, ref = detail) => "2026-12-18T00:00:00.000Z [op] activity.upstream " + JSON.stringify({ at, detail, ref, model: "group/code", kind: "message" });
writeFileSync(observations, [row(6000, "newest"), row(5000, "second"), row(4000, "third"), row(3000, "fourth"), row(2000, "fifth"), row(1000, "late archive"), row(6000, "newest"), row(0, "unknown"), row("invalid", "bad time"), "bad [op] activity.upstream {broken"].join("\n"));
eq("readOps sorts actual event times before default five limit", (await readOps(observations, "activity.upstream")).map(x => x.detail), ["newest", "second", "third", "fourth", "fifth"]);
const all = await readOps(observations, "activity.upstream", 200);
eq("readOps deduplicates archive facts", all.filter(x => x.ref === "newest").length, 1);
eq("unknown event time never becomes scan timestamp", all.find(x => x.ref === "unknown").at, 0);
eq("invalid event time stays unknown", all.find(x => x.ref === "bad time").at, 0);
writeFileSync(observations, '2026-12-16T17:06:00.000Z [op] activity.upstream {"detail":"live without at"}');
eq("legacy live event without at uses log time", (await readOps(observations, "activity.upstream"))[0].at, Date.parse("2026-12-16T17:06:00.000Z"));
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
