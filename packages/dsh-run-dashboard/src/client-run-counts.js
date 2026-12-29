import { countsAsRunning } from './lib/state.mjs'
import { isOnceRunId } from './model/once.js'
import { countedRun, HEARTBEAT_INTERVAL_MS, RUN_COUNTS_EVENT } from './shared/run-counts.js'

const STREAM_TIMEOUT_MS = 3 * HEARTBEAT_INTERVAL_MS
const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 30 * RETRY_MIN_MS

// 不完整的心跳不代表归零。校准必须能按编号、代次和状态逐项比对。
function validCounts(data) {
  if (data?.ok === false) return true
  if (data?.ok !== true || !Array.isArray(data.runs)) return false
  const ids = new Set()
  for (const run of data.runs) {
    if (typeof run?.runId !== 'string' || !run.runId.trim() || isOnceRunId(run.runId) || ids.has(run.runId)
      || !Number.isSafeInteger(run.runSeq) || run.runSeq < 1 || !countedRun(run)) return false
    ids.add(run.runId)
  }
  return true
}

export function countsMatch(state, snapshot) {
  if (state.runsFailed || state.storeCorrupted || !state.runsLoaded) return false
  const active = new Map(state.runs.filter(countedRun).map(run => [run.runId, run]))
  return active.size === snapshot.runs.length && snapshot.runs.every(run => {
    const row = active.get(run.runId)
    return row?.runSeq === run.runSeq && row.state === run.state
  })
}

export const ballBadgeOf = data => data?.ok !== true || !Array.isArray(data.runs)
  ? { unknown: true, count: 0 }
  : { unknown: false, count: data.runs.filter(run => countsAsRunning(run.state)).length }

// 响应头到达后正文也可能停住。超时释放读闸，旧响应不得再覆盖下一拍。
export async function readPanelSnapshot(fetchJson, path, workspaceId, request = new AbortController()) {
  const { signal } = request
  const deadline = setTimeout(() => request.abort(), 2 * HEARTBEAT_INTERVAL_MS)
  const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve({ ok: false, code: 'network' }), { once: true }))
  try {
    return await Promise.race([fetchJson(path, { signal }, workspaceId), stopped])
  } catch (error) {
    return { ok: false, code: 'network', reason: String(error?.message ?? error) }
  } finally {
    clearTimeout(deadline)
  }
}

// 球与面板共享同一条全局流。CONNECTING 由浏览器接管；永久关闭或静默失联才手动重建。
export function subscribeRunCounts(url, handlers) {
  const Factory = globalThis.EventSource
  if (typeof Factory !== 'function') return () => {}
  let active = null
  let retry = RETRY_MIN_MS
  let timer
  let disposed = false
  const drop = () => {
    clearTimeout(timer)
    active?.close()
    active = null
  }
  const reconnect = () => {
    drop()
    timer = setTimeout(connect, retry)
    retry = Math.min(retry * 2, RETRY_MAX_MS)
  }
  function connect() {
    if (disposed) return
    let source
    try {
      source = new Factory(url)
    } catch {
      handlers.current?.error?.()
      reconnect()
      return
    }
    active = source
    const listen = (name, fn) => source.addEventListener(name, event => {
      if (source === active) fn(event)
    })
    const watch = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        handlers.current?.error?.()
        reconnect()
      }, STREAM_TIMEOUT_MS)
    }
    watch()
    listen('open', () => handlers.current?.open?.())
    listen('error', () => {
      handlers.current?.error?.()
      if (source.readyState === 2) reconnect()
    })
    const receive = (name, fn) => listen(name, event => {
      let data
      try { data = JSON.parse(event.data) } catch { return }
      fn(data)
    })
    receive('message', frame => handlers.current?.frame(frame))
    receive(RUN_COUNTS_EVENT, data => {
      if (!validCounts(data)) return
      retry = RETRY_MIN_MS
      watch()
      handlers.current?.counts(data)
    })
  }
  connect()
  return () => {
    disposed = true
    drop()
  }
}
