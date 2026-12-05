import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const src = path.join(dir, "research", "preview", "index.html");
let base = fs.readFileSync(src, "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g, "");
base = base.replace(/<script>\s*window\.addEventListener\("load", function \(\) \{[\s\S]*?<\/script>/, "");
const outDir = path.join(dir, "research", "shots");
fs.mkdirSync(outDir, { recursive: true });
const cases = JSON.parse(fs.readFileSync(path.join(dir, "research", "shot-cases.json"), "utf8"));
for (const c of cases) {
  const profile = path.join(dir, "research", "sp-" + c.name);
  const page = path.join(dir, "research", "preview", "shot-" + c.name + ".html");
  const theme = c.theme || "dark";
  const inject = "<script>window.addEventListener('load',function(){setTimeout(function(){"
    + "document.documentElement.dataset.theme=" + JSON.stringify(theme) + ";"
    + "document.documentElement.style.colorScheme=" + JSON.stringify(theme) + ";"
    + (c.js || "") + "},500);});<\/script>";
  fs.writeFileSync(page, base.replace("</body>", inject + "</body>"));
  const out = path.join(outDir, c.name + ".png");
  const args = ["--headless=new","--disable-gpu","--no-sandbox","--allow-file-access-from-files",
    "--hide-scrollbars","--force-device-scale-factor=1",
    "--blink-settings=preferredColorScheme=" + (theme === "light" ? "1" : "2"),
    "--window-size=" + c.w + "," + (c.h || 900),
    "--user-data-dir=" + profile,"--virtual-time-budget=9000","--screenshot=" + out,"file:///" + page];
  try { execFileSync(CHROME, args, { encoding:"utf8", timeout:90000 }); } catch(e){ console.log("fail", c.name, e.message.slice(0,100)); }
  console.log(c.name, fs.existsSync(out) ? fs.statSync(out).size + "B" : "MISSING");
}
