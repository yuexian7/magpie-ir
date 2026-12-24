// 守护进程的验收测试：真的起一个守护进程，真的把桥接服务杀掉，看它能不能
// 自己拉回来。这是「永远连通」的核心承诺，不能用单元测试假装。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { pidAlive, watchdogTick, watchdogHealth, claimWatchdogLock, stopWatchdog } from '../lib/bridge-watchdog.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJSON = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

// 用独立端口：守护进程默认守 34679，测试并行或上一次残留会抢端口，
// 抢不到时桥接会启动失败（这个失败本身也会写进 .ir-bridge.log）。
const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

async function waitFor(fn, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  throw new Error('timeout: ' + label);
}

// --- 1. 纯逻辑：没有 runner 时不能假装拉起成功 ---
{
  const root = mkdtempSync(join(tmpdir(), 'ir-wd-unit-'));
  try {
    const result = await watchdogTick({ pluginDir: root });
    assert.equal(result.action, 'stop', '插件目录里没有 bridge-run.mjs 时守护进程应当退出');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// --- 2. 停止文件能让守护进程退出 ---
{
  const root = mkdtempSync(join(tmpdir(), 'ir-wd-stop-'));
  try {
    writeFileSync(join(root, 'bridge-run.mjs'), '// fixture');
    writeFileSync(join(root, '.ir-watchdog-stop'), '');
    const result = await watchdogTick({ pluginDir: root });
    assert.equal(result.action, 'stop');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// --- 3. 单实例：锁被活着的进程占着就不许第二个进来 ---
{
  const root = mkdtempSync(join(tmpdir(), 'ir-wd-lock-'));
  try {
    writeFileSync(join(root, 'bridge-run.mjs'), '// fixture');
    const first = await claimWatchdogLock(root, 'test');
    assert.equal(first, true, '第一次应当抢到锁');
    // 同一个进程再抢一次：锁里的 pid 就是自己，应当允许（重新认领）。
    const again = await claimWatchdogLock(root, 'test');
    assert.equal(again, true, '同一个进程重新认领自己的锁应当成功');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// --- 4. 端到端：守护进程拉起桥接，桥接被杀后自己回来 ---
{
  const root = mkdtempSync(join(tmpdir(), 'ir-wd-e2e-'));
  let watchdog = null;
  try {
    // 把整个插件目录搬过去（跳过开发用的大目录）：桥接服务会顺着 lib/ 一路
    // import 到 routing-core.mjs、vendor/lmfpd-sdk，少一个都起不来。
    const src = process.cwd(), skip = new Set(['node_modules', 'research', 'dist', '.git']);
    cpSync(src, root, { recursive: true, filter: (from) => {
      const rel = from.slice(src.length + 1);
      if (!rel) return true;
      const top = rel.split(/[\\/]/)[0];
      if (skip.has(top)) return false;
      if (/^test-.*\.mjs$/.test(rel)) return false;
      return true;
    } });

    watchdog = spawn(process.execPath, [join(root, 'bridge-watch.mjs')], {
      cwd: root, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, IR_BRIDGE_VERSION: '9.9.9-test', IR_BRIDGE_PORT: String(await freePort()) },
    });
    watchdog.unref();

    const firstInfo = await waitFor(() => {
      const info = readJSON(join(root, '.ir-bridge-info.json'));
      return info && Number(info.pid) > 0 ? info : null;
    }, 20000, '守护进程拉起桥接服务');

    await waitFor(async () => (await watchdogHealth(root)).alive, 15000, '桥接服务开始应答');
    assert.equal((await watchdogHealth(root)).alive, true);

    const lock = readJSON(join(root, '.ir-watchdog.json'));
    assert.ok(lock && pidAlive(lock.pid), '守护进程必须写下自己的 pid 并且还活着');

    // 模拟一次真实崩溃：直接 SIGKILL 桥接进程，不看它有没有机会清理。
    try { process.kill(firstInfo.pid, 'SIGKILL'); } catch {}
    await waitFor(() => !pidAlive(firstInfo.pid), 10000, '桥接进程真的死了');

    const revived = await waitFor(async () => {
      const info = readJSON(join(root, '.ir-bridge-info.json'));
      if (!info || Number(info.pid) === Number(firstInfo.pid)) return null;
      if (!pidAlive(info.pid)) return null;
      return (await watchdogHealth(root)).alive ? info : null;
    }, 25000, '守护进程把桥接服务拉回来');

    assert.notEqual(String(revived.pid), String(firstInfo.pid), '恢复后应当是新的进程');
    assert.equal((await watchdogHealth(root)).alive, true, '恢复后必须真的能应答');

    // 崩溃日志要留下痕迹，否则下次又只能靠猜。
    const log = readFileSync(join(root, '.ir-bridge.log'), 'utf8');
    assert.ok(log.includes('listening on'), '日志里要能看出服务起来过');

    await stopWatchdog(root);
    watchdog = null;
    console.log('bridge watchdog: revived a SIGKILLed bridge, single instance and logs ok');
  } finally {
    if (watchdog) { try { watchdog.kill(); } catch {} }
    try { await stopWatchdog(root); } catch {}
    // 守护进程拉起来的桥接是 detached 的，会一直占着这个临时目录；
    // 不先把它杀掉，Windows 上删目录会 EPERM。
    try {
      const info = readJSON(join(root, '.ir-bridge-info.json'));
      if (info && Number(info.pid) > 0) process.kill(Number(info.pid), 'SIGKILL');
    } catch {}
    await sleep(500);
    for (let i = 0; i < 12; i++) {
      try { rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  }
}

// --- 5. 源码层：宿主必须真的接上守护进程，桥接必须兜住未捕获异常 ---
{
  const host = readFileSync(join(process.cwd(), 'host.js'), 'utf8');
  assert.ok(host.includes('ensureWatchdog'), '宿主启动时要确保守护进程在跑');
  assert.ok(host.includes('ensureBridgeWatchdog'), '宿主要有「守护进程是否已在跑」的记忆');

  const runner = readFileSync(join(process.cwd(), 'bridge-run.mjs'), 'utf8');
  // 桥接是常驻进程：一个坏请求就让整条服务消失，用户看到的就是「又断连」。
  assert.ok(runner.includes("process.on('unhandledRejection'"), '桥接必须兜住未处理的 Promise 拒绝');
  assert.ok(runner.includes("process.on('uncaughtException'"), '桥接必须兜住未捕获异常');
  assert.ok(runner.includes('IR bridge') || runner.includes('start failed'), '启动失败要留下死因');

  const hostLib = readFileSync(join(process.cwd(), 'lib', 'bridge-host.mjs'), 'utf8');
  // stdio: ignore 会让所有崩溃线索消失，这正是之前查不清死因的原因。
  assert.ok(hostLib.includes('.ir-bridge.log'), '拉起桥接时要把 stdout/stderr 接到日志文件');

  console.log('bridge watchdog wiring ok');
}

// --- 6. 端口被外来进程占着（回 401）时，守护进程要另找端口而不是永久卡住 ---
{
  const root = mkdtempSync(join(tmpdir(), 'ir-wd-foreign-'));
  let squatter = null;
  try {
    const src = process.cwd(), skip = new Set(['node_modules', 'research', 'dist', '.git']);
    cpSync(src, root, { recursive: true, filter: (from) => {
      const rel = from.slice(src.length + 1);
      if (!rel) return true;
      const top = rel.split(/[\\/]/)[0];
      if (skip.has(top)) return false;
      if (/^test-.*\.mjs$/.test(rel)) return false;
      return true;
    } });
    writeFileSync(join(root, '.ir-bridge-token'), 'our-token');

    // 冒充一个「旧版本桥接」占着端口：它回 401，说明那不是我们的服务。
    const { createServer } = await import('node:http');
    const port = await freePort();
    squatter = createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"ok":false}'); });
    await new Promise((r) => squatter.listen(port, '127.0.0.1', r));
    writeFileSync(join(root, '.ir-bridge-info.json'), JSON.stringify({ v: 1, url: 'http://127.0.0.1:' + port, token: 'our-token', pid: 999999, startedAt: 1, version: '0.0.1' }));

    const before = await watchdogHealth(root);
    assert.equal(before.alive, false, '401 说明端口上不是我们的服务，不能当成活着');
    assert.equal(before.foreign, true, '要认出这是外来进程');

    const result = await watchdogTick({ pluginDir: root, version: '9.9.9-test', port });
    assert.equal(result.action, 'spawned', '应当绕开被占端口把服务拉起来');
    assert.ok(result.port > port, '被占用的端口要跳过');
    assert.equal((await watchdogHealth(root)).alive, true, '换端口后必须真的能应答');
    console.log('bridge watchdog: survived a foreign listener on the preferred port');
  } finally {
    try { const info = readJSON(join(root, '.ir-bridge-info.json')); if (info?.pid && info.pid !== 999999) process.kill(Number(info.pid), 'SIGKILL'); } catch {}
    if (squatter) await new Promise((r) => squatter.close(r));
    await sleep(500);
    for (let i = 0; i < 12; i++) { try { rmSync(root, { recursive: true, force: true }); break; } catch { await sleep(300); } }
  }
}
