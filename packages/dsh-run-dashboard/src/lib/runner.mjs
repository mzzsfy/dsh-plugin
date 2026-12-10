// 启动与停止一条运行实例。进程真身是宿主 ctx.subprocess.spawnTerminal(真 PTY),不用 ctx.shell。
// 三条平台约束来自 PROBE-RESULTS.md P1,是硬边界而不是防御性判断:
//   1. 停止只用 signalForeground('SIGINT')(Windows 实现为向 PTY 写 ^C),SIGTERM 在 Windows PTY
//      上根本不送达,所以这里从不出手 SIGTERM;
//   2. handle.pid 在 Windows 恒为 0,不拿它做任何身份或存活判定;
//   3. inspectActivity() 在 Windows 恒为 unknown,不用它判就绪或判存活。
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import { buildLaunch, createBatchScriptPath, resolveShell, writeBatchScript } from './command.mjs'
import { buildBareCommandLine, buildEnvironmentLaunch, buildWindowsCarrier, KIND_LOCAL, KIND_WSL_BARE, stopRemoveArgv } from './environment.mjs'

export const LOCAL_KIND = KIND_LOCAL
// 停止之后清容器:远端形态的容器不随宿主侧 ssh 进程消失,必须显式删
export const REMOVE_TIMEOUT_MS = 15000

// 层级 1 窗口。Windows 上 cmd 不把 ^C 交给子进程,这一层基本必然超时后进 terminate,
// 所以窗口取"够真能收 SIGINT 的进程反应"的量级,不能按人的耐心给几秒。
export const DEFAULT_GRACE_MS = 1000
export const DEFAULT_TERMINATE_TIMEOUT_MS = 8000
export const TERMINATE_GRACE_MS = 1000
// 停止阶梯的轮询粒度:等 done 结算时按这个间隔复查,避免长 sleep 把级别窗口撑大
export const POLL_MS = 50
export const PTY_COLS = 120
export const PTY_ROWS = 30
export const PTY_TERMINAL_TYPE = 'xterm-256color'
// .bat 载体必须 CRLF:cmd 对只有 LF 的批处理会把整个文件当一行
const CRLF = String.fromCharCode(13, 10)

// 只导出这一条:停止阶梯里没有任何地方需要 SIGTERM
export const STOP_SIGNAL = 'SIGINT'
// cmd 在批处理载体里收到 ^C 会先问 "Terminate batch job (Y/N)?"。没人回答就一直挂着,
// 于是层级 1 永远等不到 done。停止窗口里见到这句就用它回答,让批处理主动退出。
export const INTERRUPT_PROMPT = 'Terminate batch job'
export const INTERRUPT_ANSWER = 'Y\r'

const delay = (ms) => sleep(ms, undefined, { ref: false })

// done 结算记:abort 之后 done 仍会晚到,SIGINT 阶段不能因此被拖成一直等
const settle = (promise) => Promise.resolve(promise).then(
  (value) => ({ status: 'fulfilled', value }),
  (reason) => ({ status: 'rejected', reason }),
)

/**
 * 起一条 run。
 * @param ctx - 宿主上下文;执行通道按使用点从 ctx.get('subprocess') 取,不缓存
 * @param spec - `{ command, args[] }` 或 `{ shellCommand }`(已展开变量)
 * @param options - `{ cwd, env, platform, shell, graceMs, terminateTimeoutMs, environment, available, containerId }`
 *   environment 缺省或 kind=local 时与引入容器环境之前完全一致;
 *   容器环境(environment.mjs)在构造期就展开成完整 argv,非本地宿主(Windows)上另经 .bat 载体分层。
 * @returns `{ handle, file, argv, commandLine, container?, name?, kind?, cleanup? }`;构造失败返回 `{ error }`
 */
export async function start(ctx, spec, {
  cwd,
  env = {},
  platform = process.platform,
  shell,
  graceMs = DEFAULT_GRACE_MS,
  terminateTimeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS,
  environment,
  available,
  containerId = '',
} = {}) {
  const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  if (typeof subprocess?.spawnTerminal !== 'function') {
    return { error: { code: 'runner/channel', message: '宿主缺 subprocess.spawnTerminal 能力' } }
  }
  // 环境构造失败(缺二进制、缺 image、挂载源不是绝对路径)是启动拒绝理由,绝不回落本机跑
  const described = buildEnvironmentLaunch(environment, spec, { platform, workspace: cwd, env, available, containerId })
  if (described.error !== undefined) return { error: described.error }
  const prepared = platform === 'win32' ? prepareWindows(described, spec, { shell }) : preparePosix(described, spec, { shell })
  if (prepared.error !== undefined) return { error: prepared.error }
  const scriptPath = prepared.scriptPath
  let scriptWritten = false
  try {
    if (scriptPath !== undefined) {
      await writeBatchScript(scriptPath, prepared.script)
      scriptWritten = true
    }
    // 句柄自己的 lifecycle 不设超时:超时交给 stop() 的阶梯控制,这里的 graceMs 只是宿主的清理宽限
    void terminateTimeoutMs
    const handle = await subprocess.spawnTerminal({
      argv: prepared.argv,
      cwd,
      // 环境变量逐启动一份:容器载体要把整条容器命令行放进变量,不能污染调用方传进来的对象
      env: { ...env, ...prepared.env },
      cols: PTY_COLS,
      rows: PTY_ROWS,
      terminalType: PTY_TERMINAL_TYPE,
      // 一条命令执行完即退:done 结算就是任务结束,不要交互式 shell 的生命周期观测
      shellActivity: false,
      graceMs: TERMINATE_GRACE_MS,
    })
    const cleanup = () => { if (scriptWritten) void rm(scriptPath, { force: true }).catch(() => {}) }
    handle.done.then(cleanup, cleanup)
    // 远端容器在容器退出之后由远端 shell 自己删(清容命令已拼在 ssh 的远端命令行尾部,见 environment.mjs);
    // 这里再补一道,只为覆盖"docker run 被中断、远端尾部没执行到"的路径——删不存在的容器是 no-op
    if (described.remote !== undefined) {
      const settleRemove = () => { void removeOnExit(described, subprocess) }
      handle.done.then(settleRemove, settleRemove)
    }
    return {
      handle,
      file: prepared.file,
      argv: prepared.report.argv,
      commandLine: prepared.report.commandLine,
      kind: described.kind,
      ...(described.kind === KIND_LOCAL
        ? {}
        : { container: described.container, name: described.name, cleanup: described.kind === 'docker-remote' ? remoteCleanup(described, subprocess) : undefined }),
    }
  } catch (error) {
    if (scriptWritten) await rm(scriptPath, { force: true }).catch(() => {})
    return { error: { code: 'runner/spawn', message: `启动失败: ${String(error && error.message || error)}` } }
  }
}

// posix:本地环境照旧交给宿主 shell 的 -c;容器环境直接 exec argv,中间没有 shell
function preparePosix(described, spec, { shell }) {
  if (described.kind === KIND_LOCAL) {
    // buildLaunch 只认命令描述符:本地环境的命令语义完全不变,仍传原始 spec
    const launch = buildLaunch(spec, { platform: 'posix', shell })
    if (launch.error !== undefined) return launch
    return localPlan(launch, {})
  }
  return { file: described.argv[0], argv: [...described.argv], env: {}, report: { argv: [described.consoleLine], commandLine: described.consoleLine } }
}

/**
 * docker-remote 的停止清理:`<ssh ...> -- docker rm -f <name>`。
 *
 * 远端容器在宿主侧 ssh 进程被杀之后**仍在跑**(docker run 无 tty,不共享会话信号,见 environment.mjs),
 * 所以停止流程的最后一件事必须落在远端。这里返回的执行器挂在启动结果上,由调用方在 stop() 之后调用。
 * 清理本身只用一次 ssh 调用,超时由 removeTimeoutMs 收敛:清理失败要如实回原因,不能静默吞掉。
 * @returns `(options?) => Promise<{ ok, code?, error? }>`
 */
function remoteCleanup(described, subprocess) {
  return async ({ timeoutMs = REMOVE_TIMEOUT_MS } = {}) => {
    const planned = stopRemoveArgv({ kind: described.kind, host: described.remote?.host, name: described.name })
    if (planned.ok !== true) return { ok: false, error: planned.message }
    // 清理是"一次性命令",不占 PTY 交互:用 spawnTerminal 的统一通道保持宿主适配面只有一个
    let handle
    try {
      handle = await subprocess.spawnTerminal({
        argv: planned.argv,
        cwd: undefined,
        env: {},
        cols: PTY_COLS,
        rows: PTY_ROWS,
        terminalType: PTY_TERMINAL_TYPE,
        shellActivity: false,
        graceMs: TERMINATE_GRACE_MS,
      })
    } catch (error) {
      return { ok: false, error: `远端清理启动失败: ${String(error && error.message || error)}` }
    }
    const race = await Promise.race([
      Promise.resolve(handle.done).then(
        (value) => ({ settled: true, value }),
        () => ({ settled: true, value: null }),
      ),
      delay(timeoutMs).then(() => ({ settled: false })),
    ])
    if (!race.settled) {
      // 超时同样要走停止阶梯,否则清理进程会留在宿主里
      try { await stop(handle, { graceMs: DEFAULT_GRACE_MS, terminateTimeoutMs: TIMEOUT_CLEANUP_GRACE }) } catch { /* 已退出 */ }
      return { ok: false, error: `远端容器清理超时 ${timeoutMs}ms` }
    }
    const exitCode = Number(race.value?.exitCode ?? NaN)
    return { ok: Number.isNaN(exitCode) || exitCode === 0, code: Number.isNaN(exitCode) ? null : exitCode }
  }
}

const TIMEOUT_CLEANUP_GRACE = 2000

/**
 * 远端容器的退出清容。ssh 的远端命令行尾部已经拼了 `docker rm -f <name>`(见 environment.mjs),
 * 正常退出时远端 shell 自己就清完了;这里再加一道是因为 docker run 被中断时远端 shell 收不到退出码,
 * 尾部那条命令不会执行。删一个不存在的容器是 no-op,所以两道清理可以并存。
 * 失败只记日志:清容失败不该再改一次任务状态。
 */
async function removeOnExit(described, subprocess) {
  try {
    const planned = stopRemoveArgv({ kind: described.kind, host: described.remote?.host, name: described.name })
    if (planned.ok !== true) return
    const cleanupHandle = await subprocess.spawnTerminal({
      argv: planned.argv,
      cwd: undefined,
      env: {},
      cols: PTY_COLS,
      rows: PTY_ROWS,
      terminalType: PTY_TERMINAL_TYPE,
      shellActivity: false,
      graceMs: TERMINATE_GRACE_MS,
    })
    void cleanupHandle.done
  } catch {
    // 清容失败不改任务状态:下一次启动按容器名复用同一个名字,并不会因此冲突
  }
}

// 本地环境的启动计划:env 原样透传(调用方本来就传了一份,v 依赖它),只有载体才追加变量
function localPlan(launch, extraEnv, extra = {}) {
  return {
    file: launch.file,
    argv: launch.argv,
    env: extraEnv,
    ...extra,
    report: { argv: launch.argv, commandLine: launch.commandLine },
  }
}

/**
 * Windows:本地环境保持原路径(cmd 单参数或 .bat 载体);容器环境一律走 .bat 载体,
 * 正文用变量承载整条容器命令行(见 environment.mjs buildWindowsCarrier 的实测依据)。
 * 裸机 run 另走 buildBareCommandLine:它的 `--exec` 只收一条命令行,承载粒度是"整段"而不是"逐 token"。
 */
function prepareWindows(described, spec, { shell }) {
  const scriptPath = createBatchScriptPath()
  if (described.kind === KIND_LOCAL) {
    const launch = buildLaunch(spec, { platform: 'win32', shell, scriptPath })
    if (launch.error !== undefined) return launch
    return {
      file: launch.file,
      argv: launch.argv,
      env: {},
      ...(launch.script === undefined ? {} : { script: launch.script, scriptPath }),
      report: { argv: launch.argv, commandLine: launch.commandLine },
    }
  }
  const carrier = described.kind === KIND_WSL_BARE ? buildBareCommandLine(described.argv) : buildWindowsCarrier(described.argv)
  // 承载构造失败就早退:继续往下拼脚本会读到 undefined 的 lines/env 再抛裸 TypeError
  if (carrier.error !== undefined) return { error: carrier.error }
  const file = resolveShell(shell, 'win32')
  return {
    file,
    // 载体只经脚本落盘执行:命令文本不进任何 argv 元素,引号不需要再过 node-pty 的转义层
    argv: [file, '/d', '/s', '/c', scriptPath],
    env: { ...carrier.env },
    script: `${carrier.lines.join(CRLF)}${CRLF}`,
    scriptPath,
    report: { argv: [described.consoleLine], commandLine: described.consoleLine },
  }
}

/**
 * 停止阶梯(PROBE P1):
 *   1. signalForeground('SIGINT'),等 graceMs
 *   2. terminate(),等 terminateTimeoutMs
 *   3. 仍未结束 → 标记 killed,并把 handle.done 的结算交给注册表的对账补收
 *
 * 宿主实测(Windows,0.2.2-rc.5)的坑,阶梯必须自己吃掉:
 *   - cmd 起 node 时 ^C 只让 cmd 回到提示符,node 继续跑,done 不结算,所以层级 1 在 Windows
 *     上多半是空转,graceMs 必须小;对真能收 SIGINT 的进程(例如直接起的 node)它才有用;
 *   - cmd 若真的弹 "Terminate batch job (Y/N)?" 没人回答会一直挂着,这一层由应答钩子解决;
 *   - terminate() 清理完进程树后可能抛 `terminal cleanup failed; surviving pid: 0`(顶层 shell 已退出,
 *     只剩那个恒为 0 的 pid 快照),而 done 依旧不结算。
 * 所以 terminate 抛错不能当成"还没停",那一级照样按时收束;绝不拿 pid=0 做任何判定。
 * @returns `{ state: 'stopped' | 'killed' | 'none', lastTier, signalDelivered, note? }`
 */
export async function stop(handle, { graceMs = DEFAULT_GRACE_MS, terminateTimeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS } = {}) {
  if (handle === null || handle === undefined) return { state: 'none', lastTier: 0, signalDelivered: false }
  // done 可能在调用前就已结算:settle 返回的记录直接驱动后续判定,
  // 已结束的实例不投任何信号,第 4 级也不能把它当成"仍在跑"
  let outcome = await Promise.race([settle(handle.done), delay(0).then(() => null)])
  const markSettled = settle(handle.done)
  if (outcome === null) {
    // 尚未结算:等第一级窗口时由这个 promise 推进 outcome
    void markSettled.then((value) => { if (value.status === 'fulfilled') outcome = value })
  }
  const isSettled = () => outcome !== null && outcome.status === 'fulfilled'

  // 每一级都只等各自的时间窗:先看 done 是否已结算,再按级推进,不把等待叠成一串
  const waitFor = async (ms) => {
    const until = Date.now() + ms
    while (!isSettled() && Date.now() < until) await delay(Math.min(POLL_MS, until - Date.now()))
    return isSettled()
  }

  let lastTier = 0
  let signalDelivered = false
  let releasePrompt = () => {}
  if (!isSettled()) {
    lastTier = 1
    // 先挂上提示应答,再投信号:cmd 收到 ^C 后可能立刻打印提问
    releasePrompt = answerInterruptPrompt(handle)
    signalDelivered = await deliverInterrupt(handle)
    if (await waitFor(graceMs)) {
      releasePrompt()
      return { state: 'stopped', lastTier, signalDelivered }
    }
  }
  releasePrompt()
  let note
  if (!isSettled()) {
    lastTier = 2
    try {
      await handle.terminate()
    } catch (error) {
      note = `terminate 抛错: ${String(error && error.message || error)}`
    }
    if (await waitFor(terminateTimeoutMs)) return { state: 'stopped', lastTier, signalDelivered }
  }
  // 第 3 级:标记 killed。done 之后若结算,注册表的对账会把它补成停止事实
  if (isSettled()) return { state: 'stopped', lastTier, signalDelivered }
  return { state: 'killed', lastTier: 3, signalDelivered, ...(note === undefined ? {} : { note }) }
}

async function deliverInterrupt(handle) {
  try {
    await handle.signalForeground(STOP_SIGNAL)
    return true
  } catch {
    // 前台组解析不到(例如命令尚未起来)时直接进下一级 terminate
    return false
  }
}

/**
 * 盯住停止窗口里的输入流,见到批处理的 ^C 提问就回答一次。
 * 输出流是只读的:这里只挂监听,不消费也不缓存,日志缓冲那一侧照常收到同样内容。
 * @returns 摘除监听的函数
 */
function answerInterruptPrompt(handle) {
  const stream = handle.output
  if (typeof stream?.on !== 'function' || typeof handle.write !== 'function') return () => {}
  let answered = false
  const onData = (chunk) => {
    if (answered) return
    if (!String(chunk).includes(INTERRUPT_PROMPT)) return
    answered = true
    // 应答失败不影响阶梯:下一级 terminate 仍然兜底
    Promise.resolve(handle.write(INTERRUPT_ANSWER)).catch(() => {})
  }
  stream.on('data', onData)
  return () => {
    if (typeof stream.off === 'function') stream.off('data', onData)
  }
}

/**
 * 对账观测:判断"状态说 running 但进程已结束"。
 * 判据只用两项:done 是否已结算;inspectForeground() 返回 undefined 表示前台无进程。
 * 抛错一律当"不知道"返回 unknown,不动记录——宁可多转一轮,不能把真在跑的服务判死。
 * @returns `{ state: 'exited' | 'alive' | 'unknown', outcome? }`
 */
export async function observe(handle) {
  try {
    const result = await Promise.race([settle(handle.done), delay(0).then(() => null)])
    if (result !== null && result.status === 'fulfilled') return { state: 'exited', outcome: result.value }
    if (result !== null && result.status === 'rejected') return { state: 'exited', outcome: null }
    const foreground = await handle.inspectForeground()
    return foreground === undefined ? { state: 'exited', outcome: null } : { state: 'alive' }
  } catch {
    return { state: 'unknown' }
  }
}
