// 用量归并:usageLedger 键→已采纳值;同键重读/重试/fork 继承不双计(DATA-08);
// coverage 语义: null/unknown=情况未知,0/complete=确有报告且为零,部分缺失=partial(DATA-15)
import { fail, pass } from './command.mjs'

function tokensOf(usage) {
  const input = usage?.inputTokens
  const output = usage?.outputTokens
  const cacheRead = usage?.cacheReadTokens ?? 0
  const cacheWrite = usage?.cacheWriteTokens ?? 0
  if (![input, output, cacheRead, cacheWrite].every((v) => v === null || v === undefined || (Number.isInteger(v) && v >= 0))) return null
  if (input === null || input === undefined || output === null || output === undefined) return null
  return input + output + cacheRead + cacheWrite
}

// 已知数和报告完整度是两件事。没有完整度的历史零可能只是占位值。
export function runUsageSummary(run) {
  const total = run.knownTokenTotal ?? run.tokenTotal
  const reported = run.usageCoverage === 'complete' || run.usageCoverage === 'partial'
  if (!Number.isSafeInteger(total) || total < 0 || (total === 0 && !reported)) {
    return { tokenTotal: null, usageCoverage: 'unknown' }
  }
  const complete = run.usageCoverage === 'complete' && !run.usageDiagnostic && !run.unknownUsageCount
  return { tokenTotal: total, usageCoverage: complete ? 'complete' : 'partial' }
}

// usage: { invocationKey, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, model } 或 null(未知)
// completeUsage: 明确没有任何调用时以 completeUsage=true 提交
export function mergeRunUsage(aggregate, { runId, usage, invocationKey = usage?.invocationKey, completeUsage = false }) {
  const run = aggregate.runs[runId]
  if (!run) return fail('NOT_FOUND', `Run 不存在: ${runId}`)
  const ledger = { ...aggregate.usageLedger }
  const tokens = usage ? tokensOf(usage) : null
  if (usage && tokens === null) return fail('INVALID_ARGUMENT', 'usage 数值非法')
  if (usage && !invocationKey) return fail('INVALID_ARGUMENT', '用量缺少 invocationKey')
  if (invocationKey) {
    if (Object.hasOwn(ledger, invocationKey)) {
      return ledger[invocationKey].tokens === tokens ? pass({ aggregate })
        : fail('INVALID_ARGUMENT', `同 invocationKey 用量不一致: ${invocationKey}`)
    }
    ledger[invocationKey] = { runId, model: usage?.model ?? null, tokens }
  }
  const prior = runUsageSummary(run)
  const known = prior.tokenTotal !== null || tokens !== null || completeUsage
  const total = (prior.tokenTotal ?? 0) + (tokens ?? 0)
  if (!Number.isSafeInteger(total)) return fail('INVALID_ARGUMENT', 'usage 累计超出安全整数范围')
  const unknownUsageCount = (run.unknownUsageCount ?? 0) + (tokens === null && !completeUsage ? 1 : 0)
  // 只有新记录的显式初始态才能由首条有效上报转为完整；历史缺字段不是初始态。
  const initial = run.usageCoverage === 'unknown' && run.tokenTotal == null && (run.knownTokenTotal ?? 0) === 0
  const incomplete = unknownUsageCount > 0 || run.usageDiagnostic || (!initial && prior.usageCoverage !== 'complete')
  const usageCoverage = !known ? 'unknown' : incomplete ? 'partial' : 'complete'
  const updated = { ...run, tokenTotal: known ? total : null, usageCoverage, unknownUsageCount, knownTokenTotal: total }
  return pass({ aggregate: { ...aggregate, usageLedger: ledger, runs: { ...aggregate.runs, [runId]: updated } } })
}

// 每条持久事件单独结算；坏项只影响完整度，不回滚同轮其他调用。
export function settleObservedUsage(aggregate, runId, invocationKey, usage) {
  const merged = mergeRunUsage(aggregate, { runId, invocationKey, usage })
  if (merged.ok) return merged.result.aggregate
  const next = mergeRunUsage(aggregate, { runId, invocationKey, usage: null }).result?.aggregate ?? aggregate
  const run = next.runs[runId]
  const diagnosed = { ...run, usageDiagnostic: { code: merged.code, message: merged.message, invocationKey } }
  return { ...next, runs: { ...next.runs, [runId]: { ...diagnosed, ...runUsageSummary(diagnosed) } } }
}

// 跟随期观察:把一次模型调用的用量挂在 Run 上,终态收敛时才并入台账。
// usage 为 null 表示该次调用没有报用量(coverage 因此不能算 complete)。
export function noteRunUsage(aggregate, { runId, invocationKey, usage }) {
  const run = aggregate.runs[runId]
  if (!run) return fail('NOT_FOUND', `Run 不存在: ${runId}`)
  if (typeof invocationKey !== 'string' || !invocationKey) return fail('INVALID_ARGUMENT', '用量缺少 invocationKey')
  const observed = { ...(run.observedUsage ?? {}) }
  if (Object.hasOwn(observed, invocationKey)) {
    return JSON.stringify(observed[invocationKey]) === JSON.stringify(usage)
      ? pass({ aggregate, replayed: true })
      : fail('INVALID_ARGUMENT', `同 invocationKey 用量不一致: ${invocationKey}`)
  }
  observed[invocationKey] = usage
  return pass({ aggregate: { ...aggregate, runs: { ...aggregate.runs, [runId]: { ...run, observedUsage: observed } } } })
}

// Run 终态收敛:观察到的逐调用用量并入台账与 tokenTotal,随后清空观察区避免与台账双份。
// completeUsage=true 表示"确有证据本轮零调用"(如派发在 prompt 受理前即被拒):此时按明确零入账,
// coverage 才可能落到 complete;否则缺观察项只能算 unknown/partial。
export function convergeRunUsage(aggregate, runId, { completeUsage = false } = {}) {
  const run = aggregate.runs[runId]
  if (!run) return fail('NOT_FOUND', `Run 不存在: ${runId}`)
  let next = aggregate
  const observed = Object.entries(run.observedUsage ?? {})
  for (const [invocationKey, usage] of observed) {
    next = settleObservedUsage(next, runId, invocationKey, usage)
  }
  if (completeUsage && observed.length === 0) {
    const merged = mergeRunUsage(next, { runId, usage: null, completeUsage: true })
    if (!merged.ok) return merged
    next = merged.result.aggregate
  }
  const { observedUsage, ...rest } = next.runs[runId]
  return pass({ aggregate: { ...next, runs: { ...next.runs, [runId]: rest } } })
}

// Task 汇总:全部 Run 并集;unknown 不换算为 0
export function taskUsageSummary(aggregate) {
  const runs = Object.values(aggregate.runs)
  let tokenTotal = null
  let complete = true
  for (const run of runs) {
    const usage = runUsageSummary(run)
    if (usage.usageCoverage !== 'complete') complete = false
    if (usage.tokenTotal === null) continue
    tokenTotal = (tokenTotal ?? 0) + usage.tokenTotal
    if (!Number.isSafeInteger(tokenTotal)) return { tokenTotal: null, coverage: 'unknown' }
  }
  return { tokenTotal, coverage: tokenTotal === null ? 'unknown' : complete ? 'complete' : 'partial' }
}
