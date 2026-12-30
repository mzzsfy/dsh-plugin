// 用量面板纯解析层:各平台响应体 -> 归一化读数。
// 只做数据变换,无 IO;host 半区直接 import 本模块。

import { normalizeCurrency } from './currency.mjs'

const QUOTA_PER_USD = 500000
const PERCENT_BASE = 100
const PERCENT_DECIMALS = 4
const SECOND_TIMESTAMP_CEILING = 1_000_000_000_000

function toStrictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string') {
    const text = value.trim()
    if (text.length > 0 && /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return Number(text)
    return NaN
  }
  return NaN
}

// 只读自有属性,阻断 __proto__/constructor 原型链逃逸。
function getPath(root, path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  let current = root
  for (const segment of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    if (!Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

function extractByRule(data, rule) {
  if (rule === null || rule === undefined) return null
  if (typeof rule === 'number' && Number.isFinite(rule)) return rule
  if (typeof rule === 'string') {
    const value = getPath(data, rule)
    const num = toStrictNumber(value)
    if (Number.isFinite(num)) return num
    return typeof value === 'string' ? value : null
  }
  if (typeof rule === 'object' && !Array.isArray(rule)) {
    if (rule.op === 'subtract' && Array.isArray(rule.paths)) {
      if (rule.paths.length === 0) return null
      const values = rule.paths.map((path) => toStrictNumber(getPath(data, path)))
      if (!values.every(Number.isFinite)) return null
      return values.reduce((acc, value) => acc - value)
    }
    if (rule.op === 'add' && Array.isArray(rule.paths)) {
      const values = rule.paths.map((path) => toStrictNumber(getPath(data, path)))
      if (!values.every(Number.isFinite)) return null
      return values.reduce((acc, value) => acc + value, 0)
    }
    if (rule.op === 'divide' && typeof rule.path === 'string') {
      const value = toStrictNumber(getPath(data, rule.path))
      const by = toStrictNumber(rule.by)
      if (!Number.isFinite(value) || !Number.isFinite(by) || by === 0) return null
      return value / by
    }
    if (typeof rule.path === 'string') return extractByRule(data, rule.path)
  }
  return null
}

function requireOk(condition, message) {
  if (!condition) throw new Error(message)
}

// limit/remaining 三元组 -> 已用百分比口径(对齐 cc-switch)。
function makeTier(limitRaw, remainingRaw, resetsAt) {
  const limit = toStrictNumber(limitRaw)
  const remaining = toStrictNumber(remainingRaw)
  const used = Number.isFinite(limit) && Number.isFinite(remaining) ? Math.max(limit - remaining, 0) : null
  const utilization =
    Number.isFinite(limit) && limit > 0 && used !== null ? (used / limit) * PERCENT_BASE : null
  return { limit, remaining, used, utilization, resetsAt: typeof resetsAt === 'string' ? resetsAt : null }
}

function balanceEntry(currency, total, isAvailable, info) {
  const numOrNull = (value) => {
    const parsed = toStrictNumber(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  // total_balance 即可用金额,同时写入 remaining 让下游余额预测拿到可用口径
  return {
    currency,
    total,
    used: null,
    remaining: Number.isFinite(total) ? total : null,
    granted: numOrNull(info && info.granted_balance),
    toppedUp: numOrNull(info && info.topped_up_balance),
    isAvailable,
  }
}

function parseDeepSeek(body) {
  const error = body && body.error
  if (error) {
    throw new Error(String((error && error.message) || (error && error.type) || '接口返回错误'))
  }
  const infos = body && Array.isArray(body.balance_infos) ? body.balance_infos : null
  requireOk(infos !== null, '响应缺少 balance_infos 字段')
  const isAvailable = body.is_available !== false
  // 上游 balance_infos 顺序不固定,解析即按币种固化,展示/历史/通知共用同一顺序
  const entries = infos
    .map((info) =>
      balanceEntry(
        normalizeCurrency(info && info.currency, 'CNY'),
        toStrictNumber(info && info.total_balance),
        isAvailable,
        info,
      ))
    .sort((left, right) => left.currency.localeCompare(right.currency))
  return {
    kind: 'balance',
    entries,
  }
}

function parseOpenRouter(body) {
  const data = body && body.data
  requireOk(data !== null && typeof data === 'object', '响应缺少 data 字段')
  const total = toStrictNumber(data.total_credits)
  const used = toStrictNumber(data.total_usage)
  requireOk(Number.isFinite(total) || Number.isFinite(used), '响应缺少 total_credits/total_usage 字段')
  return {
    kind: 'balance',
    entries: [
      {
        currency: 'USD',
        total: Number.isFinite(total) ? total : null,
        used: Number.isFinite(used) ? used : null,
        remaining:
          Number.isFinite(total) && Number.isFinite(used) ? Math.max(total - used, 0) : null,
      },
    ],
  }
}

function parseKimi(body) {
  const firstLimit = body && Array.isArray(body.limits) && body.limits.length ? body.limits[0] : null
  const detail = firstLimit && firstLimit.detail ? firstLimit.detail : null
  const usage = body && body.usage ? body.usage : null
  requireOk(detail !== null || usage !== null, '响应缺少 usage/limits 字段')
  const windows = []
  if (detail) windows.push({ label: '5小时', ...makeTier(detail.limit, detail.remaining, detail.resetTime) })
  if (usage) windows.push({ label: '7天', ...makeTier(usage.limit, usage.remaining, usage.resetTime) })
  const level = body && body.user && body.user.membership && body.user.membership.level
  return { kind: 'quota', windows, membership: typeof level === 'string' ? level : null }
}

// unit=3 -> 5小时窗,unit=6 -> 7天窗;未分类按重置时间升序回填空缺槽位。
// TOKENS_LIMIT(token 窗口)与 CREDIT_LIMIT(Credit 计费窗口,Pro/Lite 套餐)语义一致,一并接受。
function parseZhipu(body) {
  if (body && body.success === false) {
    throw new Error(String((body && body.msg) || '接口返回错误'))
  }
  const limits = body && body.data && Array.isArray(body.data.limits) ? body.data.limits : null
  requireOk(limits !== null, '响应缺少 data.limits 字段')
  const unclassified = []
  let fiveHour = null
  let weekly = null
  let prompts = null
  const seenTypes = []
  for (const item of limits) {
    if (!item || typeof item !== 'object') continue
    if (seenTypes.indexOf(item.type) < 0) seenTypes.push(String(item.type))
    const type = typeof item.type === 'string' ? item.type.toLowerCase() : ''
    if (type === 'time_limit') {
      // 工具用量窗口:currentValue/remaining 为调用次数,usageDetails 为按工具的次数明细
      if (prompts === null) {
        const details = Array.isArray(item.usageDetails)
          ? item.usageDetails
              .filter((d) => d && typeof d.modelCode === 'string' && Number.isFinite(toStrictNumber(d.usage)))
              .map((d) => ({ model: d.modelCode, usage: toStrictNumber(d.usage) }))
          : []
        prompts = {
          label: '工具用量',
          utilization: zhipuPercent(item),
          remaining: orNull(toStrictNumber(item.remaining)),
          limit: orNull(toStrictNumber(item.usage)),
          resetsAt: Number.isFinite(toStrictNumber(item.nextResetTime))
            ? new Date(toStrictNumber(item.nextResetTime)).toISOString()
            : null,
          details,
        }
      }
      continue
    }
    if (type !== 'tokens_limit' && type !== 'credit_limit') continue
    const resetMs = toStrictNumber(item.nextResetTime)
    const entry = {
      label: '',
      utilization: zhipuPercent(item),
      remaining: orNull(toStrictNumber(item.remaining)),
      limit: orNull(toStrictNumber(item.usage)),
      resetsAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
    }
    const unit = toStrictNumber(item.unit)
    if (unit === 3 && fiveHour === null) fiveHour = entry
    else if (unit === 6 && weekly === null) weekly = entry
    else unclassified.push(entry)
  }
  unclassified.sort((a, b) => {
    const at = a.resetsAt ? Date.parse(a.resetsAt) : Infinity
    const bt = b.resetsAt ? Date.parse(b.resetsAt) : Infinity
    return at - bt
  })
  for (const entry of unclassified) {
    if (fiveHour === null) fiveHour = entry
    else if (weekly === null) weekly = entry
  }
  requireOk(
    fiveHour !== null || weekly !== null,
    '响应缺少可解析的额度窗口,见到的类型: ' + (seenTypes.join(', ') || '无'),
  )
  const windows = []
  if (fiveHour !== null) windows.push({ ...fiveHour, label: '5小时' })
  if (weekly !== null) windows.push({ ...weekly, label: '7天' })
  if (prompts !== null) windows.push(prompts)
  const level = body && body.data && body.data.level
  return { kind: 'quota', windows, level: typeof level === 'string' ? level : null }
}

// 已用百分比:percentage 优先;缺失时 currentValue/usage 反推;均无效为 null。
function zhipuPercent(item) {
  const percentage = toStrictNumber(item.percentage)
  if (Number.isFinite(percentage)) return percentage
  const current = toStrictNumber(item.currentValue)
  const usage = toStrictNumber(item.usage)
  if (Number.isFinite(current) && Number.isFinite(usage) && usage > 0) {
    return (current / usage) * PERCENT_BASE
  }
  return null
}

function orNull(value) {
  return Number.isFinite(value) ? value : null
}

function parseMiniMax(body) {
  const baseResp = body && body.base_resp
  const statusCode = baseResp ? toStrictNumber(baseResp.status_code) : NaN
  if (baseResp && statusCode !== 0) {
    throw new Error(String(baseResp.status_msg || '接口返回错误'))
  }
  const remains = body && Array.isArray(body.model_remains) ? body.model_remains : []
  const item = remains.find((m) => m && m.model_name === 'general')
  requireOk(item !== undefined, '响应缺少 general 条目')
  const windows = []
  const intervalRemain = toStrictNumber(item.current_interval_remaining_percent)
  const endMs = toStrictNumber(item.end_time)
  if (Number.isFinite(intervalRemain)) {
    windows.push({
      label: '5小时',
      utilization: PERCENT_BASE - intervalRemain,
      resetsAt: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
    })
  }
  if (toStrictNumber(item.current_weekly_status) === 1) {
    const weeklyRemain = toStrictNumber(item.current_weekly_remaining_percent)
    const weeklyEndMs = toStrictNumber(item.weekly_end_time)
    if (Number.isFinite(weeklyRemain)) {
      windows.push({
        label: '7天',
        utilization: PERCENT_BASE - weeklyRemain,
        resetsAt: Number.isFinite(weeklyEndMs) ? new Date(weeklyEndMs).toISOString() : null,
      })
    }
  }
  requireOk(windows.length > 0, '响应缺少用量窗口字段')
  return { kind: 'quota', windows }
}

function parseNewApi(body) {
  if (body && body.success === false) {
    throw new Error(String(body.message || '接口返回错误'))
  }
  if (body && typeof body.message === 'string' && body.message.length > 0 && body.code !== 200) {
    throw new Error(body.message)
  }
  const data = body && body.data
  requireOk(data !== null && typeof data === 'object', '响应缺少 data 字段')
  if (data.unlimited_quota === true) {
    throw new Error('无限额度 token 无 total_available,无法读取剩余')
  }
  const total = toStrictNumber(data.total_granted)
  const used = toStrictNumber(data.total_used)
  const remaining = toStrictNumber(data.total_available)
  const userQuota = toStrictNumber(data.quota)
  const userUsed = toStrictNumber(data.used_quota)
  // /api/user/self 形态:quota 为剩余额度,used_quota 为已用额度,合计还原总额
  if (!Number.isFinite(total) && !Number.isFinite(remaining) && Number.isFinite(userQuota)) {
    return {
      kind: 'balance',
      entries: [
        {
          currency: 'USD',
          total: Number.isFinite(userUsed) ? (userQuota + userUsed) / QUOTA_PER_USD : null,
          used: Number.isFinite(userUsed) ? userUsed / QUOTA_PER_USD : null,
          remaining: userQuota / QUOTA_PER_USD,
        },
      ],
    }
  }
  requireOk(
    Number.isFinite(total) || Number.isFinite(remaining),
    '响应缺少 total_granted/total_available/quota 字段',
  )
  return {
    kind: 'balance',
    entries: [
      {
        currency: 'USD',
        total: Number.isFinite(total) ? total / QUOTA_PER_USD : null,
        used: Number.isFinite(used) ? used / QUOTA_PER_USD : null,
        remaining: Number.isFinite(remaining) ? remaining / QUOTA_PER_USD : null,
      },
    ],
  }
}

function isoTimeOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0) return null
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    ? text
    : text.replace(' ', 'T') + 'Z'
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

// Go 零值、空串与 0/负时间戳都表示没有重置时间;数字时间戳同时兼容秒和毫秒。
function epochTimeOrNull(ms) {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function resetTimeOrNull(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return epochTimeOrNull(value < SECOND_TIMESTAMP_CEILING ? value * 1000 : value)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0 || text.startsWith('0001-')) return null
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const numeric = Number(text)
    if (!Number.isFinite(numeric) || numeric <= 0) return null
    return epochTimeOrNull(numeric < SECOND_TIMESTAMP_CEILING ? numeric * 1000 : numeric)
  }
  return isoTimeOrNull(text)
}

function roundPercent(value) {
  return Number(value.toFixed(PERCENT_DECIMALS))
}

function clampPercent(value) {
  return Math.min(Math.max(value, 0), PERCENT_BASE)
}

function parseOpenCode(body) {
  const usage = body && body.usage
  requireOk(usage !== null && typeof usage === 'object' && !Array.isArray(usage), '响应缺少 usage 字段')
  const windows = []
  for (const [key, label] of [['rolling', '5小时'], ['weekly', '7天'], ['monthly', '月度']]) {
    const item = usage[key]
    if (!item || typeof item !== 'object') continue
    const percent = toStrictNumber(item.percent)
    if (!Number.isFinite(percent)) continue
    windows.push({
      label,
      utilization: roundPercent(percent),
      resetsAt: percent > 0 ? isoTimeOrNull(item.resetsAt) : null,
    })
  }
  requireOk(windows.length > 0, '响应缺少可解析的用量窗口字段')
  return { kind: 'quota', windows }
}

function parseZenMux(body) {
  if (!body || body.success !== true) {
    throw new Error(String((body && body.message) || '接口返回错误'))
  }
  const data = body.data
  requireOk(data !== null && typeof data === 'object' && !Array.isArray(data), '响应缺少 data 字段')
  const windows = []
  for (const [key, label] of [['quota_5_hour', '5小时'], ['quota_7_day', '7天']]) {
    const item = data[key]
    if (!item || typeof item !== 'object') continue
    const percentage = toStrictNumber(item.usage_percentage)
    if (!Number.isFinite(percentage)) continue
    windows.push({
      label,
      utilization: roundPercent(percentage * PERCENT_BASE),
      resetsAt: isoTimeOrNull(item.resets_at),
    })
  }
  requireOk(windows.length > 0, '响应缺少可解析的额度窗口')
  const tier = data.plan && typeof data.plan === 'object' && typeof data.plan.tier === 'string'
    ? data.plan.tier
    : null
  return { kind: 'quota', windows, membership: tier }
}

function parseOllamaCloud(body) {
  const included = body && body.included
  requireOk(included !== null && typeof included === 'object' && !Array.isArray(included), '响应缺少 included 字段')
  const balance = toStrictNumber(included.balance_usd)
  const allowance = toStrictNumber(included.allowance_usd)
  if (Number.isFinite(balance) && Number.isFinite(allowance) && allowance > 0) {
    const used = Math.min(Math.max(allowance - balance, 0), allowance)
    const period = included.period && typeof included.period === 'object' ? included.period : {}
    return {
      kind: 'quota',
      windows: [{
        label: '月度',
        utilization: roundPercent((used / allowance) * PERCENT_BASE),
        resetsAt: isoTimeOrNull(period.until),
      }],
    }
  }
  const windows = []
  for (const [key, label] of [['session', '5小时'], ['weekly', '7天']]) {
    const item = included[key]
    if (!item || typeof item !== 'object') continue
    const remaining = toStrictNumber(item.remaining_percent)
    if (!Number.isFinite(remaining)) continue
    windows.push({
      label,
      utilization: roundPercent(clampPercent(PERCENT_BASE - remaining)),
      resetsAt: isoTimeOrNull(item.resets_at),
    })
  }
  requireOk(windows.length > 0, '当前账号没有可展示的套餐额度')
  return { kind: 'quota', windows }
}

function parseMimo(body) {
  const quota = body && body.quota
  requireOk(quota !== null && typeof quota === 'object' && !Array.isArray(quota), '响应缺少 quota 字段')
  const total = toStrictNumber(quota.total_credits)
  requireOk(Number.isFinite(total) && total > 0, '响应缺少有效的本期额度上限')
  let used = toStrictNumber(quota.used_credits)
  if (!Number.isFinite(used)) {
    const remaining = toStrictNumber(quota.remaining_credits)
    if (Number.isFinite(remaining)) used = total - remaining
  }
  requireOk(Number.isFinite(used), '响应缺少 quota.used_credits/remaining_credits 字段')
  const period = body.period && typeof body.period === 'object' ? body.period : {}
  return {
    kind: 'quota',
    windows: [{
      label: '本期',
      utilization: roundPercent(clampPercent((used / total) * PERCENT_BASE)),
      resetsAt: isoTimeOrNull(period.end_at),
    }],
  }
}

function parseOpenKodo(body) {
  requireOk(body !== null && typeof body === 'object', '响应不是对象')
  const included = toStrictNumber(body.credits_included_micros)
  requireOk(!(Number.isFinite(included) && included <= 0), '当前账号没有可展示的套餐额度')
  const windows = []
  for (const [usedKey, resetKey, label] of [
    ['window_5h_used_pct', 'resets_5h_at', '5小时'],
    ['window_7d_used_pct', 'resets_7d_at', '7天'],
    ['plan_used_pct', 'period_end', '月度'],
  ]) {
    const percent = toStrictNumber(body[usedKey])
    if (!Number.isFinite(percent)) continue
    windows.push({
      label,
      utilization: roundPercent(clampPercent(percent)),
      resetsAt: resetTimeOrNull(body[resetKey]),
    })
  }
  requireOk(windows.length > 0, '响应缺少可解析的额度窗口')
  return { kind: 'quota', windows }
}

function commandCodeWindow(limits, key, label) {
  const window = limits && limits[key]
  if (!window || typeof window !== 'object') return null
  const used = toStrictNumber(window.used)
  const cap = toStrictNumber(window.cap)
  if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0) return null
  return {
    label,
    utilization: roundPercent(clampPercent((used / cap) * PERCENT_BASE)),
    resetsAt: resetTimeOrNull(window.resetAt),
  }
}

function parseCommandCode(creditsResponse, subscriptionResponse, summaryResponse) {
  const creditRoot = creditsResponse && creditsResponse.credits
  requireOk(
    creditRoot !== null && typeof creditRoot === 'object' && !Array.isArray(creditRoot),
    '响应缺少 credits 字段',
  )
  const credits = (key) => {
    const value = toStrictNumber(creditRoot[key])
    return Number.isFinite(value) ? Math.max(value, 0) : 0
  }
  const totalRemaining = credits('monthlyCredits') + credits('purchasedCredits') + credits('freeCredits')
  const spent = summaryResponse && toStrictNumber(summaryResponse.totalCost)
  requireOk(Number.isFinite(spent), '响应缺少 totalCost 字段')
  const totalSpent = Math.max(spent, 0)
  const totalPool = totalSpent + totalRemaining
  const subscription = subscriptionResponse && subscriptionResponse.data
  const limits = creditsResponse.windowLimits || creditRoot.windowLimits
  const windows = []
  if (limits && limits.limited === true) {
    for (const [key, label] of [['fiveHour', '5小时'], ['weekly', '7天']]) {
      const window = commandCodeWindow(limits, key, label)
      if (window !== null) windows.push(window)
    }
  }
  windows.push({
    label: '月度',
    utilization: totalPool > 0
      ? roundPercent(clampPercent((totalSpent / totalPool) * PERCENT_BASE))
      : PERCENT_BASE,
    resetsAt: subscription ? resetTimeOrNull(subscription.currentPeriodEnd) : null,
  })
  return { kind: 'quota', windows }
}

function volcengineCodingLabel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.toLowerCase()
  if (['session', '5h', 'fivehour', 'five_hour', 'rolling_5h'].includes(normalized)) return '5小时'
  if (['weekly', 'week', '7d'].includes(normalized)) return '7天'
  if (['monthly', 'month'].includes(normalized)) return '月度'
  return null
}

function parseVolcengine(body, plan) {
  requireOk(plan === 'agent' || plan === 'coding', '未知的火山方舟套餐类型')
  const result = body && body.Result !== undefined ? body.Result : body
  requireOk(result !== null && typeof result === 'object' && !Array.isArray(result), '响应缺少 Result 字段')
  const windows = []
  if (plan === 'agent') {
    for (const [key, label] of [
      ['AFPFiveHour', '5小时'],
      ['AFPWeekly', '7天'],
      ['AFPMonthly', '月度'],
    ]) {
      const window = result[key]
      if (!window || typeof window !== 'object') continue
      const quota = toStrictNumber(window.Quota)
      if (!Number.isFinite(quota) || quota <= 0) continue
      const used = toStrictNumber(window.Used)
      windows.push({
        label,
        utilization: roundPercent(clampPercent(((Number.isFinite(used) ? used : 0) / quota) * PERCENT_BASE)),
        resetsAt: resetTimeOrNull(window.ResetTime),
      })
    }
  } else {
    const items = [result.QuotaUsage, result.Usages, result.Details].find((value) => Array.isArray(value))
    if (items !== undefined) {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const label = volcengineCodingLabel(
          [item.Level, item.Type, item.Period, item.Label, item.Window].find((value) => typeof value === 'string'),
        )
        if (label === null) continue
        const percent = [item.Percent, item.UsedPercent, item.UsagePercent]
          .map(toStrictNumber)
          .find(Number.isFinite)
        windows.push({
          label,
          utilization: roundPercent(clampPercent(Number.isFinite(percent) ? percent : 0)),
          resetsAt: resetTimeOrNull(item.ResetTime !== undefined ? item.ResetTime : item.ResetTimestamp),
        })
      }
    }
    const order = ['5小时', '7天', '月度']
    windows.sort((left, right) => order.indexOf(left.label) - order.indexOf(right.label))
  }
  requireOk(windows.length > 0, '响应缺少可解析的额度窗口')
  return { kind: 'quota', windows }
}

function extractCustom(data, extract) {
  const remaining = extractByRule(data, extract && extract.remaining)
  requireOk(remaining !== null && Number.isFinite(Number(remaining)), 'extract.remaining 缺失或非数值')
  const num = (value) => {
    // 规则解析失败(extractByRule 回 null)保持 null 语义,与真值 0 可区分
    if (value === null || value === undefined) return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const maxBudget = extract && extract.maxBudget !== undefined ? num(extractByRule(data, extract.maxBudget)) : null
  const spend = extract && extract.spend !== undefined ? num(extractByRule(data, extract.spend)) : null
  const unit = normalizeCurrency(extract && extract.unit)
  // 与 balance 读数联合形态对齐:kind 判别使历史采样 / 通知评估 / 渲染三链路直接生效
  return {
    kind: 'balance',
    entries: [
      {
        currency: unit,
        remaining: Number(remaining),
        total: maxBudget,
        used: spend,
      },
    ],
  }
}

export {
  toStrictNumber,
  getPath,
  extractByRule,
  parseDeepSeek,
  parseOpenRouter,
  parseKimi,
  parseZhipu,
  parseMiniMax,
  parseNewApi,
  parseOpenCode,
  parseZenMux,
  parseOllamaCloud,
  parseMimo,
  parseOpenKodo,
  parseCommandCode,
  parseVolcengine,
  extractCustom,
}
