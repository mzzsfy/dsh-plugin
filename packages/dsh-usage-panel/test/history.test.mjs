// 历史快照纯逻辑 BDD:序列键映射 / 档位对齐去重 / 时间修剪 / 硬上限 / 月窗口聚合 / 读数取样。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GRANULARITY_MS,
  RETENTION_POINTS,
  HARD_POINT_CAP,
  labelToSuffix,
  granularityOf,
  alignTs,
  appendPoint,
  pruneSequence,
  readingToSnapshots,
  newSequenceStore,
  balanceSuffix,
  balanceCurrencyOfSuffix,
} from '../src/history.mjs'

const MIN = 60 * 1000
const TEN_MIN = 10 * MIN
const HOUR = 60 * MIN
const DAY = 24 * HOUR

test('场景: 窗口 label 与序列键后缀映射', () => {
  assert.equal(labelToSuffix('5小时'), '5h')
  assert.equal(labelToSuffix('7天'), '7d')
  // 月序列是余额当月部分的复制,不单独成图,故不再映射
  assert.equal(labelToSuffix('月'), null)
  assert.equal(labelToSuffix('未知窗口'), null)
})

test('场景: 序列档位映射', () => {
  assert.equal(granularityOf('5h'), '10m')
  assert.equal(granularityOf('7d'), '1h')
  assert.equal(granularityOf(balanceSuffix('CNY')), '1h')
  // 旧混合币种序列不再有合法档位,载入时按迁移规则清理
  assert.equal(granularityOf('balance'), null)
})

test('场景: 余额序列键按币种拆分且币种归一', () => {
  assert.equal(balanceSuffix('CNY'), 'balance:CNY')
  assert.equal(balanceSuffix(' usd '), 'balance:USD')
  assert.equal(balanceSuffix(''), 'balance:USD')
  assert.equal(balanceCurrencyOfSuffix('balance:CNY'), 'CNY')
  assert.equal(balanceCurrencyOfSuffix('balance:'), null)
  assert.equal(balanceCurrencyOfSuffix('balance'), null)
  assert.equal(balanceCurrencyOfSuffix('5h'), null)
})

test('场景: 时间就近对齐到最近档', () => {
  assert.equal(alignTs(Date.UTC(2026, 0, 1, 10, 7), TEN_MIN), Date.UTC(2026, 0, 1, 10, 10))
  assert.equal(alignTs(Date.UTC(2026, 0, 1, 10, 0), TEN_MIN), Date.UTC(2026, 0, 1, 10, 0))
  assert.equal(alignTs(Date.UTC(2026, 0, 1, 14, 5), HOUR), Date.UTC(2026, 0, 1, 14, 0))
})

test('场景: 短窗口 10 分钟档采样并记录档内最前一次', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:5h'
  appendPoint(store, seqKey, Date.UTC(2026, 0, 1, 10, 7), 80)
  appendPoint(store, seqKey, Date.UTC(2026, 0, 1, 10, 14), 70)
  const points = store[seqKey].points
  assert.equal(points.length, 1)
  assert.equal(points[0].t, Date.UTC(2026, 0, 1, 10, 10))
  assert.equal(points[0].v, 80, '档内只保留最前一次的值')
})

test('场景: 跨档落新点', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:5h'
  appendPoint(store, seqKey, Date.UTC(2026, 0, 1, 10, 10), 80)
  appendPoint(store, seqKey, Date.UTC(2026, 0, 1, 10, 21), 70)
  const points = store[seqKey].points
  assert.equal(points.length, 2)
  assert.equal(points[1].t, Date.UTC(2026, 0, 1, 10, 20))
  assert.equal(points[1].v, 70)
})

test('场景: 超期快照修剪', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:5h'
  const oldT = Date.UTC(2026, 0, 1, 10, 0)
  const newT = oldT + RETENTION_POINTS['10m'] * TEN_MIN + TEN_MIN
  store[seqKey] = { granularity: '10m', points: [{ t: oldT, v: 1 }, { t: newT, v: 2 }] }
  pruneSequence(store, seqKey, newT)
  assert.equal(store[seqKey].points.length, 1)
  assert.equal(store[seqKey].points[0].v, 2)
})

test('场景: 硬点数上限丢最旧', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:' + balanceSuffix('CNY')
  const start = Date.UTC(2026, 0, 1, 0, 0)
  const cap = HARD_POINT_CAP['1h']
  // 直接构造超上限序列:异常高频写入场景,正常轮询由时间修剪收敛
  store[seqKey] = {
    granularity: '1h',
    points: Array.from({ length: cap + 1 }, (_, i) => ({ t: start + i * 10 * 1000, v: i })),
  }
  appendPoint(store, seqKey, start + (cap + 1) * 10 * 1000, cap + 1, start + (cap + 1) * 10 * 1000)
  assert.equal(store[seqKey].points.length, cap, '序列长度不超上限')
  assert.equal(store[seqKey].points[0].v, 1, '最旧点被丢弃')
})

test('场景: 追加快照时先时间修剪后点数上限', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:5h'
  const start = Date.UTC(2026, 0, 1, 0, 0)
  const cap = HARD_POINT_CAP['10m']
  const retentionMs = RETENTION_POINTS['10m'] * GRANULARITY_MS['10m']
  // 构造留存期内的超上限序列(高频异常),验证修剪后仍受硬上限约束
  store[seqKey] = {
    granularity: '10m',
    points: Array.from({ length: cap + 1 }, (_, i) => ({ t: start + i * 30 * 1000, v: i })),
  }
  appendPoint(store, seqKey, start + retentionMs, 999, start + retentionMs)
  const points = store[seqKey].points
  assert.ok(points.length <= cap)
  assert.equal(points[points.length - 1].v, 999)
  assert.ok(points.every((p) => p.t >= start + retentionMs - retentionMs), '全部点在留存期内')
})

test('场景: 读数取样产出序列键与数值', () => {
  const quota = {
    kind: 'quota',
    windows: [
      { label: '5小时', remaining: 30, utilization: 70 },
      { label: '7天', remaining: null, utilization: 40 },
    ],
  }
  const snaps = readingToSnapshots(quota)
  assert.deepEqual(snaps, [
    { suffix: '5h', value: 30, tier: '10m' },
    { suffix: '7d', value: 40, tier: '1h' },
  ])
  const balance = { kind: 'balance', entries: [{ currency: 'USD', remaining: 12.5, total: 20 }] }
  assert.deepEqual(readingToSnapshots(balance), [{ suffix: 'balance:USD', value: 12.5, tier: '1h' }])
  const balanceTotalOnly = { kind: 'balance', entries: [{ currency: 'CNY', remaining: null, total: 88 }] }
  assert.deepEqual(readingToSnapshots(balanceTotalOnly), [{ suffix: 'balance:CNY', value: 88, tier: '1h' }])
})

test('场景: 月度/本期窗口不进入历史序列', () => {
  assert.deepEqual(readingToSnapshots({
    kind: 'quota',
    windows: [
      { label: '月度', remaining: 80, utilization: 20 },
      { label: '本期', remaining: 70, utilization: 30 },
    ],
  }), [])
})

test('场景: 多币种余额各自成序列,输入顺序不影响输出', () => {
  const reading = {
    kind: 'balance',
    entries: [
      { currency: 'USD', remaining: 15.3 },
      { currency: 'CNY', remaining: 110 },
      { currency: 'usd', remaining: 1.7 },
    ],
  }
  // Given 输入币种乱序且含大小写差异与同币种重复项
  // When 转快照
  const snaps = readingToSnapshots(reading)
  // Then 各币种独立序列、币种归一、同币种求和、顺序固定
  assert.deepEqual(snaps, [
    { suffix: 'balance:CNY', value: 110, tier: '1h' },
    { suffix: 'balance:USD', value: 17, tier: '1h' },
  ])
  assert.deepEqual(readingToSnapshots({ kind: 'balance', entries: [...reading.entries].reverse() }), snaps)
})

// P2-05:缺失读数不得写成 0(Number(null) 会污染趋势与峰值)
test('场景: 窗口 remaining 与 utilization 均缺失不产出 0 快照', () => {
  const quota = { kind: 'quota', windows: [{ label: '5小时', remaining: null, utilization: null }] }
  assert.deepEqual(readingToSnapshots(quota), [])
  // undefined 同视缺失
  assert.deepEqual(readingToSnapshots({ kind: 'quota', windows: [{ label: '7天' }] }), [])
  // 空串同样不得 Number('')=0
  assert.deepEqual(readingToSnapshots({ kind: 'quota', windows: [{ label: '5小时', remaining: '', utilization: '' }] }), [])
})

test('场景: 余额 remaining 与 total 均缺失不产出 0 快照', () => {
  assert.deepEqual(readingToSnapshots({ kind: 'balance', entries: [{ currency: 'USD', remaining: null, total: null }] }), [])
  // 任一币种缺失不影响其它币种产出
  assert.deepEqual(readingToSnapshots({
    kind: 'balance',
    entries: [{ currency: 'USD', remaining: null, total: null }, { currency: 'CNY', remaining: 1 }],
  }), [{ suffix: 'balance:CNY', value: 1, tier: '1h' }])
})

test('场景: 余额 24 小时内保留全部 10 分钟原始点,超期样本按小时聚合并删除中间点', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:' + balanceSuffix('CNY')
  const start = Date.UTC(2026, 0, 1, 0, 0)
  const finalNow = start + 25 * HOUR + 20 * MIN
  for (let index = 0, t = start; t <= finalNow; index += 1, t += TEN_MIN) {
    appendPoint(store, seqKey, t, index, t)
  }
  const points = store[seqKey].points
  const cutoff = finalNow - DAY
  const raw = points.filter((point) => point.t >= cutoff)
  assert.equal(raw.length, DAY / TEN_MIN + 1, '24 小时窗口内每个 10 分钟点都保留')
  assert.deepEqual(
    raw.map((point) => point.t),
    Array.from({ length: DAY / TEN_MIN + 1 }, (_, index) => cutoff + index * TEN_MIN),
  )
  const rawStart = (cutoff - start) / TEN_MIN
  assert.deepEqual(
    raw.map((point) => point.v),
    Array.from({ length: DAY / TEN_MIN + 1 }, (_, index) => rawStart + index),
    '窗口内原始值完整保留',
  )
  assert.ok(raw.every((point) => point.n === undefined), '窗口内保持原始点')
  assert.ok(points.every((point) => point.t >= cutoff || point.n !== undefined), '窗口外只保留汇总节点')
  assert.deepEqual(points.filter((point) => point.t < cutoff), [
    { t: start, v: 2.5, n: 6 },
    { t: start + HOUR, v: 6.5, n: 2 },
  ], '旧部分按小时求均值，部分小时桶只聚合已超期样本')
  assert.equal(new Set(points.map((point) => point.t)).size, points.length, '聚合结果无重复时间点')

  const laterNow = finalNow + 50 * MIN
  for (let index = 153, t = finalNow + TEN_MIN; t <= laterNow; index += 1, t += TEN_MIN) {
    appendPoint(store, seqKey, t, index, t)
  }
  const laterPoints = store[seqKey].points
  const laterCutoff = laterNow - DAY
  assert.ok(laterPoints.every((point) => point.t >= laterCutoff || point.n !== undefined), '后续窗口外仍无原始中间节点')
  assert.deepEqual(laterPoints.filter((point) => point.t < laterCutoff), [
    { t: start, v: 2.5, n: 6 },
    { t: start + HOUR, v: 8.5, n: 6 },
    { t: start + 2 * HOUR, v: 12, n: 1 },
  ], '部分小时桶的汇总节点随新样本到期按 n 加权合并')
  assert.equal(laterPoints.filter((point) => point.t >= laterCutoff).length, DAY / TEN_MIN + 1)
})

test('场景: 余额混合精度聚合后按 30 天留存修剪', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:' + balanceSuffix('CNY')
  const now = Date.UTC(2026, 1, 1, 0, 0)
  const retained = now - 29 * DAY
  store[seqKey] = {
    granularity: '1h',
    points: [{ t: now - 31 * DAY, v: 1 }, { t: retained, v: 2 }],
  }
  appendPoint(store, seqKey, now, 3, now)
  assert.deepEqual(store[seqKey].points, [
    { t: retained, v: 2, n: 1 },
    { t: now, v: 3 },
  ])
})

test('场景: 旧 1h 余额点在窗口内保留,跨期后按单样本参与聚合', () => {
  const store = newSequenceStore()
  const seqKey = 'acct-1:' + balanceSuffix('CNY')
  const now = Date.UTC(2026, 2, 1, 0, 0)
  const legacyAt = now - 23 * HOUR
  store[seqKey] = {
    granularity: '1h',
    points: [{ t: legacyAt, v: 20 }],
  }
  appendPoint(store, seqKey, legacyAt + TEN_MIN, 25, now)
  assert.deepEqual(store[seqKey].points, [
    { t: legacyAt, v: 20 },
    { t: legacyAt + TEN_MIN, v: 25 },
  ], '窗口内旧小时点保留,不补造缺失的原始点')
  appendPoint(store, seqKey, now, 30, now)
  const laterNow = now + 2 * HOUR
  appendPoint(store, seqKey, laterNow, 40, laterNow)
  assert.deepEqual(store[seqKey].points, [
    { t: legacyAt, v: 22.5, n: 2 },
    { t: now, v: 30 },
    { t: laterNow, v: 40 },
  ], '旧小时点与相邻原始点按单样本等权并入小时桶')
})

test('场景: 粒度毫秒与留存点数表', () => {
  assert.equal(GRANULARITY_MS['10m'], 10 * MIN)
  assert.equal(GRANULARITY_MS['1h'], HOUR)
  assert.equal(RETENTION_POINTS['10m'], 7 * 24 * 6)
  assert.equal(RETENTION_POINTS['1h'], 30 * 24)
  assert.equal(HARD_POINT_CAP['10m'], 2 * 7 * 24 * 6)
  assert.equal(HARD_POINT_CAP['1h'], 2 * 30 * 24)
})
