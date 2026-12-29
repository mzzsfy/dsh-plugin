import { countsAsPendingConfirmation, countsAsRunning, displayRunState } from '../lib/state.mjs'

export const HEARTBEAT_INTERVAL_MS = 15 * 1000
export const RUN_COUNTS_EVENT = 'run-counts'

// 全局计数只看持久记录，不随心跳发送配置、工作区、历史或日志。
export const countedRun = run => countsAsRunning(displayRunState(run)) || countsAsPendingConfirmation(run.state)

export function countSnapshot({ ok, runs }) {
  if (!ok) return { ok: false }
  return { ok: true, runs: runs.filter(countedRun).map(({ runId, runSeq, state }) => ({ runId, runSeq, state })) }
}
