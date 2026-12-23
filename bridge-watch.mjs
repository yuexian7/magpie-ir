// 桥接守护进程的入口。宿主（或登录时的计划任务）拉起它之后就不管了：
// 它自己每 3 秒探一次桥接服务，服务没了就重新拉起，跟 magpie 在不在无关。
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWatchdog, BRIDGE_LOG } from './lib/bridge-watchdog.mjs';

const pluginDir = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = join(pluginDir, BRIDGE_LOG);
const version = process.env.IR_BRIDGE_VERSION || '';
const magpieUrl = process.env.IR_BRIDGE_MAGPIE || 'http://127.0.0.1:3425';
const port = Number(process.env.IR_BRIDGE_PORT) || undefined;

function log(line) {
  try {
    try { if (statSync(LOG_FILE).size > 512 * 1024) writeFileSync(LOG_FILE, ''); } catch {}
    appendFileSync(LOG_FILE, new Date().toISOString() + ' [watchdog] ' + line + '\n');
  } catch {}
}

// 守护进程一崩，桥接就没人管了，所以这里也要兜住所有意外。
process.on('unhandledRejection', (reason) => log('unhandledRejection ' + String(reason?.stack || reason).slice(0, 800)));
process.on('uncaughtException', (err) => log('uncaughtException ' + String(err?.stack || err).slice(0, 800)));

const result = await runWatchdog({ pluginDir, version, magpieUrl, port, log });
log('watchdog exited: ' + JSON.stringify(result));
