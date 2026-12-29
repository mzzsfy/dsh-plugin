import { get } from 'node:http'
import { connect } from 'node:net'
import { DEFAULT_READINESS_TIMEOUT_MS, MAX_READINESS_TEXT_UNITS, validateReadiness } from '../model/readiness.js'
import { PAGE_BYTE_BUDGET, readExact } from './log-reader.mjs'
import { countsAsRunning, isPreparing, isTerminal, isUnconfirmed } from './state.mjs'

export const DEFAULT_WAIT_TIMEOUT_MS = 10 * 1000
export const MAX_WAIT_TIMEOUT_MS = 60 * 1000
const PROBE_INTERVAL_MS = 1000
const PROBE_REQUEST_MS = 2 * 1000
const LOOPBACK = '127.0.0.1'
const running = record => countsAsRunning(record?.state) && !record.environmentPending

// 按字节找字面量，跨块只复制可能成词的短尾，写失败的空洞两侧不能拼接。
function matcher(text) {
  const pattern = Buffer.from(text)
  const overlap = pattern.length - 1
  let tail = Buffer.alloc(0)
  let end
  return ({ buffer, byteStart }) => {
    if (buffer.includes(pattern)) return true
    if (!overlap) return false
    const adjacent = end === byteStart
    const seam = adjacent ? Buffer.concat([tail, buffer.subarray(0, overlap)]) : buffer
    if (adjacent && seam.includes(pattern)) return true
    tail = Buffer.from((buffer.length >= overlap ? buffer : seam).subarray(-overlap))
    end = byteStart + buffer.length
    return false
  }
}

// 每次只持有一个套接字。直连数字地址，保留用户填写的 Host，不使用全局代理或 Cookie。
function probe(spec, ready) {
  const url = spec.kind === 'http' ? new URL(spec.url) : null
  let timer, active
  function attempt() {
    function done(ok) {
      if (active !== request) return
      clearTimeout(timer)
      active = null
      request.destroy()
      if (ok) ready()
      else timer = setTimeout(attempt, PROBE_INTERVAL_MS)
    }
    const request = url
      ? get({
          agent: false, hostname: url.hostname === '[::1]' ? '::1' : LOOPBACK,
          port: url.port || 80, path: url.pathname, headers: { host: url.host },
        }, response => {
          response.destroy()
          done(response.statusCode >= 200 && response.statusCode < 300)
        })
      : connect({ host: LOOPBACK, port: spec.port }, () => done(true))
    active = request
    request.once('error', () => done(false))
    timer = setTimeout(() => done(false), PROBE_REQUEST_MS)
  }
  attempt()
  return () => {
    clearTimeout(timer)
    const request = active
    active = null
    request?.destroy()
  }
}

// 并发等待共用服务事件订阅；空闲时不保留输出监听或定时器。
function subscriptions(events, signal) {
  const observers = new Map()
  function dispatch(runId, chunk) {
    const group = observers.get(runId)
    if (group) for (const observer of [...group]) observer.check(chunk, runId)
  }
  function cancelAll() {
    for (const group of observers.values()) for (const observer of group) observer.cancel()
  }
  return (ids, check, cancel) => {
    const observer = { check, cancel }
    if (!observers.size) {
      events.on('record-changed', dispatch)
      events.on('record-removed', dispatch)
      events.on('output', dispatch)
      signal.addEventListener('abort', cancelAll, { once: true })
    }
    for (const id of ids) {
      if (!observers.has(id)) observers.set(id, new Set())
      observers.get(id).add(observer)
    }
    return () => {
      for (const id of ids) {
        const group = observers.get(id)
        group.delete(observer)
        if (!group.size) observers.delete(id)
      }
      if (!observers.size) {
        events.off('record-changed', dispatch)
        events.off('record-removed', dispatch)
        events.off('output', dispatch)
        signal.removeEventListener('abort', cancelAll)
      }
    }
  }
}

// 先订阅再读尾窗，读取期间实时匹配新块，并保留与快照交界的短前缀。
// 只读首个实时块之前的字节，避免窗口前移时重复计算接缝或漏掉旧尾。
function logMatch(q, windowOfResolved) {
  const pattern = Buffer.from(q)
  const append = matcher(q)
  let first, prefix = Buffer.alloc(0), reading = true, complete = true
  return {
    append(chunk) {
      if (reading && complete) {
        first ??= chunk.byteStart
        const left = pattern.length - 1 - prefix.length
        if (chunk.byteStart === first + prefix.length) {
          prefix = Buffer.concat([prefix, chunk.buffer.subarray(0, left)])
          complete = chunk.buffer.length <= left
        } else complete = false
      }
      return append(chunk)
    },
    async read(record) {
      const snapshot = await windowOfResolved(record, async ({ handle, resolved }) => {
        if (record.runSeq !== resolved.runSeq) return { error: 'run/conflict' }
        // total 是可展示的完整字符边界；等待按原始字节接续，必须包含末尾尚未闭合的字节。
        const end = Math.min(first ?? Infinity, resolved.writtenPos ?? resolved.total)
        if (end < (record.mainStartByte ?? 0)) return { error: 'run/conflict' }
        const start = Math.max(record.mainStartByte ?? 0, end - PAGE_BYTE_BUDGET)
        const { ok, buffer } = await readExact(handle, start, end)
        return ok ? { buffer, end } : { error: 'log/unreadable' }
      })
      reading = false
      if (!snapshot?.buffer) return { error: snapshot?.error ?? snapshot?.reason ?? 'log/unreadable' }
      const { buffer, end } = snapshot
      if (buffer.includes(pattern)) return { matched: true }
      const tail = buffer.subarray(Math.max(0, buffer.length - pattern.length + 1))
      if (first !== undefined && first !== end) return { matched: false }
      const seam = Buffer.concat([tail, prefix])
      // 若实时部分尚短，后续块仍可能与快照开头的匹配前缀连成一词。
      if (complete) append({ buffer: seam, byteStart: end - tail.length })
      return { matched: seam.includes(pattern) }
    },
  }
}

const failure = (code, reason) => ({ ok: false, code, reason })
const invalid = parameter => ({ ...failure('run/invalid', 'invalid-argument'), parameter })
const notFound = () => failure('run/not-found', 'not-found')
const mismatch = () => failure('workspace/unavailable', 'workspace-mismatch')
const cancelled = () => failure('internal', 'cancelled')

export function createReadiness({ events, lookup, update, changed, signal, observationLost, pendingRestart, windowOfResolved }) {
  const subscribe = subscriptions(events, signal)

  function start(record, input) {
    if (!input || signal.aborted || !running(record)) return
    const { runId, runSeq } = record
    const current = lookup(runId)
    if (!running(current) || current.runSeq !== runSeq || current.readiness?.runSeq === runSeq) return
    const { value: spec } = validateReadiness(input)
    if (!spec) return
    const match = spec.kind === 'log' ? matcher(spec.text) : null
    const readiness = { kind: spec.kind, status: 'waiting', runSeq }
    update(runId, { readiness })
    let stopProbe, done = false
    const active = row => running(row) && !observationLost(runId)
    function finish(status) {
      if (done) return
      done = true
      unsubscribe()
      clearTimeout(timer)
      stopProbe?.()
      const row = lookup(runId)
      if (row?.runSeq !== runSeq || row.readiness !== readiness) return
      update(runId, { readiness: { ...readiness, status: active(row) && !signal.aborted ? status : 'cancelled' } })
      changed(runId)
    }
    const unsubscribe = subscribe([runId], chunk => {
      const row = lookup(runId)
      if (!active(row) || row.runSeq !== runSeq) return finish('cancelled')
      if (match && chunk?.main && chunk.runSeq === runSeq && match(chunk)) finish('ready')
    }, () => finish('cancelled'))
    const timer = setTimeout(() => finish('timeout'), spec.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS)
    if (!match) stopProbe = probe(spec, () => finish('ready'))
  }

  async function wait({ runId, workspace, until, q, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, signal: caller }) {
    if (typeof runId !== 'string' || !runId.trim()) return invalid('runId')
    if (!workspace) return failure('workspace/unavailable', 'no-workspace')
    if (!['running', 'ready', 'exit', 'log'].includes(until)) return invalid('until')
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_WAIT_TIMEOUT_MS) return invalid('timeoutMs')
    if (until === 'log' ? typeof q !== 'string' || !q.trim() || q.length > MAX_READINESS_TEXT_UNITS : q !== undefined) return invalid('q')
    if (caller?.aborted || signal.aborted) return cancelled()
    const target = lookup(runId)
    const previous = !target && pendingRestart(runId)
    if (!target && !previous) return notFound()
    if ((target || previous).workspace !== workspace) return mismatch()

    const result = Promise.withResolvers()
    const log = until === 'log' ? logMatch(q, windowOfResolved) : null
    let done = false, runSeq, snapshot
    const abort = () => finish(cancelled())
    const ids = previous ? [runId, previous.runId] : [runId]
    const unsubscribe = subscribe(ids, check, abort)
    const timer = setTimeout(() => check(null, runId, true), timeoutMs)
    caller?.addEventListener('abort', abort, { once: true })

    function finish(value) {
      if (done) return
      done = true
      clearTimeout(timer)
      unsubscribe()
      caller?.removeEventListener('abort', abort)
      result.resolve(value)
    }

    function check(chunk, source, expired = false) {
      if (done || (chunk && (source !== runId || !log))) return
      if (signal.aborted || caller?.aborted) return abort()
      const row = lookup(runId)
      if (!row) {
        // 重启受理后旧号尚在停止中；只有本次事务仍指向新号时才能继续等。
        const pending = previous && pendingRestart(runId)
        if (!pending || pending.runId !== previous.runId || pending.restartTransaction !== 'stopping') return finish(notFound())
        if (pending.workspace !== workspace) return finish(mismatch())
        if (expired) finish({ ok: true, runId, runSeq: null, state: 'restarting', until, matched: false, timedOut: true, reason: 'timeout' })
        return
      }
      if (row.workspace !== workspace) return finish(mismatch())
      if (runSeq !== undefined && row.runSeq !== runSeq) return finish(failure('run/conflict', 'run-changed'))
      const state = countsAsRunning(row.state) && row.environmentPending ? 'starting' : row.state
      const readiness = row.readiness?.runSeq === row.runSeq ? row.readiness : null
      const report = reason => finish({
        ok: true, runId, runSeq: row.runSeq, state, until, matched: !reason, timedOut: reason === 'timeout',
        ...(reason && { reason }), ...(readiness && { readiness }),
        ...(isTerminal(state) && { exitCode: row.exitCode }),
      })
      if (isUnconfirmed(state) || observationLost(runId)) return report('unconfirmed')
      if (expired) return report('timeout')
      if (isPreparing(state)) return
      const ended = isTerminal(state)
      if (row.environmentPending || (ended && !['exited', 'stopped', 'failed-exit'].includes(state))) return report('ended')
      if (until === 'exit') return ended ? report() : undefined
      if (log) {
        if (runSeq === undefined) {
          runSeq = row.runSeq
          log.read(row).then(value => {
            snapshot = value
            check()
          }, () => finish(failure('log/unreadable', 'read-failed')))
        }
        if (chunk?.main && chunk.runSeq === runSeq && log.append(chunk)) return report()
        if (!snapshot) return
        if (snapshot.error) return finish(failure(snapshot.error, 'read-failed'))
        if (snapshot.matched) return report()
        if (ended) report('ended')
        return
      }
      if (!running(row)) return report('ended')
      if (until === 'running') return report()
      runSeq = row.runSeq
      if (!readiness) return report('readiness-not-configured')
      if (readiness.status === 'timeout') return report('readiness-timeout')
      if (readiness.status === 'ready') return report()
      if (readiness.status === 'cancelled') report('ended')
    }
    check()
    return result.promise
  }

  return { start, wait }
}
