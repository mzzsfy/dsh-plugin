/**
 * durable inbox 重放:恢复判定共用的事件折叠层。
 *
 * 宿主把尚未消费的输入持久化为 `agent/inbox/spliced`,只有下一回合真正开始时
 * 才会被 claim。重启扫描与实时判定都必须自己发现这些堆积的输入。
 */

import { RECOVERY_PREFIX } from './config.mjs'

/** 排队消息只缺一次唤醒,不需要解释上一轮状态。 */
export const QUEUED_RESUME_TEXT = `${RECOVERY_PREFIX}继续`

/** 普通恢复消息的来源标记:与真人输入分开。 */
export const RESUME_SOURCE = 'keep-working:resume'

/** 旧历史中插件唤醒的来源 kind 仅用于识别;不再产生旧唤醒。 */
const LEGACY_WAKE_SOURCE = 'keep-working:wake'
const isWake = (message) => message?.source?.kind === LEGACY_WAKE_SOURCE
const STEP_INPUT_SOURCES = new Set(['user', LEGACY_WAKE_SOURCE, RESUME_SOURCE])

/**
 * 子 agent 回灌:completion notice 与 agent message。这些是 steer 输入,由宿主
 * 的步骤边界 claim;回合以失败类终态结束时驱动已经 idle,没有步骤边界去消费它们。
 */
const SUBAGENT_SOURCES = new Set(['subagent-settled', 'agent-message'])
const isSubagentRelay = (message) => SUBAGENT_SOURCES.has(message?.source?.kind)

/**
 * 重放会话日志里的 durable inbox 投影,得到仍在排队的输入。
 *
 * next-turn 全部计入;next-step 计真人插话与恢复输入,不计提醒和运行时上下文。
 * count 包含历史 wake,plugin 只统计历史 wake,content 则排除历史 wake。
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
  const steering = queues['next-step'].filter(({ message }) => STEP_INPUT_SOURCES.has(message?.source?.kind))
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

/** 失败回合判定和已决定补发时的选路,还须计入 next-step 未消费的子 agent 回灌。 */
export function pendingAfterFailure(events, ignoreId = undefined) {
  const queues = foldQueues(events)
  const steering = queues['next-step']
    .filter(({ message }) => STEP_INPUT_SOURCES.has(message?.source?.kind) || isSubagentRelay(message))
  return summarize([...queues['next-turn'], ...steering], ignoreId)
}

/** durable inbox 中仍未被宿主 claim 的真人输入。 */
export function hasPendingHuman(events) {
  return pendingHumanIds(events).size > 0
}

/** 返回 durable inbox 中仍待处理真人消息的 ID。 */
export function pendingHumanIds(events) {
  const queues = foldQueues(events)
  return new Set([...queues['next-turn'], ...queues['next-step']]
    .map(({ message }) => message?.source?.kind === 'user' ? message.id : undefined)
    .filter((id) => typeof id === 'string' && id !== ''))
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
 * 投递恢复消息并交回发送后复核到的暂停目标。
 *
 * 宿主投递方法同步返回即投递完成;目标读取或恢复的失败只告警,不重发消息。
 */
export function submitRecovery(ctx, agent, message, queued, config) {
  if (queued) agent.steer(message)
  else agent.followup(message)
  try {
    const goals = ctx.get('goals')
    if (!config.resumeGoals || !config.resumePausedGoals || typeof goals?.get !== 'function') return 'submitted'
    const view = goals.get(agent)
    if (view?.phase !== 'paused' || typeof view.id !== 'string' || view.id === '' ||
        !Number.isSafeInteger(view.revision) || view.revision <= 0) return 'submitted'
    goals.resume(agent, { id: view.id, revision: view.revision })
  } catch (error) {
    try {
      ctx.logger?.warn?.(`[keep-working] 发送后复核或恢复目标失败 ${agent?.id}: ${String(error)}`)
    } catch {}
  }
  return 'submitted'
}
