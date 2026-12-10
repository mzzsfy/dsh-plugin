// 实例注册表:实例 id `<configId>#<seq>`、状态机、输出挂接、停止流程与对账。
// 状态机(DESIGN 3.4):
//   queued → building → starting → running → stopping → stopped | failed
//                ↓                                    ↑_____|
//          build_failed
// 无 build / beforeRun 配置的实例跳过 building 直接进 starting(M2 的路径原样保留)。
// 启动前任务(IDEA Before launch tasks)排在编译之前,与编译同处 building 态:
// 两者都是"还没进 starting 的准备工作",日志缓冲里靠 [before] / [build] 前缀区分。
// 停止流程介入后的非 0 退出码不算 failed,算 stopped(idea-launcher instance.ts:70)。
//
// 并发名额由 queue.mjs 的闸门统一发放:超限的实例先落 queued,名额空出后按 FIFO 自动出队,
// 不需要再点一次启动。日志增量经广播器收敛成 bus 帧,与 REST 的 since 补齐共用同一游标。
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { BEFORE_RUN_LOG_PREFIX, buildErrorOf, createBuildLogDecorator, inspectOutputs, runBuild } from './build.mjs'
import { createBroadcaster } from './broadcast.mjs'
import { createOutputBuffer, DEFAULT_LOG_BUFFER_BYTES } from './output.mjs'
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
  // 排队中直接停:没有进程可收,一步落终态(停止请求要能被兑现,否则实例会一直占着队位)
  queued: Object.freeze(['building', 'starting', 'stopping', 'stopped', 'failed']),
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

// 编译快照的形状固定,UI 读字段时不用判空分支。
// 启动前任务失败并阻断时 build 段可能还没写(被拦在编译之前):这时错误事实来自 beforeError,
// 形状与编译错误一致,只多一个 segment 字段说明是哪一段失败的
const buildFactsOf = (record) => {
  if (record.build === null || record.build === undefined) {
    const beforeError = record.beforeError ?? null
    if (beforeError === null) return null
    return {
      state: 'failed',
      exitCode: null,
      timeoutMs: null,
      outputs: [],
      error: beforeError,
      before: (record.beforeResults ?? []).map((item) => ({ ...item })),
    }
  }
  return {
    state: record.build.state,
    exitCode: record.build.exitCode ?? null,
    timeoutMs: record.build.timeoutMs ?? null,
    outputs: record.build.outputs ?? [],
    error: record.build.error ?? null,
    // 本轮没有编译段、只跑了启动前任务时,这条说明解释 state=ok 的来历
    ...(record.build.skipped === undefined ? {} : { skipped: record.build.skipped }),
    // 启动前任务逐条结果:失败但仍继续的任务也在表里,UI 据此标黄
    before: (record.beforeResults ?? []).map((item) => ({ ...item })),
  }
}

/**
 * 建注册表。
 * @param options - `{ ctx, dataDir, platform, shell, graceMs, terminateTimeoutMs, reconcileMs,
 *                     maxConcurrent, instanceLimit, historyLimit, logBufferBytes, publish, logger }`
 *   maxConcurrent 是全局并发上限;instanceLimit 是单配置默认上限,配置自身可覆盖。
 *   logBufferBytes 是每条 run 的内存日志缓冲容量:由调用方从设置读出后传进来,
 *   本模块不读设置文件。容量在建实例那一刻冻结,改设置只影响之后新建的实例——
 *   中途换容量会让已存在的缓冲丢掉一半日志。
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
  logBufferBytes = DEFAULT_LOG_BUFFER_BYTES,
  publish = () => {},
  logger = console,
} = {}) {
  const records = new Map()
  const sequences = new Map()
  // 停止流程介入标记:结算时据此把非 0 退出码判成 stopped
  const stopRequests = new Set()
  const listeners = new Set()
  // 实例迁移的转发表:本条实例已迁给后继注册表后,停止/读页请求转给它的当前主人
  const successors = new Map()
  const gate = createConcurrencyGate({ maxConcurrent, instanceLimit })
  // 编译输出逐行加 [build] 前缀:同一个 run 的日志里,编译段与运行段靠前缀区分
  const decorate = createBuildLogDecorator()
  // 启动前任务用同一条装饰逻辑、另一种前缀
  const decorateBefore = createBuildLogDecorator(BEFORE_RUN_LOG_PREFIX)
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
    // 退出结算落在"记录当前归属的注册表"上:实例迁移后由新注册表接管结算,
    // 旧注册表即便还挂着自己的监看也不能抢先结算(它已不再是这些实例的主人)
    const settle = (outcome) => {
      const owner = record.owner?.settle ?? finish
      return owner(record, outcome)
    }
    const settled = Promise.resolve(record.handle.done).then(
      (outcome) => settle(outcome),
      // done 拒绝(spawn 传输层故障)同样是一次结算:按无退出码处理
      () => settle(null),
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
    if ((record.beforeSpecs?.length ?? 0) > 0 || (record.buildSpec !== null && record.buildSpec !== undefined)) {
      const prepared = await prepare(record)
      if (!prepared) return { error: record.build?.error ?? record.beforeError ?? record.spawnError, run: toJson(record) }
    }
    transition(record, 'starting')
    const launchResult = await start(ctx, record.spec, {
      cwd: record.cwd,
      env: record.env,
      platform,
      shell,
      graceMs,
      terminateTimeoutMs,
      environment: record.environment,
      available: record.available,
      // 容器名由实例 id 派生:停机与清容都只认这个名字,不碰同一台机器上别人的容器
      containerId: record.id,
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
    // 远端 docker 的容器不随宿主侧进程消失:停止时要用这条清理把远端容器删掉
    record.remoteCleanup = typeof launchResult.cleanup === 'function' ? launchResult.cleanup : null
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
  /**
   * 启动前的准备段(building 态):先按顺序跑启动前任务,再跑编译。
   * 返回 true 表示放行到 starting;false 表示已落 build_failed 并完成结算。
   *
   * 阻断语义按 IDEA 的 Before launch tasks:
   *   - beforeRun 任务失败且 continueOnError 不为真 → 阻断;
   *   - 任务失败但声明了 continueOnError → 继续下一个任务与编译;
   *   - 编译段(若声明)失败永远阻断,没有任何开关能放行。
   * 任何一段失败与阻断都落在 build_failed(带段名),不新增状态。
   * 停止请求可能在准备途中到达:记录状态一旦离开 building,这里不再放宽,按"被中止"结算。
   * @param record - 已拿到名额的实例记录
   */
  async function prepare(record) {
    const buildPlan = record.buildSpec ?? null
    transition(record, 'building', { build: { state: 'building', timeoutMs: buildPlan?.timeoutMs ?? null, outputs: [] } })
    // 转入 building 被拒绝(状态已被停止流程改写)时直接放弃准备
    if (record.state !== 'building') return false
    record.beforeResults = []
    for (const [index, task] of (record.beforeSpecs ?? []).entries()) {
      await runBeforeTask(record, task, index)
      // 失败且不允许继续时 runBeforeTask 已经落终态并结算;停止流程介入后同样离开 building,
      // 两种情况下都不再跑后面的任务与编译
      if (record.state !== 'building') return false
    }
    if (buildPlan === null) {
      record.build = {
        state: 'ok',
        exitCode: null,
        timeoutMs: null,
        outputs: [],
        error: null,
        skipped: '本轮没有声明编译段,只执行了启动前任务',
      }
      return record.state === 'building'
    }
    return compile(record)
  }

  // 跑一条启动前任务。返回 false 表示已阻断(终态与结算都已办完),true 表示可以继续。
  // 阻断时落 build_failed 而不新增状态:准备段失败是一种失败,UI 只需要看 build.error.segment 区分段名
  async function runBeforeTask(record, plan, index) {
    const write = (text) => record.buffer.write(decorateBefore(text))
    const label = plan.name ?? `任务 ${index + 1}`
    write(`开始启动前任务 ${label}: ${plan.commandLine ?? plan.shellCommand ?? plan.command}\r\n`)
    record.beforeFlow = runBuild(ctx, plan.spec, {
      cwd: plan.cwd,
      env: record.env,
      timeoutMs: plan.timeoutMs,
      platform,
      shell,
      graceMs,
      terminateTimeoutMs,
      onOutput: write,
      onSpawn: (handle) => { record.beforeHandle = handle },
    })
    const result = await record.beforeFlow
    record.beforeHandle = null
    record.beforeFlow = null
    const verdict = {
      index,
      name: label,
      exitCode: result.exitCode ?? null,
      continueOnError: plan.continueOnError === true,
      state: result.ok ? 'ok' : result.reason === 'timeout' ? 'timeout' : 'failed',
    }
    record.beforeResults.push(verdict)
    if (result.ok) {
      write(`启动前任务 ${label} 通过\r\n`)
      return true
    }
    const error = buildErrorOf(result, record.configId, `启动前任务 ${label} `)
    write(`启动前任务 ${label} 失败: ${error.message}\r\n`)
    // 停止流程已经介入:按停止语义收尾,不产 build_failed
    if (record.state !== 'building') return false
    if (plan.continueOnError === true) {
      write(`已声明 continueOnError, 继续下一个启动前任务\r\n`)
      return true
    }
    record.beforeError = { ...error, code: `before-run/${result.reason ?? 'exit'}`, segment: 'beforeRun', name: label }
    // 快照同步落失败事实:compile 不会跑到,快照若停在 building 就会把真实原因藏起来
    record.build = {
      state: result.reason === 'timeout' ? 'timeout' : 'failed',
      exitCode: result.exitCode ?? null,
      timeoutMs: plan.timeoutMs,
      outputs: [],
      error: record.beforeError,
    }
    transition(record, 'build_failed', { reason: 'beforeRun', buildError: record.beforeError })
    await finish(record, null)
    return false
  }

  async function compile(record) {
    const plan = record.buildSpec
    // building 已由 prepare 进入;单独调用(理论上不会发生)时这里补齐,transition 同态是幂等的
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

  async function startRun({ config, spec, cwd, env, name, runtime, environment, available, build = null, before = [] }) {
    if (disposed) return { error: { code: 'registry/closed', message: '注册表已关闭' } }
    await sequencesReady
    // 准备段快照的初值:没有准备段时是 null(不进 building);有准备段时在 prepare 里被覆盖成 building
    const initial = (build === null || build === undefined) && (Array.isArray(before) ? before.length : 0) === 0
      ? null
      : { state: 'building', exitCode: null, timeoutMs: build?.timeoutMs ?? null, outputs: [], error: null }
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
      // 运行环境与容器工具链可用性在入队时冻结:启动那一刻的结论不能被之后的缓存刷新改掉
      environment: environment ?? config.environment ?? null,
      available: available ?? null,
      runtimeId: runtime?.id ?? null,
      // 准备段计划:启动前任务数组与编译计划。两者都为空时 launch 直接进 starting
      buildSpec: build,
      beforeSpecs: Array.isArray(before) ? before : [],
      beforeResults: [],
      beforeHandle: null,
      beforeFlow: null,
      beforeError: null,
      // 准备段快照:进入 building 时写 initial;编译段覆盖它的 state / error 字段。
      // 前置任务在编译之前失败时 compile 还没跑,快照若仍是 null,TOAST/REST 里就看不到失败原因
      build: initial,
      // 在途编译的句柄:停止流程据此能中止编译(否则用户点了停止,编译还在吃 CPU)
      buildHandle: null,
      buildFlow: null,
      buffer: createOutputBuffer({ runId: id, dataDir, bufferBytes: logBufferBytes }),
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
    if (record === undefined) {
      // 实例已迁移到新注册表:停止语义由当前主人执行,名额与结算都在它那边
      const successor = successors.get(runId)
      return successor === undefined
        ? { error: { code: 'registry/not-found', message: `实例不存在: ${runId}` } }
        : successor.stopRun(runId, options)
    }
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
      // 准备态(启动前任务或编译)在途:先中止在途的那一段,再等 launch 收口
      if (record.state === 'stopping' && record.handle === null && (record.beforeFlow != null || record.buildFlow !== null)) {
        record.reason = 'requested'
        for (const handle of [record.beforeHandle, record.buildHandle]) {
          if (handle === null || handle === undefined) continue
          await stop(handle, {
            graceMs: clampGrace(options.graceMs ?? record.graceMs, graceMs),
            terminateTimeoutMs,
          })
        }
        // launch 在准备段结束后看到状态已离开 building,自己 finish;这里再兜一次底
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
      // 远端容器显式清理:杀宿主侧 ssh 不会停掉远端容器,必须在这里补一刀
      if (record.remoteCleanup !== null) await record.remoteCleanup()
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
    if (record === undefined) {
      // 实例已迁走:日志尾部归当前主人,断线补齐从这里转过去
      const successor = successors.get(runId)
      if (successor === undefined) return undefined
      return successor.readPage(runId, since, limit)
    }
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

  // 把一条记录摘出本注册表:停订阅、不再出帧。缓冲不关——实例可能还在跑,日志尾部还要能读,
  // 关闭由记录的新主人或它自己的结算负责
  function detach(record) {
    records.delete(record.id)
    broadcaster.detach(record.id)
    record.unsubscribeOutput?.()
  }

  /**
   * 交出存活记录给另一个注册表(实例迁移)。返回可直接交给对方 adopt 的句柄数组。
   *
   * 只交未终结的:终态记录的结算已经办完,没有进程可迁,留下由本注册表自己回收。
   * 迁移期间本注册表不再为这些记录出帧/记账,结算也改由对方负责(见 watchExit 的 owner 分流)。
   * @param options - `{ all, to }`:all 时连终态记录一起交(注册表整体替换时用,保证列表不丢历史);
   *   to 是接班注册表,登记后本表的停止/读页请求会在实例已迁走时转给它
   */
  function handoff({ all = false, to = null } = {}) {
    const handles = []
    for (const record of [...records.values()]) {
      if (!all && isTerminal(record.state)) continue
      detach(record)
      if (to !== null && to !== undefined) successors.set(record.id, to)
      handles.push({
        record,
        holder: gate.holder(record.id),
        // 序号续接:新注册表按同一 configId 起号时不能与迁进来的实例撞 id
        sequence: { configId: record.configId, seq: Number.parseInt(String(record.id).split('#').pop(), 10) },
      })
    }
    return handles
  }

  /**
   * 接管另一个注册表交出的记录。三件事必须一起做,缺一个实例就成孤儿:
   *   1. 记录本身搬进来,退出结算与停止流程转由本注册表执行;
   *   2. 名额按原相位续接(在跑的占全局槽,排队的不占),否则并发闸门会凭空多出名额;
   *   3. 重新挂输出订阅与广播,UI 的增量帧不停。
   *
   * 名额接不住、或同 id 已被占用时拒收该条并原样退回,由调用方决定怎么处置——
   * 静默丢掉等于让 PTY 活着而没人管它。
   * @returns `{ adopted, rejected }`;rejected 里是退回的句柄
   */
  function adopt(handles) {
    const adopted = []
    const rejected = []
    for (const handle of handles ?? []) {
      const record = handle?.record
      if (record === undefined || record === null || records.has(record.id)) {
        rejected.push(handle)
        continue
      }
      const phase = isTerminal(record.state) ? null : record.state === 'queued' ? 'queued' : 'starting'
      // 名额按本注册表的默认单配置上限续接:不能用旧持有者记下的 limit,
      // 那会把"旧表放宽的值"带进新表,收紧设置就此失效
      if (phase !== null && !gate.inherit(record.id, { configId: record.configId, phase })) {
        rejected.push(handle)
        continue
      }
      const seq = handle.sequence?.seq
      if (Number.isInteger(seq)) sequences.set(record.configId, Math.max(sequences.get(record.configId) ?? 0, seq))
      // 归属路由:退出结算、停止流程、名额释放都落到本注册表
      record.owner = { settle: (target, outcome) => finish(target, outcome), stop: stopRun }
      attach(record)
      if (!isTerminal(record.state)) broadcaster.attach(record.id)
      adopted.push(record.id)
    }
    return { adopted, rejected }
  }

  /**
   * 清空运行历史:只摘已终结的记录,在跑的一个都不动。
   *
   * 摘掉的是内存里的记录,落盘日志(<dataDir>/runs/*.log)保留——历史清空不该顺手删证据。
   * 排队中的实例同样不动:它有进程要起,只是还没轮到。
   * @returns `{ cleared, kept }`:cleared 是被摘掉的 runId,kept 是保留下来的条数
   */
  function clearHistory() {
    const cleared = []
    for (const record of [...records.values()]) {
      if (!isTerminal(record.state)) continue
      detach(record)
      void record.buffer.close().catch(() => {})
      cleared.push(record.id)
    }
    return { cleared, kept: records.size }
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
      if (record !== undefined) return toJson(record)
      const successor = successors.get(runId)
      return successor === undefined ? undefined : successor.get(runId)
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
    // 实例迁移:交出 / 接管存活记录(注册表换并发上限时用,不改既有方法语义)
    handoff,
    adopt,
    // 清空运行历史:只摘终态记录,在跑与排队的不动,落盘日志保留
    clearHistory,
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
