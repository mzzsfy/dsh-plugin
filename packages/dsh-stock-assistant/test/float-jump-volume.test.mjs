import test from 'node:test'
import assert from 'node:assert/strict'
import { jump as JUMP } from './client-modules.mjs'
const { createJumpDetector, sensitivityConfig, JUMP_DEFAULTS, JUMP_SENSITIVITY } = JUMP

// 量能确认: 价格跳变必须有人真的在买卖, 否则分不清"真买盘"与"流动性瞬间缺失造成的空价"。
// 这是纯价格判据自己看不出来的, 也是引入它的唯一理由。
//   Given 同一段 5% 急拉
//   When 成交量放大到常态的 2.5 倍
//   Then 照常叫, 延迟与不看量时基本一致
//   Given 同一段 5% 急拉
//   When 成交量仍是常态
//   Then 一条都不叫(空价假象)
//   Given 来源不给成交量
//   Then 不做量能确认, 只按价格判(不能因为缺数据就永远不叫)
const TICK = 10 * 1000
const rng = seed => { let state = seed; return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 } }
// 真实来源给的是"当日累计成交量", 所以这里也生成累计值: 每拍先抽增量, 再累加。
// 平稳段价格是随机游走, 每拍增量在 1e6 附近抖动; 异动段价格走出斜坡, 每拍增量按 boost 放大
const session = ({ seed = 1, calmTicks = 150, moveTicks = 18, pct = 0.05, vol = 0.001, boost = 2.5 } = {}) => {
  const random = rng(seed)
  const prices = [], volumes = []
  let price = 10, total = 0
  for (let index = 0; index < calmTicks; index++) {
    price *= Math.exp(vol * (random() - 0.5) * Math.sqrt(12))
    total += 1e6 * (0.7 + 0.6 * random())
    prices.push(price); volumes.push(total)
  }
  const base = price
  for (let index = 1; index <= moveTicks; index++) {
    total += 1e6 * boost * (0.7 + 0.6 * random())
    prices.push(base * (1 + pct * index / moveTicks))
    volumes.push(total)
  }
  return { prices, volumes, calmTicks }
}
const fires = (options, { prices, volumes, calmTicks }) => {
  const detector = createJumpDetector({ ...sensitivityConfig(JUMP_SENSITIVITY.default), spacing: TICK, ...options })
  for (let index = 1; index < prices.length; index++) {
    if (detector.feed({ at: index * TICK, price: prices[index], volume: volumes[index] })?.fire) return (index - calmTicks) * TICK / 1000
  }
  return null
}

test('量能确认: 量放大的急拉照常叫, 量没放大的不叫', () => {
  const boosted = session({ seed: 3, boost: 2.5 }), flat = session({ seed: 3, boost: 1 })
  assert.ok(fires({}, boosted) > 0, '量放大 2.5 倍: 叫得出来')
  assert.equal(fires({}, flat), null, '量仍是常态: 5% 急拉也不叫, 这是空价不是真买盘')
  assert.ok(fires({ volumeRatio: 0 }, flat) > 0, '关掉量能确认后同一段行情又叫得出来, 说明拦截确实来自量')
})

test('量能确认不拖慢正常行情', () => {
  const shape = session({ seed: 5, boost: 2.5 })
  const withVolume = fires({}, shape), priceOnly = fires({ volumeRatio: 0 }, shape)
  assert.ok(withVolume != null && priceOnly != null)
  assert.ok(withVolume - priceOnly <= TICK / 1000, `带量不应明显更慢: ${withVolume}s vs ${priceOnly}s`)
})

test('缺成交量时不做量能确认: 来源不给 volume 也照样能叫', () => {
  const shape = session({ seed: 7, boost: 1 })
  const detector = createJumpDetector({ ...sensitivityConfig(JUMP_SENSITIVITY.default), spacing: TICK })
  let fired = null
  for (let index = 1; index < shape.prices.length; index++) {
    const verdict = detector.feed({ at: index * TICK, price: shape.prices[index] })
    if (verdict?.fire) { fired = index; break }
  }
  assert.ok(fired != null, '没有 volume 字段时按价格判, 不能永远不叫')
})

test('量能比随段内成交量变化, 且给出在 verdict 里给测试观察', () => {
  const shape = session({ seed: 9, boost: 3 })
  const detector = createJumpDetector({ ...sensitivityConfig(JUMP_SENSITIVITY.default), spacing: TICK })
  let sample = null
  for (let index = 1; index < shape.prices.length; index++) {
    const verdict = detector.feed({ at: index * TICK, price: shape.prices[index], volume: shape.volumes[index] })
    if (verdict?.volumeRatio != null && verdict.volumeRatio > 0) sample = verdict.volumeRatio
    if (verdict?.fire) break
  }
  assert.ok(sample != null && sample >= 1, `量放大 3 倍时量能比应明显大于 1, 实际 ${sample}`)
})

test('默认阈值写在 JUMP_DEFAULTS 里, 不是散落的魔法数', () => {
  assert.ok(JUMP_DEFAULTS.volumeRatio > 1, '量能倍数是"大于一才放行"的门槛')
  assert.ok(JUMP_DEFAULTS.volumeTicks >= JUMP_DEFAULTS.scaleTicks / 2, '量能基线样本不能太少, 否则被单拍大单带偏')
})

test('累计量在跨交易日重置时不炸: 相邻差为负的拍按缺量处理', () => {
  // 隔夜后累计量从零重记, 差值是负数; 把它当"负成交量"会让量能比变小从而误拦, 当巨量则会误放
  const detector = createJumpDetector({ ...sensitivityConfig(JUMP_SENSITIVITY.default), spacing: TICK })
  const prices = [10, 10.1, 10.2, 10.3, 10.4, 10.5]
  const volumes = [5e6, 5.1e6, 5.2e6, 1000, 2000, 3000]
  let fired = false, sawVolume = null
  for (let index = 1; index < prices.length; index++) {
    const verdict = detector.feed({ at: index * TICK, price: prices[index], volume: volumes[index] })
    if (verdict?.volumeRatio != null) sawVolume = verdict.volumeRatio
    if (verdict?.fire) fired = true
  }
  assert.equal(fired, false, '价格只走了 3% 且被重置打断, 不该叫')
  assert.ok(sawVolume === null || sawVolume >= 0, '量能比不能出现负数')
})

test('刷新间隔变化后判定器改用新采样口径,同一段行情按新拍距判定', () => {
  const rng = seed => { let state = seed; return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 } }
  // 固定样本:3 秒一拍走 4% 斜坡;30 秒口径会把 3 秒拍距当成 30 秒,门槛更钝
  const random = rng(4), prices = [], volumes = []
  let price = 10, total = 0
  for (let index = 0; index < 120; index++) {
    price *= Math.exp(0.001 * (random() - 0.5) * Math.sqrt(12))
    total += 1e6 * (0.7 + 0.6 * random())
    prices.push(price); volumes.push(total)
  }
  const base = price
  for (let index = 1; index <= 60; index++) {
    total += 1e6 * 2.5 * (0.7 + 0.6 * random())
    prices.push(base * (1 + 0.04 * index / 60)); volumes.push(total)
  }
  const fireTick = (detector, spacing) => {
    for (let index = 1; index < prices.length; index++) {
      if (detector.feed({ at: index * spacing, price: prices[index], volume: volumes[index] })?.fire) return index
    }
    return null
  }
  const config = { ...sensitivityConfig(JUMP_SENSITIVITY.default) }
  const oldSpacing = fireTick(createJumpDetector({ ...config, spacing: 30_000 }), 3000)
  const newSpacing = fireTick(createJumpDetector({ ...config, spacing: 3000 }), 3000)
  assert.notEqual(oldSpacing, newSpacing, '夹具必须对拍距敏感')
  const switched = createJumpDetector({ ...config, spacing: 30_000 })
  switched.setSpacing(3000)
  assert.equal(fireTick(switched, 3000), newSpacing, 'setSpacing 后按新拍距判定')
})
