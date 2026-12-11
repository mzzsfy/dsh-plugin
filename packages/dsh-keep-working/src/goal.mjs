/**
 * 目标(goal)的冷启动恢复:有目标却没有下一轮的会话,必须再交给 driver。
 *
 * 重启把目标一律置为 disarmed,而 driver 只在"已经武装且空闲"时才排下一轮。
 * 判定只回答一件事——这个会话还该不该继续做它自己的目标:人已经收手的不算,
 * 其余毁自进程的中断一律恢复;中止原因才是人收手的凭据。
 */

import { matchMarker } from './closure.mjs'
import { isHostCancel } from './cancel.mjs'

/** 宿主基础设施拒绝(维护闸门、归档竞争)写下的阻塞码;模型自述阻塞不走这里。 */
export const REJECTED_BLOCK_CODE = 'prompt-rejected'

/** 已读到目标时复用同一切面,避免校验与接回命中不同目标。`tail` 是尾巴的末条可见文本。 */
export function rearmGoal(ctx, agent, config, observedView, tail = '') {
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
    // 其余阻塞码是"没它做不下去"的判断,不是人的决定:复核尾巴没声明受阻就交回,
    // 让模型带着上一次的阻塞说明继续,而不是等一个可能永远不来的人
    if (view.phase === 'blocked' && matchMarker(tail) !== 'blocked') {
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
 * 目标是否需要下一轮。
 *
 * - `active`:没做完,重启后没人接,必须恢复
 * - `blocked`:`prompt-rejected` 是基础设施拒绝,同样恢复;其余阻塞码是"模型或人说
 *   做不下去"的判断,但要以尾巴里的 `TASK_BLOCKED` 声明为准——没声明就不算数
 * - `paused` / `complete`:人的决定或已完成,不恢复
 */
export function goalResumable(view, config, tailText = '') {
  if (view === undefined || view.revision === undefined) return false
  if (view.phase === 'complete') return false
  if (view.phase === 'paused') return config.resumePausedGoals === true
  if (view.phase === 'blocked') {
    return view.blockedReason?.code === REJECTED_BLOCK_CODE || matchMarker(tailText) !== 'blocked'
  }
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
