import { countsAsPendingConfirmation, countsAsRunning, displayRunState } from '../lib/state.mjs'

export const RUN_COUNTS_INTERVAL_MS = 15 * 1000
export const RUN_COUNTS_TYPE = 'run-counts'

// 公共通知只携带计数相关的持久记录，不发送配置、工作区、历史或日志。
export const countedRun = run => countsAsRunning(displayRunState(run)) || countsAsPendingConfirmation(run.state)

export function countSnapshot({ ok, runs }) {
  if (!ok) return { type: RUN_COUNTS_TYPE, ok: false }
  return { type: RUN_COUNTS_TYPE, ok: true, runs: runs.filter(countedRun).map(({ runId, runSeq, state }) => ({ runId, runSeq, state })) }
}
