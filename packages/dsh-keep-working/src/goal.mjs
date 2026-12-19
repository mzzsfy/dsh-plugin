/**
 * 目标(goal)的恢复分流:complete / blocked / paused 重新交回驱动,active 一律不干预。
 *
 * 宿主在重启与回合报错后都会把目标 disarm,恢复后的武装决定留给人(与宿主工具层
 * "resume 需要真人"同一策略):插件不干预 active 目标、不补消息。complete 用 create
 * 原子重建,失败时旧目标原样保留;中止原因才是人收手的凭据。
 */

import { isHostCancel } from './cancel.mjs'

/**
 * 目标恢复归属:所有 active 目标都归目标路径自己(宿主 driver 或人工),插件不得插手。
 *
 * 返回 true 时调用方必须放弃普通恢复:不补消息、不重新武装。
 */
export function goalOwnsRecovery(view) {
  return view?.phase === 'active'
}

/**
 * 已读到目标时复用同一切面,避免校验与接回命中不同目标。
 *
 * complete 用 create 直接重建:宿主允许 create 替换 complete 目标,失败时旧目标
 * 原样保留可重试,不丢目标也不留墓碑。active 一律不干预;blocked / paused 按配置
 * 重新武装。
 */
export function rearmGoal(ctx, agent, config, observedView) {
  if (!config.resumeGoals) return false
  const goals = ctx.get('goals')
  if (goals === undefined) return false
  try {
    const view = observedView ?? goals.get(agent)
    if (view === undefined || view.revision === undefined) return false
    if (view.phase === 'complete') {
      const created = goals.create(agent, {
        objective: view.objective,
        maxGoalRounds: view.maxGoalRounds,
      })
      return created !== undefined
    }
    // active 不干预:武装与否都是宿主 driver 与人的事
    if (view.phase === 'active') return false
    const ref = { id: view.id, revision: view.revision }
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
 * 目标是否还需要插件恢复(冷启动扫描口径)。
 *
 * active 目标不干预:重启扫描不碰 active 目标,恢复只面向 complete / blocked /
 * paused(未关 resumePausedGoals);宿主把恢复后的武装决定留给人。
 */
export function goalResumable(view, config) {
  if (view === undefined || view.revision === undefined) return false
  if (view.phase === 'active') return false
  if (view.phase === 'paused') return config.resumePausedGoals === true
  return true
}

/**
 * 这次结束是不是中断;undefined 表示正常收尾。
 *
 * - 回合没闭合:宿主认为回合没走完
 * - `aborted`:只有用户点停止不算;父 agent 释放、宿主重启等宿主级取消都算中断,
 *   目标照常按相位分流(判定带 `resume:goal:<取消原因>`)
 * - `forked` 等其它终态:不归中断口径管,目标是否继续由目标状态自己回答
 */
export function interruptedBoundary(boundary) {
  if (boundary?.type !== 'turn/end') return 'open-turn'
  const reason = boundary.data?.reason ?? {}
  if (reason.kind === 'completed' || reason.kind === 'forked') return undefined
  if (reason.kind === 'aborted') return isHostCancel(reason) ? (reason.reason?.kind ?? 'aborted') : undefined
  return reason.kind ?? 'unknown'
}
