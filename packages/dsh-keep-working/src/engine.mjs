/**
 * 恢复引擎:消费会话事件,在需要续跑时按宿主节奏补一条用户消息。
 *
 * 判定与发送分离:decide 只读事件给出结论,schedule 管节奏,fire 才落地。
 * 发送额度驻留内存；未完成投递的会话边界和消息 ID 由插件日志跨代保留。
 */

import { matchMarker, turnSnapshot } from './closure.mjs'
import { isHostCancel } from './cancel.mjs'
import { cooldownFor, fillTemplate } from './config.mjs'
import { parseFailureFacts } from './failure.mjs'
import { goalOwnsRecovery, isRecoveryBoundary } from './goal.mjs'
import {
  attemptsIn,
  createGoalGate,
  goalGateBlock,
  markGoalFailure,
  markGoalProgress,
  messagesIn,
  producedEvidence,
} from './goal-gate.mjs'
import {
  hasPendingHuman,
  hasPendingMessage,
  pendingHumanIds,
  pendingAfterFailure,
  QUEUED_RESUME_TEXT,
  submitRecovery,
  RESUME_SOURCE,
} from './inbox.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { coldResumeReason, goalViewOf, resumeText, tailVerdict } from './scan.mjs'
import { randomUUID } from 'node:crypto'

/** 自己发出的消息 id 只保留近期,避免长期驻留。 */
const SENT_ID_MEMORY = 50

/** 离线探测连续失败多少次后放行一次(间隔 15s 时约 5 分钟)。 */
const OFFLINE_RELEASE_ATTEMPTS = 20

/** 恢复消息入队后到这里复核是否真的开出了回合。 */
const ADMIT_VERIFY_MS = 1_000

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
        // 零产出闸门:连续零产出到顶就停下等人工
        goalGate: createGoalGate(),
        pendingTimer: undefined,
        verifyTimer: undefined,
        /** 因宿主释放 agent 而中止的本回合旧 agent:不得再向它投递。 */
        dying: undefined,
        pending: undefined,
        sentIds: new Set(),
        // 连续离线探测次数:达到阈值放行一次,避免探测口径把恢复永久挂住
        offlineRetries: 0,
        // 回合事件代际:异步观察返回后据此丢弃过期判定
        version: 0,
        // 已计过零产出的回合:按回合号去重,观察重试不重复计数
        zeroCountedTurn: undefined,
        // 已对账作废的回执边界:同边界冷扫不得借同一尾态再发
        reconciledSeq: undefined,
        // 已处理过的真人消息 id:同一真人消息退回后不重复重置计数
        seenHumanIds: new Set(),
        // 在途观察计数:回收闲置状态时不得删掉正在判定的会话
        busy: 0,
        // 真人排队唤醒的空闲兜底:定时器与已唤醒的真人消息 id
        fallbackTimer: undefined,
        fallbackIds: new Set(),
      }
      states.set(sessionId, state)
      pruneStates(sessionId)
    }
    return state
  }

  const hasRecovery = (state) => state.recovery !== undefined || state.pending !== undefined ||
    state.pendingTimer !== undefined || state.verifyTimer !== undefined || state.busy > 0

  function ownsRecovery(sessionId, events) {
    const state = states.get(sessionId)
    const receipt = state?.recovery ?? journalChanges.get(sessionId)
    // 同代引擎已因连续零产出到顶停手的会话:冷扫、接管与 recoverFromScan 都不得再投;
    // 新真人由 onSessionEvent 清零,有产出的回合由 handleTurnEnd 清零,不封后续恢复
    if (state !== undefined && goalGateBlock(state.goalGate, config) !== undefined) return true
    // 已对账作废的回执:同一边界不得借同一尾态再发;events 缺失不据此挡预筛
    if (state?.reconciledSeq !== undefined && events !== undefined &&
        boundaryOf(events)?.seq === state.reconciledSeq) return true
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

  function rememberSent(state, messageId) {
    state.sentIds.add(messageId)
    if (state.sentIds.size <= SENT_ID_MEMORY) return
    const oldest = state.sentIds.values().next().value
    state.sentIds.delete(oldest)
  }

  const isFreshHuman = (state, id) =>
    typeof id === 'string' && !state.sentIds.has(id) && !state.seenHumanIds.has(id)

  function resetRecoveryCounters(state) {
    state.consecutive = 0
    state.lastAttemptAt = 0
    markGoalProgress(state.goalGate)
  }

  function resetForHuman(sessionId, state, id) {
    state.seenHumanIds.add(id)
    state.reconciledSeq = undefined
    // 新真人到来即解除兜底的已唤醒登记,避免同一集合永久命中而不唤醒
    state.fallbackIds.clear()
    if (state.consecutive > 0) log(`${sessionId}: 用户介入,连续计数清零`)
    resetRecoveryCounters(state)
  }

  /** 按 turn/end 的原因给出动作;undefined 表示不恢复,{ closed } 表示正常结案。 */
  function decideByReason(reason, { tailText, initiator }, active) {
    const declared = () => !active && matchMarker(tailText) !== null

    switch (reason.kind) {
      case 'completed': {
        // 即使不强制结案，末条没有可见文本时仍按空回合开关处理。
        if (tailText.trim() === '') {
          return config.resumeSilentTurns ? { reason: 'silent', text: config.continueTextSilent } : undefined
        }
        if (!config.enforceClosure || matchMarker(tailText) !== null) return { closed: true }
        // 系统发起的回合不追结案标记。
        if (initiator !== 'user') return undefined
        return { reason: 'closure', text: config.closureText }
      }
      case 'error': {
        if (declared()) return { closed: true }
        // 错误详情只用于填充文案，解析失败也不放弃恢复。
        const failure = parseFailureFacts(reason.error)
        if (failure === undefined) {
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
        }
      }
      case 'max-tokens':
        if (declared()) return { closed: true }
        return { reason: 'max-tokens', text: config.continueTextMaxTokens }
      case 'interrupted':
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      case 'aborted': {
        if (!isHostCancel(reason)) return undefined
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      }
      // blocked 不是模型的结案声明,而是宿主 pre-step 被拒(维护闸门、目标预约竞争):
      // 拒绝落在两个 step 之间,等价于中断;归档与子会话在投递前由各自闸门排除
      case 'blocked': {
        if (declared()) return { closed: true }
        return { reason: 'interrupted', text: config.continueTextInterrupted }
      }
      default:
        return undefined
    }
  }

  /** 异常收尾时待处理输入优先于末行标记；正常收尾时队列只改变已有恢复的投递方式。 */
  function recoveryTail(event, events, goalView, snapshot = turnSnapshot(events, event?.data?.turn)) {
    const wasActive = goalOwnsRecovery(goalView)
    const reason = event?.data?.reason ?? {}
    const decision = decideByReason(reason, snapshot, wasActive)
    if (decision === undefined) return undefined
    const completed = reason.kind === 'completed'
    if (completed && decision.closed === true) return decision
    if (!completed && !isRecoveryBoundary(event)) return decision
    if (pendingAfterFailure(events).count === 0) return { wasActive, ...decision }
    // 正常收尾保留原理由，插队也不能漏计 silent 的零产出。
    return { reason: completed ? decision.reason : 'queued', text: QUEUED_RESUME_TEXT, queued: true, wasActive }
  }

  function boundaryOf(events) {
    return events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  }

  function recoveryStatus(events, recovery) {
    const boundary = boundaryOf(events)
    if (boundary === undefined || boundary.seq < recovery.seq) throw new Error('观察切面尚未追到待补发回合')
    if (boundary.type !== (recovery.open ? 'turn/start' : 'turn/end') ||
        boundary.seq !== recovery.seq || boundary.data?.turn !== recovery.turn) return 'superseded'
    // 复核补投的插队一旦出现(入队或被消费),这次恢复即告完成:
    // 不随原件退回或移出而重复补投,先于原件对账判定,避免被遮蔽。
    const verifyId = recovery.verifyMessageId
    if (typeof verifyId === 'string' && verifyId !== '') {
      for (let index = events.length - 1; index >= 0 && events[index].seq > recovery.seq; index -= 1) {
        const { type, data } = events[index]
        if (type === 'user/message' && data?.id === verifyId) return 'superseded'
        if (type === 'agent/inbox/spliced' && data?.inserted?.some((message) => message.id === verifyId)) return 'superseded'
      }
    }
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

  function reconcileRecovery(state, events) {
    const recovery = state.recovery
    const status = recoveryStatus(events, recovery)
    if (status === 'superseded') {
      // 只封住旧回执的边界，不阻挡新回合；新真人介入也会解除防重。
      state.reconciledSeq = recovery.seq
      finishRecovery(state)
    }
    return status
  }

  function settleObserved(state, events) {
    const recovery = state.recovery
    if (recovery === undefined) return false
    const status = reconcileRecovery(state, events)
    if (status === 'superseded' || recovery.cancelled) return true
    if (status === 'admitted') {
      log(`${recovery.id}: 补发已入队，复核是否真的开出了回合`)
      scheduleAdmitVerify({ id: recovery.id }, state, recovery, ADMIT_VERIFY_MS)
    }
    return status !== 'pending'
  }

  function clearAdmitVerify(state) {
    if (state.verifyTimer === undefined) return
    timers.clearTimeout(state.verifyTimer)
    state.verifyTimer = undefined
  }

  function clearHumanFallback(state) {
    if (state.fallbackTimer === undefined) return
    timers.clearTimeout(state.fallbackTimer)
    state.fallbackTimer = undefined
  }

  const sameIds = (left, right) => left.size === right.size && [...left].every((id) => right.has(id))

  const liveHumanIds = (agent) => new Set([...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]
    .filter((message) => message?.source?.kind === 'user')
    .map((message) => message.id)
    .filter((id) => typeof id === 'string' && id !== ''))

  async function runHumanFallback(session, state, version, seq) {
    state.fallbackTimer = undefined
    // 观察游标不可信时不投:不能拿 -1 当基线,否则全部历史事件都会被当成新变化
    if (disposed || config.paused || !Number.isSafeInteger(seq) || state.version !== version ||
        state.recovery !== undefined || state.pending !== undefined || state.pendingTimer !== undefined) return
    try {
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.status !== 'idle' || isSubagent(agent.session ?? session) || isSessionArchived(session.id)) return
      const view = await observeSession(session.id)
      if (disposed || config.paused || state.version !== version || state.recovery !== undefined ||
          state.pending !== undefined || state.pendingTimer !== undefined) return
      if (view === undefined || isDerivedSessionHeader(view.header)) return
      if (ctx.agents.get(session.id) !== agent || agent.status !== 'idle' || isSessionArchived(session.id)) return
      const humanIds = pendingHumanIds(view.events)
      const inboxIds = liveHumanIds(agent)
      if (humanIds.size === 0 || !sameIds(humanIds, inboxIds) || [...humanIds].every((id) => state.fallbackIds.has(id))) return
      const cursor = Number.isSafeInteger(view.cursor) ? view.cursor : view.events.at(-1)?.seq
      if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(agent.session?.seq) || agent.session.seq - 1 !== cursor) return
      // 观察基线之后只要出现过新回合、恢复源入队、撤销 splice 或非宿主取消的收尾,就不是"卡住的真人唤醒"
      if (view.events.some((item) => item.seq > seq && item.type === 'turn/start')) return
      if (view.events.some((item) => item.seq > seq && item.type === 'user/message' && item.data?.source?.kind === RESUME_SOURCE)) return
      if (view.events.some((item) => item.seq > seq && item.type === 'agent/inbox/spliced' &&
          Number.isSafeInteger(item.data?.removedCount) && item.data.removedCount > 0 && (item.data.inserted?.length ?? 0) === 0)) return
      if (view.events.some((item) => item.seq > seq && item.type === 'turn/end' &&
          item.data?.reason?.kind === 'aborted' && !isHostCancel(item.data.reason))) return
      // 用户主动停止晚于最后一批真人入队:排队是人的决定,不替人补唤醒;
      // 停止之后真人又开口,则以新输入为准
      const latest = boundaryOf(view.events)
      if (latest?.type === 'turn/end' && latest.data?.reason?.kind === 'aborted' && !isHostCancel(latest.data.reason) &&
          !view.events.some((item) => item.seq > latest.seq && item.type === 'agent/inbox/spliced' &&
            item.data?.inserted?.some((message) => message?.source?.kind === 'user'))) return
      const message = createUserMessage({ content: [{ type: 'text', text: QUEUED_RESUME_TEXT }], source: { kind: RESUME_SOURCE } })
      submitRecovery(ctx, agent, message, true, config)
      for (const id of humanIds) state.fallbackIds.add(id)
    } catch {}
  }

  /** 宿主 Session 没有 events 属性,agent/status 的观察基线只能取下一序号减一。 */
  const lastSeqOf = (agent) => Number.isSafeInteger(agent?.session?.seq) ? agent.session.seq - 1 : undefined

  function scheduleHumanFallback(session, state, seq) {
    if (disposed || config.paused || state.fallbackTimer !== undefined || state.recovery !== undefined ||
        state.pending !== undefined || state.pendingTimer !== undefined) return
    const agent = ctx.agents.get(session.id)
    if (agent?.status !== 'idle' || isSubagent(agent.session ?? session) || liveHumanIds(agent).size === 0) return
    const version = state.version
    state.fallbackTimer = timers.setTimeout(() => void runHumanFallback(session, state, version, seq), config.graceMs)
    state.fallbackTimer?.unref?.()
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
   * 复核到那一刻仍未开回合时,对当前空闲 agent 补一次插队继续。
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
      const status = reconcileRecovery(state, observed.events)
      if (status === 'superseded') return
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
      if (isSessionArchived(session.id)) {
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
      if (isSessionArchived(session.id)) {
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
      // 末读按原始回执复核:撤销、新边界、已消费一律清账,不借无关输入续投
      const latestStatus = reconcileRecovery(state, latestObservation.events)
      if (latestStatus === 'superseded') return
      if (latestStatus !== 'admitted') {
        scheduleAdmitVerify(session, state, recovery, retryDelay(attempt), attempt + 1)
        return
      }
      const boundary = boundaryOf(latestObservation.events)
      const decision = boundary === undefined ? undefined : latestDecision(boundary, state, latestObservation.events)
      // 活动目标正常收尾不归插件管;结案决定没有恢复文案,都直接收口
      if (decision === undefined || decision.closed === true) {
        finishRecovery(state)
        return
      }
      const liveAgent = ctx.agents.get(session.id)
      if (liveAgent !== agent || isSessionArchived(session.id) || isSubagent(liveAgent?.session ?? session) ||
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
      // 原件已被 latestStatus 证明仍在队列,不再重复全量检查;直接按待处理补投一次插队继续
      // 无 V 证据才走到这里:旧编号无论残留与否都被新编号覆盖,只落盘一次
      const message = createUserMessage({
        content: [{ type: 'text', text: QUEUED_RESUME_TEXT }],
        source: { kind: RESUME_SOURCE },
      })
      recovery.verifyMessageId = message.id
      saveRecovery(state)
      if (ctx.agents.get(session.id) !== agent || isSessionArchived(session.id)) return
      rememberSent(state, message.id)
      // 提交错误向上传播,由复核链路的退避重试接住;目标恢复由入口在投递成功后处理
      submitRecovery(ctx, agent, message, true, config)
      state.lastAttemptAt = now()
      log(`${session.id}: 补发已入队但未开回合,已插队继续`)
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

  function coldDecision(events, goalView) {
    const verdict = tailVerdict(events, now(), config, undefined, false)
    // 冷扫裁决 undefined 即不归本插件恢复,不回退原判
    const resumed = coldResumeReason(events, verdict, goalView)
    if (resumed === undefined) return undefined
    // 插队由扫描理由本身决定,不二次扫队列;无恢复理由时即便只剩旧唤醒也不新增独立恢复
    const queued = resumed === 'resume:queued'
    return {
      reason: resumed,
      text: queued ? QUEUED_RESUME_TEXT : resumeText(config, resumed),
      queued,
      wasActive: goalOwnsRecovery(goalView),
    }
  }

  function latestDecision(event, state, events, snapshot) {
    const agent = state.recovery && ctx.agents.get(state.recovery.id)
    const goals = ctx.get('goals')
    let view
    if (agent && agent !== state.dying && goals) view = goals.get(agent)
    if (view === undefined) view = goalViewOf(events)
    // 活动目标正常收尾通常不归插件管;但确有真人 durable inbox 时补一次 queued steer。
    if (goalOwnsRecovery(view) && !isRecoveryBoundary(event)) {
      const reason = event?.data?.reason ?? {}
      if (reason.kind !== 'completed' || !hasPendingHuman(events)) return undefined
      return { reason: 'queued', text: QUEUED_RESUME_TEXT, queued: true, wasActive: true }
    }
    if (state.recovery?.cold) return coldDecision(events, view)
    return recoveryTail(event, events, view, snapshot)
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
      if (isSessionArchived(session.id) || isSubagent(agent.session ?? session)) {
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

    /**
     * 判定时与投递前目标 active 相位必须一致:单向外翻(转 paused/清目标)作废原提醒,
     * 内翻(无/paused/blocked → active)后正常收尾归 driver。翻转一律走重读分支按
     * 最新裁决重判;目标读取抛错按翻转处理,归属未明不投递。
     */
    function activeFlipped(agent, decision) {
      const goals = ctx.get('goals')
      if (goals === undefined) return false
      try {
        return Boolean(decision.wasActive) !== goalOwnsRecovery(goals.get(agent))
      } catch {
        return true
      }
    }

    function deliver(agent, latest, cursor) {
      if (!canSubmit(agent, cursor)) return
      if (state.dying !== undefined && state.dying !== agent) state.dying = undefined
      if (latest === undefined || latest.closed === true) {
        finish()
        return
      }
      if (isSessionArchived(session.id) || ctx.agents.get(session.id) !== agent) return
      // 排队有别人输入就插队「继续」,其余按尾态文案投递;目标恢复由 submitRecovery 在投递成功后处理
      const queued = latest.queued === true
      const message = createUserMessage({
        content: [{ type: 'text', text: queued ? QUEUED_RESUME_TEXT : latest.text }],
        source: { kind: RESUME_SOURCE },
      })
      if (!current()) return
      if (recovery !== undefined) {
        recovery.messageId = message.id
        saveRecovery(state)
      }
      if (!canSubmit(agent, cursor)) return
      if (isSessionArchived(session.id) || ctx.agents.get(session.id) !== agent) return
      // 投递可同步触发新回合，先登记消息来源。
      rememberSent(state, message.id)
      // 提交错误向上传播,由 fire 的 failed 重试接住;目标恢复由入口在投递成功后处理
      submitRecovery(ctx, agent, message, queued, config)
      // 入队不等于已唤醒。下一回合开始才清除记录；此间冷扫不能再投一条。
      if (journal === undefined) finish()
      else if (current()) state.pending = undefined
      state.lastAttemptAt = now()
      state.consecutive += 1
      log(`${session.id}: 已发送恢复消息(${latest.reason},连续 ${state.consecutive})`)
    }

    try {
      if (isSessionArchived(session.id)) {
        finish()
        return
      }
      const agent = ctx.agents.get(session.id)
      if (state.dying !== undefined && agent === state.dying) throw new Error('会话 agent 正在释放')
      if (agent?.status === 'running') throw new Error('仍在执行')
      const nextSeq = agent?.session?.seq ?? session.seq
      const stale = Number.isSafeInteger(nextSeq) && nextSeq - 1 !== state.cursor
      // agent 不存在时无法比相位,先走重读真分支
      const needsRead = attempt > 0 || stale || agent === undefined || activeFlipped(agent, decision)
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
        if (isSessionArchived(session.id)) {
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

  // 预登记只估算；观察后正式调度再按当前额度和配置复算，且只在此时告警。
  function recoveryDelay(state, session, dueAt) {
    const capped = state.consecutive >= config.maxConsecutive
    if (capped && session !== undefined) log(`${session.id}: 已超快重试额度 ${config.maxConsecutive},按低频继续`)
    const cooldown = capped
      ? Math.max(config.backoffMaxMs, config.cooldownMs)
      : cooldownFor(config, state.consecutive)
    // 墙钟回拨会让 now() - lastAttemptAt 变负,按 0 处理,避免冷却被放大
    const elapsed = Math.max(0, now() - state.lastAttemptAt)
    return dueAt === undefined ? Math.max(config.graceMs, cooldown - elapsed) : Math.max(0, dueAt - now())
  }

  function schedule(session, state, decision, events, dueAt) {
    if (disposed || config.paused) return
    if (isSubagent(session)) return
    if (state.pendingTimer !== undefined || state.pending !== undefined) {
      log(`${session.id}: 已有在途决定,丢弃本次(${decision.reason})`)
      return
    }
    const delay = recoveryDelay(state, session, dueAt)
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
        scheduleHumanFallback(session, state, event.seq)
        break
      }
      case 'turn/start':
        state.version += 1
        clearHumanFallback(state)
        state.dying = undefined
        cancelPending(state, '新回合开始')
        finishRecovery(state)
        return
      case 'turn/end': {
        state.version += 1
        clearHumanFallback(state)
        cancelPending(state, '回合结束')
        finishRecovery(state)
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') {
          const agent = ctx.agents.get(session.id)
          if (agent !== undefined) state.dying = agent
        }
        if (reason?.kind === 'aborted' && !isHostCancel(reason)) return
        if (config.paused || isSubagent(session)) return
        const turn = event.data?.turn
        if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(turn)) {
          const delay = recoveryDelay(state)
          state.recovery = { id: session.id, seq: event.seq, turn, dueAt: now() + delay }
        }
        return observeTurnEnd(session, state, event, state.version)
      }
      default:
        return
    }
  }

  /** 归档集合只读:集合未就绪按异常处理,由调用链重试面暂缓,不做任何猜测。 */
  function isSessionArchived(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    const ids = registry?.archivedSessionIds
    if (typeof ids?.[Symbol.iterator] !== 'function') throw new Error('归档集合未就绪')
    for (const id of ids) if (id === sessionId) return true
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
      // 冷扫条目(journal 接管)的判定每次都从当前观察重算,不存在旧裁决残留;
      // 目标恢复由投递入口在成功后处理,判定本身不再有目标交接分支
      handleTurnEnd(session, state, boundary, events,
        event === undefined ? recovery?.dueAt : undefined)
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

  function handleTurnEnd(session, state, event, events, dueAt) {
    const turn = event.data?.turn
    const reason = event.data?.reason ?? {}
    const snapshot = turnSnapshot(events, turn)
    // 真人一开口就恢复额度:封顶不能把活人挡在外面。按消息 id 去重:同一 id
    // 的排队/退回/消费重放只算一次,插件自投递消息按 sentIds 排除。
    for (const message of snapshot.slice) {
      if (message?.type !== 'user/message' || message.data?.source?.kind !== 'user') continue
      const id = message.data?.id
      if (isFreshHuman(state, id)) resetForHuman(session.id, state, id)
    }
    // 结案只看末条，产出还看整轮的流式尝试、消息和工具调用。
    const produced = producedEvidence({
      tailText: snapshot.tailText,
      attempts: attemptsIn(snapshot.slice),
      messages: messagesIn(snapshot.slice),
    })
    const decision = latestDecision(event, state, events, snapshot)
    const closed = decision?.closed === true
    if (closed || produced) {
      resetRecoveryCounters(state)
      log(closed ? `${session.id}: 已结案,连续计数清零` : `${session.id}: 本轮有产出,退避与零产出计数清零`)
    } else if (decision !== undefined && (reason.kind !== 'completed' || decision.reason === 'silent') &&
               (turn === undefined || state.zeroCountedTurn !== turn)) {
      // 插队与普通投递同样累计零产出，观察重试不重复计数。
      state.zeroCountedTurn = turn
      markGoalFailure(state.goalGate)
    }
    if (decision === undefined || goalGateBlock(state.goalGate, config) !== undefined || closed) {
      finishRecovery(state)
      return
    }
    schedule(session, state, decision, events, dueAt)
  }

  function restoreRecoveries(attempt = 0) {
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
      journalTimer = timers.setTimeout(() => restoreRecoveries(attempt + 1), retryDelay(attempt))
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
      if (isSessionArchived(id)) return false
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
    const offStatus = ctx.on?.('agent/status', onAgentStatus)
    unregister = () => {
      offSession?.()
      offDisposed?.()
      offStatus?.()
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

  function onAgentStatus({ agent, status }) {
    if (disposed || agent === undefined || status !== 'idle') return
    const state = states.get(agent.id)
    if (state === undefined) return
    scheduleHumanFallback(agent.session, state, lastSeqOf(agent))
  }

  function dispose() {
    disposed = true
    if (journalTimer !== undefined) timers.clearTimeout(journalTimer)
    if (cleanupTimer !== undefined) timers.clearTimeout(cleanupTimer)
    for (const state of states.values()) {
      clearAdmitVerify(state)
      clearHumanFallback(state)
      cancelPending(state, '插件卸载')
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
      clearHumanFallback(state)
      cancelPending(state, '插件已暂停')
      const entry = state.recovery
      state.recovery = undefined
      state.cursor = undefined
      if (entry !== undefined && !entry.cancelled) changeJournal(entry.id, { ...entry, cancelled: true })
    }
    restoreRecoveries()
  }

  return { attach, dispose, updateConfig, onSessionEvent, ownsRecovery, recoverFromScan, stateCount: () => states.size }
}
