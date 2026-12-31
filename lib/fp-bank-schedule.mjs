// 参考库自动更新的纯决策：宿主每 10 秒调用一次，没有到期动作时只做内存/小状态判断。
// 用户手动「更新参考数据」永远优先；参考数据上次成功满 7 天后自动更新一次，
// 失败/被宿主重启打断后用自动 token 续跑（计入 FP_BANK_TRIES），失败后等 6 小时再试。
export const FP_BANK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const FP_BANK_AUTO_RETRY_MS = 6 * 60 * 60 * 1000;

// 返回 { token, automatic } 或 null（没有到期动作）。
export function fpBankAutoPlan({ state, manualToken = 0, now = Date.now(), ttl = FP_BANK_TTL_MS, retryMs = FP_BANK_AUTO_RETRY_MS } = {}) {
  const st = state && typeof state === "object" ? state : {};
  const last = Number(st.lastFpBankToken) || 0;
  const manual = Number(manualToken) || 0;
  if (manual > last) return { token: manual, automatic: false };
  // 上一个自动 token 还没处理完（宿主被重启打断）：按同一 token 续跑，
  // 这样 FP_BANK_TRIES 才能正确限制连续失败次数。
  const pending = Number(st.fpBankAutoToken) || 0;
  if (pending > last) return { token: pending, automatic: true };
  const haveBank = !!(st.fpBank && st.fpBank.builtAt);
  const lastAt = Number(st.fpBank?.at) || 0;
  const due = !haveBank || !lastAt || now - lastAt >= ttl;
  if (!due) return null;
  if (now - (Number(st.fpBankAutoAt) || 0) < retryMs) return null;
  return { token: Math.max(now, last + 1), automatic: true };
}