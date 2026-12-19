/**
 * 重启扫描:把上次进程退出时未结案的存储会话重新拉起来。
 *
 * 宿主只在客户端打开会话时才物化 agent,所以冷启动时必须自己枚举存储、
 * 判定尾部状态、再按需 resume。
 */

import { closureVerdict, declaredClosure, tailAssistantText } from './closure.mjs'
import { isHostCancel } from './cancel.mjs'
import { fillTemplate } from './config.mjs'
import { goalOwnsRecovery, goalResumable, interruptedBoundary, rearmGoal } from './goal.mjs'
import { RESUME_SOURCE, submitRecovery, tailInbox, QUEUED_RESUME_TEXT, QUEUE_WAKE_TEXT, WAKE_SOURCE } from './inbox.mjs'
import { isDerivedSessionHeader } from './session-kind.mjs'
import { appendFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 扫描结论落盘,重启恢复出问题时这是唯一可观测面。 */
const logFile = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'keep-working-scan.log')

/** 重复日志的最小写入间隔:重试轮次逐条 appendFileSync 会白白占用主线程。 */
const TRACE_REPEAT_MS = 60_000

/** 降频表只记最近这些不同内容,避免会话 id 让表无限增长。 */
const TRACE_MEMORY = 200

/** 目标口径判定前缀:队列让位与文案分流按它识别。 */
const GOAL_VERDICT_PREFIX = 'resume:goal:'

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
export function tailVerdict(events, nowTime, config, inbox = tailInbox(events), freshWindow = true) {
  let lastEnd
  let lastStart
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]
    if (lastEnd === undefined && item?.type === 'turn/end') lastEnd = item
    if (lastStart === undefined && item?.type === 'turn/start') lastStart = item
    if (lastEnd !== undefined && lastStart !== undefined) break
  }
  const openTurn = lastStart !== undefined && (lastEnd === undefined || lastStart.seq > lastEnd.seq)
  const boundaryAt = openTurn ? (events.at(-1)?.time ?? 0) : (lastEnd?.time ?? 0)
  const tailAt = Math.max(boundaryAt, inbox.lastAt)
  if (!openTurn && lastEnd === undefined) {
    if (inbox.content > 0) {
      if (freshWindow && inbox.lastAt < nowTime - config.freshMs) return 'skip:超出时间窗口'
      return 'resume:queued'
    }
    return 'skip:空日志'
  }
  // 等子任务补的收尾边界:结案凭据成立,但驱动它的回调已随上一进程消失
  const declared = openTurn ? undefined : lastEnd.data?.declared
  // 排队消息自带时间:上一回合可能早已结束,重启前才入队的消息仍是新鲜输入
  const touchedAt = Math.max(tailAt, inbox.lastAt)
  if (freshWindow && touchedAt < nowTime - config.freshMs && declared === undefined) return 'skip:超出时间窗口'
  const reason = openTurn ? {} : (lastEnd.data?.reason ?? {})
  // 用户主动取消优先于排队消息:这是人的决定,不能被队列改写
  if (reason.kind === 'aborted' && !isHostCancel(reason)) return 'skip:用户取消'
  // 有排队消息必须唤醒;结案标记不能让消息永远留在 durable inbox
  if (inbox.count > 0) return 'resume:queued'
  const turn = openTurn ? lastStart.data.turn : lastEnd.data.turn
  // 被宿主打断的回合不认任何结案凭据:可能杀在工具中途,标记与交付都不能证明过程完整
  const interruptedLike = openTurn || reason.kind === 'interrupted' || isHostCancel(reason)
  // 与实时路径同一判定:只认末行标记
  const verdict = turn === undefined ? undefined : closureVerdict(events, turn)
  if (!interruptedLike && verdict?.closed === true && reason.kind === 'completed' && declared === undefined) return 'skip:已结案'
  if (!interruptedLike && turn !== undefined && declaredClosure(events, turn) && declared === undefined) return 'skip:已结案'
  if (openTurn) return 'resume:interrupted'
  if (declared !== undefined) return 'resume:interrupted'

  switch (reason.kind) {
    case 'completed': {
      if (tailAssistantText(events, lastEnd.data.turn).trim() !== '') return 'skip:有可见回答'
      return config.resumeSilentTurns ? 'resume:silent' : 'skip:无可见输出'
    }
    case 'error':
      return 'resume:error'
    case 'interrupted':
      return 'resume:interrupted'
    case 'max-tokens':
      return 'resume:max-tokens'
    case 'aborted':
      return 'resume:interrupted'
    // 宿主 pre-step 被拒(维护闸门、目标预约竞争)把回合记成 blocked:拒绝发生在步边界,
    // 不是模型声明受阻;归档会话在物化前已被排除,归档闸门的拒绝不会走到这里
    case 'blocked':
      return 'resume:interrupted'
    default:
      return 'skip:无需恢复'
  }
}

/**
 * 尾巴是否是正常收尾(不是被中断)。
 *
 * 目标恢复只看这种尾巴:被中断的回合可能停在工具中途,交目标驱动等于替它假装交接
 * 完成了;那种情况走普通的恢复重试。
 */
export function endsCompleted(events) {
  const boundary = events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  return boundary?.type === 'turn/end' && boundary.data?.reason?.kind === 'completed'
}

/**
 * 冷启动判定的恢复理由;undefined 表示这个会话不归本插件恢复。
 *
 * 有目标的会话不看结案标记:目标还要做、这一轮没有走完(或正常收尾后没人接),
 * 就标 `resume:goal`,由下面统一走"交回目标驱动";人点停止、父 agent 释放或
 * 人已暂停目标才不恢复。完成与阻塞都是长期任务中的一个状态,重启后仍要交回。
 *
 * 没有目标的会话沿用尾态口径(结案、空回合、报错、截断的判断都在 tailVerdict)。
 */
export function coldResumeReason(events, verdict, view, config) {
  if (view === undefined || view.revision === undefined) return verdict.startsWith('resume') ? verdict : undefined
  const boundary = events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  if (!goalResumable(view, config)) return undefined
  if (boundary === undefined) return verdict.startsWith('resume') ? verdict : undefined
  // 人手动打断是人的决定:目标是长期任务,这一档先不接
  if (boundary?.type === 'turn/end' && boundary.data?.reason?.kind === 'aborted' &&
    !isHostCancel(boundary.data.reason)) return undefined
  // 时间窗口与是否有目标无关:超过窗口没有动静就不算还要接
  if (verdict === 'skip:超出时间窗口') return undefined
  const interrupted = interruptedBoundary(boundary)
  // 目标还在时,正常收尾本身不代表任务已结束;结案、可见回答与空回合都交回 driver
  if (interrupted === undefined) {
    return verdict === 'skip:已结案' || verdict === 'skip:有可见回答' ||
      verdict === 'skip:无可见输出' || verdict === 'resume:silent'
      ? `${GOAL_VERDICT_PREFIX}handoff` : undefined
  }
  return `${GOAL_VERDICT_PREFIX}${interrupted}`
}

/**
 * 目标续跑的切面标记:恢复文案要落在"这不等于结案"的切面上。
 *
 * 标记按同一尾态时间落盘,不改原日志的判定口径。
 */
function goalBoundary(events) {
  const tail = events.at(-1)
  const ended = events.findLast((event) => event.type === 'turn/start' || event.type === 'turn/end')
  return {
    seq: (tail?.seq ?? -1) + 1,
    time: tail?.time ?? 0,
    type: 'turn/end',
    data: { turn: ended?.data?.turn, reason: { kind: 'interrupted' }, declared: 'goal-resume' },
  }
}

/**
 * 折叠目标事件,给出冷读阶段的目标视图。
 *
 * 冷扫只拿持久层快照,没有 live agent 可问 `goals.get(agent)`,所以从事件流折叠:
 * 最后一次 `goal/change` 带 `goal` 就是当前目标,`clear` 之后没有目标。
 */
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

/**
 * 恢复文案:按尾部原因取对应说法。
 *
 * 冷启动扫描与实时路径分开配置:进程重启后说"dsh 已重启"是唯一能解释现状的信息,
 * 实时中断则沿用中断文案。截断 / 空回合 / 结案提醒各有专项文案,不并入重启文案。
 * 队列判定在 resume:queued 时不取这里的文案:见 queueWake。
 */
export function resumeText(config, verdict) {
  const reason = verdict.slice('resume:'.length)
  if (reason === 'queued') return QUEUED_RESUME_TEXT
  // 目标口径回落的普通恢复:按尾态语义取文案,不落重启文案
  // (目标接回失败只说明 driver 没接下,会话并没有重启)
  if (reason.startsWith('goal:')) {
    return reason === 'goal:handoff'
      ? fillTemplate(config.closureText, {})
      : fillTemplate(config.continueTextInterrupted, {})
  }
  const template =
    reason === 'max-tokens'
      ? config.continueTextMaxTokens
      : reason === 'silent'
        ? config.continueTextSilent
        : reason === 'closure'
          ? config.closureText
          : config.restartText
  return fillTemplate(template, {})
}

/**
 * 队列与尾态的取舍:整批执行与投递前复核共用同一口径。
 *
 * content 有值表示队列里还有别人的输入,本次只插一句空唤醒——它排在这批最前面,
 * 若带「继续」模型会先补上一轮,把人真正排着队的指令挤到后面;content 缺省表示
 * 该按尾态补真正的恢复文案(重启、中断、截断各取各的),插队投递。
 */
export function queueWake(verdict, inbox) {
  // 目标口径改写的判定同样让位于真人排队输入:有人要跑时只缺一次唤醒,
  // 队列清空后才按相位把目标交回 driver
  const wake = inbox.content > 0 &&
    (verdict === 'resume:queued' || verdict.startsWith(GOAL_VERDICT_PREFIX))
  return wake
    ? { verdict, content: inbox.content, queued: true }
    : { verdict, queued: verdict === 'resume:queued' }
}

/** 跳过判定的现场事实:日志是唯一可观测面,靠它区分"结案""有回答"与"窗口外"。 */
function skipFacts(events, config) {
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

/** 会话持久层的落盘目录名,与宿主存储布局一致。 */
const SESSIONS_DIR = 'sessions'

/** 产物规范名:session.v<代际>.jsonl[.zstd],迁移中间产物与临时文件不匹配。 */
const SESSION_GENERATION = /^session(?:\.v(\d+))?\.jsonl(?:\.[a-z0-9]+)?$/

/** 会话产物路径:目录内按代际取最高的一份,避免升级后旧代际文件的旧 mtime 掩盖新写入。 */
function findArtifact(sessionDir) {
  let names
  try {
    names = readdirSync(sessionDir)
  } catch {
    return undefined
  }
  let best
  let bestGeneration = -1
  for (const name of names) {
    const match = SESSION_GENERATION.exec(name)
    if (match === null) continue
    const generation = Number(match[1] ?? 0)
    if (generation <= bestGeneration) continue
    best = name
    bestGeneration = generation
  }
  return best === undefined ? undefined : join(sessionDir, best)
}

/**
 * 直接扫会话目录取最近改动过的会话。
 *
 * 宿主的 `persistence.list()` 要为上千个会话逐个解析快照,固定开销接近十秒,
 * 而筛选只需要 id 与修改时间。目录扫描是百毫秒级,命中后再向持久层要头部。
 * 目录缺失(换后端或尚未落盘)时返回 undefined,由调用方走服务接口。
 * 工作区目录不可读会让快照不完整,此时 partial 为真,调用方不得据此认定"没有待恢复会话"。
 * 单个产物缺失不算:非 zstd 后端、旧代际与删除竞态都会表现为缺失,是常态而非读取失败。
 */
export function listFreshByDirectory(config, nowTime, persistence) {
  if (persistence !== undefined && typeof persistence.stat !== 'function') return undefined
  const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), SESSIONS_DIR)
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    // 根目录不存在等于"一个会话都没有",这是权威空快照而不是读取失败:
    // 新装或被清空时若回退持久层重试,会每秒重扫到新鲜窗口耗尽
    if (error?.code === 'ENOENT') return { items: [], partial: false }
    return undefined
  }
  const cutoff = nowTime - config.freshMs
  const fresh = []
  let partial = false
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let entries
    try {
      entries = readdirSync(join(root, workspace.name), { withFileTypes: true })
    } catch {
      partial = true
      continue
    }
    for (const entry of entries) {
      // 宿主会话 id 不保证 session- 前缀(import-*、裸 UUID 也合法),以产物形状判定
      if (!entry.isDirectory()) continue
      const path = findArtifact(join(root, workspace.name, entry.name))
      if (path === undefined) continue
      let stat
      try {
        stat = statSync(path)
      } catch {
        continue
      }
      if (stat.mtimeMs < cutoff) continue
      fresh.push({ id: entry.name, path, mtimeMs: stat.mtimeMs })
    }
  }
  return { items: fresh, partial }
}

/**
 * 使用调用方给出的候选序列。
 *
 * 判定需要全量会话而非只有近期改动的几个:重启后目标会话可能早已静默,
 * 只要目标还在,就仍该恢复。目录快照里缺头部时直接问持久层。
 */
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

/**
 * 目录里的段名取回会话 id。
 *
 * 宿主按 id 编码目录段:标题切换、fork、子会话产生的裸 UUID 目录就是 id 本身,
 * 而 `session-*` 在这类会话上的 id 可能是 `session-` 前缀加同一个 UUID。目录名
 * 与 id 不等价,所以先按目录名问一次,取不到再补一次 `session-` 前缀——猜错只会
 * 多读一次头部,猜对才不会整段漏判。
 */
async function resolveCandidateId(persistence, directoryName) {
  try {
    const snapshot = await persistence.stat?.(directoryName)
    // 头部没上报 id 或上报的就是目录名:目录名即 id
    if (snapshot?.header !== undefined && (snapshot.header.id === undefined || snapshot.header.id === directoryName)) {
      return { id: directoryName, snapshot }
    }
    const guessed = `session-${directoryName}`
    // 目录名取不到头部:按 `session-` 前缀再问一次,这是唯一的不等价形态
    const retried = await persistence.stat?.(guessed)
    if (retried?.header?.id === guessed) return { id: guessed, snapshot: retried }
    return undefined
  } catch (error) {
    // 读失败与"猜错 id"必须分开:服务没就绪时不能把候选静默丢掉
    return isMissingSession(error) ? undefined : { failed: true }
  }
}

/** 持久层对不存在 id 的拒绝:与"服务没就绪"是两回事。 */
function isMissingSession(error) {
  return error?.code === 'ENOENT' || error?.name === 'SessionNotFoundError' ||
    /not found|no such session/i.test(error instanceof Error ? error.message : '')
}

/**
 * 按文件修改时间筛出候选会话。
 *
 * 存储里可能有上千个会话,逐个解码全量事件是分钟级开销;真正需要恢复的只有
 * 最近 freshMs 内被写过的那几个。优先走目录扫描,失败时回落到持久层快照。
 */
async function listFreshSessions(ctx, config, nowTime, scanDirectory = listFreshByDirectory) {
  const persistence = ctx.get('sessionPersistence')
  const byDirectory = scanDirectory(config, nowTime, persistence)
  // 没有持久层服务就拿不到 header,无法区分子会话;此时应走全量回退而不是盲恢复
  if (byDirectory !== undefined && persistence === undefined) return undefined
  if (byDirectory !== undefined) {
    trace(`目录扫出 ${byDirectory.items.length} 个近期会话`)
    // 头部里带着 preset 与父子身份,只有命中的少数会话才需要问持久层
    let statFailed = false
    const fresh = []
    for (const item of byDirectory.items) {
      const resolved = await resolveCandidateId(persistence, item.id)
      // 服务读失败不等于该会话不存在:整批当快照不完整处理,不能据此收工
      if (resolved?.failed === true) {
        statFailed = true
        trace(`读取会话头失败 ${item.id}`)
        continue
      }
      const header = resolved?.snapshot?.header
      // 没有头部就无法判定是不是子会话,跳过而不是按主会话恢复
      if (header === undefined) continue
      if (isDerivedSessionHeader(header)) continue
      fresh.push({
        id: resolved.id,
        presetId: header?.agentPreset,
        mtimeMs: item.mtimeMs,
        eventCount: resolved.snapshot?.eventCount ?? 0,
      })
    }
    // 先小后大:大日志解压代价高,先让小的快速出结果,再处理残留的大会话
    fresh.sort((left, right) => left.eventCount - right.eventCount || right.mtimeMs - left.mtimeMs)
    // 有读失败时快照不完整:既不能宣称"没有待恢复会话",也不能退回持久层重列
    return { items: fresh, source: byDirectory.partial || statFailed ? 'partial' : 'directory' }
  }

  if (persistence === undefined || typeof persistence.list !== 'function') return undefined
  const snapshots = await persistence.list()
  if (!Array.isArray(snapshots)) return undefined
  trace(`持久层快照 ${snapshots.length} 个`)
  const cutoff = nowTime - config.freshMs
  const fresh = []
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (header === undefined || typeof header.id !== 'string' || header.id === '') continue
    if (isDerivedSessionHeader(header)) continue
    const path = snapshot?.location?.path
    if (typeof path !== 'string' || path === '') continue
    let mtimeMs
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      continue
    }
    if (mtimeMs < cutoff) continue
    fresh.push({ id: header.id, presetId: header.agentPreset, mtimeMs, eventCount: snapshot.eventCount ?? 0 })
  }
  fresh.sort((left, right) => left.eventCount - right.eventCount || right.mtimeMs - left.mtimeMs)
  return { items: fresh, source: 'persistence' }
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
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return ARCHIVES.unavailable()
  let ids
  try {
    ids = registry.archivedSessionIds
  } catch {
    // 注册表初始化中的 getter 会抛:与"字段还没挂上"同属未就绪
    return ARCHIVES.pending('归档集合未就绪')
  }
  // 未就绪时不能把缺失字段当空集:空集会被误读成"没有归档会话"
  if (ids === null || typeof ids?.[Symbol.iterator] !== 'function') return ARCHIVES.pending('归档集合未就绪')
  return ARCHIVES.ready(new Set(ids))
}

/** 提交前这一道闸门只判归属:未装载即空集,未就绪交给调用点的状态判定提前拦下。 */
function isSessionArchived(ctx, sessionId) {
  return readArchivedSessionIds(ctx).ids.has(sessionId)
}

/**
 * 目标相位门:active 一律零干预,paused + 关闭接回按人工决定停手。
 *
 * 返回 true 时所有恢复入口(普通消息、目标接回、队列唤醒)都必须放行到下一会话;
 * 返回 false 时按相位接回目标——blocked / paused(开接回)重新武装,complete 原子重建。
 * ctx 没有 goals 服务时按无目标处理,交给普通恢复口径。
 */
function phaseGate(ctx, agent, config) {
  let view
  try {
    view = ctx.get('goals')?.get(agent)
  } catch {
    return false
  }
  if (goalOwnsRecovery(view)) return true
  if (view?.phase === 'paused' && config.resumePausedGoals === false) return true
  return false
}

/** 按当前 live 视图接回目标:仅 phaseGate 放行的相位会走到这里。 */
function rearmFromLive(ctx, agent, config) {
  let view
  try {
    view = ctx.get('goals')?.get(agent)
  } catch {
    return false
  }
  if (view === undefined) return false
  return rearmGoal(ctx, agent, config, view)
}

/** 冷扫投递的消息:队列里还有别人的输入时只带一句空唤醒,其余按尾态取文案;来源分开以便下一代认得。 */
function resumeMessage(createUserMessage, config, verdict, inbox) {
  const waking = queueWake(verdict, inbox).content !== undefined
  return createUserMessage({
    content: [{ type: 'text', text: waking ? QUEUE_WAKE_TEXT : resumeText(config, verdict) }],
    source: { kind: waking ? WAKE_SOURCE : RESUME_SOURCE },
  })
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
  canDiscover = () => true,
  isRealtimeRecovering = () => false,
  recoverFromScan,
  /** 指定候选会话:不按修改时间筛,用于测试与按会话定位的重判。 */
  teams = undefined,
}) {
  const result = { listed: 0, scanned: 0, resumed: 0, complete: true, source: undefined, settled: false }
  const deadline = Date.now() + budgetMs
  const diagnostic = (level, message) => {
    try { ctx.logger?.[level]?.(message) } catch {}
  }
  // 卸载/重建后旧代扫描必须立刻失效:每次 await 之后都重新确认,不能把消息补进新代运行期
  const active = () => signal?.aborted !== true && (isActive === undefined || isActive())
  const stop = () => {
    result.complete = false
    result.cancelled = true
    return result
  }
  function submitText(sessionId, agent, cursor, events, message, queued, strict = true) {
    const submit = () => {
      // 提交前最后一道归档闸门:拿不到权威集合照样投递,服务缺席时集合恒空
      if (!active() || isSessionArchived(ctx, sessionId)) return false
      // 实际发送前复核:身份与空闲是硬前置;边界只在可证时参与比对
      if (ctx.agents.get(sessionId) !== agent || isDriving(agent)) {
        throw new Error('提交前会话切面已变化或仍在执行')
      }
      if (strict && Number.isSafeInteger(cursor) && Number.isSafeInteger(agent.session?.seq) &&
          agent.session.seq - 1 !== cursor) {
        throw new Error('提交前会话切面已变化或仍在执行')
      }
      if (!active()) return false
      // 队列投递统一走 submitRecovery:先清本插件残留唤醒,再按队头决定插队或追加
      return submitRecovery(agent, message, queued, (reason) =>
        diagnostic('warn', `[keep-working] ${sessionId}: ${reason}`)) === 'submitted'
    }
    // 引擎裁决原样上交:'submitted' 已投;'pending' 引擎已登记重试(journal 接管);false 未接管
    if (recoverFromScan !== undefined) return recoverFromScan?.(sessionId, events, message.id, submit) ?? false
    return submit() ? 'submitted' : false
  }
  // 投递旧代在 resume 在途时物化出的 agent;retry 表示失败,调用方保留待重排,
  // handoff 表示旧 agent 已不可用,交回本代冷启动判定投给当前 live agent
  const tried = new Set()
  const clearPending = (sessionId, item) => {
    if (pendingTakeovers?.get(sessionId) === item) pendingTakeovers.delete(sessionId)
  }
  const deliverPending = async (sessionId, pending) => {
    if (pendingTakeovers?.get(sessionId) !== pending) return 'drop'
    if (tried.has(pending)) return 'retry'
    tried.add(pending)
    const expired = () => now() - pending.at > config.freshMs
    if (expired()) return 'handoff'
    if (isRealtimeRecovering(sessionId)) return 'drop'
    if (ctx.agents.get(sessionId) !== pending.agent) {
      trace(`接管恢复跳过 ${sessionId}: agent 已不在`)
      return 'handoff'
    }
    // 已有回合在跑说明存在驱动方,让给它;保留待接管项等下一轮再判
    if (isDriving(pending.agent)) return 'retry'
    // 旧代裁决可能早已过期(设置重建/HMR 至少跨数秒):投递前重放尾态。
    // 条目寿命由 `at` 与扫描窗口判定,重放只回答"尾态是否已变",不再按事件时间筛窗。
    let inbox
    let verdict
    let observedCursor
    let observedEvents
    try {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none', signal })
      try {
        const events = observation?.events
        if (!Array.isArray(events)) {
          trace(`接管恢复跳过 ${sessionId}: 观察面不可用`)
          return 'retry'
        }
        observedEvents = events
        observedCursor = observation.cursor ?? events.at(-1)?.seq ?? -1
        inbox = tailInbox(events)
        verdict = tailVerdict(events, now(), config, inbox, false)
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    } catch (error) {
      trace(`接管恢复复核失败 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return 'retry'
    }
    if (expired()) return 'handoff'
    if (isRealtimeRecovering(sessionId, observedEvents)) return 'drop'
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
      return 'retry'
    }
    if (archivesNow.ids.has(sessionId)) {
      trace(`接管恢复跳过 ${sessionId}: 已归档`)
      return 'drop'
    }
    if (!verdict.startsWith('resume')) {
      trace(`接管恢复跳过 ${sessionId}: 尾态已变(${verdict})`)
      return 'drop'
    }
    // goal 驱动方已在位(active):一票否决所有恢复,包括排队的输入
    if (phaseGate(ctx, agent, config)) {
      trace(`接管恢复跳过 ${sessionId}: goal 驱动方在位`)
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
      // 队列无人输入先交回 goal driver;交不回(无目标/接回失败)按普通恢复补消息
      if (inbox.count === 0 && rearmFromLive(ctx, agent, config)) {
        result.resumed += 1
        trace(`新代接管恢复(goal) ${sessionId}`)
        return 'delivered'
      }
      const message = resumeMessage(createUserMessage, config, verdict, inbox)
      messageId = message.id
      const outcome = submitText(sessionId, agent, observedCursor, observedEvents, message, inbox.count > 0, false)
      if (outcome !== 'submitted') {
        if (outcome === 'pending') {
          trace(`接管恢复改由引擎重试 ${sessionId}(${outcome})`)
          return 'drop'
        }
        trace(`接管恢复未接管,保留重排 ${sessionId}(${outcome})`)
        if (pendingTakeovers !== undefined) pendingTakeovers.set(sessionId, pending)
        result.complete = false
        return 'retry'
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
  if (!config.scanOnBoot || config.paused) return { ...result, settled: true }
  if (!active()) return stop()
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    // 宿主没有会话查询面时重启恢复整体不可用,同样是终态
    trace('sessionQuery 缺失,放弃')
    return { ...result, settled: true }
  }
  // 归档集合决定哪些会话不该被拉起。恢复是写操作,误恢复已归档会话会真的
  // 消耗额度,所以这里的方向与只读场景相反:集合未就绪就不恢复;服务根本没装载
  // 时归档面不存在,按空集继续,否则这类 profile 的重启恢复永远是个死开关。
  // 注册表是异步加载的,先等它就绪,避免每轮重试都白做一遍候选筛选。
  const archives = readArchivedSessionIds(ctx)
  if (archives.kind === 'pending') {
    trace(`归档集合未就绪,本轮不恢复: ${archives.reason}`)
    result.complete = false
    return result
  }
  trace(archives.kind === 'unavailable' ? '工作区服务未装载,归档面按空集处理' : `已归档 ${archives.ids.size} 个`)
  const archived = archives.ids
  // 上一代 resume 在途时被换代打断:物化出的 agent 已属宿主,交新代完成投递。
  // 必须先复核归档集合,已归档会话不得因待接管项被重新拉起。
  if (pendingTakeovers !== undefined && pendingTakeovers.size > 0) {
    for (const [sessionId, pending] of [...pendingTakeovers]) {
      if (!active()) return stop()
      if (result.resumed >= config.scanLimit || Date.now() >= deadline) {
        result.complete = false
        return result
      }
      if (archived.has(sessionId)) {
        clearPending(sessionId, pending)
        trace(`接管恢复跳过 ${sessionId}: 已归档`)
        continue
      }
      const outcome = await deliverPending(sessionId, pending)
      // 复核与投递都是 await:卸载/换代后不得再继续消费本次结果
      if (!active()) return stop()
      if (outcome !== 'retry') clearPending(sessionId, pending)
      // 已投递或被判为人的决定的会话在同一轮里不得再走判定:投递后它是空闲 live agent,会再补一条。
      // handoff 相反:旧 agent 已不可用,必须交回本轮冷启动判定投给当前 live agent。
      if (outcome === 'delivered' || outcome === 'drop') seen.add(sessionId)
    }
  }
  const listed = teams !== undefined
    ? await listGivenSessions(ctx, teams)
    : await listFreshSessions(ctx, config, now(), scanDirectory)
  if (!active()) return stop()
  const candidates = listed?.items ?? (await listAllSessions(ctx))
  if (!active()) return stop()
  if (candidates === undefined) {
    // 服务尚未就绪时没有候选可判,但在途物化落地后仍要有人补投
    if (inFlightResumes !== undefined && inFlightResumes.size > 0) result.complete = false
    return result
  }
  // 候选来源决定空列表的含义:只有目录扫描能证明"近期没有会话被写过",
  // 持久层与全量回退的空列表都可能只是服务尚未就绪
  result.source = listed?.source ?? 'query'
  result.listed = candidates.length
  // 快照不完整时扫到的只是子集,漏掉的部分无从得知
  if (result.source === 'partial') result.complete = false
  trace(
    listed === undefined
      ? `列出 ${candidates.length} 个存储会话(全量回退)`
      : `按修改时间筛出 ${candidates.length} 个候选会话(${result.source})`,
  )

  for (const candidate of candidates) {
    if (!active()) return stop()
    if (result.resumed >= config.scanLimit) {
      // 还有候选没处理,不能宣称本轮扫完
      result.complete = false
      break
    }
    // 存储量可能上千,逐个解码全量事件代价高;超出本轮预算就收手,下轮接着扫
    if (!canDiscover() || Date.now() >= deadline) {
      result.complete = false
      break
    }
    const sessionId = candidate.id
    if (isRealtimeRecovering(sessionId)) continue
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
      if (outcome !== 'retry') clearPending(sessionId, pending)
      // handoff 交回下面的冷启动判定,其余结果本轮到此为止
      if (outcome === 'delivered' || outcome === 'drop') seen.add(sessionId)
      if (outcome !== 'handoff') continue
    }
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
      result.complete = false
      continue
    }
    seen.add(sessionId)
    // 只有真正裁决完(跳过或恢复成功)才保留去重登记;中止/异常路径由 finally 撤销
    let adjudicated = false

    let observation
    let recoverableEvents
    let messageId
    let observedCursor
    try {
      observation = await query.observeSession(sessionId, { projectionMode: 'none', signal })
      if (!active()) return stop()
      let events = observation?.events
      if (!Array.isArray(events)) {
        result.complete = false
        continue
      }
      if (events.length === 0 || isDerivedSessionHeader(observation.header)) {
        adjudicated = true
        continue
      }
      result.scanned += 1
      let inbox = tailInbox(events)
      const goalView = goalViewOf(events)
      let verdict = tailVerdict(events, now(), config, inbox)
      trace(`会话 ${sessionId} 事件 ${events.length} 判定 ${verdict}${verdict.startsWith('skip') ? `(${skipFacts(events, config)})` : ''}`)
      // 有目标的会话不看结案标记:目标还要做,这一轮又是何因结束,决定它归不归恢复
      const resumed = coldResumeReason(events, verdict, goalView, config)
      if (resumed !== undefined && resumed !== verdict) {
        trace(`会话 ${sessionId} 按目标口径改为 ${resumed}`)
        verdict = resumed
        events = [...events, goalBoundary(events)]
      }
      if (!verdict.startsWith('resume')) {
        adjudicated = true
        continue
      }
      recoverableEvents = events
      // 归档集合只在轮次开头快照过;observeSession 可能很慢,物化前必须复核权威集合
      const archivesNow = readArchivedSessionIds(ctx)
      if (archivesNow.kind === 'pending') {
        trace(`归档集合复核失败,跳过 ${sessionId}: ${archivesNow.reason}`)
        adjudicated = recoverFromScan?.(sessionId, recoverableEvents)
        if (!adjudicated) result.complete = false
        continue
      }
      if (!active()) return stop()
      if (archivesNow.ids.has(sessionId)) {
        trace(`会话 ${sessionId} 已归档,跳过恢复`)
        adjudicated = true
        continue
      }
      if (isRealtimeRecovering(sessionId, recoverableEvents)) {
        adjudicated = true
        continue
      }
      const materialized = await materialize(ctx, sessionId, candidate.presetId, inFlightResumes,
        () => active() && !isRealtimeRecovering(sessionId, recoverableEvents) && !isSessionArchived(ctx, sessionId))
      if (!active()) {
        // resume 在途时换代: agent 已经物化,交新代投递消息;新代据此重新接管该会话
        if (materialized.agent !== undefined && !materialized.reused && takeover?.({
          sessionId,
          agent: materialized.agent,
          inbox,
          verdict,
        }) === true) {
          trace(`会话 ${sessionId} 物化后换代,交新代投递`)
        }
        return stop()
      }
      if (materialized.skipped) {
        adjudicated = true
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
        if (outcome !== 'retry') clearPending(sessionId, handedOff)
        if (outcome !== 'handoff') {
          adjudicated = outcome !== 'retry'
          continue
        }
      }
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) throw new Error('物化失败: 未得到 live agent')
      let observedCursor = observation.cursor ?? events.at(-1)?.seq
      // 边界不可证(无 seq/cursor)时不拿 undefined 当漂移:比对只在两边都可证时才有意义
      if (Number.isSafeInteger(observedCursor) && Number.isInteger(agent.session?.seq) && agent.session.seq - 1 !== observedCursor) {
        const latest = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        try {
          if (!active()) return stop()
          const latestEvents = latest?.events
          if (!Array.isArray(latestEvents)) throw new Error('物化后观察面不可用')
          const latestCursor = latest.cursor ?? latestEvents.at(-1)?.seq
          if (ctx.agents.get(sessionId) !== agent || agent.session.seq - 1 !== latestCursor) {
            throw new Error('物化后会话仍在变化')
          }
          recoverableEvents = latestEvents
          observedCursor = latestCursor
          inbox = tailInbox(latestEvents)
          verdict = tailVerdict(latestEvents, now(), config, inbox, false)
        } finally {
          latest?.[Symbol.dispose]?.()
        }
      }
      if (!verdict.startsWith('resume') || isRealtimeRecovering(sessionId, recoverableEvents) || isSessionArchived(ctx, sessionId)) {
        adjudicated = true
        continue
      }
      // goal 驱动方已在位(active):一票否决所有恢复,包括排队的输入
      if (phaseGate(ctx, agent, config)) {
        trace(`会话 ${sessionId} goal 驱动方在位,跳过恢复`)
        adjudicated = true
        continue
      }
      // 判定期间会话被客户端打开或被别的驱动方接管:正在跑回合则让路;
      // 空闲的 live agent 与刚物化出来的没有区别,照样要判定后补消息
      if (isDriving(agent)) {
        trace(`会话 ${sessionId} 正在跑回合,跳过恢复`)
        adjudicated = true
        continue
      }
      // 有边界时先落提交前置序号,missing 时为 undefined;无边界受控提交不再拿 cursor 当前置
      if (observedCursor === undefined) observedCursor = events.at(-1)?.seq
      if (isSessionArchived(ctx, sessionId)) {
        adjudicated = true
        continue
      }
      if (inbox.count === 0 && rearmFromLive(ctx, agent, config)) {
        result.resumed += 1
        adjudicated = true
        trace(`已交回 goal 驱动 ${sessionId}`)
        diagnostic('info', `[keep-working] 重启恢复 (goal) ${sessionId}`)
        continue
      }
      const message = resumeMessage(createUserMessage, config, verdict, inbox)
      if (!active()) return stop()
      messageId = message.id
      // 已有输入保持原位；提交前记录消息 ID，异常时用同一条记录复核。
      try {
        const bounded = Number.isSafeInteger(observedCursor)
        const outcome = submitText(sessionId, agent, bounded ? observedCursor : undefined, recoverableEvents, message, inbox.count > 0, bounded)
        if (outcome === 'pending') {
          // journal 已接管重试:裁决权归引擎,本轮按已裁决收口
          adjudicated = true
          continue
        }
        if (outcome === false) {
          // 引擎未接管:agent 已 live,后续轮次不会再走物化分支,必须放回待重排
          pendingTakeovers?.set(sessionId, { sessionId, agent, inbox, verdict, at: Date.now() })
          result.complete = false
          continue
        }
      } catch (error) {
        // agent 已 live,后续轮次不会再走物化分支;把本次未完成的投递留待重排
        if (recoverFromScan?.(sessionId, recoverableEvents, messageId) !== 'pending') {
          pendingTakeovers?.set(sessionId, { sessionId, agent, inbox, verdict, at: Date.now() })
          throw error
        }
        adjudicated = true
        continue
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
      adjudicated = recoverableEvents !== undefined && recoverFromScan?.(sessionId, recoverableEvents, messageId) === 'pending'
      if (!adjudicated) result.complete = false
    } finally {
      // 中止或异常后撤销本会话的本代登记,下一轮/新代必须还能重新接管
      if (!adjudicated) seen.delete(sessionId)
      observation?.[Symbol.dispose]?.()
      // 长扫描逐批让出事件循环,否则宿主在冷启动窗口内无法响应其它请求
      if (result.scanned > 0 && result.scanned % SCAN_YIELD_BATCH === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
  }
  // 旧代在本轮列表等待期间落下的交接若还没投递,必须重试而不是收工
  if (pendingTakeovers !== undefined && pendingTakeovers.size > 0) result.complete = false
  // 前代在途 resume 落地时 agent 已属于宿主,只有本代接手那次物化才能把消息补上
  if (inFlightResumes !== undefined && inFlightResumes.size > 0) result.complete = false
  return result
}
