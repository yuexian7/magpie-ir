// 用 node 起一次 host 的默认导出，验证真实数据能走通。
// 在临时目录里跑：host 会把结果写到自己所在目录，不能碰真实插件的缓存。
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CFG = process.env.IR_CFG || join(homedir(), ".config", "magpie");
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-host-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const DATA = join(WORK, "page", "data.js");
const t0 = Date.now();
const p = plugin({ directory: CFG }, { disableModelLibrary: true });
let ok = false;
for (let i = 0; i < 80; i++) {
  await new Promise((r) => setTimeout(r, 250));
  try { if (readFileSync(DATA, "utf8").includes("__IR_DATA__")) { ok = true; break; } } catch {}
}
await p.dispose?.();
console.log("host ran ok:", ok ? "data written" : "NO DATA", "in", Date.now() - t0, "ms");
rmSync(WORK, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
