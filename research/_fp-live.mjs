// 一次真实的指纹测试（用户已同意消耗少量额度）：走本机 magpie 网关，1 轮 3 个并发请求。
// 只读网关，不写任何 magpie 配置；结果打印出来核对。
import { loadFpDetector, runFingerprint } from "../lib/fingerprint.mjs";
import { join } from "node:path";
import { existsSync } from "node:fs";

const providerId = process.argv[2] || "trustoken";
const modelId = process.argv[3] || "kimi-k3.1-pro";
const account = process.argv[4] || "159****6373";
const rounds = Number(process.argv[5] || 1);

const bank = join(process.cwd(), ".ir-fp-data-live.bin");
const t0 = Date.now();
const { detector, builtAt } = await loadFpDetector(bank);
console.log("参考库", builtAt, "加载耗时", Date.now() - t0, "ms");

const t1 = Date.now();
const out = await runFingerprint({
  url: "http://127.0.0.1:3425",
  model: providerId + "/" + modelId,
  account,
  rounds,
  detector,
  onProgress: (p) => console.log("  进度", p.stage, p.round + "/" + p.total, "done=" + p.done, p.analysis || ""),
});
console.log("总耗时", Date.now() - t1, "ms");
console.log("decision:", out.decision, "| prediction:", out.prediction, "|", out.predictionName);
console.log("样本:", JSON.stringify(out.samples));
console.log("前 10:");
for (const [i, r] of out.results.slice(0, 10).entries()) {
  console.log("  " + (i + 1) + ".", r.model, r.display_name || "", "score=" + r.score, "p=" + r.probability);
}
