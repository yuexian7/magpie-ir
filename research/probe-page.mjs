// Minimal CDP probe: node research/probe-page.mjs <previewDir> <scriptFile>
import fs from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const preview = process.argv[2] || "research/ui-preview-interaction";
const scriptFile = process.argv[3];
const expr = fs.readFileSync(scriptFile, "utf8");
const chrome = process.env.IR_CHROME || [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
  .filter(Boolean).flatMap((root) => ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].map((f) => path.join(root, f)))
  .find((f) => fs.existsSync(f));
if (!chrome) throw new Error("no chrome");
const profile = fs.mkdtempSync(path.resolve("research/test-logs", "probe-"));
const child = spawn(chrome, ["--headless=new", "--disable-background-networking", "--disable-sync", "--disable-extensions",
  "--no-first-run", "--no-default-browser-check", "--host-resolver-rules=MAP * ~NOTFOUND", "--remote-debugging-port=0",
  "--user-data-dir=" + profile, "about:blank"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws; let id = 0; const pending = new Map();
async function connect() {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 160 && !fs.existsSync(portFile); i++) await sleep(50);
  const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
  const base = "http://127.0.0.1:" + port;
  const targets = await (await fetch(base + "/json/list")).json();
  const target = targets.find((t) => t.type === "page");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });
  ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id) { const fn = pending.get(m.id); pending.delete(m.id); if (m.error) fn.reject(new Error(m.error.message)); else fn.resolve(m.result); } });
}
function cdp(method, params = {}) {
  const key = ++id;
  return new Promise((resolve, reject) => { const t = setTimeout(() => { pending.delete(key); reject(new Error("timeout " + method)); }, 8000); pending.set(key, { resolve: (r) => { clearTimeout(t); resolve(r); }, reject: (e) => { clearTimeout(t); reject(e); } }); ws.send(JSON.stringify({ id: key, method, params })); });
}
async function evaluate(expression) { const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; }
try {
  await connect();
  await cdp("Page.enable"); await cdp("Runtime.enable");
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1600, height: 920, deviceScaleFactor: 1, mobile: false });
  const pageUrl = pathToFileURL(path.resolve(preview, "index.html")).href;
  await cdp("Page.navigate", { url: pageUrl });
  for (let i = 0; i < 160; i++) { if (await evaluate("document.readyState==='complete' && !!document.querySelector('#tbody .prow')")) break; await sleep(50); }
  await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
  const out = await evaluate(expr);
  console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
} catch (e) { console.error("PROBE ERROR", e.message); process.exitCode = 1; }
finally { try { await cdp("Browser.close"); } catch { ws?.close(); } if (child.exitCode === null) await sleep(300); }
