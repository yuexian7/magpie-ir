import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const probe = fs.readFileSync(path.join(dir, "research", "col-probe.js"), "utf8");
const src = path.join(dir, "research", "preview", "index.html");
const base = fs.readFileSync(src, "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>[\s\S]*?<\/script>\s*(?=<\/body>)/, "");
for (const w of [1440, 980]) {
  const profile = path.join(dir, "research", "cc-" + w);
  fs.rmSync(profile, { recursive: true, force: true });
  const page = path.join(dir, "research", "preview", "col-" + w + ".html");
  const html = base.replace("</body>", '<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){try{document.getElementById("probe-out").textContent=' + probe + ';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message;}});<\/script></body>');
  fs.writeFileSync(page, html);
  let dom = "";
  try {
    dom = execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files", "--window-size=" + w + ",900", "--user-data-dir=" + profile, "--virtual-time-budget=9000", "--dump-dom", "file:///" + page], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 90000 });
  } catch (e) { console.log("fail", w, e.message.slice(0, 80)); }
  const m = dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
  const raw = m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&") : "NOT FOUND";
  console.log("\n===== " + w + "px =====");
  let j;
  try { j = JSON.parse(raw.replace(/^PROBE:/, "")); } catch (e) { console.log(raw.slice(0, 400)); continue; }
  console.log("表头列数", j.headCols, "供应商行单元", j.pcells, "模型行单元", j.mcells);
  console.log("错位:", j.issues.length ? j.issues.join(" ; ") : "无");
  for (const c of j.cols) console.log(" " + String(c.i).padStart(2) + " 表头[" + c.headRows + "] " + c.head.padEnd(34) + " 供应商:" + c.prov.padEnd(14) + " 模型:" + c.model);
}
