// 用 Node 直接起 chrome --dump-dom（绕过 shell 对带空格路径的处理）
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const url = process.argv[2] || "file:///D:/WorkSpace/magpie%E6%8F%92%E4%BB%B6/IR/research/preview/page-groups-current.html";
const out = process.argv[3] || "research/preview/_dump-groups.html";
const args = [
  "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--user-data-dir=research/chrome-profileB", "--timeout=8000",
  "--dump-dom", url,
];
const child = spawn(CHROME, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
const ws = createWriteStream(out);
child.stdout.pipe(ws);
const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
child.on("exit", (code) => { clearTimeout(timer); ws.end(); console.log("chrome exit", code); });