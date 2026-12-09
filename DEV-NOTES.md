# IR 插件开发笔记

> 这不是 README。这里记录用户每次提出的问题、要求、规则与每次开发迭代的实际改动，
> 避免后续开发遗漏。用户原话以引用块保留。

## 项目约定

- 删除文件或目录默认用 `trash <path>`（可恢复）；只有清理临时文件、构建产物且用户已确认时才用 `rm`。
- 脚本、内联脚本和间接调用也优先使用可恢复删除；不得静默退回 `rm`。
- 每次开发迭代都要更新本文件。
- 每次发版都要提交 Git、更新 `package.json` 与 `host.js` 的版本号，并通过 `research/create-release.mjs` 创建 GitHub Release（标签 `vX.Y.Z`）。
- 插件页面不能直接联网或读文件；页面数据、任务状态都由短命宿主写入静态文件。
- magpie 的插件宿主是共用 Bun 进程，任何 `options.set` 都可能重启宿主；长任务必须可续跑、可取消。

## 2026-12-07 用户反馈（0.7.4 修复目标）

1. > “预览路由顺序还是只有第一个路由组才有模型，其它都是0个模型。这个预览路由顺序不需要提前算的，点开预览路由顺序的路由组的时候你再去计算顺序就行了，因为实际路由顺序也不可能是一模一样的，可能剩余额度稍微动一点顺序就会变，所以临时算预览顺序就行，结果没出来前用转动的小圈圈展示。”
2. > “1额度约耗token为什么选择了近似值后选择框没了？请选择近似值，选择后就显示选择的近似值就行了，用户要改的依然可以点击修改啊。而且我说了如果有样本估算数据的话，就不需要显示和采用近似值了，即使之前选择过近似值。这个数据在每次刷新后都需要判断的，如果这次刷新读到足够的样本数据了能算出来就不需要采用近似值了。”
3. > “上下文压缩模型列表里，我让你显示的是速度，多少token/s，不是首字耗时。”
4. > “模型指纹取消测试还是取消不掉，我难以理解取消测试不就是直接499就行了吗？？？？取消后插件界面就可以恢复测试前的样子了啊。而且我明明模型能连通，不知道为什么每次发起测试都卡在路由中，然后失败了，你自己测试过吗？？为什么总是不成功？直接按API的请求方式就行了啊，magpie官方文档没有教你怎么请求吗？？？”
5. > “当前magpie路由组的批量编辑面板中，为什么你就只把路由方式的选项补充齐全？其它的设置项你就不补齐吗？你做事情聪明一点吧。而且这界面下面列的路由组模型数也只有第一个路由组有，其他全是0，你读取magpie的数据绝对有问题。”

## 根因与决策

### 1. 路由组模型数为 0

- 旧实现只把 `placed` / `members` 当成员清单；magpie 真实组的常用写法是
  `match` 规则（如 `select` 的 `["*"]`），`placed` 只是用户拖出来的顺序。
- 决策：新增共享的成员解析 `modelCatalog` + `resolveGroupIds`，
  按 magpie 语义解析 glob / `re:` / `free:`，点名成员在前、匹配成员按目录顺序在后，
  再用 `placed` 重排真实成员。
- 预览与批量编辑的模型数都改用解析后的数量，不再数 `placed`。

### 2. 近似值选择框消失 / 样本被覆盖

- 旧实现只要所有模型都能算出值就收起选择框；手选近似值后立刻满足，选择框消失。
- 决策：无样本时选择框常驻；已选近似值显示所选值并可继续点击修改。
  有任意样本估算数据（measured/shared/cached/inferred）时，选择框收起且 manual/默认近似值完全不生效；每次刷新重新判断。

### 3. 压缩模型速度

- 旧显示是首字耗时 ms；用户要的是 token/s。
- 决策：宿主从 usage 聚合输出 token 与解码窗口（总耗时 - 首字耗时）计算平均 t/s，
  写入 `modelInfo` / 路由数据；压缩列表按 token/s 从快到慢排列，没有速度样本排最后。

### 4. 指纹测试取消与失败

- 取消信号写进 options 后，magpie 会重启宿主；旧实现等宿主回音才恢复界面。
- 决策：点击取消立即丢弃本地运行态并恢复测试前界面，同时写取消选项；
  旧 token 的结果被 abandoned 机制忽略，新宿主负责收尾。
- 请求按官方 `POST /v1/chat/completions` + `Authorization: Bearer` 发送；
  模型请求名优先使用 `apiId`。
- 单条请求超时从 90 秒提高到 180 秒；半截答案（数字不足预期一半、超时/length）
  记为失败并重试，不再当成成功样本。
- 实测：`trustoken/deepseek-flash` 5.7s 返回 395/303 个数字；
  `monkeycode-basic/deepseek-flash` 内部 id 与 apiId 都能连通，但耗时 28–37s。
  失败多发生在慢模型/慢路由，不是请求格式错误。

### 5. 批量编辑设置项不全

- 旧只支持 routing/affinity/context/unlists/hidden/match/levels，affinity 缺 off/strict。
- 决策：补齐 magpie 组设置字段：note、family、effort、classifier、classifierMore、
  classifyPrompt、pick、review、sink、noSink、firstToken、patience、classifyImage、
  compact、off、fast、ultra、disabled、redact、template，以及 rules / weights /
  effortMaps 三个 JSON 结构字段。
  页面增加「更多设置」折叠区；宿主按类型校验并原子写入，写前备份。
- JSON 字段在页面先 `JSON.parse`，宿主再校验数组/对象类型；不合法直接报错，不写盘。

## 0.7.4 改动清单

- `lib/route-preview.mjs`：新增模型目录与 match 解析，支持 glob / `re:` / `free:`、别名归一化、嵌套组。
- `host.js`：`previewGroups` 带 rows 解析；`publicGroups` 输出 `modelCount` 与完整组设置；批量编辑字段扩展；
  usage 聚合 t/s；指纹 `modelApiId` 贯通。
- `page/app.js`：预览点开时才计算并显示转圈；近似值选择框常驻与样本优先；压缩列表显示 token/s；
  批量编辑补齐设置；取消指纹立即恢复界面。
- `page/app.css`：预览转圈、批量「更多设置」网格。
- `lib/fingerprint.mjs`：超时 180s；半截答案重试。
- `lib/fp-run.mjs`：运行文件保存 `modelApiId`。
- `DEV-NOTES.md`：新增并持续更新。

## 0.7.4 验证结果

- `node --check host.js / page/app.js / lib/*.mjs` 全部通过。
- `for f in test-*.mjs; do node "$f"; done` 全绿：基础、路由、额度、宿主、UI、v0.7.2 续跑、v0.7.3 生命周期/参考库/模型库/供应商宿主全部通过。
- `test-route-preview.mjs` 新增 match 解析回归：`select` 的 `["*"]` 解析出 46 个模型；`free:`、`re:`、`placed` 兜底、内部 id/apiId 归一化均通过。
- 真实 magpie 配置的只读核对：`select 46`、`easy 24`、`design 15`、`code 34`、`write 14`、`vision 46`；旧 `previewGroups` 仍是 `41/0/0/0/0/0`，证明根因是旧宿主还没重建数据。
- `test-v073-provider-host.mjs`：`match:["*"]` 组的 `modelCount > 0`，且与 `previewGroups` 数量一致；`tps=600` 写入 `modelInfo`。
- `test-v07-features.mjs`：批量编辑 30 个字段（含 3 个 JSON 结构）全部落盘并通过断言。
- 指纹实测：`trustoken/deepseek-flash` 5.7 秒返回 395 个数字；`monkeycode-basic/deepseek-flash` 内部 id 与 apiId 都连通（28–37 秒）。请求格式正确，失败来自慢路由/上游超时。
- 离线预览截图确认批量编辑「更多设置」折叠区与常用设置网格不再挤成三行。

## 0.7.6 压缩模型接管修正

用户指出 0.7.5 的方向错了：

1. > “上下文压缩这个还是不对，因为magpie的路由组的压缩规则只能限定在路由组内的模型，我希望压缩的模型可以在全部模型里选择。”
2. > “在插件的上下文压缩模型设置板块中，勾选的模型会在magpie识别到压缩时，插件自动按勾选模型续航最多的顺序去请求模型，此时勾选模型的优先级高于其它任何路由优先级。”
3. > “当然路由组内如果已经设置了压缩规则，那magpie的压缩规则优先级最高，没有就按插件设置的压缩模型的续航顺序来，都没设置就还是按magpie原本的机制走（我记得应该和智能体请求的模型一致）。”
4. > “所以插件界面这个板块你也调整下，不再是写入路由组压缩规则，而是改为保存按钮，勾选模型有变化显示保存按钮，保存后每次压缩请求就会从勾选模型中计算路由顺序，并按顺序去执行压缩。”
5. > “每次加载插件界面时要从本地读取勾选的模型清单，不要重新加载插件界面后就全部取消勾选了。”

### 为什么不能用组内 compact 规则

- magpie 的 `compact` 规则是**路由组内**的：`use`/`more` 只能引用该组成员，无法跨所有模型挑续航最高的。
- 0.7.5 给每个没有规则的路由组各写一条规则，等于把选择锁死在每个组自己的成员里，和「全部模型里选」相冲突。
- 0.7.6 改为：插件维护一个专用路由组，成员来自用户勾选的全部模型；中间件只在压缩请求上把 `body.model` 改到该组。

### 请求链路

- magpie 给 DSH 的 `DshCompactModel` 是 magpie 自己的显式覆盖，发生在中间件之后；它非空时仍优先，插件不会改它。

- `routing.mjs` 是 magpie 的网关中间件，新增 `onRequest(body, ctx)`；magpie 在选路前调用，允许返回改写后的 body（不是 `hooks.mjs` 的异步 hook，后者改模型会被回滚）。
- `lib/compact-route.mjs` 复刻 magpie `compacting.go` 的识别：系统提示词前缀、最后一条用户消息的文本段、`compaction_trigger`、`/responses/compact`。只认 2048 字节内的开头，避免普通对话引用提示词时误改。
- 原请求是 `group/<id>` 且该组有 `compact:true` 规则 → 不接管；是插件自己的压缩组 → 不接管；其它情况才改到 `group/ir-compress`。
- `onEvent` 只在本请求确实被改道时把 `ev.message.model` 还原成 agent 原请求的模型，其它事件仍走原来的上游异常检测。
- 压缩组路由到 `magpie-intelligent-routing/IRCompact`：只按续航排序，免费/不限量优先，有限额度按 `totalTokens`（没有则 `left`）从多到少；上游异常仍由 `order()` 的避让表压到最后。这个策略必须可枚举，否则 magpie 不会注册它。

### 保存与迁移

- 宿主状态新增 `compressOn` / `compressGroup`；`compressModels` 统一为 `provider/apiId`。页面首次加载从 `data.compressSaved` 读回，之后只在没有未保存改动时跟随宿主。
- 页面勾选/开关只改本地草稿；`compressDirty()` 比较保存值，有变化才显示「保存」。保存走原来的 `irCompressRule` 动作，但语义改为维护插件组。
- 保存时只写插件自己的组：`members`/`placed` 为勾选模型，`match: []`，`routing` 指向 `IRCompact`，`note: ir-compress-managed`。关闭时删除该组。
- 迁移：只删除状态里记录过签名的旧 IR 规则；签名丢失时按上次写入的模型集合识别；用户/第三方组规则不动。删完旧规则后写组，避免 magpie 组级规则继续抢先。
- 页面不再从路由组规则预勾选，也不再往所有组写规则；旧版的「写入/撤掉路由组压缩规则」文案全部移除。

### 验证

- `test-v076-compact.mjs`：真实启动宿主，验证专用组创建、旧规则删除、用户规则保留、生成中间件对组级规则让路、普通请求不改、回复模型还原；并验证免费/大续航排序。
- `test-v075-ui.mjs`：执行页面真实函数，验证多账号合并、保存值加载、开关/勾选 dirty、保存按钮只在改动时出现。
- 全量离线测试：`test-*.mjs` 全绿。

## 2026-12-07 用户反馈（0.7.5 修复目标）

> 压缩模型部分已被 0.7.6 取代：不再从组规则预勾选，也不再给路由组写 compact 规则。

1. > “上下文压缩设置的模型列表里面为什么每次选择一个模型后就跳到顶部？修复掉”
2. > “压缩规则按钮旁边只显示已勾选模型数量，不要列模型名。”
3. > “每次加载插件页面都读取 magpie 各路由组现有压缩规则并预勾选；提示写入时按续航从多到少添加。”
4. > “所有标签页只显示已启用供应商与已启用 LLM 模型，纯用量供应商、决策 / 图像 / 视频模型不显示也不参与计算。”
5. > “指纹测试时不要出现『写入路由组上下文压缩规则』之类的无关提示。”
6. > “重做指纹测试：不能悄悄测到别的模型 / 供应商，不能长时间挂起或在宿主重启时反复取消。”
7. > “审查并优化插件对 magpie 与主机性能的影响。”
8. > “README 面向用户重写，技术细节放开发笔记；完成后推送 GitHub 并发布。”

## 0.7.5 根因与决策

### 1. 勾选压缩模型跳回顶部

- 根因：压缩勾选的 change 事件直接调用 renderSettings()，整块替换设置页 DOM，
  新容器的 scrollTop 自然是 0；同时它还调用 touchConfig() → options.set，
  这会重启 magpie 插件宿主（正在跑的指纹测试会被打断一次）。
- 决策：勾选只改 state.compressModels + localStorage，并原地更新 #compressSummary；
  不重画、不写 options。compressModels 只在点「写入」时随 irCompressRule 一起提交。
- renderSettings 仍保留滚动位置（开关类操作需要整块重画），但下一帧只在新位置
  确实是 0 时补写，不会把用户刚滚到的新位置拽回去。

### 2. 操作行只显示数量

- 删除 compressOrder（把所有已勾选模型名拼成一长串），改为
  「已勾选 N 个模型 · 写入时按续航从多到少添加」，按钮不再被挤到换行。

### 3. 从 magpie 现有 compact 规则预勾选

- 页面每次加载（applyData 成功后）执行一次 prefillCompressFromRules()：
  遍历 currentGroups 的 rules，取 compact:true 的 use + more，
  去掉 magpie/ 前缀与 :high 之类推理后缀，按 providerId + 模型 id/apiId 换算成
  「供应商|账号|模型」勾选键；隐藏组与已停用模型跳过。
- 同时 pruneCompressModels() 把本地残留的、已不在当前目录的键剪掉，
  避免「显示勾选 5 个、实际只写 3 个」。写入时再按当前行过滤并按 model id 去重
  （多账号供应商的同一模型只写一次）。
- 预勾选只在每次页面加载做一次，之后完全以用户勾选为准。

### 4. 指纹测试钉死账号与模型

- 根因（实测日志）：旧实现请求不带账号 pin，opc/kimi-k3 被 magpie 路由到
  opencode-zen-free，随后只剩 499 取消；页面又没有账号可选。
- 决策：新增 preflightFingerprint()。发题前 GET
  /v1/magpie/accounts?provider=<id>&models=full，确认「这个账号确实能请求这个模型」
  并取 pin；请求头带 X-Magpie-Account: encodeURIComponent(pin)，按 magpie 文档
  带.pin 的请求只试这一个账号，不路由、不切换。
- 用户明确选了账号时绝不换号：账号不能请求该模型或已停用都直接报错并列出可用账号。
- 响应 model 与请求不一致（含供应商前缀不同，如 opencode-zen-free/kimi-k3）判 reroute：
  整轮立即停止、不重试、不把别的模型写进指纹；运行文件记 phase=error 并给出明确文案。
- 半截答案阈值与 lmfpd 对齐：max(80, ceil(expected × 0.55))，超时/length 截断不再算成功样本。
- pin 与账号写入 .ir-fp-run.json；宿主重启接手时沿用原 pin，不重新挑账号。
- claimRun 允许「同 pid、不同实例 id」的新宿主立即接手（magpie 所有插件宿主都在
  同一个进程里，旧实例销毁后新实例不该再等 12 秒 stale 窗口）；跨进程仍按 stale 等待。
- 指纹页为多账号供应商增加账号下拉；同名供应商（两个旧 QwenWork ID）在名称后附 id 区分。

### 5. 无关的「写入压缩规则」提示

- 根因：页面每次加载后的第一次 pollJobs 会把上一次已经结束的压缩 / 模型库任务
  当成「刚发生」并补弹提示；指纹测试跑动时设置页还会每 700ms 整块重画。
- 决策：新增 primeSeenNotices()，加载后先把已终止的旧任务标记为已读（仍在 running
  的不标记，等它真的结束再提示）；pollJobs 只在压缩 / 模型库任务变化时才重画设置页。

### 6. 只显示已启用供应商与 LLM 模型

- ensureProviderMetadata 与 buildRows 同时跳过 off / hidden / noModels 的供应商；
  合成元数据时沿用 nonLlmModel / decisionModel 过滤，决策、图像、视频、音频模型不进任何列表。
- 新增 providers.json / plugin-providers.json 的 8 秒 stat 监视：用户在 magpie 里停用
  供应商或模型后，页面最多几秒内自动消失，不必手动刷新整页。

### 7. 性能审查结论

- 已有：bootQuickSkip（缓存新鲜时不解析 400KB 模型库 / usage）、usage 增量索引、
  大 JSON 按 mtime+size 缓存、quotas.json 只 stat、指纹 SDK 与 6.7MB 参考库按需加载、
  参考库解析结果按文件签名复用（避免重复 parse）。
- 本次优化：指纹取消监视从「每 150ms 读并 parse 整份 plugins.json」改为先 stat，
  文件没变就不解析；providers 监视同样只 stat。
- 保持不变：CONFIG_POLL_MS 1s / QUOTA_POLL_MS 15s 都只 stat，未加任何周期性重算或联网。

## 0.7.5 改动清单

- page/app.js：压缩勾选原地更新、摘要只显示数量、compact 规则预勾选与失效键剪除、
  设置页滚动保留、旧任务提示销账、设置页按需重画、指纹账号选择与严格账号校验。
- lib/fingerprint.mjs：preflightFingerprint、pin 请求头、reroute 判定（含供应商前缀）、
  半截答案阈值、SSE usage 记录、无 pin 不发请求。
- lib/fp-run.mjs：运行文件保存 accountPin、reroute 立即停轮、同进程新宿主立即接手、
  心跳归零交接。
- host.js：发题前 preflight、沿用已保存 pin、取消监视按 stat 短路、providers 监视、
  noModels/hidden 过滤。
- lib/endurance.mjs：buildRows 跳过纯用量供应商。
- README.md：面向用户重写；技术细节移入本文件。
- 测试：新增 test-v075-ui.mjs、test-v075-fingerprint.mjs；
  更新 test-v072-resume.mjs、test-v073-lifecycle.mjs 的假网关（accounts + pin 断言）。

## 0.7.5 验证结果

- node --check：host.js / page/app.js / lib/fingerprint.mjs / lib/fp-run.mjs / lib/endurance.mjs 全通过。
- 回归全绿：test-v05-*（109/33/49/34/28/74）、test-v07-features 99、test-v072-resume 57、
  test-v073-fingerprint-cache 17、image-dedupe 14、lifecycle、model-library、provider-host、ui、
  test-v075-fingerprint、test-v075-ui。
- 真实账号目录只读核对：51 个有账号的供应商里，账号 id 与 /v1/magpie/accounts 的
  label/user/id 全部能对上（3 个供应商在 accounts 接口返回空，属 magpie 侧未登记，不影响其他供应商）。
- preflight 实测（只读，不发题）：zcode/GLM-5.4 自动选中 ZCode 并拿到 pin；
  trae-cn 指定 yuexian7 命中 Trae CN；错误账号返回「不能请求 …；可用账号：Trae CN」；
  不存在的模型返回「账号列表里没有能请求 …」。
- 离线界面探针（真实 data.js）：勾选压缩模型后原 input 节点仍连接（未整页重画）、
  options.set 调用 0 次、摘要只显示「已勾选 N 个模型」不含模型名、预勾选说明存在。

## 0.8.0 综合修复要点

- **额度换算优先级**：页面与宿主统一用最终来源：实测/共享 > 倍率折算 > 上次估算 > 手选近似 > 兜底档；按量付费不再 special=1，token 单位额度仍 special=1。
- **能力指数**：页面写 abilityScores；宿主的 syncAbilityScores 在刷新时按依赖分同比同步并重新挑依赖，routingKey 包含该映射。
- **额度方向**：quotaFlips 以 providerId|accountId|quotaId 持久化，200/200 这类等额比例标 ratioAmbiguous；菜单恢复默认上方提供反算。
- **保留本地配置**：隐藏供应商/账号只停止实时读取；旧估算按活跃条目更新 TTL，不整份覆盖；账号选择不做自动写回。
- **重发改道（0.8.1 撤回）**：0.8.0 的匹配键不隔离会话，而且状态在请求 runtime 池内并非全局共享，不能提供自动恢复。现保留兼容空操作接口，即使旧配置开启也不会改写请求；r15 尚未完成。
- **指纹**：lib/fp-run.mjs 有界并发/重试/取消幂等；宿主不再丢弃样本事件；preflight 取消按 cancelled 收尾。
- **图片**：hooks 先 JPEG 标准化后去重，开关独立；normalize 失败 fail-open，不改字节。
- **测试**：旧断言按新语义调整；新增 v080-quota/routing/ability/fp-core/image-normalize/retry-route/integration。

## 0.8.1 安全回收与验证

- 撤回按文本匹配重发的自动改道，保留旧导出兼容；旧 retryRoute 配置不能重新启用。
- 指纹临时账号回退不再覆盖期望账号，账号恢复后选回；切换目标取消旧运行。
- JPEG 标准化开关不受图片去重父级关闭样式影响；删除未验证的 4:2:0 宣称。
- 全量 42 个 test-*.mjs 文件通过；语法检查与 git diff --check 通过。
- 自动 agent 重发与真实 Magpie GUI 尚未验证，不能宣称16项全部完成。

## 0.9.0：内置指纹对话与同机会话恢复

- 表格几何与选框文字基准分别测试；每个预览阶段用同一组表头。四列依次工作：前置过滤优先于“包括免费”，最后一列的缺数据只改变位置，不减少成员。网关 seat 不含 model 时，不把模型级预览说成实际逐账号调度结果。
- 静态页面保留原 sandbox/CSP。options 仅投递本地指纹意图或取消 token；独立 Node 进程从 Magpie 精确钉账号采样，通过静态进度展示本轮题目与数选结果。不可重放的终局与历史写入互斥，未知中断不自动重复计费。
- DSH 的主回合 header、实际 Magpie onProvider 与终端 JSON/SSE 回执绑定请求；本机双向握手不等于置后授权。原组/完整目录/调用者证据不足就不续，证据充足也只允许一次不同的明确模型；不写 providers 或建立恢复组。
- 跨项目门禁：设置 IR_TEST_DSH 为同机配套 DSH 工程路径后运行 node test-bridge-cross.mjs；使用实际桥接、DSH 引擎、请求钩子和合成上游，不向真实收费端点发题。
- 发行门禁：暂存待发文件后运行 `node research/verify-v09.mjs --staged`。它导出当前 Git 树到临时路径，生成独立配置、合成账本与使用索引再跑全部测试；不会用工作区的私有缓存来补发布包缺失的文件。
- 真实浏览器验收：同一原页面确认前未发题，确认后显示 3 题；取消断开 3 条在飞连接、历史为空；再测 3/3 完成且仅有 1 条历史。设置页心跳过期会撤销绿灯，不重载整页或清空输入。

## 发布记录

- 0.7.6：提交 `19d0727`，标签 `v0.7.6`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.6
  发布前验证：`node --check` 全通过；全量 `test-*.mjs` 全绿；GitHub `releases/latest` 返回 `v0.7.6`。
- 0.7.5：提交 `c6558bb`，标签 `v0.7.5`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.5
  发布前验证：`node --check` 全通过；test-v05-* / test-v07* / test-v075-* 全绿；
  真实 magpie 账号目录只读核对 preflight 正常；离线界面探针确认勾选不重画、不写 options。
  推送时发现本机 git 代理（127.0.0.1:7890）未启动，直连 GitHub 成功，未改动任何系统设置。
- 0.7.4：提交 `89d904f`，标签 `v0.7.4`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.4
- 发布前验证：`node --check` 全通过；`for f in test-*.mjs` 全绿；真实配置只读核对 `select 46 / easy 25 / design 8 / code 33 / write 13 / vision 46`（随 providers.json 变化）。
- 已推送 `main` 与标签，GitHub `releases/latest` 返回 `v0.7.4`。

## 已知限制

- `rules`、`weights`、`effortMaps` 必须按 JSON 填写，页面与宿主都会校验；不合法时整次批量修改不写盘。
- 指纹测试速度取决于上游；插件负责钉账号、发标准 Chat Completions 请求、超时重试和可恢复取消。
  preflight 需要 magpie 提供 `/v1/magpie/accounts`；旧版本 magpie 返回 404 时会提示升级，不会退化成自由路由。
- 页面只读静态文件；新版本第一次刷新由宿主重建 `data.js`，旧数据里的 0 会在这之后消失。
- 压缩规则的预勾选只认当前仍启用的模型；规则里引用了已停用模型时不会预勾选，也不会在写入时带上。
