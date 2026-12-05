// 临时：两行表头的验收截图（深色 + 滚到底 + 窄窗）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
let base = fs.readFileSync(path.join(dir, "research", "preview", "index.html"), "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g, "");
base = base.replace(/<script>\s*window\.addEventListener\("load", function \(\) \{[\s\S]*?<\/script>/, "");
const outDir = path.join(dir, "research", "shots");
fs.mkdirSync(outDir, { recursive: true });
const cases = [
  { name: "h-dark-top", w: 1440, h: 900, theme: "dark", js: "" },
  { name: "h-dark-bottom", w: 1440, h: 900, theme: "dark", js: "document.querySelector('.tbl').scrollTop=99999;" },
  { name: "h-light-bottom", w: 1440, h: 900, theme: "light", js: "document.querySelector('.tbl').scrollTop=99999;" },
  { name: "h-narrow", w: 760, h: 900, theme: "dark", js: "" },
];
for (const c of cases) {
  const profile = path.join(dir, "research", "s3-" + c.name);
  fs.rmSync(profile, { recursive: true, force: true });
  const page = path.join(dir, "research", "preview", "s3-" + c.name + ".html");
  const inject = "<script>window.addEventListener('load',function(){setTimeout(function(){"
    + "document.documentElement.dataset.theme=" + JSON.stringify(c.theme) + ";"
    + "document.documentElement.style.colorScheme=" + JSON.stringify(c.theme) + ";"
    + (c.js || "") + "},400);});<\/script>";
  fs.writeFileSync(page, base.replace("</body>", inject + "</body>"));
  const out = path.join(outDir, c.name + ".png");
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1",
    "--blink-settings=preferredColorScheme=" + (c.theme === "light" ? "1" : "2"),
    "--window-size=" + c.w + "," + c.h, "--user-data-dir=" + profile,
    "--virtual-time-budget=9000", "--screenshot=" + out, "file:///" + page];
  try { execFileSync(CHROME, args, { encoding: "utf8", timeout: 90000 }); } catch (e) { console.log("fail", c.name, e.message.slice(0, 100)); }
  console.log(c.name, fs.existsSync(out) ? fs.statSync(out).size + "B" : "MISSING");
}
