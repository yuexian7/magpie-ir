// 在临时目录里跑一次宿主，把生成出来的 page/data.js 拷回真实目录。
// 用途：离线预览、以及拿真实配置核对规则（专属额度归属、归一化列等）。
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SRC = "D:/WorkSpace/magpie插件/IR";
const CFG = join(homedir(), ".config", "magpie");
const WORK = mkdtempSync(join(tmpdir(), "ir-regen-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
for (const f of ["page/data.js", "page/data-version.js", "routing.mjs", ".ir-state.json"]) {
  try { unlinkSync(join(WORK, f)); } catch {}
}
const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const p = plugin({ directory: CFG }, { disableModelLibrary: true });
const DATA = join(WORK, "page", "data.js");
let ok = false;
for (let i = 0; i < 160; i++) {
  await new Promise((r) => setTimeout(r, 250));
  try { if (readFileSync(DATA, "utf8").includes("__IR_DATA__")) { ok = true; break; } } catch {}
}
await p.dispose?.();
// 配置 watcher 可能还有一拍在排队；先等它退出，再删临时目录，避免无关的 ENOENT。
await new Promise((r) => setTimeout(r, 1500));
if (ok) {
  for (const f of ["data.js", "data-version.js"]) {
    if (existsSync(join(WORK, "page", f))) writeFileSync(join(SRC, "page", f), readFileSync(join(WORK, "page", f)));
  }
  if (existsSync(join(WORK, "routing.mjs"))) writeFileSync(join(SRC, "routing.mjs"), readFileSync(join(WORK, "routing.mjs")));
  console.log("data.js 已更新");
} else console.log("宿主没有写出数据");
rmSync(WORK, { recursive: true, force: true });
