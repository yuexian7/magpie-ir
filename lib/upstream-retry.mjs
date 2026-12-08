// 0.8.0 的按文本推断重试实现存在跨会话误改与 runtime 池状态丢失风险。
// 在有可信会话/请求标识、共享恢复状态和终态回调之前保持 fail closed。
// 保留旧导出兼容已有生成的中间件；无论旧配置是否开启，都不扫描或改写请求。
export function createRetryRouter(config) {
  function noop() { return undefined; }
  return { onRequest: noop, onEvent: noop, onResponse: noop };
}
export function restoreRetryAsked(ev, ctx) { return ev; }
