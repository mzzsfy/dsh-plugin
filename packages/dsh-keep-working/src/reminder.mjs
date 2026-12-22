/**
 * 增量提醒:长回合里按表面计量增量重新投放结案规则。
 *
 * 规则本身经系统提示词常驻,这里只解决"同一份提示词在很长的上下文里被稀释"。
 * 触发要同时满足两条:相对上次提醒点的计量增量达到阈值,且自上次提醒以来又调用了
 * 足够多次工具。只看计量时,一次大输入、一次大输出就能顶满阈值,提醒会在相邻两步里
 * 反复开火;要求工具调用次数才能把两次提醒拉开到有实际进展的间隔。两个额度互不相欠:
 * 增量够了但工具次数不够时只等工具,额度留着,不因为慢一步就白攒一个阈值。
 *
 * 计量基准在第一次到达起注水位时落定,之后累加;水位(默认 60k)之前的上下文经系统提示词
 * 常驻,不算增量。表面计量比上次小是剪枝/压缩改写,重锚而不是让增量变负。
 */

import { REMINDER_SOURCE } from './closure.mjs'
import { resolveConfig } from './config.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'

export function createNotice(createUserMessage, text, { summary = '未结案提醒', stopTurn } = {}) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: REMINDER_SOURCE, form: 'notice', summary, ...(stopTurn === undefined ? {} : { stopTurn }) },
  })
}

/** 进程级工具调用计数:宿主没有单独的工具事件面,订阅 session/event 自己数,按会话 id 记。 */
const TOOL_COUNTER = Symbol.for('@mzzsfy/dsh-keep-working/reminder-tool-count')

/**
 * 游标。sinceTools 是同一个观测点上一轮读到的"自上次提醒以来的工具调用次数",
 * 把会话级累计计数换算成本轮增量。
 */
export function createReminderState() {
  return { baseline: undefined, lastSeen: undefined, fired: 0, sinceTools: 0, toolBaseline: 0 }
}

/**
 * 推进一个观测点,返回是否需要投递提醒。
 *
 * @param {object} state 上一个观测点的游标
 * @param {number} totalTokens 表面计量
 * @param {number} toolCalls 自上次提醒以来的工具调用次数
 * @param {number} threshold 两次提醒之间的计量增量
 * @param {number} floorTokens 起注水位:计量到此值才开始累计
 * @param {number} minToolCalls 两次提醒之间最少的工具调用次数
 * @returns {{ state: object, fire: boolean }}
 */
export function advanceReminder(state, totalTokens, toolCalls, threshold, floorTokens, minToolCalls) {
  if (!Number.isFinite(totalTokens) || !(threshold > 0)) return { state, fire: false }
  const carry = (nextBaseline, tools = toolCalls) => ({
    state: { baseline: nextBaseline, lastSeen: totalTokens, fired: state.fired, sinceTools: tools },
    fire: false,
  })
  if (state.baseline === undefined) {
    // 水位之前只跟进;第一步越过水位只落基准,同一步不补发
    if (totalTokens < floorTokens) return { state, fire: false }
    return carry(totalTokens)
  }
  if (totalTokens < floorTokens || totalTokens < (state.lastSeen ?? 0)) {
    // 表面被改写(剪枝、压缩):重锚,并从零重数工具次数
    return carry(totalTokens, 0)
  }
  // 增量不够只跟进;增量够而工具次数不够时额度留着,不至于因为工具调用慢一步就白攒一个阈值
  if (totalTokens - state.baseline < threshold) return carry(state.baseline, toolCalls)
  if (toolCalls < (minToolCalls ?? 0)) return carry(state.baseline, toolCalls)
  return {
    state: { baseline: totalTokens, lastSeen: totalTokens, fired: state.fired + 1, sinceTools: 0 },
    fire: true,
  }
}

function toolCounters() {
  globalThis[TOOL_COUNTER] ??= new Map()
  return globalThis[TOOL_COUNTER]
}

/**
 * 按 agent 挂载提醒;返回撤销函数。
 *
 * 这里只接收 cordis 静态配置:运行期配置(含面板覆盖)必须每步现读。挂载发生在 apply,
 * 而面板写入只改配置行、不会重挂运行中的 agent,把读数交给挂载时刻的闭包等于开关失效。
 */
export function attachReminder({ ctx, createUserMessage, readConfig, readOverrides }) {
  const currentConfig = () => resolveConfig(readConfig?.(), readOverrides?.())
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
    const sessionId = agent.session?.id
    const counters = toolCounters()
    const dispose = agentCtx.effect(
      () => {
        const offCall = agentCtx.on('session/event', (session, event) => {
          if (event?.type !== 'tool/call' || session?.id !== sessionId) return
          counters.set(sessionId, (counters.get(sessionId) ?? 0) + 1)
        })
        const offStep = agentCtx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          // 被拒的步骤没有进入请求,不消耗提醒额度
          if (decision?.kind === 'reject') return decision
          if (payload?.signal?.aborted) return decision
          if (!Array.isArray(decision?.messages)) return decision
          // 宿主会跳过空首步和被过滤为空的继续,无实际请求
          if (decision.messages.length === 0 && (payload?.step === 1 || (payload?.messages?.length ?? 0) > 0)) return decision
          // 真人优先，停轮通知所在步骤也不叠加提醒。
          if (decision.messages.some(({ source }) => source?.kind === 'user' || source?.kind === REMINDER_SOURCE)) return decision
          const config = currentConfig()
          if (config.enforceClosure !== true || config.paused === true) return decision
          // 运行中注入默认关闭:每个观测点先看这道闸门
          if (config.closureReminder !== true) return decision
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
          const state = states.get(agent) ?? createReminderState()
          const toolCallCount = counters.get(sessionId) ?? 0
          const toolBaseline = state.toolBaseline ?? 0
          const toolCallsSinceLast = Math.max(0, toolCallCount - toolBaseline)
          const reanchored = state.baseline !== undefined
            && (totalTokens < (state.lastSeen ?? 0))
          const step = advanceReminder(
            state,
            totalTokens,
            toolCallsSinceLast,
            threshold,
            config.closureReminderFloorTokens,
            config.closureReminderToolCalls,
          )
          states.set(agent, {
            ...step.state,
            toolBaseline: step.fire || reanchored ? toolCallCount : toolBaseline,
          })
          if (!step.fire) return decision
          // 只把提醒合并进当前实际步骤,不改原数组,也不开新步
          try {
            const admitted = decision.messages
            const notice = createNotice(createUserMessage, config.closureText)
            return { ...decision, messages: [...admitted, notice] }
          } catch (error) {
            ctx.logger?.warn?.(`[keep-working] 增量提醒投递失败: ${error instanceof Error ? error.message : String(error)}`)
            return decision
          }
        })
        return () => {
          offCall?.()
          offStep?.()
        }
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
