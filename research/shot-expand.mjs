import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const base = fs.readFileSync(path.join(dir, "research", "preview", "index.html"), "utf8")
  .replace(/<pre id="probe-out">[\s\S]*?<\/pre>[\s\S]*?<\/script>\s*(?=<\/body>)/, "");
const outDir = path.join(dir, "research", "shots");
fs.mkdirSync(outDir, { recursive: true });
const w = 1440, h = 900;
const profile = path.join(dir, "research", "ce-" + w);
fs.rmSync(profile, { recursive: true, force: true });
const page = path.join(dir, "research", "preview", "expand.html");
const inject = '<script>window.addEventListener("load",function(){setTimeout(function(){' +
  'var rows=document.querySelectorAll(".prow");' +
  'for(var i=0;i<rows.length;i++){if(rows[i].textContent.indexOf("DuMate")>=0){rows[i].dispatchEvent(new MouseEvent("click",{bubbles:true}));break;}}' +
  '},600);});<\/script>';
fs.writeFileSync(page, base.replace("</body>", inject + "</body>"));
const out = path.join(outDir, "ui-expand.png");
try {
  execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=" + w + "," + h,
    "--user-data-dir=" + profile, "--virtual-time-budget=9000", "--screenshot=" + out, "file:///" + page],
    { encoding: "utf8", timeout: 90000 });
} catch (e) { console.log("fail", e.message.slice(0, 80)); }
console.log(out, fs.existsSync(out) ? fs.statSync(out).size : "MISSING");
