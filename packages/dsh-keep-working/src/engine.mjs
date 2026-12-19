/**
 * 恢复引擎:消费会话事件,在需要续跑时按宿主节奏补一条用户消息。
 *
 * 判定与发送分离:decide 只读事件给出结论,schedule 管节奏,fire 才落地。
 * 发送额度驻留内存；未完成投递的会话边界和消息 ID 由插件日志跨代保留。
 */

import {
  closureVerdict,
  declaredClosure,
  humanJoinedTurn,
  tailAssistantText,
  turnInitiator,
  turnSlice,
} from './closure.mjs'
import { isHostCancel } from './cancel.mjs'
import { cooldownFor, fillTemplate } from './config.mjs'
import { parseFailureFacts } from './failure.mjs'
import { goalOwnsRecovery, goalResumable, rearmGoal } from './goal.mjs'
import {
  attemptsIn,
  createGoalGate,
  goalGateBlock,
  markGoalFailure,
  markGoalProgress,
  markGoalResume,
  messagesIn,
  producedEvidence,
} from './goal-gate.mjs'
import { hasPendingMessage, pendingAfterFailure, pendingInbox, QUEUED_RESUME_TEXT, QUEUE_WAKE_TEXT, submitRecovery, tailInbox, WAKE_SOURCE, RESUME_SOURCE } from './inbox.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { coldResumeReason, goalViewOf, resumeText, tailVerdict } from './scan.mjs'
import { randomUUID } from 'node:crypto'

/**
 * 会停住 agent 的回合终态。
 *
 * 宿主的错误回合在 `turn()` 里抛出,不会再进下一回合,durable inbox 里排队的输入
 * 因此没人消费;这些终态的实时判定必须自己插队唤醒。
 */
const QUEUE_RECOVERY_KINDS = new Set(['error', 'max-tokens', 'interrupted', 'blocked'])

/** 需要把会话交回 goal driver 的恢复决定。 */
const wantsGoalHandoff = (decision) => decision?.goalDriven === true || decision?.handoff === true

/** 自己发出的消息 id 只保留近期,避免长期驻留。 */
const SENT_ID_MEMORY = 50

/** 离线探测连续失败多少次后放行一次(间隔 15s 时约 5 分钟)。 */
const OFFLINE_RELEASE_ATTEMPTS = 20

/** 恢复消息入队后到这里复核是否真的开出了回合。 */
const ADMIT_VERIFY_MS = 1_000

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
  journal,
  journalState = { changes: new Map(), cancelUnrestored: false },
}) {
  const { changes: journalChanges } = journalState
  const states = new Map()
  let disposed = false
  let unregister
  let journalTimer
  let cleanupTimer
  function markPause() {
    journalState.cancelUnrestored = true
    journalState.pauseId = randomUUID()
  }
  if (config.paused) markPause()

  const retryDelay = (attempt) => OBSERVE_RETRY_MS[attempt] ??
    Math.max(OBSERVE_RETRY_MS.at(-1), config.backoffMaxMs)

  function saveRecovery(state) {
    const entry = state.recovery
    if (entry === undefined || journal === undefined) return
    journal.put({ ...entry, pauseId: journalState.pauseId })
    if (state.recovery === entry) journalChanges.delete(entry.id)
  }

  function scheduleJournalCleanup() {
    if (cleanupTimer !== undefined || journalChanges.size === 0 || disposed) return
    cleanupTimer = timers.setTimeout(() => {
      cleanupTimer = undefined
      for (const [id, entry] of journalChanges) persistJournalChange(id, entry)
      scheduleJournalCleanup()
    }, retryDelay(OBSERVE_RETRY_MS.length))
    cleanupTimer?.unref?.()
  }

  // 待删回执也保留回合边界，不能借清理旧回执阻挡新回合。
  function persistJournalChange(id, entry) {
    try {
      if (entry.retired) journal.remove(id)
      else journal.put(entry)
      journalChanges.delete(id)
      return true
    } catch (error) {
      log(`${id}: 保存补发撤销失败 ${error.message}`)
      return false
    }
  }

  function changeJournal(id, entry) {
    if (journal === undefined) return
    journalChanges.set(id, entry)
    const saved = persistJournalChange(id, entry)
    scheduleJournalCleanup()
    return saved
  }

  function retryRecovery(id, state, attempt, error, run) {
    log(`${id}: 补发待复核 ${error instanceof Error ? error.message : String(error)}`)
    const delay = retryDelay(attempt)
    if (state.recovery !== undefined) {
      state.recovery.dueAt = now() + delay
      try { saveRecovery(state) } catch (error) { log(`${id}: 保存重试时间失败 ${error.message}`) }
    }
    state.pendingTimer = timers.setTimeout(() => {
      state.pendingTimer = undefined
      return run(attempt + 1)
    }, delay)
    state.pendingTimer?.unref?.()
  }

  function finishRecovery(state) {
    state.cursor = undefined
    if (state.recovery === undefined) return
    const entry = state.recovery
    const { id } = entry
    state.recovery = undefined
    state.handoffPending = false
    clearAdmitVerify(state)
    const retired = { ...entry, retired: true }
    if (changeJournal(id, retired) === false) {
      try { journal.put(retired) } catch (error) {
        log(`${id}: 记录撤销失败 ${error.message}`)
      }
    }
  }

  const stateOf = (sessionId) => {
    let state = states.get(sessionId)
    if (state === undefined) {
      state = {
        consecutive: 0,
        lastAttemptAt: 0,
        // 目标接回闸门:连续零产出到顶就停下等人工
        goalGate: createGoalGate(),
        goalRetryTimer: undefined,
        pendingTimer: undefined,
        verifyTimer: undefined,
        /** 因宿主释放 agent 而中止的本回合旧 agent:不得再向它投递或交回目标。 */
        dying: undefined,
        /** 因等待替换 agent 而推迟的目标交接,换上新 agent 后仍需补做。 */
        handoffPending: false,
        pending: undefined,
        sentIds: new Set(),
        // 连续离线探测次数:达到阈值放行一次,避免探测口径把恢复永久挂住
        offlineRetries: 0,
        // 回合事件代际:异步观察返回后据此丢弃过期判定
        version: 0,
        // 已计过零产出的回合:按回合号去重,观察重试不重复计数
        zeroCountedTurn: undefined,
        // 已处理过的真人消息 id:同一真人消息退回后不重复重置计数
        seenHumanIds: new Set(),
        // 在途观察计数:回收闲置状态时不得删掉正在判定的会话
        busy: 0,
      }
      states.set(sessionId, state)
      pruneStates(sessionId)
    }
    return state
  }

  const hasRecovery = (state) => state.recovery !== undefined || state.pending !== undefined ||
    state.pendingTimer !== undefined || state.verifyTimer !== undefined || state.busy > 0 ||
    state.goalRetryTimer !== undefined

  function ownsRecovery(sessionId, events) {
    const state = states.get(sessionId)
    const receipt = state?.recovery ?? journalChanges.get(sessionId)
    // 冷扫先读尾态；同一个撤销回执不能拦住后来出现的新回合。
    if ((receipt?.cancelled || receipt?.retired) &&
        (events === undefined || boundaryOf(events)?.seq > receipt.seq)) return false
    if ((state !== undefined && hasRecovery(state)) || journalChanges.has(sessionId)) return true
    if (journalTimer === undefined) return false
    try { return journal?.has?.(sessionId) === true } catch { return true }
  }

  // 不回收在途恢复。
  const pruneStates = (keep) => {
    if (states.size <= MAX_SESSION_STATES) return
    for (const [sessionId, state] of states) {
      if (states.size <= MAX_SESSION_STATES) break
      if (sessionId === keep || hasRecovery(state)) continue
      states.delete(sessionId)
    }
  }

  const log = (message) => {
    try { ctx.logger?.info?.(`[keep-working] ${message}`) } catch {}
  }

  let queryWarned = false

  /** 实时判定取一次宿主事件观察切面;旧同步读取面已被宿主禁止新增调用。 */
  async function observeSession(sessionId) {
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
      const { events, header } = observation
      if (!Array.isArray(events)) return undefined
      if (header?.id !== undefined && header.id !== sessionId) throw new Error('观察返回了不同的会话')
      return { events, header }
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

  const isFreshHuman = (state, id) =>
    typeof id === 'string' && !state.sentIds.has(id) && !state.seenHumanIds.has(id)

  function resetForHuman(sessionId, state, id) {
    state.seenHumanIds.add(id)
    if (state.consecutive > 0) log(`${sessionId}: 用户介入,连续计数清零`)
    state.consecutive = 0
    state.lastAttemptAt = 0
    markGoalProgress(state.goalGate)
  }


  /** 按 turn/end 的原因给出动作;undefined 表示不恢复,{ closed } 表示正常结案。 */
  function decideByReason(event, state, events) {
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}

    switch (reason.kind) {
      case 'completed': {
        // 末条 assistant 没有可见文本:回合是在没交代的情况下收尾的,按空回合处理
        const answered = tailAssistantText(events, turn).trim() !== ''
        // 关闭结案强制:末行标记仍算结案,交代过就算完成,只保留空回合恢复
        if (!config.enforceClosure) {
          if (closureVerdict(events, turn).closed) return { closed: true }
          if (answered) return { closed: true, goalDriven: true }
          return config.resumeSilentTurns ? { reason: 'silent', text: config.continueTextSilent } : undefined
        }
        if (closureVerdict(events, turn).closed) return { closed: true }
        if (!answered) {
          return config.resumeSilentTurns ? { reason: 'silent', text: config.continueTextSilent } : undefined
        }
        // 系统发起的回合(子 agent 回灌、后台任务、定时唤醒)不追结案标记:
        // 那个回合本来就是被事件拉起来的,没交代也不代表任务停住。
        if (turnInitiator(events, turn) !== 'user') return undefined
        // 交代过但没有结案标记:目标还在就继续,goalDriven 让续跑走目标路径而不是普通提醒
        return { reason: 'closure', text: config.closureText, goalDriven: true }
      }
      case 'error': {
        // 失败回合是被打断的,不是模型自愿收尾,只有末行标记才算声明。
        if (declaredClosure(events, turn)) return { closed: true }
        const failure = parseFailureFacts(reason.error)
        if (failure === undefined) {
          // 载荷形状不认识也必须恢复:静默放弃是排查成本最高的失败方式
          log(`错误载荷无法解析,按临时错误恢复: ${JSON.stringify(reason.error)?.slice(0, 200)}`)
        }
        const facts = failure ?? { code: 'UNKNOWN', message: '错误载荷无法解析' }
        return {
          reason: 'error',
          text: fillTemplate(config.continueText, {
            code: facts.code,
            message: facts.message,
            status: facts.status,
          }),
          // 宿主在 agent/error 时会 disarm 目标:不交回目标路径,接回就永远没人做
          goalDriven: true,
        }
      }
      case 'max-tokens':
        if (declaredClosure(events, turn)) return { closed: true }
        return { reason: 'max-tokens', text: config.continueTextMaxTokens }
      case 'interrupted':
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      case 'aborted': {
        if (!isHostCancel(reason)) return undefined
        return { reason: 'interrupted', text: config.continueTextInterrupted, handoff: true }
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
   * 队列优先于一切恢复护栏。
   *
   * 失败类终态(报错、截断、中断、宿主拒绝)不唤醒 durable inbox,里面排着的是
   * 人的指令:被连续上限、错误分类或结案标记挡住就永远躺在队列里。队列里有人的
   * 内容时它自己就是下一步要执行的事,只插一句空唤醒把它带起来,不再追加恢复文案。
   */
  function recoveryTail(event, state, events) {
    const reason = event?.data?.reason ?? {}
    const decision = event === undefined ? undefined : decideByReason(event, state, events)
    // 正常结束由宿主自己消费队列,再补一条就是重复回合
    if (reason.kind === 'completed') return decision
    const recoverable =
      QUEUE_RECOVERY_KINDS.has(reason.kind) ||
      // 只有宿主级取消(重启、账号态失效)才算中断;用户点停止保留队列等自己处理
      isHostCancel(reason)
    if (!recoverable) return decision
    const inbox = pendingInbox(events)
    if (inbox.content > 0) {
      // 队列里排着人的指令,结案标记也不能让队列躺着
      return { reason: 'queued', text: QUEUE_WAKE_TEXT, queued: true, wakeOnly: true }
    }
    // next-step 里漏网的子 agent 回灌:失败回合已把驱动置 idle,没有步骤边界 claim 它,
    // 下一次唤醒时作为 next-step 输入被同一批判取;空唤醒能把它带起来
    if (pendingAfterFailure(events).content > 0) {
      return { reason: 'queued', text: QUEUE_WAKE_TEXT, queued: true, wakeOnly: true }
    }
    return decision
  }

  /**
   * 投递恢复消息。
   *
   * 拿不到 live agent 不能直接丢弃:关标签页/切会话的窗口里 agent 可能正被回收,
   * 稍后重试就能投出去,直接放弃等于把这次恢复永久抹掉。
   */
  function boundaryOf(events) {
    return events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  }

  function recoveryStatus(events, recovery) {
    const boundary = boundaryOf(events)
    if (boundary === undefined || boundary.seq < recovery.seq) throw new Error('观察切面尚未追到待补发回合')
    if (boundary.type !== (recovery.open ? 'turn/start' : 'turn/end') ||
        boundary.seq !== recovery.seq || boundary.data?.turn !== recovery.turn) return 'superseded'
    // 真人消息真正消费才取消，单纯排队仍应该唤醒。一次投递已受理则不再重复。
    for (let index = events.length - 1; index >= 0 && events[index].seq > recovery.seq; index -= 1) {
      const { type, data } = events[index]
      if (type === 'user/message' && data?.id === recovery.messageId && recovery.messageId !== undefined) return 'superseded'
      if (type === 'user/message' && data?.source?.kind === 'user' && !recovery.open) return 'superseded'
      if (type === 'agent/inbox/spliced' && recovery.messageId !== undefined &&
          data?.inserted?.some((message) => message.id === recovery.messageId)) {
        return hasPendingMessage(events, recovery.messageId) ? 'admitted' : 'superseded'
      }
    }
    return 'pending'
  }

  function settleObserved(state, events) {
    if (state.recovery === undefined) return false
    const status = recoveryStatus(events, state.recovery)
    if (status === 'superseded') {
      finishRecovery(state)
      return true
    }
    if (state.recovery.cancelled) return true
    if (status === 'admitted') {
      log(`${state.recovery.id}: 补发已入队，复核是否真的开出了回合`)
      scheduleAdmitVerify({ id: state.recovery.id }, state, state.recovery, ADMIT_VERIFY_MS)
    }
    return status !== 'pending'
  }

  function clearAdmitVerify(state) {
    if (state.verifyTimer === undefined) return
    timers.clearTimeout(state.verifyTimer)
    state.verifyTimer = undefined
  }

  function scheduleAdmitVerify(session, state, recovery, delay, attempt = 0) {
    if (disposed || config.paused || recovery.cancelled || state.recovery !== recovery) return
    clearAdmitVerify(state)
    state.verifyTimer = timers.setTimeout(() => {
      state.verifyTimer = undefined
      void verifyAdmitted(session, state, recovery, attempt)
    }, delay)
    state.verifyTimer?.unref?.()
  }

  /**
   * 入队不等于已开回合:宿主在 agent 释放窗口里会把唤醒吞掉,消息留在 durable inbox。
   * 复核到那一刻仍未开回合时,对当前空闲 agent 补一次空唤醒;目标会话优先交回 driver。
   */
  async function verifyAdmitted(session, state, recovery, attempt) {
    if (disposed || config.paused || recovery.cancelled || state.recovery !== recovery) return
    state.busy += 1
    try {
      const observed = await observeSession(session.id)
      if (disposed || config.paused || state.recovery !== recovery) return
      if (observed === undefined) throw new Error('会话观察未就绪')
      if (isDerivedSessionHeader(observed.header)) {
        finishRecovery(state)
        return
      }
      const status = recoveryStatus(observed.events, recovery)
      if (status === 'superseded') {
        finishRecovery(state)
        return
      }
      if (status === 'pending') {
        if (state.pending !== undefined || state.pendingTimer !== undefined) {
          scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
          return
        }
        const boundary = boundaryOf(observed.events)
        const decision = boundary === undefined ? undefined : latestDecision(boundary, state, observed.events)
        if (decision === undefined) {
          finishRecovery(state)
          return
        }
        schedule(session, state, decision, observed.events, now())
        return
      }
      if (status !== 'admitted') {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      if (isSessionArchived(session.id, true)) {
        finishRecovery(state)
        return
      }
      const agent = await resolveRecoverableAgent(session.id, state)
      if (disposed || config.paused || state.recovery !== recovery) return
      if (agent === undefined) {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      if (state.dying !== undefined && state.dying !== agent) state.dying = undefined
      if (isSubagent(agent.session ?? session)) {
        finishRecovery(state)
        return
      }
      if (isSessionArchived(session.id, true)) {
        finishRecovery(state)
        return
      }
      if (ctx.agents.get(session.id) !== agent) {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      if (agent.status === 'running') {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      const latestObservation = await observeSession(session.id)
      if (disposed || config.paused || state.recovery !== recovery) return
      if (latestObservation === undefined) throw new Error('会话观察未就绪')
      const boundary = boundaryOf(latestObservation.events)
      const decision = boundary === undefined ? undefined : latestDecision(boundary, state, latestObservation.events)
      if (decision?.closed === true) {
        finishRecovery(state)
        return
      }
      const liveAgent = ctx.agents.get(session.id)
      if (liveAgent !== agent || isSessionArchived(session.id, true) || isSubagent(liveAgent?.session ?? session) ||
          liveAgent?.status === 'running') {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      const cursor = latestObservation.events.at(-1)?.seq
      if (Number.isSafeInteger(cursor) && Number.isSafeInteger(liveAgent?.session?.seq) &&
          liveAgent.session.seq - 1 !== cursor) {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      const inbox = tailInbox(latestObservation.events, recovery.messageId)
      const ownPending = recovery.messageId !== undefined && hasPendingMessage(latestObservation.events, recovery.messageId)
      if (inbox.count === 0 && !ownPending) {
        finishRecovery(state)
        return
      }
      let goal
      try {
        goal = ctx.get('goals')?.get(liveAgent)
      } catch (error) {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      if (goalOwnsRecovery(goal) || (goal?.phase === 'paused' && !config.resumePausedGoals)) {
        finishRecovery(state)
        return
      }
      // 恢复消息自己也算 durable inbox 内容,只把它以外的排队输入当成人优先
      if (inbox.content === 0) {
        const fallback = { reason: 'goal', text: config.continueTextInterrupted, goalDriven: true }
        if (handBackToGoal({ id: session.id, header: latestObservation.header }, state, decision ?? fallback)) {
          finishRecovery(state)
          return
        }
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: QUEUE_WAKE_TEXT }],
        source: { kind: WAKE_SOURCE },
      })
      if (ctx.agents.get(session.id) !== agent || isSessionArchived(session.id, true)) return
      rememberSent(state, message.id)
      const submitted = submitRecovery(agent, message, true, (reason) => log(`${session.id}: ${reason}`))
      if (submitted !== 'submitted') {
        finishRecovery(state)
        return
      }
      state.lastAttemptAt = now()
      log(`${session.id}: 补发已入队但未开回合,已补唤醒`)
    } catch (error) {
      if (!disposed && !config.paused && state.recovery === recovery) {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
      }
    } finally {
      state.busy -= 1
    }
  }

  /** 取当前活着的 agent;正在释放的那一个视为不可用,等替换者上线。 */
  async function resolveRecoverableAgent(sessionId, state) {
    let agent = ctx.agents.get(sessionId)
    if (state.dying !== undefined && agent === state.dying) return undefined
    if (agent !== undefined) return agent
    state.dying = undefined
    const controller = ctx.get?.('sessionController')
    if (typeof controller?.resolveAgent !== 'function') throw new Error('没有可用的会话 agent')
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved?.error !== undefined) throw resolved.error
    agent = ctx.agents.get(sessionId)
    return state.dying !== undefined && agent === state.dying ? undefined : agent
  }

  function latestDecision(event, state, events) {
    if (!state.recovery?.cold) return recoveryTail(event, state, events)
    const verdict = tailVerdict(events, now(), config, undefined, false)
    if (!verdict.startsWith('resume:')) return undefined
    // 冷恢复重判补目标口径:journal 接管的冷扫条目在引擎里重试时,
    // 目标相位按同一事件流折叠重判,事件里没有 goal/change 时回退 live goals 服务
    // (实时面存在 agent,服务视图比事件折叠更权威),active 一律不干预(undefined 即放弃投递)
    let goalView = goalViewOf(events)
    if (goalView === undefined) {
      try {
        const agent = ctx.agents.get(state.recovery.id)
        goalView = agent === undefined ? undefined : ctx.get('goals')?.get(agent)
      } catch { goalView = undefined }
    }
    const goalVerdict = coldResumeReason(events, verdict, goalView, config)
    const resumed = goalVerdict ?? verdict
    if (!resumed.startsWith('resume:')) return undefined
    // 队列里还有别人的内容:只唤醒,不再追加恢复文案
    if (resumed === 'resume:queued' && tailInbox(events).content > 0) {
      return { reason: resumed, text: resumeText(config, resumed), queued: true }
    }
    // 目标口径让位于真人排队输入:只唤醒,队列清空后才按相位接回
    if (resumed.startsWith('resume:goal:') && tailInbox(events).content > 0) {
      return { reason: resumed, text: QUEUE_WAKE_TEXT, queued: true, wakeOnly: true }
    }
    // 目标口径的普通回落与实时路径同构:带 goalDriven 走交回 driver,交不回才补文案
    if (resumed.startsWith('resume:goal:')) {
      return { reason: resumed, text: resumeText(config, resumed), goalDriven: true }
    }
    return { reason: resumed, text: resumeText(config, resumed), queued: resumed === 'resume:queued' }
  }

  function fire(session, state, decision, attempt = 0) {
    const current = () => state.pending === decision && !disposed && !config.paused
    if (!current()) return
    const recovery = state.recovery
    const finish = () => {
      if (!current()) return
      state.pending = undefined
      finishRecovery(state)
    }
    const failed = (error) => {
      if (current()) retryRecovery(session.id, state, attempt, error, (next) => fire(session, state, decision, next))
    }

    function canSubmit(agent, cursor) {
      if (!current()) return false
      if (isSessionArchived(session.id, true) || isSubagent(agent.session ?? session)) {
        finish()
        return false
      }
      if (state.dying !== undefined && agent === state.dying) throw new Error('会话 agent 正在释放')
      if (ctx.agents.get(session.id) !== agent || agent.status === 'running' ||
          (Number.isSafeInteger(agent.session?.seq) && agent.session.seq - 1 !== cursor)) {
        throw new Error('会话切面已变化或仍在执行')
      }
      return current()
    }

    function deliver(agent, latest, cursor) {
      if (!canSubmit(agent, cursor)) return
      if (state.dying !== undefined && state.dying !== agent) state.dying = undefined
      if (latest === undefined || latest.closed === true) {
        finish()
        return
      }
      // 目标已交给 driver 时不再补第二条消息,队列里的输入留给 driver 排的下一轮
      const goal = ctx.get('goals')?.get(agent)
      if (goalOwnsRecovery(goal) || (goal?.phase === 'paused' && !config.resumePausedGoals)) {
        finish()
        return
      }
      if (latest.queued !== true && state.handoffPending && wantsGoalHandoff(latest) &&
          handBackToGoal(session, state, latest)) {
        state.handoffPending = false
        finish()
        return
      }
      state.handoffPending = false
      if (isSessionArchived(session.id, true) || ctx.agents.get(session.id) !== agent) return
      // 唤醒只把队列带起来,要做什么由队列内容承载;其余按尾态文案投递
      const waking = latest.wakeOnly === true || latest.queued === true
      const message = createUserMessage({
        content: [{ type: 'text', text: waking ? QUEUE_WAKE_TEXT : latest.text }],
        source: { kind: waking ? WAKE_SOURCE : RESUME_SOURCE },
      })
      if (!current()) return
      if (recovery !== undefined) {
        recovery.messageId = message.id
        saveRecovery(state)
      }
      if (!canSubmit(agent, cursor)) return
      if (isSessionArchived(session.id, true) || ctx.agents.get(session.id) !== agent) return
      const liveGoal = ctx.get('goals')?.get(agent)
      if (goalOwnsRecovery(liveGoal) || (liveGoal?.phase === 'paused' && !config.resumePausedGoals)) {
        finish()
        return
      }
      // 投递可同步触发新回合，先登记消息来源。
      rememberSent(state, message.id)
      const submitted = submitRecovery(agent, message, waking, (reason) => log(`${session.id}: ${reason}`))
      if (submitted !== 'submitted') {
        finish()
        return
      }
      // 入队不等于已唤醒。下一回合开始才清除记录；此间冷扫不能再投一条。
      if (journal === undefined) finish()
      else if (current()) state.pending = undefined
      state.lastAttemptAt = now()
      state.consecutive += 1
      log(`${session.id}: 已发送恢复消息(${latest.reason},连续 ${state.consecutive})`)
    }

    try {
      if (isSessionArchived(session.id, true)) {
        finish()
        return
      }
      const agent = ctx.agents.get(session.id)
      if (state.dying !== undefined && agent === state.dying) throw new Error('会话 agent 正在释放')
      if (agent?.status === 'running') throw new Error('仍在执行')
      const nextSeq = agent?.session?.seq ?? session.seq
      const needsRead = attempt > 0 || (Number.isSafeInteger(nextSeq) && nextSeq - 1 !== state.cursor)
      if (agent !== undefined && !needsRead) {
        deliver(agent, decision, state.cursor)
        return
      }
      return observeSession(session.id).then(async (view) => {
        if (!current()) return
        if (view === undefined) throw new Error('会话观察未就绪')
        const { events, header } = view
        if (isDerivedSessionHeader(header)) {
          finish()
          return
        }
        const boundary = boundaryOf(events)
        if (settleObserved(state, events)) {
          state.pending = undefined
          return
        }
        if (isSessionArchived(session.id, true)) {
          finish()
          return
        }
        const live = await resolveRecoverableAgent(session.id, state)
        if (!current()) return
        if (live === undefined) throw new Error('会话 agent 正在释放或未就绪')
        deliver(live, boundary === undefined ? decision : latestDecision(boundary, state, events), events.at(-1)?.seq ?? -1)
      }).catch(failed)
    } catch (error) {
      failed(error)
    }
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
    if (!config.pauseWhenOffline || probe === undefined) return fire(session, state, decision)
    let result
    try {
      result = probe()
    } catch {
      state.offlineRetries = 0
      return fire(session, state, decision)
    }
    return Promise.resolve(result).then(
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

  function schedule(session, state, decision, events, dueAt) {
    if (disposed || config.paused) return
    if (isSubagent(session)) return
    if (state.pendingTimer !== undefined || state.pending !== undefined) {
      log(`${session.id}: 已有在途决定,丢弃本次(${decision.reason})`)
      return
    }
    // 超过快重试额度仍不彻底停手:低频继续,但计数仍按连续上限推进。
    // 超过快重试额度后按低频退避,但不完全停手。
    const capped = state.consecutive >= config.maxConsecutive
    if (capped) log(`${session.id}: 已超快重试额度 ${config.maxConsecutive},按低频继续`)
    const cooldown = capped
      ? Math.max(config.backoffMaxMs, config.cooldownMs)
      : cooldownFor(config, state.consecutive)
    // 墙钟回拨会让 now() - lastAttemptAt 变负,按 0 处理,避免冷却被放大
    const elapsed = Math.max(0, now() - state.lastAttemptAt)
    const delay = dueAt === undefined ? Math.max(config.graceMs, cooldown - elapsed) : Math.max(0, dueAt - now())
    state.pending = decision
    state.cursor = events.at(-1)?.seq ?? -1
    if (state.recovery !== undefined) {
      state.recovery.dueAt = now() + delay
      try { saveRecovery(state) } catch (error) { log(`${session.id}: 保存补发时间失败 ${error.message}`) }
    }
    state.pendingTimer = timers.setTimeout(() => {
      state.pendingTimer = undefined
      return settle(session, state, decision)
    }, delay)
  }

  /** 会话是否带目标:没有目标时目标交接路径不参与。 */
  function hasGoal(session) {
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return false
    try {
      return ctx.get('goals')?.get(agent) !== undefined
    } catch {
      return false
    }
  }

  /**
   * 目标刚被接回、driver 还在排轮。
   *
   * driver 会一次性排完目标直到宿主自己的 driverTurn 上限,这个空窗里补消息只会
   * 白跑一个回合;真到了回合结束,driver 该排的早就排了。
   */
  function driverPending(state) {
    const gate = state.goalGate
    return gate.lastResumeAt !== 0 && Math.max(0, now() - gate.lastResumeAt) < config.cooldownMs
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    const state = stateOf(session.id)
    switch (event.type) {
      case 'user/message':
      case 'agent/inbox/spliced': {
        const messages = event.type === 'user/message'
          ? [event.data]
          : (event.data?.inserted ?? [])
        const fresh = messages.filter((message) => message?.source?.kind === 'user' && isFreshHuman(state, message.id))
        if (fresh.length === 0) break
        for (const message of fresh) {
          resetForHuman(session.id, state, message.id)
        }
        break
      }
      case 'turn/start':
        state.version += 1
        state.dying = undefined
        cancelPending(state, '新回合开始')
        finishRecovery(state)
        return
      case 'turn/end': {
        state.version += 1
        cancelPending(state, '回合结束')
        finishRecovery(state)
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') {
          const agent = ctx.agents.get(session.id)
          if (agent !== undefined) state.dying = agent
        }
        if (reason?.kind === 'aborted' && !isHostCancel(reason)) {
          cancelGoalRetry(state, '用户中断')
          return
        }
        if (config.paused || isSubagent(session)) return
        const turn = event.data?.turn
        if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(turn)) {
          const cooldown = state.consecutive >= config.maxConsecutive
            ? Math.max(config.backoffMaxMs, config.cooldownMs)
            : cooldownFor(config, state.consecutive)
          const delay = Math.max(config.graceMs, cooldown - Math.max(0, now() - state.lastAttemptAt))
          state.recovery = { id: session.id, seq: event.seq, turn, dueAt: now() + delay }
        }
        return observeTurnEnd(session, state, event, state.version)
      }
      default:
        return
    }
  }

  let archiveWarned = false
  /** 归档集合只读:读不到按未归档处理,写操作的方向性由 scan 负责。 */
  function isSessionArchived(sessionId, strict = false) {
    try {
      const registry = ctx.get('workspaceRegistry')
      const ids = registry?.archivedSessionIds
      if (typeof ids?.[Symbol.iterator] !== 'function') {
        if (strict) throw new Error('归档集合未就绪')
        return false
      }
      for (const id of ids) if (id === sessionId) return true
      return false
    } catch (error) {
      if (strict) throw error
      // 旧目标接回路径保留既有归档判定。
      if (!archiveWarned) {
        archiveWarned = true
        log(`归档集合不可用,按未归档处理: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
  }

  /** 冷却到点再接一次:回落消息所在回合可能正常结束,不会再产生 blocked 事件。 */
  function retryBlockedGoal(session, state, { goalId, decision }) {
    if (disposed || config.paused || isSubagent(session)) return
    if (isSessionArchived(session.id)) return
    const goals = ctx.get('goals')
    if (goals === undefined) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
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
    if (view?.id !== goalId) return
    const blocked = goalGateBlock(state.goalGate, config)
    if (blocked !== undefined) {
      log(`${session.id}: ${blocked},冷却到点也不接回`)
      return
    }
    const resumable = (view.phase === 'blocked') ||
      (view.phase === 'paused' && config.resumePausedGoals === true)
    if (!resumable || !rearmGoal(ctx, agent, config, view)) return
    if (state.pending === decision) {
      cancelPending(state, '已交回 goal 驱动')
      finishRecovery(state)
    }
    markGoalResume(state.goalGate, now())
    state.consecutive = 0
    state.lastAttemptAt = 0
    log(`${session.id}: 冷却结束,已交回 goal 驱动`)
  }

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
    if (agent === undefined || (state.dying !== undefined && agent === state.dying)) return false
    // 目标视图读不到说明暂不可判定:向上传播,由调用链的重试面暂缓,不得当成
    // "没有目标"回落普通恢复——那会在目标归属未明时投递,抢走 driver 的方向
    const view = goals.get(agent)
    // 目标已清空:没有驱动方,按普通回合处理
    if (view === undefined) return false
    // driver 还在驱动:补消息会抢方向
    if (goalOwnsRecovery(view)) {
      log(`${session.id}: 目标 active 且已武装,交回 driver`)
      return true
    }
    // 暂停是打断后的默认落点,不是人工决定:接回目标驱动
    if (view.phase === 'paused' && !config.resumePausedGoals) {
      log(`${session.id}: 目标已暂停,不接管`)
      return true
    }
    // 连续零产出到顶:交回 driver 也只是白排一轮,停下等人工
    const blocked = goalGateBlock(state.goalGate, config)
    if (blocked !== undefined) {
      log(`${session.id}: ${blocked},不再接回目标`)
      return true
    }
    const elapsed = Math.max(0, now() - state.goalGate.lastResumeAt)
    const cooled = state.goalGate.lastResumeAt === 0 || elapsed >= config.cooldownMs
    // 重新武装:驱动的仍是同一条目标,成功时不另补目标轮,交给宿主轮次时机。
    // active 目标由目标路径自己负责,插件不在这里重新武装或伪造目标轮。
    const rearmable = cooled && goalResumable(view, config)
    const rearmed = rearmable && rearmGoal(ctx, agent, config, view)
    if (rearmed) {
      cancelGoalRetry(state, '已交回 goal 驱动')
      markGoalResume(state.goalGate, now())
      state.consecutive = 0
      log(`${session.id}: 已重新武装并交回 goal 驱动`)
      return true
    }
    // 没发出去:冷却中按普通继续文案补一条,暂停目标到点再接。
    // 非 active 目标禁止伪造目标轮:只能按真实状态延期或正常恢复。
    if (view.phase === 'paused') {
      log(`${session.id}: 目标接回冷却中,先补中断消息`)
      scheduleGoalRetry(session, state, view.id, decision, Math.max(0, config.cooldownMs - elapsed))
    }
    decision.goalDriven = false
    return false
  }

  /** 回合结束后的裁决:显式回合事件与冷扫接管共用,`event` 缺省表示冷扫。 */
  async function observeTurnEnd(session, state, event, version, attempt = 0) {
    const current = () => !disposed && !config.paused && state.version === version
    if (!current()) return
    state.busy += 1
    try {
      if (event !== undefined) saveRecovery(state)
      const view = await observeSession(session.id)
      if (!current()) return
      if (view === undefined) throw new Error('会话观察未就绪')
      if (isDerivedSessionHeader(view.header)) {
        finishRecovery(state)
        return
      }
      const { events } = view
      const recovery = state.recovery
      if (settleObserved(state, events)) return
      const boundary = event ?? boundaryOf(events)
      noteDyingAgent(session, state, boundary, events)
      // 冷扫条目(journal 接管)的判定每次都从当前观察重算,不存在旧裁决残留,
      // 目标交接不需要 realtime 的首轮限制
      handleTurnEnd(session, state, boundary, events,
        event === undefined ? recovery?.dueAt : undefined,
        (event !== undefined && attempt === 0) || recovery?.cold === true)
    } catch (error) {
      if (!current()) return
      retryRecovery(session.id, state, attempt, error, (next) => observeTurnEnd(session, state, event, version, next))
    } finally {
      state.busy -= 1
    }
  }

  /** 释放方尚未物化替换者时,记下这个旧 agent,后续不得再向它投递。 */
  function noteDyingAgent(session, state, boundary, events) {
    const reason = boundary?.data?.reason ?? {}
    if (reason.kind !== 'aborted' || reason.reason?.kind !== 'disposed') return
    const live = ctx.agents.get(session.id)
    if (live === undefined) return
    // 观察切面落后于 agent 时无法区分旧代理与替换者,宁可不动
    const liveSeq = Number.isSafeInteger(live.session?.seq) ? live.session.seq - 1 : undefined
    if (liveSeq !== undefined && events.at(-1)?.seq !== liveSeq) return
    const restored = events.some((item) => item.seq > boundary.seq && item.type === 'session/end-seed')
    if (restored) return
    state.dying = live
  }

  /**
   * 这一回合有没有产出:可见文本、或收到过流式响应。
   *
   * 目标会话里两样都没有的回合是零产出(链路没通、首字没出),连续零产出由目标
   * 闸门叫停,不再一轮接一轮地重试。
   */
  function turnProduced(events, turn) {
    return producedEvidence({
      tailText: tailAssistantText(events, turn),
      attempts: attemptsIn(turnSlice(events, turn)),
      messages: messagesIn(turnSlice(events, turn)),
    })
  }

  function handleTurnEnd(session, state, event, events, dueAt, allowExistingGoalHandoff) {
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}
    if (reason.kind === 'aborted' && !isHostCancel(reason)) cancelGoalRetry(state, '用户中断')
    // 真人一开口就恢复额度:封顶不能把活人挡在外面。按消息 id 去重:同一 id
    // 的排队/退回/消费重放只算一次,插件自投递消息按 sentIds 排除。
    for (const message of turnSlice(events, turn)) {
      if (message?.type !== 'user/message' || message.data?.source?.kind !== 'user') continue
      const id = message.data?.id
      if (isFreshHuman(state, id)) resetForHuman(session.id, state, id)
    }
    const produced = turnProduced(events, turn)
    const decision = latestDecision(event, state, events)
    // 正常结案或有产出代表本轮有效:清零连续计数与零产出计数,后续回合重新获得额度
    if (decision?.closed === true) {
      state.consecutive = 0
      state.lastAttemptAt = 0
      markGoalProgress(state.goalGate)
      log(`${session.id}: 已结案,连续计数清零`)
    } else if (produced) {
      state.consecutive = 0
      state.lastAttemptAt = 0
      markGoalProgress(state.goalGate)
      log(`${session.id}: 本轮有产出,退避与零产出计数清零`)
    } else if (decision !== undefined && reason.kind !== 'completed') {
      // 没换来产出的失败回合:排队与空唤醒同样计一次零产出,到顶即停手等人工
      if (turn === undefined || state.zeroCountedTurn !== turn) {
        state.zeroCountedTurn = turn
        markGoalFailure(state.goalGate)
      }
    } else if (decision?.reason === 'silent' && (turn === undefined || state.zeroCountedTurn !== turn)) {
      // 空回合(含 completed 空回合)同样累计零产出,到顶停手。
      state.zeroCountedTurn = turn
      markGoalFailure(state.goalGate)
    }
    // 队列唤醒只有真正带起回合后才算从空链路恢复:这里不重置退避计数,
    // 每次失败都继续累计;有产出分支已单独清零。
    const live = ctx.agents.get(session.id)
    const awaitReplacement = state.dying !== undefined && (live === undefined || live === state.dying)
    const hostCancel = decision?.handoff === true
    const handoffReady = wantsGoalHandoff(decision) && (allowExistingGoalHandoff || hostCancel)
    const blocked = goalGateBlock(state.goalGate, config) !== undefined
    if (decision === undefined || blocked) {
      finishRecovery(state)
      return
    }
    // 正常结案与冷扫看到的"skip:已结案 + 非 active 目标"是同一事实面:
    // 无真人介入时复用冷扫同一套守卫(handBackToGoal)即时接回,冷却中由它排
    // 到点接回;真人插过话是人亲手结案,不接回。结案决定没有恢复文案,接不接都收口。
    if (decision.closed === true) {
      if (!humanJoinedTurn(events, turn, state.sentIds)) handBackToGoal(session, state, decision)
      finishRecovery(state)
      return
    }
    if (!awaitReplacement && handoffReady && handBackToGoal(session, state, decision)) {
      finishRecovery(state)
      return
    }
    // 目标没接下:driver 排轮的空窗里不补,免得同一目标一轮被排两次
    const decided = decision ?? { reason: 'goal', text: config.continueTextInterrupted, goalDriven: true }
    if (!awaitReplacement && wantsGoalHandoff(decision) && allowExistingGoalHandoff &&
        hasGoal(session) && driverPending(state)) {
      log(`${session.id}: 目标刚接回,driver 还在排轮,本轮不补消息`)
      finishRecovery(state)
      return
    }
    if (wantsGoalHandoff(decision) && (awaitReplacement || hostCancel)) state.handoffPending = true
    schedule(session, state, decided, events, dueAt)
  }

  function restoreRecoveries() {
    if (journalTimer !== undefined) timers.clearTimeout(journalTimer)
    journalTimer = undefined
    if (disposed || journal === undefined) return
    scheduleJournalCleanup()
    let incomplete = false
    const onReadError = (error) => {
      if (!incomplete) log(`读取待补发会话失败: ${error.message}`)
      incomplete = true
    }
    let entries = []
    try {
      entries = journal.list(onReadError)
    } catch (error) {
      onReadError(error)
    }
    if (incomplete) {
      journalTimer = timers.setTimeout(restoreRecoveries, retryDelay(OBSERVE_RETRY_MS.length))
      journalTimer?.unref?.()
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    for (const [id, change] of journalChanges) byId.set(id, change)
    for (const stored of byId.values()) {
      if (stored.retired === true) {
        changeJournal(stored.id, stored)
        continue
      }
      const existing = states.get(stored.id)
      if (existing?.recovery !== undefined || existing?.pending !== undefined || existing?.pendingTimer !== undefined) continue
      let entry = stored
      if (!entry.cancelled && (config.paused ||
          (journalState.cancelUnrestored && entry.pauseId !== journalState.pauseId))) {
        entry = { ...entry, cancelled: true }
        changeJournal(entry.id, entry)
      }
      if (config.paused) continue
      const state = stateOf(entry.id)
      state.recovery = entry
      state.version += 1
      const version = state.version
      state.pendingTimer = timers.setTimeout(() => {
        state.pendingTimer = undefined
        return observeTurnEnd({ id: entry.id }, state, undefined, version)
      }, Math.max(0, entry.dueAt - now()))
      state.pendingTimer?.unref?.()
    }
    if (!incomplete) journalState.cancelUnrestored = false
    scheduleJournalCleanup()
  }

  function recoverFromScan(id, events, messageId, submit) {
    if (disposed || config.paused || ownsRecovery(id, events)) return 'pending'
    const boundary = boundaryOf(events)
    const turn = boundary?.data?.turn
    if (!Number.isSafeInteger(boundary?.seq) || !Number.isSafeInteger(turn)) {
      if (submit === undefined) return false
      const agent = ctx.agents.get(id)
      if (agent === undefined || agent.status === 'running' || isSubagent(agent.session)) return false
      const state = stateOf(id)
      if (state.dying === agent || state.pending !== undefined || state.pendingTimer !== undefined) return false
      try {
        const goal = ctx.get('goals')?.get(agent)
        if (goalOwnsRecovery(goal) || (goal?.phase === 'paused' && !config.resumePausedGoals)) return false
      } catch { return 'pending' }
      if (isSessionArchived(id, true)) return false
      const cursor = events.at(-1)?.seq
      if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(agent.session?.seq) ||
          agent.session.seq - 1 !== cursor) return false
      try {
        const result = submit()
        return result === false ? false : 'submitted'
      } catch { return 'pending' }
    }
    const state = stateOf(id)
    cancelPending(state, '冷扫观察到更新回合')
    state.recovery = { id, seq: boundary.seq, turn, open: boundary.type === 'turn/start', cold: true, dueAt: now(), messageId }
    state.version += 1
    const version = state.version
    const retry = (error) => retryRecovery(id, state, 0, error, (next) => observeTurnEnd({ id }, state, undefined, version, next))
    if (submit === undefined) {
      retry('冷扫描投递尚未完成')
      return 'pending'
    }
    try {
      saveRecovery(state)
      if (disposed || config.paused || state.version !== version) return 'pending'
      if (messageId !== undefined) rememberSent(state, messageId)
      if (submit() === false) {
        if (!disposed && state.version === version) finishRecovery(state)
        return 'pending'
      }
      return 'submitted'
    } catch (error) {
      if (!disposed && !config.paused && state.version === version) retry(error)
      return 'pending'
    }
  }

  function attach() {
    if (unregister !== undefined) return unregister
    const offSession = ctx.on('session/event', onSessionEvent)
    const offDisposed = ctx.on?.('agent/disposed', onAgentDisposed)
    unregister = () => {
      offSession?.()
      offDisposed?.()
    }
    restoreRecoveries()
    return unregister
  }

  /** 释放期间入队但没被接手的消息,等替换者上线后复核补唤醒;先清掉旧 agent 的待补标记。 */
  function onAgentDisposed({ agent }) {
    if (disposed || agent === undefined) return
    const state = states.get(agent.id)
    if (state === undefined) return
    if (state.dying === agent) state.dying = undefined
    if (state.recovery?.messageId !== undefined) {
      scheduleAdmitVerify({ id: agent.id }, state, state.recovery, ADMIT_VERIFY_MS)
    }
  }

  function dispose() {
    disposed = true
    if (journalTimer !== undefined) timers.clearTimeout(journalTimer)
    if (cleanupTimer !== undefined) timers.clearTimeout(cleanupTimer)
    for (const state of states.values()) {
      clearAdmitVerify(state)
      cancelPending(state, '插件卸载')
      cancelGoalRetry(state, '插件卸载')
    }
    states.clear()
    unregister?.()
    unregister = undefined
  }

  function updateConfig(nextConfig) {
    if (disposed) return
    const wasPaused = config.paused
    config = nextConfig
    if (!config.paused) {
      if (wasPaused) restoreRecoveries()
      return
    }
    if (wasPaused) return
    markPause()
    for (const state of states.values()) {
      state.version += 1
      clearAdmitVerify(state)
      cancelPending(state, '插件已暂停')
      state.handoffPending = false
      const entry = state.recovery
      state.recovery = undefined
      state.cursor = undefined
      if (entry !== undefined && !entry.cancelled) changeJournal(entry.id, { ...entry, cancelled: true })
      cancelGoalRetry(state, '插件已暂停')
    }
    restoreRecoveries()
  }

  return { attach, dispose, updateConfig, onSessionEvent, ownsRecovery, recoverFromScan, stateCount: () => states.size }
}
