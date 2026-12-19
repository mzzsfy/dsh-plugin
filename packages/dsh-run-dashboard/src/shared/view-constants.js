// server 与 client 共用的视图常量:徽章名、状态说明、分组排序与运行计数口径。
// 两边读同一份数据,所以「运行中」的定义只在这里写一次。
//
// 这一份是 ESM 模块(服务端 node 直接 import);构建 client 时被内联进浏览器产物。

// 球面角标与「其他工作区」标题的两个数都只数内部状态 running:
// stopping 与两种未确认态即使徽章显示运行中,也不计进这两个数(需求第 1 节)
export const RUNNING_STATE = 'running'
export const isRunningState = (state) => state === RUNNING_STATE

// 两种未确认态:标题第二个数就数它们
export const UNCONFIRMED_STATES = Object.freeze(['stop-unconfirmed-live', 'stop-unconfirmed-cleanup'])
const UNCONFIRMED_SET = new Set(UNCONFIRMED_STATES)
export const isUnconfirmedState = (state) => UNCONFIRMED_SET.has(state)

export const TERMINAL_STATES = Object.freeze([
  'exited',
  'stopped',
  'failed-spawn',
  'failed-beforeRun',
  'failed-build',
  'failed-exit',
])
const TERMINAL_SET = new Set(TERMINAL_STATES)
export const isTerminalState = (state) => TERMINAL_SET.has(state)
// 「活动态或未确认态」= 非终态全体
export const isActiveOrUnconfirmed = (state) => TERMINAL_SET.has(state) === false

// 排队的四个状态:只有「停止」可用,文案按状态取
export const PREPARING_STATES = Object.freeze(['queued', 'building', 'starting', 'restarting'])
const PREPARING_SET = new Set(PREPARING_STATES)
export const isPreparing = (state) => PREPARING_SET.has(state)

export const BADGE_TEXT = Object.freeze({ preparing: '准备中', running: '运行中', stopped: '已停止' })

// 未确认态在徽章旁的那一句辅助标记;null 表示不显示
const AUX_OF = Object.freeze({
  stopping: '停止处理中',
  'stop-unconfirmed-live': '停止未确认',
  'stop-unconfirmed-cleanup': '停止清理未确认',
})
export const auxiliaryMarkOf = (state) => AUX_OF[state] ?? null

// 标题里的徽章文字:徽章名加辅助标记,例如「运行中(停止处理中)」
export const badgeTextOfState = (badge, state) => {
  const aux = auxiliaryMarkOf(state)
  const name = BADGE_TEXT[badge] ?? ''
  return aux === null ? name : `${name}(${aux})`
}

// 计数只认内部状态,不认徽章:徽章显示 running 的 stopping 与未确认态不进这两个数
export function countByState(records) {
  let running = 0
  let unconfirmed = 0
  for (const record of records) {
    if (isRunningState(record?.state)) running += 1
    else if (isUnconfirmedState(record?.state)) unconfirmed += 1
  }
  return { running, unconfirmed }
}

// 球面角标:大于两位数显示 99+,0 不显示
export const ballBadgeTextOf = (count) => (count > 99 ? '99+' : String(count))
