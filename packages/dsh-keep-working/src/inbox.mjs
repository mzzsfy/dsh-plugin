import { REMINDER_SOURCE } from './closure.mjs'

/** 恢复请求的生产者，不冒充真人输入。 */
export const RESUME_SOURCE = 'keep-working:resume'

/**
 * 宿主的 splice 已规范化，只需重放两条队列的长度，不复制消息或按来源过滤。
 * 末次收尾之后的输入使旧恢复失效，撤回也不复活；未闭合回合内正常领取的不算。
 */
export function hasPendingInput(events) {
  let turns = 0
  let steps = 0
  let closed = false
  let superseded = false
  for (const event of events) {
    if (event?.type === 'turn/start' || event?.type === 'turn/end') {
      closed = event.type === 'turn/end'
      superseded = closed && (turns > 0 || steps > 0)
      continue
    }
    if (event?.type !== 'agent/inbox/spliced') continue
    const { target, inserted, removedCount = 0 } = event.data ?? {}
    const added = inserted?.length ?? 0
    if (target === 'next-turn') turns = Math.max(0, turns - removedCount) + added
    else if (target === 'next-step') steps = Math.max(0, steps - removedCount) + added
    else continue
    if (closed && added > 0) superseded = true
  }
  return superseded || turns > 0 || steps > 0
}

export function inboxEmpty(agent) {
  const inbox = agent.inbox
  return inbox?.nextTurn?.length === 0 && inbox.nextStep?.length === 0
}

const BOOT_WAKE = 'keep-working:boot-wake'
export const ERROR_WAKE = 'keep-working:error-wake'
const PASSIVE_SOURCES = new Set([BOOT_WAKE, ERROR_WAKE, 'keep-working:wake', 'runtime-context'])
const STEP_WORK = new Set(['user', 'user-question-reply', 'agent-message', 'subagent-settled', RESUME_SOURCE])

/** 只有上个进程留下的可执行输入才需要点火；被动上下文等宿主随下一步领取。 */
export function bootBacklog(events, since) {
  const queues = { 'next-turn': [], 'next-step': [] }
  let claimed = []
  let reason
  let open = false
  for (const event of events) {
    const { type, data, time } = event
    if (type === 'turn/start') {
      if (time >= performance.timeOrigin) return
      open = true
      reason = undefined
      claimed = []
    } else if (type === 'step/start' || (type === 'session/end-seed' && data.inherited === true)) {
      claimed = []
    } else if (type === 'turn/end') {
      open = false
      reason = data.reason
      if (reason?.kind !== 'interrupted') claimed = []
    } else if (type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted = [], outcome } = data
      const queue = queues[target]
      if (!Array.isArray(queue) || !Number.isFinite(time)) return
      // 宿主物化时会把已领取但尚未开步的输入放回队首；其余本进程变动都让行。
      if (time >= performance.timeOrigin) {
        if (reason?.kind !== 'interrupted' || target !== 'next-turn' || start !== 0 || removedCount ||
            !inserted.length || inserted.some((m, i) => m.id !== claimed[i]?.id)) return
        queue.unshift(...claimed.splice(0, inserted.length))
        continue
      }
      const removed = queue.splice(start, removedCount, ...inserted.map(({ id, source }) => ({ id, source, time })))
      if (outcome === 'canceled' && claimed.length) {
        const discarded = new Set(removed.map(item => item.id))
        for (const item of inserted) discarded.delete(item.id)
        claimed = claimed.filter(item => !discarded.has(item.id))
      } else if (open && outcome !== 'canceled') claimed.push(...removed)
    }
  }
  if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') return
  const turns = queues['next-turn']
  const steps = queues['next-step']
  // 冷读可能早于 restoreInterrupted，未开步的领取仍由宿主恢复，不由插件重建。
  if (reason?.kind === 'interrupted' || open) {
    const queued = new Set([...turns, ...steps].map(item => item.id))
    turns.unshift(...claimed.filter(item => !queued.has(item.id)))
  }
  return actionableBacklog(turns, steps, since)
}

/** 只接回已开步后因报错停住的队列，不循环唤醒未开步就被退回的输入。 */
export function errorBacklog(events, end) {
  if (end?.type !== 'turn/end' || end.data?.reason?.kind !== 'error' || !Number.isSafeInteger(end.seq)) return
  const turns = []
  const steps = []
  let started = false
  for (const { type, seq, data } of events) {
    if (seq > end.seq) {
      if (type === 'agent/inbox/spliced' || type === 'user/message' || type === 'turn/start' || type === 'turn/end') return
      continue
    }
    if (type === 'step/start' && data.turn === end.data.turn) started = true
    if (type !== 'agent/inbox/spliced') continue
    const { target, start, removedCount = 0, inserted = [], outcome } = data
    if (target !== 'next-turn' && target !== 'next-step') return
    if (removedCount && outcome !== 'canceled') started = false
    const queue = target === 'next-turn' ? turns : steps
    queue.splice(start, removedCount, ...inserted)
  }
  if (started) return actionableBacklog(turns, steps)
}

function actionableBacklog(turns, steps, since) {
  const actionable = ({ id, time, source }) => id && (since === undefined || time >= since) && !PASSIVE_SOURCES.has(source?.kind)
  const isStepWork = ({ source }) => STEP_WORK.has(source?.kind) ||
    (source?.kind === REMINDER_SOURCE && source.form === 'notice' && Number.isSafeInteger(source.stopTurn))
  if (!turns.some(actionable) && !steps.some(item => actionable(item) && isStepWork(item))) return
  return { nextTurn: turns.map(item => item.id), nextStep: steps.map(item => item.id) }
}

/** 维护期间宿主暂存唤醒请求。只撤回自己的空信号，退出维护后由宿主领取原输入。 */
export async function wakeBacklog(agent, backlog, createUserMessage, current, kind = BOOT_WAKE) {
  const inbox = agent.inbox
  if (typeof agent.runMaintenance !== 'function' || typeof inbox?.remove !== 'function' ||
      typeof agent.steer !== 'function') return false
  const unchanged = () => current() && agent.status === 'idle' && agent.inbox === inbox &&
    Object.entries(backlog).every(([key, ids]) => inbox[key]?.length === ids.length &&
      ids.every((id, i) => id && inbox[key][i].id === id))
  if (!unchanged()) return false
  return agent.runMaintenance(async signal => {
    const wake = createUserMessage({ content: [], source: { kind, form: 'notice', summary: '接回排队输入' } })
    if (signal.aborted || !unchanged() || !wake.id || backlog.nextTurn.includes(wake.id) || backlog.nextStep.includes(wake.id)) return false
    try {
      agent.steer(wake)
    } finally {
      if (inbox.nextStep.some(item => item.id === wake.id)) inbox.remove(wake.id)
    }
    return !signal.aborted
  })
}

/** 在同步投递点重新检查宿主，观察不到完整队列时也不发送。 */
export function submitRecovery(ctx, agent, message, config) {
  if (agent.status !== 'idle' || !inboxEmpty(agent)) return 'skipped'
  agent.followup(message)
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
