// DIC 上报的模型列表缓存（.ir-fp-catalog.json）。
//
// 为什么要落盘：IR 页面不该为了「拿到模型列表」一直跟 DIC 保持连通。列表拿到
// 一次就存在本地，下次打开页面先读缓存；页面写了新的 irFpCatalogAt（加载/点
// 刷新按钮）才重新问一次。
//
// 结构：{ at, providers, savedAt }
//   at        DIC 那边这份列表的版本时间（来自 /v1/fp/catalog 的 at）
//   providers 供应商/模型数组（页面按 id / models / efforts 消费）
//   savedAt   本地写入时间：排查「这份缓存多久没更新」用
//
// 这里只做两件事：把桥接回来的列表规整成页面认识的形状、读写这一个文件。
// 写用临时文件 + rename 原子替换，任何时刻读到的都是完整 JSON。
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export const FP_CATALOG_FILE = ".ir-fp-catalog.json";

const text = (v) => (typeof v === "string" ? v : "");
// 思考档位是对象数组（DIC 从 DSH 的 resolveModelInfo().reasoning 拿到
// { id, name }）。旧缓存里可能是裸字符串，逐项兼容成同样的形状；页面按
// e.id / e.name 消费，不能在这里把它过滤成空数组——否则页面上所有模型都
// 只剩一个「默认」档位。
const efforts = (v) => {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const e of v) {
    if (typeof e === "string" && e) out.push({ id: e, name: e });
    else if (e && typeof e === "object" && text(e.id)) out.push({ id: text(e.id), name: text(e.name) || text(e.id) });
  }
  return out.slice(0, 12);
};

// 只留页面真正用到的字段：DIC 的其它上报内容不搬进 IR 的状态文件。
export function normalizeCatalog(providers) {
  if (!Array.isArray(providers)) return [];
  const out = [];
  for (const p of providers) {
    if (!p || typeof p !== "object" || !text(p.id)) continue;
    const models = [];
    for (const m of Array.isArray(p.models) ? p.models : []) {
      if (!m || typeof m !== "object" || !text(m.id)) continue;
      models.push({ id: m.id, name: text(m.name), efforts: efforts(m.efforts), defaultEffort: text(m.defaultEffort) });
    }
    out.push({ id: p.id, name: text(p.name), models });
  }
  return out;
}

// 页面拿到的就是 {at, providers} 两样；缺字段/坏文件一律退回空列表，不抛。
export function catalogView(value) {
  const src = value && typeof value === "object" ? value : {};
  const at = Number(src.at);
  return { at: Number.isFinite(at) && at > 0 ? at : 0, providers: normalizeCatalog(src.providers) };
}

export function catalogPath(pluginDir) {
  return join(pluginDir, FP_CATALOG_FILE);
}

export async function readFpCatalog(pluginDir) {
  try { return catalogView(JSON.parse(await readFile(catalogPath(pluginDir), "utf8"))); }
  catch { return { at: 0, providers: [] }; }   // 没缓存或被写坏都当空，页面显示「还没有列表」
}

// 只有非空列表才值得落盘：空列表说明 DIC 还没上报，交给宿主下一秒重试。
// 先写同目录临时文件再 rename：读到旧文件也不会读到半个 JSON。
export async function writeFpCatalog(pluginDir, catalog, now = Date.now()) {
  const view = catalogView(catalog);
  if (!view.providers.length) return null;
  const value = { at: view.at, providers: view.providers, savedAt: now };
  const file = catalogPath(pluginDir);
  const tmp = file + "." + process.pid + "." + now + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
    // Windows 上杀毒/索引/并发读者可能短暂锁住目标：有界退避重试 rename。
    // 绝不删目标、也绝不退回直接写——那样读者会看到半个 JSON。
    for (let attempt = 0; ; attempt++) {
      try { await rename(tmp, file); break; }
      catch (err) {
        if (!["EPERM", "EBUSY"].includes(err?.code) || attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 10 * (2 ** attempt)));
      }
    }
  } catch (err) {
    try { await unlink(tmp); } catch {}
    throw err;
  }
  return value;
}
