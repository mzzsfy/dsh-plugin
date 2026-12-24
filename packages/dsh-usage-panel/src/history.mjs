// 历史快照纯逻辑层:序列键映射 / 档位对齐去重 / 时间修剪 / 硬上限 / 余额混合精度聚合。
// 数据结构与落盘 history.json 一致:{ [账号id:序列键]: { granularity, points: [{t, v, n?}] } };
// n 仅汇总节点携带,为参与合并的原始样本数。

import { normalizeCurrency } from './currency.mjs'

const BALANCE_KEY_PREFIX = 'balance'
const BALANCE_KEY_SEPARATOR = ':'
// 余额序列声明档位保持长期聚合档;原始采样另按更细粒度对齐留存。
const BALANCE_TIER = '1h'
const BALANCE_RAW_TIER = '10m'

// 窗口 label <-> 序列键后缀 <-> 采样档位,设计文档映射表。
export const SEQUENCE_TIERS = {
  '5h': '10m',
  '7d': '1h',
}

const MIN_MS = 60 * 1000
const HOUR_MS = 60 * MIN_MS
const DAY_MS = 24 * HOUR_MS
export const GRANULARITY_MS = {
  '10m': 10 * MIN_MS,
  '1h': HOUR_MS,
}

// 余额原始采样保留窗口与超期聚合粒度;长期留存沿用声明档位的统一留存表。
const BALANCE_RAW_WINDOW_MS = DAY_MS
const BALANCE_AGGREGATE_MS = HOUR_MS

// 留存期点数:短窗口 7 天,长窗口 30 天。
export const RETENTION_POINTS = {
  '10m': 7 * 24 * 6,
  '1h': 30 * 24,
}

// 硬点数上限 = 2 倍留存上界,异常兜底。
export const HARD_POINT_CAP = {
  '10m': 2 * RETENTION_POINTS['10m'],
  '1h': 2 * RETENTION_POINTS['1h'],
}

const LABEL_TO_SUFFIX = { '5小时': '5h', '7天': '7d' }

export function labelToSuffix(label) {
  return Object.prototype.hasOwnProperty.call(LABEL_TO_SUFFIX, label) ? LABEL_TO_SUFFIX[label] : null
}

// 余额按币种独立成序列,互不覆盖;旧的无币种混合序列由 historyStore 载入时清理
export function balanceSuffix(currency) {
  return BALANCE_KEY_PREFIX + BALANCE_KEY_SEPARATOR + normalizeCurrency(currency)
}

export function balanceCurrencyOfSuffix(suffix) {
  if (typeof suffix !== 'string') return null
  const prefix = BALANCE_KEY_PREFIX + BALANCE_KEY_SEPARATOR
  if (!suffix.startsWith(prefix)) return null
  const currency = suffix.slice(prefix.length)
  return currency.length > 0 ? currency : null
}

export function isLegacyBalanceSuffix(suffix) {
  return suffix === BALANCE_KEY_PREFIX
}

export function granularityOf(suffix) {
  if (balanceCurrencyOfSuffix(suffix) !== null) return BALANCE_TIER
  return SEQUENCE_TIERS[suffix] || null
}

// 就近对齐到最近档(设计场景组要求:10:07 与 10:14 同归 10:10 档实现档内去重;
// 文档"向下对齐"字样与场景矛盾,以场景为准)。
export function alignTs(t, granularityMs) {
  return Math.round(t / granularityMs) * granularityMs
}

export function newSequenceStore() {
  return {}
}

function suffixOfKey(seqKey) {
  const at = seqKey.indexOf(':')
  return at < 0 ? seqKey : seqKey.slice(at + 1)
}

function retentionMs(granularity) {
  return RETENTION_POINTS[granularity] * GRANULARITY_MS[granularity]
}

// 时间修剪:丢弃早于 now - 留存期 的点。
export function pruneSequence(store, seqKey, now) {
  const seq = store[seqKey]
  if (!seq) return
  const earliest = now - retentionMs(seq.granularity)
  seq.points = seq.points.filter((point) => point.t >= earliest)
}

// 超期余额样本以聚合粒度对齐的时间桶聚合:按样本数加权均值并记录 n,供部分桶增量合并。
function aggregateBalancePoints(seq, now) {
  const cutoff = now - BALANCE_RAW_WINDOW_MS
  const earliest = now - retentionMs(seq.granularity)
  const points = []
  const buckets = new Map()
  for (const point of Array.isArray(seq.points) ? seq.points : []) {
    if (!point || !Number.isFinite(point.t) || !Number.isFinite(point.v)) continue
    if (point.t < earliest) continue
    if (point.t >= cutoff) {
      points.push(point)
      continue
    }
    const bucket = Math.floor(point.t / BALANCE_AGGREGATE_MS) * BALANCE_AGGREGATE_MS
    const weight = Number.isSafeInteger(point.n) && point.n > 0 ? point.n : 1
    let entry = buckets.get(bucket)
    if (!entry) {
      entry = { sum: 0, count: 0 }
      buckets.set(bucket, entry)
    }
    entry.sum += point.v * weight
    entry.count += weight
  }
  for (const [t, entry] of buckets) {
    if (entry.count > 0) points.push({ t, v: entry.sum / entry.count, n: entry.count })
  }
  points.sort((left, right) => left.t - right.t)
  seq.points = points.filter((point) => point.t >= earliest)
}

// 追加快照:向下对齐档位;档内已有点不改写(保档内最前一次);余额聚合修剪,其余按留存修剪;硬上限兜底。
export function appendPoint(store, seqKey, t, v, now) {
  const suffix = suffixOfKey(seqKey)
  const granularity = granularityOf(suffix)
  if (granularity === null) return
  const isBalance = balanceCurrencyOfSuffix(suffix) !== null
  const granularityMs = GRANULARITY_MS[isBalance ? BALANCE_RAW_TIER : granularity]
  const aligned = alignTs(t, granularityMs)
  if (!store[seqKey]) store[seqKey] = { granularity, points: [] }
  const seq = store[seqKey]
  if (!seq.points.some((point) => point.t === aligned)) {
    seq.points.push({ t: aligned, v })
    seq.points.sort((a, b) => a.t - b.t)
  }
  const effectiveNow = now === undefined ? aligned : now
  if (isBalance) {
    aggregateBalancePoints(seq, effectiveNow)
  } else {
    pruneSequence(store, seqKey, effectiveNow)
  }
  if (seq.points.length > HARD_POINT_CAP[granularity]) {
    seq.points = seq.points.slice(seq.points.length - HARD_POINT_CAP[granularity])
  }
}

// 读数转数值:null/undefined/空串/布尔一律视为缺失,避免 Number(null)=0 伪造成真实读数
function readingNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : NaN
  }
  return NaN
}

// 读数 -> 快照取样:额度窗口按 label 映射,值优先 remaining(消耗口径)回落 utilization 百分点;
// 余额账号每个币种独立序列,同币种求和,输出按币种排序。
export function readingToSnapshots(reading) {
  if (!reading || typeof reading !== 'object') return []
  if (reading.kind === 'quota') {
    const windows = Array.isArray(reading.windows) ? reading.windows : []
    return windows
      .map((win) => {
        const suffix = labelToSuffix(win && win.label)
        if (suffix === null) return null
        const remaining = readingNumber(win.remaining)
        const value = Number.isFinite(remaining) ? remaining : readingNumber(win.utilization)
        return Number.isFinite(value) ? { suffix, value, tier: SEQUENCE_TIERS[suffix] } : null
      })
      .filter(Boolean)
  }
  if (reading.kind === 'balance') {
    const entries = Array.isArray(reading.entries) ? reading.entries : []
    const amounts = new Map()
    for (const entry of entries) {
      if (!entry) continue
      const remaining = readingNumber(entry.remaining)
      const value = Number.isFinite(remaining) ? remaining : readingNumber(entry.total)
      if (!Number.isFinite(value)) continue
      const currency = normalizeCurrency(entry.currency)
      amounts.set(currency, (amounts.get(currency) || 0) + value)
    }
    return [...amounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, value]) => ({ suffix: balanceSuffix(currency), value, tier: BALANCE_TIER }))
  }
  return []
}
