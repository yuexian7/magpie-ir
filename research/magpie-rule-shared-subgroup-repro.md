# 父组 order + rules use 子组：子组路由为何不生效（实时实证）

结论：问题在 Magpie 的成员去重与规则排序，不在 IR 的 `routing-core.mjs` / `lib/route-preview.mjs`。
IR 的 cheap/smart/top 在**直调子组**时顺序完全正确；经父组 `order` + 规则进入时，
凡与前面兄弟组共享的模型，Magpie 一律按规则目标子组的 `members` 列表顺序排，
不会调用子组自己的路由方式。用户 `ir-easy` 的 32 个成员全部也在第一个成员 `ir-all` 里，
所以规则 6（`use: group/ir-easy`）实际永远是 `ir-easy` 的成员顺序。

## Magpie 代码路径（0.1.6211 基线，0.1.8107 行为相同）

1. `internal/provider/group.go` `membersFound`（约 1749-1867 行）：展开父组时按 walk 顺序去重，
   同一模型只保留第一次出现的 `Member`（`Path`/`At` 指向先遇到的组），后面的组只进 `m.Also`。
2. `internal/gateway/fallback.go` `planLevel`（约 1032-1049 行）：父组 `order` 分支只对
   `ms` 中 `Path[depth] == group/<子组>` 的成员递归 `planLevel(子组, ...)`。共享模型已在更早
   组的 Path 下，`ms` 里没有该子组的条目 → 子组的 `routing` 从不被规划/调用。
3. `internal/gateway/rules.go` `ruleFirst`（约 1400-1422 行）：
   `homeAt` 只把 `m.ID` 等于规则 `use` 的模型记为 home；共享候选的 `m.ID` 是更早的组，
   `home[At]` 为 false，`rank` 退回 `at` = 规则目标组成员列表序号。
   因此共享模型在规则下的顺序 = 目标组的 `members` 顺序，与策略返回值无关。

非共享模型（只在目标组里出现的模型）不受影响：它们会在目标组自己的 routing 下规划，
`home` 为 true，rank 0，稳定保留规划顺序。

## 现场 trace 证据

`C:/Users/10975/.config/magpie/routing/2026-12-31.jsonl`，2026-12-31T15:04:54.2055815+08:00，
`model=group/general`，`rule.n=6, rule.use=group/ir-easy`：

- `order` 前 14 条：`100milionseek, baizhi, modelscope-cn, codearts, deepseek, freepi, loomy, mclaw, mclaw, minimax-code-global, minimax-code, monkeycodeintl/deepseek-flash, monkeycodeintl/qwen3-8-flash, monkeycode/deepseek-flash`
- 与 `ir-easy` 的 `members` 顺序逐项一致；
- 这些 order 行的 `routing` 字段全是 `magpie-intelligent-routing/smart`（`ir-all` 的策略），
  没有任何 `cheap` —— `ir-easy` 的策略没被调用；`via` 被 `homeCands` 改写成 `ir-easy`。
- 同请求 `subs` 里 `ir-easy` 的 routing 确实是 `magpie-intelligent-routing/cheap`，排除「配置没改到」。

`research/_repro-shadow-real.mjs` 用当前真实配置扫描：general 的规则 1-6、9 指向的子组
（ir-code 42/42、ir-design 14/14、ir-office 40/40、ir-easy 32/32）全部被前面的 ir-all 遮蔽；
规则 7/8 指向 ir-all（第一个成员）不受影响。

## 真实 Magpie 0.1.8107 隔离复现

`research/repro-magpie/`：把用户安装的 `magpie.exe` 复制为 portable（`.portable` + `data/`），
`MAGPIE_ADDR=127.0.0.1:3431 MAGPIE_NO_ACCOUNTS=1 magpie.exe serve`，假上游 `fake-upstream.mjs`（45999）。
未触碰用户配置/进程（复现后仅停掉沙箱 pid，用户 magpie 16372 未动）。

夹具（`data/providers.json`）：

- `first` = `[pa/m1]`，`routing=order`
- `second` = `[pb/m2, pc/m3, pa/m1]`，`routing=rotate`
- `parent` = `[group/first, group/second]`，`routing=order`，rules `[{use:group/second,tokens:1}]`

6 次请求 `group/parent` 的 trace（`data/routing/2026-12-31.jsonl`）：

```
rule=1:group/second order=pb/m2[rotate] | pc/m3[rotate] | pa/m1[]
rule=1:group/second order=pc/m3[rotate] | pb/m2[rotate] | pa/m1[]
... (交替)
```

非共享的 `pb/m2`、`pc/m3` 拿到 `second` 的 rotate 策略并交替；共享的 `pa/m1` 的 routing 为空、
永远排在最后且顺序固定。把 `first=[pa/m1]`、`second=[pb/m2, pa/m1]` 时，`second` 的 rotate
完全不生效，永远是 `pb/m2` 在前 —— 与用户 ir-all/ir-easy 的形状一致。

## IR 能做什么 / 不能做什么

- 不能：`routing-core.mjs` 的策略只会拿到某个池的 seats；父组 `order` 时 Magpie 根本不会
  用该池调用 IR；规则排序在 Magpie 内按成员序号决定，与 IR 返回顺序无关。0.22.12/0.22.14
  的 IR 修改方向（运行时按模型排序、避让、子组置尾）都触及不到这条路径。
- 已加：`lib/route-preview.mjs` 的 `ruleTargetShadowing(groups, rows)`，静态列出
  「父组规则 use/more/then 指向子组、且其成员被更早兄弟组抢先拥有」的规则与模型，
  供宿主/页面提示。测试：`test/test-rule-subgroup-shadow.mjs`。
- 真正修复需 Magpie 上游：`ruleOver`/`ruleFirst` 在规则 `use` 指向子组时，让该子组按自身
  routing 单独规划（或 planGroup 不对不同 routing 的兄弟组去重共享模型），再按该规划序排序；
  或页面提示用户把目标子组放在共享组之前（但多个规则目标互相重叠时无法同时满足）。

## 复现

```
# 1) 真实数据扫描
node research/_repro-shadow-real.mjs
# 2) 沙箱（需要把 magpie.exe 复制回 research/repro-magpie/，已删除 140MB 副本）
node research/repro-magpie/fake-upstream.mjs   # 另开一个终端
MAGPIE_ADDR=127.0.0.1:3431 MAGPIE_NO_ACCOUNTS=1 ./magpie.exe serve
node research/repro-magpie/set-control.mjs
# 然后 POST http://127.0.0.1:3431/v1/chat/completions body={model:'group/parent',...}
```
