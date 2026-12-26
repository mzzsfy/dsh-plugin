// 只认宿主明确给出的中断原因。legacy 导入记录没有原始原因，不是恢复授权。
const HOST_CANCEL_CAUSES = new Set(['disposed', 'parent', 'hook'])

export function isHostCancel(reason) {
  return reason?.kind === 'aborted' && HOST_CANCEL_CAUSES.has(reason.reason?.kind)
}

export function blocksRecovery(reason) {
  return reason?.kind === 'aborted' && !isHostCancel(reason)
}
