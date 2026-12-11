/**
 * 目标(goal)的冷启动恢复:有目标却没有下一轮的会话,必须再交给 driver。
 *
 * 重启把目标一律置为 disarmed,而 driver 只在"已经武装且空闲"时才排下一轮。
 * 判定只回答一件事——这个会话还该不该继续做它自己的目标:人已经收手的不算,
 * 其余毁自进程的中断一律恢复;中止原因才是人收手的凭据。
 */

import { isHostCancel } from './cancel.mjs'

/** 宿主基础设施拒绝(维护闸门、归档竞争)写下的阻塞码;模型自述阻塞不走这里。 */
export const REJECTED_BLOCK_CODE = 'prompt-rejected'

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
 * 本插件补下一轮(见 sendGoalProbe)。`paused` 由 handBackToGoal 自己按开关判定。
 */
export function goalOwnsRecovery(view) {
  return goalDrivable(view)
}

/**
 * 已读到目标时复用同一切面,避免校验与接回命中不同目标。
 *
 * 只把"没人驱动"的目标交回 driver:目标一旦回到 `active` 且武装,后续轮次由 driver
 * 自己排。`blocked` 是模型在本回合末行的结案声明,原样保留等下一次人开口。
 */
export function rearmGoal(ctx, agent, config, observedView) {
  if (!config.resumeGoals) return false
  const goals = ctx.get('goals')
  if (goals === undefined) return false
  try {
    const view = observedView ?? goals.get(agent)
    if (view === undefined || view.revision === undefined) return false
    const ref = { id: view.id, revision: view.revision }
    if (view.phase === 'active' && view.activation === 'disarmed') {
      goals.resume(agent, ref)
      return true
    }
    // 暂停多半是打断后的默认落点,不是人的决定;关掉开关才按人工处理
    if (view.phase === 'paused' && config.resumePausedGoals) {
      goals.resume(agent, ref)
      return true
    }
    // 预检拒绝不是模型声明受阻:不重新武装就永远停在 blocked,人工不点就没有下一轮
    if (view.phase === 'blocked' && view.blockedReason?.code === REJECTED_BLOCK_CODE) {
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
 * - `active`:没做完,重启后没人接,必须恢复
 * - `blocked`:`prompt-rejected` 是基础设施拒绝,同样恢复;其余阻塞码是模型在本回合
 *   末行写下的 `TASK_BLOCKED` 声明,原样保留,等下一次人开口
 * - `paused`:打断后的落点,继续跑
 * - `complete`:已完成,不恢复
 */
export function goalResumable(view, config) {
  if (view === undefined || view.revision === undefined) return false
  if (view.phase === 'complete') return false
  if (view.phase === 'paused') return config.resumePausedGoals === true
  if (view.phase === 'blocked') return view.blockedReason?.code === REJECTED_BLOCK_CODE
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
