// 冒烟：压缩规则写入 + 图片扫描的宿主路径（用假 config 目录，不碰真实 magpie）
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "ir-compress-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, "..", f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, "..", d), join(WORK, d), { recursive: true });

// 假 config：两组，一组已有第三方压缩规则（应跳过），一组没有（应写入）
const CFG = join(WORK, "cfg");
mkdirSync(CFG, { recursive: true });
writeFileSync(join(CFG, "providers.json"), JSON.stringify({
  providers: [],
  groups: [
    { id: "g1", name: "已有压缩规则", models: [], rules: [{ use: "x/y", compact: true }] },
    { id: "g2", name: "没有压缩规则", models: [], rules: [] },
  ],
}, null, 2));
writeFileSync(join(CFG, "settings.json"), JSON.stringify({}));
writeFileSync(join(CFG, "plugin-providers.json"), "[]");
writeFileSync(join(CFG, "quotas.json"), "{}");

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const p = plugin({ directory: CFG }, {
  disableModelLibrary: true,
  irCompressRule: { token: Date.now(), enabled: true, models: ["a/modelA", "b/modelB"] },
});
// 等宿主跑一轮 + 手动 watcher 触发
for (let i = 0; i < 60; i++) await new Promise((r) => setTimeout(r, 250));
await p.dispose?.();

const after = JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
const g1 = after.groups.find((g) => g.id === "g1");
const g2 = after.groups.find((g) => g.id === "g2");
console.log("g1 未动:", g1.rules.length === 1 && g1.rules[0].compact === true && g1.rules[0].use === "x/y");
console.log("g2 写入:", g2.rules.length === 1 && g2.rules[0].compact === true && g2.rules[0].use === "a/modelA" && g2.rules[0].more && g2.rules[0].more.join(",") === "b/modelB");

// 关闭后再写入：应撤掉插件加的规则，保留第三方
// irRefreshAt 让配置指纹变化，触发完整 boot 路径（生产里是 options.set → 配置 watcher）
const p2 = plugin({ directory: CFG }, {
  disableModelLibrary: true,
  irRefreshAt: Date.now() + 2000,
  irCompressRule: { token: Date.now() + 1000, enabled: false, models: [] },
});
for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 250));
await p2.dispose?.();
const after2 = JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
const g2b = after2.groups.find((g) => g.id === "g2");
const g1b = after2.groups.find((g) => g.id === "g1");
console.log("g2 撤销:", g2b.rules.length === 0);
console.log("g1 仍保留:", g1b.rules.length === 1);

// 备份目录存在
console.log("备份存在:", existsSync(join(WORK, "backups")));
rmSync(WORK, { recursive: true, force: true });
process.exit(0);