// 临时：展开 DuMate 的一行，看模型行的两行表头对应关系
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
let base = fs.readFileSync(path.join(dir, "research", "preview", "index.html"), "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g, "");
base = base.replace(/<script>\s*window\.addEventListener\("load", function \(\) \{[\s\S]*?<\/script>/, "");
const cases = [
  { name: "h-expand-light", theme: "light" },
  { name: "h-expand-dark", theme: "dark" },
];
for (const c of cases) {
  const profile = path.join(dir, "research", "s4-" + c.name);
  fs.rmSync(profile, { recursive: true, force: true });
  const page = path.join(dir, "research", "preview", "s4-" + c.name + ".html");
  const inject = "<script>window.addEventListener('load',function(){setTimeout(function(){"
    + "document.documentElement.dataset.theme=" + JSON.stringify(c.theme) + ";"
    + "var rows=document.querySelectorAll('.prow');"
    + "for(var i=0;i<rows.length;i++){if(rows[i].textContent.indexOf('DuMate')>=0){rows[i].dispatchEvent(new MouseEvent('click',{bubbles:true}));break;}}"
    + "},400);});<\/script>";
  fs.writeFileSync(page, base.replace("</body>", inject + "</body>"));
  const out = path.join(dir, "research", "shots", c.name + ".png");
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1",
    "--blink-settings=preferredColorScheme=" + (c.theme === "light" ? "1" : "2"),
    "--window-size=1440,900", "--user-data-dir=" + profile,
    "--virtual-time-budget=9000", "--screenshot=" + out, "file:///" + page];
  try { execFileSync(CHROME, args, { encoding: "utf8", timeout: 90000 }); } catch (e) { console.log("fail", c.name, e.message.slice(0, 100)); }
  console.log(c.name, fs.existsSync(out) ? fs.statSync(out).size + "B" : "MISSING");
}
