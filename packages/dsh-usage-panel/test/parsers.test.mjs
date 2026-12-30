// 用量面板解析器测试:BDD 场景 1-16
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  toStrictNumber,
  getPath,
  extractByRule,
  parseDeepSeek,
  parseOpenRouter,
  parseKimi,
  parseZhipu,
  parseMiniMax,
  parseNewApi,
  extractCustom,
} from '../src/parsers.mjs'
import * as parserModule from '../src/parsers.mjs'

const HOUR_MS = 60 * 60 * 1000

test('场景1 DeepSeek 余额:双币种 balance_infos 解析', () => {
  const body = {
    is_available: true,
    balance_infos: [
      { currency: 'CNY', total_balance: '110.00', granted_balance: '2.00', topped_up_balance: '108.00' },
      { currency: 'USD', total_balance: '15.30', granted_balance: '0.00', topped_up_balance: '15.30' },
    ],
  }
  const reading = parseDeepSeek(body)
  assert.equal(reading.kind, 'balance')
  assert.equal(reading.entries.length, 2)
  assert.deepEqual(reading.entries[0], {
    currency: 'CNY', total: 110, used: null, remaining: 110, granted: 2, toppedUp: 108, isAvailable: true,
  })
  assert.deepEqual(reading.entries[1], {
    currency: 'USD', total: 15.3, used: null, remaining: 15.3, granted: 0, toppedUp: 15.3, isAvailable: true,
  })
})

test('场景1b DeepSeek 余额:is_available=false 透传,缺省赠送/充值字段为 null', () => {
  const body = { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] }
  const reading = parseDeepSeek(body)
  assert.equal(reading.entries[0].isAvailable, false)
  assert.equal(reading.entries[0].granted, null)
  assert.equal(reading.entries[0].toppedUp, null)
})

test('场景1c DeepSeek 余额:响应币种顺序变化不影响读数顺序,币种归一为大写', () => {
  const body = {
    is_available: true,
    balance_infos: [
      { currency: 'usd', total_balance: '15.30' },
      { currency: 'CNY', total_balance: '110.00' },
    ],
  }
  const reading = parseDeepSeek(body)
  assert.deepEqual(reading.entries.map((entry) => entry.currency), ['CNY', 'USD'])
  const reversed = parseDeepSeek({ ...body, balance_infos: [...body.balance_infos].reverse() })
  assert.deepEqual(reversed, reading)
})

test('场景2 DeepSeek 错误体:抛出含 message 的错误', () => {
  assert.throws(() => parseDeepSeek({ error: { message: '认证失败', type: 'invalid_request_error' } }), /认证失败/)
  assert.throws(() => parseDeepSeek({}), /balance_infos/)
})

test('场景3 OpenRouter credits:总额/已用/剩余', () => {
  const body = { data: { total_credits: 10, total_usage: 1.58 } }
  const reading = parseOpenRouter(body)
  assert.equal(reading.kind, 'balance')
  assert.deepEqual(reading.entries[0], { currency: 'USD', total: 10, used: 1.58, remaining: 8.42 })
  assert.throws(() => parseOpenRouter({ data: {} }), /total_credits/)
})

test('场景4 Kimi usages:5小时窗口与每周配额', () => {
  const body = {
    limits: [{ detail: { limit: 1500, remaining: 1000, resetTime: '2026-03-01T00:00:00Z' } }],
    usage: { limit: 10000, remaining: 6900, resetTime: '2026-03-02T00:00:00Z' },
    user: { membership: { level: 'LEVEL_3' } },
  }
  const reading = parseKimi(body)
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.windows.length, 2)
  assert.equal(reading.windows[0].label, '5小时')
  assert.equal(reading.windows[0].limit, 1500)
  assert.equal(reading.windows[0].remaining, 1000)
  assert.equal(reading.windows[0].used, 500)
  assert.ok(Math.abs(reading.windows[0].utilization - (500 / 1500) * 100) < 1e-9)
  assert.equal(reading.windows[1].label, '7天')
  assert.equal(reading.membership, 'LEVEL_3')
  assert.throws(() => parseKimi({ limits: [] }), /usage|limits/)
})

test('场景5 智谱 quota:unit 3/6 分窗 + 未分类回填 + 失败体', () => {
  const base = 1740000000000
  const body = {
    success: true,
    data: {
      limits: [
        { type: 'TOKENS_LIMIT', unit: 6, percentage: 30, nextResetTime: base + 24 * HOUR_MS },
        { type: 'TOKENS_LIMIT', unit: 3, percentage: 12.5, nextResetTime: base + 2 * HOUR_MS },
      ],
    },
  }
  const reading = parseZhipu(body)
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.windows[0].label, '5小时')
  assert.equal(reading.windows[0].utilization, 12.5)
  assert.equal(reading.windows[1].label, '7天')
  assert.equal(reading.windows[1].utilization, 30)

  const heuristic = parseZhipu({
    success: true,
    data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 5, nextResetTime: base }] },
  })
  assert.equal(heuristic.windows.length, 1)
  assert.equal(heuristic.windows[0].label, '5小时')

  assert.throws(() => parseZhipu({ success: false, msg: '额度查询失败' }), /额度查询失败/)
  assert.throws(() => parseZhipu({ success: true, data: { limits: [] } }), /额度窗口/)
})

test('场景5b 智谱 Lite:CREDIT_LIMIT 窗口与 currentValue/usage 反推', () => {
  const base = 1740000000000
  const reading = parseZhipu({
    success: true,
    data: {
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, percentage: 8.4, nextResetTime: base + 2 * HOUR_MS },
        { type: 'CREDIT_LIMIT', unit: 6, percentage: 21, nextResetTime: base + 24 * HOUR_MS },
      ],
      level: 'pro',
    },
  })
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.windows.length, 2)
  assert.equal(reading.windows[0].label, '5小时')
  assert.equal(reading.windows[0].utilization, 8.4)
  assert.equal(reading.windows[1].label, '7天')
  assert.equal(reading.level, 'pro')

  const inferred = parseZhipu({
    success: true,
    data: {
      limits: [{ type: 'CREDIT_LIMIT', unit: 3, currentValue: 25, usage: 500, nextResetTime: base }],
    },
  })
  assert.equal(inferred.windows.length, 1)
  assert.equal(inferred.windows[0].utilization, 5)
})

test('场景5c 智谱 Max:TOKENS_LIMIT 加 TIME_LIMIT 提示数窗口', () => {
  const base = 1740000000000
  const reading = parseZhipu({
    success: true,
    data: {
      limits: [
        { type: 'TOKENS_LIMIT', unit: 3, percentage: 3, nextResetTime: base + 2 * HOUR_MS },
        { type: 'TOKENS_LIMIT', unit: 6, percentage: 81, nextResetTime: base + 5 * 24 * HOUR_MS },
        { type: 'TIME_LIMIT', unit: 5, percentage: 1, currentValue: 8, usage: 4000, remaining: 3992, nextResetTime: base + 3 * HOUR_MS,
          usageDetails: [
            { modelCode: 'search-prime', usage: 4 },
            { modelCode: 'web-reader', usage: 4 },
            { modelCode: 'zread', usage: 0 },
          ] },
      ],
      level: 'max',
    },
  })
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.windows.length, 3)
  assert.equal(reading.windows[0].label, '5小时')
  assert.equal(reading.windows[1].label, '7天')
  assert.equal(reading.windows[2].label, '工具用量')
  assert.equal(reading.windows[2].utilization, 1)
  assert.equal(reading.windows[2].remaining, 3992)
  assert.equal(reading.windows[2].limit, 4000)
  assert.equal(Date.parse(reading.windows[2].resetsAt), base + 3 * HOUR_MS)
  assert.deepEqual(reading.windows[2].details, [
    { model: 'search-prime', usage: 4 },
    { model: 'web-reader', usage: 4 },
    { model: 'zread', usage: 0 },
  ])
  assert.equal(reading.level, 'max')
})

test('场景5d 智谱真实响应:CREDIT_LIMIT 原样结构', () => {
  const reading = parseZhipu({
    code: 200,
    msg: '操作成功',
    success: true,
    data: {
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 12000, currentValue: 0, remaining: 12000, percentage: 0 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 60000, currentValue: 59881, remaining: 118, percentage: 99, nextResetTime: 1788507277997 },
      ],
      level: 'pro',
    },
  })
  assert.equal(reading.windows.length, 2)
  assert.equal(reading.windows[0].utilization, 0)
  assert.equal(reading.windows[0].remaining, 12000)
  assert.equal(reading.windows[0].limit, 12000)
  assert.equal(reading.windows[1].utilization, 99)
  assert.equal(reading.windows[1].remaining, 118)
  assert.equal(reading.windows[1].resetsAt, new Date(1788507277997).toISOString())
})

test('场景5c 智谱:仅 TIME_LIMIT 等无关类型时报出见到的类型', () => {
  assert.throws(
    () => parseZhipu({ success: true, data: { limits: [{ type: 'TIME_LIMIT', percentage: 1 }] } }),
    /TIME_LIMIT/,
  )
})

test('场景6 MiniMax remains:剩余百分比反推已用,周窗口按状态开关', () => {
  const body = {
    base_resp: { status_code: 0 },
    model_remains: [{
      model_name: 'general',
      current_interval_remaining_percent: 88,
      end_time: 1740000000000,
      current_weekly_status: 1,
      current_weekly_remaining_percent: 70,
      weekly_end_time: 1740600000000,
    }],
  }
  const reading = parseMiniMax(body)
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.windows.length, 2)
  assert.equal(reading.windows[0].utilization, 12)
  assert.equal(reading.windows[1].utilization, 30)

  const noWeekly = parseMiniMax({
    base_resp: { status_code: 0 },
    model_remains: [{ model_name: 'general', current_interval_remaining_percent: 50 }],
  })
  assert.equal(noWeekly.windows.length, 1)

  assert.throws(
    () => parseMiniMax({ base_resp: { status_code: 1001, status_msg: 'key 无效' } }),
    /key 无效/,
  )
  assert.throws(
    () => parseMiniMax({ base_resp: { status_code: 0 }, model_remains: [] }),
    /general/,
  )
})

test('场景7 NewApi token:quota 换算 USD,无限额度报错', () => {
  const QUOTA_PER_USD = 500000
  const body = {
    code: 200,
    data: { total_granted: 5 * QUOTA_PER_USD, total_used: QUOTA_PER_USD, total_available: 4 * QUOTA_PER_USD, unlimited_quota: false },
  }
  const reading = parseNewApi(body)
  assert.equal(reading.kind, 'balance')
  assert.deepEqual(reading.entries[0], { currency: 'USD', total: 5, used: 1, remaining: 4 })

  assert.throws(
    () => parseNewApi({ code: 200, data: { unlimited_quota: true } }),
    /无限额度/,
  )
  assert.throws(() => parseNewApi({ code: 401, message: '无权进行此操作,未登录' }), /无权/)

  // /api/user/self 形态:success 信封、quota/used_quota 为额度的剩余与已用
  const self = parseNewApi({
    success: true,
    message: '',
    data: { quota: 4 * QUOTA_PER_USD, used_quota: QUOTA_PER_USD },
  })
  assert.deepEqual(self.entries[0], { currency: 'USD', total: 5, used: 1, remaining: 4 })

  const selfWithoutUsed = parseNewApi({ success: true, message: '', data: { quota: 4 * QUOTA_PER_USD } })
  assert.deepEqual(selfWithoutUsed.entries[0], { currency: 'USD', total: null, used: null, remaining: 4 })

  assert.throws(
    () => parseNewApi({ success: false, message: 'Invalid token' }),
    /Invalid token/,
  )
})

test('场景8 custom extract:点路径/add/subtract/divide/常量', () => {
  const data = { info: { max_budget: 100, spend: 40 }, a: 1, b: 2 }
  assert.equal(extractByRule(data, 'info.max_budget'), 100)
  assert.equal(extractByRule(data, { op: 'subtract', paths: ['info.max_budget', 'info.spend'] }), 60)
  assert.equal(extractByRule(data, { op: 'add', paths: ['a', 'b'] }), 3)
  assert.equal(extractByRule(data, { op: 'divide', path: 'info.max_budget', by: 4 }), 25)
  assert.equal(extractByRule(data, 42), 42)
  assert.equal(extractByRule(data, 'info.missing'), null)
  assert.equal(extractByRule(data, { op: 'subtract', paths: ['info.max_budget', 'info.missing'] }), null)

  const reading = extractCustom(data, {
    remaining: { op: 'subtract', paths: ['info.max_budget', 'info.spend'] },
    maxBudget: 'info.max_budget',
    spend: 'info.spend',
    unit: 'CNY',
  })
  // kind+entries 形态与 balance 读数联合对齐:历史采样/通知评估/渲染三链路按 kind 判别
  assert.deepEqual(reading, {
    kind: 'balance',
    entries: [{ currency: 'CNY', remaining: 60, total: 100, used: 40 }],
  })
  assert.throws(() => extractCustom(data, { remaining: 'info.missing' }), /remaining/)
})

test('场景8b getPath 原型链逃逸被拒绝', () => {
  assert.equal(getPath({}, '__proto__'), undefined)
  assert.equal(getPath({ a: 1 }, 'constructor'), undefined)
})

test('场景9 严格数值:非数值一律 NaN', () => {
  assert.ok(Number.isNaN(toStrictNumber('1,234')))
  assert.ok(Number.isNaN(toStrictNumber('')))
  assert.ok(Number.isNaN(toStrictNumber(null)))
  assert.ok(Number.isNaN(toStrictNumber(false)))
  assert.ok(Number.isNaN(toStrictNumber('$12')))
  assert.equal(toStrictNumber('12.5'), 12.5)
  assert.equal(toStrictNumber(' 7 '), 7)
  assert.equal(toStrictNumber(0), 0)
})

test('场景10 OpenCode Go usage:三窗口百分比,零值不展示占位重置时间', () => {
  const reading = parserModule.parseOpenCode({
    usage: {
      rolling: { status: 'ok', percent: 35, resetsAt: '2026-12-24T22:00:00.000Z' },
      weekly: { status: 'ok', percent: 70.5, resetsAt: '2026-12-30T00:00:00.000Z' },
      monthly: { status: 'rate-limited', percent: 100, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
  })
  assert.deepEqual(reading, {
    kind: 'quota',
    windows: [
      { label: '5小时', utilization: 35, resetsAt: '2026-12-24T22:00:00.000Z' },
      { label: '7天', utilization: 70.5, resetsAt: '2026-12-30T00:00:00.000Z' },
      { label: '月度', utilization: 100, resetsAt: '2027-01-01T00:00:00.000Z' },
    ],
  })

  const zero = parserModule.parseOpenCode({
    usage: {
      rolling: { percent: 0, resetsAt: '2026-12-24T22:00:00.000Z' },
      weekly: { percent: 12 },
    },
  })
  assert.equal(zero.windows.length, 2)
  assert.equal(zero.windows[0].resetsAt, null)
  assert.equal(zero.windows[1].resetsAt, null)
  const partial = parserModule.parseOpenCode({
    usage: { rolling: { percent: '非法' }, weekly: { percent: 12 } },
  })
  assert.deepEqual(partial.windows.map((window) => window.label), ['7天'])
  assert.throws(() => parserModule.parseOpenCode({}), /usage/)
  assert.throws(() => parserModule.parseOpenCode({ usage: { rolling: { percent: '非法' } } }), /用量窗口/)
})

test('场景11 ZenMux subscription detail:0-1 百分比换算,保留套餐档位', () => {
  const reading = parserModule.parseZenMux({
    success: true,
    data: {
      plan: { tier: 'pro' },
      account_status: 'healthy',
      quota_5_hour: { usage_percentage: 0.35, resets_at: '2026-12-24T22:00:00.000Z' },
      quota_7_day: { usage_percentage: 0.8, resets_at: null },
    },
  })
  assert.equal(reading.kind, 'quota')
  assert.equal(reading.membership, 'pro')
  assert.equal(reading.windows.length, 2)
  assert.ok(Math.abs(reading.windows[0].utilization - 35) < 1e-9)
  assert.ok(Math.abs(reading.windows[1].utilization - 80) < 1e-9)
  assert.equal(reading.windows[0].resetsAt, '2026-12-24T22:00:00.000Z')
  assert.equal(reading.windows[1].resetsAt, null)

  const partial = parserModule.parseZenMux({
    success: true,
    data: { quota_5_hour: { usage_percentage: 0.25, resets_at: null } },
  })
  assert.equal(partial.membership, null)
  assert.equal(partial.windows.length, 1)
  assert.equal(partial.windows[0].label, '5小时')
  assert.throws(() => parserModule.parseZenMux({ success: false, message: '套餐已过期' }), /套餐已过期/)
  assert.throws(() => parserModule.parseZenMux({ success: true, data: {} }), /额度窗口/)
  assert.throws(() => parserModule.parseZenMux({ success: true }), /data/)
})

test('场景12 Ollama Cloud balance:现代额度折算,兼容旧双窗口', () => {
  const modern = parserModule.parseOllamaCloud({
    included: {
      balance_usd: 4,
      allowance_usd: 10,
      period: { from: '2026-12-01T00:00:00.000Z', until: '2027-01-01T00:00:00.000Z' },
    },
  })
  assert.deepEqual(modern, {
    kind: 'quota',
    windows: [{ label: '月度', utilization: 60, resetsAt: '2027-01-01T00:00:00.000Z' }],
  })
  const large = parserModule.parseOllamaCloud({
    included: { balance_usd: 0, allowance_usd: 200 },
  })
  assert.equal(large.windows[0].utilization, 100)
  const fallback = parserModule.parseOllamaCloud({
    included: { allowance_usd: 10, session: { remaining_percent: 90 } },
  })
  assert.equal(fallback.windows.length, 1)
  assert.equal(fallback.windows[0].label, '5小时')
  assert.equal(fallback.windows[0].utilization, 10)

  const legacy = parserModule.parseOllamaCloud({
    included: {
      session: { remaining_percent: 75, resets_at: '2026-12-24T22:00:00.000Z' },
      weekly: { remaining_percent: 50, resets_at: '2026-12-30T00:00:00.000Z' },
    },
  })
  assert.deepEqual(legacy, {
    kind: 'quota',
    windows: [
      { label: '5小时', utilization: 25, resetsAt: '2026-12-24T22:00:00.000Z' },
      { label: '7天', utilization: 50, resetsAt: '2026-12-30T00:00:00.000Z' },
    ],
  })
  assert.throws(() => parserModule.parseOllamaCloud({}), /included/)
  assert.throws(() => parserModule.parseOllamaCloud({ included: { allowance_usd: 0 } }), /套餐额度/)
})

test('场景13 小米 MiMo Token Plan:本期额度与 UTC 时间', () => {
  const reading = parserModule.parseMimo({
    quota: { total_credits: '1000', used_credits: '250', remaining_credits: '750' },
    period: { start_at: '2026-12-01 00:00:00', end_at: '2027-01-01 00:00:00' },
  })
  assert.deepEqual(reading, {
    kind: 'quota',
    windows: [{ label: '本期', utilization: 25, resetsAt: '2027-01-01T00:00:00.000Z' }],
  })

  const fromRemaining = parserModule.parseMimo({
    quota: { total_credits: 1000, remaining_credits: 800 },
  })
  assert.equal(fromRemaining.windows[0].utilization, 20)
  assert.equal(fromRemaining.windows[0].resetsAt, null)
  const overUsed = parserModule.parseMimo({
    quota: { total_credits: 100, used_credits: 150 },
  })
  assert.equal(overUsed.windows[0].utilization, 100)
  assert.throws(() => parserModule.parseMimo({ quota: { total_credits: 0 } }), /额度/)
  assert.throws(() => parserModule.parseMimo({}), /quota/)
  assert.throws(() => parserModule.parseMimo({ quota: { total_credits: 1000 } }), /used_credits|remaining_credits/)
})

test('场景14 OpenKodo:套餐三窗口百分比与 Go 零值重置时间', () => {
  const reading = parserModule.parseOpenKodo({
    api_version: 1,
    plan: 'Pro',
    credits_remaining_micros: 201731189,
    credits_included_micros: 250000000,
    plan_used_pct: 19.3,
    window_5h_used_pct: 94.4,
    window_7d_used_pct: 38.6,
    resets_5h_at: '2026-11-30T16:11:44Z',
    resets_7d_at: '0001-01-01T00:00:00Z',
    period_end: '2026-12-30T10:02:22Z',
  })
  assert.deepEqual(reading, {
    kind: 'quota',
    windows: [
      { label: '5小时', utilization: 94.4, resetsAt: '2026-11-30T16:11:44.000Z' },
      { label: '7天', utilization: 38.6, resetsAt: null },
      { label: '月度', utilization: 19.3, resetsAt: '2026-12-30T10:02:22.000Z' },
    ],
  })

  assert.throws(
    () => parserModule.parseOpenKodo({ plan: 'No plan', credits_included_micros: 0, plan_used_pct: 0 }),
    /套餐额度/,
  )
  assert.throws(() => parserModule.parseOpenKodo({ plan: 'Go' }), /额度窗口/)
})

test('场景15 Command Code:credits 总额与周期消费推导月度占比', () => {
  const credits = {
    credits: {
      planId: 'provider',
      monthlyCredits: 12.5,
      purchasedCredits: 3,
      freeCredits: 0.5,
      windowLimits: {
        limited: true,
        fiveHour: { used: 4, cap: 14, resetAt: '2026-09-12T18:00:00.000Z' },
        weekly: { used: 12, cap: 40, resetAt: '2026-09-16T00:00:00.000Z' },
      },
    },
  }
  const subscription = {
    data: {
      planId: 'goat',
      currentPeriodStart: '2027-01-31T00:00:00.000Z',
      currentPeriodEnd: '2027-02-28T00:00:00.000Z',
    },
  }
  const reading = parserModule.parseCommandCode(credits, subscription, { totalCost: 7 })
  assert.equal(reading.kind, 'quota')
  assert.deepEqual(reading.windows.map((win) => [win.label, win.utilization]), [
    ['5小时', 28.5714],
    ['7天', 30],
    ['月度', 30.4348],
  ])
  assert.deepEqual(reading.windows.map((win) => win.resetsAt), [
    '2026-09-12T18:00:00.000Z',
    '2026-09-16T00:00:00.000Z',
    '2027-02-28T00:00:00.000Z',
  ])

  const payAsYouGo = parserModule.parseCommandCode(
    {
      credits: { monthlyCredits: 0, purchasedCredits: 18.25, freeCredits: 0, windowLimits: { limited: false } },
    },
    null,
    { totalCost: 0 },
  )
  assert.deepEqual(payAsYouGo.windows, [{ label: '月度', utilization: 0, resetsAt: null }])

  const expired = parserModule.parseCommandCode(
    {
      credits: { monthlyCredits: 0, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: { limited: false, fiveHour: null, weekly: null },
    },
    { success: true, data: null },
    { totalCost: 0 },
  )
  assert.deepEqual(expired.windows, [{ label: '月度', utilization: 100, resetsAt: null }])

  assert.throws(() => parserModule.parseCommandCode({}, null, { totalCost: 0 }), /credits/)
  assert.throws(() => parserModule.parseCommandCode({ credits: {} }, null, {}), /totalCost/)
})

test('场景16 火山方舟:Agent/Coding Plan 窗口解析与未知窗口跳过', () => {
  const agent = parserModule.parseVolcengine({
    Result: {
      PlanType: 'Large',
      AFPFiveHour: { Quota: 50, Used: 12.5, SubscribeTime: 1778788800000, ResetTime: 1778806800000 },
      AFPDaily: { Quota: 100, Used: 22.5 },
      AFPWeekly: { Quota: 500, Used: 150, ResetTime: 1779062400000 },
      AFPMonthly: { Quota: 2000, Used: 850.5, ResetTime: 1780531200000 },
    },
  }, 'agent')
  assert.equal(agent.kind, 'quota')
  assert.deepEqual(agent.windows.map((win) => [win.label, win.utilization]), [
    ['5小时', 25],
    ['7天', 30],
    ['月度', 42.525],
  ])
  assert.deepEqual(agent.windows.map((win) => win.resetsAt), [
    '2026-05-15T01:00:00.000Z',
    '2026-05-18T00:00:00.000Z',
    '2026-06-04T00:00:00.000Z',
  ])

  assert.throws(
    () => parserModule.parseVolcengine({ Result: { AFPFiveHour: { Quota: 0, Used: 0 } } }, 'agent'),
    /额度窗口/,
  )

  const coding = parserModule.parseVolcengine({
    Result: {
      Status: 'Running',
      QuotaUsage: [
        { Level: 'session', Percent: 0, ResetTimestamp: -1 },
        { Level: 'weekly', Percent: 1.672568, ResetTimestamp: 1782057600 },
        { Level: 'monthly', Percent: 0.836284, ResetTimestamp: 1784303999 },
      ],
    },
  }, 'coding')
  assert.deepEqual(coding.windows.map((win) => [win.label, win.utilization]), [
    ['5小时', 0],
    ['7天', 1.6726],
    ['月度', 0.8363],
  ])
  assert.deepEqual(coding.windows.map((win) => win.resetsAt), [
    null,
    '2026-06-21T16:00:00.000Z',
    '2026-07-17T15:59:59.000Z',
  ])

  const partial = parserModule.parseVolcengine({
    Result: {
      QuotaUsage: [
        { Level: 'daily', Percent: 9 },
        { Level: 'weekly', Percent: 20, ResetTimestamp: Number.MAX_SAFE_INTEGER },
      ],
    },
  }, 'coding')
  assert.deepEqual(partial.windows, [{ label: '7天', utilization: 20, resetsAt: null }])

  const fallback = parserModule.parseVolcengine({
    Result: {
      QuotaUsage: {},
      Usages: [{ Level: 'session', Percent: 10, ResetTimestamp: 0 }],
    },
  }, 'coding')
  assert.deepEqual(fallback.windows, [{ label: '5小时', utilization: 10, resetsAt: null }])
  assert.throws(() => parserModule.parseVolcengine({ Result: {} }, 'coding'), /额度窗口/)
})
