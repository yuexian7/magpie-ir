// 冒烟：压缩规则写入 / 取消（含状态丢失）的宿主路径（用假 config 目录，不碰真实 magpie）
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
let bad = 0;
const want = (ok, name) => { if (!ok) { bad++; console.log("FAIL", name); } else console.log("ok", name); };

function makeWork(tag) {
  const WORK = mkdtempSync(join(tmpdir(), "ir-compress-" + tag + "-"));
  for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, "..", f), join(WORK, f));
  for (const d of ["lib", "page"]) cpSync(join(SRC, "..", d), join(WORK, d), { recursive: true });
  const CFG = join(WORK, "cfg");
  mkdirSync(CFG, { recursive: true });
  writeFileSync(join(CFG, "providers.json"), JSON.stringify({
    providers: [],
    groups: [
      { id: "g1", name: "已有压缩规则", models: [], rules: [{ use: "x/y", compact: true }] },
      { id: "g2", name: "没有压缩规则", models: [], rules: [] },
    ],
  }, null, 2));
  writeFileSync(join(CFG, "settings.json"), "{}");
  writeFileSync(join(CFG, "plugin-providers.json"), "[]");
  writeFileSync(join(CFG, "quotas.json"), "{}");
  return { WORK, CFG };
}

async function runHost(WORK, CFG, options, ms) {
  const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href + "?t=" + Date.now())).default;
  const p = plugin({ directory: CFG }, { disableModelLibrary: true, ...options });
  for (let i = 0; i < Math.ceil((ms || 4000) / 250); i++) await new Promise((r) => setTimeout(r, 250));
  await p.dispose?.();
}

const groupsOf = (CFG) => JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8")).groups;

// ── 场景 1：写入 → 取消（状态完整）
{
  const { WORK, CFG } = makeWork("a");
  await runHost(WORK, CFG, { irCompressRule: { token: Date.now(), enabled: true, models: ["a/modelA", "b/modelB"] } });
  let gs = groupsOf(CFG);
  want(gs.find((g) => g.id === "g1").rules.length === 1, "已有压缩规则的组不动");
  want(gs.find((g) => g.id === "g2").rules[0]?.use === "a/modelA" && gs.find((g) => g.id === "g2").rules[0].more?.[0] === "b/modelB", "写入 use/more");
  await runHost(WORK, CFG, { irCompressRule: { token: Date.now() + 1000, enabled: false, models: ["a/modelA", "b/modelB"] } });
  gs = groupsOf(CFG);
  want(gs.find((g) => g.id === "g2").rules.length === 0, "取消后插件规则被撤掉");
  want(gs.find((g) => g.id === "g1").rules.length === 1, "第三方规则保留");
  want(existsSync(join(WORK, "backups")), "写入前有备份");
  rmSync(WORK, { recursive: true, force: true });
}

// ── 场景 2：写入 → 状态文件被清掉（模拟 magpie 重启/清理）→ 只用页面带来的模型清单取消
{
  const { WORK, CFG } = makeWork("b");
  await runHost(WORK, CFG, { irCompressRule: { token: Date.now(), enabled: true, models: ["a/modelA", "b/modelB"] } });
  want(groupsOf(CFG).find((g) => g.id === "g2").rules.length === 1, "先写入一条规则");
  // 抹掉插件状态：签名表和模型清单都没了
  for (const f of [".ir-state.json", ".intelligent-routing-state.json"]) rmSync(join(WORK, f), { force: true });
  await runHost(WORK, CFG, { irCompressRule: { token: Date.now() + 5000, enabled: false, models: ["a/modelA", "b/modelB"] } });
  const gs = groupsOf(CFG);
  want(gs.find((g) => g.id === "g2").rules.length === 0, "状态丢失后仍能取消（按页面带来的模型清单）");
  want(gs.find((g) => g.id === "g1").rules.length === 1, "状态丢失时第三方规则仍然保留");
  rmSync(WORK, { recursive: true, force: true });
}

// ── 场景 3：没有插件写过的规则时取消 → 不报错、不改任何东西
{
  const { WORK, CFG } = makeWork("c");
  await runHost(WORK, CFG, { irCompressRule: { token: Date.now(), enabled: false, models: ["c/nothing"] } });
  const gs = groupsOf(CFG);
  want(gs.find((g) => g.id === "g2").rules.length === 0 && gs.find((g) => g.id === "g1").rules.length === 1, "没有可撤的规则时保持原样");
  const jobs = JSON.parse(readFileSync(join(WORK, ".ir-jobs.json"), "utf8"));
  want(jobs.compress?.phase === "done" && jobs.compress?.removed === 0, "任务正常结束（phase=done, removed=0）");
  rmSync(WORK, { recursive: true, force: true });
}

console.log(bad ? "FAIL " + bad : "compress smoke ok");
process.exit(bad ? 1 : 0);
