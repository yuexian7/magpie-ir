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
export const MAX_CONCURRENCY = 9;     // 最多同时在飞 3 轮 × 3 样本
// 499 是 magpie 自己贴的标签：所有插件共用一个 Bun 宿主，任何插件写一次选项
// magpie 就重启它，在途请求被掐断后 magpie 只回一句 "the agent canceled the
// request" + 499。它跟「用户按了取消」长得一样，但用户取消时会带 cancelled
// 标志（见 askOne），所以这里必须把它当可重试，否则宿主重启一次就整轮白跑。
const RETRYABLE_HTTP = new Set([408, 409, 425, 429, 499, 500, 502, 503, 504]);
// magpie 掐断在途请求时可能不给 499，只留这条错误文本。
const HOST_RESTART_HINT = /plugin host|context canceled|agent canceled|宿主|已取消(?!，这一轮)/i;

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
  let foundPending = false;
  for (const r of run.rounds) {
    requestsTotal += r.samples.length;
    const settled = r.samples.filter((s) => s.state === "done" || s.state === "failed" || s.state === "cancelled").length;
    requestsDone += settled;
    failed += r.samples.filter((s) => s.state === "failed").length;
    if (settled < r.samples.length && !foundPending) { round = r.index; roundDone = settled; roundTotal = r.samples.length; foundPending = true; }
  }
  if (!roundTotal) { const last = run.rounds[total - 1]; roundDone = last ? last.samples.length : 0; roundTotal = last ? last.samples.length : 0; }
  return { round, total, requestsDone, requestsTotal, roundDone, roundTotal, failed };
}

function pendingOf(round, tries = SAMPLE_TRIES) {
  return round.samples
    .map((sample, index) => ({ sample, index }))
    .filter(({ sample }) => sample.state !== "done" && sample.state !== "cancelled"
      // 明确不可重试的失败不再放回队列；可重试的失败只有在还有次数时才重来。
      && (sample.state !== "failed" || (sample.retryable !== false && (Number(sample.tries) || 0) < tries)));
}

function boundedConcurrency(value, fallback = 3) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.max(1, Math.min(MAX_CONCURRENCY, n)) : fallback;
}

function boundedTries(value, fallback = SAMPLE_TRIES) {
  const n = Math.floor(Number(value));
  // 首次 + 最多一次重试。旧运行文件里的 tries 也按这个上限收敛。
  return Number.isFinite(n) ? Math.max(1, Math.min(SAMPLE_TRIES, n)) : fallback;
}

function isRetryableOutcome(outcome) {
  if (!outcome || outcome.ok) return false;
  // 取消和换模型是确定性终局，不能被“失败重试一次”吞掉。
  if (outcome.reroute || outcome.cancelled || outcome.code === "cancelled" || outcome.code === "reroute") return false;
  // 宿主重启：magpie 掐断在途请求。不是用户的取消，重发一次就好。
  if (outcome.code === "hostrestart") return true;
  if (typeof outcome.retryable === "boolean") return outcome.retryable;
  if (HOST_RESTART_HINT.test(String(outcome.error || outcome.message || ""))) return true;
  const status = Number(outcome.httpStatus ?? outcome.status);
  if (status === 499) return true;
  if (Number.isFinite(status) && status > 0) return RETRYABLE_HTTP.has(status);
  if (outcome.timedOut === true || outcome.code === "timeout") return true;
  if (outcome.code === "network" || outcome.network === true) return true;
  // 自定义 ask 没给结构化字段时，不猜网络错误：宁可一次失败，也不盲目重发。
  return false;
}

function retryDelayMs(outcome, attempt, baseMs, maxMs) {
  const base = Math.max(1, Number(baseMs) || 500);
  const cap = Math.max(base, Number(maxMs) || 8_000);
  const exponential = Math.min(cap, base * (2 ** Math.max(0, attempt - 1)));
  const jittered = Math.round(exponential * (0.8 + Math.random() * 0.4));
  const retryAfter = Math.max(0, Number(outcome?.retryAfterMs ?? outcome?.retryAfter) || 0);
  // 宿主重启不是瞬时故障：magpie 要先退避再起新宿主（日志里常见 13s 一轮）。
  // 立刻重发只会撞在「宿主还没起来」上，白丢一次重试机会。
  const hostRestart = outcome?.code === "hostrestart"
    || HOST_RESTART_HINT.test(String(outcome?.error || outcome?.message || ""));
  const floor = hostRestart ? 3_000 : 0;
  return Math.max(jittered, retryAfter, floor);
}

// 请求本身可能不理会 abort。运行器不能因此一直等它：abort 时先解除等待，
// 请求 promise 继续在后台结束；它的晚到结果会被代际 guard 丢掉。
function awaitAbortable(task, signal) {
  let pending;
  try { pending = Promise.resolve(task); } catch (error) { return Promise.resolve({ error }); }
  if (signal?.aborted) { pending.catch(() => {}); return Promise.resolve({ aborted: true }); }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ aborted: true });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    pending.then((value) => finish({ value }), (error) => finish({ error }));
  });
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
    // 退避期间唯一可能存在的句柄就是它；不能 unref，否则一次短退避在
    // 没有其他 I/O 的进程里会让 runFingerprintRun 以 unsettled 状态退出。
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
  retryBaseMs = 500,
  retryMaxMs = 8_000,
} = {}) {
  const mine = owner?.id;
  const controller = new AbortController();
  const limit = boundedConcurrency(concurrency);
  const maxTries = boundedTries(tries);
  let cancelled = false;
  let restarted = false;
  // 取消/重启信号可能重复到达；只接受第一次，终局只产生一次。
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    restarted = signal?.reason === "restart";
    controller.abort(signal?.reason ?? "cancel");
  };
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
  // onProgress 是逐条事件，不在核心层做时间节流。UI 若只是数字摘要，
  // 由宿主自己合并；这里每次 attempt/终局都必须被看见。
  const emit = async (extra = {}) => {
    try { await onProgress({ ...progressOf(run), ...extra }); } catch {}
  };
  const sampleEvent = (round, index, sample, event, extra = {}) => ({
    stage: "sample",
    event,
    sample: index + 1,
    sampleIndex: index,
    roundIndex: round.index,
    attempt: Number(sample?.tries) || 0,
    sampleState: sample?.state || "",
    retryable: sample?.retryable === true,
    ...extra,
  });
  const flush = async (extra = {}) => {
    if (!(await stillOwner())) return false;
    run.updatedAt = Date.now();
    if (run.owner?.id === mine) run.owner.at = run.updatedAt;
    await store.write(run);
    await emit(extra);
    return true;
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
    // Use one global queue across all rounds.  The previous implementation
    // created workers inside the round loop, so round 2 could not start until
    // every request (and retry) in round 1 had settled.  A global queue keeps
    // the supplied concurrency limit useful for multi-round runs while the
    // round analyses below remain grouped by round.
    const pending = run.rounds.flatMap((round) =>
      pendingOf(round, maxTries).map(({ sample, index }) => ({ round, sample, index })));
    let next = 0;
    const worker = async () => {
      while (!cancelled && !rerouted && owned() && next < pending.length) {
        const item = pending[next++];
        const { round, sample, index } = item;
        // 每个 worker 负责自己的重试：同题、同账号 pin、同模型，最多首次+1次。
        while (!cancelled && !rerouted && owned()) {
          const attempt = (Number(sample.tries) || 0) + 1;
          if (attempt > maxTries) {
            sample.state = "failed";
            sample.retryable = false;
            sample.error = "这条样本已经用完重试次数";
            await flush(sampleEvent(round, index, sample, "attempt-failed", { exhausted: true }));
            break;
          }
          sample.state = "running";
          sample.tries = attempt;
          sample.error = "";
          sample.retryable = false;
          sample.nextAttemptAt = null;
          await flush(sampleEvent(round, index, sample, "attempt-start"));
          const raced = await awaitAbortable(
            ask({ challenge: round.challenges[index], round: round.index, index, attempt, signal: controller.signal }),
            controller.signal,
          );
          // ask 可能不理会 abort。取消/重启后先解除等待，late success 到这里
          // 必须被丢弃，不能把已经取消的样本写回 done。
          if (raced.aborted) return;
          if (cancelled || controller.signal.aborted || !owned() || rerouted
            || Number(sample.tries) !== attempt || sample.state !== "running") return;
          let outcome = raced.value;
          if (raced.error) {
            const thrown = raced.error;
            const network = thrown?.name === "TypeError"
              || /fetch failed|network|socket|connection/i.test(String(thrown?.message || ""));
            outcome = {
              ok: false,
              error: String(thrown?.message || thrown || "请求失败"),
              ms: 0,
              code: network ? "network" : "unknown",
              retryable: network,
            };
          }
          if (!owned() || rerouted) return;
          if (outcome && outcome.reroute) {
            sample.state = "failed";
            sample.numbers = 0;
            sample.ms = Number(outcome.ms) || 0;
            sample.model = outcome.response_model || null;
            sample.servedModel = outcome.response_model || null;
            sample.reroute = true;
            sample.retryable = false;
            sample.error = String(outcome.error || "响应模型与请求不一致").slice(0, 300);
            rerouted = true;
            run.phase = "error";
            run.error = "网关把「" + run.providerId + "/" + (run.modelApiId || run.modelId) + "」的请求交给了别的模型（响应 model=" + String(outcome.response_model || "") + "）。已停止本轮，避免把别的模型当成指纹。";
            controller.abort("reroute");
            await flush(sampleEvent(round, index, sample, "attempt-failed", { reroute: true }));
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
            sample.retryable = false;
            sample.nextAttemptAt = null;
            await flush(sampleEvent(round, index, sample, "attempt-done"));
            break;
          }
          const retryable = isRetryableOutcome(outcome);
          const error = String(outcome?.error || "请求失败").slice(0, 300);
          sample.numbers = 0;
          sample.ms = Number(outcome?.ms) || 0;
          sample.error = error;
          sample.retryable = retryable;
          if (retryable && attempt < maxTries) {
            sample.state = "queued";
            const waitMs = retryDelayMs(outcome, attempt, retryBaseMs, retryMaxMs);
            sample.nextAttemptAt = Date.now() + waitMs;
            await flush(sampleEvent(round, index, sample, "attempt-retry", {
              retryDelayMs: waitMs, httpStatus: outcome?.httpStatus ?? null,
            }));
            await abortableSleep(waitMs, controller.signal);
            if (cancelled || controller.signal.aborted || rerouted || !owned()) return;
            continue;
          }
          sample.state = "failed";
          sample.nextAttemptAt = null;
          await flush(sampleEvent(round, index, sample, "attempt-failed", {
            httpStatus: outcome?.httpStatus ?? null, exhausted: retryable,
          }));
          break;
        }
      }
    };
    const workers = Math.max(1, Math.min(limit, pending.length || 1));
    await Promise.all(Array.from({ length: workers }, worker));
    if (rerouted || cancelled) {
      // Finalization below converts queued/running samples to the appropriate
      // terminal state; do not analyze partial rounds.
    } else if (!owned()) {
      interrupted = true;
    } else if (run.rounds.some((round) => pendingOf(round, maxTries).length)) {
      // A takeover can happen while a worker is unwinding. Leave remaining
      // work for the next owner rather than replaying it in this process.
      interrupted = true;
      run.stage = "retry";
      await flush({ stage: "retry" });
    } else {
      // Requests are globally scheduled, but scoring is intentionally kept
      // per round. A fully completed round is analyzed exactly once.
      for (const round of run.rounds) {
        if (cancelled || controller.signal.aborted || !owned()) break;
        if (!round.samples.some((s) => s.state === "done")) {
          const exhausted = round.samples.every((s) => s.state === "cancelled"
            || s.retryable === false || (Number(s.tries) || 0) >= maxTries);
          if (!exhausted) { interrupted = true; run.stage = "retry"; break; }
          const first = round.samples.find((s) => s.error);
          run.phase = "error";
          run.error = "第 " + round.index + " 轮的请求全部失败：" + (first?.error || "上游没有返回");
          break;
        }
        if (!round.analysis) {
          let analysis;
          try { analysis = await analyze(roundOutputs(round), round); }
          catch (err) { analysis = { decision: "unscorable", results: [], error: String(err?.message || err || "比对失败") }; }
          if (cancelled || controller.signal.aborted || !owned() || rerouted) break;
          round.analysis = analysis;
        }
        await flush({ stage: "round" });
      }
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
      run.stage = "";
      run.error = "";
      // 取消必须覆盖整轮：还在队列里和正在飞的都要有终局，不能留下
      // queued/running 让下一次宿主误以为还能继续跑。
      for (const round of run.rounds) for (const sample of round.samples) {
        if (sample.state === "cancelled") continue;
        if (sample.state !== "queued" && sample.state !== "running") continue;
        sample.state = "cancelled";
        sample.numbers = 0;
        sample.retryable = false;
        sample.nextAttemptAt = null;
        sample.error = "已取消";
      }
    } else if (!interrupted && run.phase === "running") {
      run.phase = "done";
    }
    run.updatedAt = Date.now();
    // 已经被别人接手时不要再落盘：否则会把新主人刚写的进度盖回去。
    if (await stillOwner()) {
      try { await store.write(run); } catch { /* 终局仍要返回；下一次宿主会从运行文件收尾 */ }
      if (cancelled && !restarted && run.phase === "cancelled") {
        // 逐条取消事件立即发出；运行级终局只落一次盘。
        for (const round of run.rounds) for (let index = 0; index < round.samples.length; index++) {
          const sample = round.samples[index];
          if (sample.state !== "cancelled") continue;
          await emit(sampleEvent(round, index, sample, "cancelled"));
        }
      }
    }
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
      // 追加字段不影响旧调用方：页面/记录只取它认识的字段。
      attempts: Number(s.tries) || 0, retryable: s.retryable === true,
    }))),
    rounds: run.rounds.length,
  };
}
