// 网关中间件（routing.mjs）的静态闸门。
//
// 为什么需要它：magpie 的中间件不在 Bun 里跑，而是在网关进程里用 moejs 跑。
// 那个沙箱没有 Node API，也「只能相对路径导入插件目录里的文件」。一旦生成器
// 写进 node: 内置模块或包名，magpie 会整份拒绝加载（插件页与 `magpie plugin
// list` 里显示 "middleware ... didn't load"），路由策略于是一条都不生效，
// 而这种失效是静默的：请求照常走，只是不再按方案改道。
//
// 这条规则只对中间件成立。Bun 宿主（host.js / hooks.mjs）可以自由用 node:*。

// 相对路径之外的 import 一律不允许；插件目录之外的相对路径同样不允许。
export const ALLOWED_SPECIFIER = /^[.][.]?\//;

const IMPORT_PATTERNS = [
  // import ... from "x" / export ... from "x" / import "x"
  /(?:^|[;\s])(?:import|export)\s*(?:[^"'\x60;]*?)\s*from\s*["']([^"']+)["']/g,
  /(?:^|[;\s])import\s*["']([^"']+)["']/g,
  // 动态 import("x") —— 中间件里也不允许，绕不过闸门。
  /(?:^|[;\s])import\s*\(\s*["']([^"']+)["']\s*\)/g,
  // require("x") 在 moejs 里本来也不存在，出现即是错的。
  /(?:^|[;\s])require\s*\(\s*["']([^"']+)["']\s*\)/g,
];

// The generator puts user/model strings in one JSON literal. Never interpret
// an error keyword such as "fetch(" or "process.env" inside that data as code.
// Keep the original line on parse failure so appended executable code is audited.
function withoutRoutingData(source) {
  return String(source || "").replace(/^const DATA = ([^\r\n]*);$/gm, (line, literal) => {
    try { JSON.parse(literal); return "const DATA = {};"; } catch { return line; }
  });
}

// 从源码里取出模块说明符并去重。
export function importSpecifiers(source) {
  const text = withoutRoutingData(source), out = [];
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let hit;
    while ((hit = pattern.exec(text))) {
      const value = hit[1];
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

// 把相对说明符解析成插件目录内的绝对路径；越界或不像文件时返回 null。
export function resolveSpecifier(fromFile, specifier) {
  const segments = String(specifier || "").replace(/\\/g, "/").split("/");
  const base = String(fromFile || "").replace(/\\/g, "/").split("/");
  base.pop();
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") { if (!base.length) return null; base.pop(); continue; }
    base.push(segment);
  }
  return base.join("/");
}

// 中间件沙箱的硬性要求：不允许顶层 await 之外的宿主能力，也不允许非相对导入。
export const FORBIDDEN_GLOBALS = [
  ["process", /(?:^|[^A-Za-z0-9_.])process\s*\./],
  ["fetch", /(?:^|[^A-Za-z0-9_.])fetch\s*\(/],
  ["setTimeout", /(?:^|[^A-Za-z0-9_.])setTimeout\s*\(/],
  ["setInterval", /(?:^|[^A-Za-z0-9_.])setInterval\s*\(/],
];

// 审一份中间件源码：返回问题列表（空数组代表通过）。
export function auditSource(source, { file = "routing.mjs" } = {}) {
  const problems = [];
  for (const specifier of importSpecifiers(source)) {
    if (!ALLOWED_SPECIFIER.test(specifier)) problems.push(`${file}: imports "${specifier}" (only relative files beside it are allowed)`);
    else if (!resolveSpecifier(file, specifier)) problems.push(`${file}: imports "${specifier}" outside the plugin directory`);
  }
  // These globals are not available in the gateway sandbox.
  const code = withoutRoutingData(source);
  for (const [name, pattern] of FORBIDDEN_GLOBALS) if (pattern.test(code)) problems.push(`${file}: uses ${name}, which the middleware sandbox does not provide`);
  return problems;
}

// 从入口文件出发，把整张可达的本地 import 图审一遍；source 可覆盖入口内容
// （生成器在落盘前审核「将要写入」的文本，此时文件还是旧版本）。
export async function auditTree({ root, entry, source, readFile }) {
  const normalize = (value) => String(value || "").replace(/\\/g, "/");
  const rootPath = normalize(root).replace(/\/+$/, "");
  const entryPath = normalize(entry);
  const read = readFile || (async (file) => { throw new Error("no reader"); });
  const seen = new Set(), problems = [], queue = [{ file: entryPath, text: source }];
  while (queue.length) {
    const item = queue.shift();
    if (seen.has(item.file)) continue;
    seen.add(item.file);
    let text = item.text;
    if (typeof text !== "string") {
      try { text = await read(item.file); }
      catch { problems.push(`${item.file}: missing file reachable from the middleware`); continue; }
    }
    const relative = item.file.startsWith(rootPath + "/") ? item.file.slice(rootPath.length + 1) : item.file;
    problems.push(...auditSource(text, { file: relative }));
    for (const specifier of importSpecifiers(text)) {
      if (!ALLOWED_SPECIFIER.test(specifier)) continue;
      const target = resolveSpecifier(item.file, specifier);
      if (!target) continue;
      if (!target.startsWith(rootPath + "/")) { problems.push(`${relative}: imports "${specifier}" outside ${rootPath}`); continue; }
      queue.push({ file: target });
    }
  }
  return problems;
}
