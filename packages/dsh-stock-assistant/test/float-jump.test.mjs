import test from 'node:test'
import assert from 'node:assert/strict'
import { jump as JUMP, plain } from './client-modules.mjs'
const { createJumpDetector, jumpAlertText, JUMP_DEFAULTS, scaleOf, sensitivityConfig, sensitivityLines, normalizeSensitivity, JUMP_SENSITIVITY } = JUMP

// 暴涨暴跌判定: 一拍一拍喂报价, 只有"这一拍明显在动 + 整段走得异常 + 幅度够 + 撑得住"才叫人。
// 场景:
//   Given 平稳噪声里价格来回抖
//   Then 一拍都不叫人(误报是这类提醒唯一的致命伤)
//   Given 3 分钟里拉 5%
//   Then 一两分钟内叫一次, 文案给出幅度与区间
//   Given 一笔毛刺立刻回抽
//   Then 不叫人
const TICK = 10 * 1000
const rng = seed => { let state = seed; return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 } }
const walk = (random, count, vol) => { let price = 10; const out = []; for (let i = 0; i < count; i++) { price *= Math.exp(vol * (random() - 0.5) * Math.sqrt(12)); out.push(price) } return out }
const feedAll = (detector, prices, from = 0) => {
  const events = []
  for (let i = 1; i < prices.length; i++) {
    const verdict = detector.feed({ at: (from + i) * TICK, price: prices[i] })
    if (verdict?.fire) events.push({ ...verdict.event, index: from + i })
  }
  return events
}
const ramp = ({ seed = 1, before = 150, ticks = 18, pct = 0.05, vol = 0.001 }) => {
  const random = rng(seed)
  const calm = walk(random, before, vol), base = calm.at(-1), tail = []
  for (let i = 1; i <= ticks; i++) tail.push(base * (1 + pct * i / ticks) * (1 + (Math.abs(pct) / 100) * 0.5 * (random() - 0.5)))
  return { prices: [...calm, ...tail], start: before }
}

test('STOCK-04 一分钟的瞬时动量按自然分钟计算，未越线的慢速变化不开段', () => {
  const minute = 60 * 1000
  const detector = createJumpDetector()
  const scale = JUMP_DEFAULTS.floorScale
  const feed = (index, multiples) => detector.feed({ at: index * minute, price: 10 * Math.exp(scale * multiples) })
  feed(0, 0); feed(1, 0.1); feed(2, 0.2)
  assert.equal(feed(3, 0.5), null, '瞬时动量只有常态的三成')
  const verdict = feed(4, 2.5)
  assert.ok(Math.abs(verdict.instant - 2) < 1e-9, '瞬时动量是常态的两倍')
})

test('平稳噪声不叫人: 六个随机种子、三种波动率都是零次', () => {
  for (const vol of [0.0005, 0.0008, 0.001]) {
    let fired = 0
    for (let seed = 1; seed <= 6; seed++) fired += feedAll(createJumpDetector(), walk(rng(seed * 31), 360, vol)).length
    assert.equal(fired, 0, `波动率 ${vol} 下一拍都不该触发`)
  }
})

test('3 分钟拉 5%: 一次提醒, 且在两分钟之内到', () => {
  const { prices, start } = ramp({})
  const events = feedAll(createJumpDetector(), prices)
  assert.equal(events.length, 1, '同一段涨势只叫人一次')
  const [event] = events
  assert.equal(event.dir, 1)
  assert.ok(event.growth > JUMP_DEFAULTS.trigger, '幅度至少越过触发线')
  assert.ok(event.growth < 0.05, '叫的时候行情还没走完, 报的是已走出的幅度')
  assert.ok((event.index - start) * TICK <= 2 * 60 * 1000, '两分钟内必须叫到')
  assert.ok(event.fromPrice < event.toPrice && event.fromAt < event.toAt)
})

test('暴跌同构: 三分钟跌 5% 报一次向下', () => {
  const { prices } = ramp({ seed: 5, pct: -0.05 })
  const events = feedAll(createJumpDetector(), prices)
  assert.equal(events.length, 1)
  assert.equal(events[0].dir, -1)
  // 幅度按涨跌方向带符号: 跌幅与涨幅数值相同
  assert.ok(events[0].growth < 0, 'growth=' + events[0].growth)
  assert.ok(Math.abs(events[0].growth) > JUMP_DEFAULTS.trigger)
})

test('一笔 1% 毛刺立刻回抽不算: 单笔够大, 但没撑住', () => {
  const calm = walk(rng(7), 200, 0.001)
  const spike = calm.at(-1) * 1.01
  const prices = [...calm, spike, calm.at(-1), ...walk(rng(9), 40, 0.001).map(v => calm.at(-1) * v / 10)]
  assert.deepEqual(feedAll(createJumpDetector(), prices).map(e => e.index), [])
})

test('走出幅度但立刻回落的也不算: 触发与确认是两道门', () => {
  const detector = createJumpDetector()
  const start = 10
  // 一拍 +2.6%, 之后两拍就跌回去
  const series = [start, start * 1.026, start * 1.001, start, start * 0.999]
  const verdicts = []
  for (let i = 1; i < series.length; i++) verdicts.push(detector.feed({ at: i * TICK, price: series[i] }))
  assert.ok(!verdicts.some(v => v?.fire), '回抽超过半个幅度即断链, 不叫人')
})

test('叫完立刻结束这一段: 同一段涨势的后续拍不再重复叫人', () => {
  const { prices } = ramp({ pct: 0.05 })
  const detector = createJumpDetector()
  assert.equal(feedAll(detector, prices).length, 1)
  // 叫完继续同一段慢涨(不含新的加速)不会再来一次
  let price = prices.at(-1)
  const after = [price]
  for (let i = 0; i < 60; i++) { price *= 1 + 0.0005 * Math.sin(i); after.push(price) }
  assert.equal(feedAll(detector, after, prices.length - 1).length, 0)
})

test('慢火不算: 半小时才走出来 2% 的爬升不叫人', () => {
  let price = 10
  const prices = []
  for (let i = 0; i < 360; i++) { price *= 1 + 0.000056; prices.push(price) }
  // 已知边界: 完全没有噪声的匀速爬升, 尺度会跟着噪声地板一起塌, 十几分钟的累计涨幅也能过线;
  // 真实行情里有噪声垫底, 尺度不会被踩到下限。这条用例只守住"半小时级别的慢火不叫人"
  assert.deepEqual(feedAll(createJumpDetector(), prices), [])
})

test('波动被量化踩平时按地板尺度判: 一分钱来回抖的品种不会被当成异动', () => {
  // 10 元附近 0.01 的最小价位约等于 0.1% 的抖动, 尺度的下限要挡住这种彩票式小票
  const prices = []
  for (let i = 0; i < 300; i++) prices.push(10 + ((i % 3) - 1) * 0.01)
  assert.deepEqual(feedAll(createJumpDetector(), prices.map(v => ({ valueOf: () => v }).valueOf())), [])
})

test('爬升途中插进的第二次加速照样能认出来', () => {
  // 一小时慢涨 3.6% 是正常走势, 但其中 2 分钟突然拉 3% 仍然要叫人
  const prices = []
  let price = 10
  for (let i = 0; i < 200; i++) { price *= 1 + 0.0001; prices.push(price) }
  const base = price
  for (let i = 1; i <= 24; i++) prices.push(base * (1 + 0.0001 * (200 + i)) * (1 + 0.03 * i / 24))
  for (let i = 0; i < 60; i++) { price = prices.at(-1) * (1 + 0.0001); prices.push(price) }
  const events = feedAll(createJumpDetector(), prices)
  assert.ok(events.length >= 1)
  assert.ok(events.some(event => event.index >= 200 && event.index <= 230))
})

test('采样脏值直接忽略: 时间不前进、价格缺失都不进判定', () => {
  const detector = createJumpDetector()
  assert.equal(detector.feed({ at: 0, price: 10 }), null)
  assert.equal(detector.feed({ at: 0, price: 10 }), null, '同一时刻重复采样')
  detector.feed({ at: 1, price: 10 })
  assert.equal(detector.feed({ at: 1, price: 11 }), null, '时间相同的一拍不算新报价')
  assert.equal(detector.feed({ at: 2, price: NaN }), null)
  assert.equal(detector.feed({ at: 2, price: 0 }), null)
  assert.equal(detector.feed({ at: 2.5, price: 10 }), null, '时间必须是整数毫秒')
})

test('文案给名称、现价、起点时刻、幅度与区间', () => {
  const price = value => value.toFixed(2)
  const clock = at => new Date(at).toISOString().slice(11, 16)
  const event = { dir: 1, growth: 0.031, fromPrice: 20, toPrice: 20.62, fromAt: Date.parse('2026-12-14T02:00:00Z'), toAt: Date.parse('2026-12-14T02:01:30Z') }
  const text = jumpAlertText({ name: '小米集团', event, price, clock })
  assert.equal(text.kind, 'surge')
  assert.equal(text.title, '暴涨提醒 · 小米集团')
  assert.equal(text.body, '20.62，+3.10%（20.00 (02:00) → 20.62，1 分 30 秒）', '起点时刻按注入的时钟口径渲染')
  const plunge = jumpAlertText({ name: '甲股', price, clock, event: { dir: -1, growth: -0.021, fromPrice: 10, toPrice: 9.79, fromAt: 0, toAt: 45 * 1000 } })
  assert.equal(plunge.kind, 'plunge')
  assert.equal(plunge.title, '暴跌提醒 · 甲股')
  assert.equal(plunge.body, '9.79，-2.10%（10.00 (00:00) → 9.79，45 秒）')
  assert.equal(jumpAlertText({ name: '乙股', price, event }).body, '20.62，+3.10%（20.00 → 20.62，1 分 30 秒）', '不给时钟就只给价格')
  assert.equal(jumpAlertText({ name: '乙股', price, event: { dir: 1, growth: 0.02, fromPrice: 1.2, toPrice: 1.5, fromAt: 0, toAt: 5 * 1000 } }).body, '1.50，+2.00%（1.20 → 1.50，5 秒）')
})

test('常态尺度: 样本不足给 NaN, 样本齐时不低于下限', () => {
  assert.ok(Number.isNaN(scaleOf([])))
  assert.ok(Number.isNaN(scaleOf([0.001, 0.002])))
  assert.ok(scaleOf([0.001, 0.0015, 0.0008, 0.0012]) > 1e-5)
  assert.equal(scaleOf([0, 0, 0, 0]), 1e-5, '全零序列退回下限, 不除零')
})

test('判定器可复位: 换标的或重开窗口不背旧段与冷却', () => {
  const { prices } = ramp({})
  const detector = createJumpDetector()
  assert.equal(feedAll(detector, prices).length, 1)
  assert.ok(detector.firedAt > 0)
  detector.reset()
  assert.equal(detector.firedAt, -Infinity)
  assert.deepEqual(plain(detector.segment), {})
})

// ---- 灵敏度: 用户只调一个数, 它要把"多大才算事"和"多久算急"一起挪动 ----
//   Given 用户从默认档往灵敏方向拖
//   Then 同一段行情叫得更早、更小的行情也叫得动
//   Given 往迟钝方向拖
//   Then 同一段行情叫得更晚, 幅度底线更高
test('灵敏度归一到刻度: 浮点尾巴收掉, 越界夹回端点', () => {
  assert.deepEqual([normalizeSensitivity(0.30000000000000004), normalizeSensitivity(0.7), normalizeSensitivity(7), normalizeSensitivity(-9)], [0.3, 0.7, JUMP_SENSITIVITY.max, JUMP_SENSITIVITY.min])
  assert.equal(normalizeSensitivity(0.04), 0.1, '低于下限一律归到最保守档')
  assert.equal(normalizeSensitivity(0.06), 0.1)
  assert.deepEqual([JUMP_SENSITIVITY.min, JUMP_SENSITIVITY.max, JUMP_SENSITIVITY.step, JUMP_SENSITIVITY.default], [0.1, 1, 0.1, 0.5], '刻度 0.1…1, 步进 0.1, 默认居中')
})

test('灵敏度只动幅度底线、均速门槛与冷却, 默认档等于基准调参', () => {
  const base = { trigger: JUMP_DEFAULTS.trigger, velocity: JUMP_DEFAULTS.velocity, cooldown: JUMP_DEFAULTS.cooldown }
  assert.deepEqual(plain(sensitivityConfig(JUMP_SENSITIVITY.default)), base, '默认档正好落在基准实测绘制的调参上')
  // 四个方向的极端组合都会把别的门槛压成摆设, 因此只让幅度底线、均速门槛与冷却随刻度走
  const sensitive = sensitivityConfig(JUMP_SENSITIVITY.max), dull = sensitivityConfig(JUMP_SENSITIVITY.min)
  assert.ok(sensitive.trigger < base.trigger && dull.trigger > base.trigger, '往灵敏拖降低幅度底线, 往迟钝拖抬高')
  assert.ok(sensitive.velocity < base.velocity && dull.velocity > base.velocity, '灵敏档放宽均速, 迟钝档压住慢涨')
  assert.ok(sensitive.cooldown < base.cooldown && dull.cooldown > base.cooldown, '灵敏档多叫, 迟钝档少打扰')
  for (const config of [sensitive, dull]) assert.equal(config.scaleTicks, undefined, '只放行这三个, 判定器的其它参数不随灵敏度变')
})

test('同一段行情在迟钝档被门槛挡掉, 默认档照叫', () => {
  // 半小时涨 4%: 幅度不惊人但均速异常, 迟钝端抬高的幅度底线把它挡在外面
  const { prices } = ramp({ seed: 7, before: 150, ticks: 180, pct: 0.04, vol: 0.001 })
  const firesAt = level => feedAll(createJumpDetector({ ...sensitivityConfig(level) }), prices).length
  assert.equal(firesAt(JUMP_SENSITIVITY.min), 0, '最保守一端把它挡住了')
  assert.ok(firesAt(JUMP_SENSITIVITY.default) >= 1, '默认档照叫')
  assert.ok(firesAt(JUMP_SENSITIVITY.max) >= 1, '灵敏档也照叫')
  // 越灵敏叫得越勤: 触发点更低、冷却更短, 同一段慢涨会被切成更多次
  assert.ok(firesAt(JUMP_SENSITIVITY.max) >= firesAt(JUMP_SENSITIVITY.default), '灵敏端不该比默认端叫得少')
})

test('同一段行情: 越往灵敏拖叫得越早', () => {
  const fired = level => {
    const { prices } = ramp({ seed: 3, ticks: 36, pct: 0.05 })
    const events = feedAll(createJumpDetector({ ...sensitivityConfig(level) }), prices)
    return events.length ? events[0].index : Infinity
  }
  const order = [0.1, 0.3, 0.5, 0.75, 1].map(fired)
  for (let index = 1; index < order.length; index++) assert.ok(order[index] <= order[index - 1], `灵敏度单调: ${order.join(' < ')}`)
})

test('灵敏度文案给两行: 覆盖范围与 5% 行情的叫响时机, 且随刻度收紧', () => {
  const levels = [0.1, 0.2, 0.4, 0.5, 0.6, 0.8, 1].map(level => sensitivityLines(level))
  // 每档两行: 第一行说这一档拦住哪些行情, 第二行说 5% 的行情多久叫
  for (const lines of levels) assert.equal(lines.length, 2, `两行, 实际 ${JSON.stringify(lines)}`)
  assert.match(levels[0][0], /偏大异动才叫（3\.5% 以上）/, '最保守一端只叫 3.5% 以上')
  assert.match(levels[6][0], /什么都叫（1\.4% 以上就够）/, '最灵敏一端连 1.4% 都叫')
  assert.match(levels[0][1], /涨跌 5%（3\.9% 以上就够），两分钟内叫/, '最保守一端也收在两分钟内')
  assert.match(levels[6][1], /涨跌 5%（1\.4% 以上就够），一分钟内叫/)
  // 门槛随刻度单调下降
  const floors = levels.map(lines => Number(/（([\d.]+)% 以上就够）/.exec(lines[1])[1]))
  for (let index = 1; index < floors.length; index++) assert.ok(floors[index] < floors[index - 1], `地板单调: ${floors.join(' > ')}`)
  for (const lines of levels) for (const line of lines) assert.doesNotMatch(line, /\d\.\d{3,}|threshold|0\.02/, '不给用户看内部阈值')
})
