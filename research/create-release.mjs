// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.8.1";
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = [
  "## IR " + VERSION,
  "",
  "### 安全修复",
  "- 撤回 0.8.0 的按文本匹配自动改道实现。它没有可靠的会话隔离，且请求 runtime 池不共享恢复记录；现在即使旧选项开启也不修改请求。",
  "- 删除失效的自动换模型开关，并更正此前自动恢复已经完成的说明。上游错误检测与已有路由避让保留；当次重试和自动 agent hook 尚未实现。",
  "- 修复指纹账号临时停用后的选择恢复；切换测试模型、供应商或账号时取消旧测试。",
  "- JPEG 标准化控件不再受图片去重关闭后的父级禁用样式影响；更正未验证的 4:2:0 编码宣称。",
  "",
  "### 验证",
  "- 全量 test-*.mjs 回归、语法检查及 git diff --check 通过。",
  "- 新增重复文本跨会话不改写、账号选择恢复与控件独立性回归。",
  "",
  "### 未完成范围",
  "- 第 15 项自动恢复仍未闭环，不把客户端偶然重发当作自动恢复。",
].join("\n");

const res = await fetch("https://api.github.com/repos/yuexian7/magpie-ir/releases", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + cred.password,
    Accept: "application/vnd.github+json",
    "User-Agent": "magpie-ir-release",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ tag_name: "v" + VERSION, name: "IR " + VERSION, body: notes, draft: false, prerelease: false }),
});
const data = await res.json();
if (!res.ok) { console.error("建 Release 失败:", res.status, data.message || JSON.stringify(data).slice(0, 200)); process.exit(1); }
console.log("Release 已创建:", data.html_url);
