// 一次性发布脚本：取本机 Git 凭据 → 建仓库 → 打 topics → 推送 → 读回核对。
// 不打印 token；不改全局 git 配置；push 走 GCM 已存凭据（非交互）。
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const OWNER = "yuexian7";
const REPO = "magpie-ir";
const DIR = process.cwd();

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: DIR, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...opts }).trim();
}

// 1) 从 GCM 取凭据（只在本进程内存里用）
const credRaw = execFileSync("sh", ["-c", 'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill'], { encoding: "utf8" });
const cred = Object.fromEntries(
  credRaw.split("\n").map((l) => l.split("=")).filter((kv) => kv.length === 2 && kv[0]),
);
const token = cred.password;
if (!token) throw new Error("没有取到 GitHub 凭据");

async function api(path, method = "GET", body) {
  const res = await fetch("https://api.github.com" + path, {
    method,
    headers: {
      authorization: "token " + token,
      accept: "application/vnd.github+json",
      "user-agent": "ir-publish",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// 2) 仓库存在就复用，不存在就建（公开）
let created = false;
const probe = await api(`/repos/${OWNER}/${REPO}`);
if (probe.status === 404) {
  const r = await api("/user/repos", "POST", {
    name: REPO,
    description: "IR：magpie 的额度续航估算、智能路由与模型指纹插件（页面插件，装好后在 magpie 侧边栏打开）。",
    homepage: "",
    private: false,
    has_issues: true,
    has_wiki: false,
    has_projects: false,
  });
  if (r.status >= 300) throw new Error("建仓库失败 " + r.status + " " + r.text.slice(0, 200));
  created = true;
} else if (probe.status >= 300) {
  throw new Error("查询仓库失败 " + probe.status + " " + probe.text.slice(0, 200));
}

// 3) topics：magpie 插件标签
const topics = ["magpie", "magpie-plugin", "magpie-page", "routing", "quota", "fingerprint", "ir"];
const t = await api(`/repos/${OWNER}/${REPO}/topics`, "PUT", { names: topics });
if (t.status >= 300) console.log("topics 失败", t.status, t.text.slice(0, 160));
else console.log("topics:", (t.json?.names || []).join(", "));

// 4) 推送
const remoteUrl = `https://github.com/${OWNER}/${REPO}.git`;
const remotes = run("git", ["remote"]);
if (!remotes.split("\n").includes("origin")) run("git", ["remote", "add", "origin", remoteUrl]);
else run("git", ["remote", "set-url", "origin", remoteUrl]);
run("git", ["branch", "-M", "main"]);
const push = execFileSync("git", ["push", "-u", "origin", "main"], { cwd: DIR, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
console.log("push:", push.split("\n").filter(Boolean).slice(-2).join(" | "));

// 5) 读回核对
const after = await api(`/repos/${OWNER}/${REPO}`);
const d = after.json || {};
console.log(JSON.stringify({
  created,
  full_name: d.full_name,
  private: d.private,
  html_url: d.html_url,
  default_branch: d.default_branch,
  description: d.description,
  topics: d.topics,
}, null, 1));
