import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = process.cwd();
const src = path.join(dir, "research", "preview", "index.html");
const base = fs.readFileSync(src, "utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>[\s\S]*?<\/script>\s*(?=<\/body>)/, "");
const outDir = path.join(dir, "research", "shots");
fs.mkdirSync(outDir, { recursive: true });
for (const [w, h] of [[1440, 900], [760, 900]]) {
  const profile = path.join(dir, "research", "cs-" + w);
  fs.rmSync(profile, { recursive: true, force: true });
  const page = path.join(dir, "research", "preview", "shot-" + w + ".html");
  fs.writeFileSync(page, base);
  const out = path.join(outDir, "ui-" + w + ".png");
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1",
    "--window-size=" + w + "," + h, "--user-data-dir=" + profile,
    "--virtual-time-budget=9000", "--screenshot=" + out, "file:///" + page];
  try { execFileSync(CHROME, args, { encoding: "utf8", timeout: 90000 }); } catch (e) { console.log("shot fail", w, e.message.slice(0, 80)); }
  console.log(out, fs.existsSync(out) ? fs.statSync(out).size + " bytes" : "MISSING");
}
