import { fail } from './market-model.mjs'
const SECOND = 1000
export const BUDGET_MINUTE_MS = 60 * SECOND
const DAY = 24 * 60 * BUDGET_MINUTE_MS, DAY_OFFSET = 8 * 60 * BUDGET_MINUTE_MS
const periodicCap = limit => Math.max(1, Math.floor(limit * 0.9))
const limited = (wait, budgetLimit, periodicReserve = false) => fail('RATE_LIMIT', '数据源额度受限，请稍后重试', 429, {
  local: true, retryable: true, retryAfterMs: Math.max(SECOND, wait),
  ...(budgetLimit && { budgetLimit }), ...(periodicReserve && { periodicReserve }),
})

export function createBudget(now = Date.now) {
  const groups = new Map()
  const groupOf = key => {
    if (!groups.has(key)) groups.set(key, { day: null, dayCount: 0, rows: [], last: -Infinity, blocked: 0 })
    return groups.get(key)
  }
  return {
    reserve(instance, capability, count = 1, periodic = false, probe = false, at = now()) {
      const s = groupOf(instance.quotaGroup), budget = instance.budget
      const day = Math.floor((at + DAY_OFFSET) / DAY)
      if (day !== s.day) { s.day = day; s.dayCount = 0 }
      s.rows = s.rows.filter(r => at - r.at < BUDGET_MINUTE_MS)
      const unknown = budget.requestsPerMinute === null
      if (unknown && !probe) fail('BUDGET_UNKNOWN', '账号额度未确认，请先在设置中填写实际预算', 422)
      if (s.blocked > at) limited(s.blocked - at)
      const gap = unknown ? 10 * SECOND : SECOND
      if (at - s.last < gap) limited(s.last + gap - at)
      if (budget.dailyRequestLimit && s.dayCount >= budget.dailyRequestLimit) limited((day + 1) * DAY - DAY_OFFSET - at, 'day')
      const cap = budget.requestsPerMinute ?? Infinity
      const subcap = budget.capabilityLimits[capability] ?? cap
      const sub = s.rows.filter(r => r.capability === capability)
      const wait = rows => (rows[0]?.at ?? at) + BUDGET_MINUTE_MS - at
      // 先判所有硬限额；只有手动请求此刻确实可放行时才标记周期保留份额。
      if (s.rows.length >= cap) limited(wait(s.rows), 'minute')
      if (sub.length >= subcap) limited(wait(sub), 'minute')
      if (budget.billingUnit === 'symbol' && s.rows.reduce((sum, r) => sum + r.count, 0) + count > budget.symbolCreditsPerMinute) limited(wait(s.rows), 'minute')
      if (periodic && s.rows.length >= periodicCap(cap)) limited(wait(s.rows), 'minute', true)
      if (periodic && sub.length >= periodicCap(subcap)) limited(wait(sub), 'minute', true)
      s.rows.push({ at, capability, count }); s.last = at; s.dayCount++
    },
    block(instance, ms) {
      const s = groupOf(instance.quotaGroup)
      s.blocked = Math.max(s.blocked, now() + ms)
    },
  }
}
