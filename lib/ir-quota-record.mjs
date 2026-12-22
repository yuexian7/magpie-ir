// IR 自动记录额度：把宿主采到的额度快照按时间区间学成「每 1 额度约耗 token」。
//
// 和 quota-learning 的区别只在状态归属：IR 记录有独立的保留策略（默认 3 个月），
// 所以这里用自己的 empty/record/prune 入口，避免误用 magpie 的 6 个月索引时长。
// 区间学习本身仍复用 quota-learning 的唯一归因规则：一个额度区间里只有
// 一个模型有请求增量才成立；多模型无法唯一归属时跳过，绝不按 token 占比分摊。
import {
  emptyQuotaLearning,
  recordQuotaSnapshot,
  learnQuotaIntervals,
  pruneQuotaLearning,
} from "./quota-learning.mjs";

export const IR_QUOTA_RECORD_MONTHS = 3;

export function emptyIrQuotaRecord() {
  return emptyQuotaLearning();
}

// 入参与 recordQuotaSnapshot 完全一致：requests 为 null 时仍保留原始余额快照，
// 但它不能作为下一次区间学习的起点（quota-learning 已经这样处理）。
export function recordIrQuotaSnapshot(state, input) {
  return recordQuotaSnapshot(state, input);
}

export function pruneIrQuotaRecord(state, months = IR_QUOTA_RECORD_MONTHS, now = Date.now()) {
  return pruneQuotaLearning(state, months, now);
}

// 输出给续航引擎的样本口径刻意收窄：IR 值只用来补换算率，不并入 magpie 的
// token/耗额汇总，因此只需要 tokens/credits 与归属身份。
export function learnIrQuotaSamples(state) {
  return learnQuotaIntervals(state).map((s) => ({
    provider: s.provider,
    account: s.account,
    window: s.window,
    unit: s.unit,
    pool: s.pool,
    model: s.model,
    tokens: s.tokens,
    credits: s.credits,
    at: s.at,
    source: "ir-record",
  }));
}

// 与 learnQuotaIntervals 对齐的命名，便于宿主按原来的学习流程替换模块。
export function learnIrQuotaIntervals(state) {
  return learnIrQuotaSamples(state);
}
