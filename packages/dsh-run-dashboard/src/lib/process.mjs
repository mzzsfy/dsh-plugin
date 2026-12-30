// 进程生命周期:拉起、输出捕获、停止阶梯。第 5 节与第 6 节的唯一出处。
//
// 执行通道是宿主 ctx.subprocess(dsh-subprocess 的 SubprocessRuntime):
//   spawn(spec) 同步返回 SubprocessHandle,{ stdin, stdout, stderr, done, terminate, waitForExit }
//   spec 要完整给:argv / cwd / stdio / graceMs(该 seam 不套默认值)
// 终止只有 terminate() 一个动词,分层由调用方自己做(见下面的阶梯)。

import { createLogWriter } from './log-writer.mjs'
import { forwardOutput, rangeCleared } from './process-output.mjs'
import { checkExecutable, DEFAULT_STEP_TIMEOUT_MS } from './prepare.mjs'
import { decodeBytes } from './log-reader.mjs'
import { windowsScriptOf } from './targets.mjs'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// runId → Windows 本地目标留下的临时脚本路径
const scriptFiles = new Map()

// 宿主给终止程序的宽限时长:超过它,provider 自己会升级
export const PROVIDER_GRACE_MS = 5_000
export const PID_FILE_ENV = 'DSH_RD_PID_FILE'

// 每轮本地运行把自己的顶层 PID 写在这个文件里;宿主句柄不提供 PID。
const pidFileOf = (runId) => join(tmpdir(), 'dsh-rd-pids', `${String(runId).replace(/[^a-zA-Z0-9]/g, '')}-${process.pid}.pid`)

// Windows 脚本开头用同版本的 node 记下父 cmd 的 PID。
const pidPreambleOf = () => `"${process.execPath}" -e "require('node:fs').writeFileSync(process.env.${PID_FILE_ENV},String(process.ppid))" >nul 2>nul`

// 停止阶梯的默认时长:每种目标类型一个固定值。本地进程与容器的合理等待差一个量级。
export const STOP_TIMINGS = Object.freeze({
  local: { gracefulMs: 5_000, forceMs: 5_000 },
  'wsl-bare': { gracefulMs: 5_000, forceMs: 5_000 },
  wslc: { gracefulMs: 10_000, forceMs: 15_000 },
  'docker-local': { gracefulMs: 10_000, forceMs: 15_000 },
  'docker-wsl': { gracefulMs: 10_000, forceMs: 15_000 },
  'docker-remote': { gracefulMs: 10_000, forceMs: 15_000 },
  ssh: { gracefulMs: 10_000, forceMs: 15_000 },
})

export const timingsFor = (targetType) => STOP_TIMINGS[targetType] ?? STOP_TIMINGS.local

// 强停时按 PID 树补一次系统级终止:宿主的 terminate 在 Windows 上可能只覆盖它管理的范围,
// 从 shell 里脱离出去的后代不会随范围关闭。
async function hardKillTree(pid) {
  // 只杀启动时记录的子进程树;宿主自己或系统保留 PID 一律拒绝。
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      // 树杀不能把宿主终止一起卡住；超时后仍由宿主处理。
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: PROVIDER_GRACE_MS }, error => resolve(error === null))
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
    return true
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch {
      return false
    }
  }
}

// 停止尝试的结果决定退出归属，退出收尾要等这些尝试都结算。
function beginStopDecision(binding) {
  if (!binding) return null
  const deferred = Promise.withResolvers()
  const pending = (binding.stopDecisions ??= new Set())
  pending.add(deferred.promise)
  return () => {
    pending.delete(deferred.promise)
    deferred.resolve()
  }
}

export async function settleStopDecisions(binding) {
  while (binding?.stopDecisions?.size > 0) await Promise.all([...binding.stopDecisions])
}

/**
 * 进程管理器。持有 runId → 运行实例的映射,负责拉起与停止。
 * 所有对外的动作都返回结构化结果,不抛出。
 */
export function createProcessManager({ spawnProcess, resolveExecutable, carrierProbe, hasInstance, timings = timingsFor, onOutput, onExit, onAutoForceFailed, onWriterState, onFileReplaced, onFileTruncated, hardKill = hardKillTree }) {
  /** @type {Map<string, object>} */
  const handles = new Map()

  // 时间可以是按目标分组的单源表，也可以直接给当前目标的时长。
  const validTiming = (value) => {
    const timing = value?.local ?? value
    if (Number.isFinite(timing?.gracefulMs) && timing.gracefulMs > 0
      && Number.isFinite(timing?.forceMs) && timing.forceMs > 0) return timing
    return STOP_TIMINGS.local
  }

  const handleOf = (runId) => handles.get(runId) ?? null

  // Windows 本地目标的命令行落成一个临时 .cmd,再让 cmd 执行这个文件。
  // 准备阶段与主进程共用同一套物化逻辑,脚本按事务归并,事务结束统一删。
  async function materializeInvocation(runId, invocation, slot = 'main', pidFile = null) {
    if (invocation.kind !== 'windows-script') return invocation
    const dir = join(tmpdir(), 'dsh-rd-steps')
    await mkdir(dir, { recursive: true })
    const safeId = String(runId).replace(/[^a-zA-Z0-9]/g, '')
    const file = join(dir, `${safeId}-${slot}-${process.pid}-${Date.now()}.cmd`)
    await writeFile(file, windowsScriptOf(invocation.composed, pidFile === null ? null : pidPreambleOf()), 'utf8')
    const list = scriptFiles.get(runId) ?? []
    list.push(file)
    scriptFiles.set(runId, list)
    return {
      kind: 'direct',
      // /d 屏蔽注册表里的 AutoRun,避免每次启动先跑用户的自定义脚本
      argv: ['cmd', '/d', '/s', '/c', file],
      env: invocation.env,
      cwd: invocation.cwd,
    }
  }

  // 事务结束删掉它留下的临时脚本。
  // Windows 上刚被执行的 .cmd 句柄释放有延迟,删不掉就重试几次,不留垃圾。
  async function dropScriptFile(runId) {
    const files = scriptFiles.get(runId)
    if (files === undefined) return
    scriptFiles.delete(runId)
    await Promise.all(files.map((file) => rm(file, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})))
  }

  // 准备阶段专用的 writer:把 build/beforeRun 的输出写进日志文件。
  // 主进程拉起时接管同一个 writer,不能另开一个——两个 writer 各记各的写入位置会互相覆盖。
  const prepareWriters = new Map()

  function makeWriter(runId, file) {
    return createLogWriter({
      file,
      // 失败那一路把「这次失败期间丢了多少」也带上,但恢复帧的认法是恢复那一路,
      // 调用方只认 recovered 为真的那一次
      onFailure: (info, state) => onWriterState?.(runId, { failed: true, recovered: false, ...info, ...state }),
      onDropped: state => onWriterState?.(runId, { cumulative: true, ...state }),
      // 恢复信息原样传上去:空洞三键只在恢复帧上出现,丢掉它们面板就收不到缺口提示
      onRecovery: (hole, state) => onWriterState?.(runId, { failed: false, recovered: true, ...state, ...hole }),
      // 写端先发现文件被换掉:读取侧要按新文件重建,不能继续写进没人读的旧 inode
      onReplace: (info) => onFileReplaced?.(runId, info),
      onTruncate: (size, handle) => onFileTruncated?.(runId, size, handle),
    })
  }

  async function openPrepareWriter({ runId, logFile }) {
    let writer = prepareWriters.get(runId)
    if (writer !== undefined) return writer
    if (handles.has(runId)) return handles.get(runId).writer
    writer = makeWriter(runId, logFile)
    await writer.openAtEnd()
    prepareWriters.set(runId, writer)
    return writer
  }

  // 落盘成功之后把同一段原始字节交给帧通道。落盘与分发必须共用同一次写入结果:
  // 各记各的写入位置时,准备阶段的字节进了文件却没进当前代帧(共享窗口的 writtenPos 仍是 0)
  function dispatchWritten(runId, bytes, result, writer) {
    if (result.ok === false) {
      if (!(result.byteEnd > result.byteStart)) return
      bytes = bytes.subarray(0, result.byteEnd - result.byteStart)
    }
    // 旧代写端:文件被换掉之后旧句柄写进的是没人读的旧 inode,这段字节不属于当前代,
    // 推进当前窗口会把新代的写入位置顶到前面去
    if (writer?.stale?.() === true) return
    onOutput?.(runId, { byteStart: result.byteStart, byteEnd: result.byteEnd, buffer: bytes, text: decodeBytes(bytes), identity: writer.identity() })
  }

  // 准备阶段的输出追加进日志。没有 writer 时先开一个。
  async function appendOutput(runId, chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    const handle = handleOf(runId)
    const writer = handle !== null ? handle.writer : prepareWriters.get(runId)
    if (writer === undefined) return
    dispatchWritten(runId, bytes, await writer.write(bytes), writer)
  }

  // 准备阶段结束、又不拉起主进程(准备失败)时把 writer 关掉,别留着句柄
  async function closePrepareWriter(runId) {
    await dropScriptFile(runId)
    const writer = prepareWriters.get(runId)
    if (writer === undefined) return
    prepareWriters.delete(runId)
    await writer.freeze()
    await writer.close()
  }

  // 事务失败/取消:把这一段事务留下的 writer 放完、关掉,之后的输出不再进这一代
  async function releaseWriter(runId) {
    const writer = handles.get(runId)?.writer ?? prepareWriters.get(runId) ?? null
    if (writer === null) return false
    prepareWriters.delete(runId)
    await writer.freeze()
    await writer.close()
    return true
  }

  // 拉一个进程。返回 { ok, pid } 或 { ok:false, reason }
  // invocation 由 targets.mjs 组装:{kind, argv, env, cwd},五种目标同一条路径
  async function start({ runId, logFile, invocation, targetType, stopCarrier, carrierInstance, target, canStart, binding, readyMarker, onMain, onLookup, beforeSpawn }) {
    if (handles.has(runId)) return { ok: false, reason: 'already-running' }
    const file = logFile
    // 准备阶段已经开过 writer 就接管它,保证整轮输出写进同一个位置
    let writer = prepareWriters.get(runId)
    if (writer !== undefined) {
      prepareWriters.delete(runId)
    } else {
      writer = makeWriter(runId, file)
      await writer.openAtEnd()
    }

    // Windows 本地目标:命令行落成临时脚本再交给 cmd,理由见 targets.mjs
    const abortStart = async (reason, detail) => {
      await writer.close()
      await dropScriptFile(runId)
      if (pidFile !== null) await rm(pidFile, { force: true }).catch(() => {})
      return { ok: false, reason, ...(detail && { detail }) }
    }
    let pidFile = null
    if (targetType === 'local') {
      const candidate = pidFileOf(runId)
      try {
        await mkdir(join(tmpdir(), 'dsh-rd-pids'), { recursive: true })
        await rm(candidate, { force: true })
        pidFile = candidate
      } catch {
        // 记录 PID 失败只影响复制 PID 与按 PID 兜底强杀,不能拦住启动。
      }
    }
    let child
    try {
      const resolved = await materializeInvocation(runId, invocation, 'main', pidFile)
      if (pidFile !== null) {
        resolved.env = { ...resolved.env, [PID_FILE_ENV]: pidFile }
        if (process.platform !== 'win32' && resolved.kind === 'direct') {
          resolved.argv = ['sh', '-c', `echo $$ > "$${PID_FILE_ENV}"; exec "$@"`, 'dsh-rd', ...resolved.argv]
        }
      }
      if (canStart && !canStart()) return abortStart('cancelled')
      // 承载类命令由目标外壳解释；本机查找必须允许取消，即使宿主不响应信号。
      if (resolved.kind === 'direct' && resolveExecutable) {
        const problem = await checkExecutable(resolved, resolveExecutable, onLookup, DEFAULT_STEP_TIMEOUT_MS)
        if (problem) return abortStart('spawn-failed', problem)
      }
      if (beforeSpawn && !await beforeSpawn()) return abortStart('write-failed')
      if (canStart && !canStart()) return abortStart('cancelled')
      child = resolved.kind === 'ssh' ? spawnProcess(resolved) : spawnProcess({
        argv: resolved.argv,
        cwd: resolved.cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: PROVIDER_GRACE_MS,
        env: resolved.env,
      })
    } catch (error) {
      return abortStart('spawn-failed', String(error?.message ?? error))
    }

    const handle = {
      runId,
      child,
      writer,
      pidFile,
      // 这次启动的承载实例标识与目标:停止、探测、清理都靠它找回承载
      instance: carrierInstance ?? null,
      target: target ?? null,
      binding,
      // 外壳退出后仍需读完管道、等范围清空；此时再收树不能追认这次退出来自停止。
      commandExit: null,
      gracefulStarted: false,
      // 强制停止在途:同一时刻只允许一条,后来的调用并进这一条
      stopping: null,
      // 是否尝试过强制停止，不能据此判断请求仍在执行。
      forceSent: false,
      graceTimer: null,
      observation: new AbortController(),
      exited: false,
      exitCode: null,
      targetType,
      stopCarrier,
      exitWaiters: new Set(),
      probeWaiters: new Set(),
      probeResult: null,
    }
    handles.set(runId, handle)

    // 外壳先发回执再执行。直接传参的本地 SDK 没有外壳，不改写其 argv。
    const startup = readyMarker && (targetType !== 'local' || child.stdout || child.stderr) ? { marker: readyMarker, onReady: () => {
      handle.mainConfirmed = true
      return onMain(writer)
    } } : null
    const opened = !startup && onMain ? onMain(writer, true) : null
    const output = forwardOutput(child, async chunk => {
      if (opened) await opened
      if (handles.get(runId) !== handle) return
      // 首块须先入共用写队列，不能让关闭前置副本的耗时颠倒两路输出顺序。
      const first = opened && !handle.mainConfirmed
      if (first) handle.mainConfirmed = true
      await appendOutput(runId, chunk)
      if (first) await writer.finishStartup()
    }, startup)
    handle.detach = output.detach

    // 进程退出要等两条输出管道都 EOF 才算完:exit 事件先到,数据可能还在管道里。
    // 直接 detach 会销毁管道,把最后的输出丢掉(短命进程最明显)。
    // 退出判据:命令退出、管道读到 EOF、且宿主的管理范围清空。
    // 只看命令退出是不够的——命令是 cmd 时,它拉起的子进程还活着、还握着管道,
    // 管道永远等不到 EOF,记录就会停在「停止处理中」。
    let drained = false
    let rangeIsEmpty = false
    const settleIfReady = () => {
      if (!drained || handle.commandExit === null || rangeIsEmpty === false) return
      finish(handle.commandExit.code, handle.commandExit.signal)
    }
    void Promise.all([output.done, opened]).then(() => {
      drained = true
      settleIfReady()
    })

    const finish = (code, signal) => {
      if (handle.exited) return
      handle.exited = true
      handle.exitCode = code
      // 先把退出事实交给本轮绑定，关闭日志期间就可能有并发探测。
      if (binding) binding.exitCode = code
      notifyProbes(handle, { state: 'exited', code })
      clearTimeout(handle.graceTimer)
      handle.graceTimer = null
      handles.delete(runId)
      void dropScriptFile(runId)
      if (handle.pidFile !== null) void rm(handle.pidFile, { force: true }).catch(() => {})
      // 先把排队中的写入放完、关好文件,再通知调用方:
      // 收到通知的一方会立刻去读日志,晚一步就看不到尾巴
      handle.finishing = Promise.resolve(writer.freeze())
        .then(() => writer.close())
        .finally(async () => {
          output.detach()
          // 先让调用方把终态落好,再唤醒等退出的人:
          // 他们醒来时会去读记录,读到的必须是落好的结果
          try {
            await settleStopDecisions(binding)
            // 退出码拿不到时原样传 null,由记录层统一归一为 UNKNOWN_EXIT_CODE
            await onExit?.(runId, { code: code ?? null, signal: signal ?? null, handle })
          } finally {
            for (const waiter of [...handle.exitWaiters]) waiter({ ok: true })
            handle.exitWaiters.clear()
          }
        })
    }

    // 退出事实先记下来,等管道读干净再收尾
    const onExited = (code, signal) => {
      handle.commandExit ??= { code, signal }
      settleIfReady()
    }
    const rejected = async error => {
      if (targetType === 'local' && !handle.commandExit && !handle.mainConfirmed) {
        handle.spawnError = String(error?.message ?? error)
        output.detach()
        if (opened) {
          try {
            await opened
            await writer.finishStartup(bytes => handles.get(runId) === handle && appendOutput(runId, bytes))
          } catch (restoreError) { process.emitWarning(restoreError) }
        }
      }
      onExited(null, String(error?.code ?? 'spawn-failed'))
    }

    // done 是宿主给的命令退出事实;spawn 本身失败时它会 reject
    child.done.then(
      (outcome) => onExited(outcome?.exitCode ?? null, outcome?.signal ?? null),
      rejected,
    )
    // 限时的是每个调用方的等待，不是进程树的寿命。失联也保留句柄供停止使用。
    handle.observeRange = async () => {
      handle.probeResult = null
      const empty = await rangeCleared(child, handle.observation.signal)
      if (handle.exited || handle.observation.signal.aborted) return
      if (!empty) return notifyProbes(handle, { state: 'unknown', code: null, reason: 'probe-error' })
      rangeIsEmpty = true
      settleIfReady()
    }
    void handle.observeRange()
    return { ok: true, opened }
  }

  // 终止与观察必须指向宿主创建的同一范围。PID 可能已复用，不能用历史快照补杀。
  function terminateChild(child) {
    if (child.terminate() === false) throw new Error('宿主拒绝终止')
  }

  // 已经在退出流程里的进程不再给出 PID,避免拿旧编号误杀复用的进程。
  async function pidOfHandle(handle) {
    if (handle === null || handle.exited || handle.commandExit !== null) return null
    if (handle.pidFile === null) return null
    try {
      const pid = Number((await readFile(handle.pidFile, 'utf8')).trim())
      return Number.isInteger(pid) && pid > 1 && pid !== process.pid ? pid : null
    } catch {
      return null
    }
  }

  async function sendStop(handle, force, userStop) {
    if (handle.stopCarrier) {
      const accepted = await handle.stopCarrier(force, userStop && !handle.commandExit, handle)
      // 引擎已接受停止时等原客户端回传退出码，不能用主动断线覆盖真实退出。
      if (accepted || handle.binding?.stopAccepted || handle.exited || handleOf(handle.runId) !== handle || (!force && handle.forceSent)) return
    }
    // SSH 需要接收远端退出回执；终止容器客户端也不是容器本身收到了停止命令。
    if (handle.targetType === 'ssh') return
    const localStop = userStop && !handle.commandExit && !handle.stopCarrier
    const endStopDecision = localStop ? beginStopDecision(handle.binding) : null
    let failed = null
    // Windows 本地宿主 terminate 会直接结束 Job 内的顶层进程。逃出 Job 的后代只有
    // 在顶层还活着时才能按 PID 树找到,所以杀树必须先于 terminate。
    let treeAttempted = false
    let killed = false
    try {
      if (handle.targetType === 'local' && process.platform === 'win32' && handle.commandExit === null
        && handle.pidFile !== null && existsSync(handle.pidFile)) {
        const pid = await pidOfHandle(handle)
        if (pid !== null && handle.commandExit === null) {
          treeAttempted = true
          try {
            killed = await hardKill(pid)
          } catch {
            killed = false
          }
          if (killed && localStop && handle.binding) handle.binding.stopAccepted = true
        }
      }
      try {
        terminateChild(handle.child)
      } catch (error) {
        failed = error
      }
      if (failed === null && localStop && handle.binding) handle.binding.stopAccepted = true
      if (!treeAttempted && force === true && handle.targetType === 'local' && handle.commandExit === null) {
        const pid = await pidOfHandle(handle)
        if (pid !== null && handle.commandExit === null) {
          try {
            killed = await hardKill(pid)
          } catch {
            killed = false
          }
          if (killed && localStop && handle.binding) handle.binding.stopAccepted = true
        }
      }
      if (failed !== null && !killed) throw failed
    } finally {
      endStopDecision?.()
    }
  }

  // 优雅停止:发起终止,超时自动升级为强制停止
  async function stopGracefully(runId) {
    const handle = handleOf(runId)
    if (handle === null) return { ok: false, reason: 'not-running' }
    // 强制停止已经在执行:优雅停止没有意义,调用方按「强制停止已经在执行中」处理
    if (handle.stopping !== null) return { ok: false, reason: 'already-stopping' }
    if (handle.gracefulStarted) return { ok: false, reason: 'already-stopping' }
    handle.gracefulStarted = true
    const timing = validTiming(timings(handle.targetType))
    // 等承载回执或调用终止回调期间，显式强停可能已接管，不能再补发信号或重开计时。
    const superseded = () => handle.forceSent || handle.exited || handleOf(runId) !== handle
    try {
      await sendStop(handle, false, true)
    } catch (error) {
      if (superseded()) return { ok: true }
      return { ok: false, reason: 'signal-failed', detail: String(error?.message ?? error) }
    }
    // 超时自动升级为强制停止。这一条不取消重启意图,重启事务继续等旧实例退出
    // 截止时刻同时记在句柄上:调用方要在阻塞到期那一刻判断升级有没有发生
    if (superseded()) return { ok: true }
    handle.gracefulDeadline = Date.now() + timing.gracefulMs
    handle.graceTimer = setTimeout(() => {
      handle.gracefulDeadline = null
      if (handleOf(runId) !== handle) return
      void forceStop(runId, { userStop: true }).then(result => {
        // 自动升级没有等待结果的调用方。旧进程已退出或已换代时，迟到的失败不再生效。
        if (result.ok || handle.exited || handleOf(runId) !== handle) return
        return onAutoForceFailed?.(runId, { handle, result })
      }).catch(error => process.emitWarning(error))
    }, timing.gracefulMs)
    handle.graceTimer.unref?.()
    return { ok: true }
  }

  // 强制停止。返回 { ok:true }(确认退出)/ { ok:false, reason:'force-timeout' } /
  // { ok:false, reason:'not-running' }(不在管理里)/ { ok:false, reason:'signal-failed' }。
  // 已经在执行的那一条强制停止在途时,后来的调用并进它,不另发信号、不另开探测
  async function forceStop(runId, { userStop = false } = {}) {
    const handle = handleOf(runId)
    if (handle === null) return { ok: false, reason: 'not-running' }
    if (handle.stopping !== null) return handle.stopping
    // 先登记再发信号，终止回调同步重入时也只能加入这次操作。
    const inFlight = Promise.withResolvers()
    handle.stopping = inFlight.promise
    if (userStop) retryObservation(runId)
    inFlight.resolve(runForceStop(runId, handle, userStop))
    try {
      return await inFlight.promise
    } finally {
      handle.stopping = null
    }
  }

  async function runForceStop(runId, handle, userStop) {
    clearTimeout(handle.graceTimer)
    handle.graceTimer = null
    handle.gracefulDeadline = null
    try {
      handle.forceSent = true
      await sendStop(handle, true, userStop)
    } catch (error) {
      return { ok: false, reason: 'signal-failed', detail: String(error?.message ?? error) }
    }
    // 发信回执可能晚于命令退出。此时句柄已从索引移除，但仍须等原退出回调核实承载。
    if (!handle.finishing && (handle.exited || handleOf(runId) !== handle)) return { ok: true }
    const timing = validTiming(timings(handle.targetType))
    return new Promise((resolve) => {
      let settled = false
      const settle = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        handle.exitWaiters.delete(settle)
        resolve(result)
      }
      const timer = setTimeout(() => settle({ ok: false, reason: 'force-timeout' }), timing.forceMs)
      timer.unref?.()
      if (handle.finishing) {
        handle.finishing.then(() => settle({ ok: true }), () => settle({ ok: false, reason: 'signal-failed' }))
      } else {
        // 多个调用可能同时等同一个进程退出:用集合,别让后来的覆盖掉先来的
        handle.exitWaiters.add(settle)
      }
    })
  }

  // 轮询不新建宿主观察；只有已失败的观察允许显式重试。
  function retryObservation(runId) {
    const handle = handleOf(runId)
    if (handle?.probeResult?.reason !== 'probe-error') return false
    void handle.observeRange()
    return true
  }

  function notifyProbes(handle, result) {
    handle.probeResult = result
    for (const wake of handle.probeWaiters) wake(result)
    handle.probeWaiters.clear()
  }

  // 进程有没有退出、退出码是什么。宿主会话边界里的「探测」与 60 秒到期时的三分都用它:
  //   'running' 管理里还有这个进程,而且宿主报告它还在
  //   'exited'  本宿主观察到这一代的进程已退出
  //   'unknown' 问不出结论(等待超时、宿主报错)
  async function probeExit(runId, timeoutMs) {
    const handle = handleOf(runId)
    if (handle === null) {
      // 本代退出后先移除句柄再推进终态。新宿主没有实例，不能凭句柄缺失作同样推断。
      if (hasInstance?.(runId)) return { state: 'exited', code: null }
      return { state: 'unknown', code: null, reason: '宿主已重启，无法确认旧进程是否退出' }
    }
    if (handle.exited) return { state: 'exited', code: handle.exitCode }
    if (handle.probeResult !== null) return handle.probeResult
    const timeout = { state: 'unknown', code: null, reason: 'probe-timeout' }
    if (timeoutMs <= 0) return timeout
    return new Promise((resolve) => {
      const wake = (result) => {
        clearTimeout(timer)
        handle.probeWaiters.delete(wake)
        resolve(result)
      }
      const timer = setTimeout(() => wake(timeout), timeoutMs)
      timer.unref?.()
      handle.probeWaiters.add(wake)
    })
  }

  // 复核与停止共用原始绑定，保留首次核实的引擎标识。
  async function carrierState(binding) {
    return carrierProbe(binding)
  }

  // 放弃确认:解除对进程的监听,停止收集输出,不改记录
  async function abandon(runId) {
    const handle = handleOf(runId)
    if (handle === null) {
      await closePrepareWriter(runId)
      return { ok: true }
    }
    clearTimeout(handle.graceTimer)
    handle.observation.abort()
    handle.exited = true
    notifyProbes(handle, { state: 'exited', code: handle.exitCode })
    // 不再收输出:先销毁管道,再把已经进队列的写入放完
    handle.detach?.()
    handles.delete(runId)
    void dropScriptFile(runId)
    if (handle.pidFile !== null) void rm(handle.pidFile, { force: true }).catch(() => {})
    // 放弃确认也要叫醒等退出的人,否则他们的 Promise 永远挂着
    for (const waiter of [...handle.exitWaiters]) waiter({ ok: true })
    handle.exitWaiters.clear()
    await handle.writer.freeze()
    await handle.writer.close()
    return { ok: true }
  }

  // 卸载时全部回收。顺序:先终止,等子进程真的退出,兜底再 detach 一次。
  async function stopAll() {
    const ids = [...handles.keys()]
    const waits = []
    for (const runId of ids) {
      const handle = handleOf(runId)
      if (handle === null) continue
      clearTimeout(handle.graceTimer)
      if (handle.stopping === null) {
        if (handle.stopCarrier) waits.push(Promise.resolve(handle.stopCarrier()).catch(() => {}))
        try {
          terminateChild(handle.child)
        } catch {
          // 仍按未确认处理，不能阻断其他命令的回收。
        }
      }
      if (handle.probeResult?.state === 'unknown') continue
      const waiter = new Promise((resolve) => {
        const settle = () => {
          clearTimeout(timer)
          handle.exitWaiters.delete(settle)
          resolve()
        }
        const timer = setTimeout(settle, PROVIDER_GRACE_MS)
        handle.exitWaiters.add(settle)
      })
      waits.push(waiter)
    }
    await Promise.all(waits)
    for (const runId of [...handles.keys()]) {
      const handle = handles.get(runId)
      if (!handle) continue
      handle.observation.abort()
      handle.exited = true
      notifyProbes(handle, { state: 'unknown', code: null, reason: 'probe-timeout' })
      handle.detach?.()
      await handle.writer.freeze()
      await handle.writer.close()
      for (const waiter of handle.exitWaiters) waiter({ ok: false, reason: 'force-timeout' })
      handle.exitWaiters.clear()
      handles.delete(runId)
      await dropScriptFile(runId)
      if (handle.pidFile !== null) await rm(handle.pidFile, { force: true }).catch(() => {})
    }
  }

  return {
    start,
    materializeInvocation,
    dropScriptFile,
    openPrepareWriter,
    appendOutput,
    closePrepareWriter,
    releaseWriter,
    stopGracefully,
    forceStop,
    retryObservation,
    probeExit,
    carrierState,
    // 强制停止在途?(alreadyStopping 的判据:不用等,已经在强制停止)
    isStoppingByForce: (runId) => handleOf(runId)?.stopping != null,
    pidOf: (runId) => pidOfHandle(handleOf(runId)),
    stopDeadlineOf: (runId) => handleOf(runId)?.gracefulDeadline ?? null,
    abandon,
    stopAll,
    handleOf,
    isRunning: (runId) => handles.has(runId),
    activeCount: () => handles.size,
    writerOf: runId => handles.get(runId)?.writer ?? prepareWriters.get(runId) ?? null,
  }
}
