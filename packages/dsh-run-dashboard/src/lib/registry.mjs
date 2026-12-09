// 实例注册表:实例 id `<configId>#<seq>`、状态机、输出挂接、停止流程与对账。
// 状态机(DESIGN 3.4):
//   queued → building → starting → running → stopping → stopped | failed
//                ↓                                    ↑_____|
//          build_failed
// 无 build 配置的实例跳过 building 直接进 starting(M2 的路径原样保留)。
// 停止流程介入后的非 0 退出码不算 failed,算 stopped(idea-launcher instance.ts:70)。
//
// 并发名额由 queue.mjs 的闸门统一发放:超限的实例先落 queued,名额空出后按 FIFO 自动出队,
// 不需要再点一次启动。日志增量经广播器收敛成 bus 帧,与 REST 的 since 补齐共用同一游标。
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { buildErrorOf, createBuildLogDecorator, inspectOutputs, runBuild } from './build.mjs'
import { createBroadcaster } from './broadcast.mjs'
import { createOutputBuffer, DEFAULT_TAIL_LINES } from './output.mjs'
import { createConcurrencyGate, DEFAULT_INSTANCE_LIMIT, DEFAULT_MAX_CONCURRENT, instanceLimitOf } from './queue.mjs'
import { DEFAULT_GRACE_MS, DEFAULT_TERMINATE_TIMEOUT_MS, observe, start, stop } from './runner.mjs'

export const RUN_STATES = Object.freeze(['queued', 'building', 'starting', 'running', 'stopping', 'stopped', 'failed', 'build_failed'])
export const TERMINAL_STATES = Object.freeze(['stopped', 'failed', 'build_failed'])
// 编译态也占着全局名额:编译本身就是一次真实 PTY,不能把它算作"空闲"
export const SLOT_PHASES = Object.freeze(['building', 'starting'])
export const DEFAULT_RECONCILE_MS = 2000
export const DEFAULT_HISTORY_LIMIT = 50
export const MAX_GRACE_MS = 60000
export { DEFAULT_MAX_CONCURRENT, DEFAULT_INSTANCE_LIMIT }

// 状态机是显式的有向图:未列出的转换一律拒绝并留告警,不做"猜一个合理值"的兜底。
// building 只通向 starting(编译通过)与 build_failed(编译失败/超时),stopping(用户在编译时点了停止)。
const LEGAL_TRANSITIONS = Object.freeze({
  queued: Object.freeze(['building', 'starting', 'stopping', 'failed']),
  building: Object.freeze(['starting', 'build_failed', 'stopping']),
  starting: Object.freeze(['running', 'stopping', 'stopped', 'failed']),
  running: Object.freeze(['stopping', 'stopped', 'failed']),
  stopping: Object.freeze(['stopped', 'failed']),
  stopped: Object.freeze([]),
  failed: Object.freeze([]),
  build_failed: Object.freeze([]),
})

export const isTerminal = (state) => TERMINAL_STATES.includes(state)

// 进程退出事实 → 终态:停止流程介入过、或被信号带走,都不算 failed。
// 退出码为 null(无信号且拿不到码,例如宿主 teardown 强行收束)时没有失败证据,按 stopped 记。
export function classifyOutcome(outcome, requestedStop) {
  if (requestedStop) return { state: 'stopped', reason: 'requested' }
  const exitCode = outcome === null || outcome === undefined ? null : outcome.exitCode ?? null
  const signal = outcome === null || outcome === undefined ? null : outcome.signal ?? null
  if (signal !== null) return { state: 'stopped', reason: 'signal' }
  if (exitCode === null || exitCode === 0) return { state: 'stopped', reason: 'exit' }
  return { state: 'failed', reason: 'exit' }
}

const clampGrace = (value, fallback) => {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), MAX_GRACE_MS)
}

const durationOf = (record) => (record.endedAt ?? Date.now()) - (record.startedAt ?? record.createdAt)

/**
 * 按缓冲字节切一页增量。广播帧与 REST 补齐共用这一份实现,游标因此只有一种来源。
 *
 * 坐标只有一个:缓冲的 `offset`,它按**原始输出字节**(含 ANSI 控制序列)累加,
 * 与落盘文件严格对齐。所以协议文本必须同样是原始字节:一页的 UTF-8 字节数
 * 恒等于这一页的游标跨度,客户端把重叠区按字节裁掉即可,不会随控制序列漂移。
 * ANSI 的剥离属于渲染,由客户端在打印前完成,不能进协议。
 *
 * 一页只发**完整行**。`since` 落在某行中间时(客户端游标来自更早一页,或两页之间
 * 隔了别的调用),从下一整行开始,并把 `to` 一起对齐——宁可让客户端重收一小段
 * 已收过的字节,也不发半行:半行会让"文本字节数"与"游标跨度"分叉,那才是真正的漏。
 *
 * @returns `{ text, to, hasMore }`;没有可发的完整行时 to 停在 since
 */
export function sliceLinesByBytes(lines, since, limit) {
  const retained = Array.isArray(lines) ? lines : []
  // 只保留行首不早于 since 的行:since 落在某行中间时,那一行的整行都算"已收过"
  const fresh = retained.filter((line) => line.offset - Buffer.byteLength(`${rawLineOf(line)}\r\n`, 'utf8') >= since)
  let text = ''
  let bytes = 0
  let index = 0
  for (; index < fresh.length; index += 1) {
    const rendered = `${rawLineOf(fresh[index])}\r\n`
    const size = Buffer.byteLength(rendered, 'utf8')
    // 只有已经攒下内容时才收页:单行超过上限就独占一页,不会卡死
    if (index > 0 && bytes + size > limit) break
    text += rendered
    bytes += size
  }
  if (index === 0) return { text: '', to: since, hasMore: false }
  // 这一页发到了第 index-1 行的末尾:缓冲坐标里就是那一行的 offset
  const to = fresh[index - 1].offset
  // 页的起点是"这一页第一行的行首",不是调用方给的 since:since 落在行中间时两者不同,
  // 客户端据 from 判断重叠,报错了就会裁错位置
  const from = fresh[0].offset - Buffer.byteLength(`${rawLineOf(fresh[0])}\r\n`, 'utf8')
  return { text, to, from, hasMore: index < fresh.length }
}

// 一行在缓冲里的原始文本。output.mjs 的行记录带 raw(未剥离 ANSI 的原样),
// 缺失时退回已剥离的 text——两者的字节数只有在没有控制序列时才相等。
const rawLineOf = (line) => (typeof line.raw === 'string' ? line.raw : line.text)

// 对外快照:不带句柄、不带闭包,REST 与 bus 共用同一形状
const toJson = (record) => ({
  id: record.id,
  configId: record.configId,
  name: record.name,
  state: record.state,
  createdAt: record.createdAt,
  startedAt: record.startedAt,
  endedAt: record.endedAt,
  durationMs: durationOf(record),
  exitCode: record.exitCode,
  signal: record.signal,
  reason: record.reason,
  interruptDelivered: record.interruptDelivered,
  runtime: record.runtimeId ?? null,
  logOffset: record.buffer.offset,
  logFile: record.buffer.file,
  // 排队位置:只在 queued 时有意义,出队即变成 0
  queuePosition: record.queuePosition ?? 0,
  // 编译段事实:只回显,不推导(无 build 配置时为 null)
  build: buildFactsOf(record),
})

// 编译快照的形状固定,UI 读字段时不用判空分支
const buildFactsOf = (record) => {
  if (record.build === null || record.build === undefined) return null
  return {
    state: record.build.state,
    exitCode: record.build.exitCode ?? null,
    timeoutMs: record.build.timeoutMs ?? null,
    outputs: record.build.outputs ?? [],
    error: record.build.error ?? null,
  }
}

/**
 * 建注册表。
 * @param options - `{ ctx, dataDir, platform, shell, graceMs, terminateTimeoutMs, reconcileMs,
 *                     maxConcurrent, instanceLimit, historyLimit, tailLines, publish, logger }`
 *   maxConcurrent 是全局并发上限;instanceLimit 是单配置默认上限,配置自身可覆盖。
 *   publish 缺省为空投递:纯测试或不需要 bus 的场景不建连接。
 */
export function createRegistry({
  ctx,
  dataDir = null,
  platform = process.platform,
  shell,
  graceMs = DEFAULT_GRACE_MS,
  terminateTimeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS,
  reconcileMs = DEFAULT_RECONCILE_MS,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  instanceLimit = DEFAULT_INSTANCE_LIMIT,
  historyLimit = DEFAULT_HISTORY_LIMIT,
  tailLines = DEFAULT_TAIL_LINES,
  publish = () => {},
  logger = console,
} = {}) {
  const records = new Map()
  const sequences = new Map()
  // 停止流程介入标记:结算时据此把非 0 退出码判成 stopped
  const stopRequests = new Set()
  const listeners = new Set()
  const gate = createConcurrencyGate({ maxConcurrent, instanceLimit })
  // 编译输出逐行加 [build] 前缀:同一个 run 的日志里,编译段与运行段靠前缀区分
  const decorate = createBuildLogDecorator()
  // 广播器的读面指向注册表自己的 readPage(函数声明提升,此处可前向引用)
  const broadcaster = createBroadcaster({ publish, readLog: (runId, since) => readPage(runId, since), logger })
  let timer = null
  let disposed = false

  const emit = (record, kinds) => {
    const snapshot = toJson(record)
    for (const listener of listeners) {
      try {
        listener({ record: snapshot, kinds })
      } catch (error) {
        logger.warn?.(`[run-dashboard] 状态监听器异常: ${String(error && error.message || error)}`)
      }
    }
    if (kinds.includes('log')) broadcaster.onLog(snapshot)
    if (kinds.includes('state')) broadcaster.onState(snapshot)
  }

  function transition(record, next, extra = {}) {
    if (record.state === next) {
      Object.assign(record, extra)
      return true
    }
    if (!LEGAL_TRANSITIONS[record.state].includes(next)) {
      logger.warn?.(`[run-dashboard] 拒绝非法状态转换: ${record.id} ${record.state} -> ${next}`)
      return false
    }
    Object.assign(record, extra, { state: next })
    if (isTerminal(next)) record.endedAt = record.endedAt ?? Date.now()
    emit(record, ['state'])
    return true
  }

  const attach = (record) => {
    records.set(record.id, record)
    record.unsubscribeOutput = record.buffer.subscribe(({ droppedLines }) => {
      emit(record, droppedLines === 0 ? ['log'] : ['log', 'gap'])
    })
    return record
  }

  const nextSequence = (configId) => {
    const seq = (sequences.get(configId) ?? 0) + 1
    sequences.set(configId, seq)
    return seq
  }

  /**
   * 序号从磁盘上已有日志的最大值续接。宿主重启后序号若从 1 重来,新 run 会拿到旧 id,
   * 日志以追加方式打开就会把上一次会话的输出接到这一次前面。
   */
  async function resumeSequences() {
    if (dataDir === null) return
    const directory = join(dataDir, 'runs')
    let entries
    try {
      entries = await readdir(directory)
    } catch {
      // 还没有 runs 目录:首轮不需要续接
      return
    }
    for (const entry of entries) {
      const matched = /^(?<stem>.+)_(?<seq>\d+)\.log$/u.exec(entry)
      if (matched === null) continue
      // 文件名里的 _ 是 id 中 # 的替身,按同一条替换规则反推回配置 id
      const configId = matched.groups.stem.replace(/_/gu, '#')
      const seq = Number(matched.groups.seq)
      if (!Number.isSafeInteger(seq)) continue
      sequences.set(configId, Math.max(sequences.get(configId) ?? 0, seq))
    }
  }
  // 续接只在首个 startRun 前跑一次:之后序号由内存计数器推进
  const sequencesReady = resumeSequences()

  const liveRecords = () => [...records.values()].filter((record) => !isTerminal(record.state))

  // 名额释放与出队:终态落定后先让出名额,队头随后拿到槽并真正启动
  const releaseSlot = (record) => {
    const granted = gate.release(record.id)
    for (const runId of granted) {
      const next = records.get(runId)
      if (next !== undefined) void launch(next)
    }
  }

  /**
   * 结算一条 run。先把缓冲里的最后一段读走(flush),再落终态——顺序反了,bus 那一侧
   * 就会在状态已终结之后才收到末段输出,或者干脆收不到。
   * 已经是终态的记录只补退出事实,不再改判(停止流程先落了 stopped 的,迟到退出码不得翻成 failed)。
   */
  async function finish(record, outcome) {
    if (!record.buffer.closed) await record.buffer.flush()
    const facts = {
      exitCode: outcome === null || outcome === undefined ? null : outcome.exitCode ?? null,
      signal: outcome === null || outcome === undefined ? null : outcome.signal ?? null,
    }
    if (isTerminal(record.state)) {
      if (record.exitCode === null && facts.exitCode !== null) record.exitCode = facts.exitCode
      if (record.signal === null && facts.signal !== null) record.signal = facts.signal
      emit(record, ['state', 'log'])
      await record.buffer.close()
      releaseSlot(record)
      return record
    }
    const requestedStop = stopRequests.has(record.id)
    const verdict = classifyOutcome(outcome, requestedStop)
    stopRequests.delete(record.id)
    transition(record, verdict.state, { ...facts, reason: record.reason ?? verdict.reason, endedAt: record.endedAt ?? Date.now() })
    emit(record, ['state', 'log'])
    await record.buffer.close()
    releaseSlot(record)
    return record
  }

  const watchExit = (record) => {
    const settled = Promise.resolve(record.handle.done).then(
      (outcome) => finish(record, outcome),
      // done 拒绝(spawn 传输层故障)同样是一次结算:按无退出码处理
      () => finish(record, null),
    )
    record.exitWatch = settled
    // 消费掉 settled 的拒绝:不让它变成 unhandled rejection 带走宿主
    void settled.catch((error) => {
      logger.warn?.(`[run-dashboard] 退出结算异常: ${String(error && error.message || error)}`)
    })
  }

  // 出队后的真正启动:名额已在闸门里交给本记录,失败同样要结算并让出。
  // 有 build 配置的实例先过编译段:编译失败即落 build_failed,绝不进 starting——
  // "编译没过还去起服务"会拿旧的产物跑出一个看似正常的旧版本,是最难发现的那类事故。
  async function launch(record) {
    record.queuePosition = 0
    if (record.buildSpec !== null && record.buildSpec !== undefined) {
      const compiled = await compile(record)
      if (!compiled) return { error: record.build?.error ?? record.spawnError, run: toJson(record) }
    }
    transition(record, 'starting')
    const launchResult = await start(ctx, record.spec, {
      cwd: record.cwd,
      env: record.env,
      platform,
      shell,
      graceMs,
      terminateTimeoutMs,
    })
    if (launchResult.error !== undefined) {
      record.spawnError = launchResult.error
      // 启动失败不是"进程退出":先定 failed 与原因,再结算(终态记录只补退出事实)
      record.reason = 'spawn'
      transition(record, 'failed', { reason: 'spawn' })
      await finish(record, null)
      return launchResult
    }
    record.handle = launchResult.handle
    record.shell = launchResult.shell
    record.argv = launchResult.argv
    record.handle.output.on('data', (chunk) => record.buffer.write(chunk))
    // 先挂退出结算再等落盘:openSink 会 await,这个间隙里进程完全可能已经退出。
    // 顺序反了就是"退出结算永远没装上、状态永远 running"——等待方(工具面/面板)会一直挂着
    watchExit(record)
    try {
      await record.buffer.openSink()
    } catch (error) {
      // 落盘失败不影响运行:内存侧仍可读,继续跑
      logger.warn?.(`[run-dashboard] 日志落盘失败: ${String(error && error.message || error)}`)
    }
    record.startedAt = Date.now()
    if (record.state === 'starting') transition(record, 'running')
    // 再读一次进程事实,并把结果带回调用方:等待落盘这段间隙里进程可能已经退出,
    // 或已被并发的对账结算。返回的记录状态必须就是当下的状态,不能是"刚刚还 running"的旧快照
    const observation = await observe(record.handle)
    if (observation.state === 'exited' && !isTerminal(record.state)) await finish(record, observation.outcome)
    return { ...launchResult, run: toJson(record) }
  }

  /**
   * 编译段。返回 true 表示放行到 starting;false 表示已落 build_failed 并完成结算。
   * 停止请求可能在编译途中到达:记录状态一旦离开 building,这里不再放宽,按"被中止"结算。
   * @param record - 已拿到名额的实例记录
   */
  async function compile(record) {
    const plan = record.buildSpec
    transition(record, 'building', { build: { state: 'building', timeoutMs: plan.timeoutMs, outputs: [] } })
    // 转入 building 被拒绝(状态已被停止流程改写)时直接放弃编译
    if (record.state !== 'building') return false
    const write = (text) => record.buffer.write(decorate(text))
    write(`开始编译: ${plan.commandLine ?? plan.shellCommand ?? plan.command}\r\n`)
    // 编译跑在 launch 里,startRun 要等它结束才返回;在途句柄挂在 buildFlow 上,
    // 停止流程只能经它中止编译——否则用户点停止后编译还在吃 CPU
    record.buildFlow = runBuild(ctx, plan.spec, {
      cwd: plan.cwd,
      env: record.env,
      timeoutMs: plan.timeoutMs,
      platform,
      shell,
      graceMs,
      terminateTimeoutMs,
      onOutput: write,
      onSpawn: (handle) => { record.buildHandle = handle },
    })
    const result = await record.buildFlow
    record.buildHandle = null
    if (result.ok) {
      record.build = {
        state: 'ok',
        exitCode: 0,
        timeoutMs: plan.timeoutMs,
        outputs: await inspectOutputs(plan.outputs, plan.cwd),
        error: null,
      }
      write('编译通过, 开始启动\r\n')
      return record.state === 'building'
    }
    const error = buildErrorOf(result, record.configId)
    record.build = {
      state: result.reason === 'timeout' ? 'timeout' : 'failed',
      exitCode: result.exitCode ?? null,
      timeoutMs: plan.timeoutMs,
      outputs: [],
      error,
    }
    write(`编译失败: ${error.message}\r\n`)
    // 停止流程已经介入:不再出 build_failed,由 finish 按停止语义落 stopped
    if (record.state !== 'building') {
      await finish(record, null)
      return false
    }
    record.spawnError = error
    transition(record, 'build_failed', { reason: 'build', buildError: error })
    await finish(record, null)
    return false
  }

  async function startRun({ config, spec, cwd, env, name, runtime, build = null }) {
    if (disposed) return { error: { code: 'registry/closed', message: '注册表已关闭' } }
    await sequencesReady
    const id = `${config.id}#${nextSequence(config.id)}`
    const acquired = gate.acquire({ id, configId: config.id, limit: instanceLimitOf(config, instanceLimit) })
    if (acquired.saturated === true) {
      return {
        error: {
          code: 'registry/limit',
          message: `配置 ${config.id} 的实例上限 ${instanceLimitOf(config, instanceLimit)} 已满, 请先停止已有实例`,
        },
      }
    }
    if (acquired.closed === true) {
      return { error: { code: 'registry/closed', message: '注册表已关闭' } }
    }
    const record = attach({
      id,
      configId: config.id,
      name: name ?? config.name ?? config.id,
      state: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      exitCode: null,
      signal: null,
      reason: null,
      interruptDelivered: false,
      graceMs,
      handle: null,
      exitWatch: null,
      unsubscribeOutput: null,
      queuePosition: acquired.granted === true ? 0 : acquired.position,
      spec,
      cwd,
      env,
      runtimeId: runtime?.id ?? null,
      // 编译计划:无 build 配置时为 null,launch 据此跳过 building 直接进 starting
      buildSpec: build,
      build: null,
      // 在途编译的句柄:停止流程据此能中止编译(否则用户点了停止,编译还在吃 CPU)
      buildHandle: null,
      buildFlow: null,
      buffer: createOutputBuffer({ runId: id, dataDir, tailLines }),
    })
    broadcaster.attach(record.id)
    if (acquired.granted !== true) {
      // 排队:不启动进程,状态帧如实告诉 UI 它还没跑
      emit(record, ['state'])
      return { run: toJson(record), queued: true, position: acquired.position }
    }
    const launched = await launch(record)
    if (launched.error !== undefined) return { error: launched.error, run: toJson(record) }
    // launch 已经带回它收口那一刻的状态,这里不再重读一次(toJson 会把 logOffset 等事实重新取一遍)
    return { run: launched.run ?? toJson(record), queued: false }
  }

  async function stopRun(runId, options = {}) {
    const record = records.get(runId)
    if (record === undefined) return { error: { code: 'registry/not-found', message: `实例不存在: ${runId}` } }
    if (isTerminal(record.state)) return { run: toJson(record), alreadyStopped: true }
    if (record.state === 'stopping') {
      await (record.stopFlow ?? Promise.resolve())
      return { run: toJson(record), alreadyStopped: false }
    }
    // 还在排队:撤掉排队并结算,名额从未占用过全局槽,释放只是把它从队列里摘掉
    if (record.state === 'queued') {
      stopRequests.add(runId)
      record.stopFlow = finish(record, null)
      await record.stopFlow
      return { run: toJson(record), tier: 0, dequeued: true }
    }
    if (!transition(record, 'stopping')) {
      return { error: { code: 'registry/state', message: `实例 ${runId} 状态 ${record.state} 无法停止` } }
    }
    stopRequests.add(runId)
    record.stopFlow = (async () => {
      // 编译态:先中止在途编译,再等 launch 收口。编译段的收尾会按停止语义落 stopped 并结算
      if (record.state === 'stopping' && record.handle === null && record.buildFlow !== null) {
        record.reason = 'requested'
        if (record.buildHandle !== null && record.buildHandle !== undefined) {
          await stop(record.buildHandle, {
            graceMs: clampGrace(options.graceMs ?? record.graceMs, graceMs),
            terminateTimeoutMs,
          })
        }
        // launch 在编译结束后看到状态已离开 building,自己 finish;这里再兜一次底
        await finish(record, null)
        return
      }
      if (record.handle === null) {
        await finish(record, null)
        return
      }
      const ladder = await stop(record.handle, {
        graceMs: clampGrace(options.graceMs ?? record.graceMs, graceMs),
        terminateTimeoutMs,
      })
      record.interruptDelivered = ladder.signalDelivered || record.interruptDelivered
      record.tier = ladder.lastTier
      // 先定终态与原因,再结算:finish 对已终态记录只补退出事实,不会覆盖停止语义
      if (ladder.state === 'killed') record.reason = 'killed'
      await finish(record, null)
    })()
    await record.stopFlow
    return { run: toJson(record), tier: record.tier ?? 0 }
  }

  // 对账:只处理"状态仍活跃但进程已结束"的记录。observe 返回 unknown 一律不动——
  // 宁可多转一轮,不能把真在跑的服务判死。退出结算可能已由 watchExit 完成,所以每轮重新评估。
  // 句柄还没挂上的记录(starting 之中、launch 正在 await)进程状态未知:判死会打断正在进行的启动;
  // 只有停止流程已在等它落终态(stopping 且有 stopFlow)时才推进,否则那条等待永远收不到结果。
  // 推进只走 finish:它负责排空并关闭缓冲——watchExit 若已先行落终态,会在 finish 里等 buffer.close,
  // 这里跳过关闭就等于让那笔结算永远挂着,连宿主进程退不掉。
  async function reconcileOnce() {
    if (disposed) return { checked: 0, settled: 0 }
    let checked = 0
    let settled = 0
    for (const record of records.values()) {
      if (!['stopping', 'starting', 'running'].includes(record.state)) continue
      if (record.handle === null) {
        if (record.state !== 'stopping' || record.stopFlow === null || record.stopFlow === undefined) continue
        // 停止语义在前面定,finish 对已终态记录只补退出事实,不覆盖原因
        record.reason = record.reason ?? 'requested'
        transition(record, 'stopped', { endedAt: record.endedAt ?? Date.now() })
        await finish(record, null)
        settled += 1
        continue
      }
      checked += 1
      if (record.state === 'stopping') {
        // 停止流程自会在阶梯结束时结算,这里不抢跑,免得把"停在半路"记成普通退出
        continue
      }
      const observation = await observe(record.handle)
      if (observation.state !== 'exited') continue
      settled += 1
      await finish(record, observation.outcome)
    }
    if (settled > 0) pruneHistory()
    return { checked, settled }
  }

  const tick = () => {
    void reconcileOnce().catch((error) => {
      logger.warn?.(`[run-dashboard] 对账异常: ${String(error && error.message || error)}`)
    })
  }

  // 字节页:广播器与 REST 都走这里,游标只有一个来源。
  // 按整行切分:since 落在行中间时,那一行算已收过(不重发),页起点前移到本页首行的行首。
  // 让客户端拿 from 判重叠,而不是自己按 since 裁剪——两者在行中间时不一致。
  function readPage(runId, since = 0, limit = Infinity) {
    const record = records.get(runId)
    if (record === undefined) return undefined
    const cursor = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0
    const slice = record.buffer.readFrom(cursor)
    const page = sliceLinesByBytes(slice.lines, cursor, limit)
    // 游标只推进到"这一页真正发出去的行末尾"。
    // 缓冲的 offset 含还没闭合换行的字节,把它并进来会让客户端跳过一段从未收到的内容——
    // 那部分字节会在行闭合后由下一轮给出,不需要提前记账。
    return {
      text: page.text,
      // from 是页文本真实起点:since 落在行中间时它会前移到行首,客户端据此判重叠
      from: page.text === '' ? cursor : (page.from ?? cursor),
      nextOffset: page.to,
      hasMore: page.hasMore,
      lossy: slice.lossy,
      state: record.state,
      logFile: record.buffer.file,
    }
  }

  // 历史只留最近 historyLimit 条终态记录(内存侧缓冲随之释放,落盘文件保留)
  function pruneHistory() {
    const finished = [...records.values()].filter((record) => isTerminal(record.state))
    const excess = finished.length - historyLimit
    if (excess <= 0) return
    for (const record of finished.slice(0, excess)) {
      records.delete(record.id)
      // 记录被裁掉后不再出帧,否则广播器会持有不可读的 runId
      broadcaster.detach(record.id)
      record.unsubscribeOutput?.()
      void record.buffer.close().catch(() => {})
    }
  }

  return {
    get size() { return records.size },
    startRun,
    stopRun,
    list() {
      return [...records.values()]
        .sort((left, right) => left.createdAt - right.createdAt)
        .map(toJson)
    },
    get(runId) {
      const record = records.get(runId)
      return record === undefined ? undefined : toJson(record)
    },
    // 字节页:广播器与 REST 都走这里,游标只有一个来源。读到的不只是增量:
    // REST 单页上限、帧坐标换算与"since 落在行中间"都在 sliceLinesByBytes 里处理。
    readPage(runId, since = 0, limit = Infinity) {
      return readPage(runId, since, limit)
    },
    // 按 configId 分组的联合视图:一次给出全部配置的实例与汇总计数
    grouped() {
      const groups = new Map()
      for (const record of [...records.values()].sort((left, right) => left.createdAt - right.createdAt)) {
        const group = groups.get(record.configId) ?? { configId: record.configId, runs: [], counts: {} }
        const run = toJson(record)
        group.runs.push(run)
        group.counts[run.state] = (group.counts[run.state] ?? 0) + 1
        groups.set(record.configId, group)
      }
      const configurations = [...groups.values()].map((group) => ({
        configId: group.configId,
        counts: group.counts,
        // 运行中的排在前面:UI 一眼看到"现在在跑什么"
        runs: group.runs.sort((left, right) => (isTerminal(left.state) ? 1 : 0) - (isTerminal(right.state) ? 1 : 0)),
      }))
      return { configurations, concurrency: gate.stats() }
    },
    concurrency() {
      return gate.stats()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reconcileOnce,
    pruneHistory,
    startReconciler() {
      if (timer !== null) return timer
      timer = setInterval(tick, reconcileMs)
      // 定时器不拖住宿主进程退出
      timer.unref?.()
      return timer
    },
    async stopAll(options = {}) {
      const live = liveRecords()
      await Promise.all(live.map((record) => stopRun(record.id, options).catch(() => null)))
    },
    // 立刻把广播窗口排空(插件卸载前与测试用)
    flushBroadcast() {
      broadcaster.flushAll()
    },
    async dispose() {
      disposed = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      listeners.clear()
      broadcaster.close()
      gate.close()
      await Promise.all([...records.values()].map(async (record) => {
        record.unsubscribeOutput?.()
        await record.buffer.close().catch(() => {})
      }))
    },
  }
}

// 启动前置校验:工作目录必须存在且是目录。
// 不存在时把该路径当 cwd 交给 PTY,失败现场是一个"目录名无效"式的退出,
// 与配置写错毫无关联;在这里拦住,错误就能直接指回 configs.json 的那一行。
export async function checkWorkingDirectory(path) {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) {
      return { ok: false, error: { code: 'config/cwd', message: `工作目录不是目录: ${path}` } }
    }
    return { ok: true }
  } catch {
    return { ok: false, error: { code: 'config/cwd', message: `工作目录不存在: ${path}` } }
  }
}
