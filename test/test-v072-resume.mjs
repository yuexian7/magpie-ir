// 0.7.2 的行为测试（全部离线，不碰 magpie、不联网）：
//   * 上游异常的两个开关各管各的（正文检测 / 错误处理互不牵连）；
//   * 参考库更新被连续打断时到次数就停，不再永远「更新中」；
//   * 只有终局才记 token，取消有终局；
//   * 设置页的日志路径行不会被挤成单字列。
//
// 指纹发题方式已换成「本机 DSH 的 IR连接（DIC）聊天会话」，本文件不再覆盖发题。
import { createServer } from "node:http";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
async function waitFor(fn, name, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    let value = null;
    try { value = await fn(); } catch { value = null; }
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  fail++; console.log("FAIL 超时", name);
  return null;
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

// ---------- 1. 宿主：参考库更新被打断就停、两个上游开关各管各的 ----------
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
{
  const WORK = mkdtempSync(join(tmpdir(), "ir-v072-"));
  const CFG = join(WORK, "cfg");
  mkdirSync(CFG);
  for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
  for (const d of ["lib", "page", "vendor"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
  for (const f of ["data.js", "data-version.js", "jobs.js", "fingerprints.js"]) {
    const p = join(WORK, "page", f);
    if (existsSync(p)) renameSync(p, p + ".fixture-original");
  }
  const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
  write("providers.json", { providers: [{ id: "p", models: ["m"] }], groups: [], groupOrder: [] });
  write("plugin-providers.json", [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] }]);
  write("quotas.json", { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 1000, display: "已用 1000 / 1000 积分" }] } } });
  write("quota-history.json", {});
  write("credits-daily.json", {});
  write("settings.json", {});
  writeFileSync(join(CFG, "usage.jsonl"), "", "utf8");

  // 3.4 参考库更新被连续打断：到次数就停，不再永远「更新中」。
  const T4 = 7_000_000_104;
  writeFileSync(join(WORK, ".ir-jobs.json"), JSON.stringify({ fpbank: { phase: "running", token: T4, updatedAt: Date.now() } }));
  writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify({ lastFingerprint: 0, lastFpBankToken: 0, fpBankTries: { token: T4, n: 4 } }));
  let options = { disableModelLibrary: true, manualPollMs: 20, quotaPollMs: 60000, irRefreshAt: 0, irFpBankRefreshAt: T4,
    schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }], settings: { upstreamGuard: true } };
  const publish = () => writeFileSync(join(CFG, "plugins.json"), JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  publish();
  const plugin3 = (await import(pathToFileURL(join(WORK, "host.js")).href + "?v=3")).default({ directory: CFG }, options);
  const jobsOf = () => readJson(join(WORK, ".ir-jobs.json")) || {};
  const stateOf = () => readJson(join(WORK, ".ir-state.json")) || {};
  const bankJob = await waitFor(() => { const j = jobsOf().fpbank; return j && j.token === T4 && j.phase === "error" ? j : null; }, "参考库收尾", 6000);
  ok("参考库失败有结论", !!bankJob && /中断|失败/.test(bankJob.error || ""));
  await waitFor(() => (stateOf().lastFpBankToken === T4 ? true : null), "参考库 token 落盘");
  eq("参考库 token 被记下", stateOf().lastFpBankToken, T4);

  // 3.5 两个上游开关各管各的。
  const routingText = () => readFileSync(join(WORK, "routing.mjs"), "utf8");
  const guardOf = () => {
    const m = /"guard":(\{[^}]*\})/.exec(routingText());
    return m ? JSON.parse(m[1]) : null;
  };
  const onlyContent = await waitFor(() => { const g = guardOf(); return g && g.enabled === true && g.messageEnabled === false ? g : null; }, "只开正文检测", 6000);
  ok("只开正文检测时不带错误处理", !!onlyContent);
  options = { ...options, settings: { upstreamGuard: false, messageGuard: true } };
  publish();
  const onlyMessage = await waitFor(() => { const g = guardOf(); return g && g.enabled === false && g.messageEnabled === true ? g : null; }, "只开错误处理", 6000);
  ok("只开错误处理时正文检测仍关着", !!onlyMessage);
  await plugin3.dispose();
}

// ---------- 4. 页面：开关各写各的、日志行不再被挤成单字列 ----------
{
  const app = readFileSync(join(SRC, "page", "app.js"), "utf8");
  const css = readFileSync(join(SRC, "page", "app.css"), "utf8");
  ok("页面按显式值读错误处理开关", app.includes("const messageOn=st.messageGuard===true;"));
  ok("去掉两个开关的联动分支", !app.includes("第一次点击必须是“关”"));
  ok("日志行只给打开按钮、不显示路径", app.includes('data-open-log-dir') && app.includes('irOpenLogDir:Date.now()') && !app.includes('title:state.logFile||""'));
  ok("日志行标签保留最小宽度", /\.set-row \.lbl \{[^}]*min-width: 12ch/.test(css));
  ok("日志值可以省略而不撑开", /\.set-row \.val \{[^}]*text-overflow: ellipsis/.test(css));
  ok("进度按请求显示", app.includes("已返回") && app.includes("个请求"));
  // 0.20.4 起：断线会自动尝试恢复，页面不再说「不会自动重试」。
  ok("后台没回音时可取消且断线会自动恢复", !app.includes("不会自动重试") && app.includes("连接中断，正在尝试恢复"));
  ok("取消有上限", app.includes("fpState.cancelTimer"));
}

console.log(pass + " pass / " + fail + " fail");
process.exit(fail ? 1 : 0);
