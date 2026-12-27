// 一次性命令:在当前会话工作区本机执行，不保存配置、不产生持久运行记录。
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { ARG_ERROR } from './toolface.mjs'
import { monotonicNow, raceMonotonic } from './clock.mjs'
import { decodeBytes, PAGE_BYTE_BUDGET } from './log-reader.mjs'
import { PROVIDER_GRACE_MS } from './process.mjs'
import { forwardOutput, rangeCleared } from './process-output.mjs'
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

const cancelled = () => ({ ...internalFailure('cancelled', '一次性命令已取消'), cancelled: true })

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

function terminateChild(child) {
  try {
    child.terminate()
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
  const active = new Map()

  function interruptAll() {
    for (const handle of active.values()) handle.stop('cancelled')
  }

  async function stop({ runId }) {
    const record = tasks?.byRunId(runId)
    const handle = active.get(runId)
    if (!record && !handle) return { ok: false, code: 'run/not-found' }
    if (!handle) return { ok: true, outcome: 'alreadyStopped', reason: null, state: record.state }
    const result = await handle.stop('cancelled')
    const unconfirmed = result.reason === 'stop-unconfirmed' || result.reason === 'exit-unconfirmed'
    return {
      ok: true, outcome: unconfirmed ? 'stopUnconfirmedLive' : 'stopped', reason: null,
      state: record?.state ?? (unconfirmed ? 'stop-unconfirmed-live' : 'stopped'),
    }
  }

  async function run({ workspace, configuration, onStarted, signal }) {
    if (signal?.aborted) return cancelled()
    const validated = validateOnceConfiguration(configuration)
    if (validated.error !== undefined) return validated.error
    let log
    try {
      log = await tasks?.prepare(workspace, validated.value)
    } catch (error) {
      return internalFailure('log-create-failed', error)
    }
    const onceId = `once-${randomUUID()}`
    const startedAt = timing()
    let child
    try {
      if (signal?.aborted) return cancelled()
      const { expanded, invocation } = localCommand(workspace, validated.value)
      let materialized
      try {
        materialized = await materializeInvocation(onceId, invocation)
      } catch (error) {
        return internalFailure('materialize-failed', error)
      }
      const rejection = checkSpawn?.()
      if (signal?.aborted) return cancelled()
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
      return track({ child, log, onceId, startedAt, expanded, timeoutMs: validated.value.timeoutMs, onStarted, signal })
    } finally {
      // 拉起后资源归实例；工具回包不是结束进程或关闭日志的时机。
      if (!child) {
        await dropScriptFile(onceId).catch(() => {})
        await log?.finish()
      }
    }
  }

  function localCommand(workspace, config) {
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
    return { expanded, invocation }
  }

  async function track({ child, log, onceId, startedAt, expanded, timeoutMs, onStarted, signal }) {
    const runId = log?.runId ?? onceId
    const stdout = createOutputCollector(ONCE_OUTPUT_LIMIT_BYTES)
    const stderr = createOutputCollector(ONCE_OUTPUT_LIMIT_BYTES)
    const output = forwardOutput(child, (chunk, stream) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const collector = stream === 'stderr' ? stderr : stdout
      collector.add(bytes)
      return log?.write(bytes)
    })
    let observation
    const emptied = Promise.withResolvers()
    const interrupted = Promise.withResolvers()
    let cleared = false
    let stopping = null
    let confirmed = false
    let cause = null

    function observeRange() {
      if (cleared) return
      observation?.abort()
      const current = new AbortController()
      observation = current
      void rangeCleared(child, current.signal).then(empty => {
        if (current.signal.aborted) return
        observation = null
        if (!empty) return
        cleared = true
        emptied.resolve()
      })
    }

    const snapshot = () => ({
      runId, timedOut: cause === 'timeout', cancelled: cause === 'cancelled',
      elapsedMs: Math.max(0, Math.round(timing() - startedAt)),
      stdout: stdout.text(), stderr: stderr.text(),
      stdoutBytes: stdout.totalBytes, stderrBytes: stderr.totalBytes,
      stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
    })

    // 命令退出、管道和在途写入排空、托管范围清空三者互不替代。
    const notify = onStarted && setImmediate(onStarted)
    const exited = Promise.resolve(child.done).then(async info => {
      await Promise.all([output.done, emptied.promise])
      return {
        ...(cause === 'cancelled' ? cancelled() : { ok: true }),
        command: expanded.command, args: expanded.args,
        exitCode: Number.isInteger(info?.exitCode) ? info.exitCode : null,
        signal: info?.signal ?? null,
        ...snapshot(),
      }
    }, error => {
      clearImmediate(notify)
      return internalFailure('spawn-failed', error)
    })
    const finished = exited.then(async result => {
      confirmed = true
      observation?.abort()
      output.detach()
      await dropScriptFile(onceId).catch(() => {})
      await log?.finish(result)
      active.delete(runId)
      return result
    })

    function requestStop(reason) {
      if (confirmed) return finished
      if (stopping) return stopping
      const retry = cause !== null
      cause ??= reason
      stopping = raceMonotonic(stopConfirmMs, finished, { ref: true }).then(() => {
        if (confirmed) return finished
        stopping = null
        const failure = cleared
          ? internalFailure('exit-unconfirmed', '未能确认退出事实与输出收尾')
          : internalFailure('stop-unconfirmed', '未能确认托管进程范围已清空')
        log?.transition('stop-unconfirmed-live')
        return { ...failure, ...snapshot() }
      })
      // 独立保留首次停止的回执，下一次重试不能改写已结束的 exec。
      interrupted.resolve({ result: stopping })
      log?.transition('stopping')
      terminateChild(child)
      if (retry) observeRange()
      return stopping
    }

    async function recover() {
      if (!confirmed && !observation) observeRange()
      if (cause || cleared) await raceMonotonic(stopConfirmMs, finished, { ref: true })
      return !cleared && !observation
    }

    const abort = () => { void requestStop('cancelled') }
    active.set(runId, { stop: requestStop, recover })
    log?.start()
    observeRange()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    try {
      const raced = await raceMonotonic(timeoutMs, Promise.race([finished, interrupted.promise]), { ref: true })
      if (!raced.settled) return requestStop('timeout')
      return raced.value?.result ?? finished
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  return { run, stop, interruptAll, recover: runId => active.get(runId)?.recover() }
}
