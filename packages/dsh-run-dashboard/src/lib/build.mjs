// 编译阶段(DESIGN 3.4 / D10):配置声明了 build 就必须先编译,exit 0 才允许进 starting。
//
// 四条约束,都不是优化:
//   1. 命令构造复用 run 的同一套(runner.start -> command.buildLaunch):含引号的 Windows 行
//      走 .bat 载体,不含引号的走 /c 单参数;编译和运行不能有两套引号规则。
//   2. 超时即失败:PTY 句柄不设自身超时,超时窗口由这里持有;到点走停止阶梯并判超时。
//   3. 编译输出进同一个日志缓冲,逐行加 [build] 前缀:用户看到的就是一个 run 的日志,
//      不需要去别处拼"先看编译再看运行"。
//   4. build.outputs 是声明式(D10):这里只回显声明值,不做任何产物路径推导。
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { DEFAULT_BUILD_TIMEOUT_MS } from './config.mjs'
import { observe, start, stop } from './runner.mjs'

export const BUILD_LOG_PREFIX = '[build]'
// 启动前任务的日志前缀:三种段(before / build / run)在同一个缓冲里靠前缀区分
export const BEFORE_RUN_LOG_PREFIX = '[before]'
const LINE_BREAK = /(\r\n|\n|\r)/u

/**
 * 逐行加编译前缀。PTY 输出按块到达,一行可能被切成多块:前缀只在行首加一次,
 * 行中间的块原样续写;空行不产出前缀(否则日志被 [build] 填满,真正的输出反而被淹没)。
 * @returns 施加上前缀的函数
 */
export function createBuildLogDecorator(prefix = BUILD_LOG_PREFIX) {
  let atLineStart = true
  return (text) => {
    const source = String(text ?? '')
    if (source === '') return ''
    const parts = source.split(LINE_BREAK)
    let out = ''
    for (let index = 0; index < parts.length; index += 1) {
      const piece = parts[index]
      // 偶数位是内容,奇数位是分隔符:分隔符原样写回,并让下一次内容重新落在行首
      if (index % 2 === 1) {
        out += piece
        atLineStart = true
        continue
      }
      if (piece === '') continue
      out += atLineStart ? `${prefix} ${piece}` : piece
      atLineStart = false
    }
    return out
  }
}

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0

/**
 * 跑一次编译。
 * @param ctx - 宿主上下文;执行通道在使用点解析
 * @param spec - 已展开变量的命令描述 `{ command, args[] }` 或 `{ shellCommand }`
 * @param options - `{ cwd, env, timeoutMs, platform, shell, onOutput, onSpawn, graceMs, terminateTimeoutMs }`
 *   onOutput 收到的是**未加前缀**的原始输出;前缀由调用方按日志缓冲的需要施加。
 *   onSpawn 在句柄拿到后立刻回调一次:调用方把它存下来,停止流程才能中止在途编译。
 * @returns `{ ok: true, exitCode }` 或 `{ ok: false, reason: 'spawn'|'exit'|'timeout'|'stopped', ... }`
 */
export async function runBuild(ctx, spec, {
  cwd,
  env = {},
  timeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  platform = process.platform,
  shell,
  onOutput = () => {},
  onSpawn = () => {},
  graceMs,
  terminateTimeoutMs,
} = {}) {
  const budget = isPositiveInteger(timeoutMs) ? timeoutMs : DEFAULT_BUILD_TIMEOUT_MS
  const launched = await start(ctx, spec, { cwd, env, platform, shell, graceMs, terminateTimeoutMs })
  if (launched.error !== undefined) {
    onOutput(`编译未能启动: ${launched.error.message}\r\n`)
    return { ok: false, reason: 'spawn', error: launched.error, exitCode: null }
  }
  const { handle } = launched
  onSpawn(handle)
  handle.output.on('data', (chunk) => {
    onOutput(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
  })

  // 编译不收用户输入:cwd 与 env 已在启动前定好,这里只需要判断结束与超时
  let timer = null
  const expired = new Promise((resolveExpired) => {
    timer = setTimeout(() => resolveExpired({ kind: 'timeout' }), budget)
    timer.unref?.()
  })
  const settled = Promise.resolve(handle.done).then(
    (outcome) => ({ kind: 'exit', outcome }),
    () => ({ kind: 'exit', outcome: null }),
  )
  const first = await Promise.race([settled, expired])
  if (first.kind === 'exit') {
    clearTimeout(timer)
    return verdictOf(first.outcome)
  }

  // 超时:走与停止按钮同一条阶梯,先 SIGINT 再 terminate,句柄不让宿主一直挂着
  onOutput(`编译超时 ${budget}ms, 中止编译\r\n`)
  const ladder = await stop(handle, { graceMs, terminateTimeoutMs })
  // 阶梯收束后 done 可能才结算:补读一次退出码,读不到就记 null(超时才是这次的主因)
  const late = await observe(handle)
  return {
    ok: false,
    reason: 'timeout',
    timeoutMs: budget,
    exitCode: late.state === 'exited' && late.outcome !== null ? late.outcome.exitCode ?? null : null,
    stopTier: ladder.lastTier,
  }
}

const verdictOf = (outcome) => {
  const exitCode = outcome === null || outcome === undefined ? null : outcome.exitCode ?? null
  const signal = outcome === null || outcome === undefined ? null : outcome.signal ?? null
  if (exitCode === 0) return { ok: true, exitCode, signal }
  return { ok: false, reason: 'exit', exitCode, signal }
}

/**
 * 中止一次在途编译。与 run 的停止阶梯同一实现:先 SIGINT,再 terminate。
 * @returns `{ ok: true }`;编译已结束或从未开始时为 no-op
 */
export async function abortBuild(state, { graceMs, terminateTimeoutMs } = {}) {
  if (state === null || state === undefined || state.handle === null) return { ok: true }
  await stop(state.handle, { graceMs, terminateTimeoutMs })
  return { ok: true }
}

/**
 * 编译失败的对外错误形状:路由原样回给调用方,UI 不用再拼原因。
 * @param result - runBuild 的返回
 * @param configId - 出错的配置 id
 */
export function buildErrorOf(result, configId, label = '编译') {
  const reason = result.reason ?? 'exit'
  if (reason === 'spawn' || reason === 'stopped') {
    return result.error ?? { code: `build/${reason}`, message: `配置 ${configId} 的${label}被中止` }
  }
  if (reason === 'timeout') {
    return {
      code: 'build/timeout',
      message: `配置 ${configId} 的${label}超过 ${result.timeoutMs}ms 未结束, 已中止`,
    }
  }
  const detail = result.signal === null || result.signal === undefined ? `退出码 ${result.exitCode}` : `被信号 ${result.signal} 终止`
  return { code: 'build/failed', message: `配置 ${configId} 的${label}失败: ${detail}` }
}

/**
 * 声明式产物(D10 / D13):只回显配置里写的路径与它现在是否存在,不做任何推导。
 * 路径按 build.cwd 解析,相对 build cwd。
 * @returns `[{ path, exists }]`
 */
export async function inspectOutputs(outputs, cwd) {
  const list = Array.isArray(outputs) ? outputs : []
  const results = []
  for (const item of list) {
    const absolute = resolve(cwd, item)
    let exists = false
    try {
      await stat(absolute)
      exists = true
    } catch {
      exists = false
    }
    results.push({ path: item, exists })
  }
  return results
}
