import { countsAsRunning } from './lib/state.mjs'
import { isOnceRunId } from './model/once.js'
import { countedRun, RUN_COUNTS_INTERVAL_MS, RUN_COUNTS_TYPE } from './shared/run-counts.js'

// 不完整的公共通知不代表归零。校准必须能按编号、代次和状态逐项比对。
export function isRunCounts(data) {
  if (data?.type !== RUN_COUNTS_TYPE) return false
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
  const deadline = setTimeout(() => request.abort(), 2 * RUN_COUNTS_INTERVAL_MS)
  const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve({ ok: false, code: 'network' }), { once: true }))
  try {
    return await Promise.race([fetchJson(path, { signal }, workspaceId), stopped])
  } catch (error) {
    return { ok: false, code: 'network', reason: String(error?.message ?? error) }
  } finally {
    clearTimeout(deadline)
  }
}
