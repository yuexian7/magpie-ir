// DIC 模型列表本地缓存（lib/fp-catalog.mjs）的读写契约：
//   · 结构就是 {at, providers, savedAt}；空列表不落盘；
//   · 写临时文件再 rename：并发读永远读到完整 JSON；
//   · 坏文件 / 残留 .tmp 都不影响读出空视图；
//   · normalizeCatalog 只留页面认识的字段。
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogView, normalizeCatalog, readFpCatalog, writeFpCatalog, FP_CATALOG_FILE } from "../lib/fp-catalog.mjs";

let pass = 0, fail = 0;
const check = (name, cond, extra) => { if (cond) pass++; else { fail++; console.log("FAIL", name, extra ?? ""); } };
const dir = mkdtempSync(join(tmpdir(), "ir-fp-catalog-"));
const file = join(dir, FP_CATALOG_FILE);
const view = (providers) => ({ at: 12345, providers });

// ── 规整：只留页面认识的字段，坏条目丢掉 ─────────────────────
check("normalize keeps known fields", JSON.stringify(normalizeCatalog([{ id: "p", name: "P", junk: 1, models: [{ id: "m", name: "M", efforts: ["low", 7], defaultEffort: "low", junk: 2 }] }]))
  === JSON.stringify([{ id: "p", name: "P", models: [{ id: "m", name: "M", efforts: [{ id: "low", name: "low" }], defaultEffort: "low" }] }]));
check("normalize keeps effort objects", JSON.stringify(normalizeCatalog([{ id: "p", models: [{ id: "m", efforts: [{ id: "minimal", name: "极小" }, { id: "high", name: "高" }] }] }]))
  === JSON.stringify([{ id: "p", name: "", models: [{ id: "m", name: "", efforts: [{ id: "minimal", name: "极小" }, { id: "high", name: "高" }], defaultEffort: "" }] }]));
check("normalize drops nameless entries", normalizeCatalog([{ name: "no id" }, null, 7, { id: "ok", models: [null, { id: "" }] }]).length === 1);
check("normalize non-array is empty", normalizeCatalog(undefined).length === 0);
check("catalogView defaults", JSON.stringify(catalogView(null)) === JSON.stringify({ at: 0, providers: [] }));
check("catalogView rejects non-positive at", catalogView({ at: -1, providers: [] }).at === 0);

// ── 读空目录：空视图，不抛 ─────────────────────────────────
check("missing file reads empty", JSON.stringify(await readFpCatalog(dir)) === JSON.stringify({ at: 0, providers: [] }));

// ── 空列表不写盘 ────────────────────────────────────────────
const wroteEmpty = await writeFpCatalog(dir, view([]));
check("empty providers is not persisted", wroteEmpty === null && existsSync(file) === false);

// ── 写入 + 回读 ─────────────────────────────────────────────
const good = view([{ id: "p1", name: "P1", models: [{ id: "m1", name: "M1", efforts: [{ id: "low", name: "低" }, { id: "high", name: "高" }], defaultEffort: "low" }] }]);
const saved = await writeFpCatalog(dir, good, 777);
check("write returns the stored view", saved && saved.at === 12345 && saved.savedAt === 777 && saved.providers[0].id === "p1");
const disk = JSON.parse(readFileSync(file, "utf8"));
check("on-disk shape is {at, providers, savedAt}", JSON.stringify(Object.keys(disk).sort()) === JSON.stringify(["at", "providers", "savedAt"]));
check("on-disk savedAt recorded", disk.savedAt === 777);
const back = await readFpCatalog(dir);
check("roundtrip at/providers", back.at === 12345 && back.providers[0].models[0].efforts.length === 2 && back.providers[0].models[0].efforts[1].name === "高" && back.providers[0].models[0].defaultEffort === "low");
check("no tmp files remain after write", readdirSync(dir).filter((n) => n.endsWith(".tmp")).length === 0);

// ── 空列表不会覆盖已有缓存 ──────────────────────────────────
const beforeEmpty = readFileSync(file, "utf8");
const emptyAgain = await writeFpCatalog(dir, view([]), 999);
check("empty write leaves old cache intact", emptyAgain === null && readFileSync(file, "utf8") === beforeEmpty);

// ── 坏文件：当空，不抛 ──────────────────────────────────────
writeFileSync(file, "{not json");
check("corrupt cache reads empty", JSON.stringify(await readFpCatalog(dir)) === JSON.stringify({ at: 0, providers: [] }));

// ── 残留 .tmp（上次写一半被杀）不会被读成缓存 ─────────────────
writeFileSync(join(dir, FP_CATALOG_FILE + ".123.456.tmp"), JSON.stringify(good));
check("stray tmp is ignored", (await readFpCatalog(dir)).at === 0);

// ── 原子替换：并发读只可能读到旧值或新值，绝不读到半个 JSON ──
await writeFpCatalog(dir, view([{ id: "old", name: "old", models: [] }]), 1);
let torn = 0, reads = 0, stop = false;
const reader = (async () => {
  while (!stop) {
    try {
      const text = readFileSync(file, "utf8");
      const v = JSON.parse(text);
      reads++;
      if (!v || !Array.isArray(v.providers) || !v.providers.length) torn++;
    } catch { torn++; }
    // 读一次就放掉句柄（Windows 上 rename 会被正在读的句柄挡住，写者会退避重试）。
    await new Promise((r) => setTimeout(r, 1));
  }
})();
for (let i = 0; i < 40; i++) {
  await writeFpCatalog(dir, view([{ id: "gen" + i, name: "g", models: [] }]), 1000 + i);
}
stop = true; await reader;
check("concurrent readers never see a torn file", torn === 0, torn + " torn / " + reads + " reads");
check("concurrent readers actually read", reads > 0);
check("last write wins", (await readFpCatalog(dir)).providers[0].id === "gen39");
check("only the catalog file is left", readdirSync(dir).filter((n) => n !== FP_CATALOG_FILE).length === 1, JSON.stringify(readdirSync(dir)));

rmSync(dir, { recursive: true, force: true });
console.log(fail ? "FAIL " + fail + " of " + (pass + fail) : "PASS " + pass + " checks");
process.exit(fail ? 1 : 0);
