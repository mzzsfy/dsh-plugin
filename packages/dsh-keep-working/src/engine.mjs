/**
 * 恢复引擎:消费会话事件,仅在没有待处理输入时请求独立恢复。
 *
 * 判定与发送分离:decide 只读事件给出结论,schedule 管节奏,fire 才落地。
 * 恢复次数驻留内存；待发项跨代移交时带上已用次数和原期限。
 */

import { handledAtStop, matchMarker, turnSnapshot } from './closure.mjs'
import { blocksRecovery, isHostCancel } from './cancel.mjs'
import { cooldownFor, fillTemplate } from './config.mjs'
import { parseFailureFacts } from './failure.mjs'
import { attachGoalRecovery, goalOwnsRecovery, isRecoveryBoundary } from './goal.mjs'
import {
  attemptsIn,
  createGoalGate,
  goalGateBlock,
  markRecovery,
  messagesIn,
  producedEvidence,
} from './goal-gate.mjs'
import {
  ERROR_WAKE, errorBacklog, hasPendingInput, hasQueuedUserAfter, hasUnadmittedInput, inboxEmpty, passiveAppend,
  submitRecovery, wakeBacklog, RESUME_SOURCE,
} from './inbox.mjs'
import { createNotice } from './reminder.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { coldResumeReason, goalViewOf, resumeText, tailVerdict } from './scan.mjs'
import { randomUUID } from 'node:crypto'

/** 自己发出的消息 id 只保留近期,避免长期驻留。 */
const SENT_ID_MEMORY = 50

/** 离线探测连续失败多少次后放行一次(间隔 15s 时约 5 分钟)。 */
const OFFLINE_RELEASE_ATTEMPTS = 20

/** 会话事件读取失败的退避;读不到事件时判定作废,重试才能补上。 */
const OBSERVE_RETRY_MS = [2_000, 10_000, 30_000]

const ERROR_BACKOFF_FACTOR = 4
const ERROR_BACKOFF_MAX_MS = 3 * 60_000

// 调度和设置页共用同一张间隔表，超过表长时重复末档。
function errorDelays() {
  const delays = []
  for (let ms = 1_000; ms < ERROR_BACKOFF_MAX_MS; ms *= ERROR_BACKOFF_FACTOR) delays.push(ms)
  return Object.freeze([...delays, ERROR_BACKOFF_MAX_MS])
}
export const ERROR_DELAYS_MS = errorDelays()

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
  // 同一已撤销边界仍需挡住冷扫，但无需保留整个会话状态和代理引用。
  const cancelled = new Map()
  // 宿主不持久化 concludesTurn。只保留当前步骤的工具声明，按真实结果确认。
  const conclusions = journalState.conclusions ??= new WeakMap()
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
    const record = { ...entry, pauseId: journalState.pauseId }
    if (state.goalGate.recoveries) record.recoveries = state.goalGate.recoveries
    else delete record.recoveries
    // 写入失败时保留最新决定，换代引擎先合并它，再按原边界对账。
    journalChanges.set(entry.id, record)
    journal.put(record)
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
      log(`${id}: 保存补发变更失败 ${error.message}`)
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
      // 观察故障的短重试不能把换代后实际补发的期限提前。
      state.recovery.dueAt = Math.max(state.recovery.dueAt, now() + delay)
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
        lastAttemptAt: 0,
        // 未有新产出时，等待和上限使用同一个恢复次数。
        goalGate: createGoalGate(),
        pendingTimer: undefined,
        /** 因宿主释放 agent 而中止的本回合旧 agent:不得再向它投递。 */
        dying: undefined,
        pending: undefined,
        sentIds: new Set(),
        // 回合事件代际:异步观察返回后据此丢弃过期判定
        version: 0,
        // 已对账作废的回执边界:同边界冷扫不得借同一尾态再发
        reconciledSeq: undefined,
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
    state.pendingTimer !== undefined || state.busy > 0

  function ownsRecovery(sessionId, events) {
    const state = states.get(sessionId)
    const receipt = state?.recovery ?? journalChanges.get(sessionId)
    // 同代引擎已因连续零产出到顶停手的会话:冷扫、接管与 recoverFromScan 都不得再投;
    // 新真人由 onSessionEvent 清零,有产出的回合由 handleTurnEnd 清零,不封后续恢复
    if (state !== undefined && goalGateBlock(state.goalGate, config) !== undefined) return true
    // 已对账作废的回执:同一边界不得借同一尾态再发;events 缺失不据此挡预筛
    if (state?.reconciledSeq !== undefined && events !== undefined &&
        boundaryOf(events)?.seq === state.reconciledSeq) return true
    const boundary = events && boundaryOf(events)
    if (boundary && (blocksRecovery(boundary.data?.reason) || boundary.seq <= state?.stoppedSeq)) return true
    if (boundary && boundary.seq === cancelled.get(sessionId)?.seq) return true
    // 普通、撤销及待删回执都只拥有原边界，不能吞掉停机期间更晚的失败。
    if (receipt && boundary?.seq > receipt.seq) return false
    if (!events && (receipt?.cancelled || receipt?.retired)) return false
    if ((state !== undefined && hasRecovery(state)) || journalChanges.has(sessionId)) return true
    if (journalTimer === undefined) return false
    try {
      const stored = journal.get(sessionId)
      return stored !== undefined && !(boundary?.seq > stored.seq)
    } catch {
      return 'retry'
    }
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
  async function observeSession(sessionId, signal) {
    const query = ctx.get?.('sessionQuery')
    if (typeof query?.observeSession !== 'function') {
      if (!queryWarned) {
        queryWarned = true
        log('sessionQuery 不可用,实时恢复停用')
      }
      return undefined
    }
    const observation = await query.observeSession(sessionId, { projectionMode: 'none', ...(signal && { signal }) })
    if (observation === undefined || observation === null) return undefined
    try {
      const { events, header } = observation
      if (!Array.isArray(events)) return undefined
      if (header?.id !== undefined && header.id !== sessionId) throw new Error('观察返回了不同的会话')
      return { events, header, prepared: observation.source === 'prepared' }
    } finally {
      observation[Symbol.dispose]?.()
    }
  }

  function cancelPending(state, why) {
    state.errorOwner = undefined
    state.wakeDueAt = undefined
    if (state.pendingTimer !== undefined) {
      timers.clearTimeout(state.pendingTimer)
      state.pendingTimer = undefined
    }
    if (state.pending === undefined) return
    state.pending = undefined
    log(`取消待发送(${why})`)
  }

  // 补发持有回执，停队只持有唤醒权。两者不能靠会话级的连续次数判断是否仍待执行。
  function retryEntry(id) {
    const state = states.get(id)
    if (!state || disposed || config.paused || goalGateBlock(state.goalGate, config)) return
    const receipt = state.recovery
    const wake = state.pending?.backlog ? state.pending : state.errorOwner
    if (!wake && (receipt?.failedAt === undefined || receipt.cancelled || receipt.cold || receipt.open)) return
    if (isSubagent(ctx.agents.get(id)?.session)) return
    try { if (isSessionArchived(id)) return } catch { return }
    if (!wake) return receipt
    return {
      seq: wake.end.seq, turn: wake.end.data.turn,
      dueAt: wake.dueAt ?? state.wakeDueAt ?? receipt?.dueAt ?? now(),
    }
  }

  function pendingRetry(id) {
    const entry = retryEntry(id)
    if (!entry) return null
    return {
      seq: entry.seq,
      attempt: states.get(id).goalGate.recoveries + 1,
      limit: config.maxGoalFailures,
      remainingMs: Math.max(0, Math.ceil(entry.dueAt - now())),
    }
  }

  function stopRetry(id, seq) {
    const entry = retryEntry(id)
    if (!entry || entry.seq !== seq) return false
    const state = states.get(id)
    state.version += 1
    cancelPending(state, '用户选择不继续')
    state.cursor = undefined
    state.recovery = undefined
    const stopped = { id, seq, turn: entry.turn, dueAt: now(), cancelled: true, userStopped: true }
    cancelled.set(id, stopped)
    changeJournal(id, stopped)
    return true
  }

  // 原队列通常绕过普通补发回执，唯独用户主动停止的同一次失败不能借重启唤醒。
  function isRetryStopped(id, events) {
    let entry = cancelled.get(id)
    if (!entry && journalTimer !== undefined) {
      try { entry = journalChanges.get(id) ?? journal.get(id) } catch { return 'retry' }
    }
    return entry?.userStopped === true && entry.seq === boundaryOf(events)?.seq &&
      !hasQueuedUserAfter(events, entry.seq)
  }

  function rememberSent(state, messageId) {
    state.sentIds.add(messageId)
    if (state.sentIds.size <= SENT_ID_MEMORY) return
    const oldest = state.sentIds.values().next().value
    state.sentIds.delete(oldest)
  }

  const isFreshHuman = (state, id) =>
    typeof id === 'string' && !state.sentIds.has(id) && !state.seenHumanIds.has(id)

  function resetRecovery(state, seq) {
    if (seq !== undefined) state.progressSeq = Math.max(state.progressSeq ?? -1, seq)
    state.lastAttemptAt = 0
    state.goalGate = createGoalGate()
  }

  // 宿主可能在提交返回前同步入队、开轮甚至重置额度。入队和正常返回只认一次。
  function submitCounted(state, id, submit) {
    const gate = state.goalGate
    const accept = () => {
      if (state.submitting?.accept !== accept) return
      state.submitting = undefined
      markRecovery(gate)
    }
    state.submitting = { id, accept }
    try {
      if (submit() === false) return false
      accept()
      return true
    } finally {
      state.submitting = undefined
    }
  }

  function resetForHuman(sessionId, state, id, seq) {
    state.seenHumanIds.add(id)
    state.reconciledSeq = undefined
    if (state.goalGate.recoveries) log(`${sessionId}: 用户介入,连续计数清零`)
    resetRecovery(state, seq)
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

  function boundaryOf(events) {
    return events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  }

  /** 仅在宿主仍持有当前回合时续一步，不在串行钩子里等待独立恢复的宽限或退避。 */
  async function onTurnStopping({ agent, turn, signal }) {
    try {
      const { session } = agent
      const { id, seq } = session
      const settings = config
      const current = () => !disposed && config === settings && !config.paused && !signal.aborted &&
        agent.status === 'running' && agent.session === session && session.seq === seq &&
        ctx.agents.get(id) === agent && !isSubagent(session) && !isSessionArchived(id) && inboxEmpty(agent)
      if (!current() || conclusions.get(session)?.committed) return
      const view = await observeSession(id, signal)
      if (!view || !current() || isDerivedSessionHeader(view.header)) return
      const { events } = view
      const boundary = boundaryOf(events)
      if (boundary?.type !== 'turn/start' || boundary.data.turn !== turn ||
          events.at(-1).seq !== seq - 1 || hasPendingInput(events)) return
      const snapshot = turnSnapshot(events, turn)
      if (snapshot.steered || snapshot.handledTruncation) return
      const active = () => goalOwnsRecovery(ctx.get('goals')?.get(agent) ?? goalViewOf(events))
      const wasActive = active()
      if (wasActive && !snapshot.truncated) return
      const kind = snapshot.truncated ? 'max-tokens' : 'completed'
      const decision = decideByReason({ kind }, snapshot, wasActive)
      if (!decision || decision.closed) return
      const state = stateOf(id)
      if (hasOutput(snapshot)) resetRecovery(state, seq - 1)
      if (goalGateBlock(state.goalGate, config)) return
      if (config.pauseWhenOffline && probe && !await probe()) return
      if (!current()) return
      const summary = { silent: '继续未回答的步骤', 'max-tokens': '继续截断的输出' }[decision.reason]
      const notice = createNotice(createUserMessage, decision.text, { summary, stopTurn: turn })
      if (active() !== wasActive || !current()) return
      submitCounted(state, notice.id, () => agent.steer(notice))
    } catch (error) {
      // 监听器抛错会把正常回合变成 error。实际是否入队，由后续持久事件判定。
      if (!signal?.aborted) log(`收尾前续步失败: ${String(error)}`)
    }
  }

  function superseded(events, recovery) {
    const boundary = boundaryOf(events)
    if (boundary === undefined || boundary.seq < recovery.seq) throw new Error('观察切面尚未追到待补发回合')
    if (blocksRecovery(boundary.data?.reason)) return true
    if (boundary.type !== (recovery.open ? 'turn/start' : 'turn/end') ||
        boundary.seq !== recovery.seq || boundary.data?.turn !== recovery.turn) return true
    if (hasPendingInput(events)) return true
    // 未闭合回合中的正常领取不属于新输入，已登记的恢复请求则不可重投。
    for (let index = events.length - 1; index >= 0 && events[index].seq > recovery.seq; index -= 1) {
      const { type, data } = events[index]
      if (type === 'user/message' && data?.id === recovery.messageId && recovery.messageId !== undefined) return true
      if (type === 'user/message' && data?.source?.kind === 'user' && !recovery.open) return true
      if (type === 'agent/inbox/spliced' && recovery.messageId !== undefined &&
          data?.inserted?.some((message) => message.id === recovery.messageId)) return true
    }
    return false
  }

  function settleObserved(state, events) {
    const recovery = state.recovery
    if (recovery === undefined) return hasPendingInput(events)
    if (!superseded(events, recovery)) {
      if (!recovery.cancelled) return false
      cancelled.set(recovery.id, { seq: recovery.seq })
      state.recovery = undefined
      return true
    }
    // 提交抛错且没有同步入队事件时，以原边界后的持久记录确认受理。
    if (recovery.messageId && boundaryOf(events)?.seq === recovery.seq && events.some(({ seq, type, data }) =>
      seq > recovery.seq && ((type === 'agent/inbox/spliced' && data.inserted?.some(m => m.id === recovery.messageId)) ||
        (type === 'user/message' && data.id === recovery.messageId)))) markRecovery(state.goalGate)
    state.reconciledSeq = recovery.seq
    finishRecovery(state)
    return true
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
    const verdict = tailVerdict(events, now(), config, false)
    // 冷扫裁决 undefined 即不归本插件恢复,不回退原判
    const resumed = coldResumeReason(events, verdict, goalView)
    if (resumed === undefined) return undefined
    return {
      reason: resumed,
      text: resumeText(config, resumed),
      wasActive: goalOwnsRecovery(goalView),
    }
  }

  function latestDecision(event, state, events, snapshot) {
    const agent = state.recovery && ctx.agents.get(state.recovery.id)
    const goals = ctx.get('goals')
    let view
    if (agent && agent !== state.dying && goals) view = goals.get(agent)
    if (view === undefined) view = goalViewOf(events)
    const wasActive = goalOwnsRecovery(view)
    if (wasActive && !isRecoveryBoundary(event)) return undefined
    if (state.recovery?.cold) return coldDecision(events, view)
    snapshot ??= turnSnapshot(events, event.data?.turn)
    if (handledAtStop(snapshot, event.data?.reason?.kind)) return undefined
    const decision = decideByReason(event.data?.reason ?? {}, snapshot, wasActive)
    return decision === undefined ? undefined : { ...decision, wasActive }
  }

  function fire(session, state, decision, attempt = 0) {
    const current = () => state.pending === decision && !disposed && !config.paused
    if (!current()) return
    const recovery = state.recovery
    const finish = () => {
      if (!current()) return
      state.pending = undefined
      state.errorOwner = undefined
      state.wakeDueAt = undefined
      finishRecovery(state)
    }
    const eligible = () => !goalGateBlock(state.goalGate, config) &&
      (decision.reason !== 'closure' || config.enforceClosure) &&
      (!['silent', 'resume:silent'].includes(decision.reason) || config.resumeSilentTurns)
    const failed = (error) => {
      if (decision.backlog && attempt >= OBSERVE_RETRY_MS.length) {
        log(`${session.id}: 唤醒排队输入失败 ${String(error)}`)
        finish()
        return
      }
      if (current()) retryRecovery(session.id, state, attempt, error, (next) => fire(session, state, decision, next))
    }

    function canSubmit(agent, cursor) {
      if (!current()) return false
      if (!eligible() || isSessionArchived(session.id) || isSubagent(agent.session ?? session)) {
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

    async function wakeQueued(agent) {
      if (!agent || agent !== decision.agent || agent.session !== session) return finish()
      let cursor = state.cursor
      let backlog = decision.backlog
      if (session.seq - 1 !== cursor) {
        // 工作区等事件也会推进游标；只让新回合、输入或队列改动废弃原决定。
        const view = await observeSession(session.id)
        if (!current()) return
        if (!view || view.events.at(-1)?.seq !== session.seq - 1) throw new Error('唤醒前观察尚未追上')
        backlog = errorBacklog(view.events, decision.end)
        if (isDerivedSessionHeader(view.header) || boundaryOf(view.events)?.seq !== decision.end.seq || !backlog) return finish()
        cursor = session.seq - 1
      }
      const valid = () => current() && eligible() &&
        ctx.agents.get(session.id) === agent && agent.session === session &&
        session.seq - 1 === cursor && !isSubagent(session) && !isSessionArchived(session.id)
      const wake = message => submitCounted(state, message.id, () => agent.steer(message))
      if (await wakeBacklog(agent, backlog, createUserMessage, valid, ERROR_WAKE, wake)) {
        log(`${session.id}: 已唤醒报错前排队输入`)
      }
      finish()
    }

    function deliver(agent, latest, cursor) {
      if (!canSubmit(agent, cursor)) return
      if (state.dying !== undefined && state.dying !== agent) state.dying = undefined
      if (latest === undefined || latest.closed === true) {
        finish()
        return
      }
      if (isSessionArchived(session.id) || ctx.agents.get(session.id) !== agent) return
      const message = createUserMessage({
        content: [{ type: 'text', text: latest.text }],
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
      if (!submitCounted(state, message.id, () => submitRecovery(agent, message) === 'submitted')) {
        finish()
        return
      }
      // 宿主受理即结束本次恢复；不以开轮作为补投条件。
      finish()
      state.lastAttemptAt = now()
      log(`${session.id}: 已发送恢复消息(${latest.reason},连续 ${state.goalGate.recoveries})`)
    }

    try {
      if (!eligible() || isSessionArchived(session.id)) {
        finish()
        return
      }
      const agent = ctx.agents.get(session.id)
      if (state.dying !== undefined && agent === state.dying) throw new Error('会话 agent 正在释放')
      if (decision.backlog) return wakeQueued(agent).catch(failed)
      if (agent?.status === 'running') throw new Error('仍在执行')
      const nextSeq = agent?.session?.seq ?? session.seq
      const stale = Number.isSafeInteger(nextSeq) && nextSeq - 1 !== state.cursor
      // agent 不存在时无法比相位,先走重读真分支
      const needsRead = attempt > 0 || stale || decision.prepared || agent === undefined || activeFlipped(agent, decision)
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
        const latest = view.prepared ? await observeSession(session.id) : view
        if (!current()) return
        if (!latest || latest.prepared) throw new Error('物化后会话观察尚未就绪')
        if (latest !== view && (isDerivedSessionHeader(latest.header) || hasUnadmittedInput(latest.events) ||
            settleObserved(state, latest.events))) return finish()
        const boundary = boundaryOf(latest.events)
        deliver(live, boundary === undefined ? decision : latestDecision(boundary, state, latest.events), latest.events.at(-1)?.seq ?? -1)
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
          decision.offlineRetries = (decision.offlineRetries ?? 0) + 1
          if (decision.offlineRetries >= OFFLINE_RELEASE_ATTEMPTS) {
            log(`${session.id}: 连续离线已达 ${OFFLINE_RELEASE_ATTEMPTS} 次探测,放行一次恢复`)
            fire(session, state, decision)
            return
          }
          if (decision.offlineRetries === 1) log(`${session.id}: 探测离线,挂起恢复`)
          state.pendingTimer = timers.setTimeout(() => {
            state.pendingTimer = undefined
            settle(session, state, decision)
          }, config.offlineCheckMs)
          return
        }
        return fire(session, state, decision)
      },
      () => {
        if (state.pending !== decision) return
        return fire(session, state, decision)
      },
    )
  }

  function errorDelay(state) {
    return ERROR_DELAYS_MS[state.goalGate.recoveries] ?? ERROR_DELAYS_MS.at(-1)
  }

  function recoveryDelay(state, session) {
    const capped = state.goalGate.recoveries >= config.maxConsecutive
    if (capped && session !== undefined) log(`${session.id}: 已超快重试额度 ${config.maxConsecutive},按低频继续`)
    const cooldown = capped
      ? Math.max(config.backoffMaxMs, config.cooldownMs)
      : cooldownFor(config, state.goalGate.recoveries)
    // 墙钟回拨会让 now() - lastAttemptAt 变负,按 0 处理,避免冷却被放大
    const elapsed = Math.max(0, now() - state.lastAttemptAt)
    return Math.max(config.graceMs, cooldown - elapsed)
  }

  function schedule(session, state, decision, events, timing) {
    if (disposed || config.paused) return
    if (isSubagent(session)) return
    if (state.pendingTimer !== undefined || state.pending !== undefined) {
      log(`${session.id}: 已有在途决定,丢弃本次(${decision.reason})`)
      return
    }
    // 观察若发现漏收的产出，用清零后的次数复算，但仍从原失败时刻开始等。
    const dueAt = timing?.failedAt === undefined ? timing?.dueAt : timing.failedAt + errorDelay(state)
    const delay = dueAt === undefined ? recoveryDelay(state, session) : Math.max(0, dueAt - now())
    state.pending = decision
    state.cursor = events.at(-1)?.seq ?? -1
    if (decision.backlog) decision.dueAt = now() + delay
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
      case 'step/start':
        conclusions.delete(session)
        return
      case 'tool/result': {
        const conclusion = conclusions.get(session)
        if (conclusion?.ids.has(event.data?.message?.toolCallId)) conclusion.committed = true
        return
      }
      case 'assistant/attempt':
      case 'assistant/message':
      case 'tool/call':
        if (event.type === 'assistant/message') conclusions.delete(session)
        // 宿主不等待 turn/end 监听；后一轮可以取消旧投递，不能抹掉已发生的进展。
        if ((state.goalGate.recoveries || journalTimer !== undefined) && hasOutput({ slice: [event] })) {
          resetRecovery(state, event.seq)
        }
        return
      case 'user/message':
      case 'agent/inbox/spliced': {
        const messages = event.type === 'user/message'
          ? [event.data]
          : (event.data?.inserted ?? [])
        for (const message of messages) {
          if (state.submitting && message?.id === state.submitting.id) state.submitting.accept()
          if (message?.source?.kind === 'user' && isFreshHuman(state, message.id)) {
            resetForHuman(session.id, state, message.id, event.seq)
          }
        }
        // 随步上下文不能单独发起唤醒，也不能抢走已经排队的工作。
        if (event.type === 'agent/inbox/spliced' && (state.pending?.backlog || state.errorOwner) &&
            passiveAppend(event.data)) return
        // 也取消在途观察、离线探测和重试；自己的入队事件说明宿主已经接收。
        if (messages.length && (event.type === 'agent/inbox/spliced' || event.data?.source?.kind === 'user')) {
          state.version += 1
          cancelPending(state, '已有输入')
          finishRecovery(state)
        }
        break
      }
      case 'turn/start':
        state.currentTurn = event.data?.turn
        if (state.restoredTurn !== undefined && state.currentTurn > state.restoredTurn + 1) resetRecovery(state, event.seq)
        state.restoredTurn = undefined
        if (cancelled.has(session.id)) {
          changeJournal(session.id, { id: session.id, retired: true, seq: cancelled.get(session.id).seq })
          cancelled.delete(session.id)
        }
        conclusions.delete(session)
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
        const turn = event.data?.turn
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') {
          const agent = ctx.agents.get(session.id)
          if (agent !== undefined) state.dying = agent
        }
        if (blocksRecovery(reason)) {
          state.stoppedSeq = event.seq
          return
        }
        if (isSubagent(session)) return
        // 不等异步观察，防止暂停或换代将工具主动结束误判为可恢复的空答或截断。
        if ((reason?.kind === 'completed' || reason?.kind === 'max-tokens') && conclusions.get(session)?.committed) {
          if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(turn)) {
            cancelled.set(session.id, { seq: event.seq })
            changeJournal(session.id, { id: session.id, seq: event.seq, turn, dueAt: now(), cancelled: true })
          }
          return
        }
        if (config.paused) return
        if (Number.isSafeInteger(event.seq) && Number.isSafeInteger(turn)) {
          const at = now()
          const error = reason?.kind === 'error'
          state.recovery = { id: session.id, seq: event.seq, turn, dueAt: at + (error ? errorDelay(state) : recoveryDelay(state)) }
          if (error) state.recovery.failedAt = at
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
  async function observeTurnEnd(session, state, event, version, attempt = 0, errorAgent) {
    const current = () => !disposed && !config.paused && state.version === version
    if (!current()) return
    state.busy += 1
    try {
      // 仅原失败回合的 agent 能接回队列，观察重试不能换绑。
      if (attempt === 0 && event?.data?.reason?.kind === 'error') {
        errorAgent ??= ctx.agents.get(session.id)
        if (errorAgent?.session === session && !inboxEmpty(errorAgent)) state.errorOwner = { agent: errorAgent, end: event }
      }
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
      const observed = boundaryOf(events)
      if (blocksRecovery(observed?.data?.reason) || observed?.seq <= state.stoppedSeq) return finishRecovery(state)
      if (hasUnadmittedInput(events)) {
        finishRecovery(state)
        try { ctx.logger?.warn?.(`[keep-working] ${session.id}: 宿主已领取原输入但未写入历史，停止自动继续，请核对并重发原请求`) } catch {}
        return
      }
      const timing = state.wakeDueAt !== undefined ? { dueAt: state.wakeDueAt }
        : event === undefined || recovery?.failedAt !== undefined ? recovery : undefined
      if (settleObserved(state, events)) {
        if (!event || boundaryOf(events)?.seq !== event.seq) return
        const produced = hasOutput(turnSnapshot(events, event.data?.turn))
        if (produced) resetRecovery(state, event.seq)
        // 报错跳过宿主正常领取循环。只有实时失败边界可唤醒，不把旧回执转成新唤醒。
        const backlog = errorBacklog(events, event)
        if (!backlog) return
        if (errorAgent?.session !== session || typeof errorAgent.runMaintenance !== 'function' ||
            ctx.agents.get(session.id) !== errorAgent || isSessionArchived(session.id)) return
        if (!goalGateBlock(state.goalGate, config)) {
          schedule(session, state, { reason: 'backlog', backlog, agent: errorAgent, end: event }, events, timing)
        }
        return
      }
      // 换代只接回原队列，不能因撤回或观察落后转成补文案。
      if (state.wakeDueAt !== undefined) return finishRecovery(state)
      const boundary = event ?? boundaryOf(events)
      noteDyingAgent(session, state, boundary, events)
      // 冷扫条目(journal 接管)的判定每次都从当前观察重算,不存在旧裁决残留;
      handleTurnEnd(session, state, boundary, events, timing)
      if (view.prepared && state.pending) state.pending.prepared = true
    } catch (error) {
      if (!current()) return
      retryRecovery(session.id, state, attempt, error, (next) => observeTurnEnd(session, state, event, version, next, errorAgent))
    } finally {
      state.busy -= 1
      if (current() && (state.pending || state.pendingTimer === undefined)) {
        state.errorOwner = undefined
        state.wakeDueAt = undefined
      }
      pruneStates()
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

  // 续步前的产出已经清过额度，不能再抵消这次续步。
  function hasOutput(snapshot) {
    const slice = snapshot.steered ? snapshot.slice.slice(snapshot.noticeIndex + 1) : snapshot.slice
    return producedEvidence({
      attempts: attemptsIn(slice),
      messages: messagesIn(slice),
    })
  }

  function handleTurnEnd(session, state, event, events, timing) {
    const turn = event.data?.turn
    const snapshot = turnSnapshot(events, turn)
    // 真人一开口就恢复额度:封顶不能把活人挡在外面。按消息 id 去重:同一 id
    // 的排队/退回/消费重放只算一次,插件自投递消息按 sentIds 排除。
    for (const [index, message] of snapshot.slice.entries()) {
      if (message?.type !== 'user/message' || message.data?.source?.kind !== 'user') continue
      const id = message.data?.id
      if (!isFreshHuman(state, id)) continue
      // 接回待发项时，原轮输入已在记录额度前处理；停轮续步前的旧指令也不能抵消这次续步。
      if (state.recovery?.recoveries || index < snapshot.noticeIndex) state.seenHumanIds.add(id)
      else resetForHuman(session.id, state, id, message.seq)
    }
    const produced = hasOutput(snapshot)
    const decision = latestDecision(event, state, events, snapshot)
    const closed = decision?.closed === true
    if (closed || produced) {
      resetRecovery(state, event.seq)
      log(`${session.id}: ${closed ? '已结案' : '本轮有产出'},恢复计数清零`)
    }
    if (decision === undefined || goalGateBlock(state.goalGate, config) !== undefined || closed) {
      finishRecovery(state)
      return
    }
    schedule(session, state, decision, events, timing)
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
      if (stored.cancelled && stored.userStopped) {
        cancelled.set(stored.id, stored)
        continue
      }
      let entry = stored
      if (!entry.cancelled && (config.paused ||
          (journalState.cancelUnrestored && entry.pauseId !== journalState.pauseId))) {
        entry = { ...entry, cancelled: true }
        changeJournal(entry.id, entry)
      }
      if (config.paused) continue
      const state = stateOf(entry.id)
      state.recovery = entry
      // 回执可能晚于新一轮输入或产出，旧次数不得覆盖已经重置的额度。
      if (!entry.cancelled && entry.seq > (state.progressSeq ?? -1) &&
          (state.currentTurn === undefined || state.currentTurn === entry.turn + 1)) {
        state.goalGate = createGoalGate(entry.recoveries)
        if (state.currentTurn === undefined) state.restoredTurn = entry.turn
      }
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
    if (hasPendingInput(events) || hasUnadmittedInput(events)) return false
    if (disposed || config.paused) return 'pending'
    const ownership = ownsRecovery(id, events)
    if (ownership) return ownership === 'retry' ? 'retry' : 'pending'
    const boundary = boundaryOf(events)
    const turn = boundary?.data?.turn
    if (!Number.isSafeInteger(boundary?.seq) || !Number.isSafeInteger(turn)) return false
    const state = stateOf(id)
    cancelPending(state, '冷扫观察到更新回合')
    cancelled.delete(id)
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
      if (!submitCounted(state, messageId, submit)) {
        if (!disposed && state.version === version) finishRecovery(state)
        return false
      }
      if (!disposed && state.version === version) finishRecovery(state)
      return 'submitted'
    } catch (error) {
      if (!disposed && !config.paused && state.version === version) retry(error)
      return 'pending'
    }
  }

  function attach() {
    if (unregister !== undefined) return unregister
    const offSession = ctx.on('session/event', onSessionEvent)
    const offGoal = attachGoalRecovery(ctx, id => !disposed && !config.paused &&
      config.resumeGoals && config.resumePausedGoals && !isSessionArchived(id))
    const offStopping = ctx.on('agent/turn-stopping', onTurnStopping)
    const offDisposed = ctx.on?.('agent/disposed', onAgentDisposed)
    const offResult = ctx.on('tools/result', (exec, result) => {
      if (!result?.concludesTurn || !exec.agent?.session || !exec.callId) return
      const { session } = exec.agent
      if (isSubagent(session) || ctx.agents.get(session.id) !== exec.agent) return
      const conclusion = conclusions.get(session) ?? { ids: new Set() }
      conclusion.ids.add(exec.callId)
      conclusions.set(session, conclusion)
    })
    unregister = () => {
      offSession?.()
      offGoal?.()
      offStopping?.()
      offDisposed?.()
      offResult?.()
    }
    restoreRecoveries()
    restoreWakes()
    return unregister
  }

  // 只在同一 home 的引擎之间转移实时授权，不持久化消息正文，也不放宽冷扫的进程边界。
  function restoreWakes() {
    const wakes = journalState.wakes
    if (!wakes) return
    journalState.wakes = undefined
    if (config.paused) return
    for (const [id, wake] of wakes) {
      const agent = wake.agent.deref()
      if (!agent || ctx.agents.get(id) !== agent || agent.session !== wake.session.deref() ||
          now() > wake.expiresAt || agent.status !== 'idle') continue
      const state = stateOf(id)
      if (state.recovery && (state.recovery.cancelled || state.recovery.seq !== wake.end.seq)) continue
      cancelPending(state, '接管报错队列')
      state.wakeDueAt = wake.dueAt
      state.goalGate = createGoalGate(wake.recoveries)
      for (const seenId of wake.queuedHumanIds ?? []) state.seenHumanIds.add(seenId)
      const version = ++state.version
      state.errorOwner = { agent, end: wake.end }
      state.pendingTimer = timers.setTimeout(() => {
        state.pendingTimer = undefined
        return observeTurnEnd(agent.session, state, wake.end, version, 0, agent)
      }, Math.max(0, wake.dueAt - now()))
      state.pendingTimer?.unref?.()
    }
  }

  /** 释放后可以接入替换者，不对已受理的请求再次投递。 */
  function onAgentDisposed({ agent }) {
    if (disposed || agent === undefined) return
    const state = states.get(agent.id)
    if (state === undefined) return
    if (state.dying === agent) state.dying = undefined
  }

  function dispose(handoff = false) {
    if (disposed) return
    disposed = true
    if (journalTimer !== undefined) timers.clearTimeout(journalTimer)
    if (cleanupTimer !== undefined) timers.clearTimeout(cleanupTimer)
    for (const [id, state] of states) {
      const owner = state.pending?.backlog ? state.pending : state.errorOwner
      if (handoff && owner && !config.paused && !inboxEmpty(owner.agent)) {
        const dueAt = state.pending?.dueAt ?? state.wakeDueAt ?? state.recovery?.dueAt ?? now()
        const { seq, data: { turn } } = owner.end
        // 原输入在入队时已经清零，换代后领取同一 ID 不得再抵消唤醒。
        const { nextStep, nextTurn } = owner.agent.inbox
        const queuedHumanIds = [...(nextStep ?? []), ...(nextTurn ?? [])]
          .filter(message => message.source?.kind === 'user' && state.seenHumanIds.has(message.id))
          .map(message => message.id)
        journalState.wakes ??= new Map()
        journalState.wakes.set(id, {
          agent: new WeakRef(owner.agent), session: new WeakRef(owner.agent.session),
          end: { type: 'turn/end', seq, data: { turn, reason: { kind: 'error' } } },
          dueAt, expiresAt: dueAt + config.freshMs, recoveries: state.goalGate.recoveries, queuedHumanIds,
        })
      }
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
      cancelPending(state, '插件已暂停')
      const entry = state.recovery
      state.recovery = undefined
      state.cursor = undefined
      if (entry !== undefined && !entry.cancelled) changeJournal(entry.id, { ...entry, cancelled: true })
    }
    restoreRecoveries()
  }

  return {
    attach, dispose, updateConfig, onSessionEvent, ownsRecovery, recoverFromScan,
    pendingRetry, stopRetry, isRetryStopped, stateCount: () => states.size,
  }
}
