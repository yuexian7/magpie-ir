// Regression for the field failure:
// .ir-bridge.log showed no watchdog recovery while app.log logged
// bridge.restart-failed every second for ~2.5 hours. The bridge was simply
// unreachable, but a stale discovery file made ensureBridge report
// needsRestart, and stopBridgeProcess could never kill the stale pid.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBridge, restartBridge, stopBridgeProcess } from "../lib/bridge-host.mjs";
import { watchdogHealth, watchdogTick } from "../lib/bridge-watchdog.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve) => {
  const server = createNetServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const readJSON = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const kill = (pid) => { try { process.kill(Number(pid), "SIGKILL"); } catch {} };

const FAKE_RUNNER = `
import { createServer } from "node:http";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.cwd();
const arg = process.argv.find((value) => value.startsWith("--port="));
const requested = arg ? Number(arg.slice(7)) : 0;
const token = readFileSync(join(dir, ".ir-bridge-token"), "utf8").trim();
const version = process.env.IR_BRIDGE_VERSION || "test";
const server = createServer((req, res) => {
  if (req.url === "/v1/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, name: "magpie-ir-bridge", protocol: 1, owner: dir, version }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end('{"ok":false}');
});
server.listen(requested, "127.0.0.1", () => {
  const port = server.address().port;
  const info = { v: 1, url: "http://127.0.0.1:" + port, token, pid: process.pid, startedAt: Date.now(), version };
  const tmp = join(dir, ".ir-bridge-info.json." + process.pid + ".tmp");
  writeFileSync(tmp, JSON.stringify(info));
  renameSync(tmp, join(dir, ".ir-bridge-info.json"));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
setInterval(() => {}, 1000);
`;

function fixture({ withRunner = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ir-bridge-403-"));
  writeFileSync(join(dir, ".ir-bridge-token"), "a".repeat(64));
  if (withRunner) writeFileSync(join(dir, "bridge-run.mjs"), FAKE_RUNNER);
  return dir;
}

async function fakeHealth({ version, token = "unused" } = {}) {
  const server = createHttpServer((req, res) => {
    if (req.url !== "/v1/health") { res.writeHead(404); res.end("{}"); return; }
    const body = { ok: true, name: "magpie-ir-bridge", protocol: 1, owner: server.owner };
    if (version !== undefined) body.version = version;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.owner = "";
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.url = "http://127.0.0.1:" + server.address().port;
  return server;
}

async function deadChild() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  const pid = child.pid;
  await new Promise((resolve) => child.once("exit", resolve));
  return pid;
}

// 1. The exact field shape: discovery file points at a closed port and carries
// a stale pid. This must be treated as "service missing", not "old version".
{
  const dir = fixture({ withRunner: false });
  try {
    const port = await freePort();
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({
      v: 1, url: `http://127.0.0.1:${port}`, pid: await deadChild(), version: "0.22.12",
    }));
    const result = await ensureBridge({ pluginDir: dir, version: "0.22.13", magpieUrl: "http://127.0.0.1:1", nodePath: process.execPath, port });
    assert.equal(result.needsRestart, undefined, "an unreachable bridge must not be classified as an old version");
    assert.equal(result.running, false);
    assert.equal(result.reason, "missing_runner", "once classified as missing it must enter the normal spawn path");
    console.log("bridge 403: unreachable + stale pid enters spawn path, not restart");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// 2. restartBridge must not return restart_failed when the pid is already gone.
// That stale-pid false negative was the once-per-second log loop.
{
  const dir = fixture();
  let pid = 0;
  try {
    const port = await freePort();
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({
      v: 1, url: `http://127.0.0.1:${port}`, pid: await deadChild(), version: "0.0.1",
    }));
    const result = await restartBridge({ pluginDir: dir, version: "0.22.13", magpieUrl: "http://127.0.0.1:1", nodePath: process.execPath, port });
    assert.equal(result.running, true, "a dead stale pid must be treated as already stopped");
    assert.equal(result.started, true);
    pid = Number(readJSON(join(dir, ".ir-bridge-info.json"))?.pid) || 0;
    assert.ok(pid > 0 && alive(pid));
    console.log("bridge 403: restart with a dead stale pid starts a replacement");
  } finally {
    kill(pid || Number(readJSON(join(dir, ".ir-bridge-info.json"))?.pid) || 0);
    await sleep(200);
    rmSync(dir, { recursive: true, force: true });
  }
}

// 3. A compatible bridge that omitted its version is still authenticated and
// owner-matched. Restarting it only drops receipts in flight.
{
  const dir = fixture({ withRunner: false });
  let child = null;
  let service = null;
  try {
    service = await fakeHealth({ version: undefined });
    service.owner = dir;
    child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({
      v: 1, url: service.url, pid: child.pid,
    }));
    const result = await ensureBridge({ pluginDir: dir, version: "0.22.13", magpieUrl: "http://127.0.0.1:1", nodePath: process.execPath, port: await freePort() });
    assert.equal(result.running, true);
    assert.equal(result.needsRestart, undefined, "missing version is not proof of protocol incompatibility");
    assert.equal(result.unversioned, true);
    await sleep(150);
    assert.equal(alive(child.pid), true, "keeping the service must not kill its process");
    console.log("bridge 403: unversioned compatible bridge is kept");
  } finally {
    try { child?.kill(); } catch {}
    if (service) await new Promise((resolve) => service.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

// 4. A bridge that does publish a different version still requests a restart;
// the compatibility guard only covers the missing-version case.
{
  const dir = fixture({ withRunner: false });
  let service = null;
  try {
    service = await fakeHealth({ version: "0.0.1" });
    service.owner = dir;
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({
      v: 1, url: service.url, pid: process.pid, version: "0.0.1",
    }));
    const result = await ensureBridge({ pluginDir: dir, version: "0.22.13", magpieUrl: "http://127.0.0.1:1", nodePath: process.execPath, port: await freePort() });
    assert.equal(result.running, true);
    assert.equal(result.needsRestart, true);
    assert.equal(result.currentVersion, "0.0.1");
    console.log("bridge 403: a published older version still requests an upgrade");
  } finally {
    if (service) await new Promise((resolve) => service.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

// 5. stopBridgeProcess is idempotent for a dead pid, but never touches the host.
{
  const dir = fixture({ withRunner: false });
  try {
    const dead = await deadChild();
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({ v: 1, url: "http://127.0.0.1:1", pid: dead }));
    assert.equal(await stopBridgeProcess(dir), true, "already-dead pid means already stopped");
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({ v: 1, url: "http://127.0.0.1:1", pid: process.pid }));
    assert.equal(await stopBridgeProcess(dir), false, "never signal the current host");
    console.log("bridge 403: stop is idempotent and never targets the host");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// 6. A foreign listener must be classified as foreign, and the watchdog must
// not kill the pid written in a stale discovery file.
{
  const dir = fixture();
  let child = null;
  let foreign = null;
  let bridgePid = 0;
  try {
    foreign = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true,"name":"not-our-bridge"}');
    });
    await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const foreignPort = foreign.address().port;
    child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(dir, ".ir-bridge-info.json"), JSON.stringify({
      v: 1, url: "http://127.0.0.1:" + foreignPort, pid: child.pid, version: "0.0.1",
    }));
    const health = await watchdogHealth(dir);
    assert.equal(health.alive, false);
    assert.equal(health.foreign, true, "a 200 that is not our bridge is foreign");
    const result = await watchdogTick({ pluginDir: dir, version: "0.22.13", port: foreignPort, hungTicks: 0 });
    assert.equal(result.action, "spawned");
    await sleep(150);
    assert.equal(alive(child.pid), true, "foreign listener must not get the stale pid killed");
    bridgePid = Number(readJSON(join(dir, ".ir-bridge-info.json"))?.pid) || 0;
    console.log("bridge 403: watchdog bypasses a foreign listener without killing its pid");
  } finally {
    kill(bridgePid);
    try { child?.kill(); } catch {}
    if (foreign) await new Promise((resolve) => foreign.close(resolve));
    await sleep(200);
    rmSync(dir, { recursive: true, force: true });
  }
}

// 7. Host startup must also survive an occupied preferred port, because the
// incident happened while the watchdog was absent.
{
  const dir = fixture();
  let bridgePid = 0;
  let foreign = null;
  try {
    foreign = createHttpServer((req, res) => { res.writeHead(401); res.end("{}"); });
    await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const foreignPort = foreign.address().port;
    const result = await ensureBridge({
      pluginDir: dir, version: "0.22.13", magpieUrl: "http://127.0.0.1:1",
      nodePath: process.execPath, port: foreignPort,
    });
    assert.equal(result.running, true);
    assert.ok(result.port > foreignPort, "an occupied preferred port must move to a nearby one");
    const info = readJSON(join(dir, ".ir-bridge-info.json"));
    bridgePid = Number(info?.pid) || 0;
    assert.ok(bridgePid > 0);
    assert.equal(info.url, "http://127.0.0.1:" + result.port);
    console.log("bridge 403: host startup moves past an occupied preferred port");
  } finally {
    kill(bridgePid || Number(readJSON(join(dir, ".ir-bridge-info.json"))?.pid) || 0);
    if (foreign) await new Promise((resolve) => foreign.close(resolve));
    await sleep(200);
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("bridge 403 recovery ok");
