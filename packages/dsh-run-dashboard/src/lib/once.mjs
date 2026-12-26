// 一次性命令:在当前会话工作区本机执行，不保存配置、不产生持久运行记录。
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { ARG_ERROR } from './toolface.mjs'
import { monotonicNow, raceMonotonic } from './clock.mjs'
import { decodeBytes, PAGE_BYTE_BUDGET } from './log-reader.mjs'
import { PROVIDER_GRACE_MS } from './process.mjs'
import { rangeCleared } from './process-output.mjs'
import { buildInvocation, composeCommand } from './targets.mjs'
import { expandVarsDeep } from './vars.mjs'

export const ONCE_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
export const ONCE_OUTPUT_LIMIT_BYTES = PAGE_BYTE_BUDGET
// 超时后先等宿主按自身宽限升级终止,再留同样预算确认托管范围清空
export const ONCE_STOP_CONFIRM_MS = PROVIDER_GRACE_MS * 2

const CONFIG_FIELDS = Object.freeze(['command', 'args', 'options', 'timeoutMs'])
const OPTION_FIELDS = Object.freeze(['cwd', 'env'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

function invalid(parameter, reason, message) {
  return { ok: false, code: ARG_ERROR.RUN_INVALID, parameter, reason, message }
}

function internalFailure(reason, error) {
  return {
    ok: false,
    code: ARG_ERROR.INTERNAL,
    reason,
    detail: String(error?.message ?? error),
  }
}

export function validateOnceConfiguration(configuration) {
  if (!isPlainObject(configuration)) return { error: invalid('data', 'not-object', 'data 必须是对象') }
  const unknown = Object.keys(configuration).find((key) => !CONFIG_FIELDS.includes(key))
  if (unknown !== undefined) {
    return { error: invalid(`data.${unknown}`, 'unknown-field', `data 不支持字段: ${unknown}；exec 只接受 ${CONFIG_FIELDS.join('、')}`) }
  }
  if (typeof configuration.command !== 'string') {
    return { error: invalid('data.command', 'not-string', 'data.command 必填，必须是非空字符串') }
  }
  if (configuration.command.trim() === '') {
    return { error: invalid('data.command', 'empty', 'data.command 不能为空') }
  }
  if (
    configuration.args !== undefined &&
    (!Array.isArray(configuration.args) || configuration.args.some((item) => typeof item !== 'string'))
  ) {
    return { error: invalid('data.args', 'not-string-array', 'data.args 必须是字符串数组') }
  }
  if (configuration.options !== undefined) {
    if (!isPlainObject(configuration.options)) {
      return { error: invalid('data.options', 'not-object', 'data.options 必须是对象') }
    }
    const unknownOption = Object.keys(configuration.options).find((key) => !OPTION_FIELDS.includes(key))
    if (unknownOption !== undefined) {
      return {
        error: invalid(
          `data.options.${unknownOption}`,
          'unknown-field',
          `data.options 不支持字段: ${unknownOption}；exec 只接受 ${OPTION_FIELDS.join('、')}`,
        ),
      }
    }
    if (configuration.options.cwd !== undefined && typeof configuration.options.cwd !== 'string') {
      return { error: invalid('data.options.cwd', 'not-string', 'data.options.cwd 必须是字符串') }
    }
    if (configuration.options.env !== undefined) {
      const env = configuration.options.env
      if (!isPlainObject(env) || Object.values(env).some((value) => typeof value !== 'string')) {
        return { error: invalid('data.options.env', 'not-string-map', 'data.options.env 必须是字符串值对象') }
      }
    }
  }
  if (
    configuration.timeoutMs !== undefined &&
    (!Number.isInteger(configuration.timeoutMs) || configuration.timeoutMs <= 0)
  ) {
    return { error: invalid('data.timeoutMs', 'not-positive-integer', 'data.timeoutMs 必须是正整数（毫秒）') }
  }
  return {
    value: {
      command: configuration.command,
      args: configuration.args === undefined ? [] : [...configuration.args],
      options: {
        cwd: configuration.options?.cwd,
        env: configuration.options?.env === undefined ? {} : { ...configuration.options.env },
      },
      timeoutMs: configuration.timeoutMs ?? ONCE_DEFAULT_TIMEOUT_MS,
    },
  }
}

export function createOutputCollector(limitBytes) {
  if (!Number.isInteger(limitBytes) || limitBytes <= 0) throw new RangeError('limitBytes 必须是正整数')
  let chunks = []
  let keptBytes = 0
  let totalBytes = 0
  return {
    add(chunk) {
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk)
      if (buffer.length === 0) return
      totalBytes += buffer.length
      if (buffer.length >= limitBytes) {
        chunks = [buffer.subarray(buffer.length - limitBytes)]
        keptBytes = limitBytes
        return
      }
      chunks.push(buffer)
      keptBytes += buffer.length
      while (keptBytes > limitBytes) {
        const excess = keptBytes - limitBytes
        const head = chunks[0]
        if (head.length <= excess) {
          chunks.shift()
          keptBytes -= head.length
        } else {
          chunks[0] = head.subarray(excess)
          keptBytes -= excess
        }
      }
    },
    text() {
      return chunks.length === 0 ? '' : decodeBytes(Buffer.concat(chunks, keptBytes))
    },
    get truncated() {
      return totalBytes > limitBytes
    },
    get totalBytes() {
      return totalBytes
    },
  }
}

function collectStream(stream, collector, log) {
  if (stream === null || stream === undefined || typeof stream.on !== 'function') {
    return { done: Promise.resolve(), detach() {} }
  }
  const onData = (chunk) => {
    collector.add(chunk)
    if (!log) return
    // 两条管道共用串行写入器，按收到的顺序写；慢盘不能让输出在内存里无限排队。
    stream.pause?.()
    void log.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      .finally(() => stream.resume?.())
      .catch(error => console.warn(`[run-dashboard] 临时日志处理失败: ${error.message}`))
  }
  stream.on('data', onData)
  let removeEnd = () => {}
  const done = new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      removeEnd()
      resolve()
    }
    const onError = () => finish()
    removeEnd = () => {
      stream.off?.('end', finish)
      stream.off?.('close', finish)
      stream.off?.('error', onError)
    }
    if (stream.readableEnded === true || stream.closed === true) {
      finish()
      return
    }
    stream.once?.('end', finish)
    stream.once?.('close', finish)
    stream.once?.('error', onError)
  })
  return {
    done,
    detach() {
      stream.off?.('data', onData)
      removeEnd()
    },
  }
}

async function rangeClearedWithin(child, timeoutMs) {
  if (typeof child?.waitForExit !== 'function') return true
  const controller = new AbortController()
  const waiting = rangeCleared(child, controller.signal)
  const raced = await raceMonotonic(timeoutMs, waiting, { ref: true })
  try {
    if (!raced.settled) controller.abort()
    return raced.settled && raced.value === true
  } finally {
    controller.abort()
  }
}

function terminateChild(child) {
  try {
    if (typeof child?.terminate === 'function') child.terminate()
    else child?.kill?.()
  } catch {
    // 终止请求发不出去时由后续范围确认判为未清空,不把清理失败冒充命令结果。
  }
}

export function createOnceRunner({
  spawnProcess,
  checkSpawn,
  materializeInvocation,
  dropScriptFile,
  tasks,
  platform = process.platform,
  hostEnv = process.env,
  timing = monotonicNow,
  stopConfirmMs = ONCE_STOP_CONFIRM_MS,
}) {
  const active = new Set()

  function interruptAll() {
    for (const child of [...active]) terminateChild(child)
  }

  async function run({ workspace, configuration, onStarted }) {
    const validated = validateOnceConfiguration(configuration)
    if (validated.error !== undefined) return validated.error
    let log
    try {
      log = await tasks?.prepare(workspace, validated.value)
    } catch (error) {
      return internalFailure('log-create-failed', error)
    }
    let result
    try {
      result = await execute(workspace, validated.value, onStarted, log)
      return result.ok && log ? { ...result, runId: log.runId } : result
    } finally {
      await log?.finish(result)
    }
  }

  async function execute(workspace, config, onStarted, log) {
    const expanded = expandVarsDeep(
      { command: config.command, args: config.args, options: config.options },
      { workspace },
    )
    const hostPlatform = platform === 'win32' ? 'windows' : 'posix'
    const cwd = expanded.options.cwd ? resolve(workspace, expanded.options.cwd) : workspace
    const composed = composeCommand({ command: expanded.command, args: expanded.args, platform: hostPlatform })
    const invocation = buildInvocation({
      target: { targetId: null, type: 'local', name: 'local', sdkId: null },
      sdk: null,
      composed,
      cwd,
      envOverrides: expanded.options.env,
      platform: hostPlatform,
      hostEnv,
    })
    const onceId = `once-${randomUUID()}`
    const startedAt = timing()
    let materialized
    try {
      materialized = await materializeInvocation(onceId, invocation)
    } catch (error) {
      return internalFailure('materialize-failed', error)
    }
    let child = null
    let keepActive = false
    try {
      // 准备脚本期间通道可能已撤销；拒绝也要走下面的脚本清理。
      const rejection = checkSpawn?.()
      if (rejection) return rejection
      try {
        child = spawnProcess({
          argv: materialized.argv,
          cwd: materialized.cwd,
          env: materialized.env,
          stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
          graceMs: PROVIDER_GRACE_MS,
        })
      } catch (error) {
        return internalFailure('spawn-failed', error)
      }
      active.add(child)
      log?.start()
      const stdoutCollector = createOutputCollector(ONCE_OUTPUT_LIMIT_BYTES)
      const stderrCollector = createOutputCollector(ONCE_OUTPUT_LIMIT_BYTES)
      const stdout = collectStream(child.stdout, stdoutCollector, log)
      const stderr = collectStream(child.stderr, stderrCollector, log)
      const exitInfo = Promise.resolve(child.done).then(
        (info) => ({
          exitCode: Number.isInteger(info?.exitCode) ? info.exitCode : null,
          signal: info?.signal ?? null,
        }),
        (error) => ({ failed: error }),
      )
      // 宿主没有单独的启动信号。让本轮已拒绝的 done 先结算，不阻塞长命令的提示。
      if (onStarted) {
        const pending = setImmediate(onStarted)
        void exitInfo.then(exit => { if (exit.failed !== undefined) clearImmediate(pending) })
      }
      const completion = exitInfo.then((exit) => {
        if (exit.failed !== undefined) {
          stdout.detach()
          stderr.detach()
          return exit
        }
        return Promise.all([stdout.done, stderr.done]).then(() => exit)
      })
      let timedOut = false
      let raced = await raceMonotonic(config.timeoutMs, completion, { ref: true })
      if (!raced.settled) {
        timedOut = true
        terminateChild(child)
        const [stopped, cleared] = await Promise.all([
          raceMonotonic(stopConfirmMs, completion, { ref: true }),
          rangeClearedWithin(child, stopConfirmMs),
        ])
        if (!cleared || !stopped.settled) {
          keepActive = true
          stdout.detach()
          stderr.detach()
          return {
            ok: false,
            code: ARG_ERROR.INTERNAL,
            reason: cleared ? 'exit-unconfirmed' : 'stop-unconfirmed',
            detail: cleared ? '超时后未能确认退出事实与输出收尾' : '超时后未能确认托管进程范围已清空',
            timedOut: true,
            elapsedMs: Math.max(0, Math.round(timing() - startedAt)),
            stdout: stdoutCollector.text(),
            stderr: stderrCollector.text(),
            stdoutBytes: stdoutCollector.totalBytes,
            stderrBytes: stderrCollector.totalBytes,
            stdoutTruncated: stdoutCollector.truncated,
            stderrTruncated: stderrCollector.truncated,
          }
        }
        raced = stopped
      }
      stdout.detach()
      stderr.detach()
      if (raced.error !== undefined) return internalFailure('spawn-failed', raced.error)
      const settled = raced.value
      if (settled.failed !== undefined) return internalFailure('spawn-failed', settled.failed)
      const elapsedMs = Math.max(0, Math.round(timing() - startedAt))
      return {
        ok: true,
        command: expanded.command,
        args: expanded.args,
        exitCode: settled.exitCode,
        signal: settled.signal,
        timedOut,
        elapsedMs,
        stdout: stdoutCollector.text(),
        stderr: stderrCollector.text(),
        stdoutBytes: stdoutCollector.totalBytes,
        stderrBytes: stderrCollector.totalBytes,
        stdoutTruncated: stdoutCollector.truncated,
        stderrTruncated: stderrCollector.truncated,
      }
    } finally {
      if (child !== null && !keepActive) active.delete(child)
      await dropScriptFile(onceId).catch(() => {})
    }
  }

  return { run, interruptAll }
}
