import assert from "node:assert/strict";
import { createModelIndex, modelKey, modelMetrics } from "../lib/model-library.mjs";

const model = (id, name, extra = {}) => ({
  id,
  name,
  canonicalModelId: "",
  sourceKey: "",
  prices: { usd: { cacheRead: 0.1 }, cny: {} },
  abilityIndex: 70,
  ...extra,
});

const library = {
  models: [
    model("claude-opus-4-5", "Claude Opus 4.5", { abilityIndex: 91 }),
    // 这个条目的名称与上一条的 ID 归一化后相同；旧实现会让精确 ID 变成 null。
    model("claude-opus-4-5-20251101", "claude-opus-4-5", { abilityIndex: 92 }),
    model("gpt-5.4", "GPT-5.4"),
    model("qwen3.8-max", "Qwen3.8 Max"),
    model("qwen3.8-max-preview", "Qwen3.8 Max Preview"),
    model("qwen3.8-max-pro", "Qwen3.8 Max Pro"),
    model("kimi-k3", "Kimi K3"),
    model("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
    model("deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash Free"),
    model("alibaba/qwen4-max", "Qwen4 Max", {
      canonicalModelId: "alibaba/qwen4-max",
      sourceKey: "alibaba/qwen4-max",
    }),
    model("bar", "Exact Bar"),
    model("provider/bar", "Prefixed Bar"),
    model("vendor/only-prefixed", "Only Prefixed"),
    model("shared-a", "Shared Model"),
    model("shared-b", "Shared Model"),
    model("dup-id", "Dup A"),
    model("dup-id", "Dup B"),
  ],
};

const index = createModelIndex(library);
const idOf = (probe) => index.lookup(probe)?.id ?? null;

// modelKey 保留版本边界和后缀，只做大小写/分隔符归一化。
assert.equal(modelKey("GPT_TEST"), "gpt-test");
assert.equal(modelKey("Qwen 3.8 Max"), modelKey("qwen3.8-max"));
assert.notEqual(modelKey("gpt-5.4"), modelKey("gpt-54"));
assert.notEqual(modelKey("qwen3.8-max"), modelKey("qwen3-8-max"));
assert.notEqual(modelKey("qwen3.8-max"), modelKey("qwen3.8-max-preview"));
assert.notEqual(modelKey("qwen3.8-max"), modelKey("qwen3.8-max-pro"));
assert.notEqual(modelKey("deepseek-v4.1-flash-free"), modelKey("deepseek-v4.1-flash"));
assert.ok(modelKey("deepseek-v4.1-flash-free").endsWith("-free"));

// ID 与名称分层：另一个条目的同名名称不能污染精确 ID。
assert.equal(idOf({ id: "claude-opus-4-5" }), "claude-opus-4-5");
assert.equal(idOf({ id: "shared-a" }), "shared-a");
assert.equal(idOf({ id: "claude-opus-4-5-20251101" }), "claude-opus-4-5-20251101");
assert.equal(
  modelMetrics({ id: "claude-opus-4-5" }, index.lookup({ id: "claude-opus-4-5" })).intelligence,
  91,
);

// 完整 ID 优先于去前缀后的同名条目。
assert.equal(idOf({ id: "bar" }), "bar");
assert.equal(idOf({ id: "provider/bar" }), "provider/bar");

// 供应商前缀双向容错。
assert.equal(idOf({ id: "only-prefixed" }), "vendor/only-prefixed");
assert.equal(idOf({ id: "vendor/only-prefixed" }), "vendor/only-prefixed");
assert.equal(idOf({ id: "alibaba/qwen3.8-max" }), "qwen3.8-max");
assert.equal(idOf({ id: "qwen4-max" }), "alibaba/qwen4-max");
assert.equal(idOf({ canonicalModelId: "alibaba/qwen4-max" }), "alibaba/qwen4-max");
assert.equal(idOf({ sourceKey: "alibaba/qwen4-max" }), "alibaba/qwen4-max");

// 尾部 free 容错；精确 free 条目仍然优先，内部/中间 free 不剥离。
assert.equal(idOf({ id: "kimi-k3-free" }), "kimi-k3");
assert.equal(idOf({ id: "vendor/kimi-k3-free" }), "kimi-k3");
assert.equal(idOf({ id: "deepseek-v4.1-flash-free" }), "deepseek-v4.1-flash-free");
assert.equal(idOf({ id: "deepseek-v4.1-flash" }), "deepseek-v4.1-flash");
assert.equal(idOf({ id: "kimi-k3-notfree" }), null);
assert.equal(idOf({ id: "kimi-k3-free-tier" }), null);

// 版本数字严格：点、连字符和连续数字不能互相折叠。
assert.equal(idOf({ id: "gpt-5.4" }), "gpt-5.4");
assert.equal(idOf({ id: "gpt-54" }), null);
assert.equal(idOf({ id: "gpt-5-4" }), null);
assert.equal(idOf({ id: "qwen3-8-max" }), null);
assert.equal(idOf({ id: "claude-opus-45" }), null);
assert.equal(idOf({ id: "claude-opus-4-5-20251101" }), "claude-opus-4-5-20251101");

// preview/max/pro 是严格后缀，不能被 free 容错或其它后缀吞掉。
assert.equal(idOf({ id: "qwen3.8-max" }), "qwen3.8-max");
assert.equal(idOf({ id: "qwen3.8-max-preview" }), "qwen3.8-max-preview");
assert.equal(idOf({ id: "qwen3.8-max-pro" }), "qwen3.8-max-pro");
assert.equal(idOf({ id: "qwen3.8-max-plus" }), null);
assert.equal(idOf({ id: "qwen3.8-max-preview-free" }), "qwen3.8-max-preview");
assert.equal(idOf({ id: "qwen3.8-max-pro-free" }), "qwen3.8-max-pro");
assert.equal(idOf({ id: "qwen3.8-max-free" }), "qwen3.8-max");
assert.equal(idOf({ id: "qwen3.8-max-preview-pro" }), null);

// ID 没命中才查名称；ID 命中时名称不能反过来改结果。
assert.equal(idOf({ id: "unknown", name: "Qwen3.8 Max" }), "qwen3.8-max");
assert.equal(idOf({ id: "unknown", name: "Qwen3.8 Max Preview Free" }), "qwen3.8-max-preview");
assert.equal(idOf({ id: "qwen3.8-max-preview", name: "Qwen3.8 Max" }), "qwen3.8-max-preview");

// 歧义返回 null，绝不随机挑一个。
assert.equal(idOf({ id: "dup-id" }), null);
assert.equal(idOf({ id: "dup-id", name: "Dup A" }), null);
assert.equal(idOf({ id: "not-a-library-id", name: "Shared Model" }), null);

// 字符串输入仍可用；空输入安全。
assert.equal(index.lookup("gpt-5.4")?.id, "gpt-5.4");
assert.equal(index.lookup({}), null);
assert.equal(index.lookup(null), null);

console.log("model-library v0.7.3 ok");
