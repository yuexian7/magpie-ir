import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
const dir = process.cwd();
const src = join(dir, "page");
const out = join(dir, "research", "preview");
mkdirSync(join(out, "_magpie"), { recursive: true });
copyFileSync(join(src, "index.html"), join(out, "index.html"));
copyFileSync(join(src, "app.css"), join(out, "app.css"));
copyFileSync(join(src, "app.js"), join(out, "app.js"));
// 数据快照：去掉旧版悄悄写进去的 1 万默认值，跟宿主的迁移保持一致。
{
  const raw = readFileSync(join(src, "data.js"), "utf8");
  const json = JSON.parse(raw.replace(/^window\.__IR_DATA__\s*=\s*/, "").replace(/;\s*$/, ""));
  for (const key of Object.keys(json.perUnitDefaults || {})) if (json.perUnitDefaults[key] === 10000) delete json.perUnitDefaults[key];
  writeFileSync(join(out, "data.js"), "window.__IR_DATA__ = " + JSON.stringify(json) + ";\n");
}
// 指纹历史是宿主写出的独立脚本，预览也要有一份空的，页面才不报注入失败。
if (existsSync(join(src, "fingerprints.js"))) copyFileSync(join(src, "fingerprints.js"), join(out, "fingerprints.js"));
if (existsSync(join(src, "data-version.js"))) copyFileSync(join(src, "data-version.js"), join(out, "data-version.js"));
const bridgePath = join(out, "_magpie", "bridge.js");
if (!existsSync(bridgePath)) {
  const bridge = "window.magpie = { ready: Promise.resolve(), options: { get: () => Promise.resolve(JSON.parse(localStorage.getItem(\"ir_opts\") || \"{}\")), set: (o) => { localStorage.setItem(\"ir_opts\", JSON.stringify(o)); return Promise.resolve(o); } }, theme: \"light\", onTheme(){} };";
  writeFileSync(bridgePath, bridge);
}
// 单页预览：每张标签页一个文件，方便逐个截图检查。
const html = readFileSync(join(out, "index.html"), "utf8");
for (const page of ["endurance", "rules", "groups", "fingerprint", "settings"]) {
  const hook = '<script>window.__IR_TAB__="' + page + '";</script>\n</head>';
  writeFileSync(join(out, "page-" + page + ".html"), html.replace("</head>", hook));
}
// 路由预览：自动打开弹窗，核对 0 模型计数与已知模型名称。
writeFileSync(join(out, "page-route-preview.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="rules";</script>\n</head>')
    .replace("</body>", '<script>(function(){var n=0,t=setInterval(function(){var b=document.querySelector(\'[data-act="preview"]\');n++;if(b){b.click();clearInterval(t);setTimeout(function(){var g=document.querySelector(\'[data-rp="select"]\');if(g)g.click();},120);}else if(n>100)clearInterval(t);},30);})();</script>\n</body>'));
// 展开全部账号的续航页：核对模型行的样本、近似值与续航口径。
writeFileSync(join(out, "page-endurance-open.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="endurance"; window.__IR_OPEN_ALL__=true;</script>\n</head>'));
// 深色主题：magpie 给 <html> 打 data-theme，预览里自己也打一份，核对深色对比度。
writeFileSync(join(out, "page-endurance-dark.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="endurance"; window.__IR_OPEN_ALL__=true; document.documentElement.dataset.theme="dark";</script>\n</head>'));
// 长日志路径：核对设置页的日志行不会被挤成单字列（值可以省略，标签不许塌）。
{
  const raw = readFileSync(join(out, "data.js"), "utf8");
  const json = JSON.parse(raw.replace(/^window\.__IR_DATA__\s*=\s*/, "").replace(/;\s*$/, ""));
  json.logFile = "C:\\Users\\10975\\.config\\magpie\\plugins\\node_modules\\magpie-intelligent-routing\\.ir-log.txt";
  writeFileSync(join(out, "data-long.js"), "window.__IR_DATA__ = " + JSON.stringify(json) + ";\n");
  // 两个开关各管各的：只开正文检测、错误处理保持关闭，页面上必须一开一关。
  const indep = JSON.parse(raw.replace(/^window\.__IR_DATA__\s*=\s*/, "").replace(/;\s*$/, ""));
  indep.settings = { ...(indep.settings || {}), upstreamGuard: true, messageGuard: false };
  writeFileSync(join(out, "data-independent.js"), "window.__IR_DATA__ = " + JSON.stringify(indep) + ";\n");
  writeFileSync(join(out, "page-settings-independent.html"),
    html.replace('src="data.js"', 'src="data-independent.js"').replace("</head>", '<script>window.__IR_TAB__="settings";</script>\n</head>'));
  writeFileSync(join(out, "page-settings-long.html"),
    html.replace('src="data.js"', 'src="data-long.js"').replace("</head>", '<script>window.__IR_TAB__="settings";</script>\n</head>'));
}
writeFileSync(join(out, "page-settings-dark.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="settings"; document.documentElement.dataset.theme="dark";</script>\n</head>'));
writeFileSync(join(out, "page-fingerprint-dark.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="fingerprint"; document.documentElement.dataset.theme="dark";</script>\n</head>'));
// 确认框：进设置页后自动点一个关键词删除，截图用。
writeFileSync(join(out, "page-confirm.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="settings";</script>\n</head>')
    .replace("</body>", '<script>(function(){var n=0,t=setInterval(function(){var b=document.querySelector("[data-keyword-del]");n++;if(b){b.click();clearInterval(t);}else if(n>100)clearInterval(t);},30);})();</script>\n</body>'));
// 「当前 magpie 路由组」视图：进页面后自动点一下切换，方便核对多选与批量编辑条。
writeFileSync(join(out, "page-groups-current.html"),
  html.replace("</head>", '<script>window.__IR_TAB__="groups";</script>\n</head>')
    .replace("</body>", '<script>setTimeout(function(){var b=document.getElementById("toggleGroups");if(b)b.click();},120);</script>\n</body>'));
console.log("preview refreshed");