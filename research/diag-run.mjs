
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const src = path.join(dir, "research", "preview", "index.html");
const probe = fs.readFileSync(path.join(dir, "research", "diag-probe.js"), "utf8");
let base = fs.readFileSync(src, "utf8");
base = base.replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g, "");
const widths = (process.env.WIDTHS || "1440,980,760").split(",").map(Number);
const theme = process.env.DARK === "0" ? "light" : "dark";
for (const w of widths) {
  const profile = path.join(dir, "research", "dp-" + w + "-" + theme);
  const page = path.join(dir, "research", "preview", "diag-" + w + ".html");
  const html = base.replace("</body>", '<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){setTimeout(function(){try{document.documentElement.dataset.theme="' + theme + '";document.getElementById("probe-out").textContent=' + probe + ';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message+" "+e.stack;}},600);});<\/script></body>');
  fs.writeFileSync(page, html);
  const args = ["--headless=new","--disable-gpu","--no-sandbox","--allow-file-access-from-files",
    "--window-size=" + w + ",900","--user-data-dir=" + profile,"--virtual-time-budget=9000","--dump-dom","file:///" + page];
  let dom = "";
  try { dom = execFileSync(CHROME, args, { encoding: "utf8", maxBuffer: 64*1024*1024, timeout: 90000 }); } catch(e) { console.log("fail", w, e.message.slice(0,120)); }
  const m = dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
  const raw = m ? m[1].replace(/&quot;/g,'"').replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">") : "NOT FOUND";
  console.log("\n===== " + w + "px " + theme + " =====");
  try { console.log(JSON.stringify(JSON.parse(raw.replace(/^PROBE:/,"")), null, 1)); } catch(e) { console.log(raw.slice(0,600)); }
}
