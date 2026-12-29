// 0.7.6 压缩模型接管回归（全部离线）：
//   * 识别真正的压缩请求（系统提示词 / 最后用户消息 / Codex trigger / 路径）；
//   * 原路由组为压缩指定具体模型时不接管；只有意图规则或只指向路由组的规则时改到插件压缩组；
//   * ircompact 按续航排序，免费/不限量优先；旧键 IRCompact 只作非枚举别名；
//   * 保存只维护插件自己的压缩组，撤掉 0.7.5 写过的旧规则，不碰用户规则。
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCompaction, compactTarget, hasCompactModelRule, restoreAskedModel } from "../lib/compact-route.mjs";
import { make } from "../routing-core.mjs";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const SYS = "You are a helpful AI assistant tasked with summarizing conversations.";
const CODE_SYS = "You are performing a CONTEXT CHECKPOINT COMPACTION.";

// ---------- 1. 识别 ----------
assert.equal(isCompaction({ model: "p/m", system: SYS, messages: [{ role: "user", content: "x" }] }, {}), true);
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: "普通问题" }] }, {}), false);
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: SYS + " 但只是引用" }] }, {}), false, "系统提示词才算");
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: "Your task is to create a detailed summary of the conversation so far" }] }, {}), true);
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: "前言 " + "x".repeat(2100) + "Your task is to create a detailed summary of the conversation so far" }] }, {}), false, "超出 2048 字节不认");
assert.equal(isCompaction({ model: "p/m", input: [{ type: "compaction_trigger" }] }, {}), true);
assert.equal(isCompaction({ model: "p/m", messages: [] }, { path: "/v1/responses/compact" }), true);
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: [{ type: "text", text: "You are now acting as a compaction engine for this AI coding assistant." }] }] }, {}), true);
assert.equal(isCompaction({ model: "p/m", messages: [{ role: "user", content: [{ type: "tool_result", content: SYS }] }] }, {}), false, "工具结果里的提示词不算");

// ---------- 2. 接管优先级 ----------
const intentOnly = { classifier: "x/decision", rules: [{ use: "group/ir-code", intent: "编程" }, { use: "group/ir-easy", intent: "问答" }] };
assert.equal(hasCompactModelRule(intentOnly), false, "意图规则不阻止压缩组接管");
assert.equal(hasCompactModelRule({ rules: [{ use: "group/ir-easy", compact: true }] }), false, "只指向路由组的压缩规则不算优先具体模型");
assert.equal(hasCompactModelRule({ rules: [{ use: "p/m", compact: true }] }), true, "优先具体模型的压缩规则保留");
assert.equal(hasCompactModelRule({ rules: [{ use: "p/m", compact: true, intent: "编程" }] }), false, "带意图条件的规则压缩时不会命中");
assert.equal(hasCompactModelRule({ rules: [{ use: "p/m", compact: true, pause: true }] }), false, "暂停规则不会命中");
assert.equal(hasCompactModelRule({ rules: [{ use: "group/ir-easy", more: ["p/m"], compact: true }] }), true, "规则还列出具体模型时保留");
const cfg = { enabled: true, group: "ir-compress", groupRules: ["g-user"], groups: { "g-user": "g-user", "用户组": "g-user" } };
const body = { model: "group/g-user", system: SYS, messages: [{ role: "user", content: "x" }] };
assert.equal(compactTarget(body, {}, cfg), "", "组级规则优先");
body.model = "group/g-user:high";
assert.equal(compactTarget(body, {}, cfg), "", "组级规则优先（带推理档后缀）");
body.model = "group/g-old";
assert.equal(compactTarget(body, {}, cfg), "group/ir-compress", "没有组级规则时接管");
body.model = "p/m";
assert.equal(compactTarget({ ...body, model: "p/m" }, {}, cfg), "group/ir-compress", "provider/model 也接管");
assert.equal(compactTarget({ model: "p/m", messages: [] }, {}, cfg), "", "普通请求不改");
assert.equal(compactTarget({ model: "p/m", system: SYS }, {}, { ...cfg, enabled: false }), "", "关闭不接管");
assert.equal(compactTarget({ model: "group/ir-compress", system: SYS }, {}, cfg), "", "不自己套自己");
const ctx = { state: {} };
const out = { model: "p/m", system: SYS };
const target = compactTarget(out, ctx, cfg);
assert.equal(target, "group/ir-compress");
ctx.state.irCompactAsked = out.model;
out.model = target;
restoreAskedModel({ message: { model: "group/ir-compress" } }, ctx);
assert.equal(ctx.state.irCompactAsked, "p/m");

// ---------- 3. 续航排序 ----------
const DATA = {
  providers: {},
  pools: { "group/ir-compress": {
    pa: { type: "paid", totalTokens: 100, left: 100 },
    pb: { type: "free", totalTokens: 10, left: 10 },
    pc: { type: "paid", totalTokens: 1000, left: 1000 },
    pd: { type: "paid", totalTokens: null, left: null },
  } },
  schemes: [{ slug: "Smart", enabled: true, steps: [{ billing: "any", account: "any", filter: "any", sort: "order" }] }],
};
const S = make(DATA);
assert.equal(typeof S.ircompact, "function");
assert.deepEqual(S.ircompact("group/ir-compress", [{ key: "pa" }, { key: "pb" }, { key: "pc" }, { key: "pd" }]), [1, 2, 0, 3]);
assert.equal(Object.keys(S).includes("ircompact"), true, "magpie 必须能枚举到压缩策略");
assert.equal(S.IRCompact, S.ircompact, "旧键 IRCompact 仍指回同一策略");
assert.equal(Object.keys(S).includes("IRCompact"), false, "旧键不出现在路由方式选择器里");

// ---------- 4. 宿主保存 ----------
const WORK = mkdtempSync(join(tmpdir(), "ir-v076-"));
const CFG = join(WORK, "cfg");
mkdirSync(CFG);
for (const f of ["host.js", "routing-core.mjs", "hooks.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
write("providers.json", {
  providers: [{ id: "p" }],
  groups: [
    { id: "g-user", name: "用户组", routing: "order", placed: ["p/m"], members: ["p/m"], rules: [{ compact: true, use: "p/m", more: ["p/m2"] }] },
    { id: "g-intent", name: "意图组", routing: "order", placed: ["p/m"], members: ["p/m"], classifier: "x/decision", rules: [
      { intent: "编程", use: "group/ir-code" },
      { intent: "问答", use: "group/ir-easy" },
      { compact: true, use: "group/ir-easy" },
    ] },
    { id: "g-old", name: "旧插件组", routing: "order", placed: ["p/m"], members: ["p/m"], rules: [{ compact: true, use: "p/m", more: ["p/m2"] }] },
  ],
  groupOrder: ["g-user", "g-intent", "g-old"],
});
write("plugin-providers.json", [{ id: "p", name: "Provider", accounts: [{ accountId: "a" }], models: [
  { id: "m", name: "M", rate: 1 }, { id: "m2", name: "M2", rate: 2 },
] }]);
write("quotas.json", { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 0, display: "1000 积分" }] } } });
write("quota-history.json", {});
write("credits-daily.json", {});
write("settings.json", {});
write("usage.jsonl", "");
writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify({
  compressRules: ["g-old|p/m|p/m2"],
  compressModels: ["p|a|m"],
  lastKey: "", lastConfigKey: "",
}));
const options = {
  disableModelLibrary: true, manualPollMs: 20, slowMs: 100000, irRefreshAt: 0,
  schemes: [{ id: "builtin", name: "Smart", builtin: true, enabled: true, steps: [] }],
  settings: {},
};
function publish() {
  const tmp = join(CFG, "plugins.tmp");
  writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  const dest = join(CFG, "plugins.json");
  for (let i = 0; ; i++) {
    try { renameSync(tmp, dest); return; } catch (e) {
      if (i >= 40 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      const until = Date.now() + 25; while (Date.now() < until) {}
    }
  }
}
publish();
await import(pathToFileURL(join(WORK, "host.js")).href).then((m) => m.default({ directory: CFG }, options));
async function waitFor(fn, name, ms = 8000) {
  const start = Date.now();
  for (;;) { try { if (await fn()) return; } catch {} if (Date.now() - start > ms) throw new Error("timeout " + name); await new Promise((r) => setTimeout(r, 40)); }
}
const providers = () => JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
await waitFor(() => existsSync(join(WORK, "routing.mjs")), "boot routing");
const token = Date.now() + 1;
Object.assign(options, { irCompressRule: { token, enabled: true, models: ["p/m", "p/m2"] } });
publish();
await waitFor(() => (providers().groups || []).some((g) => g.id === "ir-compress"), "compress group");
const after = providers();
const group = after.groups.find((g) => g.id === "ir-compress");
assert.deepEqual(group.members, ["p/m", "p/m2"]);
assert.deepEqual(group.placed, ["p/m", "p/m2"]);
assert.equal(group.routing, basename(WORK) + "/ircompact", "压缩组用实际插件目录前缀与小写策略键");
assert.equal(group.note, "IR 插件：上下文压缩模型（自动维护）");
assert.equal((group.rules || []).length, 0);
assert.equal(after.groups.find((g) => g.id === "g-old").rules.length, 0, "撤掉 0.7.5 写的旧规则");
assert.equal(after.groups.find((g) => g.id === "g-user").rules.length, 1, "用户规则不动");

await waitFor(() => readFileSync(join(WORK, "routing.mjs"), "utf8").includes('"group":"ir-compress"'), "compact routing data");
const generated = await import(pathToFileURL(join(WORK, "routing.mjs")).href + "?v=" + Date.now());
const made = { model: "p/other", system: SYS };
const c = { state: {} };
assert.equal(generated.onRequest(made, c), made);
assert.equal(made.model, "group/ir-compress");
assert.equal(c.state.irCompactAsked, "p/other");
const ev = generated.onEvent({ message: { model: "group/ir-compress" } }, c);
assert.equal(ev.message.model, "p/other", "回复模型还原成 agent 原请求");
assert.equal(generated.onEvent({ message: { model: "p/other" } }, { state: {} }), undefined, "普通事件仍交给上游检测");
const userGroup = { model: "group/g-user", system: SYS };
assert.equal(generated.onRequest(userGroup, { state: {} }), undefined);
assert.equal(userGroup.model, "group/g-user", "组级规则优先");
const oldGroup = { model: "group/g-old", system: SYS };
generated.onRequest(oldGroup, { state: {} });
assert.equal(oldGroup.model, "group/ir-compress", "旧规则撤掉后由插件接管");
const intentGroup = { model: "group/g-intent", system: SYS };
generated.onRequest(intentGroup, { state: {} });
assert.equal(intentGroup.model, "group/ir-compress", "意图规则与指向路由组的压缩规则都不阻止接管");

console.log("v0.7.6 compact regressions ok");
