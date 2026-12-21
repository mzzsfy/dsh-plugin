// 准备阶段:build 与 beforeRun。第 5 节的唯一出处。
//
// 有序步骤按计划执行；旧配置先 build 后 beforeRun，最后才拉起主命令。
// 一条命令的退出码非 0,或跑到自己的超时上界,就是失败;被信号终止按非 0 算。
// 超时之后先终止整棵进程树,再落失败终态——只放弃等待的话,旧的构建进程还在目标里占端口。
//
// 计时一律走单调时钟(clock.mjs):准备步骤的默认超时、build 的 timeoutMs、杀树上界都在
// 第 13 节的单调清单里,宿主休眠不流逝,系统时钟回拨不影响判定。

import { monotonicNow } from './clock.mjs'
import { forwardOutput, rangeCleared } from './process-output.mjs'

// 准备步骤的默认超时。省略 timeoutMs 时用它,beforeRun 的每一条也用它。
export const DEFAULT_STEP_TIMEOUT_MS = 60 * 1000
// 杀进程树自己也有上界,到期按「终止不了」处理
export const KILL_TREE_TIMEOUT_MS = 5 * 1000

// 礼貌终止到强制终止之间留的余量:足够正常进程收尾,又不至于干等它跑完自己的活
export const GRACE_BEFORE_FORCE_MS = 500
// 单次睡眠切片的长度:每段睡完对一次单调时钟,休眠期间不流逝
const CLOCK_SLICE_MS = 50

// build.timeoutMs 的值域:正整数。0 与负数不可接受,省略时取默认
export const isBuildTimeoutValid = (value) => value === undefined || value === null || (Number.isInteger(value) && value > 0)

/**
 * build 字段的形状校验。文件里读到不合法按 shape-invalid、经 Agent 传入按 config/invalid,
 * 由调用方按来源选错误码;这里只回答「合不合法、哪个字段」
 */
export function validateBuildShape(build) {
  if (build === undefined || build === null) return { ok: true }
  if (typeof build !== 'object' || Array.isArray(build)) return { ok: false, field: 'build', reason: 'shape' }
  if (typeof build.command !== 'string' || build.command.trim() === '') {
    return { ok: false, field: 'build.command', reason: 'empty' }
  }
  if (build.args !== undefined && (!Array.isArray(build.args) || build.args.some((item) => typeof item !== 'string'))) {
    return { ok: false, field: 'build.args', reason: 'shape' }
  }
  if (build.cwd !== undefined && typeof build.cwd !== 'string') return { ok: false, field: 'build.cwd', reason: 'shape' }
  if (!isBuildTimeoutValid(build.timeoutMs)) return { ok: false, field: 'build.timeoutMs', reason: 'range' }
  return { ok: true }
}

// 等到单调时钟走过 ms,或者 exited 先落定。返回 'exited' 或 'timeout'
async function waitStep(ms, exited) {
  const deadline = monotonicNow() + Math.max(0, ms)
  let settled = false
  void exited.then(() => { settled = true })
  for (;;) {
    if (settled) return 'exited'
    const left = deadline - monotonicNow()
    if (left <= 0) return 'timeout'
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, CLOCK_SLICE_MS)))
  }
}

/**
 * 跑一条准备命令。返回 {ok:true, elapsedMs} 或 {ok:false, reason, detail, treeAlive?, elapsedMs}
 * 输出通过 onOutput 原样回调,由调用方写进日志。
 */
async function runStep({ invocation, spawnProcess, timeoutMs, onOutput, killTree, onStarted }) {
  const startedAt = monotonicNow()
  const elapsed = () => monotonicNow() - startedAt
  let child
  try {
    child = invocation.kind === 'ssh' ? spawnProcess(invocation) : spawnProcess({
      argv: invocation.argv,
      cwd: invocation.cwd,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: KILL_TREE_TIMEOUT_MS,
      env: invocation.env,
    })
  } catch (error) {
    return { ok: false, reason: 'spawn-failed', detail: String(error?.message ?? error), elapsedMs: elapsed() }
  }

  const output = forwardOutput(child, chunk => onOutput?.(chunk))

  // 等退出事实;done 是宿主给的,Node 形状的 child 退到 exit 事件
  const exited = new Promise((resolve) => {
    if (child?.done !== undefined && typeof child.done.then === 'function') {
      child.done.then(
        (value) => resolve({ code: value?.exitCode ?? null, signal: value?.signal ?? null }),
        (error) => resolve({ code: null, signal: String(error?.code ?? 'spawn-failed') }),
      )
      return
    }
    if (typeof child?.on === 'function') {
      child.on('exit', (code, signal) => resolve({ code, signal }))
      child.on('error', (error) => resolve({ code: null, signal: String(error?.code ?? 'error') }))
      return
    }
    resolve({ code: null, signal: 'no-child' })
  })

  // 命令、后代和管道全部结束才能推进。取消时也要停止观察，不等原步骤超时。
  const observation = new AbortController()
  const empty = rangeCleared(child, observation.signal)
  const stopped = Promise.all([exited, empty])
  const completed = Promise.all([stopped, output.done]).then(([[, cleared]]) => cleared)
  const cancelled = Promise.withResolvers()
  onStarted?.({ child, completed, detach() {
    observation.abort()
    output.detach()
    cancelled.resolve()
  } })
  const verdict = await waitStep(timeoutMs, Promise.race([completed, cancelled.promise]))
  if (observation.signal.aborted) return { ok: false, reason: 'cancelled', elapsedMs: elapsed() }
  let treeAlive = false
  if (verdict === 'timeout') {
    // 超时先终止整棵树,再等它真的退出:只放弃等待的话旧进程还在目标里跑
    try {
      killTree(child)
    } catch {
      // 终止发不出去也要落失败
    }
    // 第一次是礼貌终止,不保证真的停下(Windows 上 SIGTERM 对普通进程常常就是无效的)。
    // 升级终止不额外延长总上界:整段杀树仍然只花 KILL_TREE_TIMEOUT_MS,
    // 礼貌等待只是从这段预算里先切走一小段
    const deadline = monotonicNow() + KILL_TREE_TIMEOUT_MS
    const graceMs = Math.min(GRACE_BEFORE_FORCE_MS, KILL_TREE_TIMEOUT_MS)
    const graceful = await waitStep(graceMs, stopped)
    let killed = graceful
    if (graceful === 'timeout') {
      try {
        killTree(child)
      } catch {
        // 同上
      }
      killed = await waitStep(Math.max(0, deadline - monotonicNow()), stopped)
    }
    // 杀树自己到上界还没拿到结果:照样落失败终态,详情里多一句「进程树可能仍在运行」
    treeAlive = killed === 'timeout' || !(await empty)
    if (!treeAlive) await waitStep(Math.max(0, deadline - monotonicNow()), completed)
    observation.abort()
  }

  output.detach()

  if (verdict === 'timeout') {
    return {
      ok: false,
      reason: 'timeout',
      detail: treeAlive ? `超过 ${timeoutMs}ms 未结束，进程树可能仍在目标内运行，请手动检查` : `超过 ${timeoutMs}ms 未结束`,
      treeAlive,
      elapsedMs: elapsed(),
    }
  }
  if (!(await empty)) {
    try { killTree(child) } catch { /* 保留未确认信息 */ }
    return { ok: false, reason: 'unconfirmed', treeAlive: true, detail: '进程树退出未确认，请检查目标', elapsedMs: elapsed() }
  }
  const final = await exited
  if (final.code === null || final.code !== 0) {
    return { ok: false, reason: 'non-zero', detail: `退出码 ${final.code ?? final.signal}`, elapsedMs: elapsed() }
  }
  return { ok: true, elapsedMs: elapsed() }
}

/**
 * 执行准备阶段。
 * @param config 配置(含 build / beforeRun)
 * @param makeInvocation (composed, cwd, slot) => Promise<invocation>,把命令行送进目标并物化成可执行的 argv
 * @returns {ok:true, elapsedMs} | {ok:false, phase:'build'|'beforeRun', reason, detail, field?}
 *
 * 空 build.command 不静默跳过:它在账本校验里就该被拒(shape-invalid / config/invalid),
 * 能走到这里的只剩「省略了 build」与「build.command 合法」两种
 */
export async function runPrepare({ config, steps, makeInvocation, spawnProcess, killTree, onOutput, compose, onStarted, onStep }) {
  if (!steps) {
    const build = config?.build
    const shape = validateBuildShape(build)
    if (!shape.ok) return { ok: false, phase: 'build', reason: 'invalid-shape', field: shape.field, detail: `${shape.field} 不合法(${shape.reason})` }
    steps = build ? [{ ...build, kind: 'build', cwd: build.cwd ?? config?.options?.cwd }] : []
    for (const command of config?.beforeRun ?? []) steps.push({ kind: 'script', command, cwd: config?.options?.cwd })
  }
  for (const step of steps) {
    const phase = step.kind === 'build' ? 'build' : 'beforeRun'
    onStep?.(phase)
    let invocation
    try {
      const line = step.kind === 'script' ? step.command : compose(step.command, step.args, step)
      invocation = await makeInvocation(line, step.cwd, phase, step)
    } catch (error) {
      return { ok: false, phase, reason: 'spawn-failed', detail: String(error?.message ?? error) }
    }
    const result = await runStep({ invocation, spawnProcess: spec => spawnProcess(spec, step), timeoutMs: step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, onStarted, onOutput, killTree })
    if (!result.ok) return { ...result, phase }
  }

  return { ok: true }
}
