import { isHostCancel } from './cancel.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'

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

/** 宿主可在新进程补记中断，跨重启以原回合开始时间为准，不跨分叉继承线。 */
export function isRestartRecovery(events) {
  const boundary = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (!isRecoveryBoundary(boundary)) return false
  const start = events.findLast(event => event.type === 'turn/start' ||
    (event.type === 'session/end-seed' && event.data?.inherited === true))
  return start?.type === 'turn/start' && start.data?.turn === boundary.data?.turn &&
    Number.isFinite(start.time) && start.time < performance.timeOrigin
}

/** 启动新进程会解除 active 目标的自动推进；普通报错也可能解除，不能据此单独恢复。 */
export function resumeGoalAfterRecovery(ctx, agent, config, { canResume = () => true, restart, sent }) {
  try {
    if (!config.resumeGoals || !config.resumePausedGoals || !canResume()) return
    const goals = ctx.get('goals')
    if (typeof goals?.get !== 'function') return
    const view = goals.get(agent)
    const paused = sent && view?.phase === 'paused'
    const disarmed = restart && view?.phase === 'active' && view.activation === 'disarmed'
    if (disarmed && view.roundsStarted >= view.maxGoalRounds) return
    if ((!paused && !disarmed) || typeof view.id !== 'string' || view.id === '' ||
        !Number.isSafeInteger(view.revision) || view.revision <= 0 ||
        !canResume() || isDerivedSessionHeader(agent.session?.header) ||
        (ctx.agents && ctx.agents.get(agent.id) !== agent)) return
    goals.resume(agent, { id: view.id, revision: view.revision })
  } catch (error) {
    try {
      ctx.logger?.warn?.(`[keep-working] 发送后复核或恢复目标失败 ${agent?.id}: ${String(error)}`)
    } catch {}
  }
}
