import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const src = path.join(dir, "research", "preview", "index.html");
const probe = fs.readFileSync(path.join(dir, "research", "layout-probe.js"), "utf8");
const base = fs.readFileSync(src, "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>[\s\S]*?<\/script>\s*(?=<\/body>)/, "");
for (const w of [1440, 980, 760, 620]) {
  const profile = path.join(dir, "research", "cp-" + w);
  fs.rmSync(profile, { recursive: true, force: true });
  const page = path.join(dir, "research", "preview", "lay-" + w + ".html");
  const html = base.replace("</body>", '<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){try{document.getElementById("probe-out").textContent=' + probe + ';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message;}});<\/script></body>');
  fs.writeFileSync(page, html);
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--window-size=" + w + ",900", "--user-data-dir=" + profile, "--virtual-time-budget=9000", "--dump-dom", "file:///" + page];
  let dom = "";
  try { dom = execFileSync(CHROME, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 90000 }); } catch (e) { dom = ""; }
  const m = dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
  const raw = m ? m[1].replace(/&quot;/g, '"') : "NOT FOUND";
  console.log("\n===== " + w + "px =====");
  if (raw === "NOT FOUND") { console.log("  探针未运行"); continue; }
  let j;
  try { j = JSON.parse(raw.replace(/^PROBE:/, "")); } catch (e) { console.log("  解析失败:", raw.slice(0, 120)); continue; }
  if (j.err) { console.log("  " + j.err); continue; }
  console.log("  视口", j.vw, " 表格内容宽", j.scrollW);
  console.log("  首列冻结对齐:", j.col1.aligned, "(表头 x=" + j.col1.head.x + " w=" + j.col1.head.w + " / 数据 x=" + j.col1.data.x + " w=" + j.col1.data.w + ")");
  const L = j.lastCol;
  console.log("  末列「" + j.hLastText + "」 表头 x=" + L.head.x + " w=" + L.head.w + " | 数据 x=" + L.data.x + " w=" + L.data.w);
  console.log("  末列对齐:", L.alignedX && L.alignedW, " 完整可见:", L.fullyVisible, " 被冻结列盖住:", L.coveredBySticky);
  console.log("  被硬裁文字:", j.cut.length ? j.cut.join(" ; ") : "无");
}
