// 复算 magpie internal/plugin.ShortName：路径型插件取末段，再去掉种类前缀与 -auth 后缀
const bareName = (pkg) => { const i = Math.max(pkg.lastIndexOf("/"), pkg.lastIndexOf("\\")); return i >= 0 ? pkg.slice(i + 1) : pkg; };
const ShortName = (pkg) => {
  let p = bareName(pkg);
  for (const kind of ["middleware-", "opencode-", "tools-", "page-", "agent-"]) {
    if (p.startsWith(kind) && p.length > kind.length) { p = p.slice(kind.length); break; }
  }
  return p.endsWith("-auth") ? p.slice(0, -5) : p;
};
const spec = "D:\\WorkSpace\\magpie插件\\IR";
console.log(JSON.stringify({ spec, shortName: ShortName(spec), strategies: ["endurance", "s-abc123"].map((n) => ShortName(spec) + "/" + n) }, null, 2));
