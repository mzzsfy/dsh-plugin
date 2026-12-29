// 采集器:session/event 实时折叠与持久化日志回扫,产出 {time,...} 采集样本交
// store.record 落三粒度。事件判定表、(session,turn,step) 首样本生效、归因链
// message.source > 观测路由 > requestContext 懒播种,均与原插件同构;单次
// 事件 pass 内的去重由 per-session fold 保证,跨 boot/回扫的不重复由持久
// 游标(liveFirstSeq 分区 + backfilledSessions)保证。采集是观测性的:一切
// store 失败计入 recordFailures,绝不成为逃逸拒绝。

import { createArchiveReader } from './archive-reader.js'
import { isDerivedSessionHeader } from './session-kind.js'
import { normalizeSessionId } from './session-id.js'
import { WORKSPACE_UNKNOWN, SUBAGENT_INDEX_VERSION } from './store.js'
import {
  isSyntheticWorkspaceId,
  syntheticWorkspaceId,
  syntheticWorkspacePath,
  syntheticWorkspaceTitle,
  workspacePathKey,
} from './workspace-id.js'

export {
  isSyntheticWorkspaceId,
  syntheticWorkspaceId,
  syntheticWorkspacePath,
  syntheticWorkspaceTitle,
  workspacePathKey,
}

const UNKNOWN_SESSION_ID = '(unknown-session)'
// indexSessions 目标集:只补子会话列时先按宿主派生标记收窄,免读主会话日志
const SUBAGENT_INDEX_ONLY = 'subagent'

// 路径归属:先精确命中;未命中时取最长的已注册父目录,避免 /repo 吞掉
// /repo-other,也避免外层工作区抢走嵌套工作区。路径键已统一分隔符与大小写。
export function workspaceIdForPath(cwd, byPath) {
  const key = workspacePathKey(cwd)
  if (key === '') return undefined
  let matched
  let matchedLength = -1
  for (const [base, workspaceId] of byPath ?? []) {
    if (base === '' || base.length <= matchedLength) continue
    if (key === base || key.startsWith(`${base}/`)) {
      matched = workspaceId
      matchedLength = base.length
    }
  }
  return matched
}

// 工作区归属:优先用会话自身的注册结果;宿主不再枚举的旧档/孤儿会话虽不在
// sessionIds 里,header.cwd 仍能命中已注册工作区本身或其父目录,按路径兜底。
// 仍未命中的主会话按目录生成只读统计分组,派生会话不能单独建组,继续沿
// parentSession 回溯,覆盖子 agent 注册缓存尚未收录的首批用量。
export function workspaceIdForSession(sessionId, { bySession, headerOf, byPath } = {}) {
  const visited = new Set()
  let current = sessionId
  while (typeof current === 'string' && current !== '' && !visited.has(current)) {
    visited.add(current)
    const direct = bySession?.get?.(current)
    if (direct !== undefined) return direct
    const header = headerOf?.(current)
    const byCwd = workspaceIdForPath(header?.cwd, byPath)
    if (byCwd !== undefined) return byCwd
    if (!isDerivedSessionHeader(header)) return syntheticWorkspaceId(header?.cwd) ?? WORKSPACE_UNKNOWN
    if (header.parentSession === undefined) break
    current = normalizeSessionId(header.parentSession)
  }
  return WORKSPACE_UNKNOWN
}

const SEQ_UNKNOWN = -1
// 并发只影响同时堆积的同步块数(宿主解码不并行):旧让出判据下 8 路 p95 1094ms,
// 8ms 切片 + 并发 3 为 232~325ms;
// 2 路单次复测吞吐持平、p95 单样本与 3 路同处噪声带,不作延迟结论,故取 3
export const DEFAULT_BACKFILL_CONCURRENCY = 3
const MARK_BATCH = 32
const SCAN_LOG_MAX_ENTRIES = 200
// 单条日志 detail 上限:flush 底层行错误拼接的截断保护
const LOG_DETAIL_MAX_CHARS = 500

// 让出事件循环:回扫是同步解析 + zstd 解压,不主动让步就一直占满主线程
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))

// 会话首个事件的时间:无用量样本的会话靠它决定落哪一天的会话索引行
function firstEventTime(events) {
  for (const event of events ?? []) {
    const time = Number(event?.time)
    if (Number.isFinite(time) && time > 0) return time
  }
  return undefined
}

// 单片时长上限:按事件数记账在密集日志上一片可达百毫秒,乘并发数就是请求要等的
// 时间;按时间记账只约束折叠循环的单片。尾部(偶发 1s 级)在切片之外——宿主整档
// 解码与 major GC 不可切分,片长调它不动,故不追求更小
const SCAN_YIELD_SLICE_MS = 8

// 就绪后仍要等宿主把启动期的会话解压做完:回扫逐会话重放历史日志,是启动期
// 最重的活,提前起会与解压抢同一个磁盘队列。宿主没有空闲信号,所以按事件循环
// 延迟实测:定时器实际触发比设定晚超过阈值,说明循环正被同步活占满
const IDLE_PROBE_INTERVAL_MS = 2 * 1000
// 定时器迟到超过这个值即视为忙碌:解压/解析是同步大块,会明显推迟定时器
const IDLE_PROBE_LAG_MS = 150
// 连续这么多次探测都空闲才起跑:偶发的空档不算,避免刚测到一秒空就开跑又撞上
const IDLE_PROBE_QUIET_ROUNDS = 3

/**
 * 等到事件循环持续空闲。
 * @param onProbe - 每轮探测回调,用于日志与测试注入。
 */
export function waitForIdle() {
  return new Promise((resolve) => {
    let quiet = 0
    const probe = () => {
      const scheduled = Date.now()
      setTimeout(() => {
        const lag = Date.now() - scheduled - IDLE_PROBE_INTERVAL_MS
        quiet = lag <= IDLE_PROBE_LAG_MS ? quiet + 1 : 0
        if (quiet >= IDLE_PROBE_QUIET_ROUNDS) {
          resolve()
          return
        }
        probe()
      }, IDLE_PROBE_INTERVAL_MS)
    }
    probe()
  })
}

// 回扫与启动关键路径争主线程:挂到宿主就绪信号之后,先让 http 监听与其余插件
// 激活完成。宿主未提供 appReady(无 launcher 的嵌入场景)退化为下一个宏任务。
// 三处横幅走 console.log:宿主 logger 的 info 在启动期不进控制台(实测),而启动
// 窗口需要能直接观测「已挂号 / 退化 / 真正开跑」,与 dsh-auto-trust-all 同惯例。
export function scheduleAfterReady(ctx, run, idleWait = waitForIdle) {
  let cancelled = false
  let started = false
  let cancel = () => {}
  let settle = () => {}
  const promise = new Promise((resolve, reject) => {
    settle = resolve
    const start = () => {
      // 重入守卫:onReady 抛错后我们可能又走了退化分支,不能让 run 起两次
      if (started) return
      started = true
      Promise.resolve().then(() => {
        // 微任务里复查:就绪触达与卸载可能落在同一段同步代码内
        if (cancelled) return resolve()
        // 就绪只说明插件装好了:宿主此时仍在解压会话、灌历史。回扫要逐会话重放
        // 日志,比迁移慢得多,抢这段时间会把启动拖成分钟级,所以等循环真空闲了再起
        return idleWait().then(() => {
          if (cancelled) return undefined
          return run()
        })
      }).then(resolve, reject)
    }
    const ready = ctx.get?.('appReady')
    if (typeof ready?.onReady !== 'function') {
      console.log('usage-dash: 宿主 appReady.onReady 不可用,启动回扫退化为下一个宏任务')
      setImmediate(start)
    } else {
      // 已 commit 的宿主(热重载)会同步回调,紧接一行就是回扫起步属预期
      console.log('usage-dash: 启动回扫挂到宿主就绪信号')
      try {
        cancel = ready.onReady(start) ?? (() => {})
      } catch (error) {
        // 宿主实现抛错时退化为宏任务:注册失败不能变成永久不回扫
        console.log(`usage-dash: 就绪回调注册失败,退化为下一个宏任务 (${error instanceof Error ? error.message : String(error)})`)
        setImmediate(start)
      }
    }
  })
  return {
    promise,
    // 只撤销尚未启动的扫描;在飞扫描由 collector.abort() 收
    cancel: () => {
      cancelled = true
      cancel()
      if (!started) settle()
    },
  }
}

// 不可读会话分类:宿主可见性/可读性边界的三代实测形态(见 README 存档兼容)
const SKIP_KINDS = { descriptor: 'descriptor', corrupt: 'corrupt', legacy: 'legacy', other: 'other' }
const SKIP_PATTERNS = [
  // 宿主新校验拒读历史档(0.1.5 descriptor v2),宿主修复后自动补扫
  [SKIP_KINDS.descriptor, /unsupported descriptor version/i],
  // 存档损坏(seq gap 等 fail-closed 拒绝),宿主 repair 后自动补扫
  [SKIP_KINDS.corrupt, /corrupt|seq gap|SessionFormatError/i],
  // 超旧格式词汇(v0 时代字段),宿主迁移链覆盖后自动补扫
  [SKIP_KINDS.legacy, /format v0|unexpected member|does not provide|not a function/i],
]

function classifySkip(detail) {
  for (const [kind, pattern] of SKIP_PATTERNS) {
    if (pattern.test(detail)) return kind
  }
  return SKIP_KINDS.other
}

// flush 失败日志文本:包装文案在前,聚合的底层行错误逐条展开,超长截断
function flushErrorText(error) {
  const head = error instanceof Error ? error.message : String(error)
  if (!(error instanceof AggregateError) || error.errors.length === 0) return head
  const detail = error.errors.map((err) => (err instanceof Error ? err.message : String(err))).join('; ')
  const text = `${head}: ${detail}`
  return text.length > LOG_DETAIL_MAX_CHARS ? `${text.slice(0, LOG_DETAIL_MAX_CHARS)}…` : text
}

function emptySkipCounts() {
  return { [SKIP_KINDS.descriptor]: 0, [SKIP_KINDS.corrupt]: 0, [SKIP_KINDS.legacy]: 0, [SKIP_KINDS.other]: 0 }
}

// 官方 dsh-llm 助手流读取器同构镜像(isTokenDelta/runFirstTokenTime/
// assistantStreamFirstTokenTime):从紧凑记录还原首个产出 token 的时刻。
// 语义由 test/stream-parity.test.mjs 锁定,改一侧必须同步 parity
function isTokenDelta(chunk) {
  if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') return chunk.text !== ''
  return chunk?.type === 'tool-call-delta' && (chunk.argumentsDelta !== '' || chunk.name !== undefined)
}

function runFirstTokenTime(run) {
  if (run.type === 'tool-call-chunks' && run.name !== undefined) return run.time0
  const fragments = run.type === 'tool-call-chunks' ? run.args : run.texts
  if (!Array.isArray(fragments)) return undefined
  let time = run.time0
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = run.dt?.[index - 1]
      // 差分短缺属存储形态损坏,按无首 token 处理,保留后续报告锁定机会
      if (typeof gap !== 'number') return undefined
      time += gap
    }
    if (fragments[index] !== '') return time
  }
  return undefined
}

// 已知 packed run 形态白名单:未知记录形态(宿主未来新字段)安全跳过,
// 采集是观测性的,绝不因流记录形态漂移而崩溃
const RUN_RECORD_TYPES = new Set(['text-chunks', 'reasoning-chunks', 'tool-call-chunks'])

export function assistantStreamFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined
  for (const record of stream) {
    const time = record?.type === 'chunk'
      ? (isTokenDelta(record.chunk) ? record.time : undefined)
      : RUN_RECORD_TYPES.has(record?.type) ? runFirstTokenTime(record) : undefined
    if (time !== undefined) return time
  }
  return undefined
}

// 官方 tokenUsage 的 usageOf 同构:assistant/message 顶层 usage 优先,
// assistant/message 与 assistant/attempt 都回落到流内最后一个 usage chunk
function lastUsageInStream(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

function usageOf(event) {
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastUsageInStream(event.data?.stream)
}

// 会话内单 pass 折叠:跟踪每个 (turn,step) 槽的最新报告,只把首次发射交 store
export class UsageFold {
  constructor() {
    this.seen = new Map()
    this.seenSources = new Map()
    // (turn,step) 模型启动时刻:仅 step/start 设定(官方口径 TTFT 含失败尝试,
    // 不随 retry-started 重置);(turn,step) 首 token 时刻:由首个产出 token
    // 的 attempt 锁定,存活于步内重试。时长均为官方 decode 口径:durationMs
    // = 汇报 - 首 token(吞吐分母),ttftMs = 首 token - 启动
    this.starts = new Map()
    this.firstTokens = new Map()
    // 已补发 timing 的键:token 先发后只补一次,重复报告不重复配对
    this.timingDone = new Set()
  }

  keyOf(event) {
    const data = event.data
    if (typeof data?.turn !== 'number' || typeof data?.step !== 'number') return null
    return `${data.turn}:${data.step}`
  }

  // 尝试值在旧模型、时段或工作区入账时，不能只把差额记在完成位置。
  foldForStore(event, modelOf, workspaceOf) {
    const key = this.keyOf(event)
    const prior = event.type === 'assistant/message' && this.seenSources.get(key) === 'assistant/attempt'
      ? this.seen.get(key) : null
    const sample = this.fold(event)
    if (!sample) return []
    const workspaceId = workspaceOf()
    if (!sample.turn) sample.model = modelOf()
    const current = this.seen.get(key)
    if (current && event.type === 'assistant/attempt' && !Object.hasOwn(current, 'workspaceId')) {
      current.model = sample.model
      current.workspaceId = workspaceId
    }
    if (!prior || prior === current || (prior.time === sample.time && prior.model === sample.model && prior.workspaceId === workspaceId)) {
      return [{ sample, workspaceId }]
    }
    const reversal = { time: prior.time, model: prior.model }
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
      reversal[field] = -prior[field]
      sample[field] = current[field]
    }
    return [{ sample: reversal, workspaceId: prior.workspaceId }, { sample, workspaceId }]
  }

  fold(event) {
    if (event.type === 'turn/end') {
      // 一个 turn 恰好结束一次,失败轮也发,无需去重键
      return {
        time: event.time,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turn: true,
      }
    }
    if (event.type === 'step/start') {
      // step/start 恰开一次模型调用;请求只由标记计数,与 token 样本双计;
      // 时长起点不随重试重置
      const key = this.keyOf(event)
      if (key !== null) this.starts.set(key, event.time)
      return {
        time: event.time,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        request: true,
      }
    }
    if (event.type === 'llm/retry-started') {
      // retry 关闭本步的替换槽:下一 attempt 的 usage 重新成为首样本;
      // 官方 tokenUsage 保留失败 attempt 已报的用量,因此只清槽不撤回样本
      const key = this.keyOf(event)
      if (key !== null) {
        this.seen.delete(key)
        this.seenSources.delete(key)
        this.timingDone.delete(key)
      }
      return {
        time: event.time,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        request: true,
      }
    }
    if (event.type === 'assistant/attempt') {
      // 首 token 锁定:仅首个产出 token 的 attempt 生效,后续 attempt 不覆盖
      const key = this.keyOf(event)
      if (key !== null && !this.firstTokens.has(key)) {
        const first = assistantStreamFirstTokenTime(event.data?.stream)
        if (typeof first === 'number') this.firstTokens.set(key, first)
      }
      const usage = usageOf(event)
      return usage ? this.replaceSample(event, usage) : null
    }
    if (event.type === 'assistant/chunk') {
      const usage = event.data?.chunk?.type === 'usage' ? event.data.chunk.usage : undefined
      return usage ? this.replaceSample(event, usage) : null
    }
    if (event.type === 'assistant/message') {
      const usage = usageOf(event)
      return usage ? this.replaceSample(event, usage) : null
    }
    return null
  }

  replaceSample(event, usage) {
    const key = this.keyOf(event)
    const first = key !== null
      ? this.firstTokens.get(key) ?? assistantStreamFirstTokenTime(event.data?.stream)
      : assistantStreamFirstTokenTime(event.data?.stream)
    // decode 配对有效性对齐官方 usageOutputTokens 守卫:输出 token 非有效数值
    // 不建配对(官方同款),首字延迟不受 usage 影响照常采集;
    // 负差值按官方 Math.max(0) 钳 0(时钟回拨计 0 延迟样本),0 时长不附配对
    // (存储侧 0 时长配对天然惰性,防 0 分母放大)
    const decodeable = typeof usage.outputTokens === 'number'
      && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
    const timing = typeof first === 'number'
      ? {
          durationMs: Math.max(0, event.time - first),
          ttftMs: key !== null && this.starts.has(key) ? Math.max(0, first - this.starts.get(key)) : undefined,
          decodeable,
        }
      : undefined
    const prev = key !== null ? this.seen.get(key) : undefined
    const sample = {
      time: event.time,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    }
    // attempt 的 usage 可能是流式部分值;后续 message 是权威完成值,
    // 同键以 message 覆盖 attempt,按差值修正已落库样本
    if (prev && event.type === 'assistant/message' && this.seenSources.get(key) === 'assistant/attempt') {
      const delta = {
        time: event.time,
        inputTokens: sample.inputTokens - prev.inputTokens,
        outputTokens: sample.outputTokens - prev.outputTokens,
        cacheReadTokens: sample.cacheReadTokens - prev.cacheReadTokens,
        cacheWriteTokens: sample.cacheWriteTokens - prev.cacheWriteTokens,
      }
      this.seen.set(key, sample)
      this.seenSources.set(key, event.type)
      return this.emitCorrection(delta, timing, usage, key)
    }
    // 首样本生效:内部无条件跟踪最新报告,但交 store 的只有首次发射;
    // 首 token 时刻不在 chunk 事件上,token 先发后由后续报告补纯 timing 增量,
    // 已补发的键不重复补(timingDone 独立集合持久跟踪,防重复报告双计);
    // 补发判定先于四桶和门:usage 全零的报告仍补 timing(token 已由首发承载)
    if (prev) {
      if (timing === undefined || this.timingDone.has(key)) return null
      this.timingDone.add(key)
      return this.emitTimingOnly(usage, timing, event.time)
    }
    // 四桶全零为噪声(不占去重键),纯缓存调用(仅缓存桶非零)仍有效。
    // retry 场景 attempt 先于 chunk 落流时,chunk 首发即带 timing,分母以
    // chunk 时刻近似官方汇报时刻(毫秒级组装间隔),主路径仍由 message 补发
    const sum = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    if (sum <= 0) return null
    if (key !== null) {
      this.seen.set(key, sample)
      this.seenSources.set(key, event.type)
    }
    return this.emitSample(sample, timing, key)
  }

  emitCorrection(delta, timing, usage, key) {
    if (timing === undefined || this.timingDone.has(key)) return delta
    this.timingDone.add(key)
    if (timing.decodeable && timing.durationMs > 0) {
      delta.decodeTokens = usage.outputTokens
      delta.durationMs = timing.durationMs
    }
    if (timing.ttftMs !== undefined) delta.ttftMs = timing.ttftMs
    return delta
  }

  emitSample(sample, timing, key) {
    if (timing === undefined) return { ...sample }
    // decode 口径聚合对:分子 decodeTokens 与分母 durationMs 同源配对
    if (timing.decodeable && timing.durationMs > 0) {
      sample.decodeTokens = sample.outputTokens
      sample.durationMs = timing.durationMs
    }
    if (timing.ttftMs !== undefined) sample.ttftMs = timing.ttftMs
    if (key !== undefined && key !== null) this.timingDone.add(key)
    return { ...sample }
  }

  emitTimingOnly(usage, timing, time) {
    // 纯 timing 增量:token 桶全零不重复计数,decodeTokens 单独承载速度分子
    const delta = {
      time,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }
    if (timing.decodeable && timing.durationMs > 0) {
      delta.decodeTokens = usage.outputTokens
      delta.durationMs = timing.durationMs
    }
    if (timing.ttftMs !== undefined) delta.ttftMs = timing.ttftMs
    return delta
  }
}

function sessionIdOf(target) {
  const id = target?.id
  return typeof id === 'string' && id !== '' ? id : UNKNOWN_SESSION_ID
}

// 规范 provider/model 引用:双全拼引用,仅 model 用裸名;
// 与 client 侧注入点B turnModelOf 双实现同源(routes[].model 是裸模型名,展示侧才拼 provider),改一侧必须同步 parity
export function refOf(route) {
  if (!route) return undefined
  if (route.provider && route.model) return `${route.provider}/${route.model}`
  return route.model || undefined
}

export class UsageCollector {
  constructor(ctx, store) {
    this.ctx = ctx
    this.store = store
    // store 写合并周期落盘的失败行接入扫描异常日志,面板可观测;
    // AggregateError 展开底层行错误,只记包装文案无法归因
    store.onFlushError = (error) => {
      this.pushLog('record', flushErrorText(error))
    }
    this.folds = new Map()
    this.routes = new Map()
    // 工作区归属由宿主注入;服务缺席时落未知分组,面板仍可看总量
    this.workspaceOf = () => WORKSPACE_UNKNOWN
    this.started = false
    this.liveMarked = new Set()
    this.liveMarkBuffer = new Map()
    // 本 boot 每会话首个实时事件的 seq:store 的实时累积器正是从它开始累积,
    // 重建时的重放上界必须取它,取当前尾部会把实时拥区间再重放一遍造成双计
    this.liveStarts = new Map()
    this.liveMarkFlushScheduled = false
    // 扫描串行链:新 rescan 先中止旧扫描,再排队等旧扫描退出后执行,
    // 避免 backfill 见 running 直接返回造成静默空转
    this.scanChain = Promise.resolve()
    this.scanControllers = new Set()
    this.scanController = null
    this.resetInFlight = null
    this.#state = {
      running: false,
      total: 0,
      done: 0,
      scannedSessions: 0,
      lastSessionId: undefined,
      error: undefined,
      log: [],
      // 计数独立累加,不受日志截断影响;skipped 细分供面板归因
      skippedTotal: 0,
      recordTotal: 0,
      skipCounts: emptySkipCounts(),
    }
    // error 保留给采集器自身故障;单会话读取失败走日志 skipped 条目,计数由日志派生
  }

  #state

  status() {
    const log = [...this.#state.log]
    return {
      running: this.#state.running,
      total: this.#state.total,
      done: this.#state.done,
      scannedSessions: this.#state.scannedSessions,
      lastSessionId: this.#state.lastSessionId,
      error: this.#state.error,
      skippedSessions: this.#state.skippedTotal,
      recordFailures: this.#state.recordTotal,
      skippedBreakdown: { ...this.#state.skipCounts },
      log,
    }
  }

  // 扫描异常日志:供面板明细展示,超上限丢最旧;计数独立累加不随截断漂移
  pushLog(kind, detail) {
    const log = this.#state.log
    log.push({ time: Date.now(), kind, detail })
    if (log.length > SCAN_LOG_MAX_ENTRIES) log.splice(0, log.length - SCAN_LOG_MAX_ENTRIES)
    if (kind === 'skipped') {
      this.#state.skippedTotal += 1
      this.#state.skipCounts[classifySkip(detail)] += 1
    } else if (kind === 'record') {
      this.#state.recordTotal += 1
    }
  }

  get running() {
    return this.#state.running
  }

  // reset 引发的重扫同样 running 为 true,409 守卫据此区分两种 running
  get rebuilding() {
    return this.resetInFlight !== null
  }

  start() {
    if (this.started) return
    this.started = true
    this.ctx.on?.('session/event', (session, event) => {
      const sid = sessionIdOf(session)
      this.markLiveSession(sid, event?.seq)
      if (event.type === 'request/context') {
        if (event.data?.provider && event.data?.model) this.routes.set(sid, `${event.data.provider}/${event.data.model}`)
        else if (event.data?.model) this.routes.set(sid, event.data.model)
      }
      let fromSource
      if (event.type === 'assistant/message') {
        fromSource = refOf(event.data?.message?.source)
        if (fromSource !== undefined) this.routes.set(sid, fromSource)
      }
      const entries = this.foldFor(sid).foldForStore(event, () => fromSource ?? this.routeFor(sid), () => this.workspaceOf(sid, session?.header))
      if (!entries.length) return
      const origin = { liveSession: sid, liveSeq: event?.seq }
      for (const entry of entries) {
        void this.store.record(entry.sample, { live: true, workspaceId: entry.workspaceId, ...origin }).catch((error) => {
          this.pushLog('record', error?.message ?? String(error))
        })
      }
      const { sample, workspaceId } = entries.at(-1)
      // 会话索引主/子分列:派生会话的回合/请求/token 照常统计,索引进子代理列。
      // 不分类会让子会话混进主计数(口径缺陷),丢弃则子代理数永远缺失
      if (sid !== UNKNOWN_SESSION_ID) {
        const subagent = isDerivedSessionHeader(session?.header)
        void this.store.recordSession(sid, sample.time, { live: true, workspaceId, subagent, ...origin }).catch((error) => {
          this.pushLog('record', error?.message ?? String(error))
        })
      }
    })
    // 释放销毁会话的内存桶,防长跑宿主按会话数累积
    this.ctx.on?.('session/disposed', (session) => {
      const sid = sessionIdOf(session)
      this.folds.delete(sid)
      this.routes.delete(sid)
    })
  }

  routeFor(sid) {
    const known = this.routes.get(sid)
    if (known !== undefined) return known
    // request/context 只在路由变更时落日志,先于采集器存在的会话靠
    // requestContext() 懒播种归因,否则用量全部落入 (unknown)
    const ref = refOf(this.ctx.sessions?.get?.(sid)?.requestContext?.())
    if (ref !== undefined) this.routes.set(sid, ref)
    return ref
  }

  foldFor(sid) {
    let fold = this.folds.get(sid)
    if (!fold) {
      fold = new UsageFold()
      this.folds.set(sid, fold)
    }
    return fold
  }

  // 首个被观测的实时事件写入游标边界,合批为单次 markLiveSequences;
  // -1 哨兵记录"观测到但边界未知",语义是重放零事件,宁漏不冒双计
  markLiveSession(sid, firstSeq) {
    if (sid === UNKNOWN_SESSION_ID || this.liveMarked.has(sid)) return
    this.liveMarked.add(sid)
    const seq = typeof firstSeq === 'number' ? firstSeq : SEQ_UNKNOWN
    this.liveStarts.set(sid, seq)
    this.liveMarkBuffer.set(sid, seq)
    if (this.liveMarkFlushScheduled) return
    this.liveMarkFlushScheduled = true
    queueMicrotask(() => {
      this.liveMarkFlushScheduled = false
      const batch = [...this.liveMarkBuffer.entries()]
      this.liveMarkBuffer.clear()
      if (batch.length > 0) {
        void this.store.markLiveSequences(batch).catch((error) => {
          this.pushLog('record', error?.message ?? String(error))
        })
      }
    })
  }

  // 扫描任务串行入队:同一时刻只有一个回扫/补索引在跑,后到任务等前者退出
  enqueueScan(run) {
    const pending = this.scanChain.then(run, run)
    this.scanChain = pending.then(() => {}, () => {})
    return pending
  }

  beginScan() {
    const controller = new AbortController()
    this.scanControllers.add(controller)
    this.scanController = controller
    return controller
  }

  endScan(controller) {
    this.scanControllers.delete(controller)
    if (this.scanController === controller) this.scanController = null
  }

  // boot 回扫、reset 重扫共用:新扫描先中止旧扫描,再排队等旧扫描退出后执行
  async rescan() {
    this.scanController?.abort()
    const controller = this.beginScan()
    return this.enqueueScan(async () => {
      try {
        await this.store.readyPromise()
        // 适配发生在宿主服务边界:回扫主体只面向 ArchiveReader 内部契约
        const reader = createArchiveReader(this.ctx.sessionPersistence)
        await this.backfill(reader, this.ctx.sessions, controller.signal)
      } finally {
        this.endScan(controller)
      }
    })
  }

  // 启动只做增量回扫:未落盘的实时/回填数据由写前日志恢复,不再整库重建
  async rescanForBoot() {
    await this.rescan()
  }

  abort() {
    for (const controller of this.scanControllers) controller.abort()
  }

  // wipe 后回扫只重建 [0,watermark) 一次,watermark 起归实时路径。本 boot 已实时
  // 采过样的会话必须用「本 boot 实时起点」:store 的实时累积器正是从该 seq 起累积,
  // 取当前尾部会把 [实时起点, 尾部) 既重放又由累积器回填 → 双计(重启后固化)。
  // 起点不可知(-1 哨兵)时按同一哨兵重放零事件:宁漏不冒双计。
  // 无实时增量的会话取日志尾部;seq 读不出沿用旧游标边界,无则 -1。
  // 死会话不进边界,全量重放即精确。并发调用合并为一次重建
  resetAndRescan() {
    if (this.resetInFlight) return this.resetInFlight
    this.resetInFlight = (async () => {
      const previous = await this.store.liveSequences()
      const boundaries = new Map()
      for (const handle of this.ctx.sessions.list()) {
        if (this.liveStarts.has(handle.id)) {
          boundaries.set(handle.id, this.liveStarts.get(handle.id))
          continue
        }
        const seq = handle.seq
        if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
          boundaries.set(handle.id, seq)
          continue
        }
        const old = previous.get(handle.id)
        boundaries.set(handle.id, typeof old === 'number' ? old : SEQ_UNKNOWN)
      }
      await this.store.reset(boundaries)
      await this.rescan()
    })().finally(() => {
      this.resetInFlight = null
    })
    return this.resetInFlight
  }

  // 回扫:ArchiveReader 契约驱动(宿主 persistence 多版本适配见 archive-reader),
  // 逐会话全新 fold 重放;seen 独自决定是否重扫,liveFirstSeq 边界划走实时
  // 已拥区间,liveness 复查防陈旧快照放大重放范围,inheritedCut 跳过 fork
  // 继承前缀。只有干净重放完的会话进游标,失败下轮重试
  async backfill(reader, sessions, signal) {
    if (this.#state.running) return
    if (signal?.aborted) return
    this.#state.running = true
    this.#state.error = undefined
    try {
      const headers = await reader.list(signal).catch((error) => {
        // 枚举失败(含宿主 API 未识别)按采集器自身故障呈现,面板可见
        this.#state.error = error instanceof Error ? error.message : String(error)
        throw error
      })
      const headersById = new Map(
        headers.filter((item) => item.header !== undefined).map((item) => [item.id, item.header]),
      )
      const seen = await this.store.seenSessions()
      const liveSeq = await this.store.liveSequences()
      const targets = headers.filter((header) => !seen.has(normalizeSessionId(header.id)))
      this.#state.total = targets.length
      this.#state.done = 0
      this.#state.log = []
      this.#state.skippedTotal = 0
      this.#state.recordTotal = 0
      this.#state.skipCounts = emptySkipCounts()
      // 半写孤儿行:等首个会话读取成功后再清库;未成功前串行扫描,防并发写入新旧混账
      const orphanResetPending = this.store.orphanResetPending === true
      const workerCount = orphanResetPending ? 1 : Math.min(DEFAULT_BACKFILL_CONCURRENCY, Math.max(1, targets.length))
      let orphanResetDone = !orphanResetPending
      // 本轮实际重放过的派生会话数:只有真的写过子会话列才能标记索引就绪
      let scannedSubagents = 0
      let next = 0
      const completed = []
      const flushCompleted = async () => {
        if (completed.length === 0) return
        const batch = completed.splice(0, completed.length)
        await this.store.markSeenSessions(batch)
      }
      const worker = async () => {
        for (;;) {
          if (signal?.aborted) return
          const i = next++
          if (i >= targets.length) return
          const header = targets[i]
          this.#state.lastSessionId = header.id
          const boundary = liveSeq.get(header.id)
          // 活跃会话仅在有有效边界时安全重放前缀;无边界或 -1 哨兵说明
          // 事件归本 boot 实时路径,或会话 mid-scan 恢复、边界在快照后写入
          const isLiveNow = sessions.list().some((item) => item.id === header.id)
          if (isLiveNow && (boundary === undefined || boundary < 0)) {
            this.#state.done += 1
            continue
          }
          const fromScratch = boundary === undefined
          const replayNothing = !fromScratch && boundary < 0
          const skipLiveOwned = (event) => {
            if (replayNothing) return true
            if (fromScratch) return false
            return typeof event.seq === 'number' && event.seq >= boundary
          }
          // 每会话全新 fold:(turn,step) 键按会话隔离,并发重放不共享
          const fold = new UsageFold()
          let route = ''
          try {
            const inspection = await reader.readLog(header.id, signal)
            // 列表透出的 header 覆盖历史多级子会话,readLog.header 优先校正当前会话
            const workspaceId = this.workspaceOf(header.id, inspection.header ?? headersById.get(header.id), headersById)
            // 回扫已成功读完第一个会话:半写孤儿行可以安全清理,随后按本轮结果重建
            if (!orphanResetDone) {
              await this.store.clearOrphanRows()
              orphanResetDone = true
            }
            const inheritedCut = inspection.inheritedEventCount
            const derived = inspection.derived === true
            if (derived) scannedSubagents += 1
            let sawSample = false
            let sliceStart = performance.now()
            for (const event of inspection.events) {
              if (signal?.aborted) {
                this.store.discardBackfillSession?.(header.id)
                return
              }
              // 判据在循环顶部:被跳过的继承前缀同样是同步工作,不能在 continue 后绕过让出
              if (performance.now() - sliceStart >= SCAN_YIELD_SLICE_MS) {
                sliceStart = performance.now()
                await yieldToLoop()
              }
              if (skipLiveOwned(event)) continue
              if (inheritedCut > 0 && typeof event.seq === 'number' && event.seq < inheritedCut) continue
              // 继承前缀整体跳过含路由播种:子会话路由在首次变更时重新宣告
              if (event.type === 'request/context') {
                if (event.data?.provider && event.data?.model) route = `${event.data.provider}/${event.data.model}`
                else if (event.data?.model) route = event.data.model
              } else if (event.type === 'assistant/message') {
                const ref = refOf(event.data?.message?.source)
                if (ref !== undefined) route = ref
              }
              const entries = fold.foldForStore(event, () => route || undefined, () => workspaceId)
              if (entries.length) {
                for (const entry of entries) await this.store.record(entry.sample, { workspaceId: entry.workspaceId, backfillSession: header.id })
                await this.store.recordSession(header.id, event.time, { workspaceId, subagent: derived, backfillSession: header.id })
                sawSample = true
              }
            }
            if (signal?.aborted) {
              this.store.discardBackfillSession?.(header.id)
              return
            }
            // 会话本身要进索引,与它有没有产出 token 无关:只跑工具/被中断/空回合的
            // 会话一样占一个会话位,漏记会让「会话数量」系统性偏少。没有样本时用
            // 会话首个事件的时间落桶,取不到就跳过(无从判断归属哪一天)
            if (!sawSample) {
              const first = firstEventTime(inspection.events)
              if (first !== undefined) await this.store.recordSession(header.id, first, { workspaceId, subagent: derived, backfillSession: header.id })
            }
            completed.push(header.id)
            if (completed.length >= MARK_BATCH) await flushCompleted()
            this.#state.scannedSessions += 1
          } catch (error) {
            this.store.discardBackfillSession?.(header.id)
            // 读取失败(如宿主报会话日志损坏)按定案跳过:记日志并继续,不中断回扫、不挂错误横幅
            this.pushLog('skipped', error?.message ? `${header.id} ${error.message}` : header.id)
          } finally {
            this.#state.done += 1
            // 逐会话让出:单会话整读与折叠是长同步任务,连续跑会堵死启动与请求调度
            await yieldToLoop()
          }
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
      await flushCompleted()
      // 子会话索引就绪标记:只有本轮真的重放过派生会话才置位。老库升级时
      // targets 可能为空或全是主会话,此时子列仍为空,交给 ensureSubagentIndex 补建。
      // 先落盘再标记,防标记后进程退出导致索引行永远停在 pending
      if (!signal?.aborted && scannedSubagents > 0) {
        await this.store.flushNow()
        await this.store.markSubagentIndexed()
      }
    } finally {
      this.#state.running = false
    }
  }

  // 历史会话索引补扫:旧版本只落了用量桶没有会话索引,升级后首次 boot 自动补建。
  // 非破坏性:只写索引不碰桶,幂等(store 内 (会话,桶) 去重),中断后下次 boot 重来
  async ensureSessionIndex(reader = createArchiveReader(this.ctx.sessionPersistence)) {
    await this.store.readyPromise()
    if (!this.store.hasBucketRows?.() || this.store.hasSessionRows?.()) return
    this.scanController?.abort()
    const controller = this.beginScan()
    return this.enqueueScan(async () => {
      try {
        await this.indexSessions(reader, controller.signal)
      } finally {
        this.endScan(controller)
      }
    })
  }

  // 子会话索引补建:旧库的会话索引只有主会话列,按版本一次性补齐。
  // 只读宿主已标注派生的会话,成本与子会话数同阶,补建后版本标记不再重复
  async ensureSubagentIndex(reader = createArchiveReader(this.ctx.sessionPersistence)) {
    await this.store.readyPromise()
    // 降级态读不到索引版本(恒 0),继续扫只会每次启动空扫一遍并刷异常日志
    if (this.store.degradation !== undefined) return
    if (this.store.subagentIndexVersion() >= SUBAGENT_INDEX_VERSION) return
    this.scanController?.abort()
    const controller = this.beginScan()
    return this.enqueueScan(async () => {
      try {
        await this.indexSessions(reader, controller.signal, { only: SUBAGENT_INDEX_ONLY })
      } finally {
        this.endScan(controller)
      }
    })
  }

  async indexSessions(reader, signal, options = {}) {
    if (this.#state.running) return
    if (signal?.aborted) return
    this.#state.running = true
    this.#state.error = undefined
    try {
      const headers = await reader.list(signal)
      const headersById = new Map(
        headers.filter((item) => item.header !== undefined).map((item) => [item.id, item.header]),
      )
      // 补建子会话索引时只扫派生会话,全量补建时两类都扫(列按派生判定落)。
      // 直读补齐项没有宿主 header(Map 里缺项),派生身份只能读日志判定,必须纳入
      const targets = options.only === SUBAGENT_INDEX_ONLY
        ? headers.filter((header) => header.derived === true || header.header === undefined)
        : headers
      this.#state.total = targets.length
      this.#state.done = headers.length - targets.length
      const workerCount = Math.min(DEFAULT_BACKFILL_CONCURRENCY, Math.max(1, targets.length))
      let next = 0
      const worker = async () => {
        for (;;) {
          if (signal?.aborted) return
          const index = next++
          if (index >= targets.length) return
          const target = targets[index]
          this.#state.lastSessionId = target.id
          try {
            const inspection = await reader.readLog(target.id, signal)
            const subagent = inspection.derived === true
            const fold = new UsageFold()
            const inheritedCut = inspection.inheritedEventCount
            const workspaceId = this.workspaceOf(target.id, inspection.header ?? headersById.get(target.id), headersById)
            let sawSample = false
            let sliceStart = performance.now()
            for (const event of inspection.events) {
              if (signal?.aborted) return
              // 判据在循环顶部:被跳过的继承前缀同样是同步工作,不能在 continue 后绕过让出
              if (performance.now() - sliceStart >= SCAN_YIELD_SLICE_MS) {
                sliceStart = performance.now()
                await yieldToLoop()
              }
              if (inheritedCut > 0 && typeof event.seq === 'number' && event.seq < inheritedCut) continue
              const sample = fold.fold(event)
              if (sample) {
                await this.store.recordSession(target.id, sample.time, { workspaceId, subagent })
                sawSample = true
              }
            }
            // 与 backfill 同口径:无用量样本的会话也要占会话位
            if (!sawSample) {
              const first = firstEventTime(inspection.events)
              if (first !== undefined) await this.store.recordSession(target.id, first, { workspaceId, subagent })
            }
            this.#state.scannedSessions += 1
          } catch (error) {
            this.pushLog('skipped', error?.message ? `${target.id} ${error.message}` : target.id)
          } finally {
            this.#state.done += 1
            // 逐会话让出:同 backfill,补建索引也在启动窗口内跑
            await yieldToLoop()
          }
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
      // 先落盘再标记:标记后不再补建,索引行还在 pending 里时进程退出会永久低估
      if (!signal?.aborted) {
        await this.store.flushNow()
        await this.store.markSubagentIndexed()
      }
    } finally {
      this.#state.running = false
    }
  }
}
