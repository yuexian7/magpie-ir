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
- Magpie 的插件加载器 `servers(mod)` 会遍历入口模块（`package.json` 的 `main`）并调用其中**每一个导出的函数**；`host.js` 只能有默认导出，辅助函数必须放在 lib 模块里，不能再从 `host.js` 具名导出。

## 2026-12-31：模型库刷新、参考库自动更新、下拉框与规则子组诊断（0.22.15）

用户要求：

> 1、指纹页模型选择下拉框：高度固定、位置固定（始终在下方展开）。
> 2、彻底排查修复「模型库数据手动刷新永远失败」。
> 3、参考库改为每 7 天自动更新；刷新模型列表改为每次加载 IR 页面自动刷新一次。
> 4、彻底修复「路由组内子路由组的模型没按 IR 路由顺序」（请求「通用」→意图分配给「小任务」(cheap)→应先走免费模型，实际从第一个供应商 100milionseek 开始）。

### 1. 模型库手动刷新永远失败

- 现场：安装目录 `.ir-log.txt` 里 `library.dead {"lock":"锁心跳已停止 94 秒（pid=未记录）"}`，随后两次 `library.worker.skip {"reason":"another library worker is active"}`。
- 根因：宿主 `host.js` 把 job / lock / 取消标记 / 模型库缓存放在 `DATA_DIR`（`<configDir>/magpie/ir`），独立子进程 `lib/library-worker.mjs` 却用 `root`（插件安装目录）拼这些路径。宿主永远等不到终态，90 秒后判「worker 已死」；worker 的旧锁还留在安装目录，自动重试的新 worker 立即判「另一个下载进程还在」秒退。手动刷新因此永远失败，自动重试也被挡住。
- 修复：worker 增加第 4 个参数 dataDir（`process.argv[4]`，缺省回退 root），job / cancel / lock / `.ir-model-library.json` 改用 dataDir；进度脚本仍写 `root/page/library-progress.js`。宿主 spawn 时传 `typeof DATA_DIR==="string"?DATA_DIR:DIR`（vm 测试环境没有 DATA_DIR）。worker 判死分支无条件释放死锁，终态文件这次没写成功也不留锁。
- 测试：新增 `test/test-library-data-dir.mjs`（真实子进程），验证 job / lock / 缓存落在数据目录、进度在页面目录、安装目录不残留 job/缓存。

### 2. 参考库 7 天自动更新 / 模型列表每次加载自动刷新

- `lib/fp-bank-schedule.mjs`：`fpBankAutoPlan({state, manualToken, now, ttl, retryMs})` 纯函数——手动优先；从未下载过自动下载；上次成功满 7 天自动更新；失败/被中断 6 小时后再试；上一个自动 token 未处理完用同一 token 续跑（计入 FP_BANK_TRIES）；宿主把 `fpBankAutoAt`/`fpBankAutoToken` 存进状态。
- `host.js` 的 `manageFpBank` 改用该 helper；`test/test-fp-bank-auto.mjs` 覆盖 7 天 TTL、手动优先、续跑与 6 小时退避。
- 模型列表：页面 boot 本来每次加载都会写一次 `irFpCatalogAt` 触发宿主向 DIC 取列表；加固为只有 `state.optsLoaded` 时才写，避免 `options.get` 失败时用半份快照覆盖配置。参考库按钮提示改为「参考数据每 7 天自动更新」。

### 3. 指纹页模型下拉框

- `fpModelMenuLayout`：`height = Math.min(360, cap)`，不随选中项位置变矮；`bottomPad` 固定一行。新增 `positionFpMenuBelow(anchor, el)`：`top = r.bottom + 4`，水平夹在视口内，始终在下方展开。`openFpModelMenu` 按按钮下方可用空间收缩。
- 更新 `test/test-expiry-controls-ui.mjs` 断言。

### 4. 路由组内子路由组没按 IR 路由顺序

- 现场 trace：`routing/2026-12-31.jsonl` `15:04:54.2055815+08:00`，model=group/general，rule.n=6 use=group/ir-easy：最终 order 前 14 条与 ir-easy 的 `members` 顺序逐项一致；每个 order 行 routing 都是 `magpie-intelligent-routing/smart`（ir-all 的），没有 cheap。
- 根因（Magpie 上游，不是 IR 策略）：
  1. `provider/group.go` 的 `membersFound` 展开父组时按先遇到的组去重，共享模型只保留在先遇到组的 Path/At，后面的组记入 `m.Also`；
  2. `gateway/fallback.go` 的 `planLevel`（父 order）只对 `Path[depth]==group/ir-easy` 的成员递归，共享模型不在其中 → ir-easy 的 routing 不被规划、策略不被调用；
  3. `gateway/rules.go` 的 `ruleFirst`：`homeAt` 只把 `m.ID==use` 的模型标 home；共享候选的 m.ID 是 ir-all，rank 退回 `at`（目标组成员列表序号）→ 共享模型顺序 = ir-easy 的 members 顺序。
- 用真实 Magpie 0.1.8107 二进制在隔离 portable 实例复现（独立 data、端口 3431、假上游 45999，只动沙箱进程）：first=[pa/m1] order、second=[pb/m2,pc/m3,pa/m1] rotate、parent order + rule use second：非共享 pb/m2、pc/m3 正常 rotate 交替，共享 pa/m1 routing 为空、永远最后。详见 `research/magpie-rule-shared-subgroup-repro.md`。
- 用户配置扫描：general 的规则目标全部被前面的 ir-all 遮蔽——ir-code 42/42、ir-design 14/14、ir-office 40/40、ir-easy 32/32；规则 7/8 指向 ir-all（首成员）不受影响。
- IR 侧改动：`lib/route-preview.mjs` 新增只读 `ruleTargetShadowing(groups, rows)`；`host.js` 在 payload 下发 `ruleShadowing`；页面在路由预览、原生组预览与 IR 组卡片显示提示；`routing-core.mjs` 不改（它本身正确，改它解决不了这条路径）。新增 `test/test-rule-subgroup-shadow.mjs`、`test/test-rule-subgroup-shadow-ui.mjs`。
- 结论与规避：IR 插件无法修复此顺序；需 Magpie 侧修 `ruleFirst/ruleOver`（规则 `use` 子组时让子组按自身 routing 单独规划再排序）或 `planLevel`（不对 routing 不同的兄弟组去重共享模型）；或用户调整：让规则目标子组之间不共享模型，或直接请求子组。由于 general 的多个规则目标互相重叠，任何成员顺序都无法让多个子组同时生效。

### 验证

- 定向：`node test/run.mjs ui` 21/21、`node test/run.mjs library fp-` 25/25、`node test/run.mjs rule-subgroup` 2/2 通过。
- 全量：`node test/run.mjs` 158/159 通过（用时 149.2s），唯一未通过仍是 `test-rules` 的本机实时额度样本基线偏差。
- 发布：0.22.14 → 0.22.15；更新 `package.json`、`host.js`、`README.md`、`CHANGELOG.md`、`DEV-NOTES.md` 与 `releases/v0.22.15.md`，提交、标签 `v0.22.15`、推送并创建 GitHub Release。

## 2026-12-31：避让反转、嵌套组顺序与桥接重连循环（0.22.14）

用户反馈：

> 路由组里面的子路由组还是按供应商/成员顺序路由，没按 IR 策略顺序；请求 403 后没异常避让，DIC 也不自动发「继续」。

### 现场与根因

- 事故本地时间 03:09–03:11；Magpie 日志里 `lobster/MiniMax-M4` 与 `hiyo-free/gpt-6.2-sol` 连续 403，usage 写入 `DATA.avoid` 后下一次请求仍先撞同一模型。
- `routing-core.mjs` 的 `order()` 末尾避让判断原本把 `!seat.resting`、`!avoidTable[...] > now` 等反向条件用 OR 连起来再 `if (skip) deferred`。结果正常座位全部进入 deferred，真正休息或避让的座位反而进入 kept，被 `kept.concat(deferred)` 放到队首。真实 `group/ir-design` 的 14 个座位中 ddesign/raccoon/codearts/hiyo/quwork/intern-inkstone 等避让模型被提前，`group/ir-code` 也反复先撞刚 403 的 8 个模型。
- 修复用正向 OR，仅在座位休息、供应商持久避让、模型持久避让、运行时模型/供应商避让任一成立时后置；普通座位保留 IR 指标排序，`deferNested` 再把子路由组整体置尾。用现场安装的 `routing.mjs` 数据核对：`group/ir-design` 14 个座位、`group/ir-code` 43 个座位、排列完整，避让座位全部位于队尾。
- 桥接：`bridge-host.mjs` 的 `health()` 在连接异常时返回 `{unreachable:true, refused:false}`。`ensureBridge` 把任何 truthy 返回都视为 `current`，于是网络瞬断被误判为“旧版本桥接正在运行”，返回 `needsRestart`。`stopBridgeProcess` 对已死旧 pid 返回 false，`restartBridge` 报 `restart_failed`；宿主每秒重试，形成数小时掉线循环。另：启动轮询把 `refused` 对象也当成成功；守护把非本桥接的 200 当作存活且可能杀未验证 pid；宿主只试固定端口。
- 修复：`ensureBridge` 先排除 `unreachable`，仅把健康体当可用服务；无版本但认证/owner/protocol 对上的桥接保留；启动轮询用 `bridgeReady`；`stopBridgeProcess` 幂等处理已死 pid、在发送信号前再核对最新 info pid；`restartBridge` 支持端口；宿主和守护用 `pickBridgePort`；守护将 200 非本桥接标 `foreign`，只对已证实的本服务拒绝响应执行卡死重启。

### 验证

- 新增 `test/test-avoid-order.mjs`：普通指标排序、休息座位后置、模型/供应商持久避让、`noteUsage` 403 写入模型避让、以及嵌套子组存在避让直接模型时仍排在子组前。
- 新增 `test/test-bridge-403.mjs`：失联加 dead pid 进入拉起、重启已死旧 pid 启动新进程、无版本兼容服务不中断、旧版本仍请求升级、幂等停止不碰宿主、foreign 监听不误杀、占用首选端口时迁移成功。
- 回归：`test-routing`、`test-nested-group-routing`、`test-avoid-order`、桥接守护/自愈/跨重启恢复专项通过；全量 154/155 通过，唯一未通过 `test-rules` 仍是本机实时额度样本基线偏差。

## 2026-12-30：运行时按成员模型排序（0.22.12）

用户反馈：

> 意图规则路由到「全部模型」（group/ir-all）后，为什么实际路由到的是 workbuddy-ai/hy4.1-flash？IR 页面预览里它排在很后面，前面有多个模型可用，核实是否真的按规则路由。
> 我更新了 IR 到 0.22.11 了。

### 根因

- 更新到 0.22.11 后问题仍在。Magpie 的组策略按「成员模型 × 账号」把 seat 交给策略（`weighRouted`），seat 只有 rest key（供应商，或带 #key/@account 的账号），没有模型名；运行时 trace 的 `order` 也是每个候选模型一条，证明模型级座位存在。
- IR 运行时的 `DATA.pools["group/ir-all"]` 只有 37 个供应商键，每个供应商只保留一个代表模型（组内剩余额度最大的）；`infoOf()` 用 `stripKey(seat.key)` 查池，于是同一供应商的 4 个 workbuddy-ai 模型拿到同一份 `kimi-k3.2-flash`（约 6300 万额度）指标，`sortedCandidates` 并列后只能按 seat 原顺序（成员的 `members` 顺序）排。`workbuddy-ai/hy4.1-flash` 是该供应商第一个成员，所以被先发。
- 预览用的是逐模型 `modelInfo`，所以同一个 `hy4.1-flash` 在预览里排在末尾（约 42～46 位），与实际派发不同。
- 另一个后果：`DATA.avoid` 是模型级键（如 `workbuddy-ai|hy4.1-flash`），但运行时 `seatModel` 只能取到代表模型 `kimi-k3.2-flash`，非代表模型的避让永远匹配不上。
- 座位顺序也是证据：trace 中同一供应商内的顺序与该组 `members` 的顺序一致（如 lobster 的 MiniMax-M4 在 kimi 前、workbuddy 的 minimax-m4→hy4.1-flash→kimi），与另一个字段 `placed` 的顺序不同；Magpie 的 `withMatches` 只在 `match` 非空时才用 `placedIn(members+matched, placed)` 重排，纯 members 的组不用 `placed`。

### 代码修复

- `routing-core.mjs`：新增 `modelInfoIndex`，`infoOf(pool, seat, model)` 在还原出模型后优先取 `modelInfo[provider|model]`；新增 `groupSeatModels()`，按 `groupLayout` 的直接模型顺序和每个成员的 `n`（账号数）逐段消费 seat，同一供应商实际 seat 数与预期不符时整供应商不还原（退回旧供应商池逻辑），避免把指标安错模型；避让改用还原后的 seat 模型名。
- `lib/route-preview.mjs`：`groupRoutingLayout` 的成员顺序按 Magpie：无 `match` 用 `members`，有 `match` 才按 `placedIn`（新增 `ignorePlaced` 选项）；`computeRoutePreview` 交给策略的 seat 顺序也按同一运行顺序排列，输出时再映射回原来的模型下标，显示顺序不变，并列时的稳定顺序与真实请求一致。
- 新增 `test/test-runtime-model-seats.mjs`：覆盖逐模型排序（非代表模型更弱时不再按成员表抢跑）、模型级避让、账号展开 n 与预览结果一致；断言无 match 组按 members 顺序、有 match 组按 placedIn 顺序。
- 补上 0.22.11 发布时漏改的 `host.js` VERSION（0.22.12），恢复 `test-v075-ui` 的版本一致性断言。

### 验证

- 用本机真实 `DATA` 按 ir-all 的 51 个成员（52 个账号 seat）模拟：修复前 smart 顺序从 workbuddy-ai 开始；修复后前 15 位为 ddesign、modelscope-ai、opencode-zen 两模型、opencode-zen-free 两模型、google、workbuddy-ai/deepseek-v4.1-flash、kimi-k3.2-flash、minimax-m4…，`workbuddy-ai/hy4.1-flash` 在倒数附近（第 46 位），模型级避让生效。
- 预览与新运行时逐位比较：主排序一致；并列项在预览改用运行顺序后也对齐。
- 全量离线测试：见 0.22.12 发布记录（`test-rules` 仍为本机实时额度基线偏差）。

## 2026-12-30：插件更新不再重置路由组配置（0.22.10）

用户反馈：

> 更新完为什么路由组的配置又全部重置了？？？？这个配置不允许重置啊，每次更新除非是整个代码都变了，不然数据基本都应该可以沿用的

### 根因

- Magpie 更新 npm/git 插件时替换整个 `plugins/node_modules/magpie-intelligent-routing` 目录。IR 0.22.9 及更早把 `.ir-state.json`、`backups/`、模型库缓存、避让记录都放在这个包目录里；目录被替换后，这些文件一起消失。
- 更新后实测：`.ir-state.json` 的 `firstSeen` 变成新时间，`backups/` 直接 `ENOENT`，状态从 51KB 级别重建；与路由组有关的 7 个键全部缺失：`groupModelSelections`、`groupModelProviders`、`groupModelOwnership`、`groupModelFilters`、`groupModelSelectAll`、`groupModelChatOff`、`groupAbilitySources`。`providers.json` 里的 11 个组和成员仍在，所以这是 IR 状态重置，不是 Magpie 把组配置改掉了。
- 这也解释了为什么以前小版本更新偶尔“没事”：只有替换包目录的安装方式才会触发；文件夹安装 / git pull 不会清掉目录内状态，问题被掩盖了。

### 数据恢复

- 从更新前的完整状态快照恢复上述 7 个键，先备份更新后的当前 `.ir-state.json` 与 `providers.json`，再原子写回；恢复后的状态同时保存到新的持久目录 `<configDir>/ir/`。
- 恢复内容包含 6 个路由组的选择、过滤（仅聊天 / 仅图片 / 月数）、能力来源、模型归属与全选标记；`providers.json` 未改动。页面数据随后重新生成，路由组页已能读回这些设置。
- 没有恢复后台任务文件，避免旧任务被误认为仍在运行。

### 代码修复

- 包安装（宿主目录父级是 `node_modules`）时，状态与缓存改存 `<configDir>/ir/`：`.ir-state.json`、用量索引、活动游标、模型库、估算、指纹、参考库、避让记录与 `backups/`。页面文件、`routing.mjs`、`data.js` 等生成物仍留在包目录，Magpie 要按原路径读取。
- 首次启动自动迁移旧包目录数据：没有持久状态时复制旧状态与备份；已有持久状态时以持久状态为准，只合并新包带来的新增默认键，绝不让新包的空状态覆盖用户配置。
- 迁移只覆盖状态、缓存、避让与备份，不迁移 `.ir-jobs.json` / `.ir-library-job.json` 等可能过期的后台任务。迁移失败会退回旧目录并记录警告，宿主仍能启动。
- 文件夹安装（DIR 不在 `node_modules` 下）保持原行为，避免改变用户自己 clone 的目录结构和测试夹具。

### 验证

- 新增 `test/test-state-persist.mjs`：模拟包安装在 `node_modules` 下、旧状态存在、更新后包状态消失、再次启动、新包带入新默认键；断言选择/过滤/能力来源/旧备份保留，新增键合并，用户配置不被覆盖。
- 定向回归：`node --check host.js`、`test-state-persist`、`test-boot-skip`、`test-group-persistence-safety`、`test-bridge-cache`、`test-library-refresh`、`test-provider-enabled`、`test-quota-record-host`、`test-refresh` 全部通过。
- 全量 `node test/run.mjs`：150/151 通过；唯一未通过的是 `test-rules` 的本机实时额度样本基线偏差（既有问题，与本次改动无关）。
## 2026-12-30：smart 并列优先强模型；路由组模型列表列全（0.22.9）

用户要求：

> 1、通用路由组（order）通过意图规则选中子组 ir-all（smart）后，看起来仍按成员名单顺序路由。
> 2、路由组页面总模型数 56，但模型列表只有 55；要求全部列出，选中蓝边、过滤红边。

### 问题 1：意图规则选中的 smart 子组看起来按成员顺序

- 现场配置：`general` 的 routing 是 `order`，成员是 `group/ir-all` 等子组；`ir-all` 的 routing 是 `magpie-intelligent-routing/smart`；`general` 第 7 条意图规则指向 `group/ir-all`。
- 先用直调 `group/ir-all`、`group/ir-easy` 与经 `group/general` 命中第 7 条规则的最小真实请求（`max_tokens:2`）核对：子组策略确实被 Magpie 调用，`general` 经意图规则进入 `ir-all` 后返回的每个候选都标着 `magpie-intelligent-routing/smart`，顺序与直调 `ir-all` 一致；Magpie 的规则处理会保留子组策略给出的顺序。因此根因不在 Magpie 覆盖，而在 IR 自己的 smart 排序。
- 根因在 `routing-core.mjs` 的 `sortedCandidates`：主指标并列时原实现为 `return tieMetrics ? tail(a, b) : a.pos - b.pos;`，而 `soonest`、`expiringEnduranceMost`、`expiringEnduranceLeast`、`totalEnduranceMost/Least` 等到期/续航排序的 `tieMetrics` 为 false，直接退回候选原位置。大量同周期免费模型到期时间、临期额度、总续航相同，于是 smart 的前段几乎原样返回成员表顺序；按故障请求成员顺序模拟旧代码，输出与实际历史序列精确一致。
- 修复：除 `smartest` 外，主指标并列时先比较 `abilityRankValue`（能力排名，未知垫底）决定先后；强弱也并列时再走原有最快到期/重置比较；仍相同才保留原位置。`smartest` 的既有并列契约不变（仍按到期再按原位置），预览和真实下发共用同一个比较器。
- 回归：新增 `test/test-smart-tie-break.mjs`，覆盖同周期/同临期额度下按强弱重排、换任意成员顺序结果一致、单条 `totalEnduranceMost` 并列与能力也并列时保持稳定，以及 `explain().seq` 与真实输出一致。

### 问题 2：路由组总模型 56 条，列表只显示 55 条

- 实时 `page/data.js` 有 56 条启用的账号×模型记录，但唯一 `provider/model` ref 只有 55 条：`mclaw` 两个账号都暴露 `mclaw/huoshan_deepseek_v4_1_flash`。`groupDraftView` 的 `list` 用 `seen`（按 ref 的 Set）去重，导致列表少一条。
- 修复：`list` 改为按每条有效模型记录推入、不再按 ref 去重；`refs`/`chips` 仍按 ref 去重，组员写入与实际路由语义不变。
- 状态色：`.group-chip.picked` 与 `.group-chip.external` 加蓝色 `inset 0 0 0 1px` 外框，`.group-chip.filtered` 保留红色外框。
- 回归：扩展 `test-group-models-ui.mjs`，覆盖 56 条有效记录全部列出、两个账号同一 ref 保留两条展示且 `refs` 仍 55 条、一个账号仅聊天时该记录红框而另一账号仍蓝框、以及蓝/红外框样式。

### 验证与发布

- 定向：`node test/run.mjs group-`（25/25）、路由/规则/能力/嵌套组与新增 smart 并列回归 9/9 通过；`node --check page/app.js` 通过。
- 全量：`node test/run.mjs` 149/150 通过，唯一未通过是 `test-rules` 的本机实时额度样本基线偏差（已在本文件 0.22.2 等既有记录中注明），与本次改动无关。
- 用本机已安装数据在内存中模拟最新 `routing-core` 的 smart：真实 `ir-all` 前段从成员表顺序变为 `dddesign(gpt-6.1-sol)` 等更强模型优先，且全量预览 `explain().seq` 与真实输出一致；未替换本机已安装插件，留给用户手动更新。
- 发布：版本号 0.22.8 → 0.22.9，更新 package.json、host.js、README.md、CHANGELOG.md、DEV-NOTES.md 与 releases/v0.22.9.md，按仓库惯例创建 Git 提交/标签与 GitHub Release。
## 2026-12-30：异常避让统一 1 小时，DIC 自动继续打通（0.22.8）

用户要求：

> 1、所有异常类型，模型都 统一移到队尾1小时再恢复。2、移到队尾后还要告诉DIC让DIC在中断会话里自动发送"继续"，这个流程打通了没？？

### 改动

- 统一 TTL = 1 小时（3600000ms）：
  - `routing-core.mjs`：`markAvoid` / `markModelAvoid` 默认值、`noteUsage` 的模型级避让全部 1 小时（不再区分硬拒绝 15 分钟 / 其它 5 分钟）。
  - `lib/usage-avoid.mjs`：`TTL_HARD_MS`/`TTL_BUSY_MS`/`TTL_SOFT_MS` 统一为 `AVOID_TTL_MS = 60 * 60_000`；扫描窗口 `since` 从 20 分钟放宽到 65 分钟，尾部读取从 1.5MB 放宽到 4MB，避免 1 小时避让被窗口或截断提前丢掉。
  - `lib/routing-source.mjs` 与生成的 `routing.mjs`：`markGuardHit(..., 300000)` → `3600000`。
  - `lib/bridge-service.mjs`：回执落盘 `recordAvoid(..., now()+300_000)` → `now()+3_600_000`；`/v1/defer` 回执 `until: now()+5*60_000` → `now()+3_600_000`。
  - `lib/bridge-routing.mjs`：`MAX_TTL` `600_000` → `3_900_000`（允许 1 小时 + 5 分钟余量）。
  - `page/app.js` / `README.md`：上游异常说明改为「统一排到队尾 1 小时再恢复；400/403/404/422/409 一次即生效，其它错误累计两次」。

### DIC 自动继续链路（已打通）

链路（IR 与 DIC 两个仓库协作）：

1. IR 中间件 `bridge-response.mjs` 在终端错误回复上附加回执：`source=message`（HTTP 状态命中 400/401/402/403/404/406/409/422）或 `source=content`（正文命中关键词），`terminal:true`。
2. DSH 的「IR连接」（DIC，仓库 `dsh-ir-connect`）在 `turn/end` 为 error 且命中上游错误时，取回执并调用 IR 桥接 `POST /v1/defer`。
3. IR `/v1/defer` 校验回执目标一致后：`recordAvoid` 落盘 1 小时避让，`bridge-runtime.defer` 算出下一个可用模型/同一 IR 组，返回 `applied`、`until`、`ordered`、`routedModel`、`revision`。
4. DIC 校验 ack 后，在中断会话里创建用户消息「继续」，并把 `x-ir-bridge-resume-id` 带到下一次推理；IR 校验回执与路由后把请求发到新模型。
5. 前置条件：IR 设置里「上游错误（message）处理」或「上游回复（content）异常时跳过」至少开一个（DIC 从 IR `/v1/config` 读这两个开关）；DIC 插件已连接且 `protocol=1`；该路由组确实是 IR 路由方式，且组里存在坏模型以外的可见成员。

验证：

- 修正 `test/test-bridge-cross.mjs` 里过期的 DIC 名字与默认路径（默认自动找 `D:/WorkSpace/DSH插件/dsh-ir-connect`，也兼容旧名 `dsh-upstream-auto-continue`）；否则该跨插件验收会静默 SKIP。
- `node test/test-bridge-cross.mjs` 通过：真实 IR 桥接 + 真实 DIC 引擎，终端回执 → `/v1/defer` → 写避让 → ack → DIC 自动发「继续」→ 续发命中新模型，且 providers.json 未被改写。
- 单元回归：`test-409-busy-avoid`、`test-upstream-skip`、`test-preview-avoid-recovery`、`test-bridge-routing`、`test-bridge-service`、`test-preview-degradation-errors` 全部通过（TTL 期望已改为 1 小时）。
- 全量 `node test/run.mjs` 见本轮结尾。

## 2026-12-30：409 模型繁忙单次即排队尾（0.22.7）

用户反馈：

> 为什么模型回复了409错误，但是IR路由里还是没把这个模型移到队尾？？？修复好上传GitHub

### 根因

- 真实 usage 行：`{"provider":"freepi","model":"deepseek-v4.1-flash","status":409,"err":"FreePi: This model is busy right now...","err_type":"free_pi_error","upstream_status":409}`。同一模型 25 秒内连续两次 409，说明它根本没被排到队尾。
- `lib/usage-avoid.mjs` 的 `recentProviderAvoidInfo` 只把 400/403/404/422 当作「单次即避让」，409 属于「累计两次才避让」。因此单次 409 不进 `DATA.avoid`，预览「暂时暂停使用」段也不会显示它；`page/data.js` 与生成的 `routing.mjs` 都读这份避让表。
- 运行时内存避让 `routing-core.noteUsage` 对 409 本来就是单次 5 分钟，与持久表阈值不一致。且 Magpie 对 4xx（含 409）直接交给智能体收场、不自动换候选、不消耗额度，`quotas.json` 不会因此变化，`quotaWatch` 永远等不到刷新，仅靠持久表也要等下一次无关刷新才生效。

### 改动

- `lib/usage-avoid.mjs`：新增「单次即避让」的 409（模型繁忙，TTL 5 分钟），400/403/404/422 仍是单次 15 分钟；其它错误累计两次。新增 `latestMessageFailureAt` 供宿主监视器使用。
- `routing-core.mjs`：只更新注释说明 409 单次 5 分钟，判定逻辑不变（原本即单次）。
- `host.js`：新增 `usageWatch`，每 4 秒 stat 一次 `usage.jsonl`，发现启动后新增的 message 类错误就 `run("quota")` 刷新一次（15 秒节流），让模型尽快进 `DATA.avoid`。
- `page/app.js`：预览排队尾原因增加 409→「magpie 记录到 409 模型繁忙」；设置页上游错误说明补充 409 单次 5 分钟。
- `README.md` / `CHANGELOG.md` / `releases/v0.22.7.md` 同步说明。
- 测试：新增 `test/test-409-busy-avoid.mjs`。

### 验证

- 针对性：`test-409-busy-avoid.mjs`、`test-upstream-skip.mjs`、`test-preview-avoid-recovery.mjs`、`test-refresh.mjs`、`test-v07-features.mjs`、`test-host-module-exports.mjs` 全部通过。
- 全量 `node test/run.mjs` 结果见本轮结尾。

## 2026-12-30：修复 Magpie 下 IR 插件加载失败（0.22.6）

用户反馈：

> magpie报错了，提示没有加载成功，中间件也没加载，IR完全读取不到数据，修复一下

### 根因

- Magpie 的 `plugin-loaded.json` 记录 IR 加载失败：`TypeError: {} is not iterable at buildPools (host.js:592:14)`。
- Magpie 插件宿主（`.cache/magpie/plugin-host/host-*.js`）的 `servers(mod)` 逻辑：若默认导出不是带 `server`/`id`/`tui` 的对象，则遍历 `Object.values(mod)` 把**所有导出的函数**都当作插件函数，逐个用 `(input, p.options)` 调用。
- `host.js` 为测试额外导出了 `buildPools`、`routingSource`、`recentProviderAvoidInfo`、`recentProviderAvoid`、`fingerprintStartupReady`。其中 `buildPools` 在 0.22.3 新增导出（供嵌套路由组测试），加载时被 Magpie 用 `(input, options)` 调用，`rows` 变成对象，`for (const r of rows)` 抛错，整个插件加载失败；因此 `page/data.js`、`routing.mjs`、`.ir-state.json` 都不会生成，页面无数据、中间件也未加载。
- 其余导出函数恰好不会在被误调时抛错，但同样被 Magpie 每次加载时无意义调用，必须一并移除导出。

### 修复

- 新建 `lib/routing-source.mjs`（`routingSource`）、`lib/host-pools.mjs`（`seatInfo` + `buildPools`，引用 `route-preview.mjs` 的 `groupRoutingLayout`）、`lib/usage-avoid.mjs`（`recentProviderAvoidInfo` / `recentProviderAvoid`）、`lib/fingerprint-startup.mjs`（`fingerprintStartupReady`）。
- `host.js` 改为从这些模块导入，删除原函数，模块只保留 `export default function IntelligentRoutingPlugin`。
- 6 个受影响的测试改为从新 lib 模块导入函数；`test-v097-features.mjs` 改从 `lib/routing-source.mjs` 检查生成的钩子文本，`test-group-ability-host.mjs` 的 `buildRoutingData` 切片终点改为 `function enrichProviderMetadata(`；行为不变。
- `test-upstream-skip.mjs` 的「400 的模型避让延长到 15 分钟」原本要求 `until - t <= 15 分钟`，但 `noteUsage` 内部另取 `Date.now()`，跨毫秒时会多出 1ms 而偶发失败；改为允许 1 秒余量。

### 验证

- 新增 `test/test-host-module-exports.mjs`：模拟 Magpie 的 `servers(mod)`，断言 `Object.keys(mod)` 只有 `default`、只会得到一个插件函数、`host.js` 源码不再有具名导出与 `export function buildPools`；Node 与 Magpie 的 Bun 1.5.0 都验证只导出 `default`。
- 用 Bun 1.5.0 + 真实配置副本 + 真实插件 options 启动重构后的宿主：`page/data.js`、`page/data-version.js`、`routing.mjs`、`.ir-state.json` 全部生成，41 行 / 50 个模型。
- 完整回归 147/148，唯一失败仍为 `test-rules.mjs` 的实时额度数据基线偏差（OfficeAce 推算换算率、金额未知行），与本次改动无关。

## 2026-12-29：意图规则不再挡住压缩路由组（0.22.5）

用户要求：

> 上下文压缩路由组 在这种有添加意图模型来判断路由的情况下，不起作用。明确一下，如果路由组内没有设置压缩上下文时优先哪个模型的规则，那么其它任何意图规则命中都依然改用IR的压缩上下文路由组。

### 根因

- Magpie 源码：意图规则带 `intent` 条件，只在普通轮次由组分类器判定；压缩请求的 `q.Intent` 为空，分类器不参与，`compactFit` 只按规则条件匹配压缩请求。
- 实测本机 `general` 组有 8 条意图规则和最后一条 `{use:"group/ir-easy", compact:true}`。这条规则没有直接指定具体模型，却让 IR 原先把整个组判成「有组级压缩规则」并让出；压缩请求被 magpie 送到 `group/ir-easy`，不再经过 IR 的压缩组。
- 原判断只看 `rules.some(r => r.compact === true)`，也会把暂停规则、带意图条件而压缩时不可能命中的规则、以及仅指向另一个路由组的规则当成模型级优先规则。

### 修复

- `lib/compact-route.mjs` 新增 `hasCompactModelRule(group)`：只有规则 `compact:true`、非暂停/非延迟、无 `intent` 条件，且 `use`/`more` 至少有一个非 `group/` 的具体模型目标时才返回真。
- `host.js` 的 `compactGroupRules` 改用该判断；意图规则和只指向路由组的压缩规则不再进入让出名单，压缩请求仍由 `routing.mjs` 接管到 `ir-compress`。
- 真正为压缩指定具体模型的规则（例如 `{use:"p/m", compact:true}`）继续优先，保持 0.7.6 的既有契约；不修改用户的 `providers.json`。
- 页面和 README 的压缩优先级说明同步为「为压缩指定的具体模型规则优先」。

### 验证

- 扩展现有 `test-v076-compact.mjs`：覆盖纯意图规则、指向路由组的压缩规则、具体模型压缩规则、带意图条件、暂停和含 `more` 的组合；宿主fixture 增加带分类器、意图规则和 `group/ir-easy` 压缩规则的组，生成的中间件改到 `group/ir-compress`。
- `test-chat-limit-hook.mjs`、`test-scheme-keys.mjs`、`test-v073-provider-host.mjs` 等压缩/路由回归通过。
- 完整回归 146/147，唯一失败仍为 `test-rules.mjs` 的实时额度数据基线偏差（OfficeAce 推算换算率、金额未知行），与本次改动无关。

## 2026-12-29：仅聊天实时移出 IR 路由组（0.22.4）

用户要求：

> 为什么我设置了仅聊天的模型，依然会被路由到？？？？IR路由组如果开启了不添加仅聊天模型的话，任何模型或供应商账户设置了仅聊天，那IR路由组会立即将这些仅聊天模型从路由组踢出去并保存。续航估算页其它的选择框设置也是如此，有涉及需要修改路由组的，都要求实时生效。

### 根因

- 续航表的调用限制（模型级 `provider|account|id`、账号级 `provider|account|@account`）只保存为 `callLimits`。宿主虽然会因 `routingKey` 变化重算数据，但原同步器只清理插件自有（ownership）的新增模型；手动放进组的成员、`match` 规则命中的模型不会因此被移出。
- 组卡片的过滤开关此前只是页面草稿，必须再次点保存才提交；仅聊天变化后也没有主动触发组成员写回。

### 修复

- `lib/group-models.mjs` 新增 `pruneChatOnlyMembers` / `restoreChatOnlyAutoOff`：只处理严格 `ir-` 组（含隐藏组，非 IR 组完全不动）；开启 `noChat` 时从 `members` / `placed` 移除已解析为仅聊天的模型，`match` 命中的模型改成可追踪的自动 `off`。自动 `off` 记录在 `state.groupModelChatOff`，与手工 `off` 分开；关闭过滤或清除仅聊天时只撤销自动项。
- 账号级 `@account` 继承和模型级覆盖继续沿用 `enrichGroupFilterRows` 的解析；同 `provider/model` 只要任一可用账号是仅聊天，在无法按账号区分成员的组中就不再保留该模型。
- `host.js` 的 `syncGroupModels` 在每轮刷新后先恢复不再需要的自动排除，再按当前过滤与选择重算，最后执行仅聊天裁剪并原子写回 `providers.json`；备份与并发校验沿用原有路径，重复运行幂等。组编辑保存后也立即同步。
- `manageGroupEdit` 支持只提交过滤开关（不重新提交模型选择）；页面组过滤勾选后自动保存当前组，同时保留其它未保存草稿。
- 页面在仅聊天保存后主动拉取新数据，刷新路由组视图；提示文案也说明会从禁止仅聊天的 IR 组移除。

### 测试

- 新增 `test/test-chat-only-prune.mjs`：模型级/账号级调用限制、账号覆盖、严格 IR 隔离、隐藏组处理、`match` 自动 `off`、手工 `off` 保留、过滤关闭可逆、选择意图保留、宿主写回与幂等。
- 专项回归通过。完整回归 146/147，唯一失败仍为 `test-rules.mjs` 的实时额度数据基线偏差（OfficeAce 推算换算率、金额未知行），与本次改动无关。

## 2026-12-29：嵌套路由组的 IR 顺序（0.22.3）

用户要求：

> IR 插件好像有点问题啊，为什么 magpie 中的路由组，如果路由组里还有路由组，为什么子路由组的路由方式即使用的是 IR 路由方式，实际路由的模型好像根本没按照路由顺序来？我看着跟“按顺序”的一样啊。你修复下，如果路由组内包含子路由组，那么 IR 路由时会将子路由组移到队尾并只路由模型直到所有模型不可用才会路由子路由组，如果 magpie 路由到了其中一个子路由组，且子路由组用的是 IR 路由，那么子路由组里的模型当然就是遵循 IR 路由顺序来，子路由组里还有路由组那跟前面一样规则就行了。修复好上传 GitHub。

### 根因

- `host.js` 的 `buildPools` 只遍历 `g.placed`，把它当成员清单；但 magpie 的真实成员是 `members + match`，`placed` 只是排序。成员只写在 `members` 的组因此拿不到逐模型额度信息，运行时 `infoOf` 又回退到供应商代表，实际顺序就接近「按顺序」。
- Magpie 计划父组时，每个子路由组只交给策略一个「代表座位」（子组自己的第一个候选的供应商 key）。IR 没有识别这些座位，子组代表会按供应商指标和父组直接模型混排，而不是等直接模型都不可用后再进入。

### 修复

- `lib/route-preview.mjs` 新增 `groupRoutingLayout`：按 magpie 语义解析每个组的直接成员（点名直连模型或 `group/<id>`），保留不在当前模型目录里的点名成员（避免直接把座位误判成子组），并给子组记下其内部可能出现的供应商集合与预期席位数量。`resolveGroupEntries` 增加 `keepMissing` 选项，供运行时布局使用。
- `host.js` 的 `buildPools` 改用 `members + match`（旧数据只有 `placed` 时仍兼容回退），组池只放直接模型；新增 `groupLayout` 写入 `routing.mjs` 的 DATA。
- `routing-core.mjs` 按 `groupLayout` 和座位 key 做一次动态规划匹配：优先保证直接模型不被误判、预期席位坐满，再识别子组座位；排序末尾把子组整体稳定移到直接模型之后，直接模型（含避让/休息）不看子组。子组自己再被 Magpie 询问策略时使用自己的 `group/<child>` 池，递归生效；子组之间仍按各自代表座位的指标参与相对顺序。

### 测试

- 新增 `test/test-nested-group-routing.mjs`：父组池只含直接模型、父/子/孙组递归置尾、只有子组的父组保持子组顺序、同供应商直接模型与子组代表不误伤。
- 专项回归：`test-nested-group-routing`、`test-group-ability-host`、`test-ability-routing`、`test-middleware`、`test-chat-limit-*`、`test-routing` 通过。

## 2026-12-27：最快过期三种模式与 DIC 更新异常（0.22.2 / DIC 0.6.2）

用户要求：

> 最快过期主菜单先出现「设定时间过期」「固定时间重置」「设定时间重置」以及恢复默认。设定时间过期：日期必填，时间不选默认当天 23:59；一次性到点后清除手动设置、恢复自动/继承。固定时间重置：选择后出现每天、每周、每月，按固定日历周期（如每周本周期结束重置）。设定时间重置：小时输入框 + 下次重置时间，下次重置不能超过输入小时，例如 24h 和今天 08:00 则今天 08:00 触发，以后每天 08:00 循环。另：DIC 更新后报 EPERM stat。

### 关键实现

- 新存储模型：`at`（一次性绝对时间）、`day/week/month`（固定日历周期）、`reset`（`hours` + 下次 `at` 锚点，之后按 hours 循环）。`resolveExpiryOverride` 对 `at` 到点返回 null；`normalizeExpiryOverrides` 过滤过期的一次性设置；固定周期/小时循环由解析函数向前滚动，不依赖后台定时器写盘。
- 页面主菜单先给三种模式，再给恢复默认，自动候选后移；二级菜单新增多字段表单（date/time/number）。日期与时间使用本地时区，日期必填，时间缺省按 23:59:59。设定时间重置在保存时校验：晚于当前、且不晚于当前时间 + 所填小时数；小时最大 876000。
- 旧数据：`5h` → reset 5 小时且沿用旧 at 锚点；旧 `custom`（hours 或 days）→ reset（小时，days ×24）；旧 day/week/month → 固定周期。旧数据由宿主与页面两个解析副本同时兼容。
- **DIC EPERM 根因**：已安装的 0.6.1 包内有一份从源码目录复制来的旧 `node_modules`（`.modules.yaml` 的 virtualStoreDir 指向 DIC 源码工作区而不是 profile），其中 pnpm 目录符号链接在更新后 stat 报 EPERM。清理该插件自带的陈旧 node_modules 后，发现 DIC 运行时动态 import 的 `@deepseek-ai/dsh-llm` 之前只声明为 peer，真实安装环境没有把它装进可解析路径（原来靠那份复制目录凑巧解析到）。DIC 0.6.2 将该 SDK 及必需的 @deepseek-ai/cordis、@deepseek-ai/dsh-error 固定为正式运行时 dependencies，锁文件与安装校验同步；不再依赖 profile 内嵌的陈旧 node_modules。
- 安装修复注意：只删 `C:\Users\10975\.dsh\profiles\desktop\node_modules\dsh-ir-connect\node_modules` 这份插件级残留，不动 profile 其他依赖；重新启用 DIC 后必须用新的运行时依赖安装验证。IR 的 `research/` 调试预览不提交。

### 测试/发布注意

- IR 新增过期专项通过：一次性到期、固定日/周/月、小时锚点循环、缺省时间、非法小时/日期、旧 5h/custom 迁移；完整回归见发布记录。
- DIC 0.6.2 的 118 项测试、`release:prepare`、临时安装、真实 Cordis 挂载和运行时依赖闭包 import 均通过；本机 profile 已安装 0.6.2，但当前 DSH 进程仍缓存旧模块解析路径（设置 enable 返回旧 ENOENT），需重启 DSH 后确认 fiber 变为 active。

## 2026-12-26：最快过期循环小时、DIC 同步/ACK 与路由组恢复（0.22.1）

用户要求：

> 最快过期内置选项改成每 5 小时重置、每天重置、每周重置、每月重置、自定义重置；自定义单位是小时；设置成功后从当前时间开始计时，到期进入下一循环。
> DIC 任务返回中断后不自动继续；IR 首次连通、每次刷新数据、添加上游异常关键词后要把全部异常类型同步给 DIC，DIC 确认收到才算结束，否则持续同步；DIC 检测到中断后报给 IR，IR 确认并移到队尾后回告 DIC，DIC 再发送「继续」，下一次请求不能再次经过坏模型；观察记录要实时显示，不等插件刷新数据。
> 改完上传 GitHub。

### 关键根因与实现

- **DIC 根本没走 IR 桥**：本机 DSH 的 `magpie` provider baseURL 是 `http://127.0.0.1:3425/v1`，IR 桥在 `34679`。DIC 只在请求 baseURL 精确等于桥地址时才加 request-id，因此 IR 看不到请求、没有回执，自动继续永远不触发。DIC 0.6.1 在 `llm/stream` 和 `llm-pi-ai/request-headers` 两处对 `magpie` / `magpie-responses` / `magpie-anthropic` 在内存中改走桥地址；桥再原样转发到原来的 Magpie，provider/model/API 类型和鉴权头不变。停用插件时不改。
- **配置同步没有 ACK**：桥的 `/v1/config` 增加配置版本；DIC 心跳带 `configAck`；健康接口回显 `configRevision` / `configAck` / `configSynced`。配置刷新或关键词修改后版本变化，DIC 重新读取并确认，未确认持续轮询。
- **观察记录只等宿主刷新**：桥收到错误回执时立即写 `activity.upstream` 日志（`makeLogger`）并原子更新 `page/live-observations.js`；页面 `loadActivity` 同时注入 `observations.js` 与 live 文件，每 5 秒合并、去重显示。
- **路由组恢复被严格 simpleGroup 拒绝**：`prepareGroupRecovery` 不要求组是静态 named group；只要组存在、routing 是启用的 IR 方案、坏模型是组成员，就退回同一个 `group/` 别名，让 IR 中间件按 avoid 日志绕开坏模型。`bridge-runtime.defer` 先试 `prepareRecovery`，失败再试组恢复。
- **最快过期循环**：`expiry-overrides.mjs` 单位改为 `5h/day/week/month/custom`；custom 存 `{unit:"custom",hours,at}`，最大 876000 小时；旧 `{days}` 读取 ×24。页面同步副本和二级小时输入菜单。

### 测试/发布注意

- DIC 测试新增自动改桥、停用不改、配置 ACK 用例；共 118 项通过（`fp-reconnect` 在全量并发下偶发超时，单测通过）。
- IR 新增 bridge 配置 ACK、live 观察记录、过期循环测试；全量 144/145，`test-rules` 唯一一项是实时额度数据反算基线偏差。
- 发布前清理 `research/` 调试脚本、`test-full*.log`；不要 `git add research`。

## 2026-12-24：指纹输出上限、单题重试与思考档位（0.22.0）

用户要求：

> IR插件模型指纹页，测试时为了防止有些模型陷入死循环一直在输出，DIC侧设置一个回复输出上限（比如1500token）和超时上限（比如1分钟内无任何输出），超过上限后自动中断任务并检测结果是否符合格式，不符合直接返回错误原因给IR侧。IR侧这边如果收到错误结果，这道题直接显示失败，并显示“重试”的按钮，重试可以在这道题上重新发送测试请求，DIC收到后会自动删除旧的错误会话并新建一个新的进行测试。
> 思考档位为什么都是默认？？获取DSH的模型列表时肯定要把思考档位也拿过来啊。
> 改完上传GitHub

### 思考档位全部「默认」的根因

- DIC 的目录一直按 DSH `LlmModelReasoningInfo` 上报 `efforts: [{ id, name }]`、`defaultEffort`；页面也按对象消费。
- IR 的 `lib/fp-catalog.mjs` 在落盘前用 `strings()` 过滤 `efforts`，只保留字符串、把对象全部丢掉，于是缓存里 `efforts` 恒为空，页面只剩一个禁用的「默认」。
- 修复：`normalizeCatalog` 保留对象（最多 12 个），并把旧缓存的裸字符串兼容成 `{id,name}`；`test-fp-catalog-cache` / `test-bridge-cache` 同步断言对象往返。

### 输出上限与格式自检（DIC）

- 每个指纹会话的 `AgentOptions` 加 `maxTokens: 1500`（`FingerprintHost` 的 `options.maxTokens` 可覆盖），不再靠事后截字符串。
- 空闲看门狗 `FP_IDLE_MS = 60_000`：订阅 `agent/assistant-stream`，任何 `text-delta` / 推理 / 工具增量都重置计时；到点先结算再 `agent.cancel({kind:"user"})`。原 240 秒整轮硬上限保留兜底。
- 被 `max-tokens` 截断或空闲中断的回合先做格式自检 `checkAnswerFormat(text, expected)`：只允许 1–355 的整数列表（分隔符 `,` / 中文逗号 / 空白 / 换行，可被一对 ``` 围栏包住），数字个数不少于 `expected`。合格返回 `ok:true + interrupted`，否则 `ok:false` 并把「超限/无输出 + 具体格式问题」写进 `error`。
- 被中断的回合通常没有完整 `assistant/message`，部分文本只能从流式增量里累计；这就是额外订阅 `agent/assistant-stream` 的原因。

### 单题重试（两边协议）

- IR broker 新增 `kind:"retry"` 步骤：`{ id, kind, jobId, round, slot, prompt, expected, model, sessionId }`；只允许整次测试 `phase=done` 且该题 `ok=false` 时受理，一次只允许一道题重试；超过 180 秒没有结果的 retry 步骤视为过期，可换新 `step.id` 再来。
- DIC 收到 retry：只删除本实例确实拥有的旧会话（未知/已归档的 id 忽略），按 `step.model` 新建**一次性会话**（同样带 `maxTokens`），答题后无论成败立即删除；返回 `{ kind:"retry", ok:true, round, slot, result:{ slot, sessionId, ok, text, error, ms, interrupted? } }`。只有基础设施失败才 `ok:false`，IR 把该题保持失败并可再次重试。
- IR 收到 retry 结果：只替换这一格，重新对全部有效输出做 `detector.analyze`，再用 `mergeAnalyses` 重算合并结果；`requestsDone` 不变。
- 宿主新增 `irFpRetry = { seq, token, round, slot }` 动作：`manageFpRetry` 拉起 `runFpRetryJob`，每 700ms 跟随 `fpStatus` 镜像进度，结束后 `publishFingerprintRecord` 原地替换同一 `requestToken` 的历史记录（沿用原 `at`），再写 `retry:{seq,state:"done"}` 让页面收尾；`lastFpRetrySeq` 落盘保证重启不重复执行。
- 页面：失败题与失败样本各带「重试」，失败行自动展开并直接显示错误原因；重试期间该行显示「重试中…」与进度文案，完成后重新读 `fingerprints.js` 刷新结果。
- 顺带把 `dialogue` 的 `interrupted` 传下去，页面注明「被输出上限截断 / 空闲超时中断」。
- 新增 `test-fp-retry.mjs`（broker 步骤、替换、重算、再次失败、过期保护）与 UI 断言；完整回归 142/143，`test-rules.mjs` 仍是实时额度数据反算偏差（改动前即失败）。


## 2026-12-22：指纹页模型目录不显示（0.19.1）

用户反馈：已经连通，但指纹测试的测试模型列表不显示。

- 根因：`boot()` 里的 `renderAll()` 早于 `await loadJobs()`，指纹页在 `state.jobs` 还没有 `fpCatalog` 时画出了「还没有可测试的模型」；`go("fingerprint")` 只在第一次加载指纹历史时重画一次，之后的 `pollJobs` 因 `before === after` 不再重画，于是页面一直停在空态。
- 修复：进入指纹页每次都 `renderFingerprint()` 并顺带 `loadJobs()` 后再画一次；`boot()` 装载任务快照后若在指纹页补画一次。
- 新增 `pollFpCatalog`：仅在指纹页可见时每 4 秒读一次 `jobs.js`，只比较 `fpCatalog.at`，变化才重画；离开指纹页或页面隐藏立即停。
- 新增 `test-fp-catalog-ui.mjs`（进入页重画、boot 补画、at 变化才重画、非指纹页/隐藏不读）。IR 全量 117 个测试文件通过；`test-rules.mjs` 依赖本机实时账单数据，本次改动前即失败。
- 另外把 DIC 本地目录从 `D:\WorkSpace\magpie插件\dsh-ir-connect` 移到 `D:\WorkSpace\DSH插件\dsh-ir-connect`，原地旧 0.3.1 检出保留为 `dsh-upstream-auto-continue.old-<时间>`；DIC 的交叉测试改为自动查找 IR 检出（可用 `IR_REPO` 覆盖）。
## 2026-12-21：指纹测试改由「IR连接」（DIC）三会话执行（0.19.0）

用户要求：把 DSH 插件 `dsh-upstream-auto-continue` 改名并改造成 `dsh-ir-connect`（标题「IR连接」，简称 DIC），
保留原有「上游异常自动继续」，新增「指纹测试连通」：IR 发起并先确认网络连通 → 把请求模型、思考档位、测试内容交给 DIC →
DIC 在默认工作区开 3 个聊天模式会话按模型与思考档位发题 → 正常回结果、异常回错误原因（测试内容与测试结果分开）→
IR 比对 lmfpd 参考库出结果 → 2/3 轮时在同一会话继续 → 全部完成后 IR 通知 DIC，DIC 直接归档三个会话。
放弃旧的测试方式（IR 内浏览器聊天页驱动、magpie 网关直接发题）；两个仓库的新版本都上传 GitHub。

### 协议（IR 服务端 34679 ↔ DIC 客户端）

- IR 新增 `lib/fp-broker.mjs`：一次指纹任务状态机 `open → ask(每轮 3 slot) → … → archive`；题目由 IR 用 `generateChallenges(3)` 生成，
  `expected_count` 只留在 IR；每轮回答用 `parseNumbers(text).length` 计数后交给 `detector.analyze` + `mergeAnalyses` 比对。
- bridge 新增 `/v1/fp/start|status|cancel`（IR 本地/宿主调用）与 `/v1/fp/poll|result|catalog|control`（DIC 调用，peer 必须是 `dsh-ir-connect`）。
- 步骤只把题面放进 `slots[].prompt`；回答只在 `results[].text`，失败时 `text` 为空、原因在 `results[].error`。
- DIC 每轮心跳后 `fp.pump(client)` 领一步；结果按 `stepId` 幂等；IR 完成比对后下发 `archive`，取消/失败也会下发。

### IR 侧改动

- `host.js`：删除旧 `managePageFingerprint`，改为 `runFingerprintJob()`（先 `bridgeStatus` 确认连通 → `mod.fpStart` → 700ms 轮询 `fpStatus` 镜像到 jobs.fingerprint →
  完成后 `fingerprintRecord` + `mutateHistory` 写历史 → `markFingerprintDone`；取消经 `irFingerprintCancel.of` 判断）；`manageBridge` 顺带抓模型目录写 `jobs.fpCatalog`。
- `page/app.js` 指纹区整段重写：模型/思考档位来自 DIC 上报的目录，轮数 1–3，测试内容与测试结果分开显示，可取消、可手动重试；更新参考库按钮保留。
- `lib/fingerprint.mjs` 只留参考库（loadFpDetector / fpBankMeta / refreshFpBank / mergeAnalyses / fingerprintRecord）；`lib/fp-mailbox.mjs` 只留历史读写。
- 删除旧发题实现：`lib/fp-chat.mjs`、`lib/fp-service.mjs`、`lib/fp-host.mjs`、`lib/fp-concurrency.mjs`、`lib/fp-run.mjs`、`page/fp-launch.js`；`build-preview.mjs` 不再复制 fp-launch.js。
- 旧测试同步改写/删除：test-v075-fingerprint、test-v094-chat 删除；test-v07-features、test-v072-resume、test-v073-lifecycle、test-v080-fp-core、
  test-v092-fixes、test-v098-fixes、test-v099-fixes、test-fp-ui-results、test-v094-ui、test-v075-ui、test-v081-safety、test-v091-fixes、test-layout-ui、test-v073-ui 按新流程重写。
- 新增 `test-fp-broker.mjs`（状态机、题面/回答分离、轮次、取消与归档）。全量 116 个测试文件通过。

### DIC 侧改动（dsh-ir-connect 0.4.0）

- 改名：`dsh-upstream-auto-continue` → `dsh-ir-connect`，`upstream-auto-continue` → `ir-connect`，标题「IR连接」；exports 新增 `./fp`。
- 新增 `lib/fp.js`（FingerprintHost）：`sessionController.create({workspaceId, agentPreset:'chat'})` + `selectModel({sessionId, provider, model, reasoningEffort})` 开 3 个会话；
  `agent.followup` + `createUserMessage` 发题；`session/event` 收 `assistant/message` 与 `turn/end`；`workspaceRegistry.archiveSession(id,{stopActivity:true})` 归档；`refreshCatalog` 用 `ctx.llm` 上报模型目录。
- `lib/engine.js` 注入 fp：`state(agent)` 对 fp 会话返回 undefined（不参与自动继续）；`checkLink` 里 `this.fp.pump(client)`；`status()` 增加 `fingerprint`。
- `lib/bridge.js` 白名单新增 fp 路径；`client.js` 面板新增「指纹测试（由 IR 发起）」区块；locale 更新。
- 测试：83 项通过（新增 test/fp.test.js、fp-engine.test.js、fp-cross.test.js）；并为运行 cordis/sdk 测试补装 devDependencies（@deepseek-ai/dsh-error）。
- 文档：docs/PROTOCOL.md 追加第 10 章指纹协议；README / RELEASE-NOTES 更新到 0.4.0；scripts/create-release.mjs 的 DSH 发布说明更新。
## 2026-12-21：余额、自动同步与指纹499反馈（0.18.8）

用户反馈：按量付费DeepSeek有余额不要∞；供应商自定义不应黄实线；询问两次刷新额度变化是否记录；hiyo换6.2sol后组未更新，缺失成员应自动删除、取消黄色态；指纹刚请求即499。
- 真实安装0.18.7只读确认DeepSeek余额¥4.64、Zhipu¥0.00，原parseBalance数字开头与left>0同时漏读。修货币前缀与零值，收费未知改未知，免费语义保留。
- accountOptionSummary custom+manual 一律 inherited 黄虚线，auto custom蓝实线；非custom亲设仍保留黄实线。
- 原syncGroupModels全providers模型对rows检查，9个非聊天/旧插件refs被错误算缺失，使所有同步失败。删除误检查，保留providerSig与两次并发检查/备份。完整快照清理失效literal成员（含external、新授权），不动���套group/与非IR组；UI移除unavailable黄态与不可用计数，停用/缺失隐藏，过滤红框。
- 真实只读plan试算added14 removed27 skipped[]，ir-design/code/vision/all均+hiyo-free/gpt-6.2-sol -hiyo-free/gpt-6.1-sol；未修改用户配置。
- 学习实际194快照、13有效区间：loomy7 officeace3 raccoon2 sensenova1；84可桥接中64无下降7多活模型，不能伪造单模型扣额。既有真正readAt记录正确；learned补pReqs/pDays，专项证明表格耗额与直接credits优先不重复。
- 指纹实际worker在选项保存后约2秒启动且随后中断；新实例mtime/心跳无法证明Bun整个共享进程稳定。生产撤回提前放行，完整35秒+plugins.json连续35秒稳定，保留初始job/5秒心跳、取消与不重放门禁；仅Node离线可提前。新增纯生产门禁测试，避免用Node快速启动测试冒充生产稳定。
- fp-service保留第一条失败，不让并发停止后的499覆盖真实上游400/403等。未执行真实计费轮次，不声称所有499已根治。

## 2026-12-21：路由组模型列表、预览排队尾原因与指纹启动（0.18.7）

用户要求（原话要点）：
> 1. 路由组页标题栏改两行：上行是路由组名、ID、模型数及不可用成员数、添加模型、保存、删除所有模型、删除路由组；下行是「禁止添加仅聊天模型」「仅添加支持图片输入的模型」两个勾选项，再加「预览路由顺序」（同路由规则页的面板，但不显示侧边路由组列表，因为已确定是哪个组和路由方式）。
> 2. 路由组模型列表永远列出全部已启用模型；路由组添加的模型胶囊蓝色；添加了但不可用的标黄色；magpie 添加的（带删除按钮）也是蓝色；没添加的放后面；被「禁止仅聊天/仅图片输入」过滤的放最后，胶囊外框红色。列表高度保持现在的样子。
> 3. 预览路由顺序要考虑当前模型状态：429、5xx 等被 magpie 识别到的错误状态，以及被插件上游异常识别到强制排队尾的模型，显示在最下面并给出简洁的排队尾原因。
> 4. 模型指纹测试经常出现「测试失败：插件后台没有回应这次操作，可能刚重启过；再点一次就会重试。不会自动重试。」问原因、是不是只能测一次；而且启动慢，要加快。

改动：
- page/app.js：renderExistingGroups 改成 .group-head 两行（上行 .group-head-row 放名称/ID/模型数/操作按钮/启用开关；下行 .group-head-row.group-head-tools 放两个 data-group-filter 勾选项和新增的 data-group-preview「预览路由顺序」按钮）；保存按钮仍在 groupChanged 时才显示。
- groupDraftView 新增 list（给页面显示用）：全部已启用模型按「本组勾选 picked → 已选但不可用 unavailable → magpie 添加 external → 未添加 idle → 被过滤 filtered」排序；已选不可用含被 off/停用排除的、以及模型目录里找不到的组员；过滤按两个勾选项（noChat 看 callLimit==='chat'，imageOnly 看 magpieSupportsImage!==true）。chips/refs 语义不变（保存仍只写已加入的模型）。胶囊按 state 着色：picked/external 蓝，unavailable 黄，filtered 红框，idle 默认色；.group-preview 的 180px 高度未动。
- openGroupRoutePreview + groupPreviewScheme：路由组页的预览调用 openRoutePreview(scheme,{group,draft})；locked 时 .dialog.rp-locked 隐藏 .rp-list、只画这个组的详情，按已保存组成员计算；路由方式是 magpie 自带（无对应插件方案）时直接说明没有可预览顺序；组不可见时提示不能预览；previewGroupContext(group, draft) 优先用未保存草稿的能力来源。
- 预览：computeGroupPreview 返回 deferredWhy；有避让记录的模型用 routingData.avoidInfo 生成短句（magpie 记录的 429 限流 / 5xx / 连接失败 / 4xx 上游拒绝，或插件的「插件判定上游异常（错误包装 · HTTP xxx）/（回复正文）」），resting 显示「在 magpie 里暂停使用」；暂时暂停使用段的每行模型名下方显示「排队尾：原因」。
- host.js：recentProviderAvoidInfo 返回每个键 {until,status,count,hard}，recentProviderAvoid 保留旧签名；refresh 把 .ir-avoid.jsonl 的避让并进表（source:'plugin'，带 reason），buildRoutingData 输出 routingData.avoidInfo。
- lib/avoid-journal.mjs：recordAvoid 可带 reason；新增 readAvoidInfo（带原因）与 compactAvoid 保留原因；readAvoid 仍只回截止时间。lib/bridge-service.mjs 落盘时写入原因短句（不写请求正文）。
- 指纹启动：host.js 指纹等待改为等待循环——等待期间每 5 秒写任务心跳（初始 updateJob + jobHeartbeat），页面指纹 pending 超时由 25 秒放宽到 60 秒（其它任务不变）；新宿主（在 plugins.json 写入之后创建、且 .ir-hosts 里没有别的活实例）立即接管，不再等满 35 秒；旧宿主（写入前就在）仍等满窗口；等待期收到取消/换 token 时按常规路径收尾（取消只标记已取消，不建请求不发题，不重放）。
- 指纹「是不是只能测一次」：不是，失败后点「重试测试」即可，每次生成新 token。频繁报「插件后台没有回应」是因为旧逻辑在 35 秒保护期内没有心跳而页面 25 秒就判超时；启动慢是固定等待 35 秒。
- 测试：新增 test-group-models-ui.mjs；更新 test-group-ability-ui/host、test-group-delete、test-group-settings-id、test-route-preview-ui（原因与锁定预览）、test-upstream-skip（避让状态）、test-v092-fixes（原因落盘）、test-v05-ui、test-v094-ui（60 秒判定）、test-v073-lifecycle（旧宿主等待内取消、新宿主提前启动）。

验证：针对性测试全部通过；全量离线测试见本轮结尾（119+1 个文件）。截图见 research/shot-0187/groups-page.png 与 group-preview-locked.png。
## 2026-12-20：预览能力列同时显示分数与名次（0.18.6）

用户原话：
> “IR插件，路由规则页里面，预览路由顺序面板的能力指数这列现在会根据所选的路由组的能力来源显示，但是我看到有些是排名有些是分数，你干脆都显示，比如“90/排名1”这样显示。改好发布到GitHub”

- 预览能力列原本只显示 `abilityRanks` 的整数名次，表头却按组能力来源命名，用户分不清那串数字是名次还是分数。改为同一格同时显示「分数/排名N」；名次仍按该组来源的全库排名，越小越优。
- 分数沿用 `lib/ability-sources.mjs` 的 `abilityValue` 口径：`abilityIndex` 取续航页的 `intelligence`（含人工分），其它来源取 `abilityScores[source]`，缺失时不借总分冒充。页面新增 `groupAbilityScore`/`groupAbilityScoreText`，续航页 `fmtAbility` 复用同一取整规则。
- 缺分数或缺名次时只显示有的那一项，两项都没有显示「—」；单元格悬浮说明来源、分数与名次。能力列 11%→12%，最快过期列 23%→22%。
- 版本升 0.18.6；预览渲染、组能力来源与页面布局专项及全量离线测试通过；发布 GitHub main、v0.18.6 标签与 Release。

## 2026-12-20：模型库新接口与添加模型过滤（0.17.0）

用户原话：
> “模型库的接口文档有调整，你重新对接一遍，不要把全部数据都接过来，按需下载，插件需要哪些数据你下载哪些数据。然后上次我下载数据时提示超过16M好像失败什么的，反正意思像是下载的数据量过大？反正你修复一下。
> 还有，路由组页添加模型时，完成按钮和搜索框之间加个2个勾选项“过滤6个月前的模型”、“全选”。这个数字6是一个输入框，默认是6，也可以用户自己输入其它数字，可以填写1到100的整数。全选按钮勾选的话会把“自动添加新发布模型”也勾选上，取消勾选就是全不选。对了，“自动添加新发布模型”这个勾选项在供应商勾选后会自动勾选上，供应商取消勾选那它也会自动取消勾选，但是启用自动添加新发布模型后，即使该供应商之前一个模型都没有添加，也会在新发布模型后把该模型添加进来。改完上传GitHub。”

- 新版模型库公共契约（2026-12-20）要求 `date=30/all`；模型项改成同级 `{main, info?, index?}`，`info`/`index` 仅在对应参数为 1 时返回。插件只请求 `date=all&info=1&index=1`：`info` 用于供应商/上下文/输入方式/价格/发布日，`index` 用于 15 个分数；不请求 bench、原始比较和证据块，下载后也只保留插件实际使用的字段。真实新版全量响应约 976 KB，归一化缓存约 469 KB。
- 下载地址统一补参数并清掉单模型 `model` 参数，避免环境变量地址带旧查询时取到局部数据。旧缓存/旧夹具的扁平模型仍可归一化；新响应的 `dimensions` 大写/简写键映射到原有 intellect/production 结构，`abilityRanks` 继续由插件按排除变种、canonical 去重后重算，不直接采用上游未过滤名次。
- 旧 16 MB 上限是旧接口整包（12.5 MB+）留下的误伤阈值，本轮改为 64 MB 防御上限；新增超过 16 MB 的真实流式下载回归，确认不再因数据量误报失败。超时、停滞、取消、旧缓存保留与 worker 独立下载逻辑不变。
- 「添加模型」顶部在搜索框与完成之间增加两个勾选项：`过滤 [N] 个月前的模型`（默认勾选、N 默认 6、1–100 整数）和`全选`。过滤只影响当前列表与搜索范围；关闭后显示全部模型。全选只选当前过滤后可见的模型，并给库内所有供应商打开自动添加；取消全选清空所有模型和自动添加。
- 供应商级勾选联动：勾选供应商时自动勾选其“自动添加新发布模型”，取消供应商时自动取消；自动添加仍可单独开启。保存供应商订阅时不再因为该供应商当前模型数为 0 而丢弃订阅，配合既有 known 快照，零选择/零现有模型的供应商也会在后续刷新补入新发布模型。
- 版本升 0.17.0；104 个离线测试文件全部通过，专项覆盖新响应归一化、按需 URL、>16 MB 下载、过滤月数边界、全选/取消全选、供应商联动、零选择自动添加。

## 2026-12-20：能力来源改为IR路由组设置（0.16.0）

用户纠正：不是在路由规则里设定能力类型，而在IR路由组单独设置；如某组设编程，该组任意IR路由方式的强中弱均按编程排名；移除方案能力设置并上传GitHub。

- 从方案数据、UI控件及策略读取中移除abilitySource，旧方案字段忽略。IR组能力来源保存在插件groupAbilitySources，以组ID隔离；单组/批量保存、改名迁移和删除清理，原生Magpie组不新增额外字段。
- 运行策略按所属group池读取来源，页面与纯预览绑定相同来源；所有IR方案的强中弱筛选、最聪明排序和每账户最强统一按组维度。默认总能力，维度未知不借总分，续航指数与变种过滤保持不变。
- 版本升0.16.0；干净全量103个离线测试文件全部通过，新增组级15来源、多方案/多组隔离、真实/斜杠/peek/合成预览池一致、单组/批量保存、原生字段隔离、备份/并发/写失败、改名/删除及真实poll终局回归；3773组合预览通过。独立审查修复重命名回执覆盖能力来源，最终无未解决具体生产bug；语法/diff门禁通过。GitHub main、v0.16.0标签和Release发布。不覆盖本机安装目录、不请求付费模型；未做真实安装页面视觉验收。

## 2026-12-19：能力路由改用排名（0.15.0）

用户要求：模型库评分标准变化，强弱改为排名（前20强、40之后弱），维度规则按相应维度排名；忽略Fast、Highspeed/UltraSpeed、Legal、Healthcare、MOPD等变种；设置页改排名，续航页仍显示指数；上传GitHub。

- 新增全库十五来源排名，先排除速度/领域变种再计算；canonical同型号去重，同分competition排名，缺维度不参榜，零分有效。旧缓存读取时重新生成排名，不使用上游未过滤排名或当前候选局部排名。
- 分类采用排名正整数、小名次优先，默认强<=20、弱>40；abilityMode标记区分新配置，旧分数/等号迁移至默认名次，保留价格字段。
- 宿主模型行、modelInfo、pools与providers传abilityRanks；中间件、预览、批量能力/维度组及供应商排序统一排名。续航intelligence、人工指数和依赖同步保留，不影响路由排名。
- 版本升0.15.0；最终全量100个离线测试文件通过，包含15来源×8能力规则运行/预览一致、3773组合预览、首次隔离宿主生成、并列/去重/零分/缺分、20/21/40/41边界及有效/失效实际映射。独立审查修复库外变种自动匹配继承排名与失效映射价格/context回退两项漏洞，修后专项与语法/diff门禁通过。GitHub发布main、v0.15.0标签与Release；不覆盖本机安装目录，不发送付费模型请求。浏览器扩展未连接，未做真实安装页视觉验收。

## 2026-12-19：每方案能力比较来源（0.14.0）

用户要求：模型库取能力指数、两个综合分和十二项维度分，每路由方案可指定其中一项作为全部能力比较来源；代码工程分高即更聪明；续航页和手动评分仍显示总能力指数；完成上传 GitHub。

- 现有瘦身缓存已保存源字段，但 modelMetrics/分类行/路由席位仅传总 intelligence。新增共享十五来源目录、严格有限分数读取，完整传递到 rows、modelInfo、pools 与 providers。
- 每方案独立 abilitySource，总源保持原 intelligence（含人工评分），其它来源只读库维度，不借总分兜底；运行策略与 explain 的最聪明、强中弱筛选、每账号最强均按同源比较，不改共享模型总分。
- 页面每方案增加十五选项；旧/新建默认总能力，复制/内置/保存保留所选。预览排序、筛选、账号代表与数值列同源，切换实际模型后十五分同步而人工总分不变。
- 版本升 0.14.0；新增数据、路由与UI专项，最终全量 98 个离线测试文件通过；新增15源×8能力规则运行/预览一致测试、真实首次宿主生成及完整中间件依赖门禁通过。独立源码审查及旧测试夹具调整复核通过，语法/diff检查通过。本轮不覆盖本机安装目录、不请求付费模型；浏览器扩展未连接，未做安装页面视觉验收。

## 2026-12-19：历史用量与来源标记（0.13.0）

用户要求：样本不足时读取同供应商之前启用后关闭模型的消耗，以倍率换算；倍率换算右上角 *，选择近似值后缀（近似），本模型样本不标记；升级大版本并上传 GitHub。

- 原因：表格只显示当前启用模型且按账号最近约 100 次请求计样本，旧倍率基准只有当前模型行；关闭模型的历史账本没有参与基准。
- 同供应商同账号完整历史账本与仍在目录的关闭模型倍率补足基准，仅补换算率/续航，不启用模型、不虚构当前请求数或耗额。自身真实缓存先于倍率推算，禁止推算值递归充当实测基准；缓存留存原始来源与基准出处。
- 修正账本账号匹配，未知账号不借其它账号样本；缺可靠金额/倍率时不猜。前端本模型样本与其缓存不标记，倍率推算与其缓存为右上角星号，手选近似显示（近似），未选择兜底仍显示未知/请选择近似值。
- 版本统一升到 0.13.0；新增后台历史与前端标记专项。独立审查发现并修正缓存币种/计费池身份、主账本冒认专属池以及混合行近似入口问题；旧无身份缓存安全失效，重新从历史样本生成。最终 95 个离线测试文件全部通过（第二轮只有两条旧整行近似静态断言，按新混合行行为更新后重跑通过）；独立最终审查通过，语法与 diff 检查通过。本轮不覆盖本机安装目录、不发送模型请求，浏览器扩展未连接，未做安装页面视觉验收。

## 2026-12-18：关闭的 Qoder 家族被旧配置复活（0.12.9）

用户原话：
> “为什么供应商列表又出现qoder家族了？？我全都关闭了怎么会显示呢？？？？？你是不是只是写死了？？？magpie供应商有没有启用有这么难判断吗？？？？修复好上传GitHub”

- 本机只读证据：现代 qoder/qoder-cn/qoder-team 均 off/noModels，旧 qoder-plugin/qoder-cn-plugin 残留模型且没有 off；旧ID网关账号为空，现代账号 on=false，网关不暴露 Qoder 模型。0.12.5 为兼容旧模型身份，允许旧ID借现代目录和合成元数据，撤掉了历史遗留去重保护，导致再次出现；不是新硬编码名字表。
- 共享 isProviderEnabled，元数据合成、续航行和组同步统一排除 off/hidden/noModels 以及无独立注册的遗留重复-plugin；精确旧ID注册保持独立，自定义 API 地址/原生 preset 不按后缀误杀，未知独立供应商保留。不改用户开关、不清历史用量、不重写供应商身份。
- plugin-providers 是持久目录而非启用事实：按 plugins.json 的 spec 与 off 过滤缓存，关闭或移除插件不能再通过目录合成供应商。目录指纹纳入已启用 spec 集合，不纳入 IR 刷新 token 和无关设置，保持相同数据不重写。
- provider watcher 只和成功落盘的 providerSig 比较；路由写入失败不推进签名，下一拍重试。新增遗留、独立注册、自定义API、插件禁用/移除缓存、短命宿主缓存失效、重新启用和用户配置不改写回归；修订旧身份测试为独立注册夹具。
- 本机真实配置只读计算：49 行，Qoder 行与可路由引用均为 0，遗留-plugin行 0。浏览器扩展未连接，未声称实机安装页截图验收；本轮不覆盖本机安装副本。
- 最终全量 93 个测试文件通过，独立最终审查无阻断问题；首轮发现刷新 token 污染指纹及旧静态断言，已修复并全量重跑通过。

## 2026-12-18：路由组设置、ID和观察记录（0.12.8）

用户要求：全部设置改一项就收起；ID只看IR-前缀并允许改后缀，压缩组也大写；context空272K，其它原生默认；刷新后自动增删符合规则的模型并保存；观察5条真实最新时间，上游只显示一处，统一日期/模型/异常/HTTP格式。

- 重绘前采样details并捕获toggle，首次打开直接改ID也不收起；ID后缀输入框，IR-只读前缀；保存仅修改设置时不重写成员。重命名事务处理IR引用、groupOrder、四张模型map及压缩状态，碰撞/非IR依赖拒绝。
- 新建与现有IR组context缺失补272000；其它设置从已读取的magpie原生编辑器默认映射，不再伪造routing=order和unlists=true。压缩组创建/迁移统一IR-compress，保留自定义后缀和引用。
- 完整刷新用planGroupModelSync检查所有可安全处理IR组，根据真实选择/既有厂商订阅映射新增ref和删除ref；无选择只反推literal成员，动态/未知结构跳过并报告，库缺选中ID不忘记选择不清组。providerSig/当前启用refs验证快照，string模型/apiId别名/hidden/noModels兼容；编辑、压缩与同步互斥，写前备份及紧邻写入检查。压缩成员编辑更新compressModels防刷新回写旧值。
- 观察扫描从最近尾部开始，flush后读日志；按真实payload.at排序去重5条。独立observations.js后台5秒补采/页面仅可见5秒局部读取；名单无法构建不消耗共用游标。上游重复板块移除，未知时间不造新时间，归档观察不声称实时hook。
- 独立审查发现并修复旧快照清组、压缩成员回退、首次展开后rename回缩和观察空名单消费游标；新增相应发现性专项。最终全量92个测试文件通过，最后同ID状态迁移保护补丁后重跑ID/主机/同步专项通过，独立最终审查通过。浏览器扩展未连接，未做真实安装页面验收，未覆盖本机安装副本。

## 2026-12-17：补齐路由组删除（0.12.7）

用户追问：“删除按钮呢？光新建吗？？”

- 上一版遗漏删除入口；本轮补每组卡片删除与批量删除所选，确认框明确是真实删除而不是停用/草稿，默认取消。取消不写 options，不启动后台。
- 宿主只允许删除严格 IR- 可见组；拒绝混合设置/成员操作，保护自动压缩组，任何其它组仍引用目标时拒绝整批删除。保留供应商、模型和其它组内容，写前备份和并发修改检测沿用原流程。
- 删除后清理 groupOrder 与选择/所有权/过滤/厂商订阅状态，成功任务返回 deletedIds；页面立即移除卡片及草稿，拉取旧 hash 后再次剔除，不会复活。创建、删除、单组保存和批量编辑共享 pending 互斥。
- 独立复核发现 magpie/ 与首尾空格引用可绕过保护，已按原生引用格式归一并补回归；确认删除在统一 applyData/loadJobs 清理，重开旧缓存也不复活，done 后刷新异常不再谎报删除失败。新增生产函数级删除回归，覆盖持久化、备份、隔离、引用/压缩组保护、状态清理、token 去重、取消/重复点击、保存失败、并发变化、实际卡片按钮和旧数据/重开复活。最终全量86个测试文件全部通过，独立删除安全/用户流程复核通过。未改本机安装副本，浏览器扩展仍未连接，实机页面验收不可用。

## 2026-12-17：新建路由组反馈闭环（0.12.6）

用户要求：路由组页新建路由组没有反应，修复好再上传 GitHub。

- 核实新建请求保存为 irGroupEdit.create，宿主 manageGroupEdit 在缓存跳过前执行；空组和 IR-newN 生成策略本身正常，不把缓存跳过误判为根因。
- 明确缺陷：新建没有开始提示/按钮忙态；pending 合并为 running 后轮询仅识别 saving；超时生成 timeout 却只处理 error；宿主先报 done 再刷新 data.js，短命进程可能只完成写入，页面仍是旧列表。
- 新建立即提示并禁重复点击，失败恢复按钮；running 继续轮询，timeout 明确提示。成功任务携带已写入的 createdGroup（下一次操作清空旧值），页面直接显示新空组，再同步完整数据。
- 新增 test-group-create.mjs 执行真实生产函数，验证持久化、同 token 去重、非 IR 隔离、开始反馈、防双击、保存失败、成功直显、超时和旧 hash 覆盖竞态；专项通过。全量 85 个测试文件通过，最终竞态补丁后重跑创建、组策略、批量编辑、布局和相邻版本专项均通过；独立源码/用户流程审查通过。未覆盖本机安装目录，未发模型请求。浏览器扩展未连接，真实安装页验收不可用。

## 2026-12-17：简化预览与修复路由成员身份（0.12.5）

用户要求：每条外层规则直接展示可展开的规则 1–4，第 4 条默认展开且就是该规则最终顺序，删除重复规则摘要、重复模型列表和最底部逐模型模拟；检查 IR 压缩模型组供应商名称对不上及划掉成员，普通界面显示原模型而非真实模型；完成后发布 GitHub。

- 预览去掉 rp-ruleset、外层 picked 表和 rp-final。规则 4 展示本段最终排序，剩余模型及暂停使用模型单列尾段，默认可见段拼接严格等于核心 order，跨规则置后不重复不遗漏。
- 真实只读核对压缩组 25 个成员，其中 5 项错误使用 apiId：monkeycode 1、monkeycodeintl 2、modelscope-ai/cn 各 1。Magpie 路由目录与组成员使用内部 id，而 apiId 是上游请求名；不能把两者互换。
- 新增共享 model-refs，host、组管理、批量生成、目录解析、页面选择统一内部 id 优先，旧 apiId 保留为别名且不覆盖精确 id。providers.json 启用 ID 是权威，带 -plugin 的配置可借无后缀目录元数据但不改供应商身份；未知模型保留原 ID，不跨供应商猜映射。
- 续航框外、指纹下拉、组和压缩清单显示原名称和调用 ID，真实映射只在专用菜单和后台计算使用。
- 旧压缩状态只在 payload 归一，刷新不写 providers.json；旧成员不匹配时显示保存修复入口，用户显式保存后备份并仅更新 note 标记的插件自建组，保护同名或状态误指向的用户组。
- 验证包括真实配置只读、真实数据离线浏览器预览、核心/页面排序拼接测试、供应商/别名碰撞/压缩保存隔离 fixture。最终全量 84 个离线测试通过；未覆盖本机安装目录，未发付费模型请求。

## 2026-12-17：路由组页顺序与插件路由键前缀（0.12.4）

用户问：

> 我发现magpie新版本中，在路由组页每个路由方式都会显示路由顺序，这个路由顺序就是实际的路由顺序吗？是的话那IR创建的路由方案所路由的顺序也得按这个吧？也就是每次刷新数据后这个路由顺序可能都会有变化对吧？如果要改的话就修改，改完发布到GitHub

- 核实 magpie 0.1.6637 源码：路由组页的预览走 `POST groups/plan` 干跑。自带路由方式（Smart/order/rotate/usage/pace 等）用 `routes.Peek` 按当前额度、用量和轮次算，不移动轮流/权重等状态，所以显示的是「此刻下一次真实请求会尝试的顺序」；额度和用量变了，下次刷新就会变。
- 插件路由方式（包括 IR 的 Smart/cheap/top/IRCompact）在干跑时被明确跳过：`routing.go` 的 `if ok && dry { st, ok = builtinStrategy(...) }` 只保留 builtin。`group_plan.go` 对插件方案把 `Depends` 标成 `plugin`，行按组成员的列出顺序返回；页面提示「插件每个请求自己排序」。因此 magpie 路由组页上看到的顺序不是 IR 的实际顺序。
- 顺带查出真实 bug：magpie 注册 JS 策略的键是 `plugin.ShortName(包名)/策略名`。本机实测 `magpie plugin` 显示 IR 提供的是 `magpie-intelligent-routing/{Smart,cheap,top,IRCompact}`；文件夹安装才是 `IR/<slug>`。IR 页面、桥接恢复和压缩组却有多处写死 `IR/` 或 `magpie-intelligent-routing/`，换安装方式就会让方案不被 magpie 提供、静默退回「按顺序」，桥接也会按错误的 3 个字符切 slug。
- 修改：新增 `lib/routing-id.mjs` 统一前缀规范；宿主按插件目录名算出真实前缀并写进 `data.js` 的 `routingPrefix`；页面路由显示/选中/批量选项、方案默认值、桥接恢复、压缩组统一使用它，同时认旧 `IR/` 和 npm 包名前缀。`routing-core.mjs` 兼容 magpie 预览的 `\x00peek\x00` 池名前缀。预览页明确写出「magpie 对插件方案只显示列出顺序，不是实际顺序；实际顺序由本页按最新数据临时算」。
- 验证：新增路由键前缀测试，扩展桥接恢复（真实包名、旧 IR/、文件夹安装）与 peek 干跑顺序测试；路由、预览、布局 UI、IR 组、批量设置、宿主、刷新、持久化及相邻版本回归均通过。未覆盖本机安装副本，未写用户 providers.json。

## 2026-12-17：续航估算账号级三选项继承（0.12.3）

用户要求：

> 供应商账号行也显示计费方式、调用限制、适用额度选择框；统一作用于当前与未来新增模型。一致显示相同项，不一致显示自定义；全部自动用主题色，任何手动设置用金色。

- 三个既有配置映射增加 provider|account|@account 默认项，沿用现有草稿合并和options保存，不新增旁路文件。账号统一选择清除该账号模型例外；未来模型在宿主计算时直接继承，无需枚举预写。
- 模型具体选项可覆盖账号默认；恢复默认回到账号继承。type具体值即使恰好等于自动判断也保留手动意图，调用无/额度通用可显式覆盖账号设置。
- 调用限制新键改为provider|account|model内部id以隔离账号，读取新模型→账号默认→旧provider|apiId/内部id；旧共享键不被删除，避免改账号A时影响B。组消费已解析m.callLimit，显式空值不被旧共享chat标记复活；组引用不带账号，只有所有可用账号均chat才整体置后，混合账号不整体置后，避免账号行顺序改变结果。
- 账号行三按钮按有效模型选项聚合一致/自定义，颜色与值是否一致独立：自动不同仍为主题色，任意手动则金色。调用限制模型默认也统一主题色、手动为金色。
- 本次新增账号UI与宿主继承测试，覆盖未来模型、同名不同账号、手动默认、恢复/例外、旧数据与组消费；不修改本机安装副本。用户随后明确要求“发布上去”，据此整理0.12.3并发布GitHub main、v0.12.3标签与Release。全量80个测试通过，随后对最终复核改动重跑账号/UI/调用限制/路由预览与额度专项全部通过；验证为离线源码与VM级，本轮未做真实安装页验收。

## 2026-12-17：模型指纹展示、实际模型确认与并发来源修复（0.12.2）

用户要求：

> 每道题结果默认不要展开；去掉原始相似度（排名分数），仅显示相似度百分比，最多4位小数；无法区分时先选择具体实际模型，每次设为实际模型都要再次确认；已是当前模型不可点击。账号实际并发4却全部显示1，查明并修正；上传GitHub新版本。

- 根因：并发解析只读 providers.json，真实插件供应商未显式设置 maxConcurrency，默认4来自同目录 plugin-providers.json 数组；原生 Concurrency/PluginConcurrency/LaneLimit 明确支持该回退。补齐账号覆盖 → 显式供应商（含0）→ 插件默认的只读优先级，损坏/重复/未知保守1，不联网不写配置。
- 真实只读核对 joycode/dumate/mclaw/intern-inkstone/trustoken，声明4均解析4（3轮）；一轮只有3题，调度最多3，并非供应商限制变为3。
- 展示只用 probability×100，最多4小数并去尾零，无效概率不拿原始score兜底。原始score仍保留检测和排序数据，不再显示；参考库闭集值不是型号认证，仍说明库外模型不包含在内。
- 组合候选可以先选具体型号再二次确认，取消不写；模型库ID/规范ID与当前自动匹配均识别，当前按钮及菜单项显示已是当前模型并禁用。确认框缺失时失败关闭，不再自动授权。
- 独立复核查出多账号同alias映射错位、组合任意后缀过匹配、用户展开随刷新丢失，全部修正：按账号定位API键，精确成员规范匹配与数字简称前缀补齐，按测试token/轮/题记忆展开。
- 回归扩充并发解析78例与真实VM交互测试；全量78个离线测试通过。浏览器隔离示例使用生产函数验证百分比、默认折叠、选择/确认取消/保存；没有付费模型请求，没有覆盖本机安装副本。
- 发布仅提交生产源码、专项测试、版本号、文档和发布脚本；保留用户原有未跟踪研究文件。按main、v0.12.2标签与GitHub Release发布，并对精确暂存文件执行最终离线门禁。

## 2026-12-17：模型指纹并发与结果语义修复（0.12.1）

用户要求：

> 多轮测试应按供应商并发数执行，超过并发数的题目排队；排查未匹配却显示 100%、大量 100% 和 gpt-6-astra/6.1-sol 双名称。

> 本机安装的是 GitHub 来源，直接迭代版本上传到 GitHub，不要覆盖本机安装目录。

- 根因：生产 worker 硬编码 concurrency=1，运行器按轮等待，后台聊天共享单个结果槽；完整 SDK 排名缺 decision，完成 job 也未带判定；概率展示取整且多轮仅保留首轮概率。
- 修复：跨轮全局队列、每请求独立结果槽、只读账号覆盖/供应商并发限额（未知为1，0不限但最多总题数）；完整排名补 scored，终态带判定，多轮概率平均。
- 结果仅为库内候选排名；组合显示名是单一库条目，不是两个已确认模型，UI 不允许直接设为唯一实际模型。
- 验证：新增并发解析53例、全局队列、评分合并、UI及真实隔离 Chromium 离线跨轮测试；既有指纹/取消/接手/UI测试通过。发布前再对精确 Git index 执行全量离线门禁。
- 发布约束：只提交本次生产源码、专项测试、版本号和文档；不提交本机配置、历史、参考库缓存及临时部署脚本。使用 GitHub main + v0.12.1 标签和 Release，不再直接修改本机安装副本。
- 上一轮误覆盖本机安装目录已向用户承认，覆盖前备份仍保留；本轮不擅自回滚或再次改写该目录。

## 2026-12-17：IR 路由组专属管理与真实模型选择（0.12.0）

用户要求（原文）：

1. > “续航估算页面的模型选择框，外面显示供应商的原模型名和ID，里面显示当前勾选的真实模型，以及匹配度最高的5个。”
2. > “路由组页面的批量编辑旁边加一个新建路由组按钮，ID 锁定 IR-new1、IR-new2……自动递增。”
3. > “插件只显示和修改 IR- 前缀的路由组；其它组既不显示也不支持修改。”
4. > “IR 路由组统一按真实模型添加/删除，不能单个添加/删除供应商模型 ref。”
5. > “两个过滤项要真的生效：禁止添加仅聊天模型要读续航估算页面的调用限制类型；仅添加支持图片输入要直接读 magpie 的模型配置数据。”

### 根因

- 模型选择框把“当前真实模型”的显示名/ID 覆盖到了框外，供应商原模型名与原始 ID 丢失；候选未去重、也没有把当前手动项补进候选。
- 旧页面的“新建方案”走的是另一套 plan 机制，ID 为小写 ir-，保存时还会删快照里的非 IR 组；这与“只动 IR- 组”冲突。
- 旧组编辑依赖 `groupKeptRefs` 和手工 members/placed 旁路，允许单独删除一个 ref；这不是“按真实模型统一增删”。
- 「禁止添加仅聊天模型」读的是 `m.callLimit`，但宿主只在 refresh 的 `applyOverridesToRows` 之外没赋值，`lib/group-models.mjs` 在宿主侧永远读不到，过滤等于失效。
- 「仅添加支持图片输入」读的是模型库 `realModel.input`，那是模型目录能力，不代表本地账号实际开了图片输入；Magpie 原始配置里的能力字段根本没被采集。

### 改动

- `page/app.js`：框外恢复供应商原名称与原始 apiId/id；框内显示当前勾选的真实模型（手动/自动/旧值/已失效仍保留身份），候选按匹配度去重取前 5，选中项在候选内不重复，仍支持全库供应商/名称/ID 搜索。新增测试 `test-real-model-picker.mjs`（VM 真实跑 chip/helpers/menu）。
- 新增 `lib/group-policy.mjs`：`isIRGroupId` 严格区分大小写（只有大写 `IR-` 前缀算 IR 组；`ir-compress` 这类不是）、`assertIRGroupIds` 整批拒绝非 IR、`assertGroupSettingsPatch` 拒绝 members/placed/match/off/fast/ultra 等 ref 旁路、`createIRGroup` 自动 `IR-newN`（取现有最大编号 +1，不复用缺号）。
- `host.js`：组编辑 `irGroupEdit.create=true` 新建（忽略用户自定义 ID）；编辑/选择/过滤/供应商映射只要混入非 IR 一律整批报错；`syncGroupModels` 只处理 IR 组，非 IR 组与 providers 原样保留；旧批量方案 `manageGroupCommit` 明确停用（不再用小写 ir- 生成或删旧快照）；`groupSettingsSchema` 过滤掉 ref 旁路字段；压缩组仍由「压缩模型设置」独立维护（继续使用原 ir-compress 组，不进 IR 路由组页面），避免出现第二个压缩组。
- `lib/group-models.mjs`：`reconcileSelectedModels` 对 IR 组按所选真实模型统一重置 members/placed，并清空 match/off/fast/ultra，防止匹配规则或嵌套/原生引用把取消勾选的模型加回来。
- 新增 `lib/group-filter-enrich.mjs`：`enrichGroupFilterRows` 在 refresh 后逐 ref 回填 `m.callLimit`（provider|apiId 优先，兼容内部 id；值可以是 `"chat"` 或 `{limit:"chat"}`，明确非 chat 也会覆盖旧值）和 Magpie 原始能力摘要 `m.magpieCapabilities`（只白名单 input/inputs/image/vision）与 `m.magpieSupportsImage` 严格布尔。providers.json 字段级优先，缺失才用 pluginProviders 补；`input:[]/image:false/vision:false` 绝不回退模型库能力。
- `lib/group-models.mjs` 的 `supportsImage` 只认 `magpieSupportsImage` 或 Magpie 原始 input/inputs/image/vision，不再读 `realModel.input`。
- 组页面：标题改“IR 路由组”，新增“新建路由组”按钮，卡片名称旁显示锁定 ID；“全部设置”批量项改为按 schema 遍历（补上 listedAs/output/noReroute/speed、sinkMode 三态、firstToken/patience=-1、空值和空数组可显式写入），select 用独立 `__ir_no_change__` sentinel 区分“不修改”。压缩标记组（note=压缩标记）不在组页面显示，避免两条写入口互相覆盖。
- 新增/迁移测试：`test-ir-group-policy.mjs`、`test-group-batch.mjs`、`test-group-filter-enrich.mjs`、`test-real-model-picker.mjs`；`test-v0110-groups/test-group-publishers/test-v097-features/test-v076-compact/test-v091-fixes` 迁移到 IR 语义但保留非 IR 完整不改的核心断言。

### 以后注意（防回归）

- IR 组判定必须严格大小写敏感，只认 `IR-`；任何写入口（含批量 ids、selections/filters/providers 的 key、压缩组）都要在宿主端再校验一次，页面过滤不能当作安全边界。
- IR 组员的唯一来源是“真实模型选择”；保存时统一重置 members/placed，并清 match/off/fast/ultra。不要再加任何按 ref 单删的入口或 members/placed 手工编辑。
- 过滤开关是“添加时判断”，不要再写持久排除表；“仅聊天”只认续航页同一份 callLimits（provider|apiId），“图片输入”只认 Magpie 原始配置，绝不能拿模型库能力兜底。
- 新建组 ID 只能由宿主生成 `IR-newN`，页面传的 ID 一律忽略；用户可改显示名，但 ID 不变。
- 压缩组由“压缩模型设置”独立维护，不能出现在 IR 路由组页面，否则统一成员对账会清掉它的 ref。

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

## 2026-12-XX 用户反馈（0.9.1 修复目标）

1. > “上下文压缩模型每次保存后会清除原压缩组的所有模型再重新添加，不然原模型有些删了还是留着压缩组里”
2. > “为什么QwenWork都关闭了还显示在插件界面上？你是不是把这个供应商写死在里面了？？？？现在明明是qoder啊，自动读取的算法这么弱智吗？”
3. > “指纹测试还是立马就取消了：the agent canceled the request。是不是magpie有什么机制在阻止？能否以magpie作为agent去请求是否有效？而且取消测试完全没反应。修复好。”
4. > “插件界面中的文本都核对下，尽量不要用太专业的术语”
5. > “更新好发布到GitHub更新版本”

## 根因与决策

### 1. 压缩组残留旧模型

- 旧实现直接给组赋 members / placed 两个新数组。magpie 的组成员 = members ∪ (placed 里还能用的) ∪ match 匹配到的；
  placed 中指向已下架模型的旧引用不会被自动清掉；而且只有 note 标记正确的第一个组会被更新，
  重名或历史遗留的第二个压缩组会活下来。
- 更要命的是 lastCompressToken 在动手写文件之前就记进了状态。页面保存会触发 magpie 重启宿主；
  宿主如果在这一步之后被打断，新宿主看到「这个 token 已处理」就直接跳过，删掉的模型就一直留在组里。
- 决策：
  - 写组前先把 members / placed / match 全部清空，再写入本次勾选的模型。
  - 写文件之前重读一次 providers.json，在最新内容上重算，避免覆盖 magpie 自己刚写的改动。
  - 顺序改成「先写 providers.json，成功之后再推进状态和记 token」，中途失败不记 token，下次轮询会重试。

### 2. 供应商名被写死

- host.js 里有一张写死的映射表，把两个旧插件 ID 都显示成 qwenwork。
  这正是「QwenWork 都关闭了还显示」的来源：显示名根本不来自 magpie 的数据。
- 真实情况：qoder（1 个可用账号）、qoder-cn、qwenwork 在 plugin-providers.json 里都是独立供应商；
  两个旧插件 ID 在 /v1/magpie/accounts 里 0 个账号。
- 决策：
  - 删除写死的映射表。显示名一律由 magpie 数据推导：先查当前 ID，
    再去掉 -plugin 后缀查新 ID，都没有才用 providers.json 里的名字兜底。
  - 旧插件 ID 如果对应的新 ID 已经存在于 plugin-providers，就是重复条目（新 ID 那行才是权威），
    直接跳过，不再合成一行假的。
  - 只改显示名，不改配置键：已有用量、计费覆盖和路由组都按 providerId 匹配，改键会让这些全部失配。

### 3. 指纹测试被立刻取消 / 取消没反应

- 实测证据（IR 日志 + Magpie 日志 + 信箱目录三方对齐）：
  fingerprint.start → job.fingerprint error（相隔 43 秒），
  Magpie 侧报 499 the agent canceled the request（548ms 后）。
  信箱里 worker.json 有 pid，terminal.json 缺失——工作进程中途死掉，没留下终局，
  30 秒后宿主才判定「进程已中断」。没有遗留的临时文件，所以不是改名失败，是进程自己没了。
- 根因链：fp-service.mjs 的心跳把任何磁盘异常当成中止信号。
  一次「文件正被占用」就会掐断一个已经发出、已经计费的请求，Magpie 那边看到的就是 499。
- 配套缺陷：atomic() 重试 8×10ms 后直接抛并留下临时文件；putOnce() 的收尾改名失败会覆盖掉
  「有没有抢到」的结果；publish() 把给人看的进度投影和状态写在同一条路径上；
  宿主判断「进程已中断」只看 30 秒没有新进度，不看进程是否还活着。
- 取消没反应的原因：
  - 页面 fpCancel() 在阶段不是「运行中」时直接返回，什么反馈都没有；
    而取消按钮在「正在取消」状态下也会显示，那个状态只有 fpCancel() 自己会清，
    所以点一个已经结束的运行就是静默无效。
  - 宿主 fp-host.mjs 先查终局再查取消，一旦有终局，取消直接被跳过。
  - 宿主 manageFingerprint 在启动任务进行期间整段跳过，取消请求也进不来。
- 决策：
  - 进度写失败绝不能中止正在飞的请求：心跳与进度更新全部去掉「异常即中止」，
    磁盘错误降级成「这次进度没写进去」。
  - atomic() 加长退避重试并清理临时文件；putOnce() 的收尾改名不再抛异常；
    publish() 的页面投影改成尽力而为；finish() 写终局失败会退让重试而不是抛出去。
  - 宿主判断中断要同时看进程是否还活着：跑得慢不等于断掉，抢先判死只会白白浪费一轮计费请求。
  - 取消判断排在终局判断之前；页面取消不再按阶段静默返回，没有在跑的测试也会明确提示。
  - manageFingerprint 允许取消绕过启动守卫，用户按的刹车不能被启动任务挡住。

### 4. 界面文案

- 按术语表逐条核对页面与宿主里用户可见的文案，把生硬说法改成口语说法；
  标识符、字段名、配置键、数值、公式一律不动。

## 验证

- node --check：host.js / page/app.js / page/fp-launch.js / lib/*.mjs 全通过。
- 新增 test-v091-fixes.mjs：压缩组先清空再写入、供应商名不再写死、
  取消排在终局之前、进度写失败不中止请求、界面无被审术语。
- 全量 test-*.mjs 全绿。

## 0.9.3 验证与根因

- 实际 Magpie CLI 报错：middleware cannot resolve node:fs/promises，来源为生成的 routing.mjs → avoid-journal.mjs。此前只用 Node import 验证绕过了真正的 moejs 沙箱，属于验收缺口。
- 去除生成中间件的 Node IO；新增 middleware-audit 整图闸门及生成文件回归。终端、eligible、精确匹配的桥接回执在 Node companion 落盘，defer ACK 等待该写入。普通用量错误仍由 host 聚合；没有回执的正文异常不虚构跨请求持久化。
- 图片：保留原产品策略，增加失败完成回滚、无图 pending 清理、重叠批次 fail-open、Gemini image MIME 闸门。回归证明固定旧图 R2/R3 变换稳定，新图 B 仍有下一轮变化；未测供应商缓存收益。
- 真正运行 DSH 对端 heartbeat 0.1.1，与源码 0.2.0 不一致。配套 0.2.1 加 DSH Settings 原生入口、显式测试不被在途轮询吞掉、echo 后读健康快照；安装资产需通过原生插件管理器更新，不能只改源码。
- IR 全量 test-*.mjs 0 个失败文件；生成中间件沙箱静态闸门、桥接 HTTP/跨项目恢复闭环、图片 18 项回归通过。跨项目用真实 IR 服务与 DSH 引擎从两个方向分别测试，断言发起端、时间、结果相同且测试不发会话消息。

## 0.9.4 后台聊天修复

- 用户要求：不再重复原指纹请求链路，后台使用 Magpie 内置聊天网页发三轮；失败只提供手动重试；DSH 不显示开发工作区；卸载旧独立图片规范化。
- 实际入口 `/deepseek-chat/`，页面脚本 `/deepseek-chat/page.js`，专用消息路径 `/deepseek-chat/anthropic/v1/messages`。后台独立 Node 进程启动隔离 headless Chromium，加载实际网页后在页面内发同源请求，不使用真实用户浏览器、不创建前台 iframe，不回退普通 Chat Completions。
- 默认三轮，每轮三题串行；每题一次。失败事件在采样状态落下后中止队列，内部停止映射为失败而不是用户取消。重试按钮重新确认额度并创建新 token，重载只读在途进度，不自动补题。
- UI 同 token 的真实后台新鲜心跳可解除启动等待；本地/缺失/过期/未来心跳不可冒充后台应答。按所选账号模型映射取 API ID，避免借用别的账号同名模型。
- 上游证据：`chatInner` 使用 request.Clone 并保留 `x-magpie-account`，只删除内容/编码/beta/cookie 等头；账号固定依赖这一 pin 契约。聊天 `message_start.model` 来自页面 cookie 选择，不是内部上游返回模型的独立认证，不能夸大身份验证。源码参考 https://github.com/yetone/magpie/blob/main/internal/gateway/chatpage.go 与 https://github.com/yetone/magpie/blob/main/internal/gateway/chatpage_messages.go 。
- DSH-UAC 0.2.2 删除 UI 和设置默认的 irWorkspace，忽略历史字段，使用 Magpie 标准 ir-bridge 发现；源码构建及 80 项测试、离线包安装/payload/Cordis/SDK/Desktop 等价门禁通过。真实本机官方 CLI 更新尝试一次遇到 `ERR_PNPM_NO_OFFLINE_META`（devtools-protocol 元数据缺失），没有绕过供应链政策或转在线重试；profile 四个配置文件和其它插件版本未变，实际安装仍 0.2.1。
- 旧 `magpie-image-normalize@1.0.0` 的唯一注册已删除，54→53，其它条目/lockfile/IR集成实现未动。9 个文件可恢复移至 Magpie `.trash` 隔离目录，逐文件哈希一致；真实 `magpie plugin list` 无旧条目或加载错误。

- 单次真实三轮尝试在首题停止：私有 status 的挑战原文与网关 request-archive 原文精确匹配；该请求 agent 为 deepseek-chat、路径 `/v1/messages → /v1/chat/completions`，HTTP 403（上游 API 令牌余额受限），不是本轮 499。只发首题，无自动重试或后续题；真实三轮成功及参考库命中未验证。不能把离线九题成功当成实机成功。
- 补修失败进度：未发出的八题由 runner 标记取消，但 UI 已完成请求数按实际 dialogue done/failed 计算，不再显示 9/9。错误只展示白名单 code 与有效 HTTP 数字，不回显上游任意正文。

## 发布记录

- 0.9.3：修复中间件 Node 依赖导致整份未加载；精确终端回执落盘移到 Node 服务；图片失败/并发/MIME 边界；双侧最近显式测试共享显示及 5 秒可见轮询。实机 `magpie plugin list` 已无加载错误并列出完整钩子/策略。

- 0.9.2：修复用户本轮报告的七项问题。
  - 指纹 499 的真正根因（已实证，不是猜测）：magpie 的插件宿主是所有插件共用的
    一个 Bun 进程，**只要 `plugins.json` 变了，magpie 就重启它**，在途的
    `plugin://` 供应商请求立刻死掉，magpie 把它记成 499「the agent canceled the
    request」。受控实验：写 `plugins.json` → 宿主重启 1 次；写插件目录里的
    `routing.mjs` / `page/*.js` → 宿主重启 0 次（各 35 秒对照）。
    所以修法是让这一轮能扛住重启：`RETRYABLE_HTTP` 加入 499，并识别
    「plugin host / context canceled / agent canceled」这类文本，标成
    `hostrestart` 可重试；宿主重启不是瞬时故障，重试延迟设 3 秒起步
    （日志里 magpie 退避常见 13 秒一轮）。用户主动取消仍走 cancelled 分支，不重试。
  - 多账号额度：`syntheticAccounts` 以前只挑权重最高的一个账号，多账号供应商
    其余账号的额度在界面上直接消失。现在返回全部账号并逐个出行。
    实证：`mclaw` 两个账号（151\*\*\*\*9830 剩 499595、159\*\*\*\*6373 剩 0）
    各占一行；`xingchi` 两个账号分别只剩 `gpt-6.1-sol` 与 `gpt-6.1-sol,gpt-6-astra`。
  - 账号专属模型：`buildRows` 以前把供应商级 `models` 原样发给每个账号。现在优先读
    账号自己的 `acct.models`（再退 `providers.json` 的 `accountModels`），
    账号1 只能用 A 就只显示 A。
  - `-plugin` 后缀：`kira-plugin`/`qoder-plugin`/`qoder-cn-plugin` 是 magpie 里
    已经没有账号的旧插件 ID（网关 `/v1/magpie/accounts` 返回空、usage 各只有 4 条，
    而 `kira` 867 条、`qoder` 2838 条）。权威条目是不带后缀的那个 ID，
    现在直接跳过这些死条目，显示名改为「当前 ID → 去掉 -plugin → providers.json → ID」，
    所以界面上不会再出现带 `-plugin` 的名字，也不会再显示这些死条目的模型。
    实时数据：行数 51 → 48，`-plugin` 行 0。
  - `deepseek-flash` 这类通用 ID：模型库没有发布日字段，按 ID 里的版本号与日期段
    比大小挑同族最新（v4.1 > v4，-1017 > -0731 > -0423）。`deepseek-flash` →
    `deepseek-v4.1-flash-1017`；带版本号的查询仍然精确命中，不会被偷偷改价。
  - 内置 Smart 默认步骤换成维护者当前在用的五条（先用快过期/快重置的额度，
    再按总可用量兜底），其他人装完默认就看到同一套。测试断言同步更新（8 条 → 5 条）。
  - 双向连通：健康接口新增 `proofAt`（最后一次真的拿到对方回显的时间）。
    灯不再只认 15 秒内的往返——DSH 每 4 秒心跳一次，任何一轮稍慢灯就闪一下。
    现在任一侧测试成功都记 2 分钟；DSH 侧 `status()` 同步读 `proofAt`。
  - 上游异常避让落盘：`markGuardHit` 以前只改进程内存，宿主/网关一重启，
    「这个模型坏了」就没了，下一次「继续」又会先撞同一个模型。新增
    `lib/avoid-journal.mjs`（只记 provider + model + 截止时间，带 TTL，
    写插件目录、不碰 magpie 配置），`refresh` 时并进 `DATA.avoid`；
    排序上 `order()` 早已把避让项放在整份列表最后（`kept.concat(deferred)`）。
  发布前验证：`node --check` 全通过；全量 `test-*.mjs` 0 个失败文件
  （新增 `test-v092-fixes.mjs` 27 项断言）；DSH-UAC `node --test` 67 项全绿；
  实时核对：0.9.2 宿主启动后行数 51 → 48、`-plugin` 行 0、mclaw 2 账号各自额度、
  xingchi 按账号分模型；桥接健康 `version 0.9.2 / connected true / proofAt` 有值。
- 0.9.1：提交 `da472eb`，标签 `v0.9.1`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.9.1
- 0.9.1：修复用户报告的四个问题。
  - 上下文压缩模型：保存时先把压缩组的 `members` / `placed` / `match` 全部清空，
    再写本次勾选的模型；被删掉的模型不再残留。同时剔除已经失效的引用
    （供应商关掉、模型改名后页面渲染不出来，用户没法取消勾选的那部分）。
  - 供应商显示名不再写死：删掉 `LEGACY_PROVIDER_DISPLAY` 这张旧 ID → 名字的
    映射，改为从 magpie 自己的数据推导（先查当前 ID，再去掉 `-plugin` 后缀查新 ID，
    都没有才用 providers.json 里的名字）。QwenWork 已关闭却仍显示，就是因为它被写死了。
  - 指纹测试：修掉了把磁盘写入异常当成「中止信号」的 bug（`ac.abort('storage error')`），
    它会在请求发出后立刻掐断请求，magpie 侧就记成 499「the agent canceled the request」；
    同时修好了按「取消」完全没反应的三处短路（页面阶段判断、终局先于取消判断、
    宿主启动闸门挡住取消）。
  - 界面文案：去掉指纹、参考库、能力指数、宿主、续航、归一化、折算等术语，
    改成识别、参考数据、能力评分、插件后台、可用量、统一换算、换算等说法。
  发布前验证：`node --check` 全通过；`for f in test-*.mjs` 50 个全绿（连跑两轮无波动）；
  `node research/verify-v09.mjs --staged` 49 项全绿；
  真实网关端到端跑完一轮指纹测试（3/3 请求拿到真实答案，10.7 秒，全程无 499）；
  真实取消测试 43 毫秒落到 cancelled，终局互斥保持。
- 0.7.6：提交 `19d0727`，标签 `v0.7.6`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.6
  发布前验证：`node --check` 全通过；全量 `test-*.mjs` 全绿；GitHub `releases/latest` 返回 `v0.7.6`。
- 0.7.5：提交 `c6558bb`，标签 `v0.7.5`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.5
  发布前验证：`node --check` 全通过；test-v05-* / test-v07* / test-v075-* 全绿；
  真实 magpie 账号目录只读核对 preflight 正常；离线界面探针确认勾选不重画、不写 options。
  推送时发现本机 git 代理（127.0.0.1:7890）未启动，直连 GitHub 成功，未改动任何系统设置。
- 0.7.4：提交 `89d904f`，标签 `v0.7.4`，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.7.4
- 发布前验证：`node --check` 全通过；`for f in test-*.mjs` 全绿；真实配置只读核对 `select 46 / easy 25 / design 8 / code 33 / write 13 / vision 46`（随 providers.json 变化）。
- 已推送 `main` 与标签，GitHub `releases/latest` 返回 `v0.7.4`。

## 0.9.5 调用限制与路由生效范围

用户要求（原话）：

> “模型列表里加一列调用限制，能直接看到并改这个模型是不是只用聊天。”

> “仅聊天的模型不要搞路由组的方式了……路由前就先把该模型移到队尾。”

> “设置里给这几个功能加一个生效范围，默认全部生效，可以改成只在 IR 的路由方式里生效。”

### 做了什么

- 模型表新增「调用限制」列（第 8 列），值只有「全部 / 仅聊天」，就地切换写回插件设置。
- 仅聊天是**模型级**限制，键为 provider|apiId，不绑账号。中间件在 onRequest 里先清空本轮的 CHAT_ONLY 表，再按目标路由组把仅聊天模型逐个 markChatOnly()；order() 排完序后统一把它们挪到队尾。不改写 body.model、不新建路由组、不写 providers.json——后者会和 filememo.Watch 的异步重载抢文件，出现「刚写就被旧值覆盖」的竞态。
- 路由生效范围四项：调用限制、上下文压缩、上游异常处理、图片预处理。默认 all / all / ir / ir，与旧行为一致；改成 ir 时只有 IR 生成的路由方式里生效。
- 生效记录由宿主从 request-archive/YYYY-MM-DD/*.json 反推：归档里的 request.body 是中间件处理之后的请求体，是唯一能证明中间件真的改了什么 的持久证据。新增 lib/activity-scan.mjs 增量扫描（60 秒节流、单次最多 40 个归档、单文件 >4MB 跳过、坏文件不中断、游标存 .ir-activity.json），refresh() 里写 log.op("activity.<feature>")，页面读最近 10 条。
- 压缩组清理改以 providers.json 的 providers[].models（用户勾选的启用清单）为准；plugin-providers.json 只是型号表，里面含大量已下架条目，拿它当启用清单会漏删。

### 错误码收敛（与 0.9.3 的避让逻辑配套）

- lib/upstream-guard.mjs 与 lib/bridge-protocol.mjs 的默认状态白名单统一为 400/401/402/403/404/406/409/422。
- routing-core.noteUsage() 对 0 / 408 / 429 / 500 以上直接返回：这些情况 magpie 自己会换下一个候选，插件再插一手只会让好模型被无谓地排到队尾。
- recordActivity 同样不再把 408/429/5xx 记成「上游异常」。

### 发布前验证

- node --check host.js 与 page/app.js 通过。
- 全量 test-*.mjs 54 个文件 0 失败（新增 test-activity-scan.mjs，27 项断言，覆盖压缩 / 断流 / 调用限制三类事件与游标、坏文件、超大文件跳过）。

### 发布

- 0.9.5：提交 549c608，标签 v0.9.5，Release https://github.com/yuexian7/magpie-ir/releases/tag/v0.9.5
- 本机安装：备份 backups/before-095-1796992481267，12 个文件与源码哈希逐一比对一致，package.json 版本 0.9.5。
- 推送时沿用免代理直连（git -c http.proxy= -c https.proxy=）；未改动任何系统代理设置。

## 0.9.6-preview.1：独立预发布

> “发布试试吧，但是GitHub上release记得保留旧版本”

- 0.9.5 的请求钩子与策略不是同一个运行时；上述 `CHAT_ONLY` 的设计没有执行请求级排序。匹配成员也曾漏记。新 IR 按真实成员生成名单，调用配套网关提供的请求级置后接口；纯聊天、指定规则、亲和和兜底保持原意。
- 固定上游 v0.1.6211（20c5993e），对照同一生成插件：旧网关工具请求仍走 A；原型普通 A、工具 B、再普通 A、B 返回 500 时回退 A。未改上游异常恢复机制。
- 本次仅发试用版：新标签、新 release，稳定主分支、旧 release 和 Latest 不改；不自动更新正在使用的安装。已知验证缺口和使用/回退步骤见本次 release 说明。
- 最终 IR 全量门禁 57 个文件中 5 个失败（4 个异步/宿主测试、1 个浏览器用例超时），核心调用限制及发布守护通过；公开试用说明保留此限制，不称完整发布验收通过。
- 发布兼容性回归：DATA 测试改为读取真实生成的单行 JSON，不再假设策略导出紧邻；版本测试接受受限 preview 格式并仍校验 host 一致；取消测试用三个实际 HTTP 完整请求建立事件屏障后取消，释放并收集迟响应，保留无后续轮次断言，不改指纹生产实现。

## 已知限制

- `rules`、`weights`、`effortMaps` 必须按 JSON 填写，页面与宿主都会校验；不合法时整次批量修改不写盘。
- 指纹测试速度取决于上游；0.9.4 用独立后台浏览器加载内置聊天网页，通过专用 Messages 链路采样；固定账号，失败不自动重试，可取消。
  preflight 需要 magpie 提供 `/v1/magpie/accounts`；旧版本 magpie 返回 404 时会提示升级，不会退化成自由路由。
- 页面只读静态文件；新版本第一次刷新由宿主重建 `data.js`，旧数据里的 0 会在这之后消失。
- 压缩规则的预勾选只认当前仍启用的模型；规则里引用了已停用模型时不会预勾选，也不会在写入时带上。

## 2026-12-13：0.9.7 修复（进行中）

- 用户要求撤下 0.9.6 试用、恢复续航估算/模型指纹名称、修复默认颜色和表格分隔。
- 2026-12-13 已删除 GitHub v0.9.6-preview.1 Release，私有备份保存其元数据；旧稳定版本保持不变。
- 新增真实模型排名与统一参考：自动最多五项，未知条目按可用能力/上下文及名称相似度挑参考；自动匹配不是身份认证。为空库不能伪造数据。
- 续航表模型菜单支持全库供应商/名称搜索、恢复自动，指纹选择共用模型级 actualModels。
- 路由组改为全部现有组；添加标准模型草稿保存后以 provider/apiId 加入；每次刷新补充新增匹配；写前比对、备份。
- 仅聊天回到独立工具路由组机制，不依赖试验网关 deferModel；普通请求仍用原组。
- 指纹 SSE message_stop 后继续读取 EOF，避免提前取消 reader；原 499 模型 100milionseek 单次实测 30 秒超时而非立即取消，不能称完整实机三轮通过。
- DSH 实际为 0.3.0-rc.1，旧 SDK 精确 peer 造成拒绝；更新 0.3 官方 SDK 并扩大受支持范围。

- DSH 0.3.0：80 项全绿，tarball 离线安装和真实 SDK/Cordis 通过。IR 全量本轮 57/58，quota-parse 单独复跑 37/37 通过，记录为波动而非掩盖。
- 视觉核验发现子列线过弱和箭头换行，已改实体边框并固定箭头；完整交互浏览器验收尚未完成。

- 最终精确 Git 暂存树门禁：93 项语法检查通过，58 个测试文件 failed=0 skipped=0。指纹设置真实模型时必须先解析为模型库条目，并标记脏键以防静态数据覆盖。

- 最终复核（索引缓存与指纹 API 键修正后）：精确暂存树门禁 SUMMARY 58 failed=0 skipped=0，SYNTAX 93 PASS。DSH 0.3.0 已发布并核对最新与资产哈希。

## 2026-12-13：0.9.8 六项反馈修复

用户要求：续航每行每列分割线常驻，所有文字组件垂直居中左对齐；模型搜索按最新发布时间；展示最高匹配度五个模型；路由组全部公开设置可修改、隐藏组不展示、右侧原生启用开关、按供应商连续多选模型；指纹默认一轮三请求并分析404；设置两栏长度均衡；修改后上传GitHub。

- 分割线根因：末尾CSS把单元格阴影统一设为none，遮住行上横线。改为每个实体/sticky单元格自己绘制下边和右边实体边框；控件与文字垂直居中左对齐。截图检查横竖线完整且无明显溢出。
- 前五候选根因：resolveRealModel虽已实现却未在宿主调用，页面读不到realModelCandidates。宿主现在输出候选与参考模型；匹配顺序不按发布日期覆盖，只有搜索结果按发布时间倒序。
- 单组公开设置可修改（名称、成员、排序、全部原有公开字段），显式空值允许清空，整数/列表/JSON校验，设置及选择同次保存。右侧开关写原生disabled；隐藏组在宿主与页面均过滤。
- 添加模型按模型库供应商分组，供应商按最强模型能力、最新发布日排序，复选框连续勾选不关闭，点完成才关闭。原始provider/apiId仍用于路由，不拿标准库ID请求。
- 真实404存档：原BaiLu、ddesign请求在聊天页chatModel层被换成monkeycode/deepseek-flash；原账号pin不服务这个默认模型，ms=0且无upstream。原因是路由组unlists把目标从聊天页目录收起，cookie被忽略，并非上游404。
- 指纹在发题前读取真实聊天目录，目录内保持聊天专用消息路径；被收起模型仍在同一隔离后台浏览器页面显式POST /v1/messages，避免chatModel改名。固定账号、串行、失败无重试、取消不变。默认一轮三请求，已有有效手动轮数保留。
- 两个原失败模型实机短请求成功：ddesign/gpt-6.1-sol约2154ms，bailucode/bailu-2.9-preview约6563ms；无404且返回model匹配。仅短连通测试，不能称完整三题指纹成功。
- 设置页显示后按卡片实际高度分配两栏，保留完整卡片与滚动位置；隐藏页首次测量为0的问题通过进入设置时重渲染解决。
- 验证：59个测试文件全通过；新增真实Chromium离线测试覆盖未列出模型显式路径、响应模型不符、原账号pin保持；单组宿主测试覆盖改名、清空、窗口归零、原生disabled。

- 最终复核曾发现旧test-v072-resume夹具缺少新增加的聊天目录GET端点，导致预检正确关闭而产生11条级联失败；补齐真实目录夹具后56/56通过。再次全量59个测试文件FAILED=0；不是忽略失败或仅复跑后宣称全量通过。

## 0.9.9：布局、模型选择与 499 恢复

- 页面占满插件可用宽高，设置页去掉 1080px 限宽。模型名称与 ID 各一行省略，悬停含完整原始名称、ID、自动匹配和当前比较模型。
- 真实模型候选与搜索结果显示绿色自动匹配勾。菜单自身滚动不关闭，新增内容后重新校准视口位置，关闭时清理专用样式。
- 规则能力档位：强 ≥80、中 70–<80、弱 <70；实际策略与前端预览同步。
- 添加模型默认最近四个日历月（缺日期或未来日期不算已发布），搜索不受时间限制；已有组成员不筛掉，显示“原始模型 ID · 供应商名称”。
- 内置聊天 transport 识别 HTTP/SSE 499 或明确后台中断，保留同一账号 pin、模型和题目，退避重试一次；任意 retryable 标志、超时、网络错误、拒绝、模型不符不会重放。用户取消仍立即中断，晚到结果丢弃。
- 验证：60 个测试文件全部通过；新增隔离 Chromium 测试覆盖 499→成功、499→499、401不重试，验证请求数量和原题/pin/model 不变。1600×1000 的真实页面 DOM 验证通过 8 项布局/省略/菜单滚动断言。
- 未运行真实收费模型完整指纹轮次，不把离线回归等同于真实上游可用性。

## 0.10.0：即时模型反馈、路由草稿、可靠下载与 Desktop 认证

真实安装Host刷新：49行、7组、17原生设置项，547条模型库ready且token匹配；刷新未改providers.json。清理ir-tools-select/design/vision前已保存完整配置备份。

DSH真实403原因：缺少connection.authentication注入；Desktop owner Peer不同于browserPeer。保留loopback、authority、origin、owner认证及写操作头。真实按钮生成DSH发起01:29:42共享通过记录；81项测试与release离线包验证通过。

请求归档中group/vision图片提示为供应商自动登录emoji验证码，并非指纹数字题。指纹不再重试或直接兜底/v1/messages；真实完整付费轮次仍未测。

实测短请求：ddesign/gpt-6.1-sol、bailucode/bailu-2.9-preview均HTTP404，未重试。原错误说明X-Magpie-Account对应账号不服务聊天页实际所选模型。原生chatModel仅接受catalogFor可见模型，隐藏成员会退回默认；不得通过直接API兜底伪装成功。

## 2026-12-15：0.10.1 模型指纹的账号与模型不匹配

用户反馈：「模型指纹测试还是有问题，完全没发出请求」。要求经 GitHub 发布、从 Magpie 插件已安装页检查更新，再多轮手动操作验证，避免网关重启中断会话。

- 0.10.0 在真实界面重现首题 404。账号目录能请求所选模型，聊天目录却没有该供应商。上游 chatModel 忽略未列出的 Cookie，且不读外层 body.model，导致默认模型与原账号限定冲突。
- 原先 explicitModel 只影响响应校验，未改变路径。恢复在第一题前选择同源 Messages 入口，并只给聊天专用接口传标题等选项。不是失败后重试；保留账号预检、隔离页面、串行、取消和模型校验。
- 回归网关按 Cookie 和聊天目录选模，设置另一供应商的同名模型为默认。旧实现稳定复现账号不符。检查目录内外路径、完整及短响应 ID、跨供应商响应、404 只发一次及账号头。

## 2026-12-15：0.10.2 采样启动避开宿主重载

- 0.10.1 通过 GitHub 发布并从已安装页底部检查更新安装。网关进程保持不变，但两次真实按钮测试中，选项保存后的旧宿主与采样进程在约四秒内共同退出；正确模型第一题留下 499。
- 每个宿主对新 intent 等待六秒，退出即撤销待启动任务。定时器执行前重新读取当前 token 和取消意图。只延后尚未创建 request.json 的新请求，已有请求不会重发，显式取消仍立即处理。
- 补充离线实机 Chromium 生命周期测试：旧宿主退出前零发题，新宿主接手同 token 只发一轮；启动等待期间取消后零发题。

## 2026-12-15：0.10.3 生产宿主缓冲

- 0.10.2 实测：Kira 第一次三题成功、HTTP 200、已比对；第二次同账号独立测试在约二十二秒才发生宿主替换，第一题被中断。六秒只能覆盖通常重载窗口，不能据单轮成功宣称稳定。
- 生产 Bun 宿主的等待改为三十五秒；离线 Node 宿主保留六秒，取消、终局、旧请求和不重放门禁不变。原供应商实际返回需要关联外部账号的 403，保持独立记录。

## 2026-12-15：0.11.0 模型管理与测试优化

用户要求：模型库刷新时间与数量变化、数据截止日期；刷新重评估默认真实模型并保留人工覆盖；供应商全选/展开单选及自动添加新发布模型；能力和价格分界可配置并显式保存；优化后台创建对话，完成后发布 GitHub。

- 模型库旧时间来自页面优先旧 data.js；ready 仅通知不拉取。现在优先较新成功任务元数据并重新读取数据，记录 previousCount/countDelta，显示与上次一致/增减及源 dataDate。首次与七天自动下载恢复，独立下载仍保留旧缓存与有界重试；只有数据和中间件成功发布、签名匹配才标记已应用。
- 默认匹配每轮由宿主重新评估并输出独立 automatic 条目；手动覆盖保持。恢复默认清理 provider/API、provider/内部ID、账号旧键三种覆盖，立即采用当前自动结果；供应商上下文与库价格/能力即时更新。
- 选择框默认供应商折叠，供应商全选包括旧模型，可展开单选并显示半选。自动新增按模型库发布厂商+已知ID快照，保存时记录当前库，后续刷新只补新ID；组原始成员和插件所有权、仅聊天/图片过滤保留，写前备份与并发检查。
- 分类采用共享纯模块，浏览器镜像与中间件/方案预览共用。默认能力强≥80弱<70、价格贵≥0.2便宜≤0.03缓存读取美元/百万token，支持独立等号与输入/输出价；草稿修改出现保存，保存后统一生效。旧批量能力75/65与规则80/70不一致，本轮统一为规则现行80/70。
- 指纹测试原stage长期停bank、错误被泛化，每题轮询固定2秒。现在分开账号预检、参考库、浏览器/CDP/页面/目录阶段，目录GET有界取消，结果轮询250毫秒，保留固定账号/模型、失败不重放、取消即时。生产35秒宿主保护不盲降，明确等待尚未发题。
- 测试夹具 plugins.json 保留 disableModelLibrary，避免离线刷新测试意外启动自动下载并占用临时目录；生命周期取消/重测已通过。真实收费模型完整轮次未测；浏览器桥接扩展未连接，不能声称真实安装GUI验收。离线设置页截图确认四行分类控件、价格来源、无改动隐藏保存按钮的布局正常。最终独立审查修复了陈旧下载权威任务卡死与页面自动匹配覆写供应商价格两项阻断，并新增针对性回归。

## 2026-12-16：路由组模型数又只有第一个组有（0.10 原生编辑面板）

用户原话：

> “又只有第一个路由组有模型数，后面全部 0。”

### 根因（真实数据实证，不是硬编码显示）

- 宿主侧一直是好的：0.7.4 起 `previewGroups` / `currentGroups.modelCount` 就用
  `members ∪ placed（旧数据）∪ match` 解析真实成员。已安装的 0.11.0 实时 `page/data.js`：
  `select 54 / easy 33 / design 15 / code 40 / write 17 / vision 54 / ir-compress 20`，
  与 `previewGroups[].models.length` 逐个相等；`renderCurrentGroups` 引用的 `modelCount` 也没问题。
- 坏在 0.10.0「原生组编辑」重写的 `page/app.js` 里的 `groupDraftView`：它把成员算成
  `members ∪ placed`，只把「添加模型」勾选映射进来的模型并进去，**完全没读 `match`**。
  真实 providers.json 里 `easy/design/code/write/vision` 都是 `members=[]、placed=[]、match` 非空，
  于是除 `select`（placed 41）之外全显示 0；`ir-compress` 显示 23（把 3 个已失效成员也算上）。
  这不是 magpie 丢模型，也不是数据没刷新，是页面自己不看 match。
- 顺带查出三个同源问题：
  1. 过滤开关（禁止添加仅聊天 / 仅添加图片）被当成「删除条件」：宿主 `reconcileSelectedModels`
     和页面都会把 magpie 自己点名的仅聊天/纯文本成员藏掉或保存时删掉，与「禁止**添加**」的文案相反；
     宿主还会把被过滤的模型写进持久 `excluded` 表，取消勾选后也回不来。
  2. 保存用 `v.refs`（页面显示集合）过滤 `members/placed`：一旦把匹配成员并进显示，
     保存就会把 match 匹配到的模型写成手写 members，并记进插件所有权，组从此不再跟规则变化；
     嵌套组引用（`group/<id>`）也会因为不在显示集合里被误删。
  3. `placed` 里的内部 id 没有按别名归一化，点名顺序会丢（真实 select 的 placed 用 apiId，暂无影响，
     但嵌套/别名数据会排错）。

### 修复

- `lib/route-preview.mjs`（共享解析）：
  - `resolveGroupEntries` 每条成员带 `source`（`named` / `match`）与 `covered`（是否也被匹配规则命中）；
  - `previewGroups` 输出 `models[].source/covered` 和组级 `staleMembers`（members 里当前目录没有的点名条目），
    `staleMembers` 只从 members 统计，不把 placed 里的过期顺序当成员；
  - `flattenGroup` 给嵌套组展开的模型标 `source: "group"` 并保留 `via` 子组名；
  - placed 排序前先按别名把内部 id 归一到 apiId，点名顺序不再丢。
- `page/app.js`：
  - `groupDraftView` 直接读宿主 `previewGroups[].models` 作为组卡片成员（match/嵌套组都在里面），
    旧宿主没有 previewGroups 时退回 members∪placed，不再自己数 members+placed；
  - 芯片按来源分类：点名成员可 ✕；**也被 match 覆盖的点名成员不给 ✕**（删了下次读组还会被规则匹配回来，
    提示改用「停用成员」）；匹配成员提示改规则/停用成员；嵌套组模型提示去 magpie 改子组；本次勾选的模型提示去选择框取消；
  - 过滤开关只作用于本次勾选新增的 `picked` 模型；已有 members / match / 嵌套组成员永远照常显示，标题数量保持真实；
  - 卡片模型数 = 解析后的成员数；`staleMembers` 用一句话提示「另有 N 个成员当前不可用」，不擅自删；
  - 保存：新增 `groupKeptRefs`，`group/<id>` 引用和 magpie 原生成员原样保留，插件以前加的模型只在仍勾选时保留，
    ✕ 掉的删除；match 成员绝不写进 members/placed。✕ 一个同时被勾选的模型时同步取消勾选，避免宿主保存又加回来。
    删除/所有权/勾选对照先把 provider/内部 id（含 effort 后缀）归一到 provider/apiId；写回保留 raw 引用。否则按钮存 canonical ref 却删不掉 raw alias。
- `lib/group-models.mjs`：`reconcileSelectedModels` 的过滤只限制 `selectedOriginalRefs`（新增），
  不再拿 `acceptable` 删除原生成员；`excluded` 不再参与匹配（它只可能是旧版自动写入的，没有用户入口）。
- `host.js`：组保存不再把过滤结果累加进 `groupModelFilters[id].excluded`，只保存 `noChat`/`imageOnly` 两个开关。
- `test-v0110-groups.mjs`（新增）：多组 match / 嵌套组 / 旧 placed 数据 / 内部 id 别名 / free: 与 re: / 循环引用 /
  失败点名成员 / 严格模式 off / 过滤只限制新增 / 保存不污染 members 与所有权 / host 不写自动排除表。

### 真实 counts 验证（只读 providers.json + 已安装插件 data.js，不输出任何账号凭据）

| 组 | 0.11.0 宿主 modelCount | 修复前页面 | 修复后页面 | 来源 |
| --- | --- | --- | --- | --- |
| select | 54 | 41 | 54 | 点名/placed 29 + 匹配 25（12 个 placed 条目已下架，保留不删） |
| easy | 33 | 0 | 33 | 匹配 33 |
| design | 15 | 0 | 15 | 匹配 15 |
| code | 40 | 0 | 40 | 匹配 40 |
| write | 17 | 0 | 17 | 匹配 17 |
| vision | 54 | 0 | 54 | 匹配 54 |
| ir-compress | 20 | 23 | 20 | 点名 20（另有 3 个成员当前不可用：atomcode/coarena/sean） |

- 页面卡片数现在与宿主 `modelCount`、预览路由顺序逐个一致；验证脚本在临时目录 `research/_scratch/`（不提交）。
- 全量 `test-*.mjs` 67 个文件 0 失败；`node --check host.js / page/app.js / lib/*.mjs` 通过。

### 以后注意（防回归）

- 组的成员永远按 magpie 语义算：`members`（点名）∪ `match` 匹配到的（按目录顺序）∪ 旧数据 `placed`；
  嵌套组继续展开。**placed 只是顺序，不是成员清单**；成员数不能只数 placed/members。
- 页面不要自己重新实现一遍 match 解析：直接用宿主 `previewGroups`（同一共享模块），页面只负责显示与草稿。
- 原生单组卡片 schema 不含 match/off；批量设置可提交 match/off，但草稿阶段不实时改成员/模型数，保存成功并拉取宿主新数据后重算。本轮不扩展实时 match 编辑预览；off 是停用成员不是删除成员，组成员数不应扣减。
- 过滤开关是「禁止添加」，不是「删除」：只能影响新增 picked 模型，不能藏或删 magpie 的现有 members / match / 嵌套组成员；
  也不要把过滤结果写进持久排除表。
- 保存只写手写成员：match 匹配出来的模型绝不写进 members/placed，也不记插件所有权；嵌套组引用必须原样保留。
- 被 match 覆盖的点名成员不能靠删 members 停用，要引导到「停用成员」或改规则。
- 验证组数时用已安装插件的实时 data.js，不要用仓库里旧版本生成的 page/data.js（它可能停在 0.7.3）。

## 2026-12-16：模型库永久更新与取消（0.11.1）

用户要求：“模型库的数据怎么一直显示在更新中？更新时加个按钮取消，取消仍用原数据；接口新增数据截止日期直接使用。”

- 真实安装证据：权威 .ir-library-job.json 已是 error，token=1797344135146、updatedAt=1797350886144；page/library-progress.js 同token仍为 downloading、updatedAt=1797344142890。page loadJobs 无条件拿旧进度脚本盖新 jobs.js，造成失败已发生但页面永远显示更新中。不是接口一直返回更新中。
- 直接请求源接口成功：HTTP200，12,587,288字节，549个模型，dataDate=2026-12-15，updatedAt=2026-12-15T16:07:48.486Z。截止日期只用dataDate，更新时间不能推断截止日。归一化剔除能力证据等大字段后约435KB，保留16MB上限。
- 更新中显示取消按钮，页面立即恢复已取消并继续显示旧缓存；取消选项经宿主写跨进程标记，worker AbortController中断网络，缓存临时写完成后最终提交仍核对取消/最新token。取消不重算、不应用新增模型、不改旧缓存内容和时间；手动刷新可以重新开始。
- worker与宿主所有权威job读判写、进度文件、缓存提交使用同一跨进程互斥；锁touch/release/stale回收也序列化。采用每个操作自己的owner ticket，仅清理自己的ticket，死PID被忽略，避免短命宿主被杀后永远卡住。总时长120秒、停滞30秒，失败明确终态。
- 页面按updatedAt选择新状态，终态不能被同token迟到下载状态降级；宿主写终态时同步权威job与页面进度。取消与新token不能被旧worker进度覆盖。
- 回归：test-library-cancel真实12.5MB独立worker取消，检查旧缓存逐字节、mtime和size不变，成功后549条及fetchedAt/dataDate，网络挂起有界退出；test-library-race真实两进程抢stale锁、迟到touch/release、死亡guard恢复、旧进度与取消/新token竞争；test-library-refresh新增宿主取消零run/零spawn。
- 每次修改库任务必须同时检查权威job、jobs.js和library-progress.js，绝不能只看phase选旧脚本；新功能需要穿过跨宿主取消、旧token迟到与真实并发IO测试，不仅断言纯函数。

## 2026-12-17：模型库刷新一直保留12月13日（0.11.2）

- 用户已安装0.11.1，真实缓存最后修改2026-12-14 18:12:35、dataDate仍2026-12-13；最新任务token1797446835158，pid15852，receivedBytes=0，约94.762秒后被宿主写“下载进程中断或超时”。旧缓存保留本身正确，错误在下载进程为什么退出。
- 插件下载函数直接请求真实接口2.564秒成功：12,685,592字节、552条、dataDate2026-12-16、updatedAt2026-12-16T16:07:48.499Z，排除接口返回旧数据。
- 隔离目录保持父进程等待子进程，真实worker仍exit1；开放stderr后捕获Windows EPERM rename：.ir-library-job.json.<pid>.<time>.tmp替换.ir-library-job.json失败，栈在worker atomic/queue/withLibraryGuard。旧atomic没有宿主已有的Windows有界退避；onProgress里的void queue Promise拒绝未立即处理，导致Node因未处理拒绝退出。此前stdio ignore吞掉根因，宿主仅95秒后报通用超时。不是Bun找不到node，也不能凭父子进程猜测“被父进程杀”。
- 修复worker EPERM/EBUSY有界重试，进度Promise立即接住拒绝，提交缓存前检查进度写入错误，永久IO故障明确终态/独立进度错误而非静默死亡。所有fallback仍需跨进程guard保护，不能覆盖新token或取消。
- 修复后同一真实Magpie Bun1.4.4父进程启动Node worker：exit0、ready、552条、dataDate2026-12-16、12,685,592字节，锁正常释放。用户实际安装目录已备份并局部替换worker，缓存由547条/2026-12-13更新到552条/2026-12-16。取消、迟到结果和旧缓存保护专项保持通过。
- 全量门禁还复现锁竞争的旧时钟问题：等待guard前采样的now可能早于已拿锁者的beatAt，误判活锁为未来/失活。acquire在guard内重新采样时钟，新增传now=1仍不可抢活锁的确定性回归。
- 每次涉及独立worker必须运行真实接口+真实宿主启动链，至少一轮开放stderr确认实际退出码；模拟HTTP服务与纯函数全绿不能证明Windows文件替换无异常。任何void异步任务必须立即处理拒绝，进度文件也需Windows原子替换退避，不能只给主缓存加重试。

## 2026-12-22：0.20.0 八项需求改造（按需连通、数值出处、设置重排、内置方案）

本轮是用户一次性提出的 8 项需求的整体改造。原则：状态必须如实、请求必须按需、数值必须有出处。

### 1. 模型库刷新：页面永远「和上次一样」/ 一直更新中

- 真实安装证据：worker 下载成功后，进度文件写入失败（Windows EPERM/EBUSY）被当成致命错误；失败终态又走同一条被占用的原子写入，宿主只能等满 180 秒写「下载进程中断或超时」。stderr 为空、锁已释放、pid 已死，用户在页面上只看到旧数据。
- `lib/library-worker.mjs`：进度/展示写入失败只记 op 日志并继续下载；终态独立重试（5 次退避）；权威 job 全写失败时改用 `page/library-progress.js` 兜底，仍受单调闸门保护。
- `host.js`：worker `exit`/`error` 立即写终态（带 exitCode/signal/stderrFile/failure）；重启后锁不存在、锁属于别的 token、pid 已死 → 下次 boot/tick 立即判错；锁匹配但心跳停超过 60 秒才判失联；错误文案包含锁状态、pid、失联秒数。
- 自动重试：仅非取消的 `phase=error`，30 秒后一次，token 递增、attempt=2；手动刷新优先；第二次失败不再重试（自动刷新进入 30 分钟冷却）。
- 页面：`jobs.library` 用 `finishedAt ?? updatedAt` 显示成功/失败时间，失败保留旧缓存统计并注明；不再把 `fetchedAt` 当刷新时间。

### 2. DIC 连通与模型列表：按需、一次、可缓存

- 根因：`bridgeWatch` 每 5 秒无条件 health/status/catalog，`jobs.bridge`/`jobs.fpCatalog` 反复改写导致页面重画闪烁；页面还有 45 秒过期把已连接判成「未确认」。
- 改为本地连通缓存 `state.bridge {connected, peer, checkedAt}`：启动时已连通就不再发健康检查；未连通 1 秒重试（`bridgeLastAttemptAt` 节流），连上即 `clearBridgeRetry`；只有 `options.irBridgeTestAt` 新 token 才跑一次真实往返。
- 真实请求（指纹启动/查询/目录）失败时 `bridgeConnectionFailed` 回到未连通并恢复 1 秒重试；业务性 4xx/忙碌不算掉线。
- 模型列表：`options.irFpCatalogAt` 新 token → 请求一次，非空才原子写 `.ir-fp-catalog.json` 并发布 `jobs.fpCatalog`；空/失败 1 秒重试，成功后停；`page/data.js` 增加 `payload.fpCatalog`，启动即可用。
- 页面：进入设置页单次读 `jobs`；指纹页目录优先 `data.fpCatalog`，`jobs.fpCatalog.at` 更新时才替换；右上「刷新模型列表」写 token 后最多等 10 秒；每次页面加载只写一次 token。删除所有 5 秒/4 秒轮询与 visibility 监听。
- 指纹启动前的连通等待：缓存已连通直接过，否则最多等 15 秒（1 秒节奏）。

### 3. 指纹页实际模型

- 「将请求」改为「当前设置的实际模型为：」，解析顺序：magpie 已启用模型（续航页 rows→models，排除 off/disabled）→ 模型 id 前缀/DSH provider id → 去 `-plugin`、忽略大小写与 `._/`、去日期/租户后缀后先精确再包含；匹配不到显示 `-`。
- 「设置为实际模型 / 已是实际模型」只出现在能落到 magpie 模型的结果里；写 `actualModels[providerId||apiId]`，同时删 `r.key|model.id`、`providerId||model.id` 两个旧键，再 `touchConfig()`。

### 4. 设置页重构

- 「IR连接（DIC）」独立 section 放在「模型库数据」下方，名称链到 `https://github.com/yuexian7/dsh-ir-connect`；未连通提示需安装；状态灯只在宿主 `phase=error` 时变红。
- `deepsuck.icu` → `https://deepsuck.icu/llm-ranking/`；删除「写入」板块、「隐藏没有数据的模型」勾选项、余额补查与请求存档行。
- 「magpie用量自动刷新」（默认关）：`reason==='manual'` 且开启时，refresh 入口先 `GET 127.0.0.1:<gatewayPort>/v1/magpie/quotas`（60 秒超时，失败不阻断），结束后再采集；boot 不触发。
- 「magpie额度读取」（默认开）：关闭时不产 measured/shared/inferred/cached/ir，样本列为空，只 manual/approx。「IR自动记录额度」（默认关）+ 时效 1/2/3/6/12 个月（默认 3）：每次额度刷新后记录各供应商账户额度，先 prune 再 learn，作为最后一级真实样本兜底。
- 日志：只保留「打开日志文件夹」按钮（写 `options.irOpenLogDir` 时间戳，宿主 `explorer.exe` 打开，不显示路径）；文案改为「记录所有插件动作与时间；上限 10000 条，满了先删最旧的 5000 条」。

### 5. 续航数值来源与算法

- `lib/endurance.mjs`：删除 `MIN_REQ=5`/`REQ_CAP=100` 与 token 单位 `special`；索引保留 180 天，消费全部可用日期。
- 逐请求 credits 优先（perUnit=requestTokens/requestSpend）；否则只看「当天排除决策模型后只剩一个模型且 credits-daily>0」的有效天，每天 ratio=tokens/credits，perUnit=有效天平均；多模型日跳过；倍率推算要求基准带真实样本。
- 每个模型新增 `perUnitSample={tokens,spend,from,at?}` 与 `perUnitSampleBasis`（request/daily/inferred/ir）、`perUnitSampleDays`；非近似来源无样本即降级；估算缓存增加 tokens/spend/basis/days，缺 tokens/spend 的旧条目失效。
- 页面标记只看 `perUnitFinalSource`：manual/approx=（近似）、ir=（IR记录）、其余不标；删除 `fixedPerUnit`/`tokenUnit`/`SAMPLE_SOURCES.special` 与 inferred 星号；样本列优先 `perUnitSample`，IR 样本不并入行级合计。
- 注意：按天平均的 perUnit 不能再乘总耗额反推总 token，`test-rules` 的两条反算断言已按 `perUnitSampleBasis==='daily'` 放行，只校验样本两列非空。

### 6. 续航排版

- 已安装的 magpie 0.1.7042 只有 IR 带 page；`.view` 默认左缩 12px、`body.window .view` 16px，而 `.view.plugin-page{padding:0}` 特异度更低，窗口模式实际 16px。故 `.page` 左右 padding 归零、`.topbar` 左 padding 归零，让卡片左线与 magpie 导航/卡片对齐。
- 行高固定（数据 32px、表头约 46px）、除首列外等宽、全部 nowrap+ellipsis；列宽合计 1128px，默认窗口可见「调用限制」。
- 表头：供应商账号 / 剩余额度 + 副文案 续航tokens / 最快过期 / tokens/1额度；适用额度 select 100% 宽、文字贴左；供应商名按长度缩字号；账号名 `midEllipsis` 保尾 4 位；箭头 padding 收紧。

### 7. 内置方案与压缩键小写

- `lib/schemes.mjs`：`BUILTINS` = smart/top/cheap（steps 6/5/10，按真实配置），`builtin:true`，顺序固定在最前；`RESERVED_KEYS` 大小写不敏感；`normalizeSchemes` 迁移 `Smart→smart`、`builtin-endurance→builtin-smart`、旧自建 top/cheap 收养为内置并保留 steps/enabled；自定义方案仍可删。
- `routing-core.mjs`：压缩策略键改为可枚举 `ircompact`，`IRCompact` 保留非枚举别名；`host.js` 写压缩组改用真实前缀 + `/ircompact`，方案别名只对大小写不一致的旧键补，且不覆盖真键。

### 8. 细节

- `.group-head-row > h3` 清默认 margin、固定 14px/1.4，与右侧按钮同中线。
- `.fp-turn summary` 及子元素 `cursor:pointer`，展开正文 `p` 保持 `cursor:text`。

### 测试与验收

- 125 个 `test-*.mjs` 全部通过（含 `test-rules` 真实账单反算）。新增 8 个：bridge-cache、fp-catalog-cache、quota-record-host、scheme-keys、log-rotate、magpie-quota、ir-quota-record、library-retry。
- 真实网络 smoke：`node lib/library-worker.mjs <token> manual` → ready/567 个模型；桥接测试证明连通后 2.6 秒内健康请求零增长。
- 实渲染冒烟：设置页（DIC 板块位置、链接、按钮、无路径）与续航页（表头、行高、左对齐、调用限制可见）截图核验。

### 以后注意（防回归）

- 任何「写进度/写状态」失败都不能升级成下载失败；终态写入必须与进度写入解耦，并保留单调闸门与取消语义。
- 桥接不要恢复定时健康检查；模型目录只按 token 拉取，页面不要轮询 DIC。
- 续航的非近似值必须同时有样本两列；给 perUnit 加来源时同步 `perUnitSampleBasis`，否则按天平均的值会被反算断言误判。
- 方案键、压缩键全小写；旧键只作非枚举别名，不要让 magpie 的选择器出现第二个同名策略。

## 2026-12-22：0.20.1 默认窗口排版与打开日志文件夹

用户反馈：magpie 默认窗口（未最大化）下「很多都很奇怪，尤其是选择框里的文字」；「打开日志文件夹」没反应，要求用 Win11 资源管理器定位到具体地址。

### 排版：默认窗口为什么被压扁

- 根因在 `@media (max-width: 1120px)`：里面有一套更挤的列宽（perunit 104px、expiry 104px、name 170px…），默认窗口正好命中。0.20.0 在 1280px 预览下验收，没触发这个断点，所以看起来正常。
- 删除该覆盖后，基础变量就是按默认窗口定的：name 160、balance 104、expiry 122、perunit 134、ability 64、rate 64、billing 78、calllimit 66、scope 78、sample 88×2（合计 1046）。
- 单元格内边距 12px → 8px（`.num` 与 `.endurance-grid` 里两处都要改，后者会覆盖前者）。
- `.perunit-choice` 的 `max-width:100%` 只相对单元格内容盒，列宽不够时选择框自身会打省略号；列宽够 + 标记去掉重复的「token」后，「请选择近似值」「≈ 200 万（近似）」都能完整显示。

### 成交付前的测量方法（下次直接用）

- 截图里量不准 CSS 宽度：先按行高（32px）反推缩放，再从表格左右边界换算；本次得到默认窗口插件区约 905px。
- 更可靠的是无头预览里注入探针：等 `.row.prow` 出现后读 `gridTemplateColumns`、`clientWidth/scrollWidth`、每个 `.pname .nm/.acct` 的溢出，直接得到「哪一行被省略」。探针脚本用完即删，不进仓库。
- `estTextPx` 的系数按实测校准（CJK 1.2em、大写 0.72、小写 0.61、数字 0.64）：估窄会把账号挤出格子，估宽只是少显示几个账号字符。

### 打开日志文件夹：窗口被 SW_HIDE 藏了

- `C:\Users\10975\...\magpie-intelligent-routing` 的 `.ir-log.txt` 记录里有两次 `log.dir.open {"ok":true}`，Shell 窗口列表里也确实有两个该目录的资源管理器窗口，但 `IsWindowVisible=False`。
- 原因：`spawn(..., { windowsHide: true })` 把 STARTUPINFO 的 SW_HIDE 传给新窗口；资源管理器照常创建窗口，但永远不显示。
- 实测对照：`windowsHide:false` + `/select,<日志文件>` 启动后新窗口 `visible=True`；`windowsHide:true` 时同参数仍是隐藏窗口。
- 修复：绝对路径 `join(SystemRoot, 'explorer.exe')`、`/select,` 定位日志文件、`windowsHide:false`，日志记 `mode` 与 pid。

### 测试与验收

- 125 个测试文件全绿（`test-upstream-skip` 为时间相关老用例，单独复跑通过）。
- 新增断言：禁止 1120px 窄列宽覆盖复活、选择框文案完整、资源管理器绝对路径 + `/select` + 不隐藏。
- 905px 与 1200px 两档无头截图核对：选择框、额度、到期日、供应商账号均不再截断。

### 以后注意（防回归）

- 验收一律要覆盖「默认窗口」宽度（约 900px），不能只看 1280/最大化。
- 任何 `windowsHide:true` 的 shell 启动都可能让 GUI 程序静默不可见；打开外部程序前先用窗口可见性验证。

---

## 0.20.2 顶层全选、日志实时性与续航排版

### 顶层全选为什么要有持久标记

面板顶部的「全选」以前只是「把当前过滤结果里的模型都勾上」的一次性批量操作。用户要的其实是「这个组要全部模型」，所以模型库刷新出新供应商/新模型后就会漏掉，得再勾一遍。

现在勾上顶部全选会写 `groupModelSelectAll[groupId]=true`：

- `planGroupModelSync` 见到标记直接把 `picked` 重算成 `[...libraryIds]`（不是上一轮结果），所以模型库增长、关掉年龄过滤都能自动跟上，且结果幂等，不会反复改写 `providers.json`。
- 全选组不再套用 `deletedIds` 过滤：那个过滤是「用户原生删掉的成员别再加回」，与「整库都要」冲突；在标记到位时不排掉，否则每轮都会「删掉→加回」来回抖。
- 年龄过滤仍然只管成员，不管勾选意图：`reconcileSelectedModels` 照旧按 `groupModelWithinAge` 决定谁进组，标记只负责「选择是什么」。
- 退出全选的三条路（取消单个模型、取消供应商小全选、取消系列小全选）都会 `dropSelectAll()`。不清标记的话，下一轮刷新会把刚取消的模型全部加回来，用户会认为取消无效。
- 顶层的「取消全选」只取消当前可见结果，隐藏的已选模型保留——这是这个面板一贯的规则（渲染、计数、批量选择共用过滤结果，隐藏选择保留但不参与当前操作），没有为新语义破例。

页面侧的 `groupSelectAllDrafts` 是「还没保存的标记」，和 `groupModelDrafts` 等草稿同级：它参与 `groupChanged` 判定（否则只改标记时保存按钮不亮），保存时作为 `selectAll` 字段提交，并在删除组/保存完成后清理。所有引用都套了 `typeof groupSelectAllDrafts!=="undefined"`，因为有些测试用 `vm` 切片执行 `page/app.js`，那个 Map 不在作用域里。

宿主侧：`manageGroupEdit` 只保存提交了的组（`false` 是删除标记而不是存 `false`）；改名要迁移标记（只带 `renameTo` 的请求不会提交标记，所以迁移前补一份现状）；删组要清理；`assertIRGroupIds` 也校验 `selectAll` 的键。`syncGroupModels` 走的是状态里的标记，所以「模型库刷新 → 自动进组 → 自动保存」不需要额外调度。

### 日志不是双层缓冲

`lib/log.mjs` 只有一条链：`emit` → `enqueue` → 串行 `queue = queue.then(...)` → `writeLine` → `appendFile`。没有第二层缓冲区，`flush()` 就是等这条链排空。`op` 级日志走 `audit` 通道，不受 `MAX_QUEUE=200` 丢弃上限影响。

「观察记录」慢的原因不在写入，而在采样：`publishObservations` 每 5 秒跑一次，`recordActivity` 用游标读 magpie 的 `request-archive`（非强制 60 秒节流、强制 4 秒），再 `readOps` 读日志尾部、写 `page/observations.js`，页面再每 5 秒轮询该文件。所以它是事后补采，滞后几秒到几分钟，归档里还没出现的请求不会显示。

### 续航排版的三个坑

- 行高：`.prow` 改 `min-height: 48px` 后必须把 `.mrow` 单独钉回 `height: 32px`，否则模型行也会被撑高。
- 账号：以前是 JS 算宽度，放不下就 `account: null` 整段不渲染，所以 CSS 再怎么给两行也没用。现在 JS 保底返回账号（先保尾 4 位），换行交给 `.pname .txt { flex-wrap: wrap }`。
- 高度上限：不要给 `.pname .txt` 加 `max-height: 3em`。`.txt` 自己的字号比名字小，3em 会略小于「名字行 + 账号行」的实际高度，把第二行下半截裁掉（`align-items: baseline` 下更明显）。名字和账号都是 `nowrap`，本来最多两行，不需要封顶。
- ID 省略号：只设 `overflow: hidden; text-overflow: ellipsis` 不够——ID 被压到 0 宽时连省略号都没地方画，看起来像消失。给 `min-width: 2.2em` 才能稳定看到「…」。

### 测试与验收

- 126 个测试全绿，新增 `test-group-select-all.mjs`（整库全选、库增长、年龄过滤开关、宿主持久化/改名/删组）。
- `test-group-publishers.mjs` 按新语义更新；`test-layout-ui.mjs`、`test-v05-ui.mjs` 同步新的行高与「留空」断言。
- `test-bridge-cache.mjs` 是既有时序 flaky：在 0.20.1 的干净 HEAD 上复跑 4 次也失败 1 次，与本次无关。

### 以后注意（防回归）

- 改「全选」类语义时，先问清楚是「当前视图」还是「整体集合」；这个面板两者都有（顶层=整体，小全选=自己那一片）。
- 用 `vm` 切片跑宿主函数时，token 必须单调递增：`manageGroupEdit` 用 `token <= st.lastGroupEdit` 判重放，一直用同一个 token 会让第二次调用静默返回。

---

## 0.20.3 模型库刷新容错与额度记录去重

### 为什么「刷新模型库」看起来那么难

它本来就是「请求一次接口 → 把 JSON 存下来」：`downloadModelLibrary` 只有一个 fetch，`ensureModelLibrary` 把正文 `normalizeModelLibrary` 之后原子写 `.ir-model-library.json`。真正让它显得复杂的是**外围的可靠性外壳**：独立 worker 进程（宿主被 magpie 重启也不打断下载）、跨宿主锁、单调 token 闸门、进度兜底文件、重试预算。

2026-12-22 23:33 那次失败的真实原因不是存 JSON，而是 `fetch failed · UND_ERR_CONNECT_TIMEOUT`：undici 的默认连接超时是 10 秒，连不上 deepsuck.icu 就直接抛。同一台机器几分钟后同一地址是 200 / 4.4 MB / 2.3 秒。也就是说这是一次网络抖动，而旧逻辑把它当成了「这次刷新失败」：只重试一次（30 秒后），失败两次就进 30 分钟冷却。

另一个放大器是文案：worker 把真实原因写在 stderr（`.ir-library-worker-<token>.log`），宿主判死时只看 pid 和锁心跳，于是页面写「下载进程 pid=23860 已退出，已 6 秒没有进度」。用户没法判断是网络、上游还是插件。

修的思路：

1. **在下载层重试连接类失败**。`LIBRARY_RETRYABLE_CODES` 只收连接/DNS 类错误，且只在「一个字节都没收到」时重试（拿到半截正文再重来不稳妥），最多三轮（原始 + 2 次），总超时预算按已用时间扣减，不给用户偷偷加时。HTTP 4xx/5xx、响应不合法、半截正文一律只请求一次——重试它们只会把错误放大成等待。
2. **判死时把 worker 的原因带出来**。`readLibraryWorkerNote` 读 stderr 最后一行，去掉 `[library-worker]` 前缀，截断 200 字，拼成 `…；worker 记录：<原因>；旧缓存保留`。这个函数在 `manageModelLibrary` 之前定义，而几个测试用 `vm` 从 `async function manageModelLibrary(` 切片执行，所以调用处必须 `typeof readLibraryWorkerNote === "function"` 保护。
3. **进度说人话**。上游不返回 `content-length`（chunked），所以 `totalBytes` 长期为 null、百分比永远算不出来，只能显示「已接收 X KB」。现在到 MB 换单位，重试时显示「连接中断，正在重试」，避免 0 KB 干等像卡死。

### 额度记录：功能有效，但被自己的噪声淹没

`irQuotaRecord` 一直在写（最后一次快照就是当前时间，能学出 93 个样本），问题在写入密度：magpie 大约每 40 秒刷新一次额度，每次 `readAt` 都前进，而旧 `recordQuotaSnapshot` 只按 `at > prev.at` 去重——于是「余额、计数器、额度上限、重置周期全都没变」的一拍也会存一份。

实测这份状态：`irQuotaRecord` 和 `quotaLearning` 各 5000 条（都顶到上限），其中 4718 条是纯重复点，只覆盖最近一天；两项序列化各 2 MB，`.ir-state.json` 6 MB，而且每次刷新都整份重写。

- 新规则：完全没变化的一拍不写。判据是余额、`requests` 计数器、`total`、`epoch` 全等且两边都不 `dirty`。这类点 Δ额度=0，`learnQuotaIntervals` 本来就学不出区间，删掉是**语义无损**的。
- `dirty`（充值/签到）必须保留：它标记新区间的起点，去重掉会让整段区间错位。
- 老数据一次性压缩：`compactQuotaSnapshots` 按同一判据删相邻重复点，日志记 `quota.compact`，幂等。
- 真实回放：5000 → 385 条，覆盖 1 天 → 30 天，可学样本 93 → 93；这份状态 6.0 MB → 0.46 MB。

### 测试与验收

- 129 个测试全绿；新增 `test-library-connect-retry.mjs`、`test-library-worker-note.mjs`、`test-quota-dedupe.mjs`。
- 用真实 `.ir-library-worker-1797953608631.log` 验证：新文案确实是 `…；worker 记录：下载失败：模型库更新失败：fetch failed · UND_ERR_CONNECT_TIMEOUT`。
- 用真实 `.ir-state.json` 回放验证去重与压缩的实际收益（见上）。

### 以后注意（防回归）

- 给「有独立 worker 进程」的任务排查失败，先看 worker 自己的日志，不要只看宿主的 pid/锁判断——宿主看到的只是「进程没了」。
- 任何「周期性采样写入状态」的模块都必须按「信息量」去重，不能只按时间戳；否则上限会被噪声吃光，保留策略形同虚设。
- `vm` 切片执行宿主函数时，切片起点之前的函数不在作用域里，调用它们要么把切片点前移，要么 `typeof` 保护。

---

## 0.20.4 指纹测试断线可续与桥接自愈

### 「为什么总是连接异常」——真正的根因

用户看到的是：指纹测试报「读不到本机桥接服务里的测试进度，这次测试已中断。不会自动重试。」，而且**老是**连接异常。

先把现场摆出来。2026-12-23 08:33（本机日志用 UTC，即 00:33）的 `.ir-log.txt`：

```
00:33:00.859 [op] bridge.offline {"reason":"bridge-unreachable"}
00:33:01.869 [op] bridge.disconnected {"error":"本机桥接服务未运行；打开本插件后会自动启动"}
00:33:02.347 [op] bridge.disconnected {"error":"bridge-unreachable"}
00:33:02.879 [op] bridge.disconnected {"error":"本机桥接服务未运行；打开本插件后会自动启动"}
... 交替打到 00:33:18
00:33:18.492 [op] job.fingerprint {"phase":"error", ...}
```

这两条文案交替出现，说明两件事同时在发生：`bridgeStatus()` 读不到 `/v1/health`（→「本机桥接服务未运行」），`fpStatus()` 连不上（→`bridge-unreachable`）。**桥接服务进程真的死了**，端口没人听。不是 DIC 掉线，不是心跳超时，更不是网络抖动。

那为什么三分钟都没恢复？看 `host.js` 的结构：

```
let bridgeBooted = false;   // 「一次性闩锁」

async function manageBridge(...) {
  ...
  if (!bridgeBooted) {
    const started = await mod.ensureBridge(...);   // ← 拉起服务只在这里
    bridgeBooted = true;                          // ← 置 true 之后再不复位
  }
  ...
  if (!bridgeConnected) await probeBridge(mod, epoch);  // ← 掉线后只探活
}
```

`bridgeBooted` 一旦为 true，`ensureBridge` 就再也不会被调用。服务死了以后，宿主退化成「每秒问一次『服务在吗』，得到『不在』，然后继续问」——**没有任何人负责把服务重新拉起来**。

日志能对上：00:33 之后**再没有出现过任何一次拉起动作**，整整三分钟只有 `bridge.offline` / `bridge.disconnected` 刷屏；直到 00:36:30 magpie 重启了插件宿主，新宿主的 `bridgeBooted` 又是 false，`ensureBridge` 才终于执行，桥接服务重新起来（pid 19160，`startedAt=1797986190014`），`bridge.connected` 才回来。

两个加剧因素：

1. **版本漂移被忽略**。旧 `ensureBridge` 发现跑着的进程版本 ≠ 当前 IR 版本时，只 `return { running: true, needsRestart: true }`，调用方直接忽略——旧进程继续服务，两边协议对不上话。
2. **三种故障混成一种**。「服务没了」「服务在但拒绝请求」「服务在、DIC 没心跳」以前都只返回 `connected: false`。宿主分不清，就没法决定要不要重拉。

### 修法

**桥接服务侧**：

* `startBridge()`（新函数，从 `manageBridge` 里抽出来）只在服务真的起来时才置 `bridgeBooted = true`；拉不起来保持 false，下一拍再试。
* `bridgeStatus()` 增加 `serviceUp`。`false`＝服务进程没了；`true` 但未连通＝服务在、DIC 没心跳，**不能**去重拉。
* `health()` 区分 `unreachable`（连不上，进程可能死了）和 `refused`（连上了但拒绝，进程活着）。服务回 503 时不再当成「服务没了」去重拉——重拉换不来什么，只会打断正在跑的代理请求。
* `restartBridge()`：版本漂移时停旧起新。指纹任务随磁盘快照迁移，测试不作废。
* `missing_runner` 只在服务也没跑起来时才判「插件没装全」；服务活着就继续用。

**指纹任务侧**：

* `FP_UI_POLL_MS` 700 → 1000（每秒问一次进度）。
* 掉线不再当场判死：以前 `readFailures > 24`（约 17 秒）就 `fail()`。现在进入 `phase: "reconnecting"`，保留 `lastGoodJob`，页面继续显示被中断的任务。恢复窗口 `FP_RESUME_WINDOW_MS = 10 分钟`。
* 循环顶部写盘时要用 `offlineSince` 判断，否则会把「恢复中」覆盖回「运行中」，页面提示会一闪一闪。
* `fpStart` 连接类失败时先等桥接服务恢复（最多 30 秒）再重发——`fpStart` 幂等（同一个 token 已经在跑就返回同一个任务），不会重复开测试。
* 任务状态落盘 `.ir-fp-job.json`（`lib/fp-job-store.mjs`，原子写）。`fp-broker` 增加 `store` 注入、`persist()`、`restore()`。**恢复时 `step.id` 原样保留**——这是 DIC 补发能被接受的前提。

**DIC 侧**（`dsh-ir-connect` 0.4.1）：

* `runStep` 里 archive 结果原来**先删缓存再发送**：`fpResult` 抛错（桥接不可达）时结果就永久丢了。改成发送成功后才删。
* 未确认的结果落盘 outbox（`~/.dsh/ir-connect/fp-outbox.json`），插件重载也不丢。
* `pump()` 开头先 `flushOutbox()` 补发积压结果，再 `fpPoll()` 领新步骤。

### 以后注意（防回归）

* **「服务活着」和「服务在响应」是两件事**。`ensureBridge` 的返回值要区分开：进程活着但拒绝请求时，重拉是负作用（打断在跑的代理请求）。
* **一次性闩锁要有人复位**。任何「只在第一次做」的标记，必须有一条明确的复位路径，否则它会把自愈能力永久关掉。
* **跨进程恢复要保住标识**。任何需要对方补发结果的协议，重启后必须保留原始 id，否则对端补发的东西会被当成过期的丢掉。
* **判死前先问「能不能恢复」**。断线是暂时状态，不是终态；直接判死会让用户看着「已中断，不会自动重试」。

---

## 0.20.5 桥接常驻守护

### 0.20.4 修了闩锁，为什么还是断

用户反馈「还是经常断连」。先看事实，别急着改：

```
.ir-bridge-info.json  { url: http://127.0.0.1:34679, pid: 21104, version: 0.20.3 }
Get-Process 21104     NOT RUNNING
netstat :34679        没人监听
package.json version  0.20.3   <- 0.20.4 根本没装上
```

日志：

```
09:42:28 - 09:42:43  bridge-unreachable 与「本机桥接服务未运行」每秒交替，共 15 秒
09:42:43 之后         这两条完全不写了
09:42:54 起           quota.record / refresh 每 30 秒照旧
```

宿主活着（额度还在刷）、桥接死了（端口空着）、**没有任何人去拉它**。0.20.4 修的是「闩锁会复位」，但复位之后**还是靠宿主每一拍去重拉**：宿主不再拍这一拍，就永久断连。

还有一个更根本的问题：**为什么桥接会死？查不出来**。因为宿主拉起它时把 stdio 设成 ignore，stderr 全丢。一个常驻进程崩了却没有任何记录，等于每次都要重新猜。

### 三层修法

1. **不许随便死**。`bridge-run.mjs` 接住 `unhandledRejection` 与 `uncaughtException`：Node 默认在这两种情况下退出进程，而代理途中客户端关 socket、上游中断、往已销毁的响应写数据，都能触发。常驻服务活着比「干净地死」重要。
2. **死了要有人管，而且这个人不能是 magpie**。新增 `lib/bridge-watchdog.mjs`：detached 独立进程，每 3 秒探活，服务没了就重拉。宿主只在启动时 `ensureWatchdog()` 一次，之后完全不参与。magpie 最小化、重载、退出都不影响它。
3. **必须留下死因**。桥接与守护进程的 stdout/stderr 都追加到 `.ir-bridge.log`（512KB 截断）。

### 守护进程的几个关键判断

* **三种状态要分开**：活着 / 在监听但拒绝请求 / 连不上。中间那种也算活着——去杀一个正在启动的服务会让恢复更慢。
* **别因为一次慢响应就杀**。进程在但连续 3 拍不应答才判卡死，判死后 SIGTERM→SIGKILL 再重拉。
* **单实例靠文件锁 + pid 存活校验**。`writeFile(..., {flag: wx})` 抢锁，抢不到读 pid：活着就让位，死了就清掉重抢。
* **它自己也不能崩**。守护进程一死，桥接就没人管了，所以同样兜 `unhandledRejection` / `uncaughtException`。
* **要有干净退出的路**：没有 `bridge-run.mjs`（插件被卸载）或出现 `.ir-watchdog-stop` 就退出，别留一个永远在转的僵尸。

### 测试踩到的坑

端到端测试第一次跑就失败，`.ir-bridge.log` 直接给出答案：临时目录少复制了 `vendor/lmfpd-sdk`，接着是 `routing-core.mjs`。**这就是有日志和没日志的区别**——之前这类失败只会表现成「连不上」。

另一个坑：守护进程拉起的桥接是 detached 的，测试结束会一直占着临时目录，Windows 上删目录 EPERM。测试必须先把桥接杀掉再删。

还有端口：守护进程默认守 34679（DIC 发现文件按它写），并行跑测试会互抢，所以加了 `IR_BRIDGE_PORT` 覆盖，测试用随机空闲端口。

### 以后注意（防回归）

* **任何「常驻进程」都必须有兜底和日志**。默认 ignore 掉 stdio 等于把唯一的现场证据销毁。
* **自愈不能绑在短命进程上**。宿主的定时器随时可能停（窗口隐藏、插件重载、宿主退出），重拉逻辑必须放在独立进程里。
* **不要用「一次探活失败」判死一个服务**。启动中、短暂拒绝请求都是正常的，连续多次不应答才是卡死。

---

## 0.20.6 端口被外来进程占住时不再永久卡死

0.20.5 发出去之后，我在本机安装目录上做了一件之前没做的事：**手动 SIGKILL 桥接进程，看它几秒内能不能自己回来**。它回来了（pid 1868 → 18828，8 秒内），但这次实测顺手暴露了一个更要命的问题。

### 症状：端口上有人应答，但那个人不是我们的服务

`watchdogHealth` 原来把「非 2xx」一律当成「服务活着，只是暂时不配合」。可是一个占着 34679 的旧进程会回 **401**（它的令牌和我们文件里的不一样）。于是守护进程每一拍都得出「服务在」的结论，**永远不去拉起自己的那个**——用户看到的还是「连不上，而且没人管」。

这就是「把拒绝请求当成活着」的代价：503 是「我们的服务正在启动」，401/403 是「这个端口不是我们的」。两者必须分开，否则自愈会被一个僵尸进程永久骗过去。

### 修法

* `503` → 算活着（正在启动，等一下）；
* `401/403` 等其它错误码 → **不算活着**，必须处理；
* 连不上 → 进程没了，立刻重拉。

另外，以前只会反复往首选端口上绑，绑不上就一直失败。现在 `pickBridgePort` 从首选端口往下试 10 个，服务把真实端口写进 `.ir-bridge-info.json`；`publishDiscovery` 由守护进程自己把新地址写回 magpie 配置目录的 `ir-bridge.json`，**所以 magpie 关着也能让 DIC 找到新端口**。

### 以后注意（防回归）

* **「有响应」不等于「是我们的服务」**。带上身份校验的健康检查必须把「身份不符」和「正在启动」分开。
* **绑定端口要有退路**。一个端口被僵尸进程占住，不该等于永久断连。
* **发版前要做一次真机破坏性验证**：杀掉进程，看它自己能不能回来。单靠单元测试不会发现「守护进程被骗过去」这种问题。
