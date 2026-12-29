// 从 host.js 拆出的模块：Magpie 会把插件入口模块导出的每个函数都当成
// 插件函数调用，所以 host.js 只能保留默认导出，辅助函数放到这里给宿主与测试共用。
export function fingerprintStartupReady(now, deadline, optionsChangedAt, bun, replacementSettled = false) {
  if (bun) return Number.isFinite(optionsChangedAt) && now >= deadline && now - optionsChangedAt >= 35_000;
  return now >= deadline || replacementSettled;
}
