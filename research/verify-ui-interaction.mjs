// 在隔离的 Chromium profile 中执行自动化回归，只打开本地离线预览。
import fs from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const preview = process.argv[2] || "research/ui-preview-interaction";
const out = process.argv[3] || "research/test-logs";
const chrome = process.env.IR_CHROME || [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
  .filter(Boolean).flatMap((root) => ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].map((file) => path.join(root, file)))
  .find((file) => fs.existsSync(file));
if (!chrome) throw new Error("请通过 IR_CHROME 指定 Chromium 可执行文件路径");
fs.mkdirSync(out, { recursive: true });
const profile = fs.mkdtempSync(path.resolve(out, "chromium-"));
const log = fs.createWriteStream(path.join(profile, "browser.log"));
const child = spawn(chrome, ["--headless=new", "--disable-background-networking", "--disable-sync",
  "--disable-extensions", "--no-first-run", "--no-default-browser-check", "--host-resolver-rules=MAP * ~NOTFOUND", "--remote-debugging-port=0",
  "--user-data-dir=" + profile, "about:blank"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(log, { end: false });
child.stderr.pipe(log, { end: false });
let failure;
child.once("error", (e) => { failure = e; });
const closed = new Promise((resolve) => child.once("close", resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, browserVersion;
let id = 0;
const pending = new Map();
const runtimeExceptions = [];

async function connect() {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 160 && !fs.existsSync(portFile); i++) {
    if (failure) throw failure;
    if (child.exitCode !== null) throw new Error("Chromium exited: " + child.exitCode);
    await sleep(50);
  }
  let portText = "";
  for (let i = 0; i < 40; i++) {
    try { portText = fs.readFileSync(portFile, "utf8"); if (portText.trim()) break; } catch (e) { if (e.code !== "EBUSY" && e.code !== "EPERM") throw e; }
    await sleep(50);
  }
  const port = portText.split(/\r?\n/)[0];
  if (!port) throw new Error("Chromium did not publish a debugging port");
  const base = "http://127.0.0.1:" + port;
  browserVersion = (await (await fetch(base + "/json/version")).json()).Browser;
  const targets = await (await fetch(base + "/json/list")).json();
  const target = targets.find((t) => t.type === "page");
  if (!target) throw new Error("no Chromium page target");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", reject, { once: true }); });
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) {
      const fn = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) fn?.reject(new Error(m.error.message)); else fn?.resolve(m.result);
    } else if (m.method === "Runtime.exceptionThrown") {
      runtimeExceptions.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || "runtime exception");
    }
  });
}
function cdp(method, params = {}) {
  const key = ++id;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(key); reject(new Error("CDP timeout: " + method)); }, 5000);
    pending.set(key, { resolve: (result) => { clearTimeout(timeout); resolve(result); }, reject: (error) => { clearTimeout(timeout); reject(error); } });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
}
async function evaluate(expression) {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}
async function waitFor(expression, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await evaluate(expression)) return; await sleep(50); }
  throw new Error("timeout: " + label);
}
async function waitWrites(before, label) { await waitFor("window.__UI_WRITES__.length > " + before, label); }
async function resetWrites() { await sleep(650); await evaluate("window.__UI_WRITES__.length = 0"); }
async function settle() { await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))"); }
async function viewport(width, height, mobile = false) {
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await settle();
}
async function click(selector) {
  const point = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) throw new Error("找不到点击目标"); el.scrollIntoView({block: "nearest", inline: "nearest"}); const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; if (!el.contains(document.elementFromPoint(x, y))) throw new Error("点击目标被遮挡"); return { x, y }; })()');
  // scrollIntoView 的 scroll 事件是异步派发的；不等它排空就点击，菜单会被
  // 迟到的 scroll 监听立即关掉（窄屏检查曾因此误判）。
  await settle();
  await cdp("Input.dispatchMouseEvent", { ...point, type: "mousePressed", button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { ...point, type: "mouseReleased", button: "left", clickCount: 1 });
}
async function key(key, code = key, modifiers = 0) {
  const info = { key, code, modifiers, windowsVirtualKeyCode: { Tab: 9, Enter: 13, Escape: 27, End: 35, Home: 36, ArrowUp: 38, ArrowDown: 40 }[key] };
  await cdp("Input.dispatchKeyEvent", { ...info, type: key === "Enter" ? "keyDown" : "rawKeyDown", ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}) });
  await cdp("Input.dispatchKeyEvent", { ...info, type: "keyUp" });
}
async function screenshot(name) {
  await waitFor("!document.querySelector('#toast.show')", "toast cleared");
  await settle();
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(out, name + ".png"), Buffer.from(data, "base64"));
}
async function modelSelector(rowKey, modelId, suffix = "") {
  return evaluate(`(() => {
    const row = window.__IR_DATA__.rows.find((r) => r.key === ${JSON.stringify(rowKey)});
    const el = row && [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent(${JSON.stringify(modelId)})].join('|'));
    if (!el) throw new Error('找不到模型行 ${rowKey}/${modelId}');
    return '[data-mrow="' + CSS.escape(el.dataset.mrow) + '"]' + ${JSON.stringify(suffix)};
  })()`);
}

const tableGeometry = `(() => {
  const columns = [...document.querySelectorAll('.thead > [role=columnheader]')].map(h => h.getBoundingClientRect());
  const pr = [...document.querySelector('.prow').children].map(c => c.getBoundingClientRect());
  const mr = [...document.querySelector('.mrow').children].map(c => c.getBoundingClientRect());
  const aligned = (a,b) => Math.abs(a.left - b.left) < 1 && Math.abs(a.right - b.right) < 1;
  const host = document.querySelector('#tbl');
  const billing = document.querySelector('.group-billing').getBoundingClientRect();
  const sample = document.querySelector('.group-sample').getBoundingClientRect();
  return columns.length === 9 && pr.length === 9 && mr.length === 9 && columns[0].width <= 224 &&
    host.scrollWidth === host.clientWidth && columns.every((b, i) => aligned(mr[i], b) && aligned(pr[i], b)) &&
    Math.abs(billing.left - columns[3].left) < 1 && Math.abs(billing.right - columns[5].right) < 1 &&
    Math.abs(sample.left - columns[6].left) < 1 && Math.abs(sample.right - columns[8].right) < 1;
})()`;
const stickyGeometry = `(async () => {
  const host = document.querySelector('#tbl'), head = document.querySelector('.thead'), name = head.firstElementChild;
  if (host.scrollWidth <= host.clientWidth || document.body.scrollWidth !== innerWidth) return false;
  host.scrollTo(host.scrollWidth, 420);
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const viewport = host.getBoundingClientRect(), rect = head.getBoundingClientRect();
  const n = name.getBoundingClientRect(), right = head.lastElementChild.getBoundingClientRect();
  const topElement = document.elementFromPoint(right.right - 16, rect.bottom - 6);
  const nameElement = document.elementFromPoint(n.left + 16, n.top + 12);
  const passes = host.scrollLeft > 0 && host.scrollTop > 0 && Math.abs(rect.top - viewport.top - 1) < 2 &&
    Math.abs(n.left - viewport.left - 1) < 2 && name.contains(nameElement) && head.lastElementChild.contains(topElement) && right.left >= n.right;
  host.scrollTo(0, 0);
  return passes;
})()`;
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    const pass = detail !== false && !!detail && detail?.ok !== false;
    results.push({ name, pass, detail });
  } catch (e) { results.push({ name, pass: false, error: e.message }); }
}

try {
  await connect();
  await cdp("Page.enable"); await cdp("Runtime.enable");
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await viewport(1600, 920);
  const pageUrl = pathToFileURL(path.resolve(preview, "index.html")).href;
  await cdp("Page.navigate", { url: pageUrl });
  await waitFor('location.href === ' + JSON.stringify(pageUrl) + " && document.readyState === 'complete' && !!document.querySelector('#tbody .prow') && !!document.querySelector('#cards .scheme-card')", "initial page");
  await evaluate("document.documentElement.dataset.theme = 'dark'; document.querySelector('.prow').click()");
  await settle();
  await screenshot("endurance-desktop");

  await check("九列表头顺序与两个分组条", () => evaluate(`(() => {
    const text = (h) => [...h.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join('').trim();
    const headers = [...document.querySelectorAll('.thead > [role=columnheader]')].map(text);
    const groups = [...document.querySelectorAll('.thead > .h-group')].map((g) => g.textContent.trim());
    return { ok: JSON.stringify(headers) === JSON.stringify(['供应商','账号剩余','最快过期','计费方式','适用额度','模型倍率','每单位 token','消耗 token','消耗额度']) && JSON.stringify(groups) === JSON.stringify(['计费与额度','样本用量']), headers, groups };
  })()`));
  await check("桌面九列轨道与分组跨度和模型行逐列对齐", () => evaluate(tableGeometry));
  await check("所有数值列与数值表头统一左对齐", () => evaluate(`(() => {
    const cells = [...document.querySelectorAll('#tbody .num')];
    const heads = [...document.querySelectorAll('.thead .h-num')];
    return cells.length > 0 && heads.length > 0 &&
      cells.every((c) => { const s = getComputedStyle(c); return /^(left|start)$/.test(s.textAlign) && /^(flex-start|flow-start|start)$/.test(s.alignItems); }) &&
      heads.every((h) => /^(left|start)$/.test(getComputedStyle(h).textAlign));
  })()`));
  await check("名称列与所有数据行都有稳定横分割线", () => evaluate(`(() => {
    const cells = [...document.querySelectorAll('#tbody .pname, #tbody .mname')];
    const head = document.querySelector('.thead .h-name');
    const hasBottom = (el) => /0px -1px 0px/.test(getComputedStyle(el).boxShadow);
    return cells.length > 0 && !!head && hasBottom(head) && cells.every(hasBottom);
  })()`));
  await check("分隔线使用内阴影绘制", () => evaluate(`(() => {
    const rows = [...document.querySelectorAll('#tbody .prow, #tbody .mrow')];
    return rows.length > 0 && rows.every((r) => {
      const s = getComputedStyle(r);
      return s.borderBottomWidth === '0px' && s.boxShadow.indexOf('inset') >= 0;
    }) && getComputedStyle(document.querySelector('.thead')).boxShadow.indexOf('inset') >= 0;
  })()`));
  await check("展开供应商时该行在视口里不跳", () => evaluate(`(async () => {
    const tbl = document.querySelector('#tbl');
    const rows = [...document.querySelectorAll('#tbody .prow')];
    if (rows.length < 8) return false;
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (!rows[0].classList.contains('open')) rows[0].click();
    await raf();
    tbl.scrollTop = 500; await raf();
    const box = tbl.getBoundingClientRect();
    const target = rows.find((r) => { const b = r.getBoundingClientRect(); return b.top > box.top + 120 && b.bottom < box.bottom - 100; });
    if (!target) return false;
    const before = target.getBoundingClientRect().top;
    target.click(); await raf();
    const after = target.getBoundingClientRect().top;
    const single = document.querySelectorAll('#tbody .prow.open').length === 1 && target.classList.contains('open');
    target.click(); await raf();
    if (!rows[0].classList.contains('open')) rows[0].click();
    tbl.scrollTop = 0; await raf();
    return { ok: single && Math.abs(after - before) <= 1.5, before, after, single };
  })()`));

  await check("未知数值占位、免费标与到期事件证据", () => evaluate(`(() => {
    const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1');
    const mrow = (id) => [...document.querySelectorAll('.mrow')].find((el) => el.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent(id)].join('|'));
    const unknown = mrow('m-unknown'), free = mrow('m-free'), fast = mrow('m-fast');
    if (!unknown || !free || !fast) return { ok:false, reason:'模型行未展开' };
    const unknownTotal = unknown.querySelector('[data-metric="total"] .unknown-endurance')?.textContent.trim();
    const unknownExpiry = unknown.querySelector('[data-metric="expiry"] .expiry-empty')?.textContent.trim();
    const freeTag = free.querySelector('.nmrow .free-tag')?.textContent.trim();
    const freeValue = free.querySelector('[data-metric="perUnit"] .free-value')?.textContent.trim();
    const event = fast.querySelector('.expiry-event');
    const raw = fast.querySelector('.expiry-raw')?.textContent || '';
    return { ok: unknownTotal === '∞（无限多）' && unknownExpiry === '无' && freeTag === '免费' && freeValue === '免费' && !!event && !!fast.querySelector('.expiry-amount') && !!fast.querySelector('.expiry-time') && raw.includes('300积分将于2小时后到期'), unknownTotal, unknownExpiry, freeTag, freeValue, raw };
  })()`));

  await check("折算星号只是说明，不触发配置写入或探测", () => evaluate(`(() => {
    const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1');
    const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-slow')].join('|'));
    const star = el?.querySelector('[data-metric="perUnit"] .manual-star');
    if (!star) return { ok:false, reason:'缺少折算星号' };
    const before = window.__UI_WRITES__.length;
    star.click();
    return { ok: star.getAttribute('role') === 'note' && star.textContent.trim() === '*' && /按同行模型的倍率折算/.test(star.title || '') && (star.title || '').includes('m-fast') && !el.querySelector('.estimate-btn') && window.__UI_WRITES__.length === before, title:star.title };
  })()`));
  await sleep(600);
  await check("点击折算说明后仍无写入且 jobs 无探测任务", () => evaluate("window.__UI_WRITES__.length === 0 && !window.__IR_JOBS__?.probe && !window.__UI_OPTIONS__?.irProbeRequest"));
  await screenshot("endurance-inferred");

  await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p2|a2'); const prow = [...document.querySelectorAll('.prow')].find((el) => el.dataset.row === row.key); if (!prow.classList.contains('open')) prow.click(); })()`);
  let before = await evaluate("window.__UI_WRITES__.length");
  await click('[data-perunit-pick="p2|a2"]');
  await check("手动近似选项精确为 1、100、100、10000", () => evaluate("JSON.stringify([...document.querySelectorAll('#menu .it')].map((x) => x.textContent.trim())) === JSON.stringify(['1','100','100','10000'])"));
  await click("#menu .it:nth-child(2)");
  await waitWrites(before, "manual baseline autosave");
  await check("手动基线立即按 default/rate 派生并自动保存", () => evaluate(`(() => {
    const row = window.__IR_DATA__.rows.find((r) => r.key === 'p2|a2');
    const a = row.models.find((m) => m.id === 'm-a'), b = row.models.find((m) => m.id === 'm-b');
    const write = window.__UI_WRITES__.at(-1);
    const mrow = (id) => [...document.querySelectorAll('.mrow')].find((el) => el.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent(id)].join('|'));
    return { ok: a.perUnit === 50 && b.perUnit === 100 && a.perUnitSource === 'manual' && b.perUnitSource === 'manual' && a.perUnitFrom == null && b.perUnitFrom == null && write.perUnitDefaults?.[row.key] === 100 && write.irConfigChangedAt > 0 && Array.isArray(write.schemes) && !!mrow('m-a')?.querySelector('.manual-star') && !!mrow('m-b')?.querySelector('.manual-star'), a:{perUnit:a.perUnit,source:a.perUnitSource}, b:{perUnit:b.perUnit,source:b.perUnitSource}, saved:write.perUnitDefaults?.[row.key] };
  })()`));

  await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const prow = [...document.querySelectorAll('.prow')].find((el) => el.dataset.row === row.key); if (!prow.classList.contains('open')) prow.click(); })()`);
  before = await evaluate("window.__UI_WRITES__.length");
  await click(await modelSelector("p1|a1", "m-unknown", " [data-perunit-pick]"));
  await click("#menu .it:nth-child(4)");
  await waitWrites(before, "row baseline autosave");
  await check("手动基线替换折算值但保留实测与共享样本", () => evaluate(`(() => {
    const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1');
    const by = (id) => row.models.find((m) => m.id === id);
    const slow = by('m-slow'), fast = by('m-fast'), real = by('m-real'), shared = by('m-shared'), unknown = by('m-unknown'), free = by('m-free');
    const write = window.__UI_WRITES__.at(-1);
    return { ok: slow.perUnit === 10000 && slow.perUnitSource === 'manual' && slow.perUnitFrom == null && fast.perUnit === 100 && fast.perUnitSource === 'measured' && real.perUnit === 5 && real.perUnitSource === 'measured' && shared.perUnit === 80 && shared.perUnitSource === 'shared' && unknown.perUnit === 5000 && unknown.perUnitSource === 'manual' && free.type === 'free' && free.perUnit == null && write.perUnitDefaults?.[row.key] === 10000, slow:{perUnit:slow.perUnit,source:slow.perUnitSource,from:slow.perUnitFrom}, fast:{perUnit:fast.perUnit,source:fast.perUnitSource}, shared:{perUnit:shared.perUnit,source:shared.perUnitSource} };
  })()`));

  await check("计费方式切换后免费标立即出现，恢复自动后消失", async () => {
    const selector = await modelSelector("p1|a1", "m-switch", " [data-type]");
    const before = await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-switch')].join('|')); const chip = el.querySelector('[data-type]'); return { className:chip.className, text:chip.textContent.trim() }; })()`);
    await click(selector);
    await evaluate("[...document.querySelectorAll('#menu .it')].find((x) => x.textContent.trim() === '免费').click()");
    const changed = await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-switch')].join('|')); const chip = el.querySelector('[data-type]'); return { tag:el.querySelector('.free-tag')?.textContent.trim(), value:el.querySelector('[data-metric="perUnit"] .free-value')?.textContent.trim(), type:row.models.find((m) => m.id === 'm-switch').type, className:chip.className }; })()`);
    const writeBefore = await evaluate("window.__UI_WRITES__.length");
    await waitWrites(writeBefore, "type override autosave");
    const saved = await evaluate("window.__UI_WRITES__.at(-1).typeOverrides?.['p1|a1|m-switch']?.type === 'free'");
    await click(await modelSelector("p1|a1", "m-switch", " [data-type]"));
    await evaluate("[...document.querySelectorAll('#menu .it')].find((x) => /恢复自动判断/.test(x.textContent)).click()");
    const restored = await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-switch')].join('|')); const chip = el.querySelector('[data-type]'); return { className:chip.className, text:chip.textContent.trim(), tag:!!el.querySelector('.free-tag'), type:row.models.find((m) => m.id === 'm-switch').type }; })()`);
    return { ok: changed.tag === "免费" && changed.value === "免费" && changed.type === "free" && saved && restored.className === before.className && restored.text === before.text && !restored.tag && restored.type === "plan", before, changed, restored };
  });

  await check("切换适用额度只重算对应窗口，不覆盖计费、倍率和样本", async () => {
    const selector = await modelSelector("p1|a1", "m-fast", " [data-scope]");
    const before = await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-fast')].join('|')); return { type:el.querySelector('[data-type]').textContent, rate:el.children[5].textContent, tokens:el.children[7].textContent, spend:el.children[8].textContent, total:el.querySelector('[data-metric="total"]').textContent }; })()`);
    await click(selector);
    await evaluate("[...document.querySelectorAll('#menu .it')].find((x) => x.textContent.trim() === '限时额度').click()");
    const after = await evaluate(`(() => { const row = window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1'); const m = row.models.find((x) => x.id === 'm-fast'); const el = [...document.querySelectorAll('.mrow')].find((x) => x.dataset.mrow === [encodeURIComponent(row.key), encodeURIComponent('m-fast')].join('|')); return { type:el.querySelector('[data-type]').textContent, rate:el.children[5].textContent, tokens:el.children[7].textContent, spend:el.children[8].textContent, total:el.querySelector('[data-metric="total"]').textContent, scope:el.querySelector('[data-scope]').textContent, quotaLeft:m.quotaLeft, totalTokens:m.totalTokens }; })()`);
    const writeBefore = await evaluate("window.__UI_WRITES__.length");
    await waitWrites(writeBefore, "scope autosave");
    const saved = await evaluate("window.__UI_WRITES__.at(-1).scopes?.['p1|a1|m-fast']?.scope === 'timed'");
    return { ok: before.type === after.type && before.rate === after.rate && before.tokens === after.tokens && before.spend === after.spend && before.total !== after.total && after.total === '3 万' && after.scope.includes('限时额度') && after.quotaLeft === 300 && after.totalTokens === 30000 && saved, before, after };
  });

  await check("额度单选菜单可打开、选择并自动保存", async () => {
    await click('#tbody .qchip');
    const opened = await evaluate("!document.querySelector('#menu').hidden && document.querySelectorAll('#menu .it').length > 0");
    await evaluate("[...document.querySelectorAll('#menu .it')].find((x) => x.textContent.trim().startsWith('限时')).click()");
    const picked = await evaluate("window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1').totalLeft === 300");
    const writeBefore = await evaluate("window.__UI_WRITES__.length");
    await waitWrites(writeBefore, "quota autosave");
    const saved = await evaluate("window.__UI_WRITES__.at(-1).quotaPicks?.['p1|a1'] === 'q-timed'");
    await click('#tbody .qchip');
    await evaluate("[...document.querySelectorAll('#menu .it')].find((x) => /恢复自动判断/.test(x.textContent)).click()");
    const restored = await evaluate("window.__IR_DATA__.rows.find((r) => r.key === 'p1|a1').totalLeft === 1000");
    await click('#tbody .qchip');
    await click('#topbar');
    const closed = await evaluate("document.querySelector('#menu').hidden");
    return { ok: opened && picked && saved && restored && closed, opened, picked, saved, restored, closed };
  });

  await evaluate("document.querySelector('[data-go=\"rules\"]').click()");
  await waitFor("document.querySelector('#page-rules').classList.contains('on')", "rules tab");
  const initialSchemes = await evaluate("document.querySelectorAll('#cards .scheme-card').length");
  await check("方案默认折叠", () => evaluate("document.querySelectorAll('#cards .steps').length === 0"));
  await evaluate("document.querySelector('#cards .scheme-card [data-act=\"collapse\"]').click()");
  await check("老 main/sub 迁移为八条可编辑四列规则，内置名称与 slug 固定", () => evaluate(`(() => {
    const c = document.querySelector('#cards .scheme-card');
    const cells = [...c.querySelectorAll('button[data-column]')];
    if (cells.length !== 32 || c.querySelectorAll('.step[data-step]').length !== 8) return { ok:false, cells:cells.length, steps:c.querySelectorAll('.step[data-step]').length };
    const name = c.querySelector('.scheme-name').textContent.trim();
    const valid = cells.every((el) => { const col = window.__IR_DATA__.ruleColumns.find((x) => x.key === el.dataset.column); const opt = col && col.options[el.dataset.value]; return !!opt && el.textContent.trim() === opt.name && el.textContent.trim() !== '—'; });
    return { ok: name.startsWith('智能路由') && valid && !!c.querySelector('.drag-handle[draggable=true]') && !!c.querySelector('[data-act=copystep]') && !!c.querySelector('[data-act=delstep]') && !!c.querySelector('[data-act=save]') && !c.querySelector('[data-act=del]') && !c.querySelector('.rule-readonly'), name, cells:cells.length };
  })()`));
  await evaluate("document.querySelector('#cards').scrollIntoView({ block: 'start' })");
  await screenshot("rules-builtin");
  const builtinOriginalSort = await evaluate("document.querySelector('#cards .scheme-card [data-step=\"0\"] button[data-column=\"sort\"]').dataset.value");
  before = await evaluate("window.__UI_WRITES__.length");
  await click('#cards .scheme-card [data-step="0"] button[data-column="sort"]');
  await click('#ruleMenu [data-value="random"]');
  await waitWrites(before, "built-in rule autosave");
  await check("编辑内置规则自动保存且保持固定名称与 slug", () => evaluate("(() => { const w = window.__UI_WRITES__.at(-1); const s = w.schemes.find((x) => x.builtin || x.id === 'builtin-endurance'); return !!s && s.name === '智能路由' && s.slug === 'endurance' && s.steps.length === 8 && s.steps[0].sort === 'random'; })()"));
  await evaluate("document.querySelector('#cards .scheme-card [data-act=copystep]').click()");
  await check("内置规则可复制优先级", () => evaluate("document.querySelectorAll('#cards .scheme-card .step[data-step]').length === 9"));
  await evaluate("document.querySelector('#cards .scheme-card [data-act=delstep]').click()");
  await check("内置规则可删除优先级", () => evaluate("document.querySelectorAll('#cards .scheme-card .step[data-step]').length === 8"));
  before = await evaluate("window.__UI_WRITES__.length");
  await click('#cards .scheme-card [data-act="save"]');
  await waitWrites(before, "built-in explicit save");
  await check("显式保存内置规则四列草稿", () => evaluate("(() => { const s = window.__UI_WRITES__.at(-1).schemes.find((x) => x.builtin || x.id === 'builtin-endurance'); return !!s && s.name === '智能路由' && s.slug === 'endurance' && s.steps.length === 8 && s.steps[0].sort === 'random'; })()"));
  await click('#cards .scheme-card [data-step="0"] button[data-column="sort"]');
  await click('#ruleMenu [data-value="' + builtinOriginalSort + '"]');
  await evaluate("document.querySelector('#cards .scheme-card [data-act=\"collapse\"]').click()");
  await resetWrites();
  before = await evaluate("window.__UI_WRITES__.length");
  await evaluate("document.querySelector('#cards [data-act=\"copy\"]').click()");
  await waitFor("document.querySelectorAll('#cards .scheme-card').length === " + (initialSchemes + 1), "copy built-in");
  await waitWrites(before, "copy autosave");
  await check("复制内置方案生成可编辑副本并自动保存最新草稿", () => evaluate("(() => { const c = document.querySelector('#cards .scheme-card:last-child'); const w = window.__UI_WRITES__.at(-1); return !!c.querySelector('input[data-act=\"rename\"]') && c.querySelectorAll('.step[data-step]').length === 8 && w.schemes.length === 2 && w.schemes.at(-1).name === '智能路由 副本' && w.irConfigChangedAt > 0; })()"));
  await evaluate("document.querySelector('#cards .scheme-card:last-child [data-act=\"copystep\"]').click()");
  await check("复制优先级插入下一条", () => evaluate("(() => { const c = document.querySelector('#cards .scheme-card:last-child'); const s = c.querySelectorAll('.step[data-step]'); return s.length === 9 && s[0].querySelector('[data-column=\"billing\"]').dataset.value === s[1].querySelector('[data-column=\"billing\"]').dataset.value; })()"));
  await evaluate("document.querySelector('#cards .scheme-card:last-child [data-act=\"delstep\"]').click()");
  await check("删除优先级恢复八条", () => evaluate("document.querySelectorAll('#cards .scheme-card:last-child .step[data-step]').length === 8"));
  const dragged = await evaluate("(() => { const c = document.querySelector('#cards .scheme-card:last-child'); const steps = [...c.querySelectorAll('.step[data-step]')]; const before = steps.slice(0,2).map((s) => s.querySelector('[data-column=\"billing\"]').dataset.value); const dt = new DataTransfer(); const src = steps[0].querySelector('.drag-handle'); const started = src.dispatchEvent(new DragEvent('dragstart', { bubbles:true, cancelable:true, dataTransfer:dt })); const marked = steps[0].classList.contains('dragging'); const dropped = steps[1].dispatchEvent(new DragEvent('drop', { bubbles:true, cancelable:true, dataTransfer:dt })); src.dispatchEvent(new DragEvent('dragend', { bubbles:true, cancelable:true, dataTransfer:dt })); const fresh = document.querySelector('#cards .scheme-card:last-child'); const after = [...fresh.querySelectorAll('.step[data-step]')].slice(0,2).map((s) => s.querySelector('[data-column=\"billing\"]').dataset.value); return { before, after, started, marked, dropped, ok: before[0] !== before[1] && after[0] === before[1] && after[1] === before[0] }; })()");
  await check("拖动事件调整优先级", () => dragged);
  before = await evaluate("window.__UI_WRITES__.length");
  await waitWrites(before, "rule draft autosave");
  await evaluate("document.querySelector('#cards .scheme-card:last-child [data-act=\"save\"]').click()");
  await waitFor("!document.querySelector('#toast').classList.contains('show') || document.querySelector('#toast').textContent.includes('已保存')", "explicit save toast");
  await check("显式保存发布最新四列草稿且不含插件名前缀", () => evaluate("(() => { const s = window.__UI_WRITES__.at(-1).schemes.at(-1); return s.name === '智能路由 副本' && s.steps.length === 8 && !String(s.name).includes('IR/'); })()"));

  await evaluate("document.querySelector('#addScheme').click()");
  await check("新建规则默认四列", () => evaluate("[...document.querySelectorAll('#cards .scheme-card:last-child .step[data-step] button[data-column]')].map(x => x.dataset.value).join(',') === 'any,any,any,order'"));
  const lastStep = '#cards .scheme-card:last-child .step[data-step="0"]';
  const edits = { billing: "plan", account: "accountSmartest", filter: "expiring24h", sort: "soonest" };
  before = await evaluate("window.__UI_WRITES__.length");
  for (const [column, value] of Object.entries(edits)) {
    await check("鼠标打开并选择规则：" + column, async () => {
      const selector = lastStep + ' button[data-column="' + column + '"]';
      await click(selector);
      await waitFor("!document.querySelector('#ruleMenu').hidden", "in-page picker");
      const offers = await evaluate("document.querySelectorAll('#ruleMenu [role=menuitemradio]').length === Object.keys(window.__IR_DATA__.ruleColumns.find(c => c.key === " + JSON.stringify(column) + ").options).length && !!document.querySelector('#ruleMenu [aria-checked=true]')");
      if (column === "sort") await screenshot("rules-desktop");
      await click('#ruleMenu [data-value="' + value + '"]');
      const after = await evaluate("document.querySelector('#ruleMenu').hidden && document.activeElement.dataset.column === " + JSON.stringify(column) + " && document.activeElement.dataset.value === " + JSON.stringify(value));
      const btn = await evaluate("document.querySelector(" + JSON.stringify(lastStep + ' button[data-column="' + column + '"]') + ").dataset.value");
      const st = await evaluate("window.__IR_DATA__ && 1");
      if (column === "sort") console.log("SORT-BUTTON", btn, "after", after);
      return offers && after;
    });
  }
  // 每次选择都会排一次自动保存，最后一次可能还没落盘；等最新快照包含全部四列。
  await waitFor("(() => { const w = window.__UI_WRITES__.at(-1); const st = w && w.schemes && w.schemes.at(-1) && w.schemes.at(-1).steps[0]; return !!st && Object.entries(" + JSON.stringify(edits) + ").every(([k, v]) => st[k] === v); })()", "edited rules autosave latest values");
  await check("编辑规则自动保存最新四列值", () => evaluate("(() => { const w = window.__UI_WRITES__.at(-1); const st = w && w.schemes && w.schemes.at(-1) && w.schemes.at(-1).steps[0]; return { ok: Object.entries(" + JSON.stringify(edits) + ").every(([key, value]) => st && st[key] === value), edits: " + JSON.stringify(edits) + ", st, n: w && w.schemes && w.schemes.length, last: w && w.schemes && w.schemes.at(-1) && w.schemes.at(-1).name }; })()"));
  before = await evaluate("window.__UI_WRITES__.length");
  await click('#cards .scheme-card:last-child [data-act="save"]');
  await waitWrites(before, "explicit edited save");
  await check("显式保存仍立即提交四列新值", () => evaluate("Object.entries(" + JSON.stringify(edits) + ").every(([key, value]) => window.__UI_WRITES__.at(-1).schemes.at(-1).steps[0][key] === value)"));
  await check("键盘打开、上下移动、选择和 Esc 恢复焦点", async () => {
    const select = lastStep + ' button[data-column="sort"]';
    await evaluate("document.querySelector(" + JSON.stringify(select) + ").focus()");
    await key("ArrowDown");
    if (!(await evaluate("document.activeElement.dataset.value === 'soonest'"))) throw new Error("打开后没有聚焦当前已选项");
    await key("End");
    if (!(await evaluate("document.activeElement.dataset.value === 'random'"))) throw new Error("End 没有定位到最后一项");
    await key("Home"); await key("ArrowDown"); await key("ArrowDown"); await key("Enter");
    if (!(await evaluate("document.activeElement.dataset.value === 'expiringEnduranceMost' && document.querySelector('#ruleMenu').hidden"))) throw new Error("Enter 没有选中规则并关闭菜单");
    await key("ArrowUp"); await key("Escape");
    return evaluate("document.activeElement.dataset.column === 'sort' && document.querySelector('#ruleMenu').hidden");
  });
  await check("外部点击、再次点击按钮和 Tab 都能关闭下拉", async () => {
    const select = lastStep + ' button[data-column="sort"]';
    await click(select); await click('#page-rules .bar h2');
    if (!(await evaluate("document.querySelector('#ruleMenu').hidden"))) return false;
    await click(select); await click(select);
    if (!(await evaluate("document.querySelector('#ruleMenu').hidden"))) return false;
    await click(select); await key("Tab");
    return evaluate("document.querySelector('#ruleMenu').hidden && document.activeElement.dataset.act === 'copystep'");
  });
  await evaluate("document.querySelector('#cards .scheme-card:last-child [data-act=\"del\"]').click()");
  await waitFor("document.querySelectorAll('#cards .scheme-card').length === " + (initialSchemes + 1), "delete draft");
  await evaluate("document.querySelector('#cards .scheme-card:last-child [data-act=\"del\"]').click()");
  await waitFor("document.querySelectorAll('#cards .scheme-card').length === " + initialSchemes, "delete saved copy");
  await check("删除后保留内置方案", () => evaluate("document.querySelector('#cards .scheme-name').textContent.trim().startsWith('智能路由')"));

  await check("预览按钮在复制按钮左边，且只列中文路由方式", () => evaluate(`(() => {
    const head = document.querySelector('#cards .scheme-card .card-head');
    const btns = [...head.querySelectorAll('button')];
    const preview = btns.findIndex((b) => b.dataset.act === 'preview');
    const copy = btns.findIndex((b) => b.dataset.act === 'copy');
    return preview >= 0 && preview < copy && !head.textContent.includes('IR/');
  })()`));
  await check("预览按需列出可见组，打开时不预选、不排序", async () => {
    await evaluate("document.querySelector('#cards .scheme-card [data-act=\"preview\"]').click()");
    const state = await evaluate(`(() => ({ open:!document.querySelector('#routePreview').hidden, count:document.querySelectorAll('#rpList .rp-item').length, selected:document.querySelectorAll('#rpList .rp-item.on').length, instruction:document.querySelector('#rpDetail h3')?.textContent.trim(), tables:document.querySelectorAll('#rpDetail .rp-table').length, want:window.__IR_DATA__.previewGroups.length, raw:!('routePreview' in window.__IR_DATA__), text:!document.body.textContent.includes('IR/') }))()`);
    return { ok: state.open && state.count === state.want && state.selected === 0 && state.instruction === '选择一个路由组' && state.tables === 0 && state.raw && state.text, ...state };
  });
  await check("点击组后逐个模型预览并列出每条规则候选", async () => {
    await click('#rpList [data-rp="g1"]');
    const got = await evaluate(`(() => {
      const g = window.__IR_DATA__.previewGroups.find((x) => x.id === 'g1');
      const main = document.querySelector('#rpDetail > .rp-table');
      const rows = [...main.querySelectorAll('tbody tr')];
      const head = [...main.querySelectorAll('thead th')].map((t) => t.textContent.trim());
      const slow = rows.find((r) => r.textContent.includes('折算模型'));
      return { rows:rows.length, want:g.models.length, head, text:document.querySelector('#rpDetail').textContent, slowUnit:slow?.querySelector('.rp-u')?.textContent || '', slowTitle:slow?.querySelector('.manual-star')?.title || '', rules:document.querySelectorAll('#rpDetail .rp-rule').length, candidateRows:document.querySelectorAll('#rpDetail .rp-rule-table tbody tr').length, hasFast:rows.some((r) => r.textContent.includes('快速模型')), hasSlow:rows.some((r) => r.textContent.includes('折算模型')), note:document.querySelector('#rpDetail').textContent.includes('不能在供应商内指定具体模型') };
    })()`);
    const expectedHead = ['#','供应商 / 模型','账号额度','1额度约耗token','最快过期','为什么排这里'];
    return { ok: got.rows === got.want && JSON.stringify(got.head) === JSON.stringify(expectedHead) && got.hasFast && got.hasSlow && got.rules === 8 && got.candidateRows >= got.rows && got.slowUnit.includes('1 万') && got.slowTitle.includes('手动指定') && got.note && !got.text.includes('IR/'), ...got };
  });
  await screenshot("route-preview");
  await check("缺少指标的模型保留并显示精确兜底文案", async () => {
    await click('#rpList [data-rp="fallback"]');
    return evaluate("(() => { const rows = [...document.querySelectorAll('#rpDetail > .rp-table tbody tr')]; return rows.length === 1 && rows[0].querySelector('.rp-w')?.textContent.trim() === '兜底——按顺序'; })()");
  });
  await check("嵌套组展开并标出来源子组", async () => {
    await click('#rpList [data-rp="outer"]');
    return evaluate("(() => { const g = window.__IR_DATA__.previewGroups.find((x) => x.id === 'outer'); const text = document.querySelector('#rpDetail').textContent; return document.querySelectorAll('#rpDetail > .rp-table tbody tr').length === g.models.length && text.includes('子路由组 内层组') && text.includes('平级组'); })()");
  });
  await check("Esc 关闭预览对话框", async () => { await key("Escape"); return evaluate("document.querySelector('#routePreview').hidden"); });

  await evaluate("document.querySelector('[data-go=\"groups\"]').click()");
  await evaluate("document.querySelector('#toggleGroups').click()");
  await check("当前路由组视图使用中文路由方式", () => evaluate("document.querySelector('#groupTitle').textContent === '当前 magpie 路由组' && document.querySelectorAll('#groupPlans .group-tr:not(.group-th)').length === window.__IR_DATA__.currentGroups.length && !document.querySelector('#groupPlans').textContent.includes('IR/')"));
  await evaluate("document.querySelector('#toggleGroups').click(); document.querySelector('#addGroupPlan').click()");
  await waitFor("document.querySelector('#groupPlans .plan-card')", "group plan");
  await evaluate("(() => { const s = document.querySelector('[data-plan-field=\"mode\"]'); s.value = 'price'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await check("路由组分类与配置项", () => evaluate("(() => { const c = document.querySelector('#groupPlans .plan-card'); return c.querySelector('[data-plan-field=\"mode\"]').value === 'price' && !!c.querySelector('[data-config=\"routing\"]') && !!c.querySelector('[data-config=\"context\"]') && !!c.querySelector('[data-config=\"affinity\"]'); })()"));
  await check("新建与复制路由组方案只自动保存草稿，不显式提交", () => evaluate("window.__UI_OPTIONS__.irGroupCommit == null"));
  await evaluate("document.querySelector('#groupPlans [data-plan-act=\"copy\"]').click()");
  await check("复制路由组方案", () => evaluate("document.querySelectorAll('#groupPlans .plan-card').length === 2 && window.__UI_OPTIONS__.irGroupCommit == null"));
  await evaluate("document.querySelector('#groupPlans [data-plan-act=\"delete\"]').click()");
  await waitFor("window.__UI_OPTIONS__.irGroupCommit != null", "explicit group commit", 5000);
  await check("删除方案显式提交并移除组", () => evaluate("document.querySelectorAll('#groupPlans .plan-card').length === 1 && Array.isArray(window.__UI_OPTIONS__.irGroupCommit.plans) && window.__UI_OPTIONS__.irGroupCommit.plans.length === 1"));

  await evaluate("document.querySelector('[data-go=\"settings\"]').click()");
  await check("模型库状态显示真实数量与获取时间", () => evaluate("document.querySelector('#settings').textContent.includes(String(window.__IR_DATA__.modelLibrary.count)) && document.querySelector('#settings').textContent.includes('上次获取')"));
  await check("页面无记录运行时错误", () => evaluate("JSON.parse(localStorage.getItem('ir.errors') || '[]').length === 0 && " + runtimeExceptions.length + " === 0"));

  await viewport(390, 844, true);
  await evaluate("document.querySelector('[data-go=endurance]').click(); document.querySelector('#tbl').scrollTo(0, 0)");
  await screenshot("endurance-mobile");
  await check("窄屏横向滚动只发生在表格内，表头和名称保持固定", () => evaluate(stickyGeometry));
  await evaluate("document.querySelector('[data-go=rules]').click(); document.querySelector('#cards [data-act=collapse]').click()");
  await check("内置方案可编辑但不可删除，名称保持固定", () => evaluate("(() => { const c = document.querySelector('#cards .scheme-card'); return c.querySelectorAll('button[data-column]').length === 32 && !!c.querySelector('[data-act=save]') && !!c.querySelector('[data-act=copystep]') && !!c.querySelector('[data-act=delstep]') && !c.querySelector('[data-act=del]') && c.querySelector('.scheme-name').textContent.trim().startsWith('智能路由'); })()"));
  await evaluate("document.querySelector('#cards [data-act=collapse]').click(); document.querySelector('#addScheme').click()");
  await check("窄屏两列规则无需横滑，可在靠近底部时展开并滚动全部选项", async () => {
    const fits = await evaluate("(() => { const rows = [...document.querySelectorAll('#cards .scheme-card:last-child button[data-column]')].map(b => b.getBoundingClientRect()); return { ok: rows.length === 4 && rows[0].top === rows[1].top && rows[2].top === rows[3].top && rows[2].top > rows[0].top && rows.every(r => r.left >= 0 && r.right <= innerWidth) && document.documentElement.scrollWidth === 390, n: rows.length, tops: rows.map(r => r.top), lefts: rows.map(r => Math.round(r.left)), rights: rows.map(r => Math.round(r.right)), w: innerWidth, sw: document.documentElement.scrollWidth }; })()");
    await viewport(390, 580, true);
    await click(lastStep + ' button[data-column="sort"]');
    await key("End");
    await screenshot("rules-mobile");
    const menu = await evaluate("(() => { const el = document.querySelector('#ruleMenu'), r = el.getBoundingClientRect(); return !el.hidden && document.activeElement.dataset.value === 'random' && el.scrollTop > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; })()");
    await key("Enter");
    const tail = await evaluate("document.activeElement.dataset.value === 'random' && document.querySelector('#ruleMenu').hidden");
    if (!(fits.ok && menu && tail)) return { ok:false, fits, menu, tail };
    return { ok:true, fits, menu, tail };
  });
  await check("切换页面时关闭下拉并清除菜单节点", async () => {
    await click(lastStep + ' button[data-column="sort"]');
    await click('[data-go="groups"]');
    return evaluate("document.querySelector('#ruleMenu').hidden && !document.querySelector('#ruleMenu').childElementCount");
  });
} catch (e) { results.push({ name: "harness", pass: false, error: e.message }); }
finally {
  if (ws?.readyState === WebSocket.OPEN) {
    try { await cdp("Browser.close"); } catch { ws.close(); }
  }
  if (child.pid && child.exitCode === null) {
    let timer;
    const graceful = await Promise.race([closed.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1500); })]);
    clearTimeout(timer);
    if (!graceful) { child.kill(); await closed; }
  }
  log.end();
}
const report = { browser: browserVersion, viewports: ["1600x920", "1120x820", "390x844", "390x580"], passed: results.filter((x) => x.pass).length, failed: results.filter((x) => !x.pass).length, runtimeExceptions, results };
fs.writeFileSync(path.join(out, "ui-interaction.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.failed ? 1 : 0;
