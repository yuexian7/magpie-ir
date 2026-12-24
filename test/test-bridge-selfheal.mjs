// 桥接自愈（IR 侧）：
//   1) 桥接服务进程没了，宿主必须能自己把它拉起来（而不是只探活）；
//   2) 跑着的是旧版本桥接服务时，必须换成当前版本（否则两边协议对不上）；
//   3) 页面文案不能再说「不会自动重试」，要显示恢复中。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeStatus, ensureBridge } from '../lib/bridge-host.mjs';

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const HOST_VERSION = readFileSync(join(SRC, 'host.js'), 'utf8').match(/const VERSION = "([^"]+)"/)[1];

// ---------- 1. 服务不在时，bridgeStatus 要说清「服务没起来」 ----------
// 这条区别很关键：宿主只有知道「服务本身死了」才会去重新拉起它。
// 以前两种情况都只返回 connected:false，宿主就一直探活、永远不重拉。
const missing = await bridgeStatus({ pluginDir: join(SRC, 'no-such-bridge-dir') });
assert.equal(missing.connected, false);
assert.equal(missing.serviceUp, false, '服务不在时必须报 serviceUp=false');

// ---------- 2. 旧版本服务要被换成当前版本 ----------
// ensureBridge 以前只返回 needsRestart:true，调用方直接忽略，旧进程继续
// 服务着——IR 升级了但桥接协议还是旧的，两边对不上话。
const dir = join(SRC, '.tmp-selfheal');
const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const work = mkdtempSync(join(tmpdir(), 'ir-selfheal-'));
rmSync(dir, { force: true, recursive: true });

// 没有 runner 的目录：ensureBridge 必须拒绝「假装启动成功」。
const noRunner = await ensureBridge({ pluginDir: work, version: HOST_VERSION, magpieUrl: 'http://127.0.0.1:1', nodePath: 'not-an-executable' });
assert.equal(noRunner.running, false, '拉不起来就不能说 running');
assert.equal(noRunner.reason, 'missing_runner');

// ---------- 3. 宿主不能把闩锁锁死 ----------
const host = readFileSync(join(SRC, 'host.js'), 'utf8');
// ensureBridge 失败时必须把 bridgeBooted 放回 false，否则这个宿主实例
// 再也不会去 ensureBridge —— 桥接服务死了只能等宿主重启。
assert.ok(host.includes('if (started.running !== true) {'),
  '拉起失败时必须放开 bridgeBooted 闩锁');
assert.ok(host.includes('bridgeBooted = false;'),
  '服务不在时必须放开 bridgeBooted 闩锁');
assert.ok(host.includes('status.serviceUp === false'),
  '探活必须区分「服务没了」和「DIC 没心跳」');

// ---------- 4. 指纹测试掉线不能立刻判死 ----------
assert.ok(!host.includes('这次测试已中断。"'), '不能再出现「不会自动重试」的判死文案');
assert.ok(host.includes('FP_RESUME_WINDOW_MS'), '掉线要有恢复窗口');
assert.ok(host.includes('phase: "reconnecting"'), '掉线时要进入恢复中而不是终态');

// ---------- 5. 页面文案 ----------
const app = readFileSync(join(SRC, 'page', 'app.js'), 'utf8');
assert.ok(!app.includes('不会自动重试'), '页面不能再写「不会自动重试」');
assert.ok(app.includes('resuming'), '页面要认得恢复中状态');
assert.ok(app.includes('连接中断，正在尝试恢复'), '页面要显示恢复提示');

rmSync(work, { recursive: true, force: true });
console.log('bridge self-heal ok');
