// 最近请求的轻量摘要:常驻投影只发布底栏与注入行需要的标量,完整行由按需路由读取。
// 速度口径与 client 侧 summarizeRequestSpeed 同源,parity 由测试锁定。

const MS_PER_SECOND = 1000
const RECENT_TTFT_AVERAGE_STEPS = 10
const REQUEST_TTFT_SECONDS_SCALE = 10
const MIN_UNTRUSTED_SPEED_WEIGHT = 0.1
const MAX_UNTRUSTED_SPEED_WEIGHT = 0.5
const FULL_WEIGHT_SPEED_RATIO = 1.5
const MIN_WEIGHT_SPEED_RATIO = 5

const clampValue = (value, min, max) => Math.max(min, Math.min(value, max))

export function speedPairOf(row) {
  if (Number.isFinite(row?.streamOutputTokens) && row.streamOutputTokens > 0
    && Number.isFinite(row.streamSpanMs) && row.streamSpanMs > 0) {
    return { tokens: row.streamOutputTokens, ms: row.streamSpanMs, trusted: row.streamSampleReason == null }
  }
  if (Number.isFinite(row?.reportedOutputTokens) && row.reportedOutputTokens > 0
    && Number.isFinite(row.elapsedMs) && row.elapsedMs > 0) {
    return { tokens: row.reportedOutputTokens, ms: row.elapsedMs, trusted: false }
  }
  return null
}

function medianRate(samples) {
  const rates = samples.map(({ rate }) => rate).sort((left, right) => left - right)
  const middle = Math.floor(rates.length / 2)
  return rates.length % 2 ? rates[middle] : (rates[middle - 1] + rates[middle]) / 2
}

// 与 client summarizeRequestSpeed 同源:可信样本按总 token/总时长,不可信样本按模型参考速率降权。
export function summarizeRecentSpeed(rows) {
  let sampleCount = 0
  let streamTokens = 0
  let streamMs = 0
  const trustedByModel = new Map()
  const untrusted = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const pair = speedPairOf(row)
    if (pair?.trusted) {
      sampleCount += 1
      streamTokens += pair.tokens
      streamMs += pair.ms
      if (row.model) {
        const model = trustedByModel.get(row.model) ?? { tokens: 0, ms: 0 }
        model.tokens += pair.tokens
        model.ms += pair.ms
        trustedByModel.set(row.model, model)
      }
    } else if (pair) {
      untrusted.push({ ...pair, model: row.model, rate: pair.tokens / pair.ms })
    }
  }
  let weightedTokens = streamTokens
  let weightedMs = streamMs
  if (untrusted.length > 0) {
    const windowRate = sampleCount > 0 ? streamTokens / streamMs : medianRate(untrusted)
    const weightRange = MAX_UNTRUSTED_SPEED_WEIGHT - MIN_UNTRUSTED_SPEED_WEIGHT
    const logRatioRange = Math.log(MIN_WEIGHT_SPEED_RATIO / FULL_WEIGHT_SPEED_RATIO)
    for (const pair of untrusted) {
      const model = trustedByModel.get(pair.model)
      const referenceRate = model ? model.tokens / model.ms : windowRate
      const ratio = Math.max(pair.rate / referenceRate, referenceRate / pair.rate)
      const boundedRatio = clampValue(ratio, FULL_WEIGHT_SPEED_RATIO, MIN_WEIGHT_SPEED_RATIO)
      const progress = Math.log(boundedRatio / FULL_WEIGHT_SPEED_RATIO) / logRatioRange
      const weight = MIN_UNTRUSTED_SPEED_WEIGHT + weightRange * (1 - progress)
      weightedTokens += weight * pair.tokens
      weightedMs += weight * pair.ms
    }
  }
  return weightedMs > 0 ? weightedTokens / (weightedMs / MS_PER_SECOND) : null
}

export function recentTtftSeconds(rows) {
  if (!Array.isArray(rows)) return null
  const values = rows
    .slice(-RECENT_TTFT_AVERAGE_STEPS)
    .map((row) => row?.ttftMs)
    .filter((value) => Number.isFinite(value) && value >= 0)
  if (values.length === 0) return null
  const averageMs = values.reduce((sum, value) => sum + value, 0) / values.length
  return Math.round((averageMs / MS_PER_SECOND) * REQUEST_TTFT_SECONDS_SCALE) / REQUEST_TTFT_SECONDS_SCALE
}

export function recentSummaryOf(state) {
  const rows = Array.isArray(state?.rows) ? state.rows : []
  return {
    count: rows.length,
    open: state?.open !== null && state?.open !== undefined,
    speed: summarizeRecentSpeed(rows),
    ttftSeconds: recentTtftSeconds(rows),
    updatedAt: rows.length > 0 && Number.isFinite(rows[rows.length - 1]?.completedAt)
      ? rows[rows.length - 1].completedAt
      : 0,
  }
}
