/**
 * durable inbox 重放:恢复判定共用的事件折叠层。
 *
 * 宿主把尚未消费的输入持久化为 `agent/inbox/spliced`,只有下一回合真正开始时
 * 才会被 claim。重启扫描与实时判定都必须自己发现这些堆积的输入。
 */

import { RECOVERY_PREFIX } from './config.mjs'

/** 排队消息只缺一次唤醒,不需要解释上一轮状态。 */
export const QUEUED_RESUME_TEXT = `${RECOVERY_PREFIX}继续`

/**
 * 队列唤醒只由队列内容承载,这句话本身不是指令。
 *
 * 插队消息会排进队列最前面,与人的排队输入同一批进入下一步;它必须是一句空话,
 * 否则模型会先去做这条消息要求的事,把人真正排着队的指令挤到后面。
 */
export const QUEUE_WAKE_TEXT =
  '[keepWork] 唤醒:队列里已有待处理的用户消息,本回合开始即进入下一步并直接按队列里的消息执行,不必回应本条唤醒'

/** 唤醒消息的来源标记:不是真人输入,冷扫据此把它和人的排队内容区分开。 */
export const WAKE_SOURCE = 'keep-working:wake'

/** 普通恢复消息的来源标记:与真人输入分开,避免占用真人队列与重置计数。 */
export const RESUME_SOURCE = 'keep-working:resume'

/** 判断一条排队消息是不是本插件自己挂起的唤醒。 */
const isWake = (message) => message?.source?.kind === WAKE_SOURCE

/**
 * 子 agent 回灌:completion notice 与 agent message。这些是 steer 输入,由宿主
 * 的步骤边界 claim;回合以失败类终态结束时驱动已经 idle,没有步骤边界去消费它们。
 */
const SUBAGENT_SOURCES = new Set(['subagent-settled', 'agent-message'])
const isSubagentRelay = (message) => SUBAGENT_SOURCES.has(message?.source?.kind)

/**
 * 重放会话日志里的 durable inbox 投影,得到仍在排队的输入。
 *
 * content 是队列里别人的内容(真人指令、运行时上下文等),plugin 是本插件自己挂起的
 * 唤醒(重启时没有宿主,先落盘再等冷扫补发的那条)。两列都算待处理输入——唤醒无人
 * 队列,但只有 content 才是下一步该执行的事。
 * next-turn 全部算待处理输入;next-step 只算真人插话——其余是运行时上下文注入,
 * 不该凭它拉起整轮。
 */
function foldQueues(events) {
  const queues = { 'next-turn': [], 'next-step': [] }
  for (const event of events) {
    if (event?.type !== 'agent/inbox/spliced') continue
    const data = event.data ?? {}
    const queue = queues[data.target]
    if (queue === undefined) continue
    const declared = Number.isSafeInteger(data.start) ? data.start : 0
    const start = declared < 0 ? Math.max(queue.length + declared, 0) : Math.min(declared, queue.length)
    const removed = Math.min(
      Math.max(Number.isSafeInteger(data.removedCount) ? data.removedCount : 0, 0),
      queue.length - start,
    )
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    const at = Number.isFinite(event.time) ? event.time : 0
    queues[data.target] = [...queue.slice(0, start), ...inserted.map((message) => ({ message, at })), ...queue.slice(start + removed)]
  }
  return queues
}

export function pendingInbox(events, ignoreId = undefined) {
  const queues = foldQueues(events)
  const steering = queues['next-step'].filter(({ message }) => message?.source?.kind === 'user')
  return summarize([...queues['next-turn'], ...steering], ignoreId)
}

function summarize(items, ignoreId) {
  const pending = items
    .filter(({ message }) => ignoreId === undefined || message?.id !== ignoreId)
  const mine = pending.filter(({ message }) => isWake(message)).length
  return {
    count: pending.length,
    content: pending.length - mine,
    plugin: mine,
    lastAt: pending.reduce((last, { at }) => Math.max(last, at), 0),
  }
}

/**
 * 失败类终态下确实还停在队列里的输入。
 *
 * next-turn 的输入会留着等下一次唤醒;next-step 的子 agent 回灌是 steer,正常情况下
 * 由步骤边界 claim,但失败回合已经把驱动置 idle,step 边界不会再来——它们同样需要
 * 一次唤醒才能进入下一步。这里只回答"有没有别人要跑",不把运行时上下文算进来。
 */
export function pendingAfterFailure(events, ignoreId = undefined) {
  const queues = foldQueues(events)
  const steering = queues['next-step']
    .filter(({ message }) => message?.source?.kind === 'user' || isSubagentRelay(message))
  return summarize([...queues['next-turn'], ...steering], ignoreId)
}

/** 尾部终态是否会让驱动停住(next-step 的输入失去步骤边界 claim)。 */
export function isStoppedBoundary(events) {
  const boundary = events.findLast((event) => event?.type === 'turn/start' || event?.type === 'turn/end')
  return boundary?.type !== 'turn/end' || boundary.data?.reason?.kind !== 'completed'
}

/**
 * 按尾部终态取"会留在队列里的输入":正常结束由宿主自己消费队列,只算常规口径;
 * 失败类终态把 next-step 的子 agent 回灌也算进来。
 */
export function tailInbox(events, ignoreId = undefined) {
  return isStoppedBoundary(events)
    ? pendingAfterFailure(events, ignoreId)
    : pendingInbox(events, ignoreId)
}

/** 消息是否仍在 durable inbox 里等待被消费。 */
export function hasPendingMessage(events, messageId) {
  if (typeof messageId !== 'string') return false
  const queues = foldQueues(events)
  return [...queues['next-turn'], ...queues['next-step']]
    .some(({ message }) => message?.id === messageId)
}

/**
 * 清理队列里本插件残留的唤醒消息;只动插件自己的唤醒,真人消息与其他来源一律不碰。
 *
 * 宿主公开 inbox.splice(target, start, deleteCount, inserted) 是唯一持久化入口;
 * 每次删除都按身份重新定位当前队列,不信陈旧下标。不支持 splice 时返回 false,
 * 调用方不得叠加 steer。支持时返回是否清空全部残留。
 */
export function clearStaleWakes(agent) {
  const inbox = agent?.inbox
  if (inbox === null || inbox === undefined) return true
  let hasWake = false
  for (const target of ['next-step', 'next-turn']) {
    const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
    if (Array.isArray(queue) && queue.some((message) => message?.source?.kind === WAKE_SOURCE)) {
      hasWake = true
    }
  }
  if (!hasWake) return true
  if (typeof inbox.splice !== 'function') return false
  for (const target of ['next-step', 'next-turn']) {
    for (;;) {
      const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
      if (!Array.isArray(queue)) break
      const index = queue.findIndex((message) => message?.source?.kind === WAKE_SOURCE)
      if (index < 0) break
      inbox.splice(target, index, 1, [])
    }
  }
  return true
}

/**
 * 投递恢复消息:队列里已有别人的内容时走空唤醒,否则普通 followup。
 *
 * 队列仅由宿主公开 inbox 面观察与清理;插件残留唤醒先清掉,让新唤醒不撞宿主
 * 的“同 id 不可重复排队”约束。已有残留且不支持安全清理时不投递。
 */
export function submitRecovery(agent, message, queued, warn = () => {}) {
  if (!queued) {
    agent.followup(message)
    return 'submitted'
  }
  const inbox = agent?.inbox
  const hasWake = ['next-step', 'next-turn'].some((target) => {
    const queue = target === 'next-step' ? inbox?.nextStep : inbox?.nextTurn
    return Array.isArray(queue) && queue.some((item) => item?.source?.kind === WAKE_SOURCE)
  })
  if (hasWake) {
    if (typeof inbox?.splice !== 'function') {
      warn('队列残留本插件唤醒且宿主不支持安全清理,不叠加 steer')
      return 'unsafe'
    }
    if (!clearStaleWakes(agent)) {
      warn('清理残留插件唤醒失败,不叠加 steer')
      return 'unsafe'
    }
  }
  agent.steer(message)
  return 'submitted'
}
