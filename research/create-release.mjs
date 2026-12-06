// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.7.3";
// 直接走 stdin，不依赖 shell 的 printf（Windows 的 cmd.exe 没有这个命令）。
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = `## IR ${VERSION}

### 修复
- **指纹测试每次都重新请求参考库**：普通测试现在只读本地缓存，即使缓存超过 24 小时也不联网；只有点「更新参考库」才下载。同一份缓存会复用已解析的 detector，开始测试不再重新解析 6.7 MB 数据。
- **点测试 / 取消半天没反应**：按钮先进入运行态并启动轮询，再等待配置保存；取消监听覆盖动态加载与参考库准备阶段，准备期取消实测 0 个探测请求，且迟到结果不会改写终局。
- **宿主重启打断指纹测试**：区分「用户取消」与「options.set 重启」。重启时释放心跳所有权，新宿主立即续跑，只补没拿到的样本；旧宿主的迟到写入被版本纪元拦截。
- **预览路由顺序空组显示「无模型」**：现在明确显示「0 个模型」。
- **预览里已知模型被标成「未知模型」**：保留路由组原始模型 ID，不再被行内匹配结果覆盖。
- **续航估算标识不一致**：「样本不足」、每单位 Token 与近似值选择框统一按是否可计算判断；移除「可能过时」。
- **有估算却看不到样本消耗 Token / 额度**：补齐供应商与模型的消耗 Token、消耗额度；额度没有实测值时按换算率反推并标注。
- **按量付费切套餐后近似值选择框不出现**：计费方式变化会同步重画供应商行的近似值单元，无需刷新。
- **Qoder 供应商显示成 qoder-cn-plugin / qoder-plugin**：两个旧 ID 统一显示为 QwenWork；保留原配置 ID，并从额度与用量反推真实账号，样本不再丢。
- **能力库匹配过严**：按「ID 精确 → 容忍供应商前缀 / 尾部 free → 名称精确 → 名称宽松」匹配；版本数字与 preview / max / pro 等后缀严格保留，歧义时不乱配。
- **上下文压缩模型速度不对**：直接读取 magpie 已计算的平均首字延迟；半宽卡片改为两排，第一排供应商与模型名称，第二排剩余额度、续航与速度。
- **图片重复发送多此一举**：只移除同一 magpie session 后续请求中重复附带的内联图片，新图始终保留；不更换识图模型、不把图片转成文字，识图与结果附接仍由 magpie 负责。失败响应不会提交去重记录。

### 新增
- **操作日志**：单文件最多 1 MiB，记录用户操作、变化键与任务状态转换及时间；超限自动删除最早完整行，最新操作始终保留；不记录正文、图片或密钥。
- 请求钩子 hooks.mjs 与 lib/image-dedupe.mjs，支持 Chat / Responses / Anthropic / Gemini 内联图片。
- 版本升级会自动重建 routing.mjs 与页面数据，避免旧产物被 boot 缓存继续沿用。
- 新增 test-v073-* 回归：参考库缓存、生命周期与取消、模型库匹配、供应商宿主、图片去重、UI。

### 升级
magpie 的 autoUpdate 读 releases/latest；本版本打 v${VERSION} 标签，开着自动更新会直接跟上。`;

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
