// 客户端趋势图与总览纯逻辑契约(LOGIC 段求值):
// - 趋势点位、刻度、时间轴与差值零轴
// - 序列单位(百分比/金额/计数)与数值格式化
// - 账号总览统计、额度触顶预测、余额消耗速率
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { appendPoint, GRANULARITY_MS } from '../src/history.mjs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function clientLogic() {
  const begin = source.indexOf('/* LOGIC-BEGIN */')
  const end = source.indexOf('/* LOGIC-END */')
  assert.ok(begin >= 0 && end > begin, 'client.js 缺少逻辑标记段')
  const section = source.slice(begin + '/* LOGIC-BEGIN */'.length, end)
  return new Function(
    section
      + '; return { computeTrendGeometry, computeDiffSeries, summaryOf, formatTrendValue, formatTrendDelta,'
      + ' formatAxisTime, formatAgo, formatDuration, unitOfSequence, buildOverview,'
      + ' forecastQuota, forecastBalance, forecastNotes, buildTrendCsv, formatResetCountdown, activeTrendPoint,'
      + ' nearestTrendIndex,'
      + ' trendRangeOptions, filterTrendPoints, niceTickValues, formatAxisValue, thresholdMarkerOf,'
      + ' cycleAverages, balanceAmountText, normalizeCurrency, balanceSuffix, balanceCurrencyOfSuffix,'
      + ' balanceEntriesOf, balanceAmountsByCurrency, trendSequenceList, currencySymbolOf };',
  )()
}

const logic = clientLogic()
const MINUTE = 60 * 1000
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

test('币种符号:已知代码映射,未知代码带空格,符号类标识原样', () => {
  assert.equal(logic.currencySymbolOf('CNY'), '¥')
  assert.equal(logic.currencySymbolOf('USD'), '$')
  assert.equal(logic.currencySymbolOf('RMB'), 'RMB ')
  assert.equal(logic.currencySymbolOf('¥'), '¥')
  assert.equal(logic.currencySymbolOf('元'), '元')
})

test('趋势几何:绝对值模式生成 Y 轴三档刻度与 X 轴端点', () => {
  const points = [
    { t: 0, v: 0 },
    { t: HOUR, v: 50 },
    { t: 2 * HOUR, v: 100 },
  ]
  const geometry = logic.computeTrendGeometry(points, 'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 })
  assert.deepEqual(geometry.points.map((p) => ({ x: p.x, y: p.y, v: p.v })), [
    { x: 20, y: 80, v: 0 },
    { x: 105, y: 45, v: 50 },
    { x: 190, y: 10, v: 100 },
  ])
  assert.deepEqual(geometry.yTicks.map((tick) => ({ value: tick.value, y: tick.y })), [
    { value: 100, y: 10 },
    { value: 50, y: 45 },
    { value: 0, y: 80 },
  ])
  assert.deepEqual(geometry.xTicks.map((tick) => ({ t: tick.t, x: tick.x })), [
    { t: 0, x: 20 },
    { t: HOUR, x: 105 },
    { t: 2 * HOUR, x: 190 },
  ])
})

test('趋势几何:差值模式包含零轴且点位跨零', () => {
  const points = [
    { t: 0, v: 46 },
    { t: HOUR, v: 47 },
    { t: 2 * HOUR, v: 45 },
  ]
  const geometry = logic.computeTrendGeometry(points, 'diff', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 })
  assert.deepEqual(geometry.points.map((p) => ({ x: p.x, v: p.v })), [
    { x: 20, v: 1 },
    { x: 190, v: -2 },
  ])
  assert.ok(geometry.zeroY > geometry.points[0].y, '零轴应低于正值点')
  assert.ok(geometry.zeroY < geometry.points[1].y, '零轴应高于负值点')
})

test('趋势几何:少于两个点或极值相等时返回明确结果', () => {
  assert.equal(logic.computeTrendGeometry([{ t: 0, v: 1 }], 'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 }), null)
  const flat = logic.computeTrendGeometry([{ t: 0, v: 5 }, { t: HOUR, v: 5 }], 'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 })
  assert.ok(flat.points.every((p) => p.y === 45), '等值序列落在绘图区中线')
  const withNull = logic.computeTrendGeometry([{ t: 0, v: 10 }, { t: HOUR, v: null }, { t: 2 * HOUR, v: 20 }], 'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 })
  assert.deepEqual(withNull.points.map((p) => p.v), [10, 20], '非数值点不进入绘图序列')
})

test('趋势几何:Y 轴取整齐刻度并覆盖原始极值', () => {
  const geometry = logic.computeTrendGeometry(
    [{ t: 0, v: 6574.8 }, { t: HOUR, v: 6585.03 }],
    'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 },
  )
  assert.deepEqual(geometry.yTicks.map((tick) => tick.value), [6590, 6585, 6580, 6575, 6570])
  assert.equal(geometry.min, 6570)
  assert.equal(geometry.max, 6590)
})

test('趋势几何:绝对值零值序列不出现负向刻度', () => {
  const geometry = logic.computeTrendGeometry(
    [{ t: 0, v: 0 }, { t: HOUR, v: 0 }],
    'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 },
  )
  assert.equal(geometry.min, 0)
  assert.ok(geometry.yTicks.every((tick) => tick.value >= 0))
})

test('趋势几何:X 轴最多五个按时间等分的刻度且首尾贴边', () => {
  const points = Array.from({ length: 6 }, (_, index) => ({ t: index * HOUR, v: index }))
  const geometry = logic.computeTrendGeometry(points, 'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 })
  assert.deepEqual(geometry.xTicks.map((tick) => tick.t), [0, 1.25 * HOUR, 2.5 * HOUR, 3.75 * HOUR, 5 * HOUR])
  assert.deepEqual(geometry.xTicks.map((tick) => tick.x), [20, 62.5, 105, 147.5, 190])
  assert.deepEqual(geometry.xTicks.map((tick) => tick.anchor), ['start', 'middle', 'middle', 'middle', 'end'])
})

test('趋势几何:混合精度按真实采样时间映射 X 轴', () => {
  const points = []
  for (let t = 0; t < 6 * DAY; t += HOUR) points.push({ t, v: t / HOUR })
  for (let t = 6 * DAY; t <= 7 * DAY; t += 10 * MINUTE) points.push({ t, v: t / HOUR })
  const geometry = logic.computeTrendGeometry(points, 'abs', 700, 100, { left: 0, right: 0, top: 0, bottom: 0 })
  const x = geometry.points.map((point) => point.x)
  assert.ok(Math.abs(x[0]) < 1e-9)
  assert.ok(Math.abs(x[x.length - 1] - 700) < 1e-9)
  assert.ok(Math.abs(geometry.points[144].x - (6 / 7) * 700) < 1e-9, '24 小时原始段起点按真实时间定位')
  const hourlyStep = x[1] - x[0]
  const rawStep = x[145] - x[144]
  assert.ok(Math.abs(hourlyStep / rawStep - 6) < 1e-9, '10 分钟点间距为小时点间距的六分之一')
  assert.deepEqual(geometry.xTicks.map((tick) => tick.t), [0, 0.25 * 7 * DAY, 0.5 * 7 * DAY, 0.75 * 7 * DAY, 7 * DAY])
})

test('趋势几何:混合精度差值模式仍按真实采样时间映射 X 轴', () => {
  const points = []
  for (let t = 0; t < 6 * DAY; t += HOUR) points.push({ t, v: t / HOUR })
  for (let t = 6 * DAY; t <= 7 * DAY; t += 10 * MINUTE) points.push({ t, v: t / HOUR })
  const geometry = logic.computeTrendGeometry(points, 'diff', 700, 100, { left: 0, right: 0, top: 0, bottom: 0 })
  assert.equal(geometry.points[0].t, HOUR, '首点由前两个采样点生成差值')
  assert.equal(geometry.points[geometry.points.length - 1].t, 7 * DAY)
  const rawStart = geometry.points.find((point) => point.t === 6 * DAY)
  assert.ok(Math.abs(rawStart.x - ((6 * DAY - HOUR) / (7 * DAY - HOUR)) * 700) < 1e-9)
  assert.deepEqual(geometry.xTicks.map((tick) => tick.t), [
    HOUR,
    HOUR + ((7 * DAY - HOUR) / 4),
    HOUR + ((7 * DAY - HOUR) / 2),
    HOUR + ((7 * DAY - HOUR) * 3 / 4),
    7 * DAY,
  ])
})

test('趋势几何:采样时间全部相同时回落索引等分', () => {
  const geometry = logic.computeTrendGeometry(
    [{ t: 100, v: 1 }, { t: 100, v: 2 }, { t: 100, v: 3 }],
    'abs', 200, 100, { left: 20, right: 10, top: 10, bottom: 20 },
  )
  assert.deepEqual(geometry.points.map((point) => point.x), [20, 105, 190])
  assert.deepEqual(geometry.xTicks.map((tick) => ({ t: tick.t, x: tick.x })), [
    { t: 100, x: 20 },
    { t: 100, x: 105 },
    { t: 100, x: 190 },
  ])
})

test('时间范围:按序列留存取交集', () => {
  assert.deepEqual(logic.trendRangeOptions([]), ['24h', '7d', '30d'])
  assert.deepEqual(logic.trendRangeOptions(['5h']), ['6h', '24h', '7d'])
  assert.deepEqual(logic.trendRangeOptions(['7d']), ['24h', '7d', '30d'])
  assert.deepEqual(logic.trendRangeOptions(['balance:CNY']), ['24h', '7d', '30d'])
  assert.deepEqual(logic.trendRangeOptions(['5h', '7d']), ['24h', '7d'])
  assert.deepEqual(logic.trendRangeOptions(['5h', 'balance:USD']), ['24h', '7d'])
})

test('时间范围:以最后采样点为终点裁剪并忽略非法点', () => {
  const points = []
  for (let index = 0; index <= 10; index += 1) points.push({ t: index * HOUR, v: index })
  points.push({ t: 10 * HOUR + MINUTE, v: null })
  points.push({ t: NaN, v: 99 })
  assert.deepEqual(logic.filterTrendPoints(points, '6h').map((point) => point.t), [4, 5, 6, 7, 8, 9, 10].map((index) => index * HOUR))
  assert.equal(logic.filterTrendPoints(points, '24h').length, 11)
  assert.equal(logic.filterTrendPoints(points, 'all').length, 11)
  assert.deepEqual(logic.filterTrendPoints([], '24h'), [])
})

test('时间范围:乱序采样按时间重排后再裁剪', () => {
  const points = [{ t: 10 * HOUR, v: 10 }, { t: 0, v: 0 }, { t: 5 * HOUR, v: 5 }]
  assert.deepEqual(
    logic.filterTrendPoints(points, '6h').map((point) => point.t),
    [5 * HOUR, 10 * HOUR],
  )
  assert.deepEqual(
    logic.filterTrendPoints(points, 'all').map((point) => point.t),
    [0, 5 * HOUR, 10 * HOUR],
  )
})

test('时间范围:余额混合精度在 24 小时取原始点、7 天包含小时聚合点', () => {
  const now = 10 * DAY
  const points = []
  for (let t = now - 7 * DAY; t < now - DAY; t += HOUR) points.push({ t, v: 1, n: 6 })
  for (let t = now - DAY; t <= now; t += 10 * MINUTE) points.push({ t, v: 2 })
  const recent = logic.filterTrendPoints(points, '24h')
  assert.equal(recent.length, (DAY / (10 * MINUTE)) + 1)
  assert.equal(recent[0].t, now - DAY)
  assert.ok(recent.every((point) => point.n === undefined), '24 小时窗口保留原始点')
  const week = logic.filterTrendPoints(points, '7d')
  assert.equal(week.length, points.length)
  assert.ok(week.some((point) => point.n !== undefined), '7 天范围包含小时聚合点')
  assert.equal(week[week.length - 1].t, now)
})

test('整齐刻度:按 1/2/5 取步长并覆盖极值', () => {
  assert.deepEqual(logic.niceTickValues(0, 100, 5), [0, 20, 40, 60, 80, 100])
  assert.deepEqual(logic.niceTickValues(6574.8, 6585.03, 5), [6570, 6575, 6580, 6585, 6590])
  assert.deepEqual(logic.niceTickValues(0, 0, 5), [-1, -0.5, 0, 0.5, 1])
  const flat = logic.niceTickValues(5, 5, 5)
  assert.ok(flat.includes(5) && flat.length >= 3, '等值序列也需要覆盖该值的刻度')
  assert.ok(flat[0] < 5 && flat[flat.length - 1] > 5, '等值刻度需上下扩展')
})

test('悬停命中:旧索引越界返回 null 而不是崩溃', () => {
  const points = [{ x: 1 }, { x: 2 }]
  assert.equal(logic.activeTrendPoint(points, 5), null)
  assert.equal(logic.activeTrendPoint(points, -1), null)
  assert.equal(logic.activeTrendPoint(points, 1.5), null)
  assert.equal(logic.activeTrendPoint(points, 1), points[1])
  assert.equal(logic.activeTrendPoint(null, 0), null)
})

test('悬停命中:按最近 X 选择采样点', () => {
  const points = [{ x: 0 }, { x: 20 }, { x: 21 }]
  assert.equal(logic.nearestTrendIndex(points, 0), 0)
  assert.equal(logic.nearestTrendIndex(points, 19.6), 1)
  assert.equal(logic.nearestTrendIndex(points, 20.6), 2)
  assert.equal(logic.nearestTrendIndex(points, -5), 0)
  assert.equal(logic.nearestTrendIndex(points, 100), 2)
  assert.equal(logic.nearestTrendIndex([], 1), null)
  assert.equal(logic.nearestTrendIndex([{ x: NaN }], 1), null)
  assert.equal(logic.nearestTrendIndex(points, NaN), null)
})

test('数值格式化:按百分比/金额/计数输出', () => {
  assert.equal(logic.formatTrendValue(46, { kind: 'pct' }), '46%')
  assert.equal(logic.formatTrendValue(0.5, { kind: 'pct' }), '0.5%')
  assert.equal(logic.formatTrendValue(8.05, { kind: 'money', symbol: '¥' }), '¥8.05')
  assert.equal(logic.formatTrendValue(1200, { kind: 'count' }), '1200')
  assert.equal(logic.formatTrendValue(NaN, { kind: 'pct' }), '—')
  assert.equal(logic.formatTrendDelta(1.5, { kind: 'pct' }), '+1.5%')
  assert.equal(logic.formatTrendDelta(-0.12, { kind: 'money', symbol: '¥' }), '-¥0.12')
  assert.equal(logic.formatTrendDelta(0, { kind: 'pct' }), '0%')
})

test('轴标签:小数位随刻度步长变化,避免相邻刻度显示成同值', () => {
  const money = { kind: 'money', symbol: '¥' }
  assert.equal(logic.formatAxisValue(46.25, { kind: 'pct' }, 0.05), '46.25%')
  assert.equal(logic.formatAxisValue(46.25, { kind: 'pct' }, 0.1), '46.3%')
  assert.equal(logic.formatAxisValue(6585.03, money, 1), '¥6585')
  assert.equal(logic.formatAxisValue(12.4, money, 0.05), '¥12.40')
  assert.equal(logic.formatAxisValue(12.5, money, 0.05), '¥12.50')
  assert.equal(logic.formatAxisValue(12.6, money, 0.05), '¥12.60')
  assert.equal(logic.formatAxisValue(0.5, money, 0.05), '¥0.50')
  assert.equal(logic.formatAxisValue(-12.5, money, 0.1), '-¥12.5')
  assert.equal(logic.formatAxisValue(1234.6, { kind: 'count' }, 1), '1235')
  assert.equal(logic.formatAxisValue(1.234, { kind: 'number' }, 0.01), '1.23')
  assert.equal(logic.formatAxisValue(null, money, 1), '—')
})

test('图表阈值:按币种金额、利用率与剩余计数换算', () => {
  const cny = { kind: 'money', currency: 'CNY', symbol: '¥' }
  assert.deepEqual(logic.thresholdMarkerOf(cny, { enabled: true, balanceThreshold: 20 }), { value: 20, label: '阈值 ¥20' })
  assert.deepEqual(logic.thresholdMarkerOf(cny, { enabled: true, balanceThreshold: 6578.5 }), { value: 6578.5, label: '阈值 ¥6578.5' })
  assert.deepEqual(logic.thresholdMarkerOf({ kind: 'money', symbol: '$' }, { enabled: true, balanceThreshold: 20 }), { value: 20, label: '阈值 $20' })
  assert.equal(logic.thresholdMarkerOf(cny, { enabled: true, balanceThreshold: null }), null)
  assert.equal(logic.thresholdMarkerOf(cny, {}), null)
  assert.equal(logic.thresholdMarkerOf(cny, { balanceThreshold: 20 }), null)
  assert.equal(logic.thresholdMarkerOf(cny, { enabled: false, balanceThreshold: 20 }), null)
  assert.deepEqual(logic.thresholdMarkerOf({ kind: 'pct' }, { enabled: true, quotaThresholdPct: 90 }), { value: 90, label: '阈值 90%' })
  assert.deepEqual(logic.thresholdMarkerOf({ kind: 'count', limit: 1000 }, { enabled: true, quotaThresholdPct: 90 }), {
    value: 100,
    label: '阈值 90%(剩余 100)',
  })
  assert.equal(logic.thresholdMarkerOf({ kind: 'count', limit: 0 }, { enabled: true, quotaThresholdPct: 90 }), null)
  assert.equal(logic.thresholdMarkerOf({ kind: 'pct' }, { enabled: true, quotaThresholdPct: null }), null)
  assert.equal(logic.thresholdMarkerOf({ kind: 'money', symbol: '¥' }, null), null)
})

test('时间格式:轴标签按跨度切换时分与月日,相对时间按区间取整', () => {
  const t = new Date(2026, 0, 1, 10, 0).getTime()
  assert.equal(logic.formatAxisTime(t, 5 * HOUR), '10:00')
  assert.equal(logic.formatAxisTime(t, 7 * DAY), '01/01')
  const now = 10 * DAY
  assert.equal(logic.formatAgo(now, now - 30 * 1000), '刚刚')
  assert.equal(logic.formatAgo(now, now - 5 * 60 * 1000), '5 分钟前')
  assert.equal(logic.formatAgo(now, now - 2 * HOUR), '2 小时前')
  assert.equal(logic.formatAgo(now, now - 3 * DAY), '3 天前')
  assert.equal(logic.formatDuration(30 * 60 * 1000), '30 分钟')
  assert.equal(logic.formatDuration(5 * HOUR), '5 小时')
  assert.equal(logic.formatDuration(3 * DAY), '3 天')
  // 超一年归入年量级,避免"1354.6 天"这类无法感知的数字
  assert.equal(logic.formatDuration(2 * 365 * DAY), '2 年')
  assert.equal(logic.formatDuration(1354 * DAY), '3.7 年')
})

test('额度倒计时:单一「后重置」后缀,过期显示已可重置', () => {
  const now = new Date(2026, 0, 1, 10, 0).getTime()
  assert.equal(logic.formatResetCountdown(new Date(now + 30 * 60 * 1000).toISOString(), now), '30分钟后重置')
  assert.equal(logic.formatResetCountdown(new Date(now + 3 * HOUR).toISOString(), now), '3小时后重置')
  assert.equal(logic.formatResetCountdown(new Date(now + 2 * DAY).toISOString(), now), '2天后重置')
  assert.equal(logic.formatResetCountdown(new Date(now - HOUR).toISOString(), now), '已可重置')
  assert.equal(logic.formatResetCountdown(null, now), null)
})

test('序列单位:额度窗口按 remaining/limit 判别计数,余额按币种,缺读数回落数字', () => {
  const quota = {
    kind: 'quota',
    windows: [
      { label: '5小时', remaining: 30, limit: 100, utilization: 70 },
      { label: '7天', remaining: null, limit: null, utilization: 46 },
    ],
  }
  assert.deepEqual(logic.unitOfSequence(quota, '5h'), { kind: 'count', limit: 100 })
  assert.deepEqual(logic.unitOfSequence(quota, '7d'), { kind: 'pct' })
  assert.deepEqual(logic.unitOfSequence({ kind: 'balance', entries: [{ currency: 'CNY', remaining: 8.05 }] }, 'balance:CNY'), {
    kind: 'money', currency: 'CNY', symbol: '¥',
  })
  assert.deepEqual(logic.unitOfSequence({ kind: 'balance', entries: [{ currency: 'USD' }] }, 'balance:USD'), {
    kind: 'money', currency: 'USD', symbol: '$',
  })
  assert.deepEqual(logic.unitOfSequence(null, 'balance:CNY'), {
    kind: 'money', currency: 'CNY', symbol: '¥',
  }, '余额单位只由序列键币种决定,不依赖读数形态或顺序')
  assert.deepEqual(logic.unitOfSequence({ kind: 'balance', entries: [] }, 'balance:JPY'), {
    kind: 'money', currency: 'JPY', symbol: 'JPY ',
  })
  assert.deepEqual(logic.unitOfSequence(null, '5h'), { kind: 'number' })
})

test('多币种: 币种归一、余额条目稳定排序、按币种合计不受输入顺序影响', () => {
  assert.equal(logic.normalizeCurrency(' usd '), 'USD')
  assert.equal(logic.normalizeCurrency(''), 'USD')
  assert.equal(logic.normalizeCurrency(undefined, 'CNY'), 'CNY')
  assert.equal(logic.balanceSuffix('cny'), 'balance:CNY')
  assert.equal(logic.balanceCurrencyOfSuffix('balance:USD'), 'USD')
  assert.equal(logic.balanceCurrencyOfSuffix('balance'), null)
  const reading = {
    kind: 'balance',
    entries: [
      { currency: 'usd', remaining: 15.3 },
      { currency: 'CNY', remaining: 110 },
      { currency: 'USD', remaining: 1.7 },
    ],
  }
  assert.deepEqual(logic.balanceEntriesOf(reading).map((entry) => entry.currency), ['CNY', 'usd', 'USD'],
    '展示条目按归一币种排序,同币种保持次级稳定')
  assert.deepEqual(logic.balanceEntriesOf(reading), [...reading.entries].sort((a, b) =>
    logic.normalizeCurrency(a.currency).localeCompare(logic.normalizeCurrency(b.currency))))
  assert.deepEqual(logic.balanceAmountsByCurrency(reading), [
    { currency: 'CNY', value: 110 },
    { currency: 'USD', value: 17 },
  ])
  assert.deepEqual(logic.balanceAmountsByCurrency({ kind: 'balance', entries: [...reading.entries].reverse() }),
    logic.balanceAmountsByCurrency(reading))
})

test('趋势序列列表: 额度窗口在前,余额按币种各成一图并固定顺序,忽略旧混合序列', () => {
  const sequences = {
    'balance:USD': { points: [{ t: 1, v: 1 }, { t: 2, v: 0 }] },
    balance: { points: [{ t: 1, v: 1 }, { t: 2, v: 2 }] },
    '7d': { points: [{ t: 1, v: 1 }, { t: 2, v: 2 }] },
    'balance:CNY': { points: [{ t: 1, v: 9 }, { t: 2, v: 8 }] },
    '5h': { points: [{ t: 1, v: 1 }] },
    'balance:EUR': { points: [] },
  }
  assert.deepEqual(logic.trendSequenceList(sequences), [
    { suffix: '5h', kind: 'quota', currency: null },
    { suffix: '7d', kind: 'quota', currency: null },
    { suffix: 'balance:CNY', kind: 'balance', currency: 'CNY' },
    { suffix: 'balance:USD', kind: 'balance', currency: 'USD' },
  ])
  assert.deepEqual(logic.trendSequenceList({}), [])
})

test('总览:账号状态、币种余额合计、最高额度与最近更新', () => {
  const accounts = [
    {
      name: 'A', last: { ok: true, queriedAt: 1000, reading: { kind: 'quota', windows: [{ label: '7天', utilization: 46 }, { label: '5小时', utilization: 1 }] } },
    },
    { name: 'B', last: { ok: false, queriedAt: 2000, reading: null } },
    {
      name: 'C', last: { ok: true, queriedAt: 3000, reading: { kind: 'balance', entries: [{ currency: 'CNY', remaining: 8.05 }, { currency: 'USD', total: 1 }] } },
    },
  ]
  assert.deepEqual(logic.buildOverview(accounts), {
    total: 3,
    ok: 2,
    error: 1,
    never: 0,
    balances: [{ currency: 'CNY', value: 8.05 }, { currency: 'USD', value: 1 }],
    topQuota: { accountName: 'A', label: '7天', utilization: 46 },
    lastUpdated: 3000,
  })
  assert.deepEqual(logic.buildOverview([]), {
    total: 0, ok: 0, error: 0, never: 0, balances: [], topQuota: null, lastUpdated: null,
  })
  const reversed = [{ name: 'D', last: { ok: true, queriedAt: 1, reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: 1 }, { currency: 'CNY', remaining: 8.05 }] } } }]
  assert.deepEqual(logic.buildOverview(reversed).balances, [{ currency: 'CNY', value: 8.05 }, { currency: 'USD', value: 1 }],
    '总览币种顺序不随响应顺序变化')
})

test('零余额展示:余额条目隐藏可用金额为0,缺失金额保留', () => {
  const reading = {
    kind: 'balance',
    entries: [
      { currency: 'CNY', remaining: 0 },
      { currency: 'usd', remaining: 0, total: 9 },
      { currency: 'EUR', total: 0 },
      { currency: 'JPY', remaining: 12 },
      { currency: 'GBP', remaining: null, total: null },
      { currency: 'CAD', total: 9 },
      { currency: 'AUD', remaining: '0' },
      { currency: 'CHF', remaining: -2 },
      { currency: 'USD', remaining: 5 },
      { currency: 'USD', total: 7 },
    ],
  }
  assert.deepEqual(
    logic.balanceEntriesOf(reading).map((entry) => entry.currency),
    ['CAD', 'CHF', 'GBP', 'JPY', 'USD', 'USD'],
  )
})

test('零余额展示:总览余额合计省略为0的币种', () => {
  const accounts = [
    {
      name: '零余额',
      last: { ok: true, queriedAt: 1, reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: 0 }] } },
    },
    {
      name: '混合',
      last: {
        ok: true,
        queriedAt: 2,
        reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: 0 }, { currency: 'CNY', remaining: 5 }] },
      },
    },
  ]
  assert.deepEqual(logic.buildOverview(accounts).balances, [{ currency: 'CNY', value: 5 }])
  assert.deepEqual(logic.buildOverview([{ name: '全零', last: { ok: true, queriedAt: 3, reading: accounts[0].last.reading } }]).balances, [])
  const cancelled = [
    { name: '正一', last: { ok: true, queriedAt: 4, reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: 0.1 }] } } },
    { name: '正二', last: { ok: true, queriedAt: 5, reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: 0.2 }] } } },
    { name: '负三', last: { ok: true, queriedAt: 6, reading: { kind: 'balance', entries: [{ currency: 'USD', remaining: -0.3 }] } } },
  ]
  assert.deepEqual(logic.buildOverview(cancelled).balances, [], '浮点抵消后的 0 合计不展示')
})

test('零余额趋势:历史全为0的余额序列不成图,含非0则保留', () => {
  const sequences = {
    'balance:CNY': { points: [{ t: 1, v: 0 }, { t: 2, v: 0 }] },
    'balance:USD': { points: [{ t: 1, v: 0 }, { t: 2, v: 1 }, { t: 3, v: 0 }] },
    'balance:JPY': { points: [{ t: 1, v: 0 }, { t: 2, v: null }] },
    'balance:EUR': { points: [{ t: 1, v: '0' }, { t: 2, v: 0 }] },
    'balance:AUD': { points: [{ t: 1, v: 0 }, { t: 2, v: -5 }] },
    'balance:GBP': { points: [{ t: 1, v: null }] },
    '5h': { points: [{ t: 1, v: 0 }] },
  }
  assert.deepEqual(logic.trendSequenceList(sequences), [
    { suffix: '5h', kind: 'quota', currency: null },
    { suffix: 'balance:AUD', kind: 'balance', currency: 'AUD' },
    { suffix: 'balance:USD', kind: 'balance', currency: 'USD' },
  ])
})

test('零余额展示:当前为0但历史非0时趋势与消耗提示保留', () => {
  const now = 10 * DAY
  const reading = { kind: 'balance', entries: [{ currency: 'USD', remaining: 0 }] }
  assert.deepEqual(logic.balanceEntriesOf(reading), [])
  const sequences = {
    'balance:USD': { points: [{ t: now - 7 * DAY, v: 5 }, { t: now, v: 0 }] },
  }
  assert.deepEqual(logic.trendSequenceList(sequences), [
    { suffix: 'balance:USD', kind: 'balance', currency: 'USD' },
  ])
  const note = logic.forecastNotes({
    name: 'Z',
    last: { ok: true, queriedAt: now, reading },
  }, sequences, now)
  assert.equal(note.kind, 'info')
  assert.match(note.text, /余额已耗尽/)
})

test('额度预测:当前窗口内斜率触顶早于重置为预警,历史不足或缺少重置时间为空', () => {
  const now = 10 * DAY
  const resetsAt = new Date(now + 4 * HOUR).toISOString()
  const points = [
    { t: now - HOUR, v: 80 },
    { t: now, v: 90 },
  ]
  const forecast = logic.forecastQuota(points, {
    suffix: '5h', resetsAt, unit: { kind: 'pct' }, currentUtilization: 90, now,
  })
  assert.equal(forecast.kind, 'warn')
  assert.ok(Math.abs(forecast.hoursToFull - 1) < 1e-9)
  assert.ok(Math.abs(forecast.hoursUntilReset - 4) < 1e-9)
  assert.equal(logic.forecastQuota([{ t: now, v: 90 }], {
    suffix: '5h', resetsAt, unit: { kind: 'pct' }, currentUtilization: 90, now,
  }), null)
  assert.equal(logic.forecastQuota(points, {
    suffix: '5h', resetsAt: null, unit: { kind: 'pct' }, currentUtilization: 90, now,
  }), null)
  assert.equal(logic.forecastQuota([
    { t: now - 10 * 60 * 1000, v: 80 },
    { t: now, v: 90 },
  ], {
    suffix: '5h', resetsAt, unit: { kind: 'pct' }, currentUtilization: 90, now,
  }), null, '观测跨度不足一小时不外推')
  const slow = logic.forecastQuota([
    { t: now - HOUR, v: 80 },
    { t: now, v: 80.05 },
  ], {
    suffix: '5h', resetsAt, unit: { kind: 'pct' }, currentUtilization: 80.05, now,
  })
  assert.equal(slow.kind, 'safe', '斜率不超过 0.05pp/h 时不预警')
})

test('额度预测:计数单位按 limit 换算利用率', () => {
  const now = 10 * DAY
  const resetsAt = new Date(now + 4 * HOUR).toISOString()
  const points = [
    { t: now - HOUR, v: 50 },
    { t: now, v: 40 },
  ]
  const forecast = logic.forecastQuota(points, {
    suffix: '5h', resetsAt, unit: { kind: 'count', limit: 100 }, currentUtilization: 60, now,
  })
  assert.equal(forecast.kind, 'warn')
  assert.ok(Math.abs(forecast.hoursToFull - 4) < 1e-9)
})

const forecastCny = (points, remaining = 48) => logic.forecastNotes({
  last: { ok: true, reading: { kind: 'balance', entries: [{ currency: 'CNY', remaining }] } },
}, { 'balance:CNY': { points } }, 10 * DAY)

function crossBucket(balance, latest = balance) {
  const store = {}, key = 'test:balance:CNY', now = 10 * DAY
  const step = GRANULARITY_MS['10m']
  for (let t = now - DAY - 2 * HOUR; t <= now - DAY - HOUR; t += step) appendPoint(store, key, t, balance, t)
  appendPoint(store, key, now, latest, now)
  const { points } = store[key]
  assert.equal(points[0].n, HOUR / step, '跨过原始采样窗口后首桶已实际聚合')
  return points
}

for (const balance of [1.10, 0.10]) {
  test(`BAL-02 恒值 ${balance} 跨小时聚合桶不报余额变化`, () => {
    const points = crossBucket(balance)
    assert.match(forecastCny(points, balance).text, /余额无变化/)
    const { spent, recharged, net } = logic.forecastBalance(points, { now: 10 * DAY, available: balance })
    assert.deepEqual([spent, recharged, net], [0, 0, 0])
  })
}

test('BAL-02 跨桶可分辨微量增减不被显示精度或固定容差吞掉', () => {
  const now = 10 * DAY
  const raw = [{ t: now - HOUR, v: 1 }, { t: now, v: 1 + Number.EPSILON }]
  assert.match(forecastCny(raw).text, /余额净增加/, '未经聚合的真实增量不作均值误差处理')
  for (const balance of [1.10, 1e-12]) {
    const tiny = balance * 1e-12
    const up = forecastCny(crossBucket(balance, balance + tiny), balance + tiny)
    const down = forecastCny(crossBucket(balance, balance - tiny), balance - tiny)
    assert.match(up.text, /余额净增加/)
    assert.match(down.text, /余额变化较小/)
    assert.doesNotMatch(up.text + down.text, /余额无变化|日均消耗/)
  }
})

test('BAL-01 短样本按有效首尾点跨度折算，剔除未来、过窗与无效值', () => {
  const now = 10 * DAY
  const note = forecastCny([
    { t: now - HOUR, v: 48 }, { t: now - 8 * DAY, v: 100 }, { t: now + HOUR, v: 1 },
    { t: now, v: null }, { t: now - 2 * HOUR, v: '49' },
  ])
  assert.match(note.text, /观测 1 小时.*累计下降.*估算.*日均消耗 ¥24\.00.*约可用 2 天/)
  assert.doesNotMatch(note.text, /7 天/)
  assert.equal(forecastCny([{ t: now - HOUR + MINUTE, v: 49 }, { t: now, v: 48 }]), null)
})

test('BAL-01 仅充值、持平和微量下降不混为无变化', () => {
  const now = 10 * DAY
  const from = v => forecastCny([{ t: now - DAY, v }, { t: now, v: 48 }]).text
  assert.match(from(40), /观测 1 天.*余额净增加 ¥8\.00/)
  assert.doesNotMatch(from(40), /无变化|日均|可用/)
  assert.match(from(48), /观测 1 天.*余额无变化/)
  assert.doesNotMatch(from(48.001), /无变化|日均|可用/)
})

test('BAL-01 充值超过消耗时仍按累计下降估算，分别显示各币种真实跨度', () => {
  const now = 10 * DAY
  const note = logic.forecastNotes({ last: { ok: true, reading: {
    kind: 'balance', entries: [{ currency: 'CNY', remaining: 27 }, { currency: 'USD', remaining: 5 }],
  } } }, {
    'balance:CNY': { points: [{ t: now - 2 * HOUR, v: 20 }, { t: now - HOUR, v: 17 }, { t: now, v: 27 }] },
    'balance:USD': { points: [{ t: now - 7 * DAY + 10 * MINUTE, v: 5 }, { t: now, v: 5 }] },
  }, now)
  assert.match(note.items[0].text, /观测 2 小时.*余额净增加 ¥7\.00.*日均消耗 ¥36\.00.*约可用 18 小时/)
  assert.match(note.items[1].text, /观测 6 天 23 小时 50 分钟.*余额无变化/)
})

test('余额预测:负向差额累加为消耗,充值不稀释日均', () => {
  const now = 10 * DAY
  const points = [
    { t: now - 7 * DAY, v: 10 },
    { t: now, v: 5 },
  ]
  const forecast = logic.forecastBalance(points, { available: 5, now })
  assert.equal(forecast.kind, 'burn')
  assert.ok(Math.abs(forecast.perDay - (-5 / 7)) < 1e-9)
  assert.ok(Math.abs(forecast.daysLeft - 7) < 1e-9)
  // 充值造成的正向跳变不计入消耗:两段各消耗 5,共 10,不被 100 的充值稀释
  const toppedUp = [
    { t: now - 7 * DAY, v: 10 },
    { t: now - 4 * DAY, v: 5 },
    { t: now - 4 * DAY + HOUR, v: 105 },
    { t: now, v: 100 },
  ]
  const afterTopUp = logic.forecastBalance(toppedUp, { available: 100, now })
  assert.equal(afterTopUp.kind, 'burn')
  assert.ok(Math.abs(afterTopUp.perDay - (-10 / 7)) < 1e-9, 'perDay=' + afterTopUp.perDay)
  assert.ok(afterTopUp.daysLeft > 60, 'daysLeft=' + afterTopUp.daysLeft)
  assert.equal(logic.forecastBalance([{ t: now - DAY, v: 5 }, { t: now, v: 5 }], { available: 5, now }).kind, 'flat')
})

test('余额预测:可用金额归零或缺失时仍保持 burn 方向,不伪造可用天数', () => {
  const now = 10 * DAY
  const points = [{ t: now - 7 * DAY, v: 10 }, { t: now, v: 5 }]
  const zero = logic.forecastBalance(points, { available: 0, now })
  assert.equal(zero.kind, 'burn')
  assert.equal(zero.daysLeft, 0)
  assert.ok(zero.perDay < 0)
  for (const available of [null, undefined]) {
    const forecast = logic.forecastBalance(points, { available, now })
    assert.equal(forecast.kind, 'burn')
    assert.equal(forecast.daysLeft, null)
    assert.ok(forecast.perDay < 0)
  }
})

test('预测提示:额度预警与余额消耗生成面向用户的文案', () => {
  const now = 10 * DAY
  const quotaAccount = {
    name: 'A',
    last: {
      ok: true,
      queriedAt: now,
      reading: {
        kind: 'quota',
        windows: [{ label: '5小时', utilization: 90, resetsAt: new Date(now + 4 * HOUR).toISOString() }],
      },
    },
  }
  const quotaNote = logic.forecastNotes(quotaAccount, {
    '5h': { points: [{ t: now - HOUR, v: 80 }, { t: now, v: 90 }] },
  }, now)
  assert.equal(quotaNote.kind, 'warn')
  assert.match(quotaNote.text, /5小时/)
  assert.match(quotaNote.text, /触顶/)
  // items 供卡片分行渲染:每个窗口一项,标注是否早于重置
  assert.equal(quotaNote.items.length, 1)
  assert.equal(quotaNote.items[0].label, '5小时')
  assert.equal(quotaNote.items[0].warn, true)

  // 用量预估常显:安全态也返回 info,文案给出距触顶时长
  const safeAccount = {
    name: 'A2',
    last: {
      ok: true,
      queriedAt: now,
      reading: {
        kind: 'quota',
        windows: [{ label: '5小时', utilization: 10, resetsAt: new Date(now + 4 * HOUR).toISOString() }],
      },
    },
  }
  const safeNote = logic.forecastNotes(safeAccount, {
    '5h': { points: [{ t: now - HOUR, v: 1 }, { t: now, v: 10 }] },
  }, now)
  assert.equal(safeNote.kind, 'info')
  assert.equal(safeNote.items[0].warn, false)
  assert.match(safeNote.text, /触顶/)

  const balanceAccount = {
    name: 'B',
    last: {
      ok: true,
      queriedAt: now,
      reading: { kind: 'balance', entries: [{ currency: 'CNY', remaining: 5 }] },
    },
  }
  const balanceNote = logic.forecastNotes(balanceAccount, {
    'balance:CNY': { points: [{ t: now - 7 * DAY, v: 10 }, { t: now, v: 5 }] },
  }, now)
  assert.equal(balanceNote.kind, 'info')
  assert.match(balanceNote.text, /日均/)
  assert.match(balanceNote.text, /可用/)
  assert.equal(balanceNote.items.length, 1)
  assert.equal(balanceNote.items[0].label, 'CNY')

  const unknownBalanceAccount = {
    name: 'C',
    last: {
      ok: true,
      queriedAt: now,
      reading: { kind: 'balance', entries: [{ currency: 'CNY' }] },
    },
  }
  const unknownNote = logic.forecastNotes(unknownBalanceAccount, {
    'balance:CNY': { points: [{ t: now - 7 * DAY, v: 10 }, { t: now, v: 5 }] },
  }, now)
  assert.equal(unknownNote.kind, 'info')
  // 可用金额缺失时只报日均消耗,不再输出自相矛盾的"剩余余额未知"
  assert.match(unknownNote.text, /CNY 观测 7 天.*日均消耗 ¥0\.71/)
  assert.doesNotMatch(unknownNote.text, /未知|可用|耗尽/)

  const emptyBalanceAccount = {
    name: 'D',
    last: {
      ok: true,
      queriedAt: now,
      reading: { kind: 'balance', entries: [{ currency: 'CNY', remaining: 0 }] },
    },
  }
  const emptyNote = logic.forecastNotes(emptyBalanceAccount, {
    'balance:CNY': { points: [{ t: now - 7 * DAY, v: 10 }, { t: now, v: 5 }] },
  }, now)
  assert.equal(emptyNote.kind, 'info')
  assert.match(emptyNote.text, /余额已耗尽/)

  const flatZeroAccount = {
    name: 'E',
    last: {
      ok: true,
      queriedAt: now,
      reading: { kind: 'balance', entries: [{ currency: 'CNY', remaining: 0 }] },
    },
  }
  const flatZeroNote = logic.forecastNotes(flatZeroAccount, {
    'balance:CNY': { points: [{ t: now - 7 * DAY, v: 0 }, { t: now, v: 0 }] },
  }, now)
  assert.equal(flatZeroNote, null)
})

test('预测提示:多币种余额各自按本币种序列计算并按币种排序展示', () => {
  const now = 10 * DAY
  const reading = {
    kind: 'balance',
    entries: [
      { currency: 'USD', remaining: 5 },
      { currency: 'CNY', remaining: 20 },
    ],
  }
  const account = { name: 'M', last: { ok: true, queriedAt: now, reading } }
  const sequences = {
    'balance:CNY': { points: [{ t: now - 7 * DAY, v: 30 }, { t: now, v: 20 }] },
    'balance:USD': { points: [{ t: now - 7 * DAY, v: 15 }, { t: now, v: 5 }] },
  }
  const note = logic.forecastNotes(account, sequences, now)
  assert.equal(note.kind, 'info')
  assert.deepEqual(note.items.map((item) => item.label), ['CNY', 'USD'])
  assert.match(note.items[0].text, /¥/)
  assert.match(note.items[1].text, /\$/)
  // Given 上游顺序反转
  const reversed = { ...account, last: { ...account.last, reading: { ...reading, entries: [...reading.entries].reverse() } } }
  // When 再次计算预测
  // Then 文案与条目顺序保持一致
  assert.deepEqual(logic.forecastNotes(reversed, sequences, now), note)
})

test('摘要:最新/均值/最低/最高/总变化按数值返回', () => {
  const summary = logic.summaryOf([{ t: 1, v: 1 }, { t: 2, v: 2 }, { t: 3, v: 3 }])
  assert.deepEqual(summary, { latest: 3, avg: 2, min: 1, max: 3, totalChange: 2, changePct: 200 })
  assert.equal(logic.summaryOf([{ t: 1, v: 0 }, { t: 2, v: 5 }]).changePct, null)
  assert.equal(logic.summaryOf([{ t: 1, v: 3 }]).changePct, null)
})

test('摘要:非等间隔均值按采样时间加权,等间隔保持算术均值', () => {
  assert.equal(logic.summaryOf([{ t: 0, v: 0 }, { t: 1, v: 0 }, { t: 10, v: 10 }]).avg, 4.5)
  assert.equal(logic.summaryOf([{ t: 0, v: 0 }, { t: 10, v: 10 }, { t: 20, v: 0 }]).avg, 10 / 3)
  assert.equal(logic.summaryOf([{ t: 0, v: 0 }, { t: 10, v: 1 }, { t: 20, v: 1 }]).avg, 2 / 3)
  assert.equal(logic.summaryOf([{ t: 0, v: 0 }, { t: 0, v: 10 }, { t: 10, v: 10 }]).avg, 10, '首步重复时间不参与均匀判定')
  assert.equal(logic.summaryOf([{ v: 1 }, { v: 3 }]).avg, 2)
  assert.equal(logic.summaryOf([{ t: NaN, v: 1 }, { t: 1, v: 3 }]).avg, 2, '非有限时间回落算术均值')
  assert.equal(logic.summaryOf([{ t: 0, v: 1 }, { t: 0, v: 3 }]).avg, 2)
  assert.equal(logic.summaryOf([{ t: 10, v: 1 }, { t: 0, v: 3 }]).avg, 2)
  assert.equal(logic.summaryOf([{ t: 5, v: 7 }]).avg, 7, '单点均值等于其值')
})

test('摘要:变化量模式按显示差值算术平均', () => {
  const points = [{ t: 0, v: 0 }, { t: 1, v: 0 }, { t: 10, v: 10 }]
  assert.equal(logic.summaryOf(points).avg, 4.5)
  assert.equal(logic.summaryOf(points, { timeWeighted: false }).avg, 10 / 3)
})

test('CSV 导出:表头、首行空差值、后续行差值与列转义', () => {
  const csv = logic.buildTrendCsv([
    { t: Date.UTC(2026, 10, 15, 10, 0, 0), v: 46 },
    { t: Date.UTC(2026, 10, 15, 11, 0, 0), v: 47.5 },
  ], { kind: 'pct' })
  const lines = csv.split('\r\n')
  assert.equal(lines[0], '"采样时间","数值","较前值"')
  assert.equal(lines[1].split(',').slice(1).join(','), '"46%",""')
  assert.equal(lines[2].split(',').slice(1).join(','), '"47.5%","+1.5%"')
  assert.equal(lines[1].split(',')[0].startsWith('"') && lines[1].split(',')[0].endsWith('"'), true)
})

test('窗口均值:5 小时窗固定切片取峰值,只取超 10% 的最近 10 个窗口', () => {
  const now = 100 * DAY
  const slice = 5 * HOUR
  const points = []
  const targets = [5, 12, 18, 25, 30, 35, 40, 45, 50, 55, 60, 70]
  targets.forEach((target, index) => {
    const start = now - (targets.length - index) * slice
    points.push({ t: start + 10 * 60 * 1000, v: 0 })
    points.push({ t: start + slice - 10 * 60 * 1000, v: target })
  })
  const result = logic.cycleAverages(points, { suffix: '5h', unit: { kind: 'pct' }, now })
  // 超 10% 的窗口 12..70 共 11 个,取最近 10 个
  assert.equal(result.count, 10)
  const picked = [18, 25, 30, 35, 40, 45, 50, 55, 60, 70]
  const expected = picked.reduce((acc, value) => acc + value, 0) / picked.length
  assert.ok(Math.abs(result.avg - expected) < 1e-9, 'avg=' + result.avg)
})

test('窗口均值:7 天窗固定切片取峰值,窗口内部假重置不影响', () => {
  const now = 40 * DAY
  const slice = 7 * DAY
  const targets = [46, 67, 100, 69]
  const points = []
  targets.forEach((target, index) => {
    const start = now - (targets.length - index) * slice
    points.push({ t: start + HOUR, v: 1 })
    points.push({ t: start + 2 * DAY, v: Math.round(target * 0.5) })
    points.push({ t: start + 2 * DAY + HOUR, v: 0 })
    points.push({ t: start + 6 * DAY, v: target })
  })
  const week = logic.cycleAverages(points, { suffix: '7d', unit: { kind: 'pct' }, now })
  assert.equal(week.count, 4)
  const expected = (46 + 67 + 100 + 69) / 4
  assert.ok(Math.abs(week.avg - expected) < 1e-9, 'avg=' + week.avg)
})

test('窗口均值:计数单位按 limit 换算,无超阈值窗口时为 null', () => {
  const now = 20 * DAY
  const slice = 5 * HOUR
  // 剩余额从 100 降到 70 即利用率 30%
  const points = [
    { t: now - 2 * slice + slice * 0.2, v: 100 },
    { t: now - 2 * slice + slice * 0.8, v: 70 },
    { t: now - slice + slice * 0.2, v: 100 },
    { t: now - slice + slice * 0.8, v: 70 },
  ]
  const result = logic.cycleAverages(points, { suffix: '5h', unit: { kind: 'count', limit: 100 }, now })
  assert.equal(result.count, 2)
  assert.ok(Math.abs(result.avg - 30) < 1e-9, 'avg=' + result.avg)
  // 利用率仅 5%,低于阈值
  assert.equal(logic.cycleAverages(
    [{ t: now - slice + HOUR, v: 100 }, { t: now - HOUR, v: 95 }],
    { suffix: '5h', unit: { kind: 'count', limit: 100 }, now },
  ), null)
})

test('余额主文案:相等时不重复显示,不同与缺失各有口径', () => {
  const f = (v) => Number(v).toFixed(2)
  // 充值型余额(DeepSeek):余与总相等,只显示一次
  assert.equal(logic.balanceAmountText({ remaining: 4876.67, total: 4876.67 }, '¥', f), '余额 ¥4876.67')
  // 额度型余额(OpenRouter):可用与总额不同,同时给出
  assert.equal(logic.balanceAmountText({ remaining: 12.5, total: 20 }, '¥', f), '余 ¥12.50 / 总 ¥20.00')
  // 只有总额时按余额显示
  assert.equal(logic.balanceAmountText({ remaining: null, total: 8.05 }, '¥', f), '余额 ¥8.05')
})
