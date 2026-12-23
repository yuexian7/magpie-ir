// Detached companion owns only loopback nonces. Never starts a replacement GUI.
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeService } from './lib/bridge-service.mjs';
import { createBridgeRuntime } from './lib/bridge-runtime.mjs';

// 这是个常驻进程，控制台是断开的（宿主用 detached + stdio:ignore 拉起它），
// 所以它一旦崩掉就什么线索都不留——「为什么总是连接异常」之前只能靠猜。
// 所有致命错误和启动结果都追加到 .ir-bridge.log，事后能看死因。
const pluginDir = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = join(pluginDir, '.ir-bridge.log');
const LOG_LIMIT = 512 * 1024;

function note(line) {
  try {
    // 常驻进程不能把用户磁盘写满：超过上限就把旧内容截掉。
    try { if (statSync(LOG_FILE).size > LOG_LIMIT) writeFileSync(LOG_FILE, ''); } catch {}
    appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + line + '\n');
  } catch {}
}

const version = process.env.IR_BRIDGE_VERSION || '0.9.3';
const arg = process.argv.find((a) => a.startsWith('--port='));
const port = arg ? Number(arg.slice(7)) : 34679;
const magpieUrl = process.env.IR_BRIDGE_MAGPIE || 'http://127.0.0.1:3425';

// 常驻进程绝不能因为一个坏请求就整条死掉。Node 默认在 unhandledRejection 时
// 退出进程：客户端在代理途中关掉 socket、上游中断、写一个已销毁的响应，
// 任何一个都能让整个桥接服务消失，用户看到的就是「又断连了」。
// 这里改成记一笔然后继续跑——服务活着比「干净地死掉」有用得多。
process.on('unhandledRejection', (reason) => {
  note('unhandledRejection ' + String(reason?.stack || reason).slice(0, 1200));
});
process.on('uncaughtException', (err) => {
  note('uncaughtException ' + String(err?.stack || err).slice(0, 1200));
});

const runtime = createBridgeRuntime(pluginDir);
const service = createBridgeService({ pluginDir, version, port, magpieUrl, ...runtime });

try {
  await service.start();
} catch (err) {
  // 最常见的原因是端口还被上一个正在退出的进程占着（宿主重启、守护拉起撞车）。
  // 这里不自己死循环重试：守护进程每几秒会再拉起一次，比在这个进程里
  // 反复重建 server 更安全。留下的这一行就是死因。
  note('start failed on port ' + port + ': ' + String(err?.code || err?.message || err).slice(0, 400));
  process.exit(2);
}
note('listening on ' + service.port + ' version ' + version + ' pid ' + process.pid);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  note('stopping pid ' + process.pid);
  try { await service.stop(); } catch {}
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);