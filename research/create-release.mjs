// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const out = execSync('printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill', { encoding: "utf8" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = `## IR 0.7.1

### 新增
- **插件图标**：magpie 的插件列表 / 供应商卡片现在显示 IR 的路由标记图标。图标以 base64 data URI 内嵌在 package.json 的 magpie.icon 里，离线可用，不依赖 GitHub raw。
- 页面顶栏的「IR」文字换成内联的同款路由标记（跟随主题强调色），并新增 favicon。

### 修复
- **压缩规则「取消不掉」**：
  - 宿主 boot 先处理待办任务（写/撤压缩规则、识别图片）再判断缓存新鲜，options.set 之后新起的宿主不会漏掉取消动作。
  - 签名表丢失（宿主重启、状态被清理）时退回按插件上次写过的模型清单识别自己写的规则；一条都找不到时明确提示「没有可撤的了」，任务正常结束，不再像是一直在取消。
- **任务结果不再丢失**：页面把点出来的动作先记成本地「进行中」，宿主补上结果才结束；超过 25 秒没回话就提示「宿主没有回应这次操作，可能刚重启过」，按钮恢复可点；旧 token 的迟到结果不再弹提示。
- **深色模式下设置页开关看不清**：关态轨道/圆点重新加对比（掺前景色 + 描边 + 内阴影），并补 hover / focus 描边。
- 压缩板块的按钮和确认框按开关方向显示「写入路由组压缩规则」或「撤掉插件写过的压缩规则」。

### 升级
magpie 的 autoUpdate 读 releases/latest；本版本打 v0.7.1 标签，开着自动更新会直接跟上。`;

const res = await fetch("https://api.github.com/repos/yuexian7/magpie-ir/releases", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + cred.password,
    Accept: "application/vnd.github+json",
    "User-Agent": "magpie-ir-release",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ tag_name: "v0.7.1", name: "IR 0.7.1", body: notes, draft: false, prerelease: false }),
});
const data = await res.json();
if (!res.ok) { console.error("建 Release 失败:", res.status, data.message || JSON.stringify(data).slice(0, 200)); process.exit(1); }
console.log("Release 已创建:", data.html_url);
