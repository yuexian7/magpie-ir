import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-v05-host-"));
const CFG = join(WORK, "cfg");
mkdirSync(CFG);
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
write("providers.json", {
  providers: [{ id: "p", models: ["m", "m2"] }],
  groups: [{ id: "g1", name: "现有组", routing: "IR/smart", placed: ["p/m", "p/m2"], members: ["p/m", "p/m2"] }],
  groupOrder: ["g1"],
});
write("plugin-providers.json", [{ id: "p", name: "Provider", accounts: [{ accountId: "a" }], models: [
  { id: "m", name: "GPT Test", rate: 1, cost: { cache: { read: 0.2 } } },
  { id: "m2", name: "GPT Test 2", rate: 2, cost: { cache: { read: 0.1 } } },
] }]);
write("quotas.json", { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } });
write("quota-history.json", {});
write("credits-daily.json", {});
write("settings.json", {});
write("usage.jsonl", "");
let options = {
  disableModelLibrary: true,
  manualPollMs: 20,
  slowMs: 100000,
  irRefreshAt: 0,
  schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }],
  perUnitDefaults: { "p|a": 100 },
  settings: {},
};
function publish() {
  const tmp = join(CFG, "plugins.tmp");
  writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  // Windows 上宿主进程可能正读着 plugins.json，重命名会短暂 EPERM，重试几次就好。
  const dest = join(CFG, "plugins.json");
  for (let i = 0; ; i++) {
    try { renameSync(tmp, dest); return; } catch (e) {
      if (i >= 40 || (e.code !== "EPERM" && e.code !== "EACCES" && e.code !== "EBUSY")) throw e;
      const until = Date.now() + 25; while (Date.now() < until) {}
    }
  }
}
publish();
const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default({ directory: CFG }, options);
async function waitFor(fn, name, ms = 7000) {
  const start = Date.now();
  for (;;) {
    try { if (await fn()) { pass++; return; } } catch {}
    if (Date.now() - start > ms) { fail++; console.log("FAIL timeout", name); return; }
    await new Promise((r) => setTimeout(r, 40));
  }
}
const routing = () => readFileSync(join(WORK, "routing.mjs"), "utf8");
const payload = () => {
  const text = readFileSync(join(WORK, "page", "data.js"), "utf8");
  const marker = "window.__IR_DATA__ = ";
  const i = text.indexOf(marker);
  const j = text.lastIndexOf("};");
  return i < 0 || j < 0 ? null : JSON.parse(text.slice(i + marker.length, j + 1));
};
await waitFor(() => existsSync(join(WORK, "routing.mjs")) && routing().includes('"name":"smart"'), "boot routing");
await waitFor(() => {
  const data = payload();
  return data && Array.isArray(data.previewGroups) && data.routingData && data.perUnitDefaults;
}, "boot payload");
ok("无自定义草稿策略", !routing().includes("未保存方案"));

const app = readFileSync(join(SRC, "page", "app.js"), "utf8");
ok("发布只读已保存方案", app.includes("schemes: state.schemes") && !app.includes("schemes: state.options.schemes || state.schemes"));
ok("快照serialize手动基线", app.includes("perUnitDefaults: state.perUnitDefaults || {}"));
ok("快照serialize配置时间戳", app.includes("irConfigChangedAt: state.irConfigChangedAt || state.options.irConfigChangedAt || 0"));
ok("保存按钮显式调用", app.includes('data-act="save"') && app.includes("await saveScheme(s)"));
const hostSource = readFileSync(join(SRC, "host.js"), "utf8");
ok("宿主移除五轮探测集成", !hostSource.includes("irProbeRequest") && !hostSource.includes("runFiveTurnProbe") && !hostSource.includes("probeEstimates") && !hostSource.includes('updateJob("probe"'));
// 旧版会把「没样本就按 1 万」当成默认值写进配置。现在宿主只负责把这个遗留值
// 丢掉（交给 3 万近似档），绝不自己注入任何全局基线。
ok("宿主丢弃遗留 1 万基线而不是注入它", /LEGACY_PER_UNIT = 10000/.test(hostSource) && !hostSource.includes("DEFAULT_PER_UNIT"));
ok("路由指纹包含手动基线", /function routingKey[\s\S]*?perUnitDefaults/.test(hostSource));

const boot = payload();
ok("payload 不含旧 routePreview", boot && !Object.hasOwn(boot, "routePreview"));
ok("payload 包含轻量 previewGroups", Array.isArray(boot?.previewGroups));
ok("轻量组保留同供应商两个模型", boot?.previewGroups?.[0]?.models?.length === 2 && boot.previewGroups[0].models.every((m) => m.provider === "p"));
ok("payload 包含完整 routingData", boot?.routingData && boot.routingData.pools && boot.routingData.providers && boot.routingData.modelInfo);
ok("modelInfo 覆盖每个启用模型", boot?.routingData?.modelInfo?.["p|m"] && boot?.routingData?.modelInfo?.["p|m2"]);
ok("手动基线进入路由 modelInfo", boot?.routingData?.modelInfo?.["p|m"]?.perUnit === 100 && boot?.routingData?.modelInfo?.["p|m2"]?.perUnit === 50);
ok("运行时池仍是供应商级", Object.keys(boot?.routingData?.pools?.["group/g1"] || {}).join(",") === "p");
ok("publicGroups 保留 members", Array.isArray(boot?.currentGroups?.[0]?.members));
ok("手动基线随 payload 下发", boot?.perUnitDefaults?.["p|a"] === 100);
ok("生成路由不再含 e5/e7 座位字段", !/"(?:e5|e7)"\s*:/.test(routing()));

options = {
  ...options,
  irRefreshAt: Date.now(),
  schemes: options.schemes.concat({ id: "custom1", name: "已保存方案", enabled: true, steps: [{ billing: "free", account: "any", filter: "any", sort: "smartest" }] }),
  settings: { upstreamGuard: true, upstreamKeywords: ["API不可调用"], upstreamLimit: 100 },
};
publish();
await waitFor(() => routing().includes("已保存方案") && routing().includes("makeGuard"), "saved strategy and guard");
const generated = await import(pathToFileURL(join(WORK, "routing.mjs")).href + "?v=" + Date.now());
ok("策略已注册", !!generated.strategies["custom1"]);
ok("内置 smart 是真实可枚举策略", typeof generated.strategies.smart === "function" && Object.keys(generated.strategies).includes("smart"));
ok("旧别名不出现在策略选择器", !Object.keys(generated.strategies).includes("Smart") && !Object.keys(generated.strategies).includes("endurance") && !Object.keys(generated.strategies).includes("IRCompact"));
ok("旧 IR/smart 仍可用", !generated.strategies.Smart || generated.strategies.Smart === generated.strategies.smart);
ok("检测钩子已生成", typeof generated.onEvent === "function" && typeof generated.onResponse === "function");
const ctx = { state: {} };
generated.onResponse({ choices: [{ message: { content: "API不可调用" } }] }, ctx);
ok("生成钩子实际检测", ctx.state.irUpstreamHit === "api不可调用");
const token = Date.now() + 1;
options = { ...options, irGroupCommit: { token, plans: [] } };
publish();
await new Promise((r) => setTimeout(r, 600));
const providers = JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
ok("旧批量方案不会改写 providers", JSON.stringify(providers.groups) === JSON.stringify([{ id: "g1", name: "现有组", routing: "IR/smart", placed: ["p/m", "p/m2"], members: ["p/m", "p/m2"] }]));
const created = Date.now() + 1;
options = { ...options, irGroupEdit: { token: created, create: true, ids: [], patch: {} } };
publish();
await waitFor(() => { const j = JSON.parse(readFileSync(join(WORK, ".ir-jobs.json"), "utf8")); return j.groupsEdit?.phase === "done" && j.groupsEdit?.token === created; }, "IR group create");
const afterCreate = JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
const made = afterCreate.groups.find((g) => /^ir-new[0-9]+$/.test(g.id));
ok("新建 ir- 路由组已写入", !!made);
ok("组顺序已写入", made && afterCreate.groupOrder.includes(made.id));
ok("写入前备份存在", readdirSync(join(WORK, "backups")).some((x) => x.startsWith("providers-") && x.endsWith(".json")));
ok("页面有当前组数据", readFileSync(join(WORK, "page", "data.js"), "utf8").includes('"currentGroups"'));
ok("并发写保护已接入", hostSource.includes("latest !== beforeText"));
await plugin.dispose();
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
