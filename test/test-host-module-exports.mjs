// 回归：Magpie 的插件加载器（servers(mod)）会把入口模块导出的每个函数都当成
// 插件函数逐个调用；host.js 只能导出默认插件函数，否则 buildPools 等辅助函数
// 会被用 (input, options) 误调，整个插件加载失败（0.22.3 起的回归）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const mod = await import("../host.js");

// 与 magpie 的 plugin host 里 servers(mod) 相同的判定。
function servers(m) {
  const d = m.default;
  if (d && typeof d === "object" && ("server" in d || "id" in d || "tui" in d)) {
    return typeof d.server === "function" ? [d.server] : [];
  }
  const seen = new Set();
  const out = [];
  for (const v of Object.values(m)) {
    if (seen.has(v)) continue;
    seen.add(v);
    if (typeof v === "function") out.push(v);
    else if (v && typeof v === "object" && typeof v.server === "function") out.push(v.server);
  }
  return out;
}

assert.deepEqual(Object.keys(mod), ["default"], "host.js 只能有默认导出");
assert.equal(typeof mod.default, "function");
const fns = servers(mod);
assert.equal(fns.length, 1, "Magpie 只会拿到一个插件函数");
assert.equal(fns[0], mod.default);
// 加载阶段把每个拿到的函数用 (input, options) 调用一遍：这里只能调用默认导出，
// 不能因为辅助函数被误调而抛错。默认导出会启动宿主，所以只验证它确实是唯一函数。
const src = readFileSync(new URL("../host.js", import.meta.url), "utf8");
assert.equal(/^export\s+(?:(?:async\s+)?function|const|let|var|class)/m.test(src), false, "host.js 源码不能再有具名导出");
assert.ok(!/export\s+function\s+buildPools/.test(src), "buildPools 不再从宿主入口导出");
console.log("host.js module exports: default only, Magpie loader sees one plugin function PASS");
