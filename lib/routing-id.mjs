// IR 方案在 magpie 里的路由键：`<插件前缀>/<方案 slug>`。
// 前缀由 magpie 按插件来源决定：npm / git 安装取包名，文件夹安装取文件夹名，
// 再把策略名不允许的字符换成 -（internal/plugin/store.go 的 ShortName，
// internal/middleware/points.go 的 routing）。IR 不能只认 `IR/`：
// 正式安装的包名是 magpie-intelligent-routing，旧写法会让方案不被 magpie 提供，
// 路由组静默退回「按顺序」。
const BAD_PREFIX = /[^A-Za-z0-9._-]+/g;

export function routingPrefixFromName(name) {
  const short = String(name || "").replace(BAD_PREFIX, "-").replace(/^-+|-+$/g, "");
  return short || "plugin";
}

export function schemeRoutingId(prefix, slug) {
  const s = String(slug || "").trim();
  return s ? routingPrefixFromName(prefix) + "/" + s : "";
}

// 从路由键取方案 slug：认当前前缀，也认旧版页面写过的 `IR/` 和 npm 包名。
// 裸 slug 只在已知方案名里认，避免把 magpie 内置的 `order` 当成方案。
export function schemeSlugOf(id, prefix, slugs = []) {
  const raw = String(id == null ? "" : id).trim();
  if (!raw) return "";
  const heads = [...new Set([routingPrefixFromName(prefix), "IR", "magpie-intelligent-routing"])];
  for (const head of heads) {
    const part = head + "/";
    if (raw.startsWith(part)) return raw.slice(part.length);
  }
  if (!raw.includes("/") && (slugs || []).some((s) => String(s) === raw)) return raw;
  return "";
}
