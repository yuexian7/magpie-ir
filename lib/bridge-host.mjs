// Host-side helpers for the long-lived loopback bridge. The plugin host is
// short-lived, so it only discovers, starts when missing, and reports status.
import { spawn } from "node:child_process";
import { open, readFile, writeFile, rename, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { publicConfig } from "./bridge-protocol.mjs";
// 桥接服务由这个独立守护进程托管：它不依赖宿主定时器，magpie 最小化、
// 重载甚至退出都继续工作。宿主只负责确保它在跑。
import { pickBridgePort } from "./bridge-watchdog.mjs";
export { ensureWatchdog, stopWatchdog } from "./bridge-watchdog.mjs";

const HEALTH_TIMEOUT = 600;

async function readJSON(file) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; }
}
async function writeAtomic(file, value) {
  const tmp = file + "." + process.pid + ".tmp";
  const text = JSON.stringify(value, null, 2);
  try { if (await readFile(file, "utf8") === text) return; } catch {}
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}
function tokenOf(pluginDir) {
  return readFile(join(pluginDir, ".ir-bridge-token"), "utf8").then((v) => v.trim()).catch(() => "");
}
function linkTestOf(value) {
  if (!value || !["magpie-ir", "dsh-ir-connect", "dsh-upstream-auto-continue"].includes(value.from) ||
      !["testing", "verified", "expired"].includes(value.phase) || !Number.isFinite(value.at) || value.at <= 0) return null;
  return { from: value.from, phase: value.phase, at: value.at, verifiedAt: Number(value.verifiedAt) || 0 };
}
async function health(pluginDir, token) {
  const info = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  if (!info || typeof info.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) return null;
  try {
    const res = await fetch(info.url + "/v1/health", { redirect: "error", headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(HEALTH_TIMEOUT) });
    // 服务在监听但回的是错误码（比如 503）：服务活着，只是现在不配合。
    // 这和「连不上」是两种故障，宿主要区别对待：前者只探活，后者要重拉。
    if (!res.ok) { await res.body?.cancel?.().catch?.(() => {}); return { unreachable: false, refused: true }; }
    const body = await res.json();
    return body && body.ok === true && body.name === "magpie-ir-bridge" && body.protocol === 1 && body.owner === pluginDir ? { ...body, url: info.url } : null;
  } catch { return { unreachable: true, refused: false }; }
}

// health() returns three different truths: a healthy body, a listener that
// answered but refused us, or a transport failure. Only the first is a bridge
// we can keep using. Treating the other two as "an old version is running"
// caused the restart_failed loop in the field.
function bridgeReady(result) {
  return !!result && result.ok === true && result.unreachable !== true && result.refused !== true;
}

// Spawn detached so a host restart (magpie re-creates it on options.set) does not
// kill the process that owns in-flight nonces and proxy connections.
export async function ensureBridge({ pluginDir, version, magpieUrl, nodePath = "node", port = 34679 }) {
  const token = await tokenOf(pluginDir);
  const probed = token ? await health(pluginDir, token) : null;
  // A transport failure is not a running service. Keeping it as `current`
  // made every tick report needsRestart:true, then stopBridgeProcess tried to
  // kill a stale pid and failed with restart_failed forever.
  const current = probed?.unreachable === true ? null : probed;
  // 服务在监听但拒绝请求：进程活着，别重拉（拉了也换不来什么，
  // 反而会打断正在跑的代理请求）。交给调用方按「暂时不配合」处理。
  if (current?.refused) return { running: true, started: false, refused: true };
  const currentVersion = typeof current?.version === "string" ? current.version : "";
  if (currentVersion && currentVersion === String(version || "")) return { running: true, started: false };
  // A bridge that passed token, owner and protocol checks but did not publish
  // a version is still compatible. Restarting it would drop in-flight receipts
  // for no compatibility gain.
  if (current && !currentVersion) return { running: true, started: false, unversioned: true };
  if (current) {
    // 现在跑着的是上一版 IR 留下的桥接进程。协议可能已经变了（比如新增了
    // 指纹任务落盘恢复），继续用旧进程会让两边对不上话。
    // 但不能直接杀掉：宿主和插件升级的节奏不同，插件目录里的文件换了、
    // 进程还是旧版本是常态，杀掉会打断正在跑的代理请求。
    // 做法：先记下「版本对不上」，由调用方决定要不要换。旧进程会一直用到
    // 它自己退出为止；换版本时用 restartBridge() 显式替换。
    return { running: true, started: false, needsRestart: true, currentVersion: current.version || "" };
  }
  // Partial installs and standalone host fixtures have no runner. Do not start a
  // detached process holding this directory just to discover a missing script.
  const runner = join(pluginDir, "bridge-run.mjs");
  if (!(await stat(runner).catch(() => null))?.isFile()) return { running: false, started: false, reason: "missing_runner" };
  const bypass = "127.0.0.1,localhost,::1,[::1]," + (process.env.NO_PROXY || process.env.no_proxy || "");
  // If the preferred port is occupied (a zombie bridge or another program),
  // binding it can only fail forever. Pick a nearby free port; the host
  // publishes the resulting URL back to the DIC discovery file.
  const preferred = Number(port) || 34679;
  const actualPort = await pickBridgePort(preferred);
  // stdio 以前是 ignore：进程一崩什么都没留下，只能靠猜为什么断连。
  // 现在接到 .ir-bridge.log，死因（端口被占、缺模块、未捕获异常）都能事后查。
  let logFd = "ignore", logHandle = null;
  try { logHandle = await open(join(pluginDir, ".ir-bridge.log"), "a"); logFd = logHandle.fd; } catch {}
  const child = spawn(nodePath, [runner, "--port=" + actualPort], {
    detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd], cwd: pluginDir,
    env: { ...process.env, NO_PROXY: bypass, no_proxy: bypass, IR_BRIDGE_VERSION: String(version || "0.9.3"), IR_BRIDGE_MAGPIE: String(magpieUrl || "") },
  });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.once("exit", () => { failed = true; });
  child.unref();
  // 子进程拿到自己那份句柄了，父进程这份要还回去，不然每拉起一次漏一个。
  if (logHandle) await logHandle.close().catch(() => {});
  for (let i = 0; i < 40; i++) {
    if (failed) return { running: false, started: false };
    await new Promise((r) => setTimeout(r, 100));
    const t = await tokenOf(pluginDir);
    if (t && bridgeReady(await health(pluginDir, t))) return { running: true, started: true, port: actualPort };
  }
  return { running: false, started: false };
}

// 停掉上一版留下的桥接进程，好让新版本接管同一个端口。
// 返回 false 表示停不掉（调用方据此放弃重启，而不是拉起一个抢不到端口的
// 新进程）。
export async function stopBridgeProcess(pluginDir) {
  const info = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  const pid = Number(info?.pid) || 0;
  if (!pid || pid === process.pid) return false;
  // Do not signal a pid that was replaced while we were deciding to stop:
  // the watchdog may have already started the replacement bridge.
  const latest = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  if (Number(latest?.pid) !== pid) return false;
  // Already gone means the goal is already met. Returning false here made
  // restartBridge report restart_failed even though nothing was left to stop.
  try { process.kill(pid, 0); } catch (err) {
    if (err?.code === "ESRCH") return true;
    return false;
  }
  try { process.kill(pid, "SIGTERM"); } catch (err) {
    return err?.code === "ESRCH";
  }
  // 等它真正退出，把监听端口让出来；Windows 上终止是异步的。
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { process.kill(pid, 0); } catch { return true; }
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  try { process.kill(pid, 0); } catch { return true; }
  return false;
}

// 换掉正在跑的旧版本桥接服务：先停旧的，再按当前版本重新拉起。
// 指纹任务的进度会跟着磁盘快照一起迁移，测试不会因为换版本而作废。
export async function restartBridge({ pluginDir, version, magpieUrl, nodePath = "node", port = 34679 }) {
  const stopped = await stopBridgeProcess(pluginDir);
  if (!stopped) return { running: false, started: false, reason: "restart_failed" };
  return await ensureBridge({ pluginDir, version, magpieUrl, nodePath, port });
}

// Settings and keywords are pushed on every refresh so the service can answer
// /v1/config without reading the short-lived host's memory.
export async function publishBridgeState({ pluginDir, configDir, settings, keywords }) {
  await writeAtomic(join(pluginDir, ".ir-bridge-state.json"), {
    v: 1, configDir, settings: settings || {}, terminalKeywords: Array.isArray(keywords) ? keywords : [],
  });
  const token = await tokenOf(pluginDir);
  const info = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  if (token && info && configDir) {
    // Discovery file for the DSH plugin: it contains the loopback URL and the
    // bearer secret, so it lives beside magpie's own config, never in page/.
    await mkdir(configDir, { recursive: true }).catch(() => {});
    await writeAtomic(join(configDir, "ir-bridge.json"), { v: 1, url: info.url, token, pid: info.pid, version: info.version });
  }
  return { ok: true, config: publicConfig(settings || {}, keywords || []) };
}

export async function bridgeStatus({ pluginDir }) {
  const token = await tokenOf(pluginDir);
  // 连 token 都没有＝服务从来没起来过：同样属于「服务不在」，宿主要重拉。
  if (!token) return { phase: "disconnected", connected: false, serviceUp: false, checkedAt: Date.now(), error: "本机桥接服务尚未启动" };
  const h = await health(pluginDir, token);
  // serviceUp=false 表示本机桥接服务本身不在（进程没了、端口没人听）。
  // 这和「服务在、但 DIC 没心跳」是两种完全不同的故障：前者要重新拉起
  // 服务，后者只能等 DIC。分不清这两者，宿主就永远不会把死掉的服务拉回来。
  if (!h) return { phase: "disconnected", connected: false, serviceUp: false, checkedAt: Date.now(),
    error: "本机桥接服务未运行；正在尝试重新启动" };
  // 服务在监听但拒绝了请求（503 之类）：服务活着，只是暂时不配合。
  // 这种情况不能当成「服务没了」去重拉——重拉也换不来什么，只会把
  // 正在跑的进程打断。
  if (h.refused) return { phase: "disconnected", connected: false, serviceUp: true, checkedAt: Date.now(),
    error: "本机桥接服务暂时没有响应，正在重试" };
  // 连通判定同时接受两件事：对方还在心跳，或者最近一次真实往返已经验过。
  // 只看 15 秒内的往返回显会让灯每隔几秒掉一次——DSH 心跳 4s 一次，只要有一轮
  // 稍微慢一点（或它正在做一次 4s 超时的 connect），往返窗口就过了，灯闪一下
  // 又绿回来。验过就记 2 分钟，任一侧测试成功都算验过。
  const proofAt = Number(h.proofAt || h.verifiedAt || 0) || 0;
  const proved = h.roundtrip === true || (proofAt > 0 && Date.now() - proofAt < 120_000);
  const connected = h.connected === true && proved;
  return { phase: connected ? "connected" : "disconnected", connected,
    serviceUp: true,
    checkedAt: h.lastSeen || Date.now(), verifiedAt: h.verifiedAt || 0,
    peer: h.peer?.agent || "", linkTest: linkTestOf(h.linkTest),
    error: connected ? "" : (h.connected === true ? "最近没有完成一次真实往返，点「测试连通性」确认" : "未收到「IR连接」（DIC）DSH 插件的心跳") };
}

// A real round trip: issue a challenge, then wait for the DSH plugin to echo it.
export async function testBridge({ pluginDir, token }) {
  const t = await tokenOf(pluginDir);
  const info = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  if (!t || !info || !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) return { ok: false, connected: false, error: "本机桥接服务未运行" };
  let challenge = "";
  try {
    const res = await fetch(info.url + "/v1/test", { method: "POST", redirect: "error", headers: { authorization: "Bearer " + t, "content-type": "application/json" },
      body: JSON.stringify({ peer: "magpie-ir", version: "0.9.3" }), signal: AbortSignal.timeout(1500) });
    const body = await res.json();
    if (!res.ok || !body.ok) return { ok: false, connected: false, error: "桥接服务拒绝了测试请求" };
    challenge = body.challenge || "";
  } catch { return { ok: false, connected: false, error: "无法连接本机桥接服务" }; }
  // The DSH side heartbeats at most every 5s; give it one full cycle plus slack.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const h = await health(pluginDir, t);
    if (challenge && h?.verifiedChallenges?.includes(challenge) && h.verifiedAt) {
      return { ok: true, connected: true, checkedAt: h.verifiedAt, peer: h.peer?.agent || "", linkTest: linkTestOf(h.linkTest) };
    }
  }
  return { ok: false, connected: false, error: "未检测到「IR连接」（DIC）DSH 插件。请先在本机 DSH 安装并启用它，再点「测试连通性」。" };
}


// Fingerprint-test bridge calls (bearer token stays in the loopback discovery files).
async function bridgeJson(pluginDir, method, path, body, timeoutMs = 30_000) {
  const token = await tokenOf(pluginDir);
  const info = await readJSON(join(pluginDir, ".ir-bridge-info.json"));
  if (!token || !info || typeof info.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) return { ok: false, error: "bridge-unavailable" };
  try {
    const res = await fetch(info.url + path, { method, redirect: "error",
      headers: { authorization: "Bearer " + token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { await res.body?.cancel?.(); return { ok: false, error: "bridge-http-" + res.status }; }
    return await res.json();
  } catch { return { ok: false, error: "bridge-unreachable" }; }
}
export function fpStart({ pluginDir, ...request }) { return bridgeJson(pluginDir, "POST", "/v1/fp/start", request, 30_000); }
export function fpStatus({ pluginDir, token }) { return bridgeJson(pluginDir, "GET", "/v1/fp/status?token=" + encodeURIComponent(String(token)), undefined, 8_000); }
export function fpCancel({ pluginDir, token }) { return bridgeJson(pluginDir, "POST", "/v1/fp/cancel", { token }, 8_000); }
export function fpRetry({ pluginDir, token, round, slot }) { return bridgeJson(pluginDir, "POST", "/v1/fp/retry", { token, round, slot }, 15_000); }
export function fpCatalog({ pluginDir }) { return bridgeJson(pluginDir, "GET", "/v1/fp/catalog", undefined, 8_000); }

// 哪些失败算「桥接掉线」：发现文件没了 / 本机进程连不上 / 网关 5xx。
// 业务性失败（404 找不到这次任务、409 指纹任务忙）不算掉线：不能因为一次正常
// 的业务错误就把页面上的「已连接」打回未连接——那会让人以为 DIC 掉了。
export function bridgeConnectionFailed(result) {
  if (!result || result.ok !== false) return false;
  const error = String(result.error || "");
  return error === "bridge-unavailable" || error === "bridge-unreachable" || /^bridge-http-5\d\d$/.test(error);
}
