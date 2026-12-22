import { readFileSync } from "node:fs";

const html = readFileSync("page/index.html", "utf8");
const app = readFileSync("page/app.js", "utf8");
const css = readFileSync("page/app.css", "utf8");
let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) { const same = JSON.stringify(got) === JSON.stringify(want); if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); } }

const head = html.slice(html.indexOf('<div class="row thead"'), html.indexOf('<div class="tbody"'));
const headers = [...head.matchAll(/role="columnheader"[^>]*>([^<]*)/g)].map((m) => m[1].trim());
eq("可用量表十一列", headers, ["供应商账号", "剩余额度", "最快过期", "tokens/1额度", "能力评分", "模型倍率", "计费方式", "调用限制", "适用额度", "消耗 token", "消耗额度"]);
eq("账号 / 模型副标题已删除", /账号\s*\/\s*模型/.test(head), false);
eq("计费与额度分组跨四列", /group-billing[^>]*>计费与额度/.test(head) && css.includes(".group-billing { grid-column: 6 / span 4; }"), true);
eq("样本用量分组跨两列", /group-sample[^>]*>样本用量/.test(head) && css.includes(".group-sample { grid-column: 10 / span 2; }"), true);

ok("移除左侧栏", !html.includes("<aside") && !css.includes(".rail"));
ok("Logo 在顶栏菜单前", html.indexOf('class="logo"') > html.indexOf('class="topbar"') && html.indexOf('class="logo"') < html.indexOf('id="tabs"'));
ok("专属额度命名", html.includes("专属额度") && app.includes("专属额度") && !html.includes("限定额度") && !app.includes("限定额度"));
ok("移除重复更新于", !app.includes("更新于") && !html.includes("更新于"));
ok("移除不准确取样窗口说明", !html.includes("取样窗口取最近 100 次请求") && !app.includes("取样窗口取最近 100 次请求"));
// R3：账号剩余一列只放一个按钮，数字和单位写在一起，不再重复显示单位
ok("账号剩余单按钮数字+单位", app.includes("q.unit || r.unit") && app.includes("已消耗 ") && app.includes("data-quota=") && app.includes("amt-unit") && !app.includes("余额 "));
ok("手动修改才用金色", css.includes(".qchip.manual, .chip.manual, .scope.manual") && app.includes("optionOf(state.typeOverrides, r, m)") && app.includes('manual ? " manual"') && app.includes('modelOptionClass(r, m, "scopes")'));
ok("表头与数据共享列轨道", css.includes("grid-template-columns: var(--grid)") && css.includes(".endurance-grid { min-width: var(--grid-min); }") && html.indexOf('class="h h-balance') < html.indexOf('class="h-group group-billing'));
ok("优先级在页面内弹出，不依赖原生 select", html.includes('id="ruleMenu"') && app.includes('aria-controls="ruleMenu"') && !app.includes('select[data-column]'));
ok("内置规则可编辑", !app.includes('class="rule-readonly"') && !app.includes("内置 · 只读") && app.includes('data-column="'));
ok("设置页顶栏保留", app.includes('$("#tabs").style.display = ""'));
ok("方案默认折叠", app.includes("openSchemes: new Set()") && app.includes('data-act="collapse"'));
ok("新规则四列默认值", app.includes('billing: "any", account: "any", filter: "any", sort: "order"'));

// 所有配置写快照都必须serialize最新草稿；额度/类型/范围/默认值修改后自动保存。
ok("方案快照使用最新草稿", app.includes("schemes: state.schemes") && !app.includes("schemes: state.options.schemes || state.schemes"));
ok("快照包含手动基线", app.includes("perUnitDefaults: state.perUnitDefaults || {}"));
ok("快照包含配置时间戳", app.includes("irConfigChangedAt: state.irConfigChangedAt || state.options.irConfigChangedAt || 0"));
ok("配置修改立即触发保存", app.includes("function touchConfig()") && app.includes("scheduleSave();") && /function choosePerUnit[\s\S]*?touchConfig\(\)/.test(app));
ok("显式方案保存仍可用", app.includes('data-act="save"') && app.includes("await saveScheme(s)"));
ok("内置方案不可删除但优先级可编辑", app.includes('a === "del" && !s.builtin') && app.includes('data-act="copystep"') && app.includes('data-act="delstep"') && app.includes('data-act="save"'));
ok("内置名称与 slug 固定", app.includes('"builtin-smart": { id: "builtin-smart", name: "smart", slug: "smart" }') && app.includes("let slug = builtin ? def.slug") && app.includes("name: builtin ? def.name"));
ok("优先级复制删除拖动", app.includes('data-act="copystep"') && app.includes('data-act="delstep"') && app.includes("dragstart") && app.includes("drag-handle"));
ok("图标居中", css.includes(".icon-btn { width: 32px; height: 32px; padding: 0; display: grid; place-items: center;"));

ok("手动基线只覆盖缺口与折算值", /function applyManualPerUnit[\s\S]*?m\.type === "free"\) continue;[\s\S]*?samplePerUnit\(m\)[\s\S]*?continue/.test(app) && /m\.perUnitSource = "manual";[\s\S]*?m\.perUnitFinalSource = "manual";[\s\S]*?m\.perUnitFrom = null;/.test(app) && !app.includes("fixedPerUnit"));
ok("预览本地覆盖使用安全模型引用", !/quotaLeft = m\.quotaLeft/.test(app) && /if \(row && model\)[\s\S]*?model\.quotaLeft[\s\S]*?model\.expiringAt[\s\S]*?model\.expiringLeft/.test(app));
ok("预览手动基线也替换折算值", /const rowSample = .*samplePerUnit\(x\)\)/.test(app) && /const keepSample = sample != null && SAMPLE_SOURCES\.includes\(sampleSource\)/.test(app) && /const chosen = Number\(overrides\.perUnitDefaults/.test(app) && /perSource = finite\(chosen\) && chosen > 0 \? "manual" : "approx"/.test(app) && /perUnitSource: perSource,[\s\S]*?perUnitFrom,/.test(app));
ok("近似值选择框仅全部模型有样本时收起", app.includes('if (models.every((m) => samplePerUnit(m))) return "";'));
ok("样本模型不被近似覆盖且混合行允许近似", app.includes('if (samplePerUnit(m) || perUnitFinalSourceOf(m) === "manual") return perMix(m);') && app.includes('const chosen = Number(state.perUnitDefaults[r.key]);'));
ok("已选近似值仍显示并可修改", app.includes('data-perunit-pick=') && app.includes('"≈ " + esc(fmtTok(chosen, cnUnits()))'));

// 五轮探测 UI 已彻底移除；星号只是说明，不是按钮。
for (const token of ["五轮", "待估", "座位", "irProbeRequest", "estimate-btn", 'progress: "0/5"', 'class="est"']) {
  ok("UI 不再包含 " + token, !html.includes(token) && !app.includes(token) && !css.includes(token));
}
const chooser = app.match(/const PER_UNIT_CHOICES = \[([\s\S]*?)\];/);
eq("手动近似选项标签精确顺序", chooser ? [...chooser[1].matchAll(/label:\s*"([^"]+)"/g)].map((m) => m[1]) : null, ["1", "3 万", "50 万", "200 万"]);
eq("手动近似选项值", chooser ? [...chooser[1].matchAll(/value:\s*(\d+)/g)].map((m) => Number(m[1])) : null, [1, 30000, 500000, 2000000]);
// R5：选择后仍可修改；整页不再出现「恢复自动」选项，菜单底部只有「恢复默认」
ok("选择后仍可修改且无恢复自动", app.includes("function perUnitControl") && !app.includes("恢复自动估算") && app.includes("请选择近似值") && app.includes("恢复默认"));
ok("近似标（近似）、IR 标（IR记录）、magpie 数据不标", app.includes("（近似）</span>") && app.includes("（IR记录）</span>") && !app.includes('<sup class="manual-star"'));
ok("样本不足选择器文案", app.includes("请选择近似值") && app.includes("样本不足时后台按默认近似档（3 万 token / 额度）计算"));
ok("免费模型立即显示绿色小标", app.includes('class="free-tag"') && app.includes("免费模型不消耗额度") && app.includes("applyOverridesToRows(); renderEndurance();"));
ok("未知可用量占位文案精确", app.includes("∞（无限多）"));
ok("未知到期占位文案精确", app.includes('class="expiry-empty">无</span>'));
ok("未知倍率显示无", app.includes("function rateCell(m)") && app.includes('<span class="mono dim">无</span>') && app.includes('m.rateSource === "library"'));
ok("到期事件不再重复供应商原文", app.includes('class="expiry-event"') && app.includes('class="expiry-amount"') && app.includes('class="expiry-time ' ) && !app.includes('expiry-raw'));
ok("24 小时内红色加粗、72 小时内橙色", app.includes('left <= 86400000 ? "expiry-danger" : left <= 259200000 ? "expiry-warning"') && /\.expiry-danger[^}]*font-weight:\s*700/.test(css));

// 预览按需计算：打开只列可见组，点击后才计算完整模型顺序。
ok("预览使用轻量 previewGroups", app.includes("state.data?.previewGroups") && !app.includes("data.routePreview"));
ok("预览只列启用且未隐藏组", app.includes("g.hidden !== true && g.enabled !== false"));
ok("预览打开时不自动选组", app.includes("previewState.group = null") && app.includes("选择一个路由组"));
ok("点击组后才本地计算", app.includes("const context = previewGroupContext(raw, previewState.draft), abilitySource = groupAbilitySource(context)") && app.includes("computeGroupPreview(context, s)") && app.indexOf("if (previewState.loading)") < app.indexOf("computeGroupPreview(context, s)"));
ok("预览按规则分段且不重复模型", app.includes("<th>#</th><th>供应商 / 账户/模型</th><th>账号额度</th><th>1 额度约合 token</th><th>最快过期</th><th>") && app.includes("ABILITY_SOURCE_LABELS[abilitySource]") && app.includes("groupAbilityValue(info, abilitySource)") && app.includes("groupAbilityScore(info, abilitySource)") && !app.includes("schemeAbilitySource") && !app.includes("规则指标") && app.includes(' 条规则</h4>') && app.includes("剩余顺序") && !app.includes("最终顺序 · 逐模型模拟") && app.includes("data-rp-stage="));
ok("预览说明按规则顺序", app.includes("依次连接各规则默认展开的子规则 4"));
ok("预览说明供应商级运行时限制", app.includes("不能在供应商内指定具体模型"));
ok("预览不再重复列出总顺序与规则", !app.includes("所有模型都会保留在完整顺序中") && app.includes("该规则没有新增模型"));

ok("路由组当前视图切换", app.includes("当前 magpie 路由组") && app.includes('state.groupView==="current"'));
ok("五种创建方式", ["model", "price", "ability", "intelligence", "productivity"].every((x) => app.includes('["' + x + '",')));
ok("路由组编辑保存复制删除", app.includes('data-plan-act="save"') && app.includes('data-plan-act="copy"') && app.includes('data-plan-act="delete"'));
ok("外部修改标识", app.includes("已在 magpie 中修改"));
ok("模型库进度不伪造百分比", app.includes("已接收 ") && app.includes("totalBytes") && app.includes("上次获取"));
ok("异常默认100 token", app.includes("st.upstreamLimit||100") && app.includes("upstreamGuard"));
ok("窄屏44px点击区", css.includes("min-height: 44px"));

// 供应商那排填的「1 额度约合 Tokens」是倍率 1 的基准，模型按 基准 / 倍率 显示。
ok("模型值按供应商基准换算", app.includes("function shownPerUnit(r, m)") && app.includes("base / m.rate") && app.includes("perUnitSource"));
ok("预览缺额度数据用未知而不是∞", /function previewQuotaCell[\s\S]{0,500}?UNESTIMABLE_ENDURANCE/.test(app) && !app.includes("UNKNOWN_ENDURANCE"));
ok("换算说明写清基准与倍率", app.includes("按供应商基准 ") && app.includes("换算"));
ok("改了基线立刻重算过期 token", /const tokens = finite\(m\.expiringLeft\) && per > 0 \? m\.expiringLeft \* per/.test(app));
ok("模型倍率有出处说明", app.includes("供应商没提供倍率，按模型库的缓存读取价推算"));
// 设置页：开关关掉时不假装这些设置还能改。
ok("上游异常开关关掉时禁用子项", app.includes("is-off") && app.includes("const guardOn=st.upstreamGuard===true") && app.includes(" disabled"));
ok("关掉时说明关键词先留着", app.includes("关闭时不检测回复内容"));
// 设置页新结构：单一「显示」分组、magpie 额度子项、日志按钮、双链接与独立 DIC 节。
ok("设置页无旧开关与写入分组", !app.includes('data-set="hideEmpty"') && !app.includes('data-set="balanceProbe"') && !app.includes("<h2>写入</h2>") && !app.includes("<h2>数据</h2>"));
ok("magpie额度读取默认开且带自动记录子项", app.includes("const quotaReadOn = st.magpieQuotaRead !== false;") && app.includes('switchRow("irQuotaRecord"') && app.includes('data-quota-months') && app.includes("个月前的额度记录自动删除"));
ok("magpie用量自动刷新开关存在", app.includes('switchRow("magpieAutoRefresh"') && app.includes("先让 magpie 刷新一遍全部供应商额度"));
ok("日志文件夹按钮不露路径", app.includes('data-open-log-dir') && app.includes("打开日志文件夹") && !app.includes('title:state.logFile||""'));
ok("deepsuck 与 DIC 仓库均为新窗口链接", app.includes('href="https://deepsuck.icu/llm-ranking/" target="_blank"') && app.includes('href="https://github.com/yuexian7/dsh-ir-connect" target="_blank"'));
ok("模型库结果如实区分成功失败", app.includes("上次刷新成功") && app.includes("上次刷新失败") && app.includes("正在使用"));

console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
