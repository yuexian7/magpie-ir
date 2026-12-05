// 仅用于离线预览：按新规则列 / 新价格算法重建 research/preview/data.js。
// 不改 page/data.js；真实插件启动时会由 host 重新生成。
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import { RULE_COLUMNS, normalizeSchemes } from "../lib/schemes.mjs";
import { readModelLibrary, createModelIndex, modelMetrics, applyLibraryRates } from "../lib/model-library.mjs";

const sandbox = { window: {} };
vm.runInNewContext(readFileSync("page/data.js", "utf8"), sandbox);
const d = sandbox.window.__IR_DATA__;

d.ruleColumns = JSON.parse(JSON.stringify(RULE_COLUMNS));
d.schemes = normalizeSchemes(d.schemes);

const library = await readModelLibrary(".ir-model-library.json");
const index = createModelIndex(library);
const rows = d.rows || [];
for (const row of rows) {
  for (const m of row.models || []) {
    const lib = index.lookup(m);
    const metrics = modelMetrics(m, lib);
    m.price = metrics.price;
    if (m.intelligence == null) m.intelligence = metrics.intelligence;
    if (m.libraryId == null) m.libraryId = metrics.libraryId;
  }
}
// 倍率兜底与宿主同一个函数：同一供应商里缓存读取价最低的记 1 倍。
const byProvider = new Map();
for (const row of rows) {
  if (!byProvider.has(row.providerId)) byProvider.set(row.providerId, { id: row.providerId, models: [] });
  for (const m of row.models || []) byProvider.get(row.providerId).models.push(m);
}
applyLibraryRates([...byProvider.values()], library);
// 模型行「最快过期」按 1 额度约耗 token 估算续航。
for (const row of rows) {
  for (const m of row.models || []) {
    if (m.expiringTokens == null && m.expiringLeft != null && m.perUnit > 0) {
      m.expiringTokens = m.expiringLeft * m.perUnit;
    }
  }
}

writeFileSync("research/preview/data.js", "window.__IR_DATA__ = " + JSON.stringify(d) + ";\n", "utf8");
console.log("patched preview data:", rows.length, "rows,", d.ruleColumns.length, "rule columns");
