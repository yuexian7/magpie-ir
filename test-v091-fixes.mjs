// 0.9.1 回归（全部离线）：
//   * 压缩组保存前先清空成员，被删掉的模型不会留在组里；保存 token 写成功后才记；
//   * 供应商显示名一律由 magpie 数据推导，旧插件 ID 不再被写死成别的名字；
//   * 指纹取消不再被终局挡住，进度写失败不会掐断正在飞的请求；
//   * 插件界面文案不再出现被审掉的生硬术语。
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));

// ---------- 1. 压缩组：先清空再写入 ----------
{
  const WORK = mkdtempSync(join(tmpdir(), "ir-v091-compress-"));
  const CFG = join(WORK, "cfg");
  mkdirSync(CFG);
  for (const f of ["host.js", "routing-core.mjs", "hooks.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
  for (const d of ["lib", "page"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
  const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
  // 组里先塞 18 个模型，用户这次只留 2 个：残留必须被清掉。
  const stale = Array.from({ length: 18 }, (_, i) => "p/old" + i);
  write("providers.json", {
    providers: [{ id: "p" }],
    groups: [{ id: "ir-compress", name: "IR 压缩模型", note: "IR 插件：上下文压缩模型（自动维护）",
      routing: "magpie-intelligent-routing/IRCompact", members: stale, placed: stale, match: [], rules: [] }],
    groupOrder: ["ir-compress"],
  });
  write("plugin-providers.json", [{ id: "p", name: "Provider", accounts: [{ accountId: "a" }], models: [
    { id: "m0", name: "M0", rate: 1 }, { id: "m1", name: "M1", rate: 1 },
  ] }]);
  write("quotas.json", {});
  write("quota-history.json", {});
  write("credits-daily.json", {});
  write("settings.json", {});
  write("usage.jsonl", "");
  writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify({ compressModels: stale, lastKey: "", lastConfigKey: "" }));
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
  const providers = () => JSON.parse(readFileSync(join(CFG, "providers.json"), "utf8"));
  async function waitFor(fn, name, ms = 8000) {
    const start = Date.now();
    for (;;) { try { if (await fn()) return; } catch {} if (Date.now() - start > ms) throw new Error("timeout " + name); await new Promise((r) => setTimeout(r, 40)); }
  }
  await waitFor(() => existsSync(join(WORK, "routing.mjs")), "boot routing");
  const token = Date.now() + 1;
  Object.assign(options, { irCompressRule: { token, enabled: true, models: ["p/m0", "p/m1"] } });
  publish();
  await waitFor(() => {
    const g = (providers().groups || []).find((x) => x.id === "ir-compress");
    return g && Array.isArray(g.members) && g.members.length === 2;
  }, "compress group rewritten");
  const g = (providers().groups || []).find((x) => x.id === "ir-compress");
  assert.deepEqual(g.members, ["p/m0", "p/m1"], "旧成员必须被清掉，只留这次勾选的");
  assert.deepEqual(g.placed, ["p/m0", "p/m1"], "placed 也要一起换掉");
  assert.deepEqual(g.match, [], "match 要清空");
  for (const s of stale) assert.equal(g.members.includes(s), false, "残留模型仍在组里: " + s);
  assert.equal(g.members.includes("p/m0"), true, "本次勾选的模型必须留下");
  // 保存成功的 token 要记进状态：否则每次轮询都会重写一遍。
  await waitFor(() => {
    const st = JSON.parse(readFileSync(join(WORK, ".ir-state.json"), "utf8"));
    return Number(st.lastCompressToken) >= token;
  }, "compress token recorded");
  const st = JSON.parse(readFileSync(join(WORK, ".ir-state.json"), "utf8"));
  assert.equal(Number(st.lastCompressToken) >= token, true, "保存成功后必须记住 token");
  assert.deepEqual(st.compressModels, ["p/m0", "p/m1"], "状态里的模型清单要跟着换");
}


// ---------- 1b. 已失效的模型引用在保存时被清掉 ----------
{
  const WORK = mkdtempSync(join(tmpdir(), 'ir-v091-dead-'));
  const CFG = join(WORK, 'cfg');
  mkdirSync(CFG);
  for (const f of ['host.js', 'routing-core.mjs', 'hooks.mjs', 'package.json']) cpSync(join(SRC, f), join(WORK, f));
  for (const d of ['lib', 'page']) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
  const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
  // 真实 providers.json 的 providers[].models 就是用户勾选的模型；供应商目录只是
  // 型号表。清理压缩组必须以启用清单为准，所以 fixture 要按真实形状写。
  write('providers.json', { providers: [{ id: 'p', models: ['m0'] }], groups: [], groupOrder: [] });
  write('plugin-providers.json', [{ id: 'p', name: 'Provider', accounts: [{ accountId: 'a' }], models: [
    { id: 'm0', name: 'M0', rate: 1 },
  ] }]);
  write('quotas.json', {});
  write('quota-history.json', {});
  write('credits-daily.json', {});
  write('settings.json', {});
  write('usage.jsonl', '');
  writeFileSync(join(WORK, '.ir-state.json'), JSON.stringify({ compressModels: [], lastKey: '', lastConfigKey: '' }));
  const options = {
    disableModelLibrary: true, manualPollMs: 20, slowMs: 100000, irRefreshAt: 0,
    schemes: [{ id: 'builtin', name: 'Smart', builtin: true, enabled: true, steps: [] }],
    settings: {},
  };
  function publish() {
    const tmp = join(CFG, 'plugins.tmp');
    writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options }] }));
    const dest = join(CFG, 'plugins.json');
    for (let i = 0; ; i++) {
      try { renameSync(tmp, dest); return; } catch (e) {
        if (i >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
        const until = Date.now() + 25; while (Date.now() < until) {}
      }
    }
  }
  publish();
  await import(pathToFileURL(join(WORK, 'host.js')).href).then((m) => m.default({ directory: CFG }, options));
  const providers = () => JSON.parse(readFileSync(join(CFG, 'providers.json'), 'utf8'));
  async function waitFor(fn, name, ms = 8000) {
    const start = Date.now();
    for (;;) { try { if (await fn()) return; } catch {} if (Date.now() - start > ms) throw new Error('timeout ' + name); await new Promise((r) => setTimeout(r, 40)); }
  }
  await waitFor(() => existsSync(join(WORK, 'routing.mjs')), 'boot routing');
  const token = Date.now() + 1;
  Object.assign(options, { irCompressRule: { token, enabled: true, models: ['p/m0', 'p/m1'] } });
  publish();
  await waitFor(() => {
    const gg = (providers().groups || []).find((x) => x.id === 'ir-compress');
    return gg && Array.isArray(gg.members);
  }, 'compress group written');
  const gg = (providers().groups || []).find((x) => x.id === 'ir-compress');
  assert.deepEqual(gg.members, ['p/m0'], '已经下架的模型必须被剔除，页面渲染不出来所以用户没法取消勾选');
  assert.equal(gg.members.includes('p/m1'), false, '失效模型还在组里');
  // 状态是 providers.json 写成功之后才提交的：等 token 记下来再断言，
  // 否则会读到上一次的旧状态（竞态）。
  await waitFor(() => {
    const st = JSON.parse(readFileSync(join(WORK, '.ir-state.json'), 'utf8'));
    return Number(st.lastCompressToken) >= token;
  }, 'compress token recorded');
  const st2 = JSON.parse(readFileSync(join(WORK, '.ir-state.json'), 'utf8'));
  assert.deepEqual(st2.compressModels, ['p/m0'], '状态里也不能留着失效模型');
}
// ---------- 2. 供应商显示名不再写死 ----------
{
  const hostSrc = readFileSync(join(SRC, "host.js"), "utf8");
  assert.equal(/LEGACY_PROVIDER_DISPLAY/.test(hostSrc), false, "写死的供应商名映射必须删掉");
  assert.equal(/"qoder-plugin"\s*:/.test(hostSrc), false, "不能写死旧插件 ID");
  assert.equal(/"qwenwork"\s*:/.test(hostSrc), false, "不能写死供应商名");
  const appSrc = readFileSync(join(SRC, "page", "app.js"), "utf8");
  assert.equal(/QwenWork/.test(appSrc), false, "页面上不能写死供应商名");
}

// ---------- 3. 指纹：进度写失败不掐断请求；取消不被终局挡住 ----------
{
  const svc = readFileSync(join(SRC, "lib", "fp-service.mjs"), "utf8");
  assert.equal(/ac\.abort\('storage error'\)/.test(svc), false, "磁盘异常不能当成中止信号");
  const host = readFileSync(join(SRC, "lib", "fp-host.mjs"), "utf8");
  const cancelAt = host.indexOf("cancel?.of");
  const terminalAt = host.indexOf("if(terminal(root,token)) return harvest");
  assert.equal(cancelAt > 0 && terminalAt > 0, true, "取消分支必须存在");
  assert.equal(cancelAt < terminalAt, true, "取消判断必须排在终局判断之前，否则按了没反应");
  assert.equal(/workerAlive/.test(host), true, "判断进程是否还活着要看进程本身");
  const appSrc = readFileSync(join(SRC, "page", "app.js"), "utf8");
  assert.equal(/if \(job\.phase !== "running" \|\| !job\.token\) return;/.test(appSrc), false,
    "取消不能因为阶段不是运行中就静默返回");
}

// ---------- 4. 界面文案不再出现被审掉的生硬术语 ----------
{
  // 0.12.1 指纹结果明确区分参考库内候选与真实身份，这两个术语不再禁用。
  const banned = [ "能力指数", "归一化", "折算", "口径", "兜底", "宿主", "钉死", "避让",
    "反算修正", "约耗", "承接压缩", "数选题", "本地覆盖", "桥接服务", "压缩接管", "显式保存",
    "硬拒绝", "错误包装", "改道", "内联"];
  for (const f of ["page/app.js", "page/index.html", "page/fp-launch.js"]) {
    const txt = readFileSync(join(SRC, f), "utf8");
    // 只看用户可见的字符串字面量与 HTML 文本，注释不计入。
    const visible = txt
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join("\n");
    for (const word of banned) {
      assert.equal(visible.includes(word), false, f + " 里仍有生硬术语: " + word);
    }
  }
  // 必须保住的词不能被误改。
  const appSrc = readFileSync(join(SRC, "page", "app.js"), "utf8");
  for (const keep of ["模型", "账号", "供应商", "额度", "请求", "路由组", "压缩", "magpie"]) {
    assert.equal(appSrc.includes(keep), true, "必须保留的词不见了: " + keep);
  }
}

console.log("v0.9.1 regressions ok");
