// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.8.0";
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = [
  "## IR " + VERSION,
  "",
  "### 路由与计费",
  "- 同价 / 同能力 / 同速度 / 同耐用时按最快过期或重置继续排，免费与没有到期时间的模型放在最后；规则 1 新增「免费+免费套餐」「免费套餐+订阅套餐」。",
  "- 规则 3 的四条过期 / 重置过滤现在包括免费模型，标签明确写「（包括免费）」。",
  "- 无价先按倍率、再稳定随机；无能力先按模型库发布日期、再稳定随机；其它价格 / 能力规则会过滤掉缺指标的模型，每个账户至少保留一个模型。",
  "- 按量付费不再固定 1 额度 = 1 token：和套餐一样先实测 / 共享样本，再倍率折算 / 上次估算，最后才用近似值。只有额度单位本身是 token 时才固定 1:1。",
  "- 每次刷新从全部额度事件里取最快过期或重置；手动改计费方式只显示金色，不再加「手动」字样。",
  "",
  "### 额度方向与续航",
  "- 「适用额度」支持总额度窗口选择、200/200 等额模糊比例识别；「额度反算修正」放在「恢复默认」上方，可一键交换剩额与已用并随配置保存。",
  "- 手动选择与自动选择同一份额度时按钮仍显示蓝色，不再误标成手动。适用额度选择框文字居中，选择框宽度自适应且选项单行不换行。",
  "- 续航表把「1 额度约耗 token」移动到最快过期右侧，并新增可编辑「能力指数」列：0–100 手填成绩按模型库依赖比例自动同步，设置页有公式说明。",
  "- 路由顺序预览缩窄路由组栏，模型数移到组名右侧，右侧列在默认 magpie 窗口里完整显示。",
  "",
  "### 配置与实时目录",
  "- 关闭供应商 / 账户只停止读取实时更新，不再删除本地配置；同一供应商 + 账户恢复后复用手动额度、计费方式、近似值与历史样本。",
  "- 供应商目录签名变化会触发重新读取；providerSig 与 quotaSig 同时进入启动跳过判断，避免拿旧快照冒充实时目录。",
  "",
  "### 指纹测试",
  "- 并发 1–3 的有界工作池：不足 3 个并发时排队，样本逐条更新状态与完成数。",
  "- 网络错误、超时和 408/409/425/429/500/502/503/504 自动退避重试一次；401 / 400 等硬拒绝不重试。取消立即收敛所有样本，晚到的成功不再写回；准备阶段取消显示为已取消而不是失败。",
  "- 参考库旁边显示模型总数，进度显示第几条样本及第几次尝试。",
  "",
  "### 图片与上游异常",
  "- 设置页「图片重复发送」拆成两个独立开关：JPEG 标准化 + 重复图片处理。先标准化，再按真实字节去重；两个都关时请求体零改动。",
  "- 新增「重发时自动换模型」：agent 把同一条请求原样重发时，中间件直接把它改到同路由组没报错的模型；普通新消息不改写，组内全部报过错就交回 magpie。协议本身仍不能在已结束的请求里改道，设置页写清楚了边界。",
  "",
  "### 验证",
  "- 新增 lib/ability.mjs、lib/image-normalize.mjs、lib/upstream-retry.mjs 及对应回归；重发改道通过真实宿主生成的 routing.mjs 验证。",
  "- 全量 test-*.mjs 通过（90+ 文件 / 用例组），node --check 通过。",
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
