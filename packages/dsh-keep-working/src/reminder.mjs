/**
 * 增量提醒:长回合里按表面计量增量重新投放结案规则。
 *
 * 规则本身经系统提示词常驻,这里只解决"同一份提示词在很长的上下文里被稀释"。
 * 计量下降(工具结果被剪枝、压缩改写表面)必须重锚基线:否则增量停在原地甚至
 * 变负,提醒从此不再发出——这是实测到的主要失效形态。
 */

import { isDerivedSessionHeader } from './session-kind.mjs'

/** 注入消息的来源标记:不是真人输入,不参与回合发起、排队唤醒与连续计数。 */
export const REMINDER_SOURCE = 'keep-working:reminder'

/** 单会话的增量游标。 */
export function createReminderState() {
  return { baseline: undefined, lastSeen: undefined, fired: 0 }
}

/**
 * 推进一个观测点。
 *
 * 首次观测只取基准;计量比上次小视为表面被改写,重锚而不计入增量。
 * @returns {{ state: object, fire: boolean }} fire 为真时调用方注入一条提醒。
 */
export function advanceReminder(state, totalTokens, threshold) {
  if (!Number.isFinite(totalTokens) || !(threshold > 0)) return { state, fire: false }
  if (state.baseline === undefined || totalTokens < state.lastSeen) {
    return { state: { ...state, baseline: totalTokens, lastSeen: totalTokens }, fire: false }
  }
  if (totalTokens - state.baseline < threshold) {
    return { state: { ...state, lastSeen: totalTokens }, fire: false }
  }
  return { state: { baseline: totalTokens, lastSeen: totalTokens, fired: state.fired + 1 }, fire: true }
}

/**
 * 按 agent 挂载提醒;返回撤销函数。
 *
 * 每个 agent 的注册都挂在它自己的上下文下(agent 释放即撤销),插件卸载时再由
 * 本函数的撤销函数兜底,避免只依赖单侧清理。
 */
export function attachReminder({ ctx, createUserMessage, readConfig }) {
  const states = new WeakMap()
  const disposers = new Map()

  const disposeAgent = (agent) => {
    const dispose = disposers.get(agent)
    disposers.delete(agent)
    try { dispose?.() } catch { /* 卸载期间的清理失败不影响其余 agent */ }
  }

  const onCreated = ctx.on('agent/created', ({ agent }) => {
    const agentCtx = agent?.ctx
    if (typeof agentCtx?.effect !== 'function' || typeof agentCtx?.on !== 'function') return
    const dispose = agentCtx.effect(
      () => {
        const off = agentCtx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          // 被拒的步骤没有进入请求,不消耗提醒额度
          if (decision?.kind === 'reject') return decision
          const config = readConfig()
          if (config.enforceClosure !== true || config.paused === true) return decision
          const threshold = config.closureReminderTokens
          if (!(threshold > 0)) return decision
          if (isDerivedSessionHeader(agent.session?.header)) return decision
          const meter = ctx.get('tokenMeter')
          if (typeof meter?.measure !== 'function') return decision
          let totalTokens
          try {
            totalTokens = meter.measure(agent.session)?.totalTokens
          } catch {
            return decision
          }
          const step = advanceReminder(states.get(agent) ?? createReminderState(), totalTokens, threshold)
          states.set(agent, step.state)
          if (!step.fire) return decision
          try {
            agent.inject?.(createUserMessage({
              content: [{ type: 'text', text: config.closureText }],
              source: { kind: REMINDER_SOURCE },
            }))
          } catch (error) {
            ctx.logger?.warn?.(`[keep-working] 增量提醒注入失败: ${error instanceof Error ? error.message : String(error)}`)
          }
          return decision
        })
        return () => off?.()
      },
      'keep-working reminder',
    )
    disposers.set(agent, dispose)
  })

  return () => {
    onCreated?.()
    for (const agent of [...disposers.keys()]) disposeAgent(agent)
  }
}