// 指纹测试的「可续跑」运行状态。magpie 的插件宿主是所有插件共用的一个
// Bun 进程：任何插件写一次选项，magpie 就重启它，正在飞的请求跟着断掉。
// 指纹一轮要十几秒到两分钟，被打断是常态而不是意外。所以：
//   * 每拿到一条样本就落一次盘，接手的新宿主只补没拿到的那几条；
//   * 只有拿到终局（完成 / 取消 / 失败）才把 token 记成已处理；
//   * 运行的主人每 3 秒写一次心跳，别人据此判断它还在不在，
//     避免两个宿主同时给同一个模型发请求、白花两份额度。
import { readFile, rename, rm, writeFile } from "node:fs/promises";

export const RUN_VERSION = 1;
export const RUN_STALE_MS = 12_000;   // 主人心跳超过这么久没更新：可以接手
export const HEARTBEAT_MS = 3_000;    // 主人写心跳的间隔
export const SAMPLE_TRIES = 2;        // 一条样本最多发几次（被宿主重启打断也要再试一次）

export function newOwner(pid = 0) {
  return { id: Math.random().toString(36).slice(2, 10) + Date.now().toString(36), pid: Number(pid) || 0, at: Date.now() };
}

// ---------------------------------------------------------------- 存储
async function writeJsonAtomic(file, value) {
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(value), "utf8");
  for (let attempt = 0; ; attempt++) {
    try { await rename(tmp, file); return; }
    catch (err) {
      if (!["EPERM", "EBUSY"].includes(err?.code) || attempt >= 3) {
        try { await rm(tmp, { force: true }); } catch {}
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (2 ** attempt)));
    }
  }
}

export async function readRun(file) {
  let text;
  try { text = await readFile(file, "utf8"); } catch { return null; }
  let run;
  try { run = JSON.parse(text); } catch { return null; }
  if (!run || run.v !== RUN_VERSION || !Number.isSafeInteger(run.token) || !Array.isArray(run.rounds)) return null;
  return run;
}

export function fileStore(file) {
  // 写要排队：心跳和「拿到一条样本」都会写同一个文件，并发写会撞在同一个
  // 临时文件名上（Windows 上直接 EPERM）。
  let queue = Promise.resolve();
  const write = (run) => {
    queue = queue.catch(() => {}).then(() => writeJsonAtomic(file, run));
    return queue;
  };
  return {
    read: () => readRun(file),
    write,
    clear: async () => {
      queue = queue.catch(() => {}).then(async () => { try { await rm(file, { force: true }); } catch {} });
      return queue;
    },
  };
}

// 测试用：不落盘，语义与 fileStore 一致。
export function memoryStore(initial = null) {
  let run = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    read: async () => (run ? JSON.parse(JSON.stringify(run)) : null),
    write: async (value) => { run = JSON.parse(JSON.stringify(value)); },
    clear: async () => { run = null; },
  };
}

// ---------------------------------------------------------------- 运行状态
export function createRun({ token, providerId, modelId, modelApiId = "", modelName = "", account = "", accountPin = "", challenges = [], at = Date.now() }) {
  return {
    v: RUN_VERSION,
    token,
    providerId: String(providerId || ""),
    modelId: String(modelId || ""),
    modelApiId: String(modelApiId || modelId || ""),
    modelName: String(modelName || ""),
    account: String(account || ""),
    // pin 是账号的公开指纹（不是 key），落盘只用于重启后继续钉死同一个账号。
    accountPin: String(accountPin || ""),
    phase: "running",
    error: "",
    startedAt: at,
    updatedAt: at,
    owner: { id: "", pid: 0, at: 0 },
    rounds: (Array.isArray(challenges) ? challenges : []).map((list, i) => ({
      index: i + 1,
      challenges: list,
      analysis: null,
      samples: list.map((challenge) => ({
        state: "queued", text: "", error: "", numbers: 0, ms: 0, tries: 0, firstByteMs: null,
        expected_count: Number(challenge?.expected_count) || 0,
      })),
    })),
  };
}

// 认领这次运行：没有就新建；有但主人已经不在了就接手（把跑到一半的样本退回队列）。
// 返回 owned=false 表示别人正活着跑，调用方什么都不该做。
export async function claimRun(store, { token, meta = {}, owner, challenges = [], staleMs = RUN_STALE_MS, at = Date.now() }) {
  const cur = await store.read();
  if (cur && Number(cur.token) > token) return { run: cur, owned: false, reason: "newer" };
  let run = cur && Number(cur.token) === token && cur.phase === "running" ? cur : null;
  let takeover = false;
  if (!run) {
    run = createRun({ ...meta, token, challenges, at });
  } else if (run.owner?.id && run.owner.id !== owner.id) {
    const age = at - (Number(run.owner.at) || 0);
    // magpie 的插件宿主都在同一个进程里。owner 的 pid 相同、id 不同，说明
    // 旧宿主实例刚刚被销毁，这不是「另一个还活着的宿主」，可以立即接手；
    // 继续按 12 秒 stale 等待只会让新宿主永远看到「owned by another host」，
    // 测试就一直挂着直到用户再点一次。
    const sameProcess = !!(run.owner.pid && owner.pid && Number(run.owner.pid) === Number(owner.pid));
    if (!sameProcess && age >= 0 && age < staleMs) return { run, owned: false, reason: "alive" };
    takeover = true;
    for (const round of run.rounds) {
      for (const sample of round.samples) if (sample.state === "running") sample.state = "queued";
    }
  } else {
    takeover = !!run.owner?.id;
  }
  run.owner = { id: owner.id, pid: owner.pid || 0, at };
  run.phase = "running";
  run.updatedAt = at;
  await store.write(run);
  return { run, owned: true, takeover };
}

export function progressOf(run) {
  const total = run.rounds.length;
  let requestsTotal = 0, requestsDone = 0, failed = 0;
  let round = total, roundDone = 0, roundTotal = 0;
  for (const r of run.rounds) {
    requestsTotal += r.samples.length;
    const settled = r.samples.filter((s) => s.state === "done" || s.state === "failed" || s.state === "cancelled").length;
    requestsDone += settled;
    failed += r.samples.filter((s) => s.state === "failed").length;
    if (settled < r.samples.length && round === total) { round = r.index; roundDone = settled; roundTotal = r.samples.length; }
  }
  if (!roundTotal) { const last = run.rounds[total - 1]; roundDone = last ? last.samples.length : 0; roundTotal = last ? last.samples.length : 0; }
  return { round, total, requestsDone, requestsTotal, roundDone, roundTotal, failed };
}

function pendingOf(round, tries = SAMPLE_TRIES) {
  return round.samples
    .map((sample, index) => ({ sample, index }))
    .filter(({ sample }) => sample.state !== "done" && sample.state !== "cancelled" && (sample.state !== "failed" || sample.tries < tries));
}

function roundOutputs(round) {
  return round.samples
    .filter((s) => s.state === "done" && String(s.text || "").trim())
    .map((s) => ({ text: s.text, expected_count: s.expected_count }));
}

function abortableSleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener?.("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    if (timer.unref) timer.unref();
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

/**
 * 把一次运行跑到终局（或被取消 / 被打断）。
 * ask({challenge, round, index, signal}) -> {ok, text, numbers, ms, error, response_model}
 * analyze(outputs, round) -> 比对结果或 null
 * @returns {{cancelled, interrupted, error, analyses, samples, rounds}}
 */
export async function runFingerprintRun({
  store, run, owner,
  ask, analyze,
  signal,
  onProgress = () => {},
  concurrency = 3,
  staleMs = RUN_STALE_MS,
  heartbeatMs = HEARTBEAT_MS,
  tries = SAMPLE_TRIES,
} = {}) {
  const mine = owner?.id;
  const controller = new AbortController();
  let cancelled = false;
  let restarted = false;
  const stop = () => { cancelled = true; restarted = signal?.reason === "restart"; controller.abort(); };
  if (signal) { if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true }); }
  let lost = false;         // 发现别人接手后，本进程就不再碰运行文件
  const owned = () => !lost && (!mine || run.owner?.id === mine);
  let interrupted = false;
  // 响应里的 model 与请求不符：网关把请求交给了别的模型。整轮立即停止，
  // 不能把它的数字当成被测模型的指纹，也不浪费额度继续发剩下的题。
  let rerouted = false;

  // 写之前都确认自己还是主人。宿主被杀到一半时，旧进程那份内存副本还在，
  // 只看 run.owner.id 会永远觉得自己是主人，顺手就把新宿主的进度盖回去了。
  const stillOwner = async () => {
    if (!mine) return true;
    if (lost) return false;
    const cur = await store.read().catch(() => null);
    if (cur && cur.owner?.id && cur.owner.id !== mine) { lost = true; return false; }
    return true;
  };
  const flush = async (extra = {}) => {
    if (!(await stillOwner())) return;
    run.updatedAt = Date.now();
    if (run.owner?.id === mine) run.owner.at = run.updatedAt;
    await store.write(run);
    try { await onProgress({ ...progressOf(run), ...extra }); } catch {}
  };
  // 心跳只说明「主人还活着」。写之前看一眼文件里的主人是不是还是自己：
  // 已经被接手时旧宿主必须立刻闭嘴，否则它那份旧副本会把新进度盖回去。
  const beat = setInterval(async () => {
    if (!owned() || cancelled) return;
    if (!(await stillOwner())) return;
    run.owner.at = Date.now();
    store.write(run).catch(() => {});
  }, Math.max(1000, heartbeatMs));
  if (beat.unref) beat.unref();

  try {
    await flush({ stage: "round" });
    for (const round of run.rounds) {
      if (cancelled || !owned()) break;
      // 同一轮里失败的那几条先重试一次；再不行就交给下一次宿主接手。
      for (let pass = 0; pass < Math.max(1, tries); pass++) {
        const pending = pendingOf(round, tries);
        if (!pending.length) break;
        let next = 0;
        const worker = async () => {
          while (!cancelled && !rerouted && owned() && next < pending.length) {
            const { sample, index } = pending[next++];
            sample.state = "running";
            sample.tries = (Number(sample.tries) || 0) + 1;
            sample.error = "";
            await flush({ stage: "sample", sample: index + 1 });
            let outcome;
            try {
              outcome = await ask({ challenge: round.challenges[index], round: round.index, index, signal: controller.signal });
            } catch (err) {
              outcome = { ok: false, error: String(err?.message || err || "请求失败"), ms: 0 };
            }
            if (!owned() || rerouted) return;
            if (outcome && outcome.reroute) {
              sample.state = "failed";
              sample.numbers = 0;
              sample.ms = Number(outcome.ms) || 0;
              sample.model = outcome.response_model || null;
              sample.servedModel = outcome.response_model || null;
              sample.reroute = true;
              sample.error = String(outcome.error || "响应模型与请求不一致").slice(0, 300);
              rerouted = true;
              run.phase = "error";
              run.error = "网关把「" + run.providerId + "/" + (run.modelApiId || run.modelId) + "」的请求交给了别的模型（响应 model=" + String(outcome.response_model || "") + "）。已停止本轮，避免把别的模型当成指纹。";
              controller.abort("reroute");
              await flush({ stage: "sample", sample: index + 1 });
              return;
            }
            if (outcome && outcome.ok) {
              sample.state = "done";
              sample.text = String(outcome.text || "");
              sample.numbers = Number(outcome.numbers) || 0;
              sample.ms = Number(outcome.ms) || 0;
              sample.model = outcome.response_model || null;
              sample.servedModel = outcome.response_model || null;
              sample.usage = outcome.usage || null;
              sample.firstByteMs = Number(outcome.firstByteMs) || null;
              sample.error = "";
            } else {
              sample.state = cancelled || controller.signal.aborted ? "cancelled" : "failed";
              sample.numbers = 0;
              sample.ms = Number(outcome?.ms) || 0;
              sample.error = String(outcome?.error || "请求失败").slice(0, 300);
            }
            await flush({ stage: "sample", sample: index + 1 });
          }
        };
        const workers = Math.max(1, Math.min(concurrency, pending.length));
        await Promise.all(Array.from({ length: workers }, worker));
        if (cancelled || rerouted || !owned()) break;
        if (!pendingOf(round, tries).length) break;
        await abortableSleep(1200, controller.signal);
      }
      if (rerouted) break;
      if (cancelled) break;
      if (!owned()) { interrupted = true; break; }
      // 这一轮一条都没拿到：不急着判死，让下一次宿主接手再试（tries 用完后才报错）。
      if (!round.samples.some((s) => s.state === "done")) {
        const exhausted = round.samples.every((s) => s.state === "cancelled" || (Number(s.tries) || 0) >= tries);
        if (!exhausted) {
          interrupted = true;
          run.stage = "retry";
          await flush({ stage: "retry" });
          break;
        }
        const first = round.samples.find((s) => s.error);
        run.phase = "error";
        run.error = "第 " + round.index + " 轮的请求全部失败：" + (first?.error || "上游没有返回");
        await flush({ stage: "round" });
        break;
      }
      if (!round.analysis) {
        try { round.analysis = await analyze(roundOutputs(round), round); }
        catch (err) { round.analysis = { decision: "unscorable", results: [], error: String(err?.message || err || "比对失败") }; }
      }
      await flush({ stage: "round" });
    }
  } finally {
    clearInterval(beat);
    signal?.removeEventListener?.("abort", stop);
    if (cancelled && restarted) {
      // options.set 会让 magpie 重建宿主，这不等于用户取消。 aborted 的样本
      // 恢复成 pending，运行文件留给新宿主立即接手，已完成样本原样保留。
      interrupted = true;
      run.phase = "running";
      run.stage = "retry";
      run.error = "";
      // 旧实例已经走到 finally：把心跳归零，新宿主（同一进程、新实例）
      // 不必再等满 stale 窗口。仍在飞的回调会被 stillOwner 拦住。
      if (run.owner?.id === mine) run.owner.at = 0;
      for (const round of run.rounds) for (const sample of round.samples) {
        if (sample.state !== "cancelled") continue;
        sample.state = "pending";
        sample.tries = Math.max(0, (Number(sample.tries) || 0) - 1);
        sample.error = "";
      }
    } else if (cancelled && run.phase !== "error") {
      run.phase = "cancelled";
      run.error = "";
    } else if (!interrupted && run.phase === "running") {
      run.phase = "done";
    }
    run.updatedAt = Date.now();
    // 已经被别人接手时不要再落盘：否则会把新主人刚写的进度盖回去。
    if (await stillOwner()) { try { await store.write(run); } catch {} }
  }

  return {
    // reroute 是明确失败，不能被当作「用户取消」吞掉错误信息。
    cancelled: cancelled && !restarted && run.phase !== "error",
    interrupted: interrupted || restarted,
    restarted,
    error: run.phase === "error" ? run.error : "",
    stage: run.stage || "",
    analyses: run.rounds.map((r) => r.analysis).filter(Boolean),
    samples: run.rounds.flatMap((r) => r.samples.map((s) => ({
      ok: s.state === "done",
      error: s.state === "done" ? null : s.error || (s.state === "cancelled" ? "已取消" : "请求失败"),
      numbers: s.numbers, expected_count: s.expected_count, ms: s.ms, model: s.model || null,
    }))),
    rounds: run.rounds.length,
  };
}
