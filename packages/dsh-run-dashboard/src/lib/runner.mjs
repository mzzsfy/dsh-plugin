// 启动与停止一条运行实例。进程真身是宿主 ctx.subprocess.spawnTerminal(真 PTY),不用 ctx.shell。
// 三条平台约束来自 PROBE-RESULTS.md P1,是硬边界而不是防御性判断:
//   1. 停止只用 signalForeground('SIGINT')(Windows 实现为向 PTY 写 ^C),SIGTERM 在 Windows PTY
//      上根本不送达,所以这里从不出手 SIGTERM;
//   2. handle.pid 在 Windows 恒为 0,不拿它做任何身份或存活判定;
//   3. inspectActivity() 在 Windows 恒为 unknown,不用它判就绪或判存活。
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import { buildLaunch, createBatchScriptPath, writeBatchScript } from './command.mjs'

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
 * @param options - `{ cwd, env, platform, shell, graceMs, terminateTimeoutMs }`
 * @returns `{ handle, file, argv }`;构造失败返回 `{ error }`
 */
export async function start(ctx, spec, {
  cwd,
  env = {},
  platform = process.platform,
  shell,
  graceMs = DEFAULT_GRACE_MS,
  terminateTimeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS,
} = {}) {
  const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : undefined
  if (typeof subprocess?.spawnTerminal !== 'function') {
    return { error: { code: 'runner/channel', message: '宿主缺 subprocess.spawnTerminal 能力' } }
  }
  const scriptPath = platform === 'win32' ? createBatchScriptPath() : undefined
  const launch = buildLaunch(spec, { platform, shell, scriptPath })
  if (launch.error !== undefined) return { error: launch.error }
  let scriptWritten = false
  try {
    if (launch.script !== undefined) {
      await writeBatchScript(scriptPath, launch.script)
      scriptWritten = true
    }
    // 句柄自己的 lifecycle 不设超时:超时交给 stop() 的阶梯控制,这里的 graceMs 只是宿主的清理宽限
    void terminateTimeoutMs
    const handle = await subprocess.spawnTerminal({
      argv: launch.argv,
      cwd,
      env,
      cols: PTY_COLS,
      rows: PTY_ROWS,
      terminalType: PTY_TERMINAL_TYPE,
      // 一条命令执行完即退:done 结算就是任务结束,不要交互式 shell 的生命周期观测
      shellActivity: false,
      graceMs: TERMINATE_GRACE_MS,
    })
    const cleanup = () => { if (scriptWritten) void rm(scriptPath, { force: true }).catch(() => {}) }
    handle.done.then(cleanup, cleanup)
    return { handle, file: launch.file, argv: launch.argv, shell: launch.file, commandLine: launch.commandLine }
  } catch (error) {
    if (scriptWritten) await rm(scriptPath, { force: true }).catch(() => {})
    return { error: { code: 'runner/spawn', message: `启动失败: ${String(error && error.message || error)}` } }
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
