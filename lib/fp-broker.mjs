// IR-owned fingerprint job broker. IR authors the challenges (测试内容), keeps
// them apart from the answers (测试结果) that DIC returns, scores every round
// with the lmfpd reference bank, and schedules the same-session rounds and
// the final archive. DIC only executes steps; it never sees expected counts.
import { randomBytes } from "node:crypto";
import { generateChallenges, parseNumbers } from "../vendor/lmfpd-sdk/index.js";

export const FP_SLOTS = 3;
export const FP_ROUNDS_MAX = 3;
// 某个 retry 步骤迟迟没有结果（DIC 重启/掉线）时，允许页面重新发起：
// 超过这个时间就把它当成过期步骤，换一个新的 step.id 重来。
const FP_RETRY_STALE_MS = 180_000;
const MAX_PROMPT = 8000;
const MAX_TEXT = 24000;
const MAX_ERROR = 400;

const newId = () => randomBytes(16).toString("hex");
const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
function errorMessage(error) {
  return String((error && error.message) || error || "未知错误").replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/gi, "[已隐藏凭据]").slice(0, MAX_ERROR);
}

export function createFingerprintBroker({ now = Date.now, detectorLoader, merge, store = null } = {}) {
  let job = null;
  // 桥接服务是常驻进程，但它可能被宿主重启带走、被系统回收。任务状态如果
  // 只留在内存里，进程一死进度就没了——IR 侧读不到进度，只能把这次测试
  // 判成「中断，不会自动重试」。所以任务状态要落盘：服务重启后按同一个
  // token 重建，而且重建时 step.id 不变，DIC 在断线期间补发回来的旧结果
  // 仍然会被接受，测试可以接着往下走。
  // store 是可选注入点：不传就完全不落盘（单元测试默认不碰磁盘）。
  // 快照必须同步落盘：进程被强杀时没有「等一会儿再写」的余地，异步写会
  // 丢掉最后一次变更。所以这里直接调 store.save（内部是原子写）。
  // 只有「还有步骤没收回」的任务才需要快照：全部结束的任务下次不必复活。
  const finished = (j) => !j || !j.step;
  const persist = () => {
    if (!store || typeof store.save !== "function") return;
    const value = finished(job) ? null : JSON.parse(JSON.stringify(job));
    try { store.save(value); } catch {}
  };

  function askStep(j) {
    const current = j.roundsData[j.round - 1];
    return { id: newId(), kind: "ask", jobId: j.id, round: j.round,
      // expected 只用于 DIC 在「输出超限 / 超时被中断」后校验答案格式，
      // 不进模型可见的任何内容（题目本身已经写了数量）。
      slots: current.challenges.map((c) => ({ slot: c.slot, prompt: c.prompt, expected: c.expected_count })) };
  }
  function archiveStep(j, reason) {
    return { id: newId(), kind: "archive", jobId: j.id, reason,
      sessions: Array.isArray(j.sessions) ? [...j.sessions] : [] };
  }
  // 单题重试：带上模型与旧会话 id，DIC 会删掉这道题的旧错误会话、新建一个
  // 同模型同档位的会话重发同一道题。expected 同样只用于格式校验。
  function retryStep(j, round, slot) {
    const challenge = j.roundsData[round - 1].challenges[slot];
    return { id: newId(), kind: "retry", jobId: j.id, round, slot,
      prompt: challenge.prompt, expected: challenge.expected_count,
      model: { ...j.model }, sessionId: (j.sessions && j.sessions[slot]) || "" };
  }
  function mergedView(merged) {
    return merged ? { decision: merged.decision || "unscorable", used_outputs: Number(merged.used_outputs) || 0,
      results: Array.isArray(merged.results) ? merged.results : [], evidence: merged.evidence || null,
      prediction: merged.results && merged.results[0] ? merged.results[0].model || null : null,
      predictionName: merged.results && merged.results[0] ? merged.results[0].display_name || null : null } : null;
  }
  function fail(j, message) {
    j.phase = "error";
    j.error = text(message, MAX_ERROR) || "指纹测试失败";
    j.stage = "archive";
    j.step = j.sessions && j.sessions.length ? archiveStep(j, "error") : null;
  }
  function cancelled(j) {
    j.phase = "cancelled";
    j.stage = "archive";
    j.step = j.sessions && j.sessions.length ? archiveStep(j, "cancelled") : null;
  }
  function dialogue(j) {
    const rows = [];
    for (const round of j.roundsData) for (const c of round.challenges) {
      const result = Array.isArray(round.results) ? round.results.find((v) => v.slot === c.slot) : null;
      // 单题重试期间，只有被重试的那一道题是「等待回答」，其余保持原状态。
      const retry = j.retrySlot;
      const asking = j.phase === "running" && ((j.stage === "ask" && j.round === round.round) ||
        (j.stage === "retry" && retry && retry.round === round.round && retry.slot === c.slot));
      rows.push({ round: round.round, slot: c.slot, prompt: c.prompt,
        state: asking ? "running" : result ? (result.ok ? "done" : result.cancelled ? "cancelled" : "failed") : "queued",
        answer: result && result.text ? result.text : "", error: result && result.error ? result.error : "",
        ms: result ? Number(result.ms) || 0 : 0, numbers: result ? Number(result.numbers) || 0 : 0,
        expected_count: c.expected_count, ok: result ? result.ok === true : false,
        interrupted: result && result.interrupted ? String(result.interrupted) : "" });
    }
    return rows;
  }
  function publicJob(j) {
    return { id: j.id, token: j.token, phase: j.phase, stage: j.stage, round: j.round, rounds: j.rounds,
      model: j.model, requestsDone: j.requestsDone, requestsTotal: j.requestsTotal,
      cancelRequested: j.cancelRequested, error: j.error, sessions: j.sessions ? [...j.sessions] : null,
      archive: j.archive || null, bankAt: j.bankAt || null, dialogue: dialogue(j),
      retrying: j.retrySlot ? { round: j.retrySlot.round, slot: j.retrySlot.slot } : null,
      merged: j.merged ? { decision: j.merged.decision, used_outputs: j.merged.used_outputs ?? 0, prediction: j.merged.prediction, predictionName: j.merged.predictionName,
        results: j.merged.results, evidence: j.merged.evidence } : null,
      startedAt: j.createdAt, updatedAt: j.updatedAt };
  }

  function start(input) {
    const token = Number(input && input.token);
    if (!Number.isSafeInteger(token) || token <= 0) return { ok: false, error: "invalid_token" };
    if (job) {
      if (job.token === token) return { ok: true, job: publicJob(job) };
      if (job.phase === "running") return { ok: false, error: "fingerprint_busy", activeToken: job.token };
    }
    const model = input && input.model ? input.model : {};
    const provider = text(model.provider, 200);
    const modelId = text(model.model, 200);
    if (!provider || !modelId) return { ok: false, error: "invalid_model" };
    const effort = text(model.reasoningEffort, 80);
    const rounds = Math.max(1, Math.min(FP_ROUNDS_MAX, Math.floor(Number(input && input.rounds) || 1)));
    const roundsData = [];
    for (let i = 0; i < rounds; i++) {
      const challenges = generateChallenges(FP_SLOTS).map((c, slot) => ({ slot, prompt: String(c.prompt), expected_count: Number(c.expected_count) || 0 }));
      roundsData.push({ round: i + 1, challenges, results: null, analysis: null });
    }
    const createdAt = now();
    job = { id: newId(), token, createdAt, updatedAt: createdAt,
      model: { provider, model: modelId, label: text(model.label, 200) || modelId, ...(effort ? { reasoningEffort: effort } : {}) },
      rounds, round: 1, phase: "running", stage: "open", step: null,
      sessions: null, roundsData, analyses: [], merged: null, cancelRequested: false, error: "",
      archive: null, bankAt: null, requestsTotal: rounds * FP_SLOTS, requestsDone: 0 };
    job.step = { id: newId(), kind: "open", jobId: job.id, model: job.model };
    job.retrySlot = null;
    persist();
    return { ok: true, job: publicJob(job) };
  }

  // 页面点某一道失败题的「重试」。只在整次测试已经结束、且该题确实失败时
  // 受理；一次只允许一道题在重试（DIC 会真的删/建会话，不宜并发）。
  function retry(input) {
    const token = Number(input && input.token);
    if (!job || job.token !== token) return { ok: false, error: "fingerprint_job_missing" };
    const round = Math.floor(Number(input && input.round));
    const slot = Math.floor(Number(input && input.slot));
    if (!(round >= 1 && round <= job.rounds)) return { ok: false, error: "invalid_round" };
    if (!(slot >= 0 && slot < FP_SLOTS)) return { ok: false, error: "invalid_slot" };
    const staleRetry = job.step && job.step.kind === "retry" && now() - (Number(job.updatedAt) || 0) > FP_RETRY_STALE_MS;
    // 宿主可能在写完 options 后重启：同一个 seq 由新宿主重发时，如果这一题
    // 正在重试就加入它，而不是报「忙」把这次重试丢掉。
    if (job.step && !staleRetry) {
      if (job.step.kind === "retry" && Number(job.step.round) === round && Number(job.step.slot) === slot) {
        return { ok: true, replay: true, job: publicJob(job) };
      }
      return { ok: false, error: "fingerprint_busy" };
    }
    if (!job.step && job.phase !== "done") return { ok: false, error: "fingerprint_busy" };
    const data = job.roundsData[round - 1];
    const prev = Array.isArray(data.results) ? data.results.find((r) => r.slot === slot) : null;
    if (!prev) return { ok: false, error: "no_result" };
    // 上一次重试其实已经成功、只是宿主没来得及收尾（例如宿主重启）：
    // 返回当前任务让宿主补发历史记录，而不是再问一遍。
    if (prev.ok) return { ok: true, already: true, job: publicJob(job) };
    job.retrySlot = { round, slot };
    job.phase = "running";
    job.stage = "retry";
    job.error = "";
    job.step = retryStep(job, round, slot);
    job.updatedAt = now();
    persist();
    return { ok: true, job: publicJob(job) };
  }

  // 服务重启后把上次没做完的任务捡回来。
  // 只恢复「还在跑」的任务：错误/取消的都算终态，不必复活。
  // step.id 原样保留：DIC 补发断线期间算好的结果时用的还是这个 id，
  // 恢复后的任务能直接接受，不会把它当成过期的结果丢掉。
  function restore() {
    if (!store || typeof store.load !== "function") return null;
    let value = null;
    try { value = store.load(); } catch { value = null; }
    if (!value || typeof value !== "object") return null;
    if (!Number.isSafeInteger(Number(value.token)) || Number(value.token) <= 0) return null;
    // 还有步骤没收回来就值得恢复：包括「比对完了、还在等 DIC 归档」这一档。
    // step.id 原样保留，DIC 补发的旧结果仍然对得上。
    if (!value.step || typeof value.step.id !== "string" || !value.step.id) return null;
    if (!Array.isArray(value.roundsData) || !value.roundsData.length) return null;
    job = value;
    return publicJob(job);
  }

  function status(token) {
    const t = Number(token);
    return { ok: true, job: job && job.token === t ? publicJob(job) : null };
  }
  function cancel(token) {
    if (job && job.token === Number(token) && job.phase === "running") {
      job.cancelRequested = true;
      job.updatedAt = now();
      persist();
    }
    return { ok: true };
  }
  function poll() {
    if (!job || !job.step) return { ok: true, step: null, cancel: false };
    return { ok: true, step: { ...job.step }, cancel: job.cancelRequested === true };
  }
  function control(jobId) {
    return { ok: true, cancel: !!job && job.id === jobId && job.cancelRequested === true };
  }

  async function applyAsk(step, body) {
    const round = job.roundsData[job.round - 1];
    if (body.ok !== true || !Array.isArray(body.results)) {
      fail(job, text(body.error, MAX_ERROR) || "DIC 没有返回这一轮的回答");
      return;
    }
    const results = [];
    for (let slot = 0; slot < FP_SLOTS; slot++) {
      const raw = body.results.find((r) => r && Number(r.slot) === slot);
      if (!raw) { results.push({ slot, ok: false, cancelled: false, text: "", error: "没有收到这个会话的回答", ms: 0, numbers: 0 }); continue; }
      const answer = text(raw.text, MAX_TEXT);
      const ok = raw.ok === true;
      results.push({ slot, ok, cancelled: raw.cancelled === true,
        text: ok ? answer : "", error: ok ? "" : text(raw.error, MAX_ERROR) || "请求失败",
        ms: Math.max(0, Number(raw.ms) || 0), numbers: ok ? parseNumbers(answer).length : 0,
        interrupted: raw.interrupted ? String(raw.interrupted) : "" });
    }
    round.results = results;
    job.requestsDone = job.roundsData.reduce((n, r) => n + (r.results?.length || 0), 0);
    if (job.cancelRequested) { cancelled(job); return; }
    const outputs = results.filter((r) => r.ok && r.text.trim()).map((r) => ({ text: r.text, expected_count: round.challenges[r.slot].expected_count }));
    if (outputs.length) {
      try {
        if (typeof detectorLoader !== "function") throw new Error("参考库尚未加载");
        const loaded = await detectorLoader();
        const detector = loaded && loaded.detector ? loaded.detector : loaded;
        if (loaded && loaded.builtAt) job.bankAt = loaded.builtAt;
        round.analysis = detector.analyze(outputs);
        job.analyses.push(round.analysis);
      } catch (error) { fail(job, "参考库比对失败：" + errorMessage(error)); return; }
    }
    if (job.round < job.rounds) {
      job.round += 1; job.stage = "ask"; job.step = askStep(job);
      return;
    }
    let merged = null;
    try { merged = typeof merge === "function" ? merge(job.analyses) : null; } catch (error) { fail(job, "参考库比对失败：" + errorMessage(error)); return; }
    job.merged = mergedView(merged);
    job.phase = "done"; job.stage = "archive"; job.step = archiveStep(job, "done");
  }

  // 单题重试的结果回来：替换这一格的回答，重新对本轮有效输出做参考库比对，
  // 再按全部轮次重算合并结果。重试失败（例如又超限）只更新这一格，不影响其它题。
  async function applyRetry(step, body) {
    const data = job.roundsData[step.round - 1];
    if (!data) { job.retrySlot = null; job.step = null; job.phase = "done"; return; }
    const raw = body && body.result;
    const ok = body?.ok === true && raw && raw.ok === true;
    const answer = ok ? text(raw.text, MAX_TEXT) : "";
    const entry = { slot: step.slot, ok, cancelled: raw?.cancelled === true,
      text: answer, error: ok ? "" : text(raw?.error || body?.error, MAX_ERROR) || "重试失败",
      ms: Math.max(0, Number(raw?.ms) || 0), numbers: ok ? parseNumbers(answer).length : 0,
      interrupted: raw?.interrupted ? String(raw.interrupted) : "" };
    const results = Array.isArray(data.results) ? data.results.map((r) => r.slot === step.slot ? entry : r) : [entry];
    data.results = results;
    job.retrySlot = null;
    job.step = null;
    job.phase = "done";
    job.stage = "done";
    if (ok) {
      const outputs = results.filter((r) => r.ok && r.text.trim())
        .map((r) => ({ text: r.text, expected_count: data.challenges[r.slot].expected_count }));
      if (outputs.length) {
        try {
          if (typeof detectorLoader !== "function") throw new Error("参考库尚未加载");
          const loaded = await detectorLoader();
          const detector = loaded && loaded.detector ? loaded.detector : loaded;
          if (loaded && loaded.builtAt) job.bankAt = loaded.builtAt;
          data.analysis = detector.analyze(outputs);
          job.analyses[step.round - 1] = data.analysis;
          const merged = typeof merge === "function" ? merge(job.analyses) : null;
          job.merged = mergedView(merged);
          job.error = "";
        } catch (error) {
          job.error = "重试后的参考库比对失败：" + errorMessage(error);
        }
      }
    }
    job.updatedAt = now();
    persist();
  }

  async function result(body) {
    if (!job) return { ok: true, stale: true };
    const step = job.step;
    if (!step || body?.stepId !== step.id || body?.jobId !== job.id || body?.kind !== step.kind) return { ok: true, stale: true };
    // Per-slot progress never advances the round or scores incomplete answers.
    if (step.kind === "ask" && body.partial === true) {
      const round = job.roundsData[job.round - 1], raw = body.result, slot = Number(raw?.slot);
      if (!raw || !Number.isInteger(slot) || slot < 0 || slot >= FP_SLOTS) return { ok: false, error: "invalid_slot" };
      round.results ||= [];
      if (!round.results.some((r) => r.slot === slot)) {
        const answer = text(raw.text, MAX_TEXT), ok = raw.ok === true;
        round.results.push({ slot, ok, cancelled: raw.cancelled === true, text: ok ? answer : "",
          error: ok ? "" : text(raw.error, MAX_ERROR) || "请求失败",
          ms: Math.max(0, Number(raw.ms) || 0), numbers: ok ? parseNumbers(answer).length : 0,
          interrupted: raw.interrupted ? String(raw.interrupted) : "" });
        job.requestsDone = job.roundsData.reduce((n, r) => n + (r.results?.length || 0), 0);
        job.updatedAt = now(); persist();
      }
      return { ok: true };
    }
    if (step.kind === "open") {
      const sessions = Array.isArray(body.sessions) ? body.sessions.map((s) => text(s, 128)).filter(Boolean) : [];
      if (body.ok !== true || sessions.length !== FP_SLOTS) {
        fail(job, text(body.error, MAX_ERROR) || "DIC 没能创建三个聊天会话");
      } else if (job.cancelRequested) {
        job.sessions = sessions; cancelled(job);
      } else {
        job.sessions = sessions; job.stage = "ask"; job.round = 1; job.step = askStep(job);
      }
    } else if (step.kind === "ask") {
      await applyAsk(step, body);
    } else if (step.kind === "retry") {
      await applyRetry(step, body);
    } else if (step.kind === "archive") {
      job.archive = { state: body.ok === true ? "done" : "failed",
        archived: Array.isArray(body.archived) ? body.archived.filter((v) => typeof v === "string").slice(0, FP_SLOTS) : [],
        failed: Array.isArray(body.failed) ? body.failed.slice(0, FP_SLOTS) : [], at: now() };
      job.step = null; job.stage = "done";
      if (body.ok !== true && !job.error) job.error = "会话归档失败";
    }
    job.updatedAt = now();
    persist();
    return { ok: true };
  }

  return { start, retry, status, cancel, poll, result, control, restore,
    get active() { return job ? publicJob(job) : null; } };
}
