import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-v073-provider-"));
const CFG = join(WORK, "cfg"); mkdirSync(CFG);
try {
  for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
  for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
  for (const f of ["data.js", "data-version.js", "jobs.js", "fingerprints.js"]) rmSync(join(WORK, "page", f), { force: true });
  const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
  write("providers.json", { providers: [
    { id: "qoder-cn-plugin", name: "", models: ["qmodel_38max", "qfmodel"] },
    { id: "qoder-plugin", name: "", models: ["qfmodel"] },
  ], groups: [
    { id: "empty", name: "Empty", placed: [], members: [] },
    { id: "all", name: "All", placed: [], members: [], match: ["*"] },
  ], groupOrder: ["empty", "all"] });
  write("plugin-providers.json", [{ id: "qwenwork", name: "QwenWork", signedIn: true,
    accounts: [{ accountId: "phone" }], models: [{ id: "flash", name: "Flash", rate: 1 }] }]);
  write("quotas.json", { "qoder-cn-plugin/acct": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 1000, display: "1000 积分" }] } } });
  write("quota-history.json", {}); write("credits-daily.json", {}); write("settings.json", {});
  writeFileSync(join(CFG, "usage.jsonl"), JSON.stringify({ provider: "qoder-cn-plugin", providerAccount: "acct", served: "qfmodel",
    t: new Date().toISOString(), in: 1200, out: 300, cache_read: 0, cache_write: 0, ms: 900, ttft_ms: 400, credits: 1.5 }) + "\n");
  const options = { disableModelLibrary: true, manualPollMs: 20, quotaPollMs: 60000, irRefreshAt: 0,
    schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }], settings: {} };
  writeFileSync(join(CFG, "plugins.json"), JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default({ directory: CFG }, options);
  const payload = () => { const text = readFileSync(join(WORK, "page", "data.js"), "utf8"); const marker = "window.__IR_DATA__ = "; return JSON.parse(text.slice(text.indexOf(marker) + marker.length).trim().slice(0, -1)); };
  let data;
  for (let i = 0; i < 200; i++) {
    // data.js is staged before the middleware. data-version.js is the actual
    // commit signal for the pair; observing data alone races the subsequent rename.
    if (existsSync(join(WORK, "page", "data-version.js")) && existsSync(join(WORK, "page", "data.js"))) {
      data = payload();
      if (data.rows?.some((r) => r.providerId === "qoder-cn-plugin")) break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(data);
  const cn = data.rows.find((r) => r.providerId === "qoder-cn-plugin");
  const legacy = data.rows.find((r) => r.providerId === "qoder-plugin");
  // 显示名一律由 magpie 自己的数据推导：旧插件 ID 去掉 -plugin 后缀后
  // 找不到对应的新 ID，就用 providers.json 里的名字，都拿不到才用 ID 本身。
  // 绝不再按 ID 写死映射（以前 qoder-plugin 被硬编码成 QwenWork）。
  assert.equal(cn.providerName, "qoder-cn-plugin");
  assert.equal(legacy.providerName, "qoder-plugin");
  assert.equal(cn.providerName.includes("QwenWork"), false, "显示名不能是写死的旧供应商名");
  assert.equal(cn.account, "acct");
  const qf = cn.models.find((m) => m.id === "qfmodel");
  assert.ok(qf.tokens > 0, "usage tokens must reach the legacy account row");
  assert.equal(data.routingData.modelInfo["qoder-cn-plugin|qfmodel"].ttft, 400);
  // 300 输出 token /（900ms - 400ms 首字）= 600 token/s
  assert.equal(data.routingData.modelInfo["qoder-cn-plugin|qfmodel"].tps, 600);
  assert.equal(data.previewGroups.find((g) => g.id === "empty").models.length, 0);
  const all = data.currentGroups.find((g) => g.id === "all");
  assert.ok(all.modelCount > 0, "match: * 组必须显示真实模型数，而不是 0");
  assert.equal(all.modelCount, data.previewGroups.find((g) => g.id === "all").models.length);
  const generated = readFileSync(join(WORK, "routing.mjs"), "utf8");
  assert.equal(generated.includes("图片内容（此前已识别"), false);
  assert.equal(generated.includes("DATA.images"), false);
  assert.equal(generated.includes("export function onRequest"), true, "压缩接管由网关中间件 onRequest 完成");
  assert.ok(generated.includes("compactTarget"));
  assert.ok(JSON.parse(readFileSync(join(WORK, "package.json"), "utf8")).magpie.hooks);
  await plugin.dispose();
  console.log("provider identity, account samples, TTFT and generated middleware ok");
} finally { rmSync(WORK, { recursive: true, force: true }); }
