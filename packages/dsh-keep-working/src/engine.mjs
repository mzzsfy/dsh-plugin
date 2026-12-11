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
import { isTransientFailure, parseFailureFacts } from './failure.mjs'
import { extendGoalRounds, goalDrivable, goalOwnsRecovery, goalRoundSource, rearmGoal } from './goal.mjs'
import { renderGoalRound } from './goal-round.mjs'
import { pendingInbox, QUEUED_RESUME_TEXT, QUEUE_WAKE_TEXT, WAKE_SOURCE } from './inbox.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { resumeText, tailVerdict } from './scan.mjs'
import { randomUUID } from 'node:crypto'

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
        lastGoalResumeAt: 0,
        goalRetryTimer: undefined,
        pendingTimer: undefined,
        pending: undefined,
        sentIds: new Set(),
        // 探针消息 id:回合结束时据此认领探针回合
        probeIds: new Set(),
        // 连续离线探测次数:达到阈值放行一次,避免探测口径把恢复永久挂住
        offlineRetries: 0,
        // 回合事件代际:异步观察返回后据此丢弃过期判定
        version: 0,
        // 在途观察计数:回收闲置状态时不得删掉正在判定的会话
        busy: 0,
      }
      states.set(sessionId, state)
      pruneStates(sessionId)
    }
    return state
  }

  const hasRecovery = (state) => state.recovery !== undefined || state.pending !== undefined ||
    state.pendingTimer !== undefined || state.busy > 0 || state.goalRetryTimer !== undefined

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
        // 交代过但没有结案标记:目标还在就继续,goalDriven 让续跑走目标轮而不是普通提醒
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
          // 宿主在 agent/error 时会 disarm 目标:不交回目标路径,目标轮就永远没人排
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
          data?.inserted?.some((message) => message.id === recovery.messageId)) return 'admitted'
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
      log(`${state.recovery.id}: 补发已入队，未观察到接手回合，不重复投递`)
    }
    return status !== 'pending'
  }

  function latestDecision(event, state, events) {
    if (!state.recovery?.cold) return recoveryTail(event, state, events)
    const verdict = tailVerdict(events, now(), config, undefined, false)
    if (!verdict.startsWith('resume:')) return undefined
    // 队列里还有别人的内容:只唤醒,不再追加恢复文案
    if (verdict === 'resume:queued' && pendingInbox(events).content > 0) return undefined
    return { reason: verdict, text: resumeText(config, verdict), queued: verdict === 'resume:queued' }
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
      if (ctx.agents.get(session.id) !== agent || agent.status === 'running' ||
          (Number.isSafeInteger(agent.session?.seq) && agent.session.seq - 1 !== cursor)) {
        throw new Error('会话切面已变化或仍在执行')
      }
      return current()
    }

    function deliver(agent, latest, cursor) {
      if (!canSubmit(agent, cursor)) return
      // 目标已交给 driver 时不再补第二条消息,队列里的输入留给 driver 排的下一轮
      const goal = latest && latest.queued !== true ? ctx.get('goals')?.get(agent) : undefined
      if (latest === undefined || latest.closed === true || goalOwnsRecovery(goal) ||
          (goal?.phase === 'paused' && !config.resumePausedGoals)) {
        finish()
        return
      }
      // 唤醒只把队列带起来,要做什么由队列内容承载;其余按尾态文案投递
      const waking = latest.wakeOnly === true
      const message = createUserMessage({
        content: [{ type: 'text', text: waking ? QUEUE_WAKE_TEXT : latest.text }],
        source: { kind: waking ? WAKE_SOURCE : 'user' },
      })
      if (!current()) return
      if (recovery !== undefined) {
        recovery.messageId = message.id
        saveRecovery(state)
      }
      if (!canSubmit(agent, cursor)) return
      // 投递可同步触发新回合，先登记消息来源。
      rememberSent(state, message.id)
      if (waking) agent.steer(message)
      else agent.followup(message)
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
        let live = ctx.agents.get(session.id)
        if (live === undefined) {
          const controller = ctx.get?.('sessionController')
          if (typeof controller?.resolveAgent !== 'function') throw new Error('没有可用的会话 agent')
          const resolved = await controller.resolveAgent(session.id)
          if (!current()) return
          if (resolved?.error !== undefined) throw resolved.error
          live = ctx.agents.get(session.id)
          if (live === undefined) throw new Error('会话 agent 未就绪')
        }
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
    // 超过快重试额度不再彻底停手:长任务可能连续失败多次,停到真人回来就是静默。
    // 低频节奏复用退避上界,频率与 backoffMaxMs 同级,不会刷屏也不会丢任务。
    const capped = decision.queued !== true && state.consecutive >= config.maxConsecutive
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

  function onSessionEvent(session, event) {
    if (disposed) return
    const state = stateOf(session.id)
    switch (event.type) {
      case 'turn/start':
        state.version += 1
        cancelPending(state, '新回合开始')
        finishRecovery(state)
        // 探针消息没被消费:回合不是它发起的,续跑判定不能把它当成本回合输入
        state.probeIds.clear()
        return
      case 'turn/end': {
        state.version += 1
        cancelPending(state, '回合结束')
        finishRecovery(state)
        const reason = event.data?.reason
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
    if (view?.phase !== 'blocked' || view.id !== goalId) return
    if (!rearmGoal(ctx, agent, config, view)) return
    if (state.pending === decision) {
      cancelPending(state, '已交回 goal 驱动')
      finishRecovery(state)
    }
    state.lastGoalResumeAt = now()
    state.consecutive = 0
    log(`${session.id}: 冷却结束,已交回 goal 驱动`)
  }

  /**
   * 目标还在、已经没人驱动时返回 agent,其余一律不插手。
   *
   * 宿主在每回合报错后都会 disarm 目标,`resume` 在额度用尽时也会被拒绝;这两种
   * 情况下 driver 都不再排轮,目标就永久停摆。续跑因此走两条路:先试交回 driver,
   * 交不回就自己补一条带 `source.kind='goal'` 的目标轮,宿主按它记轮次。
   */
  function goalResumeTarget(session, { beyondProbe = false } = {}) {
    if (disposed || config.paused || !config.resumeGoals || isSubagent(session)) return undefined
    if (isSessionArchived(session.id)) return undefined
    const goals = ctx.get('goals')
    const agent = ctx.agents.get(session.id)
    if (goals === undefined || agent === undefined || agent.status === 'running') return undefined
    let view
    try {
      view = goals.get(agent)
    } catch {
      return undefined
    }
    if (view === undefined || view.phase === 'paused') return undefined
    // 已武装交给 driver,别和它抢;driver 随后报的错误由它自己处理后仍是 disarmed 再回来
    if (goalDrivable(view)) return undefined
    if (beyondProbe) return { agent, view }
    const state = stateOf(session.id)
    if (state.lastGoalResumeAt !== 0 && Math.max(0, now() - state.lastGoalResumeAt) < config.cooldownMs) {
      return undefined
    }
    return { agent, view }
  }

  /** 目标轮号:宿主只认 `roundsStarted + 1`,额度用满时先扩一轮再取。 */
  function goalRoundOf(agent, view) {
    if (!Number.isSafeInteger(view.roundsStarted) || !Number.isSafeInteger(view.maxGoalRounds)) {
      throw new Error('目标缺少轮次信息')
    }
    if (view.roundsStarted < view.maxGoalRounds) return { view, round: view.roundsStarted + 1 }
    const extended = extendGoalRounds(ctx, agent, view)
    if (extended === undefined) throw new Error('目标额度扩展失败')
    return { view: extended, round: extended.roundsStarted + 1 }
  }

  function sendGoalProbe(session) {
    const target = goalResumeTarget(session)
    if (target === undefined) return false
    // 先武装没人驱动的目标:交回 driver 后它自己排下一轮,不必替它算轮号
    rearmGoal(ctx, target.agent, config, target.view)
    // 两条续跑路径都从目标轮的绝对轮号出发:额度用满时先扩一轮,才排得出合法的下一轮
    let message = goalRoundMessage(target.agent, target.view, { extend: true })
    if (message === undefined) return false
    const state = stateOf(session.id)
    rememberSent(state, message.id)
    rememberProbe(state, message.id)
    try {
      target.agent.followup(message)
    } catch (error) {
      log(`${session.id}: 目标续跑轮投递失败 ${error.message}`)
      return false
    }
    state.lastGoalResumeAt = now()
    log(`${session.id}: 目标未武装,已续跑目标`)
    return true
  }

  /** 目标轮消息:id 由调用方登记,构造失败返回 undefined。 */
  function goalRoundMessage(agent, view, { extend = false } = {}) {
    let wheel
    try {
      wheel = extend ? goalRoundOf(agent, view) : { view, round: view.roundsStarted + 1 }
    } catch (error) {
      log(`目标轮号不可用: ${error.message}`)
      return undefined
    }
    if (!Number.isSafeInteger(wheel.round) || wheel.round < 1) return undefined
    try {
      return createUserMessage({
        content: [{ type: 'text', text: renderGoalRound(wheel.view, wheel.round) }],
        source: goalRoundSource(wheel.view, wheel.round),
      })
    } catch (error) {
      log(`目标轮构造失败: ${error.message}`)
      return undefined
    }
  }

  /** 探针出过首 token 之后执行:探针回合正常结算,按目标轮口径补下一轮。 */
  function resumeGoalRound(session, { probedTurn } = {}) {
    const target = goalResumeTarget(session, { beyondProbe: true })
    if (target === undefined) return false
    const state = stateOf(session.id)
    let round
    let message
    const view = target.view
    try {
      // 目标这一轮已经被标成 complete:宿主不接受它的下一轮,续跑要落在新目标上
      if (view.phase === 'complete') {
        const fresh = rearmGoal(ctx, target.agent, config, view)
        if (!fresh) return false
        const created = ctx.get('goals')?.get(target.agent)
        if (created === undefined) return false
        round = created.roundsStarted + 1
        message = createUserMessage({
          content: [{ type: 'text', text: renderGoalRound(created, round) }],
          source: goalRoundSource(created, round),
        })
      } else {
        const wheel = goalRoundOf(target.agent, view)
        round = wheel.round
        message = createUserMessage({
          content: [{ type: 'text', text: renderGoalRound(wheel.view, round) }],
          source: goalRoundSource(wheel.view, round),
        })
      }
    } catch (error) {
      log(`${session.id}: 目标轮构造失败 ${error.message}`)
      return false
    }
    rememberSent(state, message.id)
    try {
      target.agent.followup(message)
    } catch (error) {
      log(`${session.id}: 目标轮投递失败 ${error.message}`)
      return false
    }
    state.lastGoalResumeAt = now()
    state.consecutive = 0
    log(`${session.id}: 探针已出首 token${probedTurn === undefined ? '' : `(回合 ${probedTurn})`},已补目标第 ${round} 轮`)
    return true
  }

  /**
   * 目标接回:能直接交回 driver 就交回,交不回(已 disarm、额度用满)就补一条
   * 目标轮把 driver 拉回来。返回 true 表示这一轮已经有人负责收尾,不再补恢复消息。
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
    // active 但已 disarm(宿主在报错后收回续跑资格):拉得回来就直接交给 driver,
    // 拉不回来才按目标轮续跑 —— resume 在额度用尽或状态竞争时会被宿主拒绝
    if (view.phase === 'active' || view.phase === 'blocked') {
      const elapsedActive = Math.max(0, now() - state.lastGoalResumeAt)
      if (state.lastGoalResumeAt !== 0 && elapsedActive < config.cooldownMs) {
        log(`${session.id}: 目标接回冷却中,改按目标轮续跑`)
        return false
      }
      const rearmed = rearmGoal(ctx, agent, config, view)
      if (rearmed) {
        cancelGoalRetry(state, '已交回 goal 驱动')
        state.lastGoalResumeAt = now()
        state.consecutive = 0
        log(`${session.id}: 已重新武装并交回 goal 驱动`)
        return true
      }
      log(`${session.id}: 目标重新武装失败,改按目标轮续跑`)
      return false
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
      handleTurnEnd(session, state, event ?? boundaryOf(events), events,
        event === undefined ? recovery?.dueAt : undefined, event !== undefined && attempt === 0)
    } catch (error) {
      if (!current()) return
      retryRecovery(session.id, state, attempt, error, (next) => observeTurnEnd(session, state, event, version, next))
    } finally {
      state.busy -= 1
    }
  }


  /** 这一回合是不是探针回合:探针消息发出后,首发消息就是它。 */
  /** 状态里记下最近一次探针消息,回合结束靠它认领。 */
  function rememberProbe(state, messageId) {
    state.probeIds.add(messageId)
    if (state.probeIds.size <= SENT_ID_MEMORY) return
    state.probeIds.delete(state.probeIds.values().next().value)
  }

  /** 这一回合是不是探针回合:回合内出现本插件投递的探针消息即算。 */
  function probeTurnOf(events, turn, state) {
    for (const event of turnSlice(events, turn)) {
      if (event?.type !== 'user/message') continue
      if (state.probeIds.has(event.data?.id)) return true
    }
    return false
  }

  function handleTurnEnd(session, state, event, events, dueAt, allowExistingGoalHandoff) {
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}
    // 探针回合:能走到回合结束说明首 token 已经产出。正常结算就按目标轮补下一轮;
    // 结算方式没变(报错、中断)说明问题不在链路一次性,按目标口径重新决定,
    // 不能因为"这一轮是探针"就吞掉后续恢复。
    if (probeTurnOf(events, turn, state)) {
      if (reason.kind === 'completed') {
        if (resumeGoalRound(session, { probedTurn: turn })) return
        schedule(session, state, latestDecision(event, state, events), events, dueAt)
        return
      }
      state.probeIds.clear()
    }
    if (reason.kind === 'aborted' && !isHostCancel(reason)) cancelGoalRetry(state, '用户中断')
    // 真人一开口就恢复额度:封顶不能把活人挡在外面。
    // 判定按消息 id 排除本插件自投递的消息;只要回合内出现过真人消息就算,
    // 因为插件插队的「继续」可能排在回合最前面,真人指令跟在后面。
    if (humanJoinedTurn(events, turn, state.sentIds)) {
      if (state.consecutive > 0) log(`${session.id}: 用户介入,连续计数清零`)
      state.consecutive = 0
      state.lastAttemptAt = 0
    }
    const decision = latestDecision(event, state, events)
    // 正常结案代表恢复目的已达成:清零连续计数,后续回合重新获得额度
    if (decision?.closed === true) {
      state.consecutive = 0
      state.lastAttemptAt = 0
      log(`${session.id}: 已结案,连续计数清零`)
    }
    if (decision === undefined || decision.closed === true ||
        (decision.goalDriven === true && allowExistingGoalHandoff && handBackToGoal(session, state, decision))) {
      finishRecovery(state)
      return
    }
    // 目标没能交回 driver:补一条目标轮把 driver 拉回来,而不是跑一个不属于目标的回合。
    if (decision?.goalDriven === true && allowExistingGoalHandoff && sendGoalProbe(session)) {
      finishRecovery(state)
      return
    }
    schedule(session, state, decision, events, dueAt)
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
    if (!Number.isSafeInteger(boundary?.seq) || !Number.isSafeInteger(turn)) return false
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
    unregister = ctx.on('session/event', onSessionEvent)
    restoreRecoveries()
    return unregister
  }

  function dispose() {
    disposed = true
    if (journalTimer !== undefined) timers.clearTimeout(journalTimer)
    if (cleanupTimer !== undefined) timers.clearTimeout(cleanupTimer)
    for (const state of states.values()) {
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
      cancelPending(state, '插件已暂停')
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
