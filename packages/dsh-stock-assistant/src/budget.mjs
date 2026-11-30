import { fail } from './market-model.mjs'
export const BUDGET_MINUTE_MS = 60 * 1000
const MINUTE = BUDGET_MINUTE_MS
export function createBudget(now = Date.now) {
  const groups = new Map()
  return {
    reserve(instance, capability, count = 1, periodic = false, probe = false, at = now()) {
      const key = instance.quotaGroup, budget = instance.budget
      const day = new Date(at + 8 * 60 * MINUTE).toISOString().slice(0, 10)
      if (!groups.has(key)) groups.set(key, { day, dayCount: 0, rows: [], last: -Infinity, blocked: 0 })
      const s = groups.get(key)
      if (day !== s.day) { s.day = day; s.dayCount = 0 }
      s.rows = s.rows.filter(r => at - r.at < MINUTE)
      const limited = (wait, budgetLimit) => fail('RATE_LIMIT', '数据源额度受限，请稍后重试', 429, { retryAfterMs: Math.max(1000, wait), retryable: true, ...(budgetLimit ? { budgetLimit } : {}) })
      if (budget.requestsPerMinute === null) {
        if (!probe) fail('BUDGET_UNKNOWN', '账号额度未确认，请先在设置中填写实际预算', 422)
        if (at - s.last < 10 * 1000) limited(10 * 1000 - (at - s.last))
        if (s.blocked > at) limited(s.blocked - at)
        s.last = at; s.rows.push({ at, capability, count }); s.dayCount++; return
      }
      if (s.blocked > at) limited(s.blocked - at)
      if (at - s.last < 1000) limited(1000 - (at - s.last))
      const fraction = periodic ? 0.9 : 1
      const cap = Math.max(1, Math.floor(budget.requestsPerMinute * fraction))
      const subcap = Math.max(1, Math.floor((budget.capabilityLimits[capability] || budget.requestsPerMinute) * fraction))
      const sub = s.rows.filter(r => r.capability === capability)
      if (budget.dailyRequestLimit && s.dayCount >= budget.dailyRequestLimit) limited(24 * 60 * MINUTE - (at + 8 * 60 * MINUTE) % (24 * 60 * MINUTE), 'day')
      if (s.rows.length >= cap) limited(s.rows[0].at + MINUTE - at, 'minute')
      if (sub.length >= subcap) limited(sub[0].at + MINUTE - at, 'minute')
      if (budget.billingUnit === 'symbol' && s.rows.reduce((sum, r) => sum + r.count, 0) + count > budget.symbolCreditsPerMinute) limited((s.rows[0]?.at ?? at) + MINUTE - at, 'minute')
      s.rows.push({ at, capability, count }); s.last = at; s.dayCount++
    },
    block(instance, ms) { const s = groups.get(instance.quotaGroup); if (s) s.blocked = Math.max(s.blocked, now() + ms) },
  }
}
