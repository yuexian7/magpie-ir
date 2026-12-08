// 在临时目录里跑一遍，验证 routing.mjs 的生成与方案顺序。
// 不碰真实插件的 routing.mjs：那份文件由正在运行的宿主维护。
import { cpSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CFG = process.env.IR_CFG || join(homedir(), ".config", "magpie");
const SRC = dirname(fileURLToPath(import.meta.url));
const WORK = mkdtempSync(join(tmpdir(), "ir-roundtrip-"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });

const opts = {
  schemes: [
    { id: "builtin-endurance", name: "IR按模型续航", enabled: true, builtin: true, steps: [
      { main: "free", sub: null }, { main: "order", sub: null } ] },
    { id: "s-abc123", name: "我的省钱方案", enabled: true, slug: "", steps: [
      { main: "paid", sub: "cheap" }, { main: "order", sub: null } ] },
    { id: "s-def456", name: "停用的方案", enabled: false, slug: "", steps: [
      { main: "free", sub: null } ] },
    { id: "s-fast", name: "kimi-fast", enabled: true, slug: "", steps: [
      { main: "paid", sub: "cheap" } ] },
  ],
  disableModelLibrary: true,
};
const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
const p = plugin({ directory: CFG }, opts);
const ROUTING = join(WORK, "routing.mjs");
for (let i = 0; i < 80; i++) {
  await new Promise((r) => setTimeout(r, 250));
  try { if (existsSync(ROUTING) && readFileSync(ROUTING, "utf8").includes("我的省钱方案")) break; } catch {}
}
await p.dispose();

const src = readFileSync(ROUTING, "utf8");
// DATA 块以 "};" 结束，紧跟 "export const strategies"。以前用 lastIndexOf("};")
// 找结尾，现在生成文件里多了图片去重的代码（也有 "};"），要按锚点取。
const m = src.match(/const DATA = (\{[\s\S]*?\});\nexport const strategies/);
if (!m) throw new Error("routing.mjs 里找不到 DATA 块");
const data = JSON.parse(m[1]);
const slugs = data.schemes.map((s) => s.slug);
let bad = 0;
const want = (ok, name) => { if (!ok) { bad++; console.log("FAIL", name); } };
want(slugs.includes("Smart"), "builtin present");
// 合规的方案名直接就是 magpie 的策略键
want(slugs.includes("kimi-fast"), "ascii name becomes strategy key: " + slugs.join(","));
want(data.schemes.some((s) => s.name === "我的省钱方案"), "user scheme present");
want(!data.schemes.some((s) => s.name === "停用的方案"), "disabled scheme absent");
want(!("at" in data), "routing data is stable (no at)");
const { strategies } = await import(pathToFileURL(ROUTING).href);
want(!!strategies.Smart, "builtin strategy key is Smart");
// 只有启用的方案是 magpie 路由方式里可见的策略键；内置还暴露压缩组专用的
// IRCompact（必须可枚举，magpie 才能注册这个路由方式）。smart / endurance 是
// 兼容旧路由组的别名：即便补上也不进 Object.keys，不会出现第二个 IR/Smart。
const enumerable = Object.keys(strategies);
want(enumerable.length === 4, "four enumerable strategies: " + enumerable.join(","));
want(typeof strategies.IRCompact === "function", "IRCompact strategy callable");
want(!enumerable.includes("smart") && !enumerable.includes("endurance"), "legacy aliases hidden from Object.keys");
want(typeof strategies["kimi-fast"] === "function", "kimi-fast strategy callable");
// 兼容别名若被补上（例如仍有路由组写着 IR/endurance），必须指回同一个 Smart。
for (const k of ["smart", "endurance"]) if (strategies[k]) want(strategies[k] === strategies.Smart, k + " alias points at Smart");
console.log("schemes:", data.schemes.map((s) => s.slug + "(" + s.name + ")").join(", "));
console.log("strategies:", Object.keys(strategies).join(", "));
rmSync(WORK, { recursive: true, force: true });
console.log(bad ? "FAILURES: " + bad : "roundtrip ok");
process.exit(bad ? 1 : 0);
