import { hasFailureMark, isUnconfirmed } from './lib/state.mjs'
import { orphanLabelOf } from './client-list/format.js'

// 已就绪是正常运行的常态，不再单独占一行文字；只有等待、超时与取消需要提示
const readinessLabels = new Map([
  ['waiting', '等待就绪'], ['timeout', '就绪超时'], ['cancelled', '就绪检查已取消'],
])

function readinessOf(record) {
  if (record?.state !== 'running' || record.environmentPending || !Number.isInteger(record.runSeq) || record.runSeq <= 0) return null
  return record.readiness?.runSeq === record.runSeq ? record.readiness.status : null
}

export const readinessLabel = record => readinessLabels.get(readinessOf(record)) ?? null

function isIssue(record) {
  return record && (isUnconfirmed(record.state) || hasFailureMark(record.state)
    || record.logWriteFailed === true || readinessOf(record) === 'timeout')
}

// 从分组和显示过滤前的记录取异常；普通外区视图不包含已失败的终态。
export function issueRowsOf(plan, runs, loadedPath, orphanName = orphanLabelOf) {
  const rows = plan.configRows.filter(row => isIssue(row.record))
  for (const { record } of plan.orphans) {
    if (isIssue(record)) rows.push({ kind: 'orphan', record, label: orphanName(record) })
  }
  const seen = new Set(rows.map(row => row.record.runId))
  for (const record of runs) {
    if (!record.workspace || !record.configId || record.workspace === loadedPath || seen.has(record.runId) || !isIssue(record)) continue
    rows.push({ kind: 'other', record, label: record.configLabel ?? record.configId, workspaceName: record.workspace })
    seen.add(record.runId)
  }
  return rows
}
