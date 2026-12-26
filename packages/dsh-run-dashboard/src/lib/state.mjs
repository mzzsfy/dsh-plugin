// 运行记录状态机的唯一出处。14 个内部状态、徽章映射、退出码归一与终态归属都在这里定义,
// 其余模块只许查询本文件导出的表与函数,不许自己写 state === 'xxx' 的散列判断。
//
// 未确认记录的推进同样只认这里的表:四种探测结果(进程仍在 / 已退出且承载已清理 /
// 已退出但承载未清理 / 探测失败)与「按 interruptedFrom 定终态」的归属表都在这一个文件。

// 内部状态:8 个非终态 + 6 个终态
export const NON_TERMINAL_STATES = Object.freeze([
  'queued',
  'building',
  'starting',
  'running',
  'stopping',
  'restarting',
  'stop-unconfirmed-live',
  'stop-unconfirmed-cleanup',
])

export const TERMINAL_STATES = Object.freeze([
  'exited',
  'stopped',
  'failed-spawn',
  'failed-beforeRun',
  'failed-build',
  'failed-exit',
])

// 退出码:拿不到或未成形时统一归为未知值,只有 0 代表正常退出。
export const UNKNOWN_EXIT_CODE = -1
export const exitCodeOf = (value) => (Number.isInteger(value) ? value : UNKNOWN_EXIT_CODE)

export const ALL_STATES = Object.freeze([...NON_TERMINAL_STATES, ...TERMINAL_STATES])

const STATE_SET = new Set(ALL_STATES)
export const isKnownState = (state) => STATE_SET.has(state)

const TERMINAL_SET = new Set(TERMINAL_STATES)
export const isTerminal = (state) => TERMINAL_SET.has(state)

// 正常结束:退出码为 0 的进程退出或用户主动停止;不含未确认清理与失败终止。
export const NORMAL_STOP_STATES = Object.freeze(['exited', 'stopped'])
const NORMAL_STOP_SET = new Set(NORMAL_STOP_STATES)
export const isNormalStop = (state) => NORMAL_STOP_SET.has(state)

// 已确认终态:徽章为「已停止」且不是未确认态的终态。stop-unconfirmed-cleanup 虽已停止但不是已确认终态,
// 它还有清理动作没走完,所以不能再运行(见第 5 节复用规则)。
export const isConfirmedTerminal = (state) => TERMINAL_SET.has(state)

// 两种未确认态:徽章可能是运行中或已停止,带辅助标记
export const UNCONFIRMED_STATES = Object.freeze(['stop-unconfirmed-live', 'stop-unconfirmed-cleanup'])
const UNCONFIRMED_SET = new Set(UNCONFIRMED_STATES)
export const isUnconfirmed = (state) => UNCONFIRMED_SET.has(state)

// 准备中的四个状态:只有「停止」可用,文案按状态取
export const PREPARING_STATES = Object.freeze(['queued', 'building', 'starting', 'restarting'])
const PREPARING_SET = new Set(PREPARING_STATES)
export const isPreparing = (state) => PREPARING_SET.has(state)

// 可见性判据用:活动态 = 非终态里除两种未确认态之外的四个 + 停止中
// 「活动态或未确认态」= 非终态全体,所以这里只暴露这个判断即可。
export const isActiveOrUnconfirmed = (state) => !TERMINAL_SET.has(state)

// 徽章三值。十四种状态全部映射到这三个,没有一个映射到「失败」——失败用 failureMark 表达。
export const BADGES = Object.freeze({
  PREPARING: '准备中',
  RUNNING: '运行中',
  STOPPED: '已停止',
})

const BADGE_OF = Object.freeze({
  queued: BADGES.PREPARING,
  building: BADGES.PREPARING,
  starting: BADGES.PREPARING,
  restarting: BADGES.PREPARING,
  running: BADGES.RUNNING,
  stopping: BADGES.RUNNING,
  'stop-unconfirmed-live': BADGES.RUNNING,
  'stop-unconfirmed-cleanup': BADGES.STOPPED,
  exited: BADGES.STOPPED,
  stopped: BADGES.STOPPED,
  'failed-spawn': BADGES.STOPPED,
  'failed-beforeRun': BADGES.STOPPED,
  'failed-build': BADGES.STOPPED,
  'failed-exit': BADGES.STOPPED,
})

export function badgeOf(state) {
  const badge = BADGE_OF[state]
  if (badge === undefined) throw new Error(`未知内部状态: ${state}`)
  return badge
}

// 辅助标记:未确认态与停止中在徽章旁显示的那一句。null 表示不显示。
const AUX_OF = Object.freeze({
  stopping: '停止处理中',
  'stop-unconfirmed-live': '停止未确认',
  'stop-unconfirmed-cleanup': '停止清理未确认',
})

export function auxiliaryMarkOf(state) {
  return AUX_OF[state] ?? null
}

// 失败标记:只有 failed-* 四种终态带。它不是第五种徽章,是徽章旁边的红点/图标。
export const FAILED_STATES = Object.freeze(['failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit'])
const FAILED_SET = new Set(FAILED_STATES)
export const hasFailureMark = (state) => FAILED_SET.has(state)

// 失败标记的来源:宿主中断那一路(CH 写 interruptedFrom)推进时落 failed-exit;
// 用户主动停只在退出码为 0 时落 stopped,带非零或未知退出码仍落 failed-exit。
export const FAILURE_CAUSE = Object.freeze({
  SPAWN: 'failed-spawn',
  BEFORE_RUN: 'failed-beforeRun',
  BUILD: 'failed-build',
  EXIT: 'failed-exit',
  INTERRUPTED: 'interrupted',
  USER_STOP: 'user-stop',
})

// 终态归属:进程退出或被停止时,以退出码是否为 0 判定正常或异常。这是全系统的唯一出处。
// 优先级自高而低:
//   1. 宿主中断过(记录带 interruptedFrom) → failed-exit 带失败标记
//   2. 退出码非 0(含未知值归一后的 UNKNOWN_EXIT_CODE) → failed-exit 带失败标记
//   3. 退出码为 0 且用户主动停止 → stopped 不带失败标记
//   4. 退出码为 0 的普通退出 → exited 不带失败标记
export function terminalStateOf({ interrupted = false, userStopRequested = false, exitCode = UNKNOWN_EXIT_CODE } = {}) {
  if (interrupted) return 'failed-exit'
  if (exitCodeOf(exitCode) !== 0) return 'failed-exit'
  if (userStopRequested) return 'stopped'
  return 'exited'
}

// 停止结果被处理那一刻记录是不是「停止路径」:当时的内部状态为 stopping。
// 第 6 节归属的第 1 条按这一刻取值,不看用户发起停止的那一刻
export const STOP_PATH_STATES = Object.freeze(['stopping'])
const STOP_PATH_SET = new Set(STOP_PATH_STATES)
export const isStopPath = (state) => STOP_PATH_SET.has(state)

// `interruptedFrom` 只取这三个值(running / stopping / 空)
export const INTERRUPTED_FROM_VALUES = Object.freeze(['running', 'stopping'])
const INTERRUPTED_FROM_SET = new Set(INTERRUPTED_FROM_VALUES)
export const interruptedFromOf = (value) => (INTERRUPTED_FROM_SET.has(value) ? value : null)

// 未确认记录推进到已确认终态的归属表:进程已退出且承载已清理时落哪一态、带不带失败标记。
// 宿主中断与退出码非 0(含未知值归一后的 UNKNOWN_EXIT_CODE)落 failed-exit 并带标记;
// 只有退出码为 0 且非宿主中断的记录落 stopped。所有推进路径都用这一张表
export function promotedTerminalOf(interruptedFrom, exitCode = UNKNOWN_EXIT_CODE) {
  const from = interruptedFromOf(interruptedFrom)
  if (from === 'running' || exitCodeOf(exitCode) !== 0) return { state: 'failed-exit', failureMark: 'failed-exit' }
  return { state: 'stopped', failureMark: null }
}

// 四种探测结果:只有前三种给出「进程退没退」的结论。
// 连不上承载层属于 probe-failed——既不知道进程,也不知道承载,不能当成已退出
export const PROBE_RESULTS = Object.freeze({
  RUNNING: 'running',
  EXITED_CARRIER_CLEAN: 'exited-carrier-clean',
  EXITED_CARRIER_DIRTY: 'exited-carrier-dirty',
  FAILED: 'probe-failed',
})

// 第二条「已确认进程已退出」的判据产出的承载状态
export const CARRIER_CLEAN = 'clean'
export const CARRIER_DIRTY = 'dirty'


// 徽章为「运行中」的那些状态:悬浮球计数、其他工作区「运行数」都只数 running 这一种,
// 不是数「徽章为运行中」的全部——停止中与 live 未确认态都显示运行中徽章但不计入数字。
export function countsAsRunning(state) {
  return state === 'running'
}

// 待确认:两种未确认态。其他工作区「待确认数」与分组头待确认数都数它。
export function countsAsPendingConfirmation(state) {
  return UNCONFIRMED_SET.has(state)
}

// 目录与日志文件名都用 configId,不随 record 变化
export const LOG_FILE_NAME = (configId) => `${configId}.log`

// 记录离开已确认终态的情形:被再次运行(进入准备中)、被清理(记录消失)。
// 结束提示的「已提示集合」要在这一刻清掉对应 runId。
export function leavesConfirmedTerminal(prevState, nextState) {
  if (prevState === undefined || prevState === null) return false
  return isConfirmedTerminal(prevState) && !isConfirmedTerminal(nextState)
}
