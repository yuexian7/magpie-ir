// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const out = execSync('printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill', { encoding: "utf8" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = `## IR 0.7.2

### 修复
- **指纹测试跑到一半就没了（499 the agent canceled the request）**：magpie 的插件宿主是所有插件共用的一个进程，任何一次 options.set 都会重启它，正在飞的请求跟着断掉。指纹请求改为一律流式（stream: true + timeout: false，自己管 90 秒计时），不再被 Bun 的 socket 空闲超时掐断；流式也更容易发现上游报错，半截的回答不会当成结果。
- **进度一直停在 0 / 3**：现在按请求显示「第 N / M 轮 · 本轮 a / 3 已返回 · 累计 x / y 个请求」，宿主每落一条样本就写一次。
- **取消半天没反应**：取消有终局（8 秒上限），宿主没回音也会放开按钮并说明情况，不会永远停在「正在取消…」。
- **参考库一直显示「更新中」**：更新同样可续跑，连续 4 次被宿主重启打断才停下来报错。
- **设置页日志路径把标签挤成单字列**：标签保底 12ch，值最多 55% 并省略，完整路径挂在 title 上。
- **两个上游开关一起开、一起关**：「上游回复（content）异常时跳过」与「上游错误（message）处理」各写各的开关；老配置在第一次打开设置页时补成显式的 messageGuard。

### 新增
- **可续跑**：运行状态写在 .ir-fp-run.json，每拿到一条样本就落一次盘；只有终局（完成 / 取消 / 失败）才把 token 记成已处理，宿主被杀后新宿主只补没拿到的那几条，不重发已经拿到的。
- 运行中有 3 秒心跳；页面发现宿主 15 秒没动静就写 irResumeAt 把它叫起来接着跑，连续 6 次没人应答才给出明确结论。
- 新增 lib/fp-run.mjs 与 test-v072-resume.mjs（56 项，全离线）。

### 升级
magpie 的 autoUpdate 读 releases/latest；本版本打 v0.7.2 标签，开着自动更新会直接跟上。`;

const res = await fetch("https://api.github.com/repos/yuexian7/magpie-ir/releases", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + cred.password,
    Accept: "application/vnd.github+json",
    "User-Agent": "magpie-ir-release",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ tag_name: "v0.7.2", name: "IR 0.7.2", body: notes, draft: false, prerelease: false }),
});
const data = await res.json();
if (!res.ok) { console.error("建 Release 失败:", res.status, data.message || JSON.stringify(data).slice(0, 200)); process.exit(1); }
console.log("Release 已创建:", data.html_url);
