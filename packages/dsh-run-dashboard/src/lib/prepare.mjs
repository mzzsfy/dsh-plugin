// 准备阶段只执行已展开的有序步骤。
// 一条命令的退出码非 0,或跑到自己的超时上界,就是失败;被信号终止按非 0 算。
// 超时之后先终止整棵进程树,再落失败终态——只放弃等待的话,旧的构建进程还在目标里占端口。
//
// 计时一律走单调时钟(clock.mjs):准备步骤的默认超时、build 的 timeoutMs、杀树上界都在
// 第 13 节的单调清单里,宿主休眠不流逝,系统时钟回拨不影响判定。

import { monotonicNow } from './clock.mjs'
import { forwardOutput, rangeCleared } from './process-output.mjs'
import { imageInvocation, isContainerTargetType } from './targets.mjs'
import { validImage } from '../model/container-image.js'

// 准备步骤省略 timeoutMs 时的默认超时。
export const DEFAULT_STEP_TIMEOUT_MS = 60 * 1000
// 杀进程树自己也有上界,到期按「终止不了」处理
export const KILL_TREE_TIMEOUT_MS = 5 * 1000

// 礼貌终止到强制终止之间留的余量:足够正常进程收尾,又不至于干等它跑完自己的活
export const GRACE_BEFORE_FORCE_MS = 500
// 单次睡眠切片的长度:每段睡完对一次单调时钟,休眠期间不流逝
const CLOCK_SLICE_MS = 50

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
  if (timeoutMs !== null && timeoutMs <= 0) return { ok: false, reason: 'timeout', detail: '准备步骤已超时', elapsedMs: elapsed() }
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

  if (typeof child?.done?.then !== 'function') {
    try { killTree(child) } catch { /* 无退出证据，按未确认处理 */ }
    return { ok: false, reason: 'unconfirmed', treeAlive: true, detail: '执行通道未提供 done，进程退出未确认', elapsedMs: elapsed() }
  }
  const output = forwardOutput(child, (chunk, stream) => onOutput?.(chunk, stream))
  const exited = child.done.then(
    value => ({ code: value?.exitCode ?? null, signal: value?.signal ?? null }),
    error => { output.detach(); return { code: null, signal: String(error?.code ?? 'spawn-failed') } },
  )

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
  const settled = Promise.race([completed, cancelled.promise])
  const verdict = timeoutMs === null ? await settled : await waitStep(timeoutMs, settled)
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

export class ImagePreparationError extends Error {}

// 查询不是子进程。即使宿主没有响应取消信号，停止也必须能释放准备名额。
export async function checkExecutable({ argv, env }, resolveExecutable, onStarted, timeoutMs) {
  if (!argv || !resolveExecutable) return
  const [file] = argv
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  onStarted?.({ cancelLookup: () => controller.abort() })
  try {
    await Promise.race([resolveExecutable(file, env, signal), cancelled.promise])
  } catch (error) {
    if (controller.signal.aborted) throw error
    if (signal.aborted) return `查找 ${file} 命令超时。`
    if (error?.code === 'ENOENT' || /not found|no such file|找不到/i.test(error?.message)) return `找不到 ${file} 命令，请检查运行环境和宿主 PATH。`
    return `无法定位 ${file} 命令，请检查宿主 PATH 和执行权限。`
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// inspect 的成功输出可能含镜像环境变量，不进入日志。只保留有限的错误诊断。
const INSPECT_ERROR_BYTES = 8 * 1024
function imageMissing(error, image) {
  // 只认引擎明确指向该镜像的错误。不能按子串判定，镜像名也可能是 image 或 store。
  const message = error.replace(/^(?:Error(?: response from daemon)?|错误)[:：]\s*/i, '')
  const match = /^(?:No such (?:image|object)|image not found):\s*(\S+)$/i.exec(message)
    ?? /^image ['"]([^'"]+)['"] not found$/i.exec(message)
    ?? /^(?:找不到|未找到)(?:映像|镜像)[:：]?\s*['"]?([^'"\s。]+)['"]?[。.]?$/.exec(message)
    ?? /^(?:映像|镜像)\s*['"]?([^'"\s]+?)['"]?\s*不存在。?$/.exec(message)
  return match?.[1] === image || match?.[1] === `${image}:latest`
}

const remaining = deadline => Math.max(0, Math.ceil(deadline - monotonicNow()))
export async function prepareImage({ target, container, resolveExecutable, spawnProcess, onStarted, onOutput, heading, deadline = null }) {
  const fail = async (message, step) => {
    await heading(message)
    const error = new ImagePreparationError(message)
    if (step?.treeAlive) error.treeAlive = true
    throw error
  }
  if (!validImage(target.image)) return fail('镜像名称无效，请检查运行环境。')
  const inspect = imageInvocation(target, container, 'inspect')
  const checkDeadline = Math.min(deadline ?? Infinity, monotonicNow() + DEFAULT_STEP_TIMEOUT_MS)
  const problem = await checkExecutable(inspect, resolveExecutable, onStarted, remaining(checkDeadline))
  if (problem) return fail(problem)
  const options = { spawnProcess, onStarted, killTree: child => child.terminate() }
  let diagnostic = Buffer.alloc(0)
  const checked = await runStep({
    ...options, invocation: inspect, timeoutMs: remaining(checkDeadline),
    onOutput(chunk, stream) {
      if (stream !== 'stderr' || diagnostic.length >= INSPECT_ERROR_BYTES) return
      diagnostic = Buffer.concat([diagnostic, Buffer.from(chunk).subarray(0, INSPECT_ERROR_BYTES - diagnostic.length)])
    },
  })
  if (checked.ok) return
  const error = diagnostic.toString().trim()
  if (checked.reason !== 'non-zero' || !imageMissing(error, target.image)) return fail(`检查镜像失败：${error || checked.detail || checked.reason}`, checked)
  await heading(`正在拉取镜像：${target.image}`)
  // 主命令的镜像可持续下载到用户停止。前置步骤仍与其下载共用原有超时。
  const pulled = await runStep({
    ...options, invocation: imageInvocation(target, container, 'pull'), onOutput,
    timeoutMs: deadline === null ? null : remaining(deadline),
  })
  if (!pulled.ok) return fail(`拉取镜像失败：${pulled.detail ?? pulled.reason}`, pulled)
  await heading(`镜像拉取完成：${target.image}`)
}

export async function runPrepare({ steps, makeInvocation, spawnProcess, killTree, onOutput, compose, onStarted, onStep, onStepComplete }) {
  if (!Array.isArray(steps)) throw new TypeError('steps 必须是数组')
  for (const [index, step] of steps.entries()) {
    const phase = step.kind === 'build' ? 'build' : 'beforeRun'
    const timeoutMs = step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
    const deadline = isContainerTargetType(step.target?.type) ? monotonicNow() + timeoutMs : null
    let invocation
    try {
      await onStep?.(phase, step, index)
      // 空白脚本占用原计划的步骤编号，但不交给各执行通道解析。
      if (step.kind === 'script' && !step.fileScript && !step.initializing && typeof step.command === 'string' && !step.command.trim()) continue
      const line = step.kind === 'script' ? step.command : compose(step.command, step.args, step)
      invocation = await makeInvocation(line, step.cwd, phase, step, deadline)
    } catch (error) {
      return { ok: false, phase, reason: 'spawn-failed', detail: String(error?.message ?? error), ...(error?.treeAlive && { treeAlive: true }) }
    }
    const result = await runStep({ invocation, spawnProcess: spec => spawnProcess(spec, step), timeoutMs: deadline === null ? timeoutMs : remaining(deadline), onStarted, onOutput, killTree })
    if (!result.ok) return { ...result, phase }
    try { await onStepComplete?.(step) }
    catch (error) { return { ok: false, phase, reason: 'step-result-failed', detail: error.message } }
  }

  return { ok: true }
}
