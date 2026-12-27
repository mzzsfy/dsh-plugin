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

/** 用户手动发送的消息所在首步不恢复目标。 */
function hasManualUserMessage(messages) {
  return messages.some(message => message?.source?.kind === 'user')
}

/** 只在已准入的非用户首步复核当前目标；失败历史和补发额度不参与。 */
export function attachGoalRecovery(ctx, enabled) {
  return ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (step !== 1 || decision?.kind !== 'enter' || !decision.messages?.length) return decision
    if (hasManualUserMessage(decision.messages)) return decision
    try {
      const current = () => !signal.aborted && agent.status === 'running' && agent.session &&
        !isDerivedSessionHeader(agent.session.header) && enabled(agent.session.id) && ctx.agents.get(agent.id) === agent
      if (!current()) return decision
      const goals = ctx.get('goals')
      const view = goals?.get?.(agent)
      if (view?.phase !== 'paused' && !(view?.phase === 'active' && view.activation === 'disarmed')) return decision
      if (view.roundsStarted >= view.maxGoalRounds || typeof view.id !== 'string' || !view.id ||
          !Number.isSafeInteger(view.revision) || view.revision <= 0 || !current()) return decision
      goals.resume(agent, { id: view.id, revision: view.revision })
    } catch (error) {
      try { ctx.logger?.warn?.(`[keep-working] 首步恢复目标失败 ${agent?.id}: ${String(error)}`) } catch {}
    }
    return decision
  }, { prepend: true })
}
