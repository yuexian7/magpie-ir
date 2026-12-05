import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const root = process.cwd();
const out = path.join(root, "research", "review");
fs.mkdirSync(out, { recursive: true });
const prev = path.join(out, "preview");
fs.mkdirSync(path.join(prev, "_magpie"), { recursive: true });
for (const f of ["app.css", "app.js", "data.js", "data-version.js", "jobs.js"]) fs.copyFileSync(path.join(root, "page", f), path.join(prev, f));

fs.writeFileSync(path.join(prev, "_magpie", "bridge.js"), [
  "window.__OPTS__ = {};",
  "window.magpie = {",
  "  ready: Promise.resolve(),",
  "  theme: { dark: true, lang: 'zh', tokens: {} },",
  "  context: {}, onTheme(){}, onAction(){},",
  "  options: { get: () => Promise.resolve(window.__OPTS__), set: (o) => { window.__OPTS__ = o; return Promise.resolve(o); } },",
  "  read: () => Promise.resolve({})",
  "};",
  ""
].join("\n"), "utf8");

const base = fs.readFileSync(path.join(root, "page", "index.html"), "utf8");
function variant(name, js) {
  const html = base.replace("</body>", "<script>window.addEventListener('load', function () { setTimeout(function () {" + js + "}, 400); });</script></body>");
  fs.writeFileSync(path.join(prev, name), html, "utf8");
}
const clickTab = (t) => "document.querySelector('[data-go=\"" + t + "\"]').click();";
variant("e-endurance.html", "");
variant("e-expand.html", "document.querySelectorAll('.prow').forEach(function(r,i){ if(i<3) r.click(); });");
variant("e-expand-dark.html", "document.documentElement.dataset.theme='dark'; document.querySelectorAll('.prow').forEach(function(r,i){ if(i<3) r.click(); });");
variant("e-dark.html", "document.documentElement.dataset.theme='dark';");
variant("e-rules.html", clickTab("rules") + " document.querySelectorAll('#cards [data-act=\"collapse\"]').forEach(function(b){b.click();});");
variant("e-groups.html", clickTab("groups"));
variant("e-settings.html", clickTab("settings"));
variant("e-settings-dark.html", "document.documentElement.dataset.theme='dark'; " + clickTab("settings"));

const shots = [
  ["e-endurance.html", 1440, 900, "r1-endurance-1440"],
  ["e-endurance.html", 760, 900, "r2-endurance-760"],
  ["e-expand.html", 1440, 900, "r3-expand-1440"],
  ["e-expand-dark.html", 1440, 900, "r4-expand-dark"],
  ["e-dark.html", 1440, 900, "r5-endurance-dark"],
  ["e-rules.html", 1440, 900, "r6-rules-1440"],
  ["e-groups.html", 1440, 900, "r7-groups-1440"],
  ["e-settings.html", 1440, 900, "r8-settings-1440"]
];
for (const [file, w, h, name] of shots) {
  const profile = path.join(out, "profile-" + name);
  const png = path.join(out, name + ".png");
  const url = "file:///" + path.join(prev, file).split(path.sep).join("/");
  // --run-all-compositor-stages-before-draw：不加这一条时，headless 会在合成完成前
  // 就截屏，深色主题里展开的行会画成一块白斑——那是截图时序的假象，不是页面缺陷。
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=" + w + "," + h,
    "--user-data-dir=" + profile, "--virtual-time-budget=9000",
    "--run-all-compositor-stages-before-draw", "--screenshot=" + png, url];
  try { execFileSync(CHROME, args, { encoding: "utf8", timeout: 90000, stdio: ["ignore","pipe","pipe"] }); }
  catch (e) { console.log("fail", name, String(e.message).slice(0,140)); continue; }
  console.log(name, fs.existsSync(png) ? fs.statSync(png).size : "MISSING");
}
