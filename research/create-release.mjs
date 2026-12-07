// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.7.5";
// 直接走 stdin，不依赖 shell 的 printf（Windows 的 cmd.exe 没有这个命令）。
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = [
  "## IR " + VERSION,
  "",
  "### 修复",
  "- **勾选压缩模型后设置页跳回顶部**：勾选只更新本地选择与计数，不再整页重画，也不会再因为勾选而写 options 重启 magpie 宿主；其它需要重画设置页的操作会保留滚动位置。",
  "- **压缩规则按钮旁不再罗列模型名**：改为「已勾选 N 个模型 · 写入时按续航从多到少添加」，右侧按钮不再被挤到换行。",
  "- **自动勾选 magpie 现有压缩规则**：每次打开插件页面都会读取各路由组已有的 compact 规则，把其中的模型换算成当前可用条目并预勾选；已停用的模型自动剪掉。写入时按续航从多到少排序，同一模型只写一次。",
  "- **指纹测试不再测到别的模型**：发题前先向 magpie 核对账号目录，确认所选账号确实能请求该模型并取得账号 pin；请求带 pin 后只走这一个账号，不路由、不切换。明确选中的账号不可用时会报错并列出可用账号，绝不偷偷换号。响应里的模型与请求不一致（包括被改到另一个供应商）会立即停止整轮，不重试、不写入指纹。",
  "- **指纹测试挂起 / 反复取消**：运行文件保存账号 pin，宿主重启后沿用；同一进程里的新宿主立即接手，不再空等 12 秒。半截答案的判定阈值与参考库对齐，截断的回答不会被当成成功样本。",
  "- **指纹测试时弹出无关的压缩提示**：页面加载时先把已结束的旧任务标记为已读，不再补弹上一次的压缩规则 / 模型库提示；后台任务运行时也不会反复重画设置页。",
  "",
  "### 改进",
  "- 所有页面只显示已启用的供应商与已启用的大语言模型：纯用量供应商、决策 / 图像 / 视频 / 音频模型不显示也不参与任何计算。在 magpie 里停用供应商或模型后，页面会在几秒内自动更新。",
  "- 多账号供应商现在可以在指纹页选择具体账号；名称相同的供应商会在名称后附加 id 以便区分。",
  "- 取消监视改为先比较文件状态再决定是否解析配置，减少指纹运行期间的磁盘与 CPU 开销。",
  "",
  "### 验证",
  "- 全部 test-v05-*、test-v07*、test-v075-* 通过；新增 UI 行为与指纹（preflight、pin、reroute、同进程接手）回归。",
  "- 用真实 magpie 账号目录只读核对：账号与 pin 解析正确，错误账号 / 不存在的模型都会给出明确错误。",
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
