// 结束提示(需求第 2 节「结束提示」那一条)。
//
// 判据只有一条:用「行的可见性总表」在两个时刻各判一次,这一行在落终态之前那一刻可见、
// 落终态之后那一刻不可见,就给提示。其余规则(只能在面板在线时给、不补发、已提示过的 runId
// 一轮里只提示一次、展开状态随页面会话)由调用方按本文件的纯函数组合。

import { isConfirmedTerminal } from '../lib/state.mjs'
import { ANOMALY, configRowVisibility } from './visibility.js'

// 同时最多显示三条,更早的收进「还有 N 条已结束」;展开期间不受这个上限约束
export const END_NOTICE_KEEP = 3
export const END_NOTICE_MORE_TEXT = (count) => `还有 ${count} 条已结束`
export const END_NOTICE_LESS_TEXT = '收起'

// 这四种异常态期间不给结束提示:三种屏上本来就没有正常配置行,一种是记录事件收不到
export const END_NOTICE_BLOCKED_ANOMALIES = Object.freeze([
  ANOMALY.STORE_CORRUPTED,
  ANOMALY.CONFIG_CORRUPTED,
  ANOMALY.MIGRATION_FAILED,
  ANOMALY.MIGRATION_COLLISION,
])

const RESULT_LABEL = Object.freeze({
  exited: '已正常结束',
  failed: '已失败',
  stopped: '已停止',
})

export const endResultOf = (state) => {
  if (state === 'exited') return 'exited'
  if (state === 'stopped') return 'stopped'
  return 'failed'
}

export const endNoticeTextOf = (label, state) => `「${label}」${RESULT_LABEL[endResultOf(state)]}`

/**
 * 一次终态落定要不要给结束提示。
 *   before    :落终态之前那一刻的那条记录(从没在面板里见过就传 null:判不了「之前可见」,不给)
 *   after     :落终态之后那一刻的记录
 *   config    :这条记录的配置(null:配置不存在,不能判隐藏)
 *   showHidden:「显示全部隐藏配置」开关
 *   anomaly   :已加载工作区此刻的异常态
 *   loadedPath:已加载工作区的路径
 * 返回 { runId, configId, label, result, text } | null
 */
export function endNoticeOf({ before, after, config, showHidden = false, anomaly = ANOMALY.NONE, loadedPath = null }) {
  if (after === null || after === undefined) return null
  if (END_NOTICE_BLOCKED_ANOMALIES.includes(anomaly)) return null
  if (typeof loadedPath !== 'string' || after.workspace !== loadedPath) return null
  if (isConfirmedTerminal(after.state) !== true) return null
  if (before === null) return null
  if (before.workspace !== loadedPath) return null
  if (isConfirmedTerminal(before.state) === true) return null
  const wasVisible = configRowVisibility({ record: before, config, showHidden, anomaly }).show
  const nowVisible = configRowVisibility({ record: after, config, showHidden, anomaly }).show
  if (wasVisible !== true || nowVisible !== false) return null
  const label = config?.label ?? after.configLabel ?? after.configId ?? after.runId
  return {
    runId: after.runId,
    configId: after.configId,
    label,
    result: endResultOf(after.state),
    text: endNoticeTextOf(label, after.state),
  }
}

/** 新提示放在最前面(它最新);同一 runId 不重复 */
export function recordEndNotice(notices, notice) {
  if (notice === null || notice === undefined) return notices
  const rest = (notices ?? []).filter((item) => item.runId !== notice.runId)
  return [notice, ...rest]
}

export const dropEndNotice = (notices, runId) => (notices ?? []).filter((item) => item.runId !== runId)

/**
 * 面板重新读取时丢弃已经不再成立的提示:记录已不在已确认终态、已被清理,或不属于已加载工作区。
 * 重新读取不补发提示——这里只负责丢,不产生新提示。
 */
export function pruneEndNotices(notices, { runs, loadedPath }) {
  const byId = new Map((runs ?? []).map((run) => [run.runId, run]))
  return (notices ?? []).filter((item) => {
    const record = byId.get(item.runId)
    if (record === undefined) return false
    if (record.workspace !== loadedPath) return false
    return isConfirmedTerminal(record.state) === true
  })
}

/** 渲染:折叠时只显示最新三条,其余收进「还有 N 条已结束」;展开时全部显示 */
export function packEndNotices(notices, { expanded = false } = {}) {
  const list = notices ?? []
  const shown = expanded ? list : list.slice(0, END_NOTICE_KEEP)
  const hiddenCount = list.length - shown.length
  return { shown, hiddenCount, expanded, moreText: END_NOTICE_MORE_TEXT(hiddenCount), lessText: END_NOTICE_LESS_TEXT }
}
