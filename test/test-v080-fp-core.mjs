// 0.8.0 指纹核心回归的改写版：发题已交给本机 DIC 的聊天会话，
// 这里覆盖参考库加载、合并语义与一次比对的输入形状。
import assert from "node:assert/strict";
import { loadFpDetector, refreshFpBank, mergeAnalyses, fingerprintRecord, FP_TOP, FP_HISTORY, ROUND_SIZE } from "../lib/fingerprint.mjs";
import { createFingerprintBroker } from "../lib/fp-broker.mjs";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let pass = 0, fail = 0;
const ok = (name, value) => { if (value) pass++; else { fail++; console.log("FAIL", name); } };
const eq = (name, got, want) => {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};

eq("每轮并发 3 个请求", ROUND_SIZE, 3);
eq("候选只留前 10", FP_TOP, 10);
eq("历史只留 100 条", FP_HISTORY, 100);

// ---------- 1. 参考库：命中缓存不下载，失败不动旧缓存 ----------
{
  const dir = mkdtempSync(join(tmpdir(), "ir-bank-core-"));
  const cache = join(dir, "data.bin");
  writeFileSync(cache, "OLD");
  const stages = [];
  const good = await refreshFpBank(cache, {
    onProgress: (p) => stages.push(p.stage),
    loader: async ({ cache: target }) => { writeFileSync(target, "NEW"); return { builtAt: "2027-01-01T00:00:00.000Z" }; },
  });
  eq("更新成功", good.ok, true);
  eq("返回新库构建时间", good.builtAt, "2027-01-01T00:00:00.000Z");
  eq("新库已替换旧缓存", readFileSync(cache, "utf8"), "NEW");
  ok("更新过程有进度", stages[0] === "download" && stages.includes("swap"));
  const bad = await refreshFpBank(cache, {
    loader: async ({ cache: target }) => { writeFileSync(target, "HALF"); throw new Error("network down"); },
  });
  eq("下载失败不报成功", bad.ok, false);
  ok("失败原因带回", /network down/.test(bad.error));
  eq("失败不覆盖旧缓存", readFileSync(cache, "utf8"), "NEW");
  ok("失败不留临时文件", !existsSync(cache + ".next"));
  let downloads = 0;
  const loaded = await loadFpDetector(cache, { loader: async ({ cache: target }) => { downloads++; writeFileSync(target, "CACHED"); return { builtAt: 7, analyze: () => ({}) }; } });
  eq("命中缓存时调用一次加载器", downloads, 1);
  eq("加载器读到的是同一个缓存文件", loaded.builtAt, 7);
}

// ---------- 2. 合并语义：闭集排名，不确认库外身份 ----------
{
  const merged = mergeAnalyses([
    { decision: "scored", used_outputs: 3, results: [{ model: "a", display_name: "A", score: 0.8, probability: 0.8 }] },
    { decision: "scored", used_outputs: 3, results: [{ model: "a", display_name: "A", score: 0.6, probability: 0.6 }] },
  ]);
  eq("合并后判定仍是 scored", merged.decision, "scored");
  eq("合并后取平均分", merged.results[0].score, 0.7);
  eq("合并记录覆盖轮数", merged.results[0].rounds, 2);
  eq("合并记录平均概率", merged.results[0].probability, 0.7);
  ok("证据说明只比较库内候选", /不包含库外模型/.test(merged.evidence.reason));
}

// ---------- 3. 一次比对的输入形状：只用成功且有正文的回答 ----------
{
  const broker = createFingerprintBroker({
    detectorLoader: async () => ({ builtAt: 9, detector: { analyze: (outputs) => ({ decision: "scored", used_outputs: outputs.length, results: [{ model: "x", score: 1 }] }) } }),
    merge: mergeAnalyses,
  });
  const started = broker.start({ token: 7_800_000_001, model: { provider: "p", model: "m" }, rounds: 1 });
  eq("任务开始", started.ok, true);
  const open = broker.poll();
  await broker.result({ kind: "open", stepId: open.step.id, jobId: open.step.jobId, ok: true, sessions: ["s1", "s2", "s3"] });
  const ask = broker.poll();
  eq("一轮三个会话", ask.step.slots.length, 3);
  await broker.result({ kind: "ask", stepId: ask.step.id, jobId: ask.step.jobId, ok: true, results: [
    { slot: 0, ok: true, text: "1 2 3" }, { slot: 1, ok: true, text: "   " }, { slot: 2, ok: false, error: "boom" },
  ] });
  const state = broker.status(7_800_000_001).job;
  eq("只有一条有效回答进入比对", state.merged ? state.merged.used_outputs ?? null : null, 1);
  const record = fingerprintRecord({ providerId: "p", account: "", modelId: "m", rounds: 1, decision: state.merged.decision, results: state.merged.results });
  eq("记录保留候选", record.results.length, 1);
}

console.log(pass + " pass / " + fail + " fail");
process.exit(fail ? 1 : 0);
