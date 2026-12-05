// 离线预览：复制 page/ 与现有数据，按需伪造一个指纹任务。
// 用法：node research/make-fp-preview.mjs [running|idle] [tab] [outDir]
//   running  指纹页显示「测试中… / 取消测试」与进度
//   idle     指纹页显示已完成状态
// jobs.js 由页面在 boot 时注入，它读到什么就显示什么，所以任务直接写进 jobs.js。
import fs from "node:fs";
const mode = process.argv[2] || "running";
const tab = process.argv[3] || "fingerprint";
const out = process.argv[4] || "research/ui-preview-" + tab + (mode === "running" ? "-running" : "");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync("page")) if (fs.statSync("page/" + f).isFile()) fs.copyFileSync("page/" + f, out + "/" + f);
const jobs = {
  fingerprint: mode === "running"
    ? { phase: "running", token: 1, round: 1, total: 2, stage: "round", bankAt: "2026-12-03T19:16:16.149Z" }
    : { phase: "done", token: 1, decision: "scored", prediction: "qwen3.8-27b" },
};
fs.writeFileSync(out + "/jobs.js", "window.__IR_JOBS__ = " + JSON.stringify(jobs) + ";\n");
let html = fs.readFileSync(out + "/index.html", "utf8");
html = html.replace("</head>", '<scr' + 'ipt>window.__IR_TAB__="' + tab + '";</scr' + 'ipt></head>');
fs.writeFileSync(out + "/index.html", html);
const s = fs.readFileSync(out + "/data.js", "utf8");
const d = JSON.parse(s.slice(s.indexOf("=") + 1).trim().slice(0, -1));
d.fpBank = { builtAt: "2026-12-03T19:16:16.149Z", at: Date.now() };
fs.writeFileSync(out + "/data.js", "window.__IR_DATA__ = " + JSON.stringify(d) + ";\n");
console.log("preview ready:", out, mode, tab);
