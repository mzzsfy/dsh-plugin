/**
 * 目标(goal)的冷启动恢复:有目标却没有下一轮的会话,必须再交给 driver。
 *
 * 重启把目标一律置为 disarmed,而 driver 只在"已经武装且空闲"时才排下一轮。
 * 判定只回答一件事——这个会话还该不该继续做它自己的目标:人已经收手的不算,
 * 其余毁自进程的中断一律恢复;中止原因才是人收手的凭据。
 */

import { isHostCancel } from './cancel.mjs'

/**
 * 续跑资格判据。
 *
 * 只有 `armed` 的目标会被 driver 排下一轮;`disarmed` 的目标从此不再有人驱动,
 * 宿主在每回合报错后都会把它 disarm,所以"目标还在却停摆"的正常落点就是它。
 */
export function goalDrivable(view) {
  return view?.phase === 'active' && (view.activation === undefined || view.activation === 'armed')
}

/**
 * 目标是不是靠本插件排轮才走得下去的。
 *
 * driver 只驱动 active 且已武装的目标,其余"目标还在"的状态都等于没人驱动,必须由
 * 本插件补下一轮(见 sendGoalRound)。`paused` 由 handBackToGoal 自己按开关判定,
 * `complete` 已经做完这一轮,不归本插件续。
 */
export function goalOwnsRecovery(view) {
  return goalDrivable(view)
}

/**
 * 已读到目标时复用同一切面,避免校验与接回命中不同目标。
 *
 * 只把"没人驱动"的目标交回 driver:目标一旦回到 `active` 且武装,后续轮次由 driver
 * 自己排。`complete` 只说明这一轮的目标做完了,不是用户停下,一样要接回——先清掉
 * 旧目标再建新目标,带着原目标继续做。
 */
export function rearmGoal(ctx, agent, config, observedView) {
  if (!config.resumeGoals) return false
  const goals = ctx.get('goals')
  if (goals === undefined) return false
  try {
    const view = observedView ?? goals.get(agent)
    if (view === undefined || view.revision === undefined) return false
    const ref = { id: view.id, revision: view.revision }
    if (view.phase === 'complete') {
      // 宿主不让 complete 目标回到 active:清掉再建,目标是长期任务,做完了还有下一轮
      goals.clear(agent, ref)
      const created = goals.create(agent, {
        objective: view.objective,
        maxGoalRounds: view.maxGoalRounds,
      })
      return created !== undefined
    }
    if (view.phase === 'active' && view.activation === 'disarmed') {
      goals.resume(agent, ref)
      return true
    }
    // 暂停多半是打断后的默认落点,不是人的决定;关掉开关才按人工处理
    if (view.phase === 'paused' && config.resumePausedGoals) {
      goals.resume(agent, ref)
      return true
    }
    if (view.phase === 'blocked') {
      goals.resume(agent, ref)
      return true
    }
    return false
  } catch (error) {
    try { ctx.logger?.warn?.(`[keep-working] goal 恢复失败 ${agent?.id}: ${String(error)}`) } catch {}
    return false
  }
}

/**
 * 目标轮消息的来源标记:宿主按它把这一轮记成目标的第 `round` 轮。
 *
 * 插件替 driver 排轮时必须带上完整的来源,否则宿主既不记轮次,pre-step 也会把
 * 这条消息当成插队输入,目标永远等不到下一轮。
 */
export function goalRoundSource(view, round) {
  return { kind: 'goal', goalId: view.id, revision: view.revision, round }
}

/**
 * 为目标的下一轮扩一个轮次额度。
 *
 * 宿主的严格 fold 要求目标轮恰好是 `roundsStarted + 1` 且不超过 `maxGoalRounds`;
 * 额度用满时只能先加额度。加一之后若提前结束,`roundsStarted < maxGoalRounds` 不会
 * 触发宿主的轮数校验,残留的空额度无害。
 */
export function extendGoalRounds(ctx, agent, view) {
  const goals = ctx.get('goals')
  if (goals?.edit === undefined) return undefined
  try {
    return goals.edit(agent, { id: view.id, revision: view.revision }, { maxGoalRounds: view.maxGoalRounds + 1 })
  } catch (error) {
    try { ctx.logger?.warn?.(`[keep-working] 目标额度扩展失败 ${agent?.id}: ${String(error)}`) } catch {}
    return undefined
  }
}

/**
 * 目标是否需要下一轮(冷启动扫描口径)。
 *
 * 目标还在就还要人继续做:只有人主动收手才不恢复。宿主把 pause 当作人工决定,
 * 所以 `paused` 是唯一由人决定停下的阶段;`complete` 只说明这一轮的目标做完了,
 * 不是用户停下,照样恢复。
 */
export function goalResumable(view, config) {
  if (view === undefined || view.revision === undefined) return false
  if (view.phase === 'paused') return config.resumePausedGoals === true
  return true
}

/**
 * 这次结束是不是中断;undefined 表示正常收尾。
 *
 * - 回合没闭合:宿主认为回合没走完
 * - `aborted`:只有宿主级取消(重启、账号态失效、旧格式导入)算;人点停止、父 agent
 *   释放都不算,目标原样暂停等人工处理
 * - `forked` 等其它终态:不归中断口径管,目标是否继续由目标状态自己回答
 */
export function interruptedBoundary(boundary) {
  if (boundary?.type !== 'turn/end') return 'open-turn'
  const reason = boundary.data?.reason ?? {}
  if (reason.kind === 'completed' || reason.kind === 'forked') return undefined
  if (reason.kind === 'aborted') return isHostCancel(reason) ? (reason.reason?.kind ?? 'aborted') : undefined
  return reason.kind ?? 'unknown'
}
