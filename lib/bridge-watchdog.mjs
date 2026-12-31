// 桥接服务的独立守护进程。
//
// 为什么需要它：宿主（magpie 里的 IR 插件）是短命的——magpie 重启、插件重载、
// 用户把窗口最小化到托盘后系统回收，宿主都可能停掉定时器甚至整个进程。
// 桥接服务本身是 detached 的独立进程，但「它死了以后谁来重新拉起它」这件事
// 以前绑在宿主身上：宿主不跑，桥接死了就永久断连。日志里 09:42:43 之后
// 只剩额度刷新、bridge 事件一行都没有，就是这个状态。
//
// 这个守护进程由宿主拉起一次，之后完全独立：每 3 秒探一次活，服务没了就
// 重新拉起。magpie 最小化、关掉，甚至 IR 页面一直不开，它都继续工作。
import { spawn } from "node:child_process";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

const WATCHDOG_INFO = ".ir-watchdog.json";   // 守护进程自己的 pid，用来保证只有一个
const BRIDGE_INFO = ".ir-bridge-info.json";  // 桥接服务发布的端口与令牌
const BRIDGE_TOKEN = ".ir-bridge-token";
const RUNNER = "bridge-run.mjs";
const STOP_FILE = ".ir-watchdog-stop";       // 卸载/停用时放这个文件，守护进程看到就退出
export const BRIDGE_LOG = ".ir-bridge.log";
export const DEFAULT_PORT = 34679;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJSON(file) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; }
}
async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

// process.kill(pid, 0) 不发送信号，只问「这个 pid 还在吗」。Windows 上同样有效。
export function pidAlive(pid) {
  const n = Number(pid) || 0;
  if (!(n > 0)) return false;
  if (n === process.pid) return true;
  try { process.kill(n, 0); return true; } catch (err) { return err?.code === "EPERM"; }
}

async function tokenOf(pluginDir) {
  return readFile(join(pluginDir, BRIDGE_TOKEN), "utf8").then((v) => v.trim()).catch(() => "");
}

// 端口空着吗？被别的进程占着时（比如上一版留下的僵尸桥接）硬起只会一直
// 绑定失败，换一个相邻端口比无限重试有用。
export async function portFree(port) {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export async function pickBridgePort(preferred) {
  for (let i = 0; i < 10; i++) if (await portFree(preferred + i)) return preferred + i;
  return 0; // 全被占着就让系统分配一个，服务会把真实端口写进发现文件
}

// 端口变了必须让 DIC 知道新地址：它读的是 magpie 配置目录里的发现文件。
// 宿主不在（magpie 关了）时也得有人写，所以这一步由守护进程自己做。
export async function publishDiscovery(pluginDir) {
  const state = await readJSON(join(pluginDir, ".ir-bridge-state.json"));
  const configDir = typeof state?.configDir === "string" ? state.configDir : "";
  if (!configDir) return false;
  const info = await readJSON(join(pluginDir, BRIDGE_INFO));
  const token = await tokenOf(pluginDir);
  if (!info?.url || !token) return false;
  const file = join(configDir, "ir-bridge.json");
  const next = { v: 1, url: info.url, token, pid: info.pid, version: info.version };
  const current = await readJSON(file);
  if (current && current.url === next.url && current.token === next.token && current.pid === next.pid) return false;
  try {
    await mkdir(configDir, { recursive: true });
    const tmp = file + "." + process.pid + ".tmp";
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(tmp, file);
    return true;
  } catch { return false; }
}

// 服务活着吗？四种情况必须分开：
//   alive      正常应答；
//   starting   503＝我们的服务正在启动（还算活着，等一下就好）；
//   foreign    401/403＝端口上不是我们的服务（令牌对不上），不能当成活着——
//              否则守护进程会一直以为「服务在」，永远不去拉起自己的；
//   unreachable 连不上＝进程没了。
// 把 foreign 当成活着是最隐蔽的一种：端口被占着、健康检查一直失败、却没有任何
// 人去修，用户那边就表现为「老是连接异常」。
export async function watchdogHealth(pluginDir, timeoutMs = 700) {
  const info = await readJSON(join(pluginDir, BRIDGE_INFO));
  if (!info || typeof info.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)) return { alive: false };
  const token = await tokenOf(pluginDir);
  try {
    const res = await fetch(info.url + "/v1/health", {
      redirect: "error",
      headers: token ? { authorization: "Bearer " + token } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch?.(() => {});
      // 503 是我们的服务还没拿到令牌（正在启动）；其它错误码说明这个端口上
      // 站的是别的东西，我们得另找端口，不能傻等。
      const starting = res.status === 503;
      return { alive: starting, refused: true, foreign: !starting, status: res.status, url: info.url };
    }
    const body = await res.json();
    const ours = body?.ok === true && body?.name === "magpie-ir-bridge";
    // A 200 from somebody else is still a foreign listener. Marking it as such
    // keeps the hung-pid killer below from terminating an unrelated process.
    return { alive: ours, foreign: !ours, status: res.status, url: info.url, body };
  } catch {
    return { alive: false, url: info.url };
  }
}

// 抢占守护进程的单实例锁。抢不到说明已经有一个活着的守护进程，直接退出即可。
export async function claimWatchdogLock(pluginDir, version) {
  const file = join(pluginDir, WATCHDOG_INFO);
  const mine = { v: 1, pid: process.pid, startedAt: Date.now(), version: String(version || "") };
  for (let i = 0; i < 3; i++) {
    try {
      await writeFile(file, JSON.stringify(mine, null, 2), { flag: "wx", mode: 0o600 });
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      const current = await readJSON(file);
      const pid = Number(current?.pid) || 0;
      if (pid && pid !== process.pid && pidAlive(pid)) return false;
      // 锁还在但进程已经死了：清理掉，重新抢。
      try { await unlink(file); } catch {}
    }
  }
  return false;
}

export async function releaseWatchdogLock(pluginDir) {
  const file = join(pluginDir, WATCHDOG_INFO);
  const current = await readJSON(file);
  if (Number(current?.pid) === process.pid) { try { await unlink(file); } catch {} }
}

// 拉起一次桥接服务。stdio 指向 .ir-bridge.log：以前是 ignore，进程崩了
// 什么都不留，只能靠猜；现在死因会写在文件里。
export async function spawnBridge({ pluginDir, version, magpieUrl, runtimePath = process.execPath, port = DEFAULT_PORT }) {
  const runner = join(pluginDir, RUNNER);
  if (!(await exists(runner))) return { started: false, reason: "missing_runner" };
  let fd = "ignore";
  let handle = null;
  try { handle = await open(join(pluginDir, BRIDGE_LOG), "a"); fd = handle.fd; } catch {}
  const child = spawn(runtimePath, [runner, "--port=" + port], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    cwd: pluginDir,
    env: { ...process.env, IR_BRIDGE_VERSION: String(version || ""), IR_BRIDGE_MAGPIE: String(magpieUrl || "") },
  });
  child.once("error", () => {});
  child.unref();
  // 子进程已经拿到自己那份句柄，父进程这份要还回去，不然每次拉起都漏一个。
  if (handle) await handle.close().catch(() => {});
  return { started: true, pid: child.pid || 0 };
}

// 守护进程的一拍：服务活着就什么都不做，死了就拉起来。
// 单独导出来，测试可以直接驱动它，不用等真实的 3 秒循环。
export async function watchdogTick(state) {
  const { pluginDir } = state;
  if (await exists(join(pluginDir, STOP_FILE))) return { action: "stop" };
  if (!(await exists(join(pluginDir, RUNNER)))) return { action: "stop" };
  const health = await watchdogHealth(pluginDir);
  if (health.alive) {
    state.hungTicks = 0;
    // 端口刚换过时发现文件还是旧的，DIC 会一直连老地址：顺手纠正。
    await publishDiscovery(pluginDir).catch(() => false);
    return { action: "ok", refused: health.refused === true };
  }

  const info = await readJSON(join(pluginDir, BRIDGE_INFO));
  const pid = Number(info?.pid) || 0;
  // Only kill a pid when the listener itself proved it is our bridge (503 is
  // the bridge's own "starting" answer). An unreachable port or a foreign
  // listener is not proof that this pid owns the port; killing it could hit an
  // unrelated process whose pid was reused after a crash.
  const provenListener = health.refused === true && health.foreign !== true;
  if (provenListener && pid && pid !== process.pid && pidAlive(pid)) {
    // 进程还在，但连续几拍都不应答：这才是真卡死，杀掉让新的能绑上端口。
    state.hungTicks = (state.hungTicks || 0) + 1;
    if (state.hungTicks < 3) return { action: "wait-hung", pid, ticks: state.hungTicks };
    try { process.kill(pid, "SIGTERM"); } catch {}
    await sleep(600);
    try { process.kill(pid, "SIGKILL"); } catch {}
    state.hungTicks = 0;
    return { action: "killed-hung", pid };
  }

  state.hungTicks = 0;
  // 端口默认是固定的 34679（DIC 的发现文件按它写），测试可以指定别的端口，
  // 免得并行跑测试时互相抢端口。
  const preferred = Number(state.port) || DEFAULT_PORT;
  // 首选端口被占（僵尸桥接、别的程序）时换一个相邻端口：一直绑不上等于永久断连。
  const port = await pickBridgePort(preferred);
  const spawned = await spawnBridge({ ...state, port });
  if (!spawned.started) return { action: "cannot-spawn", reason: spawned.reason, port };
  // 等它真的应答再算成功：只 spawn 成功但起不来，等于骗自己。
  for (let i = 0; i < 20; i++) {
    await sleep(200);
    if ((await watchdogHealth(pluginDir)).alive) {
      await publishDiscovery(pluginDir).catch(() => false);
      return { action: "spawned", pid: spawned.pid, port, movedFrom: port === preferred ? 0 : preferred, stalePid: pid || 0 };
    }
  }
  return { action: "spawned-unhealthy", pid: spawned.pid, port };
}

// 守护进程主体：抢锁 → 循环。永远不主动退出（除非收到停止文件或插件被卸载）。
export async function runWatchdog({ pluginDir, version, magpieUrl, port = DEFAULT_PORT, intervalMs = 3000, log = () => {} }) {
  const claimed = await claimWatchdogLock(pluginDir, version);
  if (!claimed) return { running: false, reason: "already_running" };
  const state = { pluginDir, version, magpieUrl, port, hungTicks: 0 };
  log("watchdog started pid " + process.pid);
  for (;;) {
    try {
      const result = await watchdogTick(state);
      if (result.action === "stop") break;
      if (result.action !== "ok" && result.action !== "wait-hung") log(JSON.stringify(result));
    } catch (err) {
      // 守护进程自己绝不能因为一次意外就退出：它一死就没人管桥接了。
      log("tick failed " + String(err?.message || err));
    }
    await sleep(intervalMs);
  }
  await releaseWatchdogLock(pluginDir);
  return { running: false, reason: "stopped" };
}

// 宿主侧：确保守护进程在跑（已经在跑就什么都不做），然后返回它的 pid。
export async function ensureWatchdog({ pluginDir, version, magpieUrl, runtimePath = process.execPath }) {
  const current = await readJSON(join(pluginDir, WATCHDOG_INFO));
  const pid = Number(current?.pid) || 0;
  if (pid && pid !== process.pid && pidAlive(pid)) {
    // 版本对不上：旧守护进程跑的是旧逻辑（比如还不知道新的判定规则），
    // 让它退位、换当前版本接管。换不掉就先继续用旧的，别把唯一的守护弄没了。
    if (String(current.version || "") === String(version || "")) return { running: true, pid, started: false };
    const stopped = await stopWatchdog(pluginDir);
    if (!stopped.stopped) return { running: true, pid, started: false, stale: true };
  }
  const entry = join(pluginDir, "bridge-watch.mjs");
  if (!(await exists(entry))) return { running: false, reason: "missing_entry" };
  let fd = "ignore";
  let handle = null;
  try { handle = await open(join(pluginDir, BRIDGE_LOG), "a"); fd = handle.fd; } catch {}
  const child = spawn(runtimePath, [entry], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    cwd: pluginDir,
    env: { ...process.env, IR_BRIDGE_VERSION: String(version || ""), IR_BRIDGE_MAGPIE: String(magpieUrl || "") },
  });
  child.once("error", () => {});
  child.unref();
  if (handle) await handle.close().catch(() => {});
  // 等一下让它把锁写下来，调用方随后就能读到真实 pid。
  for (let i = 0; i < 20; i++) {
    await sleep(50);
    const info = await readJSON(join(pluginDir, WATCHDOG_INFO));
    const running = Number(info?.pid) || 0;
    if (running && pidAlive(running)) return { running: true, pid: running, started: true };
  }
  return { running: false, reason: "did_not_start", pid: child.pid || 0 };
}

export async function stopWatchdog(pluginDir) {
  const current = await readJSON(join(pluginDir, WATCHDOG_INFO));
  const pid = Number(current?.pid) || 0;
  if (!pid) return { stopped: false, reason: "not_running" };
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    if (!pidAlive(pid)) { try { await unlink(join(pluginDir, WATCHDOG_INFO)); } catch {} return { stopped: true, pid }; }
  }
  return { stopped: false, reason: "still_running", pid };
}
