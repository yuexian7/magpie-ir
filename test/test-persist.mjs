// 页面配置往返：类型覆盖、适用额度、总额度选择都要能存进去、读回来。
// magpie 的 options.set 是整份替换，任何一项丢了都会让用户重开插件后前功尽弃。
//
// key 的组成（见 lib/endurance.mjs）：
//   类型覆盖  providerId|accountId|modelId  →  { type }
//   适用额度  providerId|accountId|modelId  →  { scope, windows }
//   总额度    providerId|accountId          →  窗口 id（如 "w0"）
//
// 为什么要在临时目录里跑：host 把结果写到「自己所在目录」的 page/data.js，
// 而真实的 magpie 进程每 30 秒也会写同一份文件。直接读会被它覆盖，
// 测试就会时对时错。复制一份插件到临时目录，各写各的，结果才确定。
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Isolate the *configuration* as well as the plugin output. With the real
// plugins.json, the watcher legitimately replaces the fixture options at any time.
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), "ir-persist-"));
const CFG = join(WORK, "cfg"); mkdirSync(CFG); mkdirSync(join(WORK, "page"));
for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
cpSync(join(SRC, "lib"), join(WORK, "lib"), { recursive: true });
const save = (name, x) => writeFileSync(join(CFG, name), JSON.stringify(x));
const ACC = "sample-account", WB = "quota-account";
const TYPE_KEY = "dumate|" + ACC + "|kimi-k31", SCOPE_KEY = TYPE_KEY, QUOTA_KEY = "workbuddy|" + WB;
const providers = [{ id: "dumate", models: ["kimi-k31"] }, { id: "workbuddy", models: ["model-w"] }];
save("providers.json", { providers, groups: [] });
save("plugin-providers.json", providers.map((p,i) => ({ id:p.id, name:p.id, accounts:[{accountId:i ? WB : ACC}], models:p.models.map(id=>({id,name:id,rate:1})) })));
const window = (name, limit) => ({ name, limit, amount: limit, display: limit + " 积分" });
save("quotas.json", { ["dumate/"+ACC]:{quota:{plan:"试用", windows:[window("通用", 1000)]}}, ["workbuddy/"+WB]:{quota:{windows:[window("通用", 800), window("奖励", 200)]}} });
for (const f of ["quota-history.json", "credits-daily.json", "settings.json"]) save(f, {});
writeFileSync(join(CFG,"usage.jsonl"), "");

const opts = {
  disableModelLibrary: true,
  schemes: [{ id: "builtin-endurance", name: "IR智能路由", enabled: true, builtin: true, steps: [] }],
  typeOverrides: { [TYPE_KEY]: { type: "paid" } },
  scopes: { [SCOPE_KEY]: { scope: "timed", windows: [] } },
  quotaPicks: { [QUOTA_KEY]: "w0" },
  perUnitDefaults: { ["dumate|" + ACC]: 100 },
  settings: { hideEmpty: true },
};

const plugin = (await import(pathToFileURL(join(WORK, "host.js")).href)).default;
save("plugins.json", { plugins: [{ spec: WORK, options: opts }] });
const p = plugin({ directory: CFG }, opts);

// 等到 page/data.js 真的写出「带了我的配置」的那一版，而不是死等 4 秒。
// 固定等待在机器忙的时候会读到还没写完/上一版的文件，测试就时对时错。
const DATA = join(WORK, "page", "data.js");
function parse(s) {
  const m = s.match(/__IR_DATA__ = (\{[\s\S]*\});/);
  return m ? JSON.parse(m[1]) : null;
}
let j = null;
for (let i = 0; i < 120; i++) {
  await new Promise((r) => setTimeout(r, 250));
  try {
    const got = parse(readFileSync(DATA, "utf8"));
    // 等到「我的配置真的写进去了」那一版，而不是死等固定时间
    if (got && got.typeOverrides && got.typeOverrides[TYPE_KEY]) { j = got; break; }
  } catch {}
}
await p.dispose();
if (!j) {
  j = parse(readFileSync(DATA, "utf8")) || { rows: [] };
  console.log("警告：等到超时也没看到自己的配置写进 data.js");
}

let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };

// 1) 三项配置原样带回来
eq("类型覆盖带回来了", j.typeOverrides, opts.typeOverrides);
eq("适用额度带回来了", j.scopes, opts.scopes);
eq("总额度选择带回来了", j.quotaPicks, opts.quotaPicks);
eq("手动每单位基线带回来了", j.perUnitDefaults, opts.perUnitDefaults);

// 2) 类型覆盖真的生效
const r = j.rows.find((x) => x.providerId === "dumate");
const m = r && r.models.find((x) => x.id === "kimi-k31");
eq("类型覆盖改成了按量付费", m ? m.type : null, "paid");
eq("类型覆盖留了手动标记", m ? m.typeOverride : null, "paid");

// 3) 适用额度真的生效（这几项要真实账号存在才能断言，没有就跳过）
if (m) {
  eq("适用额度改成了限时", m.scope, "timed");
  eq("适用额度带回窗口列表", m.scopeWindows, []);
} else { console.log("跳过适用额度：这行不存在（设 IR_FIXTURE_ACC 指定本机账号）"); }

// 4) 总额度选择真的生效：WorkBuddy 用 w0，且额度锁定
const wb = j.rows.find((x) => x.providerId === "workbuddy" && x.account === QUOTA_KEY.slice("workbuddy|".length));
if (wb) {
  eq("总额度选择改成了 w0", wb.quotaPick, "w0");
  eq("总额度选择有锁定标记", wb.quotaLock, "w0");
  const q0 = wb.quotas.find((q) => q.id === "w0");
  eq("总剩余额度跟着 w0 走", wb.totalLeft, q0 ? q0.left : null);
} else { console.log("跳过 WorkBuddy：这行不存在"); }

// The fixture must exercise all persistence checks, even on a clean machine.
if (!m || !wb || pass + fail !== 11) throw new Error("synthetic persistence fixture incomplete");
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
