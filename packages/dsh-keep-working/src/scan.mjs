/**
 * 重启扫描:把上次进程退出时未结案的存储会话重新拉起来。
 *
 * 宿主只在客户端打开会话时才物化 agent,所以冷启动时必须自己枚举存储、
 * 判定尾部状态、再按需 resume。
 */

import { closureVerdict, handledAtStop, matchMarker, tailAssistantText, turnSnapshot } from './closure.mjs'
import { blocksRecovery, isHostCancel } from './cancel.mjs'
import { fillTemplate } from './config.mjs'
import { goalOwnsRecovery, isRecoveryBoundary, isRestartRecovery, resumeGoalAfterRecovery } from './goal.mjs'
import { bootBacklog, hasPendingInput, hasUnadmittedInput, RESUME_SOURCE, submitRecovery, wakeBacklog } from './inbox.mjs'
import { listFreshSessions, listFreshByDirectory } from './discovery.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 扫描结论落盘,重启恢复出问题时这是唯一可观测面。 */
const logFile = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'keep-working-scan.log')

/** 重复日志的最小写入间隔:重试轮次逐条 appendFileSync 会白白占用主线程。 */
const TRACE_REPEAT_MS = 60_000

/** 降频表只记最近这些不同内容,避免会话 id 让表无限增长。 */
const TRACE_MEMORY = 200

/** 相同内容在间隔内只放行一次;会话级日志内容各带 id,天然互不影响。 */
export function createTraceThrottle(minIntervalMs = TRACE_REPEAT_MS) {
  const last = new Map()
  return (message, nowTime = Date.now()) => {
    const previous = last.get(message)
    if (previous !== undefined && nowTime - previous < minIntervalMs) return false
    if (last.size >= TRACE_MEMORY && previous === undefined) last.delete(last.keys().next().value)
    last.set(message, nowTime)
    return true
  }
}

const shouldTrace = createTraceThrottle()

export function trace(message) {
  if (!shouldTrace(message)) return
  try {
    appendFileSync(logFile(), `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

/** 尾部是否还有活;openTurn 表示回合没闭合,等同于被打断。 */
export function tailVerdict(events, nowTime, config, freshWindow = true) {
  if (hasUnadmittedInput(events)) return 'skip:原输入未入历史'
  if (hasPendingInput(events)) return 'skip:等待输入'
  let lastEnd
  let lastStart
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]
    if (item?.type === 'session/end-seed' && item.data?.inherited === true) break
    if (lastEnd === undefined && item?.type === 'turn/end') lastEnd = item
    if (lastStart === undefined && item?.type === 'turn/start') lastStart = item
    if (lastEnd !== undefined && lastStart !== undefined) break
  }
  const openTurn = lastStart !== undefined && (lastEnd === undefined || lastStart.seq > lastEnd.seq)
  if (!openTurn && lastEnd === undefined) return 'skip:空日志'
  const declared = openTurn ? undefined : lastEnd.data?.declared
  const boundaryAt = openTurn ? (events.at(-1)?.time ?? 0) : (lastEnd.time ?? 0)
  if (freshWindow && boundaryAt < nowTime - config.freshMs && declared === undefined) return 'skip:超出时间窗口'
  const reason = openTurn ? {} : (lastEnd.data?.reason ?? {})
  if (blocksRecovery(reason)) return reason.reason?.kind === 'user' ? 'skip:用户取消' : 'skip:取消原因不明'
  if (openTurn || declared !== undefined || reason.kind === 'interrupted' || isHostCancel(reason)) return 'resume:interrupted'
  const snapshot = turnSnapshot(events, lastEnd.data.turn)
  if (handledAtStop(snapshot, reason.kind)) return 'skip:已在回合内续步'
  const text = snapshot.tailText
  if (matchMarker(text) !== null) return 'skip:已结案'

  switch (reason.kind) {
    case 'completed': {
      if (text.trim() !== '') return 'skip:有可见回答'
      if (!config.resumeSilentTurns) return 'skip:无可见输出'
      return 'resume:silent'
    }
    case 'error':
      return 'resume:error'
    case 'max-tokens':
      return 'resume:max-tokens'
    // 宿主 pre-step 被拒(维护闸门、目标预约竞争)把回合记成 blocked:拒绝发生在步边界,
    // 不是模型声明受阻;归档会话在物化前已被排除,归档闸门的拒绝不会走到这里
    case 'blocked':
      return 'resume:interrupted'
    default:
      return 'skip:无需恢复'
  }
}

/** 只有 active 改变普通尾态的判定:正常收尾不补发,异常边界不认结案标记。 */
export function coldResumeReason(events, verdict, view) {
  const ordinary = verdict.startsWith('resume:') ? verdict : undefined
  if (!goalOwnsRecovery(view)) return ordinary
  const boundary = events.findLast((event) => event?.type === 'turn/start' || event?.type === 'turn/end')
  if (!isRecoveryBoundary(boundary)) return undefined
  if (verdict !== 'skip:已结案') return ordinary
  const kind = boundary.data?.reason?.kind
  return kind === 'error' || kind === 'max-tokens' ? `resume:${kind}` : 'resume:interrupted'
}

/** 从事件流折叠目标视图:最后一次带 goal 的变更生效,clear 后无目标。 */
export function goalViewOf(events) {
  let view
  for (const event of events) {
    if (event?.type !== 'goal/change') continue
    const change = event.data ?? {}
    if (change.operation === 'clear') view = undefined
    else if (change.goal !== undefined) view = structuredClone(change.goal)
  }
  return view
}

/** 每次裁决优先读当前 agent 的目标,尚未物化或读取不可用时折叠事件。 */
function currentResumeReason(ctx, agent, events, verdict) {
  let view
  if (agent !== undefined) {
    try { view = ctx.get('goals')?.get(agent) } catch {}
  }
  return coldResumeReason(events, verdict, view ?? goalViewOf(events))
}

/** 冷扫的错误和中断用重启文案,截断和空回合各用专项文案。 */
export function resumeText(config, verdict) {
  if (verdict === 'resume:max-tokens') return fillTemplate(config.continueTextMaxTokens)
  if (verdict === 'resume:silent') return fillTemplate(config.continueTextSilent)
  return fillTemplate(config.restartText)
}

/** 跳过判定的现场事实:日志是唯一可观测面,靠它区分"结案""有回答"与"窗口外"。 */
function skipFacts(events) {
  const boundary = events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  if (boundary?.type !== 'turn/end') return 'open-turn'
  const turn = boundary.data?.turn
  const verdict = turn === undefined ? undefined : closureVerdict(events, turn)
  return [
    boundary.data?.reason?.kind ?? 'unknown',
    `文本${tailAssistantText(events, turn).trim() === '' ? '无' : '有'}`,
    `交付${verdict?.closed === true ? '是' : '否'}`,
    `收尾${new Date(boundary.time ?? 0).toISOString()}`,
  ].join(',')
}

/**
 * agent 是否正在跑回合。
 *
 * 客户端打开会话只会物化一个空闲 agent,打开本身不等于接管:崩溃恢复时浏览器
 * 重连就打开上次的会话,若把这当成"交给用户",中断的回合永远没人续跑。
 * 真正的接管信号是有回合在跑,此时插话会与驱动方抢方向。
 */
const isDriving = (agent) => agent?.status === 'running'

/** 把存储会话恢复为 live agent;reused 表示判定期间会话已被客户端打开物化。 */
async function materialize(ctx, sessionId, presetId, inFlight, canResume) {
  const existing = ctx.agents.get(sessionId)
  if (existing !== undefined) return { agent: existing, reused: true }
  // Web 会话控制器负责普通会话的生命周期,不把 agent 绑到本插件的 fiber。
  const controller = ctx.get('sessionController')
  const hostOwnsAgent = typeof controller?.resolveAgent === 'function'
  const presets = hostOwnsAgent ? undefined : ctx.get('agentPresets')
  const resolved = presets === undefined ? undefined : await presets.resolve(presetId)
  if (!canResume()) return { skipped: true }
  // 等 preset 时可能已由别的代发起恢复,或由客户端物化。
  const prior = inFlight?.get(sessionId)
  if (prior !== undefined) {
    await prior
    return { agent: ctx.agents.get(sessionId), reused: true }
  }
  const live = ctx.agents.get(sessionId)
  if (live !== undefined) return { agent: live, reused: true }
  const pending = hostOwnsAgent
    ? Promise.resolve(controller.resolveAgent(sessionId)).then((result) => {
      // 宿主控制器回的是 { agent } / { error }:错误必须抛,成功不能把外壳当 agent 用
      if (result?.error !== undefined) throw result.error
      if (result?.agent === undefined) throw new Error('物化失败: 宿主控制器未返回 agent')
    })
    : ctx.agents.resume({
      resumeSessionId: sessionId,
      // setup 的返回值是"发布前提交",不是 agent;preset 挂载只能等它,不能当作提交交回去
      ...(resolved === undefined ? {} : {
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, resolved.id)
        },
      }),
    })
  inFlight?.set(sessionId, pending)
  try {
    await pending
    return { agent: ctx.agents.get(sessionId), reused: false }
  } finally {
    if (inFlight?.get(sessionId) === pending) inFlight.delete(sessionId)
  }
}

/** 单轮扫描预算:超出后收手,由调用方下一轮接着扫。 */
const SCAN_BUDGET_MS = 60_000

/** 每检查这么多个会话让出一次事件循环。 */
const SCAN_YIELD_BATCH = 32

/** 包含首次尝试;只重试没有交给引擎的暂时失败。 */
const MAX_ATTEMPTS = 3

/** 指定候选只跳过目录筛选,仍需读取会话头并检查尾态与时窗。 */
async function listGivenSessions(ctx, teams) {
  const persistence = ctx.get('sessionPersistence')
  const items = await Promise.all(teams.map(async (sessionId) => {
    const header = (await persistence?.stat?.(sessionId))?.header
    if (header === undefined) return undefined
    if (isDerivedSessionHeader(header)) return undefined
    return { id: sessionId, presetId: header.agentPreset, header }
  }))
  return { items: items.filter((item) => item !== undefined), source: 'explicit' }
}

/** 全量列表回退:持久层缺席时按宿主会话索引遍历。 */
async function listAllSessions(ctx) {
  const query = ctx.get('sessionQuery')
  if (query === undefined) return undefined
  const records = await query.listSessions()
  if (!Array.isArray(records)) return undefined
  return records
    .map((record) => {
      const header = record?.header
      if (header === undefined || typeof header.id !== 'string' || header.id === '') return undefined
      return { id: header.id, presetId: header.agentPreset, live: record.live === true, header }
    })
    .filter((item) => item !== undefined)
}

/**
 * 归档集合读取结果。
 *
 * 服务不在 profile 里是配置面:归档功能整体不存在,集合恒为空,不能因此让重启
 * 恢复永远不跑。服务已加载但集合字段缺失是时序问题,按未知处理——恢复是写操作,
 * 宁可不恢复也不误拉起已归档会话。
 */
export const ARCHIVES = {
  ready: (ids) => ({ kind: 'ready', ids }),
  pending: (reason) => ({ kind: 'pending', reason }),
  unavailable: () => ({ kind: 'unavailable', ids: new Set() }),
}

/** 归档集合必须来自宿主权威服务;"没有服务"与"还没就绪"是两回事。 */
function readArchivedSessionIds(ctx) {
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) {
      return ctx.get('webServer') === undefined ? ARCHIVES.unavailable() : ARCHIVES.pending('工作区服务未装载')
    }
    const ids = registry.archivedSessionIds
    if (ids === null || typeof ids?.[Symbol.iterator] !== 'function') return ARCHIVES.pending('归档集合未就绪')
    return ARCHIVES.ready(new Set(ids))
  } catch {
    // 注册表初始化中的 getter 会抛:与"字段还没挂上"同属未就绪
    return ARCHIVES.pending('归档集合未就绪')
  }
}

/** 归档状态暂时未知时必须留待重判,不能等同于已归档并丢弃候选。 */
function isSessionArchived(ctx, sessionId) {
  const archives = readArchivedSessionIds(ctx)
  if (archives.kind === 'pending') throw new Error(archives.reason)
  return archives.ids.has(sessionId)
}

/**
 * 扫描并恢复;返回本轮观察与恢复数量。
 * signal/isActive 供卸载或换代时中止在途扫描;pendingTakeovers/takeover 用于 resume 在途换代时的跨代投递。
 */
export async function scanStoredSessions({
  ctx,
  config,
  createUserMessage,
  now = Date.now,
  budgetMs = SCAN_BUDGET_MS,
  seen = new Set(),
  pendingTakeovers = undefined,
  takeover = undefined,
  inFlightResumes = undefined,
  scanDirectory = listFreshByDirectory,
  signal = undefined,
  isActive = undefined,
  isRealtimeRecovering = () => false,
  wakeGoalPermission,
  recoverFromScan,
  scanProgress: progress = {},
  /** 指定候选会话:不按修改时间筛,用于测试与按会话定位的重判。 */
  teams = undefined,
}) {
  progress.discoveredAt ??= now()
  const result = {
    listed: progress.total ?? 0,
    scanned: 0,
    resumed: 0,
    complete: true,
    source: progress.source,
    settled: false,
    remaining: 0,
    /** 其它代留下的交接条目数:计入未完成,不计入本代 remaining。 */
    handoffs: 0,
    incompleteReason: undefined,
  }
  const deadline = Date.now() + budgetMs
  const finish = () => {
    // 跨代共享表不属本代:计入未完成,但单列,避免日志把别代条目算进本轮候选
    const handedOff = new Set([...pendingTakeovers?.keys() ?? [], ...inFlightResumes?.keys() ?? []])
    const remaining = new Set(progress.queue?.keys())
    for (const source of [progress.failed, progress.waiting]) {
      if (source) for (const id of source.keys()) remaining.add(id)
    }
    for (const id of handedOff) remaining.delete(id)
    result.handoffs = handedOff.size
    result.remaining = remaining.size
    if (result.remaining > 0 || result.handoffs > 0) result.complete = false
    return result
  }
  const retry = (candidate) => {
    const { id } = candidate
    const attempts = (candidate.attempts ?? 0) + 1
    if (attempts < MAX_ATTEMPTS) {
      progress.queue.set(id, { ...candidate, attempts })
      return
    }
    progress.failed ??= new Set()
    progress.failed.add(id)
    pendingTakeovers?.delete(id)
    trace(`会话 ${id} 扫描重试耗尽`)
  }
  const diagnostic = (level, message) => {
    try { ctx.logger?.[level]?.(message) } catch {}
  }
  // 卸载/重建后旧代扫描必须立刻失效:每次 await 之后都重新确认,不能把消息补进新代运行期
  const active = () => signal?.aborted !== true && (isActive === undefined || isActive())
  const backlogSince = progress.discoveredAt - config.freshMs
  const stop = () => {
    result.complete = false
    result.cancelled = true
    result.incompleteReason = '已取消'
    return finish()
  }
  function resumeMessage(verdict) {
    return createUserMessage({
      content: [{ type: 'text', text: resumeText(config, verdict) }],
      source: { kind: RESUME_SOURCE },
    })
  }

  function submitText(sessionId, agent, cursor, events, message) {
    const submit = (canResume = () => active() && !isSessionArchived(ctx, sessionId)) => {
      // 实际投递前再次确认归档状态。
      if (!active() || isSessionArchived(ctx, sessionId)) return false
      // 实际发送前复核:身份与空闲是硬前置;边界只在可证时参与比对
      if (ctx.agents.get(sessionId) !== agent || isDriving(agent)) {
        throw new Error('提交前会话切面已变化或仍在执行')
      }
      if (Number.isSafeInteger(cursor) && Number.isSafeInteger(agent.session?.seq) &&
          agent.session.seq - 1 !== cursor) {
        throw new Error('提交前会话切面已变化或仍在执行')
      }
      if (!active()) return false
      return submitRecovery(ctx, agent, message, config, { canResume, restart: isRestartRecovery(events) }) === 'submitted'
    }
    // 只有 submitted 才算已投递；pending 归引擎管理，false 表示放弃本轮。
    if (recoverFromScan !== undefined) return recoverFromScan(sessionId, events, message.id, submit)
    return submit() ? 'submitted' : false
  }
  // 投递旧代在 resume 在途时物化出的 agent;retry 表示失败,调用方保留待重排,
  // handoff 表示旧 agent 已不可用,交回本代冷启动判定投给当前 live agent
  const clearPending = (sessionId, item) => {
    if (pendingTakeovers?.get(sessionId) === item) pendingTakeovers.delete(sessionId)
  }
  const deliverPending = async (sessionId, pending) => {
    if (pendingTakeovers?.get(sessionId) !== pending) return 'drop'
    const expired = () => now() - pending.at > config.freshMs
    if (expired()) return 'handoff'
    if (ctx.agents.get(sessionId) !== pending.agent) {
      trace(`接管恢复跳过 ${sessionId}: agent 已不在`)
      return 'handoff'
    }
    // 已有回合在跑说明存在驱动方,让给它;保留待接管项等下一轮再判,不计重试次数
    if (isDriving(pending.agent)) return 'yield'
    // 旧代裁决可能早已过期(设置重建/HMR 至少跨数秒):投递前重放尾态。
    // 条目寿命由 `at` 与扫描窗口判定,重放只回答"尾态是否已变",不再按事件时间筛窗。
    let originalVerdict
    let observedCursor
    let observedEvents
    try {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none', signal })
      try {
        if (isDerivedSessionHeader(observation?.header)) return 'drop'
        const events = observation?.events
        if (!Array.isArray(events)) {
          trace(`接管恢复跳过 ${sessionId}: 观察面不可用`)
          return 'retry'
        }
        observedEvents = events
        observedCursor = observation.cursor ?? events.at(-1)?.seq ?? -1
        originalVerdict = tailVerdict(events, now(), config, false)
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    } catch (error) {
      trace(`接管恢复复核失败 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return 'retry'
    }
    if (expired()) return 'handoff'
    const ownership = isRealtimeRecovering(sessionId, observedEvents)
    if (ownership) return ownership === 'retry' ? 'retry' : 'drop'
    const agent = ctx.agents.get(sessionId)
    if (agent !== pending.agent) {
      // 会话被重新物化或 agent 已被回收:旧 agent 不能收消息,交回本代冷启动判定
      trace(`接管恢复跳过 ${sessionId}: agent 已不在或已被重新物化`)
      return 'handoff'
    }
    // 冷读期间的本代失效与回合在跑复核
    if (!active()) return 'retry'
    if (isDriving(agent) || (Number.isSafeInteger(observedCursor) && Number.isSafeInteger(agent.session?.seq) &&
        agent.session.seq - 1 !== observedCursor)) {
      trace(`接管恢复跳过 ${sessionId}: 复核期间会话发生变化`)
      return 'retry'
    }
    // 归档是写操作的硬闸门:冷读可能跨数秒,必须按当前集合复核
    const archivesNow = readArchivedSessionIds(ctx)
    if (archivesNow.kind === 'pending') {
      trace(`接管恢复复核归档失败 ${sessionId}: ${archivesNow.reason}`)
      // 环境未就绪不是候选失败:条目保留,本轮按归档退避等待后重判
      result.waitForArchives = true
      return 'yield'
    }
    if (archivesNow.ids.has(sessionId)) {
      trace(`接管恢复跳过 ${sessionId}: 已归档`)
      return 'drop'
    }
    const verdict = currentResumeReason(ctx, agent, observedEvents, originalVerdict)
    if (verdict === undefined) {
      trace(`接管恢复跳过 ${sessionId}: 复判尾态(${originalVerdict})`)
      return 'drop'
    }
    // 原子认领:同一条目只允许一个代投递一次;失败再放回待重排表
    if (pendingTakeovers !== undefined) {
      if (pendingTakeovers.get(sessionId) !== pending) {
        trace(`接管恢复跳过 ${sessionId}: 条目已被其它代认领`)
        return 'drop'
      }
      pendingTakeovers.delete(sessionId)
    }
    let messageId
    try {
      const message = resumeMessage(verdict)
      messageId = message.id
      const outcome = submitText(sessionId, agent, observedCursor, observedEvents, message)
      if (outcome === 'retry') {
        pendingTakeovers?.set(sessionId, pending)
        return 'retry'
      }
      if (outcome !== 'submitted') {
        trace(`接管恢复跳过 ${sessionId}(${outcome})`)
        return 'drop'
      }
      result.resumed += 1
      trace(`新代接管恢复 ${sessionId}`)
      diagnostic('info', `[keep-working] 新代接管恢复 ${sessionId}`)
      return 'delivered'
    } catch (error) {
      if (recoverFromScan?.(sessionId, observedEvents, messageId) === 'pending') return 'drop'
      result.complete = false
      pendingTakeovers?.set(sessionId, pending)
      trace(`接管恢复失败 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return 'retry'
    }
  }
  trace('扫描开始')
  // 关掉扫描或全局暂停是终态,不该按秒重试到新鲜窗口耗尽
  if (!config.scanOnBoot || config.paused) {
    result.settled = true
    return finish()
  }
  if (!active()) return stop()
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    // 宿主没有会话查询面时重启恢复整体不可用,同样是终态
    trace('sessionQuery 缺失,放弃')
    result.settled = true
    return finish()
  }
  // 归档集合决定哪些会话不该被拉起。恢复是写操作,误恢复已归档会话会真的
  // 消耗额度,所以这里的方向与只读场景相反:集合未就绪就不恢复;服务根本没装载
  // 时归档面不存在,按空集继续,否则这类 profile 的重启恢复永远是个死开关。
  // 注册表是异步加载的,先等它就绪,避免每轮重试都白做一遍候选筛选。
  const archives = readArchivedSessionIds(ctx)
  if (archives.kind === 'pending') {
    trace(`归档集合未就绪,本轮不恢复: ${archives.reason}`)
    result.complete = false
    result.incompleteReason = '归档集合未就绪'
    result.waitForArchives = true
    return finish()
  }
  trace(archives.kind === 'unavailable' ? '工作区服务未装载,归档面按空集处理' : `已归档 ${archives.ids.size} 个`)
  const archived = archives.ids
  if (progress.queue === undefined) {
    const listed = teams !== undefined
      ? await listGivenSessions(ctx, teams)
      : await listFreshSessions(ctx, config, progress.discoveredAt, scanDirectory, signal, trace)
    if (!active()) return stop()
    const candidates = listed?.items ?? (await listAllSessions(ctx))
    if (!active()) return stop()
    if (candidates === undefined) {
      result.complete = false
      result.incompleteReason = '候选发现不可用'
      result.retryDiscovery = true
      return finish()
    }
    progress.queue = new Map(candidates.map((item) => [item.id, item]))
    result.listed = progress.total = progress.queue.size
    result.source = progress.source = listed?.source ?? 'query'
    trace(`发现 ${result.listed} 个候选会话(${result.source})`)
  }
  const { queue } = progress
  // 上代物化成功时复核交接项;失败时保留原候选,交给本代重新判定。
  for (const [id, item] of progress.waiting ?? []) {
    if (inFlightResumes?.has(id)) continue
    progress.waiting.delete(id)
    queue.set(id, item)
  }
  for (const id of pendingTakeovers?.keys() ?? []) {
    if (!queue.has(id)) queue.set(id, { id, takeoverOnly: true })
  }
  // 每个候选每批最多一次;重试排到队尾,不能饿死尚未检查的会话。
  const batchSize = queue.size
  let checked = 0
  for (const [sessionId, candidate] of queue) {
    if (checked === batchSize) break
    if (checked && checked % SCAN_YIELD_BATCH === 0) await new Promise((resolve) => setImmediate(resolve))
    if (!active()) return stop()
    if (result.resumed >= config.scanLimit || Date.now() >= deadline) {
      result.incompleteReason = result.resumed >= config.scanLimit ? '达到本批上限' : '达到时间预算'
      result.nextBatch = true
      break
    }
    checked += 1
    queue.delete(sessionId)
    // 旧代 resume 恰在本代 listSessions/stat 阻塞期间收敛:先投递,不能再被 live-agent 短路
    const pending = pendingTakeovers?.get(sessionId)
    if (pending !== undefined) {
      if (archived.has(sessionId)) {
        pendingTakeovers.delete(sessionId)
        trace(`接管恢复跳过 ${sessionId}: 已归档`)
        continue
      }
      const outcome = await deliverPending(sessionId, pending)
      if (!active()) return stop()
      // retry 与 yield 都保留条目:前者待重排,后者等驱动方让出
      if (outcome !== 'retry' && outcome !== 'yield') clearPending(sessionId, pending)
      // handoff 交回下面的冷启动判定,其余结果本轮到此为止
      if (outcome === 'delivered' || outcome === 'drop') seen.add(sessionId)
      // 让路(agent 正在跑回合)不是候选失败:不计数、不删交接条目,寿命只由 pruneTakeovers 按 freshMs 判定
      if (outcome === 'retry') retry(candidate)
      if (outcome !== 'handoff') continue
    }
    if (candidate.takeoverOnly) continue
    if (isDerivedSessionHeader(candidate.header ?? { id: sessionId })) continue
    // 已 live 但空闲不构成接管:客户端打开会话就会物化 agent,判定后照常补恢复消息
    const liveAgent = ctx.agents.get(sessionId)
    if (liveAgent !== undefined && isDriving(liveAgent)) {
      trace(`会话 ${sessionId} 正在跑回合,跳过恢复`)
      continue
    }
    if (archived.has(sessionId)) {
      trace(`会话 ${sessionId} 已归档,跳过恢复`)
      continue
    }
    // 跨轮去重:已经裁决过的会话不再重复冷读,预算才能推进到后续会话
    if (seen.has(sessionId)) continue
    // 前代 resume 尚未收敛:本轮跳过并保持未完成,等它完成/交接后再判定
    if (inFlightResumes?.has(sessionId)) {
      progress.waiting ??= new Map()
      progress.waiting.set(sessionId, candidate)
      continue
    }
    seen.add(sessionId)
    // 只有真正裁决完(跳过或恢复成功)才保留去重登记;中止/异常路径由 finally 撤销
    let adjudicated = false
    // 归档集合中途变为未就绪:环境问题不归候选,finally 不计重试次数
    let awaitingArchives = false

    let observation
    let recoverableEvents
    let messageId
    let backlog
    try {
      observation = await query.observeSession(sessionId, { projectionMode: 'none', signal })
      if (!active()) return stop()
      const events = observation?.events
      if (!Array.isArray(events)) {
        result.complete = false
        result.incompleteReason = '会话观察不可用'
        continue
      }
      if (events.length === 0 || isDerivedSessionHeader(observation.header)) {
        adjudicated = true
        continue
      }
      result.scanned += 1
      let originalVerdict = tailVerdict(events, progress.discoveredAt, config)
      // 旧回合是否应补发与现有输入是否需要唤醒是两件事，旧回执不能认领排队输入。
      if (originalVerdict === 'skip:等待输入' || originalVerdict === 'resume:interrupted') {
        backlog = bootBacklog(events, backlogSince)
      }
      let verdict = backlog ? 'wake:backlog' : currentResumeReason(ctx, ctx.agents.get(sessionId), events, originalVerdict)
      trace(`会话 ${sessionId} 事件 ${events.length} 判定 ${originalVerdict}${verdict === undefined ? ` 跳过(${skipFacts(events)})` : ` 恢复(${verdict})`}`)
      if (verdict === undefined) {
        adjudicated = true
        continue
      }
      recoverableEvents = events
      // 归档集合只在轮次开头快照过;observeSession 可能很慢,物化前必须复核权威集合
      const archivesNow = readArchivedSessionIds(ctx)
      if (archivesNow.kind === 'pending') {
        // 环境未就绪不是候选失败:不计重试次数,本轮按归档退避等待后重判
        trace(`归档集合复核未就绪,留待下轮重判 ${sessionId}: ${archivesNow.reason}`)
        result.incompleteReason = '归档集合未就绪'
        result.waitForArchives = true
        awaitingArchives = true
        continue
      }
      if (!active()) return stop()
      if (archivesNow.ids.has(sessionId)) {
        trace(`会话 ${sessionId} 已归档,跳过恢复`)
        adjudicated = true
        continue
      }
      let ownership = !backlog && isRealtimeRecovering(sessionId, recoverableEvents)
      if (ownership) {
        adjudicated = ownership !== 'retry'
        continue
      }
      const materialized = await materialize(ctx, sessionId, candidate.presetId, inFlightResumes, () => {
        if (!active()) return false
        ownership = !backlog && isRealtimeRecovering(sessionId, recoverableEvents)
        return !ownership && !isSessionArchived(ctx, sessionId)
      })
      if (!active()) {
        // resume 在途时换代: agent 已经物化,交新代投递消息;新代据此重新接管该会话
        if (!backlog && materialized.agent !== undefined && !materialized.reused && takeover?.({
          sessionId,
          agent: materialized.agent,
          verdict,
        }) === true) {
          trace(`会话 ${sessionId} 物化后换代,交新代投递`)
        }
        return stop()
      }
      if (materialized.skipped) {
        // 按拦住物化的那次读取判定，瞬时故障消失不等于已经完成物化。
        adjudicated = ownership !== 'retry'
        continue
      }
      // 等待跨代 resume 收敛期间旧代可能刚落出待接管项:先投递,不能被 reused 短路
      const handedOff = pendingTakeovers?.get(sessionId)
      if (handedOff !== undefined) {
        if (archivesNow.ids.has(sessionId)) {
          pendingTakeovers.delete(sessionId)
          trace(`接管恢复跳过 ${sessionId}: 已归档`)
          adjudicated = true
          continue
        }
        const outcome = await deliverPending(sessionId, handedOff)
        if (!active()) return stop()
        if (outcome !== 'retry' && outcome !== 'yield') clearPending(sessionId, handedOff)
        if (outcome !== 'handoff') {
          adjudicated = outcome !== 'retry'
          continue
        }
      }
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) throw new Error('物化失败: 未得到 live agent')
      let observedCursor = observation.cursor ?? events.at(-1)?.seq
      // 冷读可能合成中断尾；物化后即便序号一致，也要以 live 观察为准。
      if (observation.source === 'prepared' || (Number.isSafeInteger(observedCursor) &&
          Number.isInteger(agent.session?.seq) && agent.session.seq - 1 !== observedCursor)) {
        const latest = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        try {
          if (!active()) return stop()
          const latestEvents = latest?.events
          if (!Array.isArray(latestEvents)) throw new Error('物化后观察面不可用')
          if (isDerivedSessionHeader(latest.header)) {
            adjudicated = true
            continue
          }
          const latestCursor = latest.cursor ?? latestEvents.at(-1)?.seq
          if (latest.source === 'prepared' || ctx.agents.get(sessionId) !== agent || agent.session.seq - 1 !== latestCursor) {
            throw new Error('物化后会话仍在变化')
          }
          recoverableEvents = latestEvents
          observedCursor = latestCursor
          originalVerdict = tailVerdict(latestEvents, progress.discoveredAt, config, false)
        } finally {
          latest?.[Symbol.dispose]?.()
        }
      }
      if (backlog) {
        const current = () => active() && !isSessionArchived(ctx, sessionId) &&
          ctx.agents.get(sessionId) === agent && !isDerivedSessionHeader(agent.session?.header) &&
          Number.isSafeInteger(observedCursor) && agent.session?.seq - 1 === observedCursor
        const restart = isRestartRecovery(recoverableEvents)
        const permitted = wakeGoalPermission?.(sessionId) ?? (() => !isSessionArchived(ctx, sessionId))
        if ((recoverableEvents === events || bootBacklog(recoverableEvents, backlogSince)) &&
            await wakeBacklog(agent, backlog, createUserMessage, current)) {
          result.resumed += 1
          if (restart) resumeGoalAfterRecovery(ctx, agent, config, { restart, sent: false, canResume: () => active() && permitted() })
          trace(`已唤醒重启前排队输入 ${sessionId}`)
        }
        adjudicated = true
        continue
      }
      // 物化可能改变目标相位,从原始尾态复判,不能沿用此前 active 忽略标记的结果。
      verdict = currentResumeReason(ctx, agent, recoverableEvents, originalVerdict)
      const currentOwner = isRealtimeRecovering(sessionId, recoverableEvents)
      if (verdict === undefined || currentOwner || isSessionArchived(ctx, sessionId)) {
        adjudicated = currentOwner !== 'retry'
        continue
      }
      // 判定期间会话被客户端打开或被别的驱动方接管:正在跑回合则让路;
      // 空闲的 live agent 与刚物化出来的没有区别,照样要判定后补消息
      if (isDriving(agent)) {
        trace(`会话 ${sessionId} 正在跑回合,跳过恢复`)
        adjudicated = true
        continue
      }
      const message = resumeMessage(verdict)
      if (!active()) return stop()
      messageId = message.id
      // 已有输入保持原位;提交前记录消息 ID,异常时用同一条记录复核。
      try {
        const outcome = submitText(sessionId, agent, observedCursor, recoverableEvents, message)
        if (outcome !== 'submitted') {
          adjudicated = outcome !== 'retry'
          continue
        }
      } catch (error) {
        // agent 已 live,后续轮次不会再走物化分支;把本次未完成的投递留待重排
        pendingTakeovers?.set(sessionId, { sessionId, agent, at: now() })
        throw error
      }
      result.resumed += 1
      adjudicated = true
      trace(`已恢复 ${sessionId}`)
      diagnostic('info', `[keep-working] 重启恢复 ${sessionId}`)
    } catch (error) {
      if (!active()) return stop()
      trace(`处理失败 ${sessionId ?? '?'}: ${error instanceof Error ? error.message : String(error)}`)
      diagnostic('warn',
        `[keep-working] 扫描 ${sessionId} 失败: ${error instanceof Error ? error.message : String(error)}`,
      )
      // journal 接管('pending')才算已裁决;false/undefined 不得吞掉重排,交给外层 catch 兜底
      adjudicated = !backlog && recoverableEvents !== undefined && recoverFromScan?.(sessionId, recoverableEvents, messageId) === 'pending'
      if (!adjudicated) {
        result.complete = false
        result.incompleteReason = '会话处理失败'
      }
    } finally {
      // 中止或异常后撤销本会话的本代登记,下一轮/新代必须还能重新接管;
      // 环境未就绪只撤销登记,不消耗候选的重试次数
      if (awaitingArchives) {
        seen.delete(sessionId)
        if (active()) queue.set(sessionId, candidate)
      } else if (!adjudicated) {
        seen.delete(sessionId)
        if (active()) retry(candidate)
      }
      observation?.[Symbol.dispose]?.()
    }
  }
  // 归档集合中途未就绪优先于普通重试:外层按归档退避表等待,不按秒重扫
  if (result.waitForArchives) {
    result.complete = false
  } else if (queue.size || pendingTakeovers?.size) {
    result.incompleteReason ??= '候选待下批重试'
    result.retry = !result.nextBatch
  } else if (inFlightResumes?.size || progress.waiting?.size) {
    result.incompleteReason = '等待上代物化'
    result.waitForResumes = true
  } else if (progress.failed?.size) {
    result.incompleteReason = '候选重试耗尽'
  } else if (result.source === 'partial') {
    result.complete = false
    result.incompleteReason = '候选快照不完整'
  }
  return finish()
}
