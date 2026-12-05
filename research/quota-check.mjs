import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const probe = fs.readFileSync(path.join(dir, "research", "quota-probe.js"), "utf8");
const base = fs.readFileSync(path.join(dir, "research", "preview", "index.html"), "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>[\s\S]*?<\/script>\s*(?=<\/body>)/, "");
const profile = path.join(dir, "research", "cq-1440");
fs.rmSync(profile, { recursive: true, force: true });
const page = path.join(dir, "research", "preview", "quota.html");
fs.writeFileSync(page, base.replace("</body>", '<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){setTimeout(function(){try{document.getElementById("probe-out").textContent=' + probe + ';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message;}},500);});<\/script></body>'));
let dom = "";
try { dom = execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files", "--window-size=1440,900", "--user-data-dir=" + profile, "--virtual-time-budget=9000", "--dump-dom", "file:///" + page], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 90000 }); } catch (e) { console.log("fail", e.message.slice(0, 80)); }
const m = dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
const raw = m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&") : "NOT FOUND";
console.log(raw.slice(0, 1200));
