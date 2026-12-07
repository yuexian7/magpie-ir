// 0.7.2 的行为测试（全部离线，不碰 magpie、不联网）：
//   * 请求改成流式之后，SSE 增量、JSON 回退、HTTP 报错、超时、取消都能收尾；
//   * 指纹运行文件能被接手：宿主被杀后新宿主只补没拿到的那几条；
//   * 只有终局才记 token，取消有终局，参考库更新不会永远停在「更新中」；
//   * 两个上游开关各管各的（正文检测 / 错误处理互不牵连）；
//   * 设置页的日志路径行不会被挤成单字列。
import { createServer } from "node:http";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimRun, createRun, memoryStore, newOwner, runFingerprintRun, RUN_STALE_MS } from "./lib/fp-run.mjs";
import { askSample } from "./lib/fingerprint.mjs";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
async function waitFor(fn, name, ms = 8000) {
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

// ---------- 1. 单条请求：流式、JSON 回退、HTTP 报错、超时、取消 ----------
{
  let mode = "sse";
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ accept: req.headers.accept, body: JSON.parse(body || "{}") });
      if (mode === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = (obj) => res.write("data: " + JSON.stringify(obj) + "\n\n");
        frame({ model: "p/m", choices: [{ delta: { content: "答案" } }] });
        setTimeout(() => {
          frame({ choices: [{ delta: { content: "是 42 和 7。" } }] });
          res.write("data: [DONE]\n\n");
          res.end();
        }, 20);
        return;
      }
      if (mode === "json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: "p/m", choices: [{ message: { content: "答案是 5。" }, finish_reason: "stop" }] }));
        return;
      }
      if (mode === "http500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "上游炸了" } }));
        return;
      }
      if (mode === "cut") {
        // 半截流：没有 [DONE] 也没有 finish_reason，不能当结果算。
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "答案" } }] }) + "\n\n");
        res.end();
        return;
      }
      // hang：什么都不回，测超时
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const challenge = { prompt: "算一下", expected_count: 3 };

  const sse = await askSample({ url, model: "p/m", challenge, timeoutMs: 5000 });
  eq("流式请求成功", sse.ok, true);
  eq("增量拼成完整回答", sse.text, "答案是 42 和 7。");
  ok("回答里有可数的数字", sse.numbers >= 1);
  eq("带回上游实际模型", sse.response_model, "p/m");
  ok("请求体要求流式", seen[0] && seen[0].body.stream === true);
  ok("请求头接收事件流", String(seen[0] && seen[0].accept).includes("text/event-stream"));

  mode = "json";
  const json = await askSample({ url, model: "p/m", challenge, timeoutMs: 5000 });
  eq("非流式回退也能读", [json.ok, json.text, json.numbers], [true, "答案是 5。", 1]);

  mode = "http500";
  const bad = await askSample({ url, model: "p/m", challenge, timeoutMs: 5000 });
  eq("HTTP 报错不算成功", bad.ok, false);
  ok("报错带状态码与原因", /HTTP 500/.test(bad.error) && /上游炸了/.test(bad.error));

  mode = "cut";
  const cut = await askSample({ url, model: "p/m", challenge, timeoutMs: 5000 });
  eq("半截流不当作结果", cut.ok, false);
  ok("半截流说明原因", /提前结束/.test(cut.error));

  mode = "hang";
  const slow = await askSample({ url, model: "p/m", challenge, timeoutMs: 300 });
  eq("超时不算成功", slow.ok, false);
  ok("超时说明上限", /没有返回/.test(slow.error));

  mode = "hang";
  const ac = new AbortController();
  const pending = askSample({ url, model: "p/m", challenge, signal: ac.signal, timeoutMs: 5000 });
  setTimeout(() => ac.abort(), 60);
  const aborted = await pending;
  eq("取消不算成功", aborted.ok, false);
  ok("取消说明是取消", /已取消|abort/i.test(aborted.error));

  server.close();
}

// ---------- 2. 运行文件：接手后只补没拿到的那几条 ----------
{
  const ch = (n) => ({ prompt: "第 " + n + " 题", expected_count: 2 });
  const challenges = [[ch(1), ch(2), ch(3)]];
  const store = memoryStore();
  const ownerA = newOwner(1001);
  const claimedA = await claimRun(store, { token: 7_000_000_001, owner: ownerA, meta: { providerId: "p", modelId: "m" }, challenges });
  eq("新建运行状态是 running", claimedA.run.phase, "running");
  eq("三条样本都在队列里", claimedA.run.rounds[0].samples.map((s) => s.state), ["queued", "queued", "queued"]);

  const asksA = [];
  const acA = new AbortController();
  const outA = runFingerprintRun({
    store, run: claimedA.run, owner: ownerA, tries: 2, signal: acA.signal,
    ask: async ({ index, signal }) => {
      asksA.push(index + 1);
      if (index === 0) return { ok: true, text: "答案是 42 和 7", numbers: 2 };
      // 2、3 号请求发出后宿主被杀：这里永远不会自己结束，只能被 abort。
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 60000);
        if (timer.unref) timer.unref();
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { ok: false, error: "已取消" };
    },
    analyze: () => ({ decision: "scored", used_outputs: 1, results: [{ model: "x", display_name: "X", score: 1 }] }),
  });

  const half = await waitFor(async () => {
    const run = await store.read();
    return run && run.rounds[0].samples[0].state === "done" && run.rounds[0].samples.every((s) => s.state !== "queued") ? run : null;
  }, "第一条样本落盘");
  eq("成功的那条已经写好", half && half.rounds[0].samples[0].state, "done");
  eq("还在飞的两条记成 running", half && half.rounds[0].samples.map((s) => s.state), ["done", "running", "running"]);

  // 心跳还在，别人不能抢：这正是「两个宿主不会同时发同一题」的保证。
  const alive = await claimRun(store, { token: 7_000_000_001, owner: newOwner(1002), meta: {} });
  eq("心跳新鲜时不许接手", [alive.owned, alive.reason], [false, "alive"]);
  const newer = await claimRun(store, { token: 1, owner: newOwner(1003), meta: {} });
  eq("旧 token 不许覆盖新运行", [newer.owned, newer.reason], [false, "newer"]);

  // 假装心跳过期（宿主被杀）：新宿主接手，跑着的样本退回队列。
  const stale = await store.read();
  stale.owner.at = Date.now() - RUN_STALE_MS - 5000;
  await store.write(stale);
  const ownerB = newOwner(1004);
  const claimedB = await claimRun(store, { token: 7_000_000_001, owner: ownerB, meta: {}, challenges: [] });
  eq("心跳过期可以接手", claimedB.owned, true);
  eq("接手时标出 takeover", claimedB.takeover, true);
  eq("跑到一半的样本退回队列", claimedB.run.rounds[0].samples.map((s) => s.state), ["done", "queued", "queued"]);

  const asksB = [];
  const progress = [];
  const outB = await runFingerprintRun({
    store, run: claimedB.run, owner: ownerB, tries: 2,
    ask: async ({ index }) => { asksB.push(index + 1); return { ok: true, text: "答案是 42 和 7", numbers: 2 }; },
    analyze: (outputs) => ({ decision: "scored", used_outputs: outputs.length, results: [{ model: "x", display_name: "X", score: 0.9 }] }),
    onProgress: (p) => progress.push(p),
  });
  eq("只补了没拿到的两条", asksB, [2, 3]);
  eq("接手后三条都完成", outB.samples.map((s) => s.ok), [true, true, true]);
  eq("没有重复比对同一轮", outB.analyses.length, 1);
  ok("接手后的进度按请求计数", progress.some((p) => p.requestsTotal === 3 && p.round === 1));
  eq("跑完写成 done", (await store.read()).phase, "done");

  // 原宿主后来才醒过来：它的回调不能把新宿主的进度盖掉。
  acA.abort();
  const lateA = await outA;
  eq("被接手的旧运行标记取消", lateA.cancelled, true);
  eq("旧宿主没有覆盖新结果", (await store.read()).phase, "done");
  eq("旧宿主只发过第一轮的三条", asksA, [1, 2, 3]);
}

// ---------- 3. 宿主：接着跑、取消有终局、参考库不卡住、开关各管各的 ----------
const SRC = dirname(fileURLToPath(import.meta.url));
{
  const WORK = mkdtempSync(join(tmpdir(), "ir-v072-"));
  const CFG = join(WORK, "cfg");
  mkdirSync(CFG);
  for (const f of ["host.js", "routing-core.mjs", "package.json"]) cpSync(join(SRC, f), join(WORK, f));
  for (const d of ["lib", "page", "vendor"]) cpSync(join(SRC, d), join(WORK, d), { recursive: true });
  for (const f of ["data.js", "data-version.js", "jobs.js", "fingerprints.js"]) {
    const p = join(WORK, "page", f);
    if (existsSync(p)) rmSync(p, { force: true });
  }
  const write = (name, value) => writeFileSync(join(CFG, name), JSON.stringify(value, null, 2));
  write("providers.json", { providers: [{ id: "p", models: ["m"] }], groups: [], groupOrder: [] });
  write("plugin-providers.json", [{ id: "p", name: "P", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "M", rate: 1 }] }]);
  write("quotas.json", { "p/a": { quota: { plan: "订阅", windows: [{ name: "通用", limit: 1000, amount: 1000, display: "已用 1000 / 1000 积分" }] } } });
  write("quota-history.json", {});
  write("credits-daily.json", {});
  write("settings.json", {});
  writeFileSync(join(CFG, "usage.jsonl"), "", "utf8");

  // 假网关：回答一段带数字的 SSE；慢速模式下先拖一会儿，方便测取消。
  // 0.7.5 起宿主会先 GET /v1/magpie/accounts 拿 pin，再带 pin 发题；
  // 这里只把 POST 计进 hits（「发了几道题」）。
  let hits = 0, delay = 0;
  const pins = [];
  const server = createServer((req, res) => {
    if (req.method === "GET" && String(req.url || "").startsWith("/v1/magpie/accounts")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ provider: "p", id: "a1", pin: "p/a1", label: "a", user: "a", on: true, models: [{ id: "p/m" }] }] }));
      return;
    }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      hits++;
      pins.push(req.headers["x-magpie-account"]);
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ model: "p/m", choices: [{ delta: { content: "答案是 42 和 7。" } }] }) + "\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
      }, delay);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gateway = "http://127.0.0.1:" + server.address().port;

  const detector = {
    builtAt: "2027-01-01T00:00:00.000Z",
    analyze: (outputs) => ({
      decision: "scored", used_outputs: outputs.length,
      results: [{ model: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", family: "deepseek", score: 0.9, probability: 0.9 }],
    }),
  };

  const T1 = 7_000_000_101;
  // 上一次宿主跑到一半被杀：一条已完成，两条还在飞。
  const halfRun = {
    v: 1, token: T1, providerId: "p", modelId: "m", modelName: "M", account: "",
    phase: "running", error: "", startedAt: T1, updatedAt: T1,
    owner: { id: "dead-host", pid: 1, at: T1 - 60_000 },
    rounds: [{
      index: 1,
      challenges: [
        { prompt: "第 1 题", expected_count: 2 },
        { prompt: "第 2 题", expected_count: 2 },
        { prompt: "第 3 题", expected_count: 2 },
      ],
      analysis: null,
      samples: [
        { state: "done", text: "答案是 42 和 7。", error: "", numbers: 2, ms: 120, tries: 1, firstByteMs: 30, expected_count: 2 },
        { state: "running", text: "", error: "", numbers: 0, ms: 0, tries: 1, firstByteMs: null, expected_count: 2 },
        { state: "queued", text: "", error: "", numbers: 0, ms: 0, tries: 0, firstByteMs: null, expected_count: 2 },
      ],
    }],
  };
  writeFileSync(join(WORK, ".ir-fp-run.json"), JSON.stringify(halfRun));

  let options = {
    disableModelLibrary: true,
    manualPollMs: 20,
    quotaPollMs: 60000,
    irRefreshAt: 0,
    fingerprintGateway: gateway,
    irFingerprint: { token: T1, providerId: "p", modelId: "m", modelName: "M", rounds: 1 },
    fpTestDetector: detector,
    schemes: [{ id: "builtin-endurance", name: "Smart", builtin: true, enabled: true, steps: [] }],
    settings: { upstreamGuard: true },
  };
  function publish() {
    const tmp = join(CFG, "plugins.tmp");
    // 测试注入的参考库只留在进程里：plugins.json 只装得下 JSON，
    // 把它写进去等于把 analyze 函数丢掉，测出来的就不是真的库了。
    const { fpTestDetector, ...plain } = options;
    writeFileSync(tmp, JSON.stringify({ plugins: [{ spec: WORK, options: plain }] }));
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
  const jobsOf = () => (readJson(join(WORK, ".ir-jobs.json")) || {});
  const stateOf = () => readJson(join(WORK, ".ir-state.json")) || {};

  // 3.1 接着跑：只补没拿到的两条，跑完写记录、清运行文件、记 token。
  const doneJob = await waitFor(() => { const j = jobsOf().fingerprint; return j && j.phase === "done" ? j : null; }, "指纹任务完成");
  eq("接手后任务写完成", doneJob && doneJob.token, T1);
  eq("只发了没拿到的那两条", hits, 2);
  ok("续跑的请求也带账号 pin", pins.length === 2 && pins.every((p) => decodeURIComponent(String(p || "")) === "p/a1"));
  // job 写成 done 之后才清运行文件、记 token，等这两步也走完再断言。
  await waitFor(() => (!existsSync(join(WORK, ".ir-fp-run.json")) ? true : null), "运行文件清掉");
  await waitFor(() => (stateOf().lastFingerprint === T1 ? true : null), "token 记下");
  ok("运行文件已清掉", !existsSync(join(WORK, ".ir-fp-run.json")));
  eq("终局才记 token", stateOf().lastFingerprint, T1);
  const fpScript = readFileSync(join(WORK, "page", "fingerprints.js"), "utf8");
  ok("记录写进指纹历史", /deepseek-v4\.1-flash/.test(fpScript));
  ok("记录里有 3 条样本", /"samples":\[/.test(fpScript) && (fpScript.match(/"expected_count":2/g) || []).length >= 3);
  ok("进度字段写到页面", /"requestsTotal":3/.test(readFileSync(join(WORK, "page", "jobs.js"), "utf8")) || /"requestsTotal":3/.test(JSON.stringify(jobsOf())));

  // 3.2 取消：跑到一半写取消意图，宿主应在下一次轮询里中断并收尾。
  const T2 = 7_000_000_102;
  delay = 3000;
  hits = 0;
  options = { ...options, irFingerprint: { token: T2, providerId: "p", modelId: "m", modelName: "M", rounds: 1 } };
  publish();
  await waitFor(() => (hits >= 3 ? true : null), "取消前的请求发出");
  options = { ...options, irFingerprintCancel: { token: T2 + 1, of: T2 } };
  publish();
  const cancelledJob = await waitFor(() => { const j = jobsOf().fingerprint; return j && j.token === T2 && j.phase === "cancelled" ? j : null; }, "取消收尾", 8000);
  ok("取消有终局", !!cancelledJob);
  eq("取消后记 token", stateOf().lastFingerprint, T2);
  ok("取消后没有留下运行文件", !existsSync(join(WORK, ".ir-fp-run.json")));

  await plugin.dispose();

  // 3.3 宿主死在收尾前：token 已记、job 还挂 running，重启后要给出明确结论。
  // 换个宿主实例（不 dispose 就写 state 会跟活宿主互相覆盖），正好等于「重启」。
  const T3 = 7_000_000_103;
  writeFileSync(join(WORK, ".ir-jobs.json"), JSON.stringify({ fingerprint: { phase: "running", token: T3, updatedAt: Date.now() } }));
  writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify({ lastFingerprint: T3 }));
  options = { ...options, irFingerprint: { token: T3, providerId: "p", modelId: "m", rounds: 1 } };
  delete options.irFingerprintCancel;
  publish();
  const plugin2 = (await import(pathToFileURL(join(WORK, "host.js")).href + "?v=2")).default({ directory: CFG }, options);
  const reconciled = await waitFor(() => { const j = jobsOf().fingerprint; return j && j.token === T3 && j.phase === "error" ? j : null; }, "旧任务收尾", 6000);
  ok("半途而废的任务给出结论", !!reconciled && /重启/.test(reconciled.error || ""));
  await plugin2.dispose();

  // 3.4 参考库更新被连续打断：到次数就停，不再永远「更新中」。
  const T4 = 7_000_000_104;
  writeFileSync(join(WORK, ".ir-jobs.json"), JSON.stringify({ fpbank: { phase: "running", token: T4, updatedAt: Date.now() } }));
  writeFileSync(join(WORK, ".ir-state.json"), JSON.stringify({ lastFingerprint: T3, lastFpBankToken: 0, fpBankTries: { token: T4, n: 4 } }));
  options = { ...options, irFpBankRefreshAt: T4 };
  publish();
  const plugin3 = (await import(pathToFileURL(join(WORK, "host.js")).href + "?v=3")).default({ directory: CFG }, options);
  const bankJob = await waitFor(() => { const j = jobsOf().fpbank; return j && j.token === T4 && j.phase === "error" ? j : null; }, "参考库收尾", 6000);
  ok("参考库失败有结论", !!bankJob && /中断|失败/.test(bankJob.error || ""));
  await waitFor(() => (stateOf().lastFpBankToken === T4 ? true : null), "参考库 token 落盘");
  eq("参考库 token 被记下", stateOf().lastFpBankToken, T4);
  ok("没有真的去下载", !existsSync(join(WORK, ".ir-fp-data.bin")));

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
  server.close();
}

// ---------- 4. 页面：开关各写各的、日志行不再被挤成单字列 ----------
{
  const app = readFileSync(join(SRC, "page", "app.js"), "utf8");
  const css = readFileSync(join(SRC, "page", "app.css"), "utf8");
  ok("页面按显式值读错误处理开关", app.includes("const messageOn=st.messageGuard===true;"));
  ok("去掉两个开关的联动分支", !app.includes("第一次点击必须是“关”"));
  ok("日志行有完整路径提示", app.includes('title:state.logFile||""'));
  ok("日志行标签保留最小宽度", /\.set-row \.lbl \{[^}]*min-width: 12ch/.test(css));
  ok("日志值可以省略而不撑开", /\.set-row \.val \{[^}]*text-overflow: ellipsis/.test(css));
  ok("进度按请求显示", app.includes("已返回") && app.includes("个请求"));
  ok("宿主没回音时有提示", app.includes("正在尝试恢复"));
  ok("取消有上限", app.includes("fpState.cancelTimer"));
}

console.log(pass + " pass / " + fail + " fail");
process.exit(fail ? 1 : 0);
