// 最快过期的自然日期与 24h / 48h 警示边界。
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../page/app.css", import.meta.url), "utf8");
const start = app.indexOf("  function fmtTime(ms, nowMs = Date.now()) {");
const end = app.indexOf("\n  function fmtPct", start);
if (start < 0 || end < 0) throw new Error("找不到最快过期时间函数");
const ctx = vm.createContext({});
vm.runInContext(app.slice(start, end) + "\nglobalThis.fmtTime = fmtTime; globalThis.fmtExpiry = fmtExpiry;", ctx);

let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime();
const now = at(2026, 11, 30, 12);
const show = (ms) => {
  const v = ctx.fmtExpiry(ms, now);
  return v ? { text: v.text, tone: v.tone } : null;
};

eq("今天保留时分", show(at(2026, 11, 30, 13, 5)), { text: "今天 13:05", tone: "expiry-danger" });
eq("明天替换日期", show(at(2026, 12, 1, 9)), { text: "明天 09:00", tone: "expiry-danger" });
eq("明天超过24h为橙色", show(at(2026, 12, 1, 18)), { text: "明天 18:00", tone: "expiry-warning" });
eq("后天保留数字日期且仍在 72h 内", show(at(2026, 12, 3, 12)), { text: "12-03 12:00", tone: "expiry-warning" });
eq("24h整为红色", show(now + 86400000).tone, "expiry-danger");
eq("超过24h为橙色", show(now + 86400001).tone, "expiry-warning");
eq("48h整为橙色", show(now + 172800000).tone, "expiry-warning");
eq("71h59m 仍为橙色", show(now + 259199999).tone, "expiry-warning");
eq("超过72h不着色", show(now + 259200001).tone, "");
eq("已到期仍为红色", show(now - 1).tone, "expiry-danger");

const yearEnd = at(2026, 12, 31, 23);
const newYear = ctx.fmtExpiry(at(2027, 1, 1, 1), yearEnd);
eq("跨年明天", { text: newYear.text, tone: newYear.tone }, { text: "明天 01:00", tone: "expiry-danger" });
eq("无效时间为空", show(0), null);
eq("普通时间格式不受最快过期影响", ctx.fmtTime(at(2026, 12, 1, 9), now), "12-01 09:00");
eq("红色使用主题令牌", /\.expiry-(sub|time)\.expiry-danger,?[^{]*\{[^}]*color: var\(--bad\)/.test(css) || css.includes(".num .sub.expiry-danger { color: var(--bad); }"), true);
eq("橙色使用主题令牌", /\.expiry-time\.expiry-warning \{ color: var\(--warn\)/.test(css) || css.includes(".num .sub.expiry-warning { color: var(--warn); }"), true);

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
