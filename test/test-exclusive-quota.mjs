// 第 6 条：模型专属额度的到期时间只属于那个模型，不能跑到账号行上。
//
// 用户实测场景：workbuddy 账号整体还有 100 积分、29 天后才到期，
// 而 2 小时后到期的是「deepseek-v4.1-flash token」这条模型专属额度。
// 账号行必须报 29 天，那条 2 小时只能出现在 deepseek-v4.1-flash 自己的最快过期里。
import { windowsOf, quotaChoices, modelsOfSpan, quotaAppliesTo, collect } from "../lib/endurance.mjs";

let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}
function ok(name, v) { if (v) pass++; else { fail++; console.log("FAIL", name); } }

const HOUR = 3600_000;
const now = Date.parse("2026-12-02T12:00:00Z");

// ── 1) 白名单算专属，黑名单不算 ────────────────────────────
eq("models 白名单算专属", modelsOfSpan({ models: ["a"] }), ["a"]);
eq("notModels 不是白名单", modelsOfSpan({ notModels: ["a"] }), null);

const only = { name: "专属 token", models: ["deepseek-v4.1-flash"] };
ok("白名单命中该模型", quotaAppliesTo(only, ["deepseek-v4.1-flash"]));
ok("白名单不命中别的模型", !quotaAppliesTo(only, ["kimi-k3.1-pro"]));
const black = { name: "Credits", notModels: ["hy4flash-free"] };
ok("黑名单不算任何模型专属", !quotaAppliesTo(black, ["deepseek-v4.1-flash"]));

// ── 2) 账号行只报非专属额度 ────────────────────────────────
// 造一份真实形状的 entry：Credits 29 天后到期（黑名单，不覆盖两个免费模型），
// 外加一条 2 小时后到期的模型专属 token 窗口（白名单只给 deepseek-v4.1-flash）。
const entry = {
  quota: {
    windows: [
      { name: "Credits", balance: 100, limit: 100, resetsAt: now + 29 * 24 * HOUR },
      { name: "deepseek-v4.1-flash token", balance: 9e9, limit: 1e10, resetsAt: now + 2 * HOUR },
    ],
  },
  spans: [
    { notModels: ["hy4flash-free", "deepseek-v4.1-flash"] },
    { models: ["deepseek-v4.1-flash"] },
  ],
};

const ws = windowsOf(entry, now);
const choices = quotaChoices(ws, "");
const cs = (n) => choices.find((c) => c.name === n);
ok("两个窗口都读出来了", !!cs("Credits") && !!cs("deepseek-v4.1-flash token"));
eq("Credits 是通用额度", cs("Credits").scope, "general");
eq("专属 token 是专属额度", cs("deepseek-v4.1-flash token").scope, "limited");

const general = choices.filter((c) => c.at != null && c.scope !== "limited" && c.left > 0).sort((a, b) => a.at - b.at);
eq("账号行报的是 Credits", general[0] && general[0].name, "Credits");
ok("账号行的到期时间不是 2 小时后", general[0] && Math.abs(general[0].at - now) > 24 * HOUR);

// ── 3) 端到端：真实形状的上下文走一遍 collect ──────────────
const mkModel = (id) => ({ id, apiId: id, name: id, rate: 1, cost: { input: 1, output: 1, cache: { read: 0, write: 0 } }, context: 1000 });
const providersJson = {
  providers: [{ id: "workbuddy-ai", models: ["deepseek-v4.1-flash", "kimi-k3.1-pro"] }],
  groups: [],
};
const data = collect({
  providersJson,
  pluginProviders: [{ id: "workbuddy-ai", name: "WorkBuddy AI", models: [mkModel("deepseek-v4.1-flash"), mkModel("kimi-k3.1-pro")], accounts: [{ accountId: "acct", key: "acct" }] }],
  // quotas.json 的键是 "provider/account"，不是行键那种 "provider|account"。
  quota: { "workbuddy-ai/acct": entry },
  quotaHistory: {},
  creditsDaily: {},
  settings: {},
  ix: { days: {}, models: {} },
  typeOverrides: {}, scopes: {}, quotaPicks: {},
  nowMs: now,
});
const row = data.rows[0];
ok("有账号行", !!row);
if (row) {
  const credits = (row.quotas || []).find((q) => q.name === "Credits");
  ok("账号行的最快过期来自 Credits", credits && Math.abs(row.expiringAt - credits.at) < 1);
  const own = row.models.find((m) => m.id === "deepseek-v4.1-flash");
  const other = row.models.find((m) => m.id === "kimi-k3.1-pro");
  ok("专属额度出现在对应模型的最快过期", own && own.expiringAt != null && Math.abs(own.expiringAt - now) < 3 * HOUR);
  ok("别的模型拿不到这条专属到期时间", other && (other.expiringAt == null || Math.abs(other.expiringAt - now) >= 3 * HOUR));
  ok("账号行没有把 2 小时写进最快过期", Math.abs(row.expiringAt - (now + 2 * HOUR)) > HOUR);
}

// ── 4) 认不出来的专属额度一律忽略 ──────────────────────────
const unknown = quotaChoices(windowsOf({
  quota: { windows: [{ name: "神秘额度", balance: 5, limit: 5, resetsAt: now + 2 * HOUR }] },
  spans: [{ models: ["根本不存在的模型"] }],
}, now), "");
eq("对不上任何模型的额度仍标记为专属", unknown[0] && unknown[0].scope, "limited");
ok("对不上任何模型的额度不算任何模型可用", !quotaAppliesTo(unknown[0], ["deepseek-v4.1-flash", "kimi-k3.1-pro"]));

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
