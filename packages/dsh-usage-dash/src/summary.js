// 常驻摘要:今日/本周期费用、当前燃烧率、预算进度与近 24 小时序列。
// 一次读库聚合供设置页摘要卡与输入区读数共用,避免两处各拉一遍。
// 口径:费用按桶起点时刻命中当前定价规则;今日/本周期均含子会话(消耗真实发生)。

import { evaluateBudget, MINUTES_PER_HOUR, RATE_WINDOW_MINUTES } from './budget.js'
import { CYCLE_DEFAULT, cycleWindowOf } from './cycle.js'
import { costOf, matchPrice } from './pricing.js'
import { forEachDailyCostRow, lastHourOfDay } from './query.js'
import {
  GRANULARITY_DAILY,
  GRANULARITY_HOURLY,
  GRANULARITY_MINUTE,
  hourKey,
  recentMinuteBuckets,
} from './store.js'

export const SUMMARY_SPARK_HOURS = 24

const MS_PER_MINUTE = 60 * 1000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const PERCENT_SCALE = 100
// 桶键补全为可解析的本地时刻:日键补零点时分秒,时键补分秒,分键补秒
const DAY_START_SUFFIX = 'T00:00:00'
const HOUR_START_SUFFIX = ':00:00'
const MINUTE_START_SUFFIX = ':00'

const toFiniteNumber = (value) => (Number.isFinite(value) ? value : 0)

// 宿主时钟与桶时区由依赖注入;缺省取进程时区,与路由默认口径一致
const nowOf = (deps) => (typeof deps?.now === 'function' ? deps.now() : Date.now())
const timeZoneOf = (deps) => deps?.timeZone
const rulesOf = (deps) => {
  const rules = deps?.pricing?.rules?.()
  return Array.isArray(rules) ? rules : []
}

// 全局显示货币与客户端同源:规则表首个非空货币;无规则即无货币
function currencyOf(rules) {
  const found = rules.find((rule) => typeof rule?.currency === 'string' && rule.currency !== '')
  return found ? found.currency : null
}

function bucketStartOf(bucket, suffix) {
  const date = new Date(`${bucket}${suffix}`)
  return Number.isNaN(date.getTime()) ? null : date
}

// 读前落 pending:采集器批量写盘前先 flush,保证摘要读到本进程刚写入的行
async function flushStore(deps) {
  const flush = deps?.store?.flushNow
  if (typeof flush === 'function') await flush.call(deps.store)
}

const totalTokensOf = (row) =>
  toFiniteNumber(row.inputTokens)
  + toFiniteNumber(row.outputTokens)
  + toFiniteNumber(row.cacheReadTokens)
  + toFiniteNumber(row.cacheWriteTokens)

// 有用量而全未命中时费用未知；命中明确零价仍是已定价。
function summarizeRows(rows, rules, suffix) {
  let cost = null
  let tokens = 0
  let requests = 0
  for (const row of rows) {
    const date = bucketStartOf(row.bucket, suffix)
    if (date === null) continue
    const rowTokens = totalTokensOf(row)
    tokens += rowTokens
    requests += toFiniteNumber(row.requests)
    if (rowTokens === 0) continue
    const price = matchPrice(rules, row.model, date)
    if (price) cost = (cost ?? 0) + costOf(price, row)
  }
  return { cost: tokens === 0 ? 0 : cost, tokens, requests }
}

// 缓存命中率(百分比 0-100)与面板卡片同源:命中 token ÷(命中 + 未缓存输入 + 缓存写入)
function cacheHitOf(rows) {
  let hit = 0
  let miss = 0
  for (const row of rows) {
    hit += toFiniteNumber(row.cacheReadTokens)
    miss += toFiniteNumber(row.inputTokens) + toFiniteNumber(row.cacheWriteTokens)
  }
  const billed = hit + miss
  return billed > 0 ? (hit / billed) * PERCENT_SCALE : null
}

// 计费周期窗口:摘要的「本周期」与周期预算共用,窗口起点由用户套餐口径决定
function cycleWindow(deps, nowMs) {
  return cycleWindowOf(deps.cycleConfig?.() ?? CYCLE_DEFAULT, nowMs, timeZoneOf(deps))
}

function sparkKeysOf(deps, nowMs) {
  const keys = []
  for (let offset = SUMMARY_SPARK_HOURS - 1; offset >= 0; offset -= 1) {
    keys.push(hourKey(nowMs - offset * MS_PER_HOUR, timeZoneOf(deps)))
  }
  return keys
}

function rateWindowOf(deps, nowMs) {
  return recentMinuteBuckets(nowMs, timeZoneOf(deps), RATE_WINDOW_MINUTES)
}

// 分钟桶折算小时速率:只统计窗口内的完整桶,再按窗口占一小时的比例放大
function ratePerHourOf(rows, rules, window) {
  const inWindow = rows.filter((row) => window.keys.has(row.bucket))
  const totals = summarizeRows(inWindow, rules, MINUTE_START_SUFFIX)
  const scale = MINUTES_PER_HOUR / RATE_WINDOW_MINUTES
  // 窗口内一条行都没有就没有速率可言:给 null 让客户端省略,别把「无数据」画成 0/h
  const empty = inWindow.length === 0
  return {
    cost: empty || totals.cost === null ? null : totals.cost * scale,
    perHourTokens: empty ? null : totals.tokens * scale,
  }
}

// 小时槽与摘要共用计价口径，空槽补零。
function sparkOf(rows, rules, keys) {
  const byHour = Map.groupBy(rows, (row) => row.bucket)
  return keys.map((t) => ({ t, cost: summarizeRows(byHour.get(t) ?? [], rules, HOUR_START_SUFFIX).cost }))
}

// 日内价需要周期内的小时明细；摘要的近一天序列与周期合并成一次小时查询。
async function readPeriod(store, rules, window, sparkKeys = []) {
  const intraday = rules.some((rule) => Array.isArray(rule?.conditions) && rule.conditions.some((c) => c?.kind === 'dailyWindow'))
  const dailyRows = await store.rangeRows(GRANULARITY_DAILY, window.from, window.to)
  let hourRows = []
  if (intraday || sparkKeys.length) {
    const first = sparkKeys[0]
    const from = intraday && (!first || window.from < first) ? window.from : first
    const to = intraday ? lastHourOfDay(window.to) : sparkKeys.at(-1)
    hourRows = await store.rangeRows(GRANULARITY_HOURLY, from, to)
  }
  const todayRows = dailyRows.filter((row) => row.bucket === window.today)
  const dailyRules = intraday ? [] : rules
  const today = summarizeRows(todayRows, dailyRules, DAY_START_SUFFIX)
  const cycle = summarizeRows(dailyRows, dailyRules, DAY_START_SUFFIX)
  if (intraday) {
    // undefined 尚无计费行，null 有用量但尚未命中，数字为已计价小计。
    let todayCost
    let cycleCost
    const accumulate = (subtotal, cost) => cost === null ? (subtotal ?? null) : (subtotal ?? 0) + cost
    forEachDailyCostRow(hourRows, dailyRows, (row, date, day) => {
      if (day < window.from || day > window.to) return
      const price = matchPrice(rules, row.model, date)
      const cost = price ? costOf(price, row) : null
      cycleCost = accumulate(cycleCost, cost)
      if (day === window.today) todayCost = accumulate(todayCost, cost)
    })
    if (todayCost !== undefined) today.cost = todayCost
    if (cycleCost !== undefined) cycle.cost = cycleCost
  }
  return { today, cycle, todayRows, hourRows }
}

const spentOf = ({ today, cycle }) => today.cost === null || cycle.cost === null
  ? null : { daily: today.cost, monthly: cycle.cost }

// deps: { store, pricing, now, timeZone }
export async function buildSummary(deps) {
  const nowMs = nowOf(deps)
  const rules = rulesOf(deps)
  const window = cycleWindow(deps, nowMs)
  const sparkKeys = sparkKeysOf(deps, nowMs)
  const rateWindow = rateWindowOf(deps, nowMs)
  await flushStore(deps)
  const { today, cycle, todayRows, hourRows } = await readPeriod(deps.store, rules, window, sparkKeys)
  const minuteRows = await deps.store.rangeRows(GRANULARITY_MINUTE, rateWindow.from, rateWindow.to)
  const rate = ratePerHourOf(minuteRows, rules, rateWindow)
  return {
    currency: currencyOf(rules),
    today,
    // 周期窗口随用户套餐口径变化,起止一并回传供界面标注
    cycle: { from: window.from, to: window.to, ...cycle },
    ratePerHour: rate.cost,
    tokensPerHour: rate.perHourTokens,
    spark: sparkOf(hourRows, rules, sparkKeys),
    cacheHit: cacheHitOf(todayRows),
  }
}

// 预算护栏与预算端点共用的花费读数:今日 / 本月已花费(同货币)
export async function readSpent(deps) {
  const nowMs = nowOf(deps)
  const rules = rulesOf(deps)
  if (!rules.length) return null
  const window = cycleWindow(deps, nowMs)
  await flushStore(deps)
  return spentOf(await readPeriod(deps.store, rules, window))
}

// /budget 的状态块:配置经 deps.budget.config(),花费经同一日档聚合,速率取分钟档
export async function buildBudgetStatus(deps) {
  const budget = deps?.budget
  if (typeof budget?.config !== 'function') return null
  const config = budget.config()
  if (!config) return null
  const nowMs = nowOf(deps)
  const rules = rulesOf(deps)
  if (!rules.length) return null
  const window = cycleWindow(deps, nowMs)
  const rateWindow = rateWindowOf(deps, nowMs)
  await flushStore(deps)
  const spent = spentOf(await readPeriod(deps.store, rules, window))
  if (!spent) return null
  const minuteRows = await deps.store.rangeRows(GRANULARITY_MINUTE, rateWindow.from, rateWindow.to)
  const ratePerHour = ratePerHourOf(minuteRows, rules, rateWindow)
  // 顶层摊平评估结果:消费方读 budgets/eta/action 即可,不必再拆 evaluation 一层
  return {
    config,
    currency: currencyOf(rules),
    tokensPerHour: ratePerHour.perHourTokens,
    ...evaluateBudget({ config, spent, ratePerHour: ratePerHour.cost ?? 0, now: nowMs }),
  }
}
