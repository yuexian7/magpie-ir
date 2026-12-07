// 用 git 里已存的 GitHub 凭据建 Release（不打印任何密钥）。
import { execSync } from "node:child_process";

const VERSION = "0.7.4";
// 直接走 stdin，不依赖 shell 的 printf（Windows 的 cmd.exe 没有这个命令）。
const out = execSync("git credential fill", { encoding: "utf8", input: "protocol=https\nhost=github.com\n\n" });
const cred = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
if (!cred.password) { console.error("没有可用的 GitHub 凭据"); process.exit(1); }

const notes = `## IR ${VERSION}

### 修复
- **预览路由顺序只有第一个组有模型**：成员解析改为按 magpie 语义处理 match（glob / re: / free:），placed 只负责顺序；select 组现在显示全部 46 个模型，其余组不再全是 0。预览顺序只在点开某个组时临时计算，计算前显示转圈，不再提前算一份会过期的结果。
- **选了近似值后选择框消失**：没有样本时选择框常驻，已选值直接显示且仍可点击修改；只要这次刷新读到任意样本估算数据（measured / shared / cached / inferred），就不再显示或采用手动近似值。
- **上下文压缩列表显示错了速度**：改为显示真实解码速度 token/s（输出 token ÷（总耗时 − 首字耗时）），按从快到慢排序；没有速度样本的模型显示「速度 —」。
- **指纹测试取消不掉 / 卡在路由中后失败**：点取消立即丢弃本地运行态并恢复测试前界面，不再等宿主回音；取消 token 同步写入 options，旧结果由 abandoned 机制忽略。请求按官方 Chat Completions 发送，模型名优先使用 apiId；单次请求超时提高到 180 秒，超时或 length 截断且数字不足一半时自动重试，不再把半截答案当成功样本。
- **批量编辑只补了路由方式**：补齐会话保持（含 off / strict）、上下文窗口、模型列表显示、隐藏、推理档位、匹配规则、说明、家族、推理强度、分类器/追加/分类提示、首选/复核模型、承接压缩、不接压缩、图片分类、首字等待、耐心、压缩阈值、停用/快速/极速成员、停用组、脱敏、模板，以及规则/权重/档位映射三个 JSON 字段；常用项与「更多设置」分区，JSON 不合法时不写盘，写前备份 providers.json。
- **路由组模型数读取错误**：批量面板与预览统一使用解析后的真实成员数，不再数 placed。

### 验证
- 全部 test-*.mjs 通过；新增 match 解析、tps、全部批量字段、取消立即恢复、懒加载转圈的回归断言。
- 实测 trustoken/deepseek-flash 5.7 秒返回，monkeycode-basic/deepseek-flash 内部 id 与 apiId 均可连通；慢请求主要耗时在 magpie 路由与上游。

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
