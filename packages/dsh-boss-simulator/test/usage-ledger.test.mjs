// D10(CAP-09)usage 权威合并对账:retry/重读/fork 继承不双计,chunk+message 双通道一致,缺 usage 走 unknown。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTask, defineWorkItem, authorizeTask } from '../lib/core/task.mjs'
import { recordRun } from '../lib/core/task.mjs'
import { convergeRunUsage, mergeRunUsage, taskUsageSummary } from '../lib/core/usage.mjs'
import { projectTaskDetail, projectTaskSummary } from '../lib/core/query.mjs'

function seededAggregate() {
  const now = () => 1
  const created = createTask({ taskId: 't-u', title: 'usage', projectWorkspaceId: 'ws', definition: { goal: 'g', acceptanceCriteria: [{ criterionId: 'c1', text: 'c' }], dependencyTaskIds: [] }, now })
  let agg = created.result
  agg = defineWorkItem(agg, { workItemId: 'w1', title: 'w', requiredCriterionIds: ['c1'] }).result.aggregate
  agg = authorizeTask(agg, { sourceMessageRef: { sessionId: 's0', messageId: 'm0' } }).result.aggregate
  return agg
}

function withRun(agg) {
  return recordRun(agg, { runId: 'r1', workItemId: 'w1', phase: 'implement', sessionId: 's1', requestId: 'q1', slotKey: 'w1', globalControl: { globalStopped: false, globalStopGeneration: 0, taskAllows: {} } }).result.aggregate
}

const USAGE = { invocationKey: 'inv-1', inputTokens: 10, outputTokens: 5, model: 'm' }

test('BOSS-02 未上报不落零；已知零与未上报按任一顺序合并均为部分', () => {
  const empty = withRun(seededAggregate())
  const missing = mergeRunUsage(empty, { runId: 'r1' }).result.aggregate
  assert.equal(missing.runs.r1.tokenTotal, null)
  const zero = { ...USAGE, inputTokens: 0, outputTokens: 0 }
  for (const entries of [[null, zero], [zero, null]]) {
    let agg = empty
    for (const usage of entries) agg = mergeRunUsage(agg, { runId: 'r1', usage }).result.aggregate
    assert.equal(agg.runs.r1.usageCoverage, 'partial')
    assert.deepEqual(taskUsageSummary(agg), { tokenTotal: 0, coverage: 'partial' })
  }
  assert.deepEqual(taskUsageSummary({ runs: { r1: { usageCoverage: 'complete', tokenTotal: 0 }, r2: missing.runs.r1 } }), { tokenTotal: 0, coverage: 'partial' })
})

test('BOSS-02 历史记录无完整度，逐次、任务和迟到归并保留证据，不推断完整', () => {
  for (const [fields, tokenTotal, coverage] of [
    [{}, null, 'unknown'], [{ tokenTotal: 0 }, null, 'unknown'], [{ tokenTotal: 9 }, 9, 'partial'],
    [{ knownTokenTotal: 5 }, 5, 'partial'], [{ tokenTotal: null, usageCoverage: 'complete' }, null, 'unknown'],
  ]) {
    const agg = withRun(seededAggregate())
    const run = agg.runs.r1
    delete run.usageCoverage
    Object.assign(run, fields, { state: 'settled' })
    const before = { ...run }
    for (const view of [projectTaskSummary(agg), projectTaskDetail(agg, {})]) {
      assert.deepEqual(view.usage, { tokenTotal, coverage })
      assert.deepEqual([view.runs[0].tokenTotal, view.runs[0].usageCoverage], [tokenTotal, coverage])
    }
    assert.deepEqual(run, before)
    const next = mergeRunUsage(agg, { runId: 'r1', usage: USAGE }).result.aggregate
    assert.deepEqual(taskUsageSummary(next), { tokenTotal: (tokenTotal ?? 0) + 15, coverage: 'partial' })
  }
})

test('BOSS-03 调用或单次执行的总数溢出时，不抹除之前有效的用量', () => {
  for (const outputTokens of [0, 1]) {
    const agg = withRun(seededAggregate())
    agg.runs.r1.observedUsage = { good: USAGE, bad: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens } }
    const next = convergeRunUsage(agg, 'r1').result.aggregate
    assert.deepEqual(taskUsageSummary(next), { tokenTotal: 15, coverage: 'partial' })
    assert.equal(next.runs.r1.usageDiagnostic.invocationKey, 'bad')
  }
})

test('BOSS-03 跨执行相加溢出时，不展示不精确的完整总数', () => {
  const runs = { good: { tokenTotal: 15, usageCoverage: 'complete' }, bad: { tokenTotal: Number.MAX_SAFE_INTEGER, usageCoverage: 'complete' } }
  assert.deepEqual(taskUsageSummary({ runs }), { tokenTotal: null, coverage: 'unknown' })
})

test('retry 同 invocationKey 不双计,不一致拒绝', () => {
  const agg = mergeRunUsage(withRun(seededAggregate()), { runId: 'r1', usage: USAGE }).result.aggregate
  const replay = mergeRunUsage(agg, { runId: 'r1', usage: { ...USAGE } })
  assert.equal(replay.ok, true)
  assert.equal(replay.result.aggregate.runs.r1.tokenTotal, 15)
  const conflict = mergeRunUsage(agg, { runId: 'r1', usage: { ...USAGE, inputTokens: 99 } })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'INVALID_ARGUMENT')
})

test('fork 继承同 key 归并到首 Run,跨 Run 不重复入总量', () => {
  let agg = withRun(seededAggregate())
  agg = recordRun(agg, { runId: 'r2', workItemId: 'w1', phase: 'implement', sessionId: 's2', requestId: 'q2', globalControl: { globalStopped: false, globalStopGeneration: 0, taskAllows: {} } }).result.aggregate
  agg = mergeRunUsage(agg, { runId: 'r1', usage: USAGE }).result.aggregate
  // fork 子 Run 回报同 invocationKey(继承父调用),不双计
  const merged = mergeRunUsage(agg, { runId: 'r2', usage: { ...USAGE } })
  assert.equal(merged.ok, true)
  assert.equal(merged.result.aggregate.runs.r1.tokenTotal, 15)
  assert.equal(merged.result.aggregate.runs.r2.knownTokenTotal ?? 0, 0)
})

test('chunk 与 message 双通道同 key 一致合并;缺 usage 计 unknown', () => {
  let agg = withRun(seededAggregate())
  agg = mergeRunUsage(agg, { runId: 'r1', usage: { ...USAGE, invocationKey: 'chunk-1', inputTokens: 3, outputTokens: 2 } }).result.aggregate
  agg = mergeRunUsage(agg, { runId: 'r1', usage: { ...USAGE, invocationKey: 'msg-1', inputTokens: 4, outputTokens: 1 } }).result.aggregate
  assert.equal(agg.runs.r1.tokenTotal, 10)
  assert.equal(agg.runs.r1.usageCoverage, 'complete')
  const unknown = mergeRunUsage(agg, { runId: 'r1' })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.result.aggregate.runs.r1.unknownUsageCount, 1)
  assert.equal(unknown.result.aggregate.runs.r1.usageCoverage, 'partial')
  assert.equal(taskUsageSummary(unknown.result.aggregate).coverage, 'partial')
})

test('明确零调用 coverage=complete 且总量 0', () => {
  const agg = mergeRunUsage(withRun(seededAggregate()), { runId: 'r1', completeUsage: true }).result.aggregate
  assert.equal(agg.runs.r1.usageCoverage, 'complete')
  assert.equal(agg.runs.r1.tokenTotal, 0)
})

// ── R13 终态收敛的"确有证据零调用":completeUsage 才落 complete ──────────────
test('convergeRunUsage:完整收敛标记把零观察项记作 complete,缺省只到 unknown', () => {
  const agg = withRun(seededAggregate())
  const plain = convergeRunUsage(agg, 'r1')
  assert.equal(plain.ok, true)
  assert.equal(plain.result.aggregate.runs.r1.usageCoverage, 'unknown', '无观察项且无零调用证据:不得声称完整')
  const complete = convergeRunUsage(agg, 'r1', { completeUsage: true })
  assert.equal(complete.ok, true)
  assert.equal(complete.result.aggregate.runs.r1.usageCoverage, 'complete', 'prompt 未受理即拒 = 零调用有证据')
  assert.equal(complete.result.aggregate.runs.r1.tokenTotal, 0)
})
