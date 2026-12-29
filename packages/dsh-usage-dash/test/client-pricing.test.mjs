import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()

const {
  MODEL_USAGE_PROJECTION,
  buildSessionCostItem,
  isDefaultLayer,
  normalizePricingRules,
  partitionGroupOf,
  pricingLayerRule,
} = core

const t = (key, params = {}) => key === 'stats.cost' ? `费用 ≈ ${params.cost}` : key
const prefs = { costDisplay: true }
const at = (hour = 9) => new Date(2026, 10, 12, hour).getTime()
const price = (input = 0.03, output = 0.03, cacheRead = 0.03, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite,
})
const rule = (model, value = price(), conditions = []) => ({
  model,
  unit: 'perMillion',
  currency: '¥',
  price: value,
  conditions,
})
const usage = (overrides = {}) => ({
  uncachedInputTokens: 25_564_756,
  outputTokens: 79_792,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...overrides,
})
const modelUsage = (hours) => ({ hours })

test('Given 无 routes When buildSessionCostItem Then 不按 */* 猜价而显示占位符', () => {
  assert.equal(buildSessionCostItem(usage(), null, [rule('*/*', price(1, 4, 0.02, 0))], prefs, t)?.text, '—')
})

test('Given routes 只有裸模型名 When buildSessionCostItem Then 用两段键命中精确规则', () => {
  const rules = [rule('newapi/auto-free', price()), rule('*/*', price(1, 4, 0.02, 0))]
  assert.equal(buildSessionCostItem(usage({ routes: [{ model: 'newapi/auto-free' }] }), null, rules, prefs, t)?.text, '费用 ≈ ¥0.77')
})

test('Given 多级模型名 oc/xx/xx When buildSessionCostItem Then 精确规则按整键命中', () => {
  // Given 投影模型键为三段,规则表同时有高价的 */* 与精确三段规则
  // When 底栏计价
  // Then 命中精确规则,租金由整键决定而不是被 */* 抢走
  const exact = rule('oc/xx/xx', price(1_000_000, 1_000_000, 1_000_000, 1_000_000))
  const wildcard = rule('*/*', price(1, 1, 1, 1))
  const value = buildSessionCostItem(usage(), modelUsage([{
    time: at(9),
    model: 'oc/xx/xx',
    uncachedInputTokens: 2,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }]), [wildcard, exact], prefs, t)
  assert.deepEqual(value, { text: '费用 ≈ ¥2.00', unpriced: 0 })
})

test('Given 投影小时/模型桶 When buildSessionCostItem Then 按模型与桶时刻计价', () => {
  const rules = [rule('*/auto-free', price(0.03, 0.03, 0.03, 0))]
  const value = buildSessionCostItem(usage(), modelUsage([{
    time: at(9),
    model: 'newapi/auto-free',
    uncachedInputTokens: 25_564_756,
    outputTokens: 79_792,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }]), rules, prefs, t)
  assert.deepEqual(value, { text: '费用 ≈ ¥0.77', unpriced: 0 })
})

test('Given 投影存在未命中的模型 When buildSessionCostItem Then 显示占位符并统计未计价小时', () => {
  const value = buildSessionCostItem(usage(), modelUsage([{
    time: at(9),
    model: 'unknown/model',
    uncachedInputTokens: 10,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }]), [rule('a/b')], prefs, t)
  assert.deepEqual(value, { text: '—', unpriced: 1 })
})

test('Given 投影全部为空 When buildSessionCostItem Then 回退到 usage 的 routes 而非投影', () => {
  const rules = [rule('newapi/auto-free', price())]
  const value = buildSessionCostItem(usage({ routes: [{ provider: 'newapi', model: 'auto-free' }] }), modelUsage([]), rules, prefs, t)
  assert.deepEqual(value, { text: '费用 ≈ ¥0.77', unpriced: 0 })
})

test('Given 无规则 When buildSessionCostItem Then 不显示费用项而不是零价', () => {
  const value = buildSessionCostItem(usage(), modelUsage([{
    time: at(9),
    model: 'newapi/auto-free',
    uncachedInputTokens: 10,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }]), [], prefs, t)
  assert.equal(value, null)
})

test('Given 只配置 09:00–10:00 时段 When 计算窗口外与窗口内的费用 Then 窗口外未计价而非沿用窗口价', () => {
  const rules = [rule('a/b', price(1, 2, 0, 0), [{ kind: 'dailyWindow', from: '09:00', to: '10:00' }])]
  const costAt = hour => buildSessionCostItem(usage(), modelUsage([{
    time: at(hour), model: 'a/b', uncachedInputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  }]), rules, prefs, t)
  assert.deepEqual(costAt(12), { text: '—', unpriced: 1 })
  assert.deepEqual(costAt(9), { text: '费用 ≈ ¥1.00', unpriced: 0 })
})

test('Given 组内首条无条件规则 When partitionGroupOf Then 首条是默认价而非末条', () => {
  const group = { model: 'a/b', slots: [
    { index: 0, rule: rule('a/b', price(1)) },
    { index: 1, rule: rule('a/b', price(2), [{ kind: 'weekdays', days: [1] }]) },
  ] }
  const { defaultSlot, extras } = partitionGroupOf(group)
  assert.equal(defaultSlot.index, 0)
  assert.deepEqual(extras.map((slot) => slot.index), [1])
})

test('Given 宿主投影键 When 读取常量 Then 与宿主注册键一致', () => {
  assert.equal(MODEL_USAGE_PROJECTION, 'usageDashModelUsage')
})

test('Given 无条件副本与不同范围交错 When 加载编辑器草稿 Then 去除副本并保留其余规则编号顺序', () => {
  const rules = [rule('*/*', price(2)), rule('a/b', price(1)), rule('a/b', price(3), [{ kind: 'weekdays', days: [1] }]), rule('a/b', price(4))]
  assert.deepEqual(normalizePricingRules(rules).map((item) => [item.model, item.price.input]), [
    ['*/*', 2],
    ['a/b', 1],
    ['a/b', 3],
  ])
})

test('Given 默认层已填价 When 添加时段价 Then 四桶价格照抄默认层且条件是全天时段', () => {
  const layer = pricingLayerRule('¥', rule('a/b', price(7, 8, 9, 10)))
  assert.deepEqual(layer.price, { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 })
  assert.deepEqual(layer.conditions, [{ kind: 'dailyWindow', from: '00:00', to: '23:59' }])
  assert.equal(layer.model, '')
})

test('Given 无默认层 When 添加时段价 Then 四桶均为数字零且时段覆盖全天', () => {
  const layer = pricingLayerRule('¥')
  assert.deepEqual(layer.price, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(layer.conditions, [{ kind: 'dailyWindow', from: '00:00', to: '23:59' }])
})

test('Given 默认层价格留空 When 添加时段价 Then 价格留空待填且仍带全天条件', () => {
  const layer = pricingLayerRule('¥', rule('a/b', price('', '', '', '')))
  assert.deepEqual(layer.price, { input: '', output: '', cacheRead: '', cacheWrite: '' })
  assert.deepEqual(layer.conditions, [{ kind: 'dailyWindow', from: '00:00', to: '23:59' }])
})

test('Given 有条件的规则与无条件规则 When 判断默认层 Then 只有无条件的是默认层', () => {
  assert.equal(isDefaultLayer(rule('a/b', price(1), [])), true)
  assert.equal(isDefaultLayer({ ...rule('a/b', price(1)), conditions: null }), true)
  assert.equal(isDefaultLayer(rule('a/b', price(1), [{ kind: 'weekdays', days: [1] }])), false)
})

test('Given 模型只有时段层 When 展示价格分组 Then 默认价为空且时段层不变', () => {
  const conditional = rule('a/b', price(1), [{ kind: 'weekdays', days: [1] }])
  const { defaultSlot, extras } = partitionGroupOf({ model: 'a/b', slots: [{ index: 2, rule: conditional }] })
  assert.equal(defaultSlot, null)
  assert.deepEqual(extras.map(s => [s.index, s.rule.conditions]), [[2, [{ kind: 'weekdays', days: [1] }]]])
})
