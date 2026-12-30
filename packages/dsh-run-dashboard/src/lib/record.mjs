// 运行记录的字段定义、默认值、序列化与读入校验。记录的 19 个字段的封闭清单在这里,
// 别处不得自行增删;`logPath` 是派生的(只出现在 `list` 响应里,不落盘)。
// `badge` 与 `failureMark` 由 state 派生,不单独落盘。

import { validateConfigId } from './ledger.mjs'
import { LOG_WRITE_FAILED_REASONS } from './log-writer.mjs'
import {
  badgeOf,
  displayRunState,
  exitCodeOf,
  hasFailureMark,
  interruptedFromOf,
  isConfirmedTerminal,
  isKnownState,
  isTerminal,
  isUnconfirmed,
  promotedTerminalOf,
  UNKNOWN_EXIT_CODE,
} from './state.mjs'

// 运行记录字段中，删除配置时冻结的展示信息只供磁盘与面板快照使用。
export const RECORD_FIELDS = Object.freeze([
  'runId',
  'configId',
  'workspace',
  'state',
  'badge',
  'failureMark',
  'runSeq',
  'cleared',
  'startedAt',
  'queued',
  'queuePosition',
  'restartTransaction',
  'logWriteFailed',
  'logWriteFailedReason',
  'logWriteFailedReasonDetail',
  'droppedBytes',
  'logWriteFailedCount',
  'interruptedFrom',
  // 配置删除那一刻冻结的显示名(不带「（配置已删除）」后缀);只落盘、不进帧与 scan.runs
  'configLabel',
  'group',
  'order',
  // 历史提示随记录落盘，面板快照与状态帧只带展示摘要，不进 Agent 列表。
  'history',
  // 详情区第 3 项的两栏(失败阶段、退出码)。随面板状态帧与 /runs 快照给面板,不进 Agent 接口
  'failureStage',
  'failureDetail',
  'exitCode',
])

// 落盘时跳过的派生字段:它们随 state 按分类表派生,读入时重算
export const DERIVED_FIELDS = Object.freeze(['badge', 'failureMark'])

export const RESTART_TRANSACTION = Object.freeze({
  NONE: null,
  PREPARING: 'preparing',
  STOPPING: 'stopping',
})

// restartTransaction 与 state 只有三种合法组合:stopping 配 stopping(重启的停止段)、
// restarting 配 preparing(重启的准备段)、其余任何状态配 null
export function restartTransactionOf(state, restartTransaction) {
  if (state === 'stopping' && restartTransaction === RESTART_TRANSACTION.STOPPING) return RESTART_TRANSACTION.STOPPING
  if (state === 'restarting' && restartTransaction === RESTART_TRANSACTION.PREPARING) return RESTART_TRANSACTION.PREPARING
  return RESTART_TRANSACTION.NONE
}

// 写失败的原因清单封闭
export { LOG_WRITE_FAILED_REASONS }

const LOG_WRITE_FAILED_REASON_SET = new Set(LOG_WRITE_FAILED_REASONS)
export const isKnownWriteFailureReason = (reason) => LOG_WRITE_FAILED_REASON_SET.has(reason)

// JSON 安全整数上界:droppedBytes 与字节位置都不许越过它
export const MAX_SAFE = Number.MAX_SAFE_INTEGER

export const clampToSafe = (value) => (value > MAX_SAFE ? MAX_SAFE : value)
const droppedOf = (value) => (Number.isInteger(value) && value >= 0 ? clampToSafe(value) : 0)

// 新建一条排队中的记录。只有请求通过全部准入检查、真正进入排队时才调用。
export function createRecord({ runId, configId, workspace, now }) {
  return {
    runId,
    configId,
    workspace,
    state: 'queued',
    runSeq: 1,
    cleared: false,
    startedAt: null,
    queued: true,
    queuePosition: null,
    restartTransaction: null,
    interruptedFrom: null,
    logWriteFailed: false,
    logWriteFailedReason: null,
    logWriteFailedReasonDetail: null,
    droppedBytes: 0,
    logWriteFailedCount: 0,
    configLabel: null,
    group: null,
    order: null,
    history: null,
    failureStage: null,
    failureDetail: null,
    exitCode: null,
    // 非落盘字段:单调时钟下的准备起算点,重启的停止段与普通停止的截止时刻。
    // 它们只在内存里活着,宿主重启后由回灌流程重新起算
    readyAt: now ?? null,
    stopDeadline: null,
    createdAt: now ?? null,
  }
}

// 落盘形态:只保留 RECORD_FIELDS 里的字段,顺序固定,便于人读与 diff。
// 派生字段(badge/failureMark)按 state 现算,不信任内存里的旧值
export function recordToDisk(record) {
  const out = {}
  for (const field of RECORD_FIELDS) {
    if (field === 'badge') {
      out[field] = isKnownState(record.state) ? badgeOf(record.state) : null
      continue
    }
    if (field === 'failureMark') {
      out[field] = isKnownState(record.state) && hasFailureMark(record.state) ? (record.failureMark ?? record.state) : null
      continue
    }
    out[field] = record[field] ?? null
  }
  return out
}

// 从磁盘读回:字段缺失按各自默认值补,state 认不出按 stop-unconfirmed-live 处理(见第 10 节验收)。
// 返回 { ok, record, reason } —— 读不出来的原因交给调用方按 store/corrupted 报。
export function recordFromDisk(raw, { workspace } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'record-shape-invalid' }
  }
  if (typeof raw.runId !== 'string' || raw.runId === '') return { ok: false, reason: 'record-shape-invalid' }
  if (!validateConfigId(raw.configId).ok) return { ok: false, reason: 'record-shape-invalid' }

  // 磁盘上的状态认不出来:按 stop-unconfirmed-live 处理,并且把依赖原状态的那几个字段一起按契约收口
  // —— 宁可让用户多看一眼,也不把一个可能还在跑的进程藏起来(r24 L85)
  const stateKnown = isKnownState(raw.state)
  const state = stateKnown ? raw.state : 'stop-unconfirmed-live'
  const runSeq = Number.isInteger(raw.runSeq) && raw.runSeq >= 1 ? raw.runSeq : 1
  const logWriteFailedCount =
    Number.isInteger(raw.logWriteFailedCount) && raw.logWriteFailedCount >= 0 ? raw.logWriteFailedCount : 0

  const record = {
    runId: raw.runId,
    configId: raw.configId,
    workspace: typeof raw.workspace === 'string' && raw.workspace !== '' ? raw.workspace : (workspace ?? null),
    state,
    runSeq,
    cleared: raw.cleared === true,
    // 不是合法的 ISO 8601 就按 null;只认「日期时间」成形且能被 Date 解析的值
    startedAt: isIsoTimestamp(raw.startedAt) ? raw.startedAt : null,
    // 未确认态不允许再次运行,也不在队列里:队列字段与中断前状态一律按空处理
    queued: stateKnown === true && raw.queued === true,
    queuePosition: stateKnown === true && Number.isInteger(raw.queuePosition) && raw.queuePosition >= 1 ? raw.queuePosition : null,
    restartTransaction: restartTransactionOf(state, raw.restartTransaction),
    interruptedFrom: stateKnown === true ? interruptedFromOf(raw.interruptedFrom) : null,
    logWriteFailed: raw.logWriteFailed === true,
    logWriteFailedReason: isKnownWriteFailureReason(raw.logWriteFailedReason) ? raw.logWriteFailedReason : null,
    logWriteFailedReasonDetail:
      typeof raw.logWriteFailedReasonDetail === 'string' ? raw.logWriteFailedReasonDetail : null,
    droppedBytes: droppedOf(raw.droppedBytes),
    logWriteFailedCount,
    // 删除配置时冻结的显示名;没删过的配置为 null
    configLabel: typeof raw.configLabel === 'string' && raw.configLabel !== '' ? raw.configLabel : null,
    group: typeof raw.group === 'string' ? raw.group.trim() || null : null,
    order: Number.isSafeInteger(raw.order) ? raw.order : null,
    // 历史提示:非空字符串原样保留,其余一律 null(详情区第 4 项「有值就显示」)
    history: typeof raw.history === 'string' && raw.history !== '' ? raw.history : null,
    // 详情区第 3 项的失败阶段/原因:只用于展示,不认识的值一律 null
    failureStage: typeof raw.failureStage === 'string' && raw.failureStage !== '' ? raw.failureStage : null,
    failureDetail: typeof raw.failureDetail === 'string' && raw.failureDetail !== '' ? raw.failureDetail : null,
    // 退出码只属于已确认终态,未知值统一归一为 UNKNOWN_EXIT_CODE
    exitCode: stateKnown === true && isTerminal(state) ? exitCodeOf(raw.exitCode) : null,
    // 未确认态不带失败标记:失败与否是「停止之后才确定」的事
    failureMark: stateKnown === true && hasFailureMark(state) ? (typeof raw.failureMark === 'string' ? raw.failureMark : state) : null,
    readyAt: null,
    stopDeadline: null,
    createdAt: null,
  }
  // 认不出的原值要进历史提示,由调用方拼进去;这里只把它带出来,不改 record 的字段集
  const discarded = stateKnown === true ? null : { state: raw.state, interruptedFrom: raw.interruptedFrom ?? null }
  // 只读入运行记录时也不会凭空造出一个未确认态以外的 inconsistency
  if (record.workspace === null) return { ok: false, reason: 'record-workspace-missing' }
  // 认不出的原值要进历史提示,由调用方拼进去。用返回值单独带出,不污染 record 的字段集
  return discarded === null ? { ok: true, record } : { ok: true, record, discarded }
}

// 合法的 ISO 8601 时间戳。要求带日期与时刻,不接受的形态一律按 null(r24 L85)
function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  // 至少要 YYYY-MM-DDTHH:MM
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value) === false) return false
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) === false
}

// 快照与状态帧只展示近期提示，避免旧记录的长历史反复占用推送通道。
const HISTORY_SUMMARY_CHARS = 2 * 1024

// 面板 `/runs` 的摘要:落盘字段 + 派生 logPath(r24 L760 的 list 口径十八个字段不吃 configLabel,由 service 减)
export function recordSummary(record, { logPath }) {
  const state = displayRunState(record)
  if (state !== record.state) record = { ...record, state }
  const summary = { ...recordToDisk(record), logPath }
  if (record.readiness?.runSeq === record.runSeq && record.readiness) summary.readiness = { ...record.readiness }
  if (record.archived) Object.assign(summary, { archived: true, originalRunId: record.originalRunId })
  // 历史记录可能同时保存了原始原因和同一原因的复核提示。只在展示时合并。
  const prefix = '探测失败:'
  if (summary.history?.includes(prefix)) {
    const entries = summary.history.split(';')
    const reasons = new Set(entries)
    summary.history = entries.filter(entry => !entry.startsWith(prefix) || !reasons.has(entry.slice(prefix.length))).join(';')
  }
  if (summary.history?.length > HISTORY_SUMMARY_CHARS) {
    summary.history = `…${summary.history.slice(1 - HISTORY_SUMMARY_CHARS).toWellFormed()}`
  }
  return summary
}

// Agent list 与 scan.runs 的减集:去掉只给面板的展示字段(配置名、分组/排序、history 与失败详情);
// scan.runs 另按 SUMMARY_OMIT_FIELDS 去掉中断前状态 interruptedFrom;状态帧另用 FRAME_OMIT_FIELDS
export const LIST_OMIT_FIELDS = Object.freeze(['configLabel', 'group', 'order', 'history', 'failureStage', 'failureDetail', 'exitCode'])
export const SUMMARY_OMIT_FIELDS = Object.freeze(['interruptedFrom', ...LIST_OMIT_FIELDS])

export function recordForSummary(record, { logPath }) {
  const out = recordSummary(record, { logPath })
  for (const field of SUMMARY_OMIT_FIELDS) delete out[field]
  return out
}

// 状态帧用:面板需要的失败详情随帧带出;只落盘/其它展示字段与内部字段不进帧
export const FRAME_OMIT_FIELDS = Object.freeze([
  'logPath',
  'revision',
  'interruptedFrom',
  'createdAt',
  'configLabel',
  'group',
  'order',
])

export function recordForFrame(record) {
  const out = recordSummary(record, { logPath: null })
  for (const field of FRAME_OMIT_FIELDS) delete out[field]
  return out
}

// 写失败的五个字段归零。它们描述的是「这一代里」发生的事,所以只在换代的清空点
// 与「这一代走到头」的终态落盘这两处一起归零,别处不动
export const ZEROED_WRITE_FAILURE = Object.freeze({
  logWriteFailed: false,
  logWriteFailedReason: null,
  logWriteFailedReasonDetail: null,
  droppedBytes: 0,
  logWriteFailedCount: 0,
})

// 落终态时这一代已经结束:写失败的那几个字段随同一次落盘归零。
// runSeq/cleared/文件都不动——落终态不是清空点,换代只由清空点决定
export function applyTerminal(record, { state, failureMark = null, exitCode = undefined }) {
  return {
    ...record,
    state,
    queued: false,
    queuePosition: null,
    restartTransaction: RESTART_TRANSACTION.NONE,
    stopDeadline: null,
    failureMark: hasFailureMark(state) ? (failureMark ?? state) : null,
    failureStage: hasFailureMark(state) ? record.failureStage : null,
    failureDetail: hasFailureMark(state) ? record.failureDetail : null,
    exitCode: exitCodeOf(exitCode),
    ...ZEROED_WRITE_FAILURE,
  }
}

// 清空点:把写失败那五个字段与代次一起归零落盘(第 5 节清空点第三次落盘)
export function applyClearPoint(record, { now }) {
  const nextRunSeq = record.cleared ? record.runSeq + 1 : record.runSeq
  const { logEndByte, ...current } = record
  return {
    ...current,
    runSeq: nextRunSeq,
    cleared: true,
    startedAt: now,
    // 新一代从 0 起算,五个字段同一次落盘写完
    ...ZEROED_WRITE_FAILURE,
  }
}

// 已确认终态、cleanup 记录被受理运行:转发活动态只重置本轮运行相关的字段,
// 不动 runSeq/cleared/日志(清空点才换)。interruptedFrom 不被受理清空——它只由
// 宿主中断写入、由推进到已确认终态或放弃确认清空(第 6 节)
export function prepareReuse(record, { queuePosition = null, readyAt = null } = {}) {
  const { readiness, mainStartByte, environmentPending, mainLaunchPending, targetType, ...reusable } = record
  return {
    ...reusable,
    state: 'queued',
    // 旧文件在清空前仍可回看，但开始时间只属于已经通过清空点的本轮。
    startedAt: null,
    queued: true,
    queuePosition,
    restartTransaction: RESTART_TRANSACTION.NONE,
    stopDeadline: null,
    readyAt,
    failureMark: null,
    // 受理运行时先清空历史提示(r24 §6):只有紧接着的 cleanup 写入能让它重新有值
    history: null,
    // 新一轮运行的失败原因/退出码从空开始:上一轮的展示不跟到这一轮
    failureStage: null,
    failureDetail: null,
    exitCode: null,
  }
}

// 宿主中断(卸载、宿主重启或崩溃):running / stopping 落 live 并把中断前状态写进
// interruptedFrom;尚未经过拉起闸门的准备记录删除,不落终态
export const HOST_INTERRUPTED_REMOVED = Object.freeze(['queued', 'building', 'starting', 'restarting'])
const HOST_INTERRUPTED_REMOVED_SET = new Set(HOST_INTERRUPTED_REMOVED)
export const isRemovedByHostInterrupt = (state) => HOST_INTERRUPTED_REMOVED_SET.has(state)

export const INTERRUPTIBLE_STATES = Object.freeze(['running', 'stopping'])
const INTERRUPTIBLE_SET = new Set(INTERRUPTIBLE_STATES)
export const isInterruptible = (state) => INTERRUPTIBLE_SET.has(state)

export function applyHostInterrupt(record) {
  const { mainLaunchPending, ...interrupted } = record
  return {
    ...interrupted,
    state: 'stop-unconfirmed-live',
    interruptedFrom: interruptedFromOf(record.state),
    restartTransaction: RESTART_TRANSACTION.NONE,
    queued: false,
    queuePosition: null,
    stopDeadline: null,
  }
}

// 宿主重启后本地直接运行已失去进程句柄:统一按已停止、退出码未知收口
export function applyRecoveredLocalStop(record) {
  const { mainLaunchPending, environmentPending, ...rest } = record
  return { ...applyTerminal(rest, { state: 'stopped', exitCode: UNKNOWN_EXIT_CODE }), interruptedFrom: null }
}

// 推进到已确认终态:按归属表取 state 与失败标记,并把 interruptedFrom 清空。
// 复用的记录落终态时历史提示里不写中断前状态,由调用方用 interruptedFrom 的现值决定
export function applyPromotion(record, { exitCode, stopAccepted } = {}) {
  const promoted = promotedTerminalOf(record.interruptedFrom, exitCode, stopAccepted)
  return {
    ...applyTerminal(record, { ...promoted, exitCode }),
    interruptedFrom: null,
  }
}

// 探测:进程已退出但承载没清理完。live 推进到 cleanup,已是 cleanup 的保持原状
export function applyCarrierDirty(record) {
  if (record.state === 'stop-unconfirmed-cleanup') return record
  return { ...record, state: 'stop-unconfirmed-cleanup', queuePosition: null, restartTransaction: RESTART_TRANSACTION.NONE, failureMark: null }
}

// 放弃确认:不看归属表,一律 failed-exit 并带失败标记,interruptedFrom 一并清空
export function applyAbandon(record) {
  return { ...applyTerminal(record, { state: 'failed-exit', failureMark: 'failed-exit' }), interruptedFrom: null }
}

// run.clear 的受理条件:只有已确认终态可清理。没通过清空点的记录没有可清理的东西,
// 未确认态还要先放弃确认或重试清理,活动态谈不上清理
export const isClearable = (state) => isConfirmedTerminal(state)

// 是否可再次运行(分类表里的「可再次运行」列,准入第 1 条为前提)
export const isReusable = (state) => isConfirmedTerminal(state) || state === 'stop-unconfirmed-cleanup'

export const isQueuedRecord = (record) => record.queued === true && record.state === 'queued'
export const isTerminalRecord = (record) => isTerminal(record.state)
export const isUnconfirmedRecord = (record) => isUnconfirmed(record.state)
