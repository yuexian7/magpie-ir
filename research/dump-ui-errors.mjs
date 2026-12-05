import path from "node:path"; import { pathToFileURL } from "node:url";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const t = list.find((x) => x.type === "page");
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });
let id = 0; const pending = new Map();
ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } });
const cdp = (method, params = {}) => { const k = ++id; return new Promise((res, rej) => { pending.set(k, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: k, method, params })); }); };
const ev = async (expression) => { const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? { error: r.exceptionDetails.exception?.description } : r.result?.value; };
await cdp("Page.enable"); await cdp("Runtime.enable");
await ev("localStorage.clear()");
await cdp("Page.navigate", { url: pathToFileURL(path.resolve("research/ui-preview-interaction/index.html")).href });
await sleep(1000);
const steps = [
  ["rules-tab", "document.querySelector('[data-go=\"rules\"]').click()"],
  ["copy-scheme", "document.querySelector('#cards [data-act=\"copy\"]').click()"],
  ["copystep", "document.querySelector('#cards .scheme-card:last-child [data-act=\"copystep\"]').click()"],
  ["drag", "(() => { const c = document.querySelector('#cards .scheme-card:last-child'); const dt = new DataTransfer(); const src = c.querySelector('.step .drag-handle'); src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt })); c.querySelector('.step[data-step=\"1\"]').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt })); })()"],
  ["endurance-tab", "document.querySelector('[data-go=\"endurance\"]').click()"],
  ["qchip", "document.querySelector('#tbody .qchip').click()"],
  ["topbar-click", "document.querySelector('#topbar').click()"],
  ["menu-outside", "document.body.click()"],
  ["narrow", "1"],
  ["rules-narrow", "document.querySelector('[data-go=\"rules\"]').click()"],
  ["collapse-narrow", "document.querySelector('#cards [data-act=\"collapse\"]').click()"],
];
for (const [name, expr] of steps) {
  if (name === "narrow") { await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); await sleep(200); }
  const ret = await ev(expr);
  if (ret && ret.error) console.log("EVAL-ERROR", name, ret.error);
  await sleep(350);
  const errs = await ev("JSON.parse(localStorage.getItem('ir.errors') || '[]')");
  if (Array.isArray(errs) && errs.length) { console.log("STEP", name, JSON.stringify(errs.slice(0, 2))); await ev("localStorage.removeItem('ir.errors')"); }
}
console.log("done");
ws.close();
