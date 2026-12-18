import { spawn } from 'node:child_process'
import { mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { listProcesses, readProcessTree } from './managed-process-query.mjs'

const OUTPUT_LIMIT = 16 * 1024
const KILL_GRACE_MS = 5 * 1000
const QUERY_INTERVAL_MS = 1000

const ERROR_CODES = Object.freeze({
  timeout: 'PROCESS_TIMEOUT',
  exit: 'PROCESS_EXIT',
  output: 'PROCESS_OUTPUT',
  spawn: 'PROCESS_SPAWN',
  stillRunning: 'PROCESS_STILL_RUNNING',
  unknown: 'PROCESS_UNKNOWN',
})

function appendProgress(list, at, text) {
  const value = String(text ?? '').trim()
  if (!value) return
  list.push({ at, text: value.slice(0, OUTPUT_LIMIT) })
  if (list.length > 50) list.shift()
}

function errorMessage({ phase, stage, timedOut, code, signal, spawnMessage, lastProgressText, outputPath, unknown = false }) {
  const prefix = '阶段 ' + phase + (stage ? '（' + stage + '）' : '')
  if (spawnMessage) return prefix + ' 无法启动进程：' + spawnMessage
  if (unknown) return prefix + ' 退出后的写入者状态无法确认' + (lastProgressText ? '，最后进展：' + lastProgressText : '') + (outputPath ? '，输出：' + outputPath : '')
  if (timedOut) {
    const outcome = signal ? '信号 ' + signal : code === null || code === undefined ? '退出码未知' : '退出码 ' + code
    return prefix + ' 超时未完成（' + outcome + '）' + (lastProgressText ? '，最后进展：' + lastProgressText : '') + (outputPath ? '，输出：' + outputPath : '')
  }
  const outcome = signal ? '信号 ' + signal : '退出码 ' + (code ?? '未知')
  return prefix + ' 失败（' + outcome + '）' + (lastProgressText ? '，最后进展：' + lastProgressText : '') + (outputPath ? '，输出：' + outputPath : '')
}

export function terminateProcessTree(child, { force = false } = {}) {
  if (!child?.pid || (!force && (child.exitCode !== null || child.signalCode !== null))) return
  if (process.platform === 'win32') {
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    spawn(executable, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false }).on('error', () => {})
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

async function queryTree(pid, seen, list = listProcesses, treeReader = readProcessTree) {
  try {
    const rows = await list()
    if (!Array.isArray(rows)) return null
    const tree = await treeReader(pid, { rows })
    if (!tree) return null
      if (tree.root) seen.set(tree.root.pid, { pid: tree.root.pid, processStartedAt: tree.root.startedAt })
      for (const item of tree.processes ?? []) if (item?.pid) seen.set(item.pid, { pid: item.pid, processStartedAt: item.startedAt })
      for (const item of rows) {
        if (!Number.isInteger(item.pid) || seen.has(item.pid)) continue
        const known = seen.get(item.pid)
        if (known) continue
      }
      return { root: tree?.root ?? null, processes: tree?.processes ?? [] }
  } catch {
    return null
  }
}

function sameProcess(item, recorded) {
  if (!recorded) return false
  if (!Number.isFinite(recorded.processStartedAt) || !Number.isFinite(item.startedAt)) return true
  return Math.abs(recorded.processStartedAt - item.startedAt) <= 2000
}

async function residualProcesses(seen, list = listProcesses) {
  try {
    const rows = await list()
    if (!Array.isArray(rows)) return null
    const residual = []
    for (const item of rows) {
      if (!Number.isInteger(item.pid)) continue
      const recorded = seen.get(item.pid)
      if (!recorded) continue
      if (sameProcess(item, recorded)) residual.push(item.pid)
    }
    return residual
  } catch {
    return null
  }
}

async function waitForChildExit(child, graceMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, graceMs)
    const onExit = () => { clearTimeout(timer); resolve(true) }
    child.once('exit', onExit)
  })
}

export function runProcess({
  executable, args = [], cwd, env, timeoutMs, onOutput, onProgress, stage = null, operationId = null, outputPath = null,
  query = null,
}) {
  if (typeof executable !== 'string' || !Array.isArray(args) || !args.every(a => typeof a === 'string') || !(timeoutMs > 0)) {
    throw new Error('受控进程参数无效')
  }
  return new Promise(async (resolve) => {
    const list = query?.listProcesses ?? listProcesses
    const readTree = query?.readProcessTree ?? readProcessTree
    const terminate = query?.terminate ?? terminateProcessTree
    const startedAt = Date.now()
    const progress = []
    const roots = new Map()
    let stdoutTail = ''
    let stderrTail = ''
    let timedOut = false
    let stillRunning = false
    let stillRunningConfirmed = false
    let residualPids = []
    let spawned = false
    let spawnError = null
    let settled = false
    let timer
    let pollTimer
    let pollDone = null
    let childExit = { code: null, signal: null }
    let child
    let outputHandle = null
    let verificationStarted = false
    let verificationPromise = null
    let closeTimer
    if (outputPath) {
      try {
        await mkdir(dirname(outputPath), { recursive: true })
        outputHandle = await open(outputPath, 'w')
      } catch {
        outputHandle = null
      }
    }
    const writeOutput = (chunk) => {
      outputHandle?.write(String(chunk)).catch(() => {})
    }
    const emitProgress = (text, at = Date.now()) => {
      appendProgress(progress, at, text)
      if (progress.length > 0) {
        const last = progress[progress.length - 1]
        onProgress?.({ stage, operationId, at: last.at, text: last.text })
      }
    }
    const finish = async (code, signal = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(closeTimer)
      clearInterval(pollTimer)
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      child?.unref()
      try { await outputHandle?.sync(); await outputHandle?.close() } catch {}
      const endedAt = Date.now()
      const last = progress.at(-1) ?? null
      const isOk = code === 0 && !timedOut && !stillRunning && !spawnError && signal === null
      let error = null
      if (!isOk) {
        const kind = spawnError ? 'spawn' : stillRunning ? 'stillRunning' : timedOut ? 'timeout' : !stdoutTail && !stderrTail ? 'output' : 'exit'
        const unknown = timedOut && stillRunning && !stillRunningConfirmed
        const message = errorMessage({
          phase: stage ?? 'process', stage, timedOut, code, signal,
          spawnMessage: spawnError?.message ?? null,
          lastProgressText: last?.text ?? '',
          outputPath,
          unknown,
        })
        error = {
          code: unknown ? ERROR_CODES.unknown : ERROR_CODES[kind],
          phase: stage ?? 'process',
          type: kind,
          message,
          kernelCode: spawnError?.code ?? null,
          exitCode: code,
          signal,
          timedOut,
          stillRunning,
          outputPath,
        }
      }
      const evidence = {
        operationId,
        stage,
        executable,
        argsTail: args.slice(-4),
        pid: child?.pid ?? null,
        processStartedAt: roots.get(child?.pid)?.processStartedAt ?? null,
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        timeoutMs,
        code,
        signal,
        timedOut,
        stillRunning,
        stillRunningConfirmed,
        residualPids,
        roots: [...roots.values()],
        outputPath,
        stdoutTail,
        stderrTail,
        lastProgressAt: last?.at ?? null,
        lastProgressText: last?.text ?? '',
        progress: [...progress],
        error,
      }
      resolve({ ok: isOk, code, signal, timedOut, stillRunning, stillRunningConfirmed, residualPids, pid: child?.pid ?? null, stdoutTail, stderrTail, durationMs: endedAt - startedAt, ...evidence })
    }
    const hasIdentifiedChild = () => [...roots.values()].some((root) => Number.isInteger(root.pid) && root.pid !== child?.pid)
    const collectRoots = async (pid, seen, { initial = false } = {}) => {
      if (!Number.isInteger(pid)) return null
      const previous = initial ? null : (pollDone ?? Promise.resolve())
      if (previous) await previous
      const run = (async () => {
        const tree = await queryTree(pid, seen, list, readTree)
        if (!tree) return null
        // 子进程可能在 root 退出后才被枚举到，统一并入 roots。
        if (tree.root) roots.set(tree.root.pid, { pid: tree.root.pid, processStartedAt: tree.root.startedAt })
        for (const item of tree.processes) if (item.pid) roots.set(item.pid, { pid: item.pid, processStartedAt: item.startedAt })
        return tree
      })()
      pollDone = run.catch(() => null)
      return run
    }
    try {
      child = spawn(executable, args, { shell: false, cwd, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      spawnError = error
      stderrTail = error.message
      emitProgress(error.message)
      await finish(null)
      return
    }
    child.once('spawn', () => {
      spawned = true
      void collectRoots(child.pid, roots, { initial: true })
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const onData = (chunk, fromStderr) => {
      if (fromStderr) stderrTail = (stderrTail + chunk).slice(-OUTPUT_LIMIT)
      else stdoutTail = (stdoutTail + chunk).slice(-OUTPUT_LIMIT)
      writeOutput(chunk)
      const lines = String(chunk).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      for (const line of lines) emitProgress(line)
      onOutput?.(chunk)
    }
    child.stdout.on('data', (chunk) => onData(chunk, false))
    child.stderr.on('data', (chunk) => onData(chunk, true))
    child.on('error', (error) => {
      spawnError = error
      stderrTail = (stderrTail + error.message).slice(-OUTPUT_LIMIT)
      emitProgress(error.message)
    })
    child.on('exit', (code, signal) => {
      childExit = { code, signal }
    })
    const confirmTimeout = async () => {
      if (timedOut) return
      timedOut = true
      clearTimeout(timer)
      if (spawned && child?.pid) {
        const pending = pollDone
        if (pending) await pending
        await collectRoots(child.pid, roots)
        terminate(child, { force: true })
      }
      const exited = spawned && child?.pid ? await waitForChildExit(child, KILL_GRACE_MS) : true
      if (!exited) {
        if (spawned && child?.pid) await collectRoots(child.pid, roots)
        if (spawned && child?.pid) terminate(child, { force: true })
        await waitForChildExit(child, KILL_GRACE_MS)
      }
      // close 只可能在超时前触发；超时后必须走统一残留核验，不能被提前误判为已退出。
      const residual = spawned && child?.pid ? await residualProcesses(roots, list) : []
      if (residual === null) {
        residualPids = []
        stillRunning = true
        stillRunningConfirmed = false
      } else {
        residualPids = residual
        stillRunning = residual.length > 0
        stillRunningConfirmed = residual.length > 0
      }
      if (residual && residual.length === 0 && !hasIdentifiedChild() && spawned && child?.pid) {
        const late = await collectRoots(child.pid, roots)
        if (late) {
          const again = await residualProcesses(roots, list)
          if (again === null) {
            residualPids = []
            stillRunning = true
            stillRunningConfirmed = false
          } else {
            residualPids = again
            stillRunning = again.length > 0
            stillRunningConfirmed = again.length > 0
          }
        }
      }
      await finish(childExit.code ?? child?.exitCode ?? null, childExit.signal ?? child?.signalCode ?? null)
    }
    const settleTimeout = () => {
      if (verificationStarted) return verificationPromise
      verificationStarted = true
      verificationPromise = confirmTimeout().catch(() => finish(childExit.code ?? null, childExit.signal ?? null))
      return verificationPromise
    }
    child.on('close', (code, signal) => {
      childExit = { code, signal }
      if (timedOut || verificationStarted) {
        if (!verificationStarted) void settleTimeout()
        return
      }
      const delay = Math.max(0, QUERY_INTERVAL_MS - (Date.now() - startedAt) % QUERY_INTERVAL_MS)
      closeTimer = setTimeout(() => { if (!settled && !timedOut && !verificationStarted) void finish(code, signal) }, delay)
    })
    pollTimer = setInterval(() => {
      if (spawned && child?.pid && !settled) void collectRoots(child.pid, roots)
    }, QUERY_INTERVAL_MS)
    pollTimer.unref?.()
    timer = setTimeout(() => { void settleTimeout() }, timeoutMs)
  })
}
