import test from 'node:test'
import assert from 'node:assert/strict'
import { createBudget } from '../src/budget.mjs'
import { initialControl, parseConfiguration, storedControlSchema } from '../src/schemas.mjs'
import { provider } from './helpers.mjs'

const SECOND = 1000, MINUTE = 60 * SECOND
const account = (id, budget = {}) => {
  const instance = provider(id)
  return { ...instance, budget: { ...instance.budget, ...budget } }
}
const config = (...providers) => ({ providers, routes: [] })
const limited = (action, expected) => assert.throws(action, { code: 'RATE_LIMIT', status: 429, local: true, ...expected })

for (const [field, change] of Object.entries({
  requestsPerMinute: { requestsPerMinute: 51 },
  unknown: { requestsPerMinute: null },
  dailyRequestLimit: { dailyRequestLimit: 1 },
  billingUnit: { billingUnit: 'symbol', symbolCreditsPerMinute: 4 },
  symbolCreditsPerMinute: { symbolCreditsPerMinute: 5 },
  capabilityLimits: { capabilityLimits: { calendar: 10, catalog: 11, quotes: 50 } },
})) {
  test(`同额度组跨适配器或账号引用不能声明不同的 ${field}`, () => {
    const base = field === 'billingUnit' ? { symbolCreditsPerMinute: 4 } : field === 'symbolCreditsPerMinute' ? { billingUnit: 'symbol', symbolCreditsPerMinute: 4 } : {}
    const a = account('a', base), b = { ...account('b', { ...base, ...change }), adapterId: 'other', credentialRef: 'OTHER' }
    assert.throws(() => parseConfiguration(config(a, b)), { code: 'INVALID_BUDGET', status: 422 })
    assert.doesNotThrow(() => parseConfiguration(config(a, { ...b, quotaGroup: 'other' })))
  })
}

test('同组限制按能力名核对，与配置键顺序无关', () => {
  const a = account('a'), b = account('b', { capabilityLimits: { catalog: 10, quotes: 50, calendar: 10 } })
  assert.equal(parseConfiguration(config(a, b)).providers.length, 2)
})

test('同组忽略不生效的字段，能力的缺省值和总额度等价', () => {
  const a = account('a', { capabilityLimits: { quotes: 50, catalog: 10 } })
  const b = account('b', { capabilityLimits: { catalog: 10 }, symbolCreditsPerMinute: 1 })
  assert.doesNotThrow(() => parseConfiguration(config(a, b)))
})

test('已落盘的冲突组取逐项最小的已声明额度，保留来源和自选配置', () => {
  const a = account('a', { requestsPerMinute: null, dailyRequestLimit: 10, capabilityLimits: { catalog: 2 } })
  const b = { ...account('b', { requestsPerMinute: 6, dailyRequestLimit: 20, billingUnit: 'symbol', symbolCreditsPerMinute: 3, capabilityLimits: { quotes: 4 } }), credentialRef: null }
  const control = { ...initialControl(), ...config(a, b) }
  const stored = storedControlSchema.parse(control)
  assert.deepEqual(stored.providers.map(p => p.id), ['a', 'b'])
  const expected = { requestsPerMinute: 6, dailyRequestLimit: 10, billingUnit: 'symbol', symbolCreditsPerMinute: 3, capabilityLimits: { quotes: 4, catalog: 2 } }
  assert.deepEqual(stored.providers.map(p => p.budget), [expected, expected])
  assert.deepEqual(storedControlSchema.parse(stored), stored)
  assert.doesNotThrow(() => parseConfiguration(config(...stored.providers)))
})

for (const [bound, policy] of Object.entries({
  '全组': { requestsPerMinute: 2 },
  '能力': { capabilityLimits: { quotes: 2 } },
})) {
  test(`周期耗尽${bound}保留份额时，另一实例仍能以手动请求使用最后一份`, () => {
    let now = 0
    const budget = createBudget(() => now), a = account('a', policy), b = account('b', policy)
    budget.reserve(a, 'quotes', 1, true)
    now = SECOND
    limited(() => budget.reserve(b, 'quotes', 1, true), { budgetLimit: 'minute', periodicReserve: true, retryAfterMs: MINUTE - SECOND })
    budget.reserve(b, 'quotes')
    now += SECOND
    assert.throws(() => budget.reserve(a, 'quotes', 1, true), e => e.code === 'RATE_LIMIT' && e.local === true && !e.periodicReserve)
  })
}

for (const [kind, policy] of Object.entries({
  '每日': { dailyRequestLimit: 1 },
  '证券': { billingUnit: 'symbol', symbolCreditsPerMinute: 1 },
  '能力': { capabilityLimits: { quotes: 1 } },
})) {
  test(`${kind}硬限额与周期保留线同时触顶时，错误不能承诺手动仍有余量`, () => {
    let now = 0
    const budget = createBudget(() => now), a = account('a', { requestsPerMinute: 2, ...policy })
    budget.reserve(a, 'quotes')
    now = SECOND
    assert.throws(() => budget.reserve(a, 'quotes', 1, true), e => e.code === 'RATE_LIMIT' && e.local === true && !e.periodicReserve && e.budgetLimit === (kind === '每日' ? 'day' : 'minute'))
  })
}

for (const [kind, policy] of Object.entries({
  '每日': { dailyRequestLimit: 1 },
  '证券': { billingUnit: 'symbol', symbolCreditsPerMinute: 1 },
  '能力': { capabilityLimits: { quotes: 1 } },
})) {
  test(`总预算未知的同组探针仍受已声明的${kind}限额约束`, () => {
    let now = 0
    const budget = createBudget(() => now), a = account('a', { requestsPerMinute: null, ...policy })
    budget.reserve(a, 'quotes', 1, false, true)
    now = 10 * SECOND
    limited(() => budget.reserve({ ...a, id: 'b' }, 'quotes', 1, false, true), { budgetLimit: kind === '每日' ? 'day' : 'minute' })
  })
}

test('同组远端冷却在首次记账前也生效，短冷却和本地重试不能改写更晚的截止时刻', () => {
  let now = 0
  const budget = createBudget(() => now), a = account('a'), b = account('b')
  budget.block(a, 2 * MINUTE)
  now = MINUTE
  budget.block(b, SECOND)
  limited(() => budget.reserve(b, 'quotes', 1, true), { retryAfterMs: MINUTE })
  budget.reserve({ ...b, quotaGroup: 'other' }, 'quotes')
  now = 2 * MINUTE - SECOND
  limited(() => budget.reserve(a, 'catalog'), { retryAfterMs: SECOND })
  now = 2 * MINUTE
  assert.doesNotThrow(() => budget.reserve(a, 'catalog'))
})

test('未知预算的探针先遵守远端冷却，不能只给更短的探针间隔', () => {
  let now = 0
  const budget = createBudget(() => now), a = account('a', { requestsPerMinute: null })
  budget.reserve(a, 'quotes', 1, false, true)
  budget.block(a, 2 * MINUTE)
  now = SECOND
  limited(() => budget.reserve(a, 'search', 1, false, true), { retryAfterMs: 2 * MINUTE - SECOND })
})
