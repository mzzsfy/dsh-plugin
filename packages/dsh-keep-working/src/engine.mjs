/**
 * 恢复引擎:消费会话事件,在需要续跑时按宿主节奏补一条用户消息。
 *
 * 判定与发送分离:decide 只读事件给出结论,schedule 管节奏,fire 才落地。
 * 状态按会话驻留内存,进程重启清零(重启恢复由 scan.mjs 另行负责)。
 */

import {
  closureVerdict,
  declaredClosure,
  humanJoinedTurn,
  tailAssistantText,
  turnInitiator,
} from './closure.mjs'
import { isHostCancel } from './cancel.mjs'
import { cooldownFor, fillTemplate } from './config.mjs'
import { isTransientFailure, parseFailureFacts } from './failure.mjs'
import { REJECTED_BLOCK_CODE, rearmGoal } from './goal.mjs'
import { pendingInbox, QUEUED_RESUME_TEXT } from './inbox.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'

/**
 * 会停住 agent 的回合终态。
 *
 * 宿主的错误回合在 `turn()` 里抛出,不会再进下一回合,durable inbox 里排队的输入
 * 因此没人消费;这些终态的实时判定必须自己插队唤醒。
 */
const QUEUE_RECOVERY_KINDS = new Set(['error', 'max-tokens', 'interrupted', 'blocked'])

/** 自己发出的消息 id 只保留近期,避免长期驻留。 */
const SENT_ID_MEMORY = 50

/** 离线探测连续失败多少次后放行一次(间隔 15s 时约 5 分钟)。 */
const OFFLINE_RELEASE_ATTEMPTS = 20

/** 拿不到 live agent 时的重试节奏;关标签页的窗口通常几秒内就恢复。 */
const AGENT_RETRY_ATTEMPTS = 10
const AGENT_RETRY_MS = 30_000

/** 等待会话空闲的接回间隔下限,与普通恢复冷却分离。 */
const GOAL_BUSY_RETRY_MIN_MS = 1_000

/** 会话事件读取失败的退避;读不到事件时判定作废,重试才能补上。 */
const OBSERVE_RETRY_MS = [2_000, 10_000, 30_000]

/** 内存状态按会话驻留;只保留近期活跃的会话,闲置状态回收。 */
export const MAX_SESSION_STATES = 256

const isSubagent = (session) => isDerivedSessionHeader(session?.header)

export function createEngine({
  ctx,
  config,
  createUserMessage,
  timers = globalThis,
  now = Date.now,
  probe,
}) {
  const states = new Map()
  let disposed = false
  let unregister

  const stateOf = (sessionId) => {
    let state = states.get(sessionId)
    if (state === undefined) {
      state = {
        consecutive: 0,
        lastAttemptAt: 0,
        lastGoalResumeAt: 0,
        goalRetryTimer: undefined,
        pendingTimer: undefined,
        pending: undefined,
        sentIds: new Set(),
        // 连续离线探测次数:达到阈值放行一次,避免探测口径把恢复永久挂住
        offlineRetries: 0,
        // 回合事件代际:异步观察返回后据此丢弃过期判定
        version: 0,
        // 在途观察计数:回收闲置状态时不得删掉正在判定的会话
        busy: 0,
      }
      states.set(sessionId, state)
      pruneStates()
    }
    return state
  }

  const hasRecovery = (state) => state.pending !== undefined || state.pendingTimer !== undefined || state.busy > 0 || state.goalRetryTimer !== undefined

  function ownsRecovery(sessionId) {
    const state = states.get(sessionId)
    return state !== undefined && hasRecovery(state)
  }

  // 不回收在途恢复。
  const pruneStates = () => {
    if (states.size <= MAX_SESSION_STATES) return
    for (const [sessionId, state] of states) {
      if (states.size <= MAX_SESSION_STATES) break
      if (hasRecovery(state)) continue
      states.delete(sessionId)
    }
  }

  const log = (message) => ctx.logger?.info?.(`[keep-working] ${message}`)

  let queryWarned = false

  /** 实时判定取一次宿主事件观察切面;旧同步读取面已被宿主禁止新增调用。 */
  async function observeEvents(sessionId) {
    const query = ctx.get?.('sessionQuery')
    if (typeof query?.observeSession !== 'function') {
      if (!queryWarned) {
        queryWarned = true
        log('sessionQuery 不可用,实时恢复停用')
      }
      return undefined
    }
    const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
    if (observation === undefined || observation === null) return undefined
    try {
      return observation.events
    } finally {
      observation[Symbol.dispose]?.()
    }
  }

  function cancelPending(state, why) {
    if (state.pendingTimer !== undefined) {
      timers.clearTimeout(state.pendingTimer)
      state.pendingTimer = undefined
    }
    if (state.pending === undefined) return
    state.pending = undefined
    log(`取消待发送(${why})`)
  }

  /** 撤销冷却中的目标接回:人已停手,定时器到点再武装就是抢方向。 */
  function cancelGoalRetry(state, why) {
    if (state.goalRetryTimer === undefined) return
    timers.clearTimeout(state.goalRetryTimer.timer)
    state.goalRetryTimer = undefined
    log(`取消目标接回(${why})`)
  }

  function rememberSent(state, messageId) {
    state.sentIds.add(messageId)
    if (state.sentIds.size <= SENT_ID_MEMORY) return
    const oldest = state.sentIds.values().next().value
    state.sentIds.delete(oldest)
  }

  /** 按 turn/end 的原因给出动作;undefined 表示不恢复,{ closed } 表示正常结案。 */
  function decideByReason(event, state, events) {
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}

    switch (reason.kind) {
      case 'completed': {
        // 末条 assistant 没有可见文本:回合是在没交代的情况下收尾的,按空回合处理
        const answered = tailAssistantText(events, turn).trim() !== ''
        // 关闭结案强制:present/标记仍算结案,交代过就算完成,只保留空回合恢复
        if (!config.enforceClosure) {
          if (closureVerdict(events, turn, { enforce: false }).closed) return { closed: true }
          if (answered) return { closed: true }
          return config.resumeSilentTurns ? { reason: 'silent', text: config.continueTextSilent } : undefined
        }
        const verdict = closureVerdict(events, turn)
        if (verdict.closed) return { closed: true }
        // 有有效文件写入时结案规则优先:没 present 就必须提醒,不能被空回合开关跳过
        if (!answered && verdict.reason !== 'file-write-requires-present') {
          return config.resumeSilentTurns ? { reason: 'silent', text: config.continueTextSilent } : undefined
        }
        // 系统发起的回合(子 agent 回灌、后台任务、定时唤醒)不追纯文本结案:
        // 那个回合本来就是被事件拉起来的,没交代也不代表任务停住。
        // 但写文件不交付是硬约束,与人发起的回合同一口径。
        if (turnInitiator(events, turn) !== 'user') {
          return verdict.reason === 'file-write-requires-present'
            ? { reason: 'closure', text: config.closureText }
            : undefined
        }
        return { reason: 'closure', text: config.closureText }
      }
      case 'error': {
        // 失败回合是被打断的,不是模型自愿收尾:present 只是中途交付,
        // 用它判结案会让"交付过一份文件之后报错"永远静默。只有末行标记才算声明。
        if (declaredClosure(events, turn)) return { closed: true }
        const failure = parseFailureFacts(reason.error)
        if (failure === undefined) {
          // 载荷形状不认识也必须恢复:静默放弃是排查成本最高的失败方式
          log(`错误载荷无法解析,按临时错误恢复: ${JSON.stringify(reason.error)?.slice(0, 200)}`)
        }
        const facts = failure ?? { code: 'UNKNOWN', message: '错误载荷无法解析' }
        if (config.classify && !isTransientFailure(facts, config.retryableErrorPatterns)) {
          log(`跳过永久错误 ${facts.code}: ${facts.message}`)
          return undefined
        }
        return {
          reason: 'error',
          text: fillTemplate(config.continueText, {
            code: facts.code,
            message: facts.message,
            status: facts.status,
          }),
        }
      }
      case 'max-tokens':
        if (declaredClosure(events, turn)) return { closed: true }
        return { reason: 'max-tokens', text: config.continueTextMaxTokens }
      case 'interrupted':
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      case 'aborted': {
        if (!isHostCancel(reason)) return undefined
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      }
      // blocked 不是模型的结案声明,而是宿主 pre-step 被拒(维护闸门、目标预约竞争):
      // 拒绝落在两个 step 之间,等价于中断;归档与子会话由 handBackToGoal 排除
      case 'blocked': {
        if (declaredClosure(events, turn)) return { closed: true }
        return { reason: 'interrupted', text: config.continueTextInterrupted, goalDriven: true }
      }
      default:
        return undefined
    }
  }

  /**
   * 排队输入优先于一切恢复护栏。
   *
   * 失败类终态(报错、截断、中断、宿主拒绝)不唤醒 durable inbox,里面排着的是
   * 人的指令:被连续上限、错误分类或结案标记挡住就永远躺在队列里。这类回合改成
   * 插队唤醒,文案只写「继续」;正常结案与用户主动取消仍按原判定。
   */
  function decide(event, state, events) {
    const reason = event.data?.reason ?? {}
    const decision = decideByReason(event, state, events)
    // 正常结束由宿主自己消费队列,再补一条就是重复回合
    if (reason.kind === 'completed') return decision
    const recoverable =
      QUEUE_RECOVERY_KINDS.has(reason.kind) ||
      // 只有宿主级取消(重启、账号态失效)才算中断;用户点停止保留队列等自己处理
      isHostCancel(reason)
    if (!recoverable) return decision
    if (pendingInbox(events).count === 0) return decision
    return {
      reason: 'queued',
      text: QUEUED_RESUME_TEXT,
      queued: true,
    }
  }

  /**
   * 投递恢复消息。
   *
   * 拿不到 live agent 不能直接丢弃:关标签页/切会话的窗口里 agent 可能正被回收,
   * 稍后重试就能投出去,直接放弃等于把这次恢复永久抹掉。
   */
  function fire(session, state, decision, attempt = 0) {
    if (state.pending !== decision) return
    if (disposed || config.paused || isSessionArchived(session.id)) {
      state.pending = undefined
      return
    }
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) {
      if (attempt >= AGENT_RETRY_ATTEMPTS) {
        state.pending = undefined
        log(`${session.id}: 无 live agent,重试 ${attempt} 次后放弃本次恢复`)
        return
      }
      log(`${session.id}: 无 live agent,${AGENT_RETRY_MS / 1000}s 后重试(${attempt + 1}/${AGENT_RETRY_ATTEMPTS})`)
      state.pendingTimer = timers.setTimeout(() => {
        state.pendingTimer = undefined
        fire(session, state, decision, attempt + 1)
      }, AGENT_RETRY_MS)
      return
    }
    state.pending = undefined
    const message = createUserMessage({
      content: [{ type: 'text', text: decision.text }],
      source: { kind: 'user' },
    })
    try {
      // 排队输入必须插队:followup 会追加到 next-turn 队尾,排在人的指令之后
      if (decision.queued === true) agent.steer(message)
      else agent.followup(message)
    } catch (error) {
      log(`${session.id}: 投递失败 ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    rememberSent(state, message.id)
    state.lastAttemptAt = now()
    state.consecutive += 1
    log(`${session.id}: 已发送恢复消息(${decision.reason},连续 ${state.consecutive})`)
  }

  /**
   * 离线时挂起,联网后自会重试;探测失败按在线处理,避免永久卡住。
   *
   * 探测只看 DNS 解析,系统代理不体现在环境变量里时会把"能上网"判成离线;
   * 因此挂起也有下限:连续离线到阈值就放行一次,宁可多发一条也不能永久停摆。
   */
  function settle(session, state, decision) {
    // 探测在途期间 pending 仍是令牌:新回合或卸载清掉后,迟到的结果必须作废
    if (state.pending !== decision) return
    if (!config.pauseWhenOffline || probe === undefined) {
      fire(session, state, decision)
      return
    }
    probe().then(
      (online) => {
        if (state.pending !== decision) return
        if (disposed || config.paused) {
          state.pending = undefined
          return
        }
        if (!online) {
          state.offlineRetries += 1
          if (state.offlineRetries >= OFFLINE_RELEASE_ATTEMPTS) {
            state.offlineRetries = 0
            log(`${session.id}: 连续离线已达 ${OFFLINE_RELEASE_ATTEMPTS} 次探测,放行一次恢复`)
            fire(session, state, decision)
            return
          }
          if (state.offlineRetries === 1) log(`${session.id}: 探测离线,挂起恢复`)
          state.pendingTimer = timers.setTimeout(() => {
            state.pendingTimer = undefined
            settle(session, state, decision)
          }, config.offlineCheckMs)
          return
        }
        state.offlineRetries = 0
        fire(session, state, decision)
      },
      () => {
        if (state.pending !== decision) return
        state.offlineRetries = 0
        fire(session, state, decision)
      },
    )
  }

  function schedule(session, state, decision) {
    if (disposed || config.paused) return
    if (isSubagent(session)) return
    if (state.pendingTimer !== undefined || state.pending !== undefined) {
      log(`${session.id}: 已有在途决定,丢弃本次(${decision.reason})`)
      return
    }
    // 超过快重试额度不再彻底停手:长任务可能连续失败多次,停到真人回来就是静默。
    // 低频节奏复用退避上界,频率与 backoffMaxMs 同级,不会刷屏也不会丢任务。
    const capped = decision.queued !== true && state.consecutive >= config.maxConsecutive
    if (capped) log(`${session.id}: 已超快重试额度 ${config.maxConsecutive},按低频继续`)
    const cooldown = capped
      ? Math.max(config.backoffMaxMs, config.cooldownMs)
      : cooldownFor(config, state.consecutive)
    // 墙钟回拨会让 now() - lastAttemptAt 变负,按 0 处理,避免冷却被放大
    const elapsed = Math.max(0, now() - state.lastAttemptAt)
    const delay = Math.max(config.graceMs, cooldown - elapsed)
    state.pending = decision
    state.pendingTimer = timers.setTimeout(() => {
      state.pendingTimer = undefined
      settle(session, state, decision)
    }, delay)
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    const state = stateOf(session.id)
    switch (event.type) {
      case 'turn/start':
        state.version += 1
        cancelPending(state, '新回合开始')
        return
      case 'turn/end':
        state.version += 1
        return observeTurnEnd(session, state, event, state.version)
      default:
        return
    }
  }

  let archiveWarned = false
  /** 归档集合只读:读不到按未归档处理,写操作的方向性由 scan 负责。 */
  function isSessionArchived(sessionId) {
    try {
      const ids = ctx.get('workspaceRegistry')?.archivedSessionIds
      if (ids === undefined || ids === null || typeof ids[Symbol.iterator] !== 'function') return false
      for (const id of ids) if (id === sessionId) return true
      return false
    } catch (error) {
      // 实时路径无法像扫描那样重试:按未归档放行,但留一次观测面
      if (!archiveWarned) {
        archiveWarned = true
        log(`归档集合不可用,按未归档处理: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
  }

  /** 冷却到点再接一次:回落消息所在回合可能正常结束,不会再产生 blocked 事件。 */
  function scheduleGoalRetry(session, state, goalId, decision, delayMs) {
    const existing = state.goalRetryTimer
    if (existing !== undefined && existing.goalId === goalId) {
      existing.decision = decision
      return
    }
    cancelGoalRetry(state, '目标已更换')
    const retry = { goalId, decision, timer: undefined }
    retry.timer = timers.setTimeout(() => {
      state.goalRetryTimer = undefined
      retryBlockedGoal(session, state, retry)
    }, Math.max(0, delayMs))
    state.goalRetryTimer = retry
  }

  function retryBlockedGoal(session, state, { goalId, decision }) {
    if (disposed || config.paused || isSubagent(session)) return
    if (isSessionArchived(session.id)) return
    const goals = ctx.get('goals')
    if (goals === undefined) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    // 回合在跑说明已有驱动方:推迟到下次冷却,不在别人的回合里改目标态
    if (agent.status === 'running') {
      scheduleGoalRetry(session, state, goalId, decision, Math.max(GOAL_BUSY_RETRY_MIN_MS, config.cooldownMs))
      return
    }
    let view
    try {
      view = goals.get(agent)
    } catch {
      return
    }
    if (view?.phase !== 'blocked' || view.id !== goalId || view.blockedReason?.code !== REJECTED_BLOCK_CODE) return
    if (!rearmGoal(ctx, agent, config, view)) return
    if (state.pending === decision) cancelPending(state, '已交回 goal 驱动')
    state.lastGoalResumeAt = now()
    state.consecutive = 0
    log(`${session.id}: 冷却结束,已交回 goal 驱动`)
  }

  /**
   * blocked 回合的目标接回:目标仍归 driver 或人已暂停时不补消息,能接回就接回,
   * 接不回按普通中断补消息(冷却与异常都不能把会话留在无人驱动的状态)。
   */
  function handBackToGoal(session, state, decision) {
    if (disposed || config.paused) return false
    if (isSubagent(session)) return true
    if (isSessionArchived(session.id)) {
      log(`${session.id}: 会话已归档,不恢复`)
      return true
    }
    const goals = ctx.get('goals')
    if (goals === undefined) return false
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return false
    let view
    try {
      view = goals.get(agent)
    } catch {
      return false
    }
    // 目标已完结:没有驱动方,按普通回合处理
    if (view === undefined || view.phase === 'complete') return false
    // driver 还在驱动,或人已暂停:补消息会抢方向
    if (view.phase === 'active' && view.activation !== 'disarmed') {
      log(`${session.id}: 目标 active 且已武装,交回 driver`)
      return true
    }
    if (view.phase === 'paused' && !config.resumePausedGoals) {
      log(`${session.id}: 目标已暂停,不接管`)
      return true
    }
    // 非预检拒绝的阻塞是模型或人的判断,等人处理
    if (view.phase === 'blocked' && view.blockedReason?.code !== REJECTED_BLOCK_CODE) {
      log(`${session.id}: 目标阻塞码 ${view.blockedReason?.code},等待人工`)
      return true
    }
    const elapsed = Math.max(0, now() - state.lastGoalResumeAt)
    if (state.lastGoalResumeAt !== 0 && elapsed < config.cooldownMs) {
      log(`${session.id}: 目标接回冷却中,先补中断消息`)
      scheduleGoalRetry(session, state, view.id, decision, config.cooldownMs - elapsed)
      return false
    }
    if (!rearmGoal(ctx, agent, config, view)) {
      log(`${session.id}: 目标接回失败,改按普通中断补消息`)
      return false
    }
    cancelGoalRetry(state, '已交回 goal 驱动')
    state.lastGoalResumeAt = now()
    state.consecutive = 0
    log(`${session.id}: 已交回 goal 驱动`)
    return true
  }

  async function observeTurnEnd(session, state, event, version, attempt = 0) {
    state.busy += 1
    try {
      await handleTurnEnd(session, state, event, version, attempt)
    } catch (error) {
      log(`${session.id}: 回合判定失败 ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      state.busy -= 1
    }
  }

  async function handleTurnEnd(session, state, event, version, attempt) {
    const current = () => !disposed && !config.paused && state.version === version
    if (!current()) return
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}
    cancelPending(state, '回合结束')
    // 用户中断是人的决定:冷却中的目标接回同样作废,不能在人停手后再把目标拉起来
    if (reason.kind === 'aborted' && !isHostCancel(reason)) cancelGoalRetry(state, '用户中断')
    let events
    try {
      events = await observeEvents(session.id)
    } catch (error) {
      log(`${session.id}: 读取会话事件失败 ${error instanceof Error ? error.message : String(error)}`)
      // 读取失败按未裁决处理:这是本回合最后一次判定机会,丢弃就再也没有事件来补
      const delay = OBSERVE_RETRY_MS[attempt]
      if (delay === undefined || !current()) return
      state.pendingTimer = timers.setTimeout(() => {
        state.pendingTimer = undefined
        void observeTurnEnd(session, state, event, version, attempt + 1)
      }, delay)
      return
    }
    // 观察是异步的:期间来了新的回合事件,本次判定整体作废
    if (events === undefined || !current()) return
    // 真人一开口就恢复额度:封顶不能把活人挡在外面。
    // 判定按消息 id 排除本插件自投递的消息;只要回合内出现过真人消息就算,
    // 因为插件插队的「继续」可能排在回合最前面,真人指令跟在后面。
    if (humanJoinedTurn(events, turn, state.sentIds)) {
      if (state.consecutive > 0) log(`${session.id}: 用户介入,连续计数清零`)
      state.consecutive = 0
      state.lastAttemptAt = 0
    }
    const decision = decide(event, state, events)
    // 正常结案代表恢复目的已达成:清零连续计数,后续回合重新获得额度
    if (decision?.closed === true) {
      state.consecutive = 0
      state.lastAttemptAt = 0
      log(`${session.id}: 已结案,连续计数清零`)
      return
    }
    if (decision === undefined) return
    if (decision.goalDriven === true && handBackToGoal(session, state, decision)) return
    schedule(session, state, decision)
  }

  function attach() {
    if (unregister !== undefined) return unregister
    unregister = ctx.on('session/event', onSessionEvent)
    return unregister
  }

  function dispose() {
    disposed = true
    for (const state of states.values()) {
      cancelPending(state, '插件卸载')
      cancelGoalRetry(state, '插件卸载')
    }
    states.clear()
    unregister?.()
    unregister = undefined
  }

  function updateConfig(nextConfig) {
    config = nextConfig
    if (!config.paused) return
    for (const state of states.values()) {
      state.version += 1
      cancelPending(state, '插件已暂停')
      cancelGoalRetry(state, '插件已暂停')
    }
  }

  return { attach, dispose, updateConfig, onSessionEvent, ownsRecovery, stateCount: () => states.size }
}
