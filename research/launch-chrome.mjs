// 用 Node 启动临时配置的 Chromium 做本地页面交互验收（不访问网络、不使用用户登录态）。
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import path from "node:path";

const chrome = process.argv[2];
const args = [
  "--headless=new", "--no-sandbox", "--disable-gpu",
  "--allow-file-access-from-files", "--disable-extensions", "--disable-dev-shm-usage",
  "--remote-debugging-port=9223",
  "--user-data-dir=" + path.join(import.meta.dirname, "chrome-ui-profile"),
  "about:blank",
];
const log = createWriteStream("research/chrome-ui.log", { flags: "w" });
const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(log); child.stderr.pipe(log);
child.on("exit", (code, signal) => { log.write("\n[chrome exited] code=" + code + " signal=" + signal + "\n"); });
setTimeout(() => { log.write("[launcher checked; chrome should be reachable on port 9223]\n"); }, 15000).unref();
