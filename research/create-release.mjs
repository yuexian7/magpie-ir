// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.7.6";
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = [
  "## IR " + VERSION,
  "",
  "### 修复",
  "- **压缩模型现在真的能在全部模型里选**：不再把模型写进每个路由组的 compact 规则（那样只能选组内成员）。插件保存一个专用压缩模型组，成员就是勾选的模型，遇到压缩请求时在整组里按续航从多到少尝试。",
  "- **优先级按你的要求排**：原路由组自己设了压缩规则 → magpie/第三方的规则优先；否则用插件勾选的模型；两边都没有 → 保持 magpie 原本的模型。",
  "- **勾选结果会保存**：重新打开插件页会从本机状态读回，不会刷新一次就全部取消。只有勾选或开关发生变化时才出现「保存」。",
  "- **不再预勾选路由组规则**：0.7.5 的「每次加载从各组 compact 规则反推勾选」已移除；旧版写进各组的插件规则会在第一次保存时识别并撤掉，其它组自己的规则不动。",
  "- **只接管真正的压缩请求**：系统提示词、最后一条用户消息的压缩指令、Codex 的 compaction_trigger、/responses/compact；普通对话里提到这些词不会改道。",
  "",
  "### 实现",
  "- 新增 lib/compact-route.mjs：按 magpie 的 compacting.go 逻辑识别压缩，跳过已有组级压缩规则的组，并还原回复里的模型名。",
  "- routing.mjs 的 onRequest 只在需要时把 body.model 改到插件压缩组；IRCompact 策略按免费/剩余续航排序，免费模型视为最耐久。",
  "- 保存时只维护插件自己的组（默认 id ir-compress，名字「IR 压缩模型」），写 providers.json 前备份；关闭开关则删除该组并停止接管。",
  "- 兼容旧状态里的 provider|account|model 键，页面统一显示 provider/apiId，同一模型多账号只列一次。",
  "",
  "### 验证",
  "- 新增 test-v076-compact.mjs：压缩识别、组级规则让路、普通请求不改、回复模型还原、专用组创建/迁移、续航排序。",
  "- test-v075-ui.mjs 改为验证保存清单、开关/勾选草稿和「有变化才显示保存」。",
  "- 全量离线测试 test-*.mjs 通过。",
  "",
  "### 升级",
  "magpie 的 autoUpdate 读 releases/latest；本版本打 v" + VERSION + " 标签，开着自动更新会直接跟上。",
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
