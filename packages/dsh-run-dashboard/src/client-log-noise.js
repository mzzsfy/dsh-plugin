// 日志展示噪音过滤:Node 由子进程参数触发的弃用警告不属于被运行服务的输出。
// 只作用在日志视图,原始日志字节、行号与偏移保持不变。

const NODE_DEP0190_WARNING = /^\(node:\d+\) \[DEP0190\] DeprecationWarning: /
const NODE_TRACE_HINT = /^\(Use `node --trace-deprecation \.\.\.` to show where the warning was created\)$/

export function isLogNoiseText(text) {
  const line = String(text ?? '').replace(/\r$/u, '')
  return NODE_DEP0190_WARNING.test(line) === true || NODE_TRACE_HINT.test(line) === true
}

export function visibleLogLinesOf(lines) {
  return (lines ?? []).filter(line => line.text !== '' && !isLogNoiseText(line.text))
}
