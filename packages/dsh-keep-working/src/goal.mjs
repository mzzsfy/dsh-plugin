/**
 * 本模块只识别 active 归属与异常边界;是否恢复暂停目标在投递成功后判断。
 */

import { isHostCancel } from './cancel.mjs'

/** active 目标由目标驱动与人工负责,正常收尾不补发;异常回合仍交普通恢复判。 */
export function goalOwnsRecovery(view) {
  return view?.phase === 'active'
}

/** 宿主失败类终态集合;与普通恢复的边界口径一致。 */
const ANOMALY_END_KINDS = new Set(['error', 'max-tokens', 'interrupted', 'blocked'])

/** 未闭合回合或异常终态是恢复边界;用户停止、正常收尾及其它终态不算。 */
export function isRecoveryBoundary(boundary) {
  if (boundary?.type === 'turn/start') return true
  if (boundary?.type !== 'turn/end') return false
  const reason = boundary.data?.reason ?? {}
  return reason.kind === 'aborted' ? isHostCancel(reason) : ANOMALY_END_KINDS.has(reason.kind)
}
