// 0.9.2 回归（离线 + 真实 magpie 配置只读）：
//   * 通用模型 ID 解析到同族最新（deepseek-flash → 最新的 deepseek flash）；
//   * 内置 Smart 默认步骤 = 维护者当前在用的那套；
//   * 指纹把 499 / 宿主重启判定为可重试，用户取消仍然不重试；
//   * 上游异常避让能落盘并在过期后自动失效；
//   * 多账号供应商按账号出行，各账号只显示自己能用的模型；
//   * 已死的旧插件 ID（xxx-plugin）不再单独出一行。
import assert from "node:assert/strict";
import { readJSON, readUsageIndex, collect } from "./lib/endurance.mjs";
import { createModelIndex } from "./lib/model-library.mjs";
import { BUILTIN, defaultSchemes } from "./lib/schemes.mjs";
import { runFingerprintRun, claimRun, memoryStore, newOwner } from "./lib/fp-run.mjs";
import { recordAvoid, readAvoid, readAvoidInfo, compactAvoid, avoidKey, AVOID_FILE } from "./lib/avoid-journal.mjs";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (name, value) => { if (value) pass++; else { fail++; console.log("FAIL", name); } };
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};
const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- 需求 3
{
  // Explicit deterministic fixture: a clean release clone has no maintainer cache.
  const lib = { models: [
    {id:"deepseek-v4-flash",name:"DeepSeek V4 Flash",providerId:"deepseek",releaseDate:"2026-04-24"},
    {id:"deepseek-v4.1-flash-1017",name:"DeepSeek V4.1 Flash 1017",providerId:"deepseek",releaseDate:"2026-10-17"},
  ] };
  const ix = createModelIndex(lib);
  const id = (q) => ix.lookup({ id: q })?.id || null;
  // 用户原话：deepseek-flash 一般指最新版的 deepseek flash。
  eq("deepseek-flash 指向同族最新", id("deepseek-flash"), "deepseek-v4.1-flash-1017");
  // 带版本号的必须精确命中，不能被"同族最新"悄悄改写价格。
  eq("带版本号仍精确匹配", id("deepseek-v4-flash"), "deepseek-v4-flash");
  eq("完整 ID 仍精确匹配", id("deepseek-v4.1-flash-1017"), "deepseek-v4.1-flash-1017");
  eq("库里没有的仍然返回 null", id("totally-unknown-xyz"), null);
}

// ---------------------------------------------------------------- 需求 4
{
  eq("内置方案仍是 Smart", defaultSchemes()[0].name, "Smart");
  eq("内置默认五条", BUILTIN.steps.length, 5);
  const live = readJSON(join(homedir(), ".config", "magpie", "plugins.json"));
  const stored = (live?.plugins || []).map((x) => x?.options?.schemes?.find((s) => s?.builtin === true)).find(Boolean);
  if (stored) {
    eq("内置默认等于维护者当前配置", BUILTIN.steps, stored.steps.map((s) => ({
      billing: s.billing, account: s.account, filter: s.filter, sort: s.sort,
    })));
  }
}

// ---------------------------------------------------------------- 需求 5
{
  const analyze = (outs) => ({ decision: "scored", used_outputs: outs.length, results: [{ model: "m", display_name: "M", score: 1 }] });
  async function makeRun(count = 1) {
    const owner = newOwner(1);
    const store = memoryStore();
    const claimed = await claimRun(store, {
      token: 7_920_000_000 + count, owner,
      challenges: [[...Array.from({ length: count }, (_, i) => ({ prompt: "第 " + (i + 1) + " 题", expected_count: 3 }))]],
      meta: { providerId: "p", modelId: "m", accountPin: "p/a" },
    });
    return { store, run: claimed.run, owner };
  }
  // 宿主重启：magpie 回 499 + "the agent canceled the request"。
  {
    const { store, run, owner } = await makeRun(1);
    let asks = 0;
    const out = await runFingerprintRun({
      store, run, owner, concurrency: 1, tries: 2, analyze, retryBaseMs: 1, retryMaxMs: 2,
      ask: async ({ index }) => {
        asks++;
        if (asks === 1) return {
          ok: false, index, ms: 2, expected_count: 3, httpStatus: 499,
          error: "HTTP 499：the agent canceled the request",
          code: "hostrestart", retryable: true,
        };
        return { ok: true, index, text: "42", numbers: 1, ms: 3, response_model: "p/m" };
      },
    });
    eq("499 会重试一次", asks, 2);
    eq("499 重试后样本成功", out.samples[0].ok, true);
  }
  // 用户取消必须一刀两断，不能被"可重试"吞掉。
  {
    const { store, run, owner } = await makeRun(1);
    let asks = 0;
    const out = await runFingerprintRun({
      store, run, owner, concurrency: 1, tries: 2, analyze, retryBaseMs: 1, retryMaxMs: 2,
      ask: async ({ index }) => {
        asks++;
        return { ok: false, index, ms: 1, expected_count: 3, error: "已取消", code: "cancelled", retryable: false };
      },
    });
    eq("取消不重试", asks, 1);
    eq("取消不写入结果", out.samples[0].ok, false);
  }
}

// ---------------------------------------------------------------- 需求 7
{
  const work = mkdtempSync(join(tmpdir(), "ir-avoid-"));
  const file = join(work, AVOID_FILE);
  const t0 = 1_800_000_000_000;
  eq("避让键是 provider|model", avoidKey("p", "m"), "p|m");
  eq("缺账号或模型时不生成键", avoidKey("", "m"), "");
  await recordAvoid(file, "p", "m", t0 + 60_000);
  await recordAvoid(file, "p", "m2", t0 - 1);
  await recordAvoid(file, "q", "m", t0 + 30_000);
  const live = await readAvoid(file, t0);
  eq("只读回还没过期的", Object.keys(live).sort(), ["p|m", "q|m"]);
  eq("截止时间原样保留", live["p|m"], t0 + 60_000);
  eq("全部过期时读回空表", await readAvoid(file, t0 + 120_000), {});
  await compactAvoid(file, t0);
  const after = await readAvoid(file, t0);
  eq("压缩后保留有效记录", Object.keys(after).sort(), ["p|m", "q|m"]);
  await recordAvoid(file, "p", "late", t0 + 90_000);
  const updated = await readAvoid(file, t0);
  eq("追加不丢已有记录", Object.keys(updated).sort(), ["p|late", "p|m", "q|m"]);
  await recordAvoid(file, "p", "why", t0 + 70_000, "插件判定上游异常（回复正文）");
  const detailed = await readAvoidInfo(file, t0);
  eq("避让记录带上给预览看的原因", detailed["p|why"].reason, "插件判定上游异常（回复正文）");
  eq("没有原因的旧记录仍可读", detailed["p|m"].reason, "");
  eq("带原因的记录也读得出截止时间", detailed["p|why"].until, t0 + 70_000);
  await compactAvoid(file, t0);
  eq("压缩后原因不丢", (await readAvoidInfo(file, t0))["p|why"].reason, "插件判定上游异常（回复正文）");
  rmSync(work, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 需求 1、2（真实配置只读）
{
  const cfg = join(homedir(), ".config", "magpie");
  const providersJson = readJSON(join(cfg, "providers.json")) || { providers: [], groups: [] };
  const pluginProviders = readJSON(join(cfg, "plugin-providers.json")) || [];
  const quota = readJSON(join(cfg, "quotas.json")) || {};
  const quotaHistory = readJSON(join(cfg, "quota-history.json")) || {};
  const creditsDaily = readJSON(join(cfg, "credits-daily.json")) || {};
  const settings = readJSON(join(cfg, "settings.json")) || {};
  const accountOf = (pid) => (pluginProviders.find((x) => x.id === pid)?.accounts?.[0]?.accountId) || "";
  const work = mkdtempSync(join(tmpdir(), "ir-v092-"));
  const IX = join(work, "index.json");
  copyFileSync(join(HERE, ".ir-usage-index.json"), IX);
  const ix = await readUsageIndex(IX, join(cfg, "usage.jsonl"), accountOf);
  const data = collect({ providersJson, pluginProviders, quota, quotaHistory, creditsDaily, settings, ix, typeOverrides: {}, scopes: {}, quotaPicks: {} });

  // 配置 ID 是路由身份，不能因目录存在无后缀 ID 而丢启用供应商。
  eq("每行保留真实已启用配置 ID", data.rows.every(r=>providersJson.providers.some(p=>p.id===r.providerId&&!p.off&&!p.hidden&&!p.noModels)), true);
  eq("没有 -plugin 结尾的显示名", data.rows.filter((r) => /-plugin$/i.test(String(r.providerName || ""))).length, 0);

  // 需求 1：多账号供应商按账号出行。
  const mclaw = data.rows.filter((r) => r.providerId === "mclaw");
  const mclawQuotaKeys = Object.keys(quota).filter((k) => k.startsWith("mclaw/"));
  eq("mclaw 每个账号一行", mclaw.length, mclawQuotaKeys.length);
  eq("mclaw 账号各不相同", new Set(mclaw.map((r) => r.account)).size, mclaw.length);
  eq("mclaw 每行都有额度结论", mclaw.every((r) => r.totalLeft != null || r.quotas.length > 0), true);

  // 需求 1：账号专属模型清单必须分别显示（xingchi 账号2 只有 gpt-6.1-sol）。
  const xc = data.rows.filter((r) => r.providerId === "xingchi");
  for (const row of xc) {
    const acct = (pluginProviders.find((x) => x.id === "xingchi")?.accounts || []).find((a) => (a.accountId || "") === row.account);
    if (!acct || !Array.isArray(acct.models) || !acct.models.length) continue;
    const allowed = new Set(acct.models.map(String));
    eq("xingchi " + (row.account || "(空账号)") + " 只显示本账号可用模型",
      row.models.every((m) => allowed.has(m.id) || allowed.has(m.apiId || "")), true);
    ok("xingchi " + (row.account || "(空账号)") + " 模型数与账号清单一致", row.models.length <= allowed.size);
  }
  rmSync(work, { recursive: true, force: true });
}

console.log("pass: " + pass + " fail: " + fail);
if (fail) process.exitCode = 1;
