import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_SLOTS,
  daysInRange,
  hourKeysInRange,
  minuteKeysInRange,
  aggregateRange,
  attachCosts,
} from '../src/query.js'
import { syntheticWorkspaceId } from '../src/workspace-id.js'

const makeRow = (overrides = {}) => ({
  bucket: '2020-01-01',
  provider: 'default',
  model: 'deepseek-chat',
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 0,
  turns: 0,
  lastSeen: 0,
  ...overrides,
})

test('平均 RPM：时钟回拨的同名分钟桶合并两次经过时间，单独选择和第二次未完也正确', () => {
  const prior = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    const from = '2026-11-01T01:00', to = '2026-11-01T01:50'
    const rows = minuteKeysInRange(from, to).map(bucket => makeRow({ bucket, requests: 20 }))
    const full = aggregateRange(rows, 'M', from, to, [], undefined, { nowMs: Date.parse('2026-11-01T07:00Z') })
    assert.deepEqual(full.daily.map(slot => slot.avgRpm), [1, 1, 1, 1, 1, 1])
    const partial = aggregateRange([makeRow({ bucket: from, requests: 15 })], 'M', from, from, [], undefined, { nowMs: Date.parse('2026-11-01T06:05Z') })
    assert.equal(partial.daily[0].avgRpm, 1)
  } finally {
    if (prior === undefined) delete process.env.TZ
    else process.env.TZ = prior
  }
})

for (const [tz, g, bucket, minutes] of [
  ['America/Santiago', 'D', '2026-09-06', 23 * 60],
  ['Australia/Lord_Howe', 'H', '2026-10-04T02', 30],
  ['Pacific/Chatham', 'H', '2026-09-27T03', 15],
  ['Pacific/Chatham', 'M', '2026-04-05T02:40', 15],
  ['Pacific/Chatham', 'M', '2026-04-05T03:40', 15],
  ['Pacific/Chatham', 'M', '2026-09-27T02:40', 5],
  ['Pacific/Chatham', 'M', '2026-09-27T03:40', 5],
]) {
  test(`平均 RPM：${tz} 的 ${bucket} 实际经过 ${minutes} 分钟`, () => {
    const prior = process.env.TZ
    process.env.TZ = tz
    try {
      const rows = [makeRow({ bucket, requests: minutes })]
      const result = aggregateRange(rows, g, bucket, bucket, [], undefined, { nowMs: Date.parse('2027-01-01T00:00Z') })
      assert.deepEqual(result.daily.map(slot => slot.avgRpm), [1])
      assert.equal('avgRpm' in result, false)
    } finally {
      if (prior === undefined) delete process.env.TZ
      else process.env.TZ = prior
    }
  })
}

test('daysInRange 单日闭区间返回单槽', () => {
  assert.deepEqual(daysInRange('2020-01-01', '2020-01-01'), ['2020-01-01'])
})

test('daysInRange 跨月含闰日连续枚举', () => {
  assert.deepEqual(daysInRange('2020-02-27', '2020-03-01'), [
    '2020-02-27',
    '2020-02-28',
    '2020-02-29',
    '2020-03-01',
  ])
})

test('daysInRange 倒序边界返回空数组', () => {
  assert.deepEqual(daysInRange('2020-01-02', '2020-01-01'), [])
})

test('daysInRange 非法格式或不存在日期返回空数组', () => {
  assert.deepEqual(daysInRange('2020-1-1', '2020-01-02'), [])
  assert.deepEqual(daysInRange('2020-01-01', '2020-02-30'), [])
  assert.deepEqual(daysInRange('2020-01-01T00', '2020-01-02'), [])
})

test('hourKeysInRange 跨日闭区间连续枚举', () => {
  assert.deepEqual(hourKeysInRange('2020-01-01T22', '2020-01-02T02'), [
    '2020-01-01T22',
    '2020-01-01T23',
    '2020-01-02T00',
    '2020-01-02T01',
    '2020-01-02T02',
  ])
})

test('hourKeysInRange 倒序或非法格式返回空数组', () => {
  assert.deepEqual(hourKeysInRange('2020-01-02T00', '2020-01-01T23'), [])
  assert.deepEqual(hourKeysInRange('2020-01-01', '2020-01-02'), [])
  assert.deepEqual(hourKeysInRange('2020-01-01T25', '2020-01-02T00'), [])
})

test('minuteKeysInRange 按 10 分钟步长跨时枚举', () => {
  assert.deepEqual(minuteKeysInRange('2020-01-01T23:50', '2020-01-02T00:10'), [
    '2020-01-01T23:50',
    '2020-01-02T00:00',
    '2020-01-02T00:10',
  ])
})

test('minuteKeysInRange from 未对齐桶边界返回空数组', () => {
  assert.deepEqual(minuteKeysInRange('2020-01-01T23:58', '2020-01-02T00:10'), [])
  assert.deepEqual(minuteKeysInRange('2020-01-01T00:01', '2020-01-01T00:31'), [])
})

test('minuteKeysInRange 倒序或格式不匹配返回空数组', () => {
  assert.deepEqual(minuteKeysInRange('2020-01-01T00:10', '2020-01-01T00:00'), [])
  assert.deepEqual(minuteKeysInRange('2020-01-01T00', '2020-01-01T00:20'), [])
})

test('MAX_SLOTS 为文档定值', () => {
  assert.equal(MAX_SLOTS, 2000)
})

test('D 粒度聚合总量排序与占比正确', () => {
  const rows = [
    makeRow({
      model: 'deepseek/deepseek-chat',
      provider: 'deepseek',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 200,
      requests: 1,
    }),
    makeRow({
      model: 'deepseek-chat',
      provider: 'default',
      inputTokens: 10,
      outputTokens: 20,
      cacheWriteTokens: 30,
      requests: 2,
      turns: 1,
    }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.from, '2020-01-01')
  assert.equal(out.to, '2020-01-01')
  assert.equal(out.tokens, 100 + 50 + 200 + 10 + 20 + 30)
  assert.equal(out.requests, 3)
  assert.equal(out.turns, 1)
  assert.equal(out.cacheHit, 200)
  assert.equal(out.cacheMiss, 100 + 10 + 30)
  assert.equal(out.activeDays, 1)
  assert.equal(out.topModel, 'deepseek/deepseek-chat')
  assert.equal(out.topProvider, 'deepseek')
  assert.deepEqual(out.models, [
    {
      model: 'deepseek/deepseek-chat',
      provider: 'deepseek',
      tokens: 350,
      percent: (350 / 410) * 100,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    },
    {
      model: 'deepseek-chat',
      provider: 'default',
      tokens: 60,
      percent: (60 / 410) * 100,
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 30,
    },
  ])
  assert.deepEqual(out.providers, [
    { provider: 'deepseek', tokens: 350, percent: (350 / 410) * 100 },
    { provider: 'default', tokens: 60, percent: (60 / 410) * 100 },
  ])
  assert.deepEqual(out.daily, [
    {
      day: '2020-01-01',
      total: 410,
      byModel: { 'deepseek/deepseek-chat': 350, 'deepseek-chat': 60 },
      byProvider: { deepseek: 350, default: 60 },
      requests: 3,
      avgRpm: 3 / (24 * 60),
      turns: 1,
      cacheHit: 200,
      cacheMiss: 140,
    },
  ])
  assert.equal('truncated' in out, false)
})

test('D 聚合附带工作区用量与模型拆分', () => {
  const rows = [
    makeRow({ workspaceId: 'ws-a', model: 'm1', inputTokens: 100, requests: 2, turns: 1, bucket: '2020-01-01' }),
    makeRow({ workspaceId: 'ws-a', model: 'm2', outputTokens: 50, requests: 1, bucket: '2020-01-02' }),
    makeRow({ workspaceId: 'ws-b', model: 'm1', inputTokens: 10, requests: 1, bucket: '2020-01-01' }),
    makeRow({ workspaceId: 'ws-b', model: '(turns)', turns: 2, requests: 0, bucket: '2020-01-01' }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  assert.deepEqual(out.byWorkspace, [
    {
      workspaceId: 'ws-a',
      tokens: 150,
      requests: 3,
      turns: 1,
      activeDays: 2,
      models: [
        { model: 'm1', tokens: 100, requests: 2, turns: 1, activeDays: 1 },
        { model: 'm2', tokens: 50, requests: 1, turns: 0, activeDays: 1 },
      ],
    },
    {
      workspaceId: 'ws-b',
      tokens: 10,
      requests: 1,
      turns: 2,
      activeDays: 1,
      models: [{ model: 'm1', tokens: 10, requests: 1, turns: 0, activeDays: 1 }],
    },
  ])
})

test('合成目录只有主会话数大于 3 才单独成组,否则并回未知', () => {
  const id = syntheticWorkspaceId('/work/repo')
  const rows = [makeRow({ workspaceId: id, model: 'm1', inputTokens: 10, requests: 1 })]
  const sessions = (count) => [{ workspaceId: id, sessions: Array.from({ length: count }, (_, i) => `s${i}`) }]
  const enough = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01', sessions(4))
  assert.deepEqual(enough.byWorkspace.map((item) => [item.workspaceId, item.tokens]), [[id, 10]])
  const tooFew = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01', sessions(3))
  assert.deepEqual(tooFew.byWorkspace.map((item) => [item.workspaceId, item.tokens]), [['(workspace-unknown)', 10]])
})

test('工作区聚合把缺失/空归属归一为未知,并保留 turn-only 工作区', () => {
  const rows = [
    makeRow({ model: 'm1', inputTokens: 5, requests: 1 }),
    makeRow({ workspaceId: '', model: 'm1', inputTokens: 5, requests: 1 }),
    makeRow({ workspaceId: 'ws-turn', model: '(turns)', turns: 2 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.deepEqual(out.byWorkspace, [
    {
      workspaceId: '(workspace-unknown)',
      tokens: 10,
      requests: 2,
      turns: 0,
      activeDays: 1,
      models: [{ model: 'm1', tokens: 10, requests: 2, turns: 0, activeDays: 1 }],
    },
    {
      workspaceId: 'ws-turn',
      tokens: 0,
      requests: 0,
      turns: 2,
      activeDays: 0,
      models: [],
    },
  ])
})

test('H 粒度零值槽全枚举含无数据槽', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', provider: 'p1', inputTokens: 5, outputTokens: 5 }),
  ]
  const out = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T02')
  assert.deepEqual(out.daily.map((slot) => slot.day), [
    '2020-01-01T00',
    '2020-01-01T01',
    '2020-01-01T02',
  ])
  assert.deepEqual(out.daily[0], {
    day: '2020-01-01T00',
    total: 0,
    byModel: {},
    byProvider: {},
    requests: 0,
    avgRpm: 0,
    turns: 0,
    cacheHit: 0,
    cacheMiss: 0,
  })
  assert.equal(out.daily[1].total, 10)
  assert.deepEqual(out.daily[1].byModel, { m1: 10 })
  assert.deepEqual(out.daily[1].byProvider, { p1: 10 })
  assert.equal(out.activeDays, 1)
})

test('H/M 粒度活跃天数为有用量自然日数,同日多桶计 1', () => {
  const hourRows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', provider: 'p1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T05', model: 'm1', provider: 'p1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-02T01', model: 'm1', provider: 'p1', inputTokens: 5 }),
  ]
  const hourOut = aggregateRange(hourRows, 'H', '2020-01-01T00', '2020-01-02T23')
  assert.equal(hourOut.activeDays, 2)
  const minuteRows = [
    makeRow({ bucket: '2020-01-01T00:00', model: 'm1', provider: 'p1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T00:10', model: 'm1', provider: 'p1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T00:20', model: 'm1', provider: 'p1', inputTokens: 5 }),
  ]
  const minuteOut = aggregateRange(minuteRows, 'M', '2020-01-01T00:00', '2020-01-01T23:50')
  assert.equal(minuteOut.activeDays, 1)
})

test('M 粒度纯计数行不计入模型与活跃桶,未对齐残行跳过', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T00:00', model: '(turns)', provider: 'default', turns: 1 }),
    makeRow({ bucket: '2020-01-01T00:00', model: 'm1', provider: 'p1', requests: 2 }),
    makeRow({ bucket: '2020-01-01T00:07', model: 'm1', provider: 'p1', inputTokens: 9 }),
  ]
  const out = aggregateRange(rows, 'M', '2020-01-01T00:00', '2020-01-01T00:00')
  assert.equal(out.tokens, 0)
  assert.equal(out.requests, 2)
  assert.equal(out.turns, 1)
  assert.equal(out.activeDays, 0)
  assert.deepEqual(out.models, [])
  assert.deepEqual(out.providers, [])
  assert.deepEqual(out.daily, [
    {
      day: '2020-01-01T00:00',
      total: 0,
      byModel: {},
      byProvider: {},
      requests: 2,
      avgRpm: 0.2,
      turns: 1,
      cacheHit: 0,
      cacheMiss: 0,
    },
  ])
  assert.equal(out.tokens, 0)
})

test('空 rows 时 top 值为空串且 daily 全零槽', () => {
  const out = aggregateRange([], 'D', '2020-01-01', '2020-01-03')
  assert.equal(out.topModel, '')
  assert.equal(out.topProvider, '')
  assert.equal(out.activeDays, 0)
  assert.equal(out.tokens, 0)
  assert.deepEqual(out.daily.map((slot) => slot.day), ['2020-01-01', '2020-01-02', '2020-01-03'])
  assert.deepEqual(out.models, [])
  assert.deepEqual(out.providers, [])
  assert.equal('truncated' in out, false)
})

test('D 粒度跨月边界 daily 序列完整', () => {
  const rows = [makeRow({ bucket: '2020-02-01', inputTokens: 1, outputTokens: 1 })]
  const out = aggregateRange(rows, 'D', '2020-01-30', '2020-02-02')
  assert.deepEqual(out.daily.map((slot) => slot.day), [
    '2020-01-30',
    '2020-01-31',
    '2020-02-01',
    '2020-02-02',
  ])
  assert.equal(out.daily[2].total, 2)
  assert.equal(out.daily[0].total, 0)
  assert.equal(out.activeDays, 1)
})

test('命中率口径 cacheMiss 含缓存写不含输出', () => {
  const rows = [
    makeRow({ inputTokens: 100, outputTokens: 400, cacheReadTokens: 300, cacheWriteTokens: 50 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.cacheHit, 300)
  assert.equal(out.cacheMiss, 100 + 50)
  assert.equal(out.cacheHit / (out.cacheHit + out.cacheMiss), 300 / (300 + 150))
})

test('H 粒度槽数超过 MAX_SLOTS 保最新丢最旧并标记 truncated', () => {
  const from = '2020-05-01T00'
  const all = hourKeysInRange(from, '2020-12-31T23')
  assert.ok(all.length > MAX_SLOTS)
  const to = all[MAX_SLOTS]
  const out = aggregateRange([], 'H', from, to)
  assert.equal(out.truncated, true)
  assert.equal(out.daily.length, MAX_SLOTS)
  assert.equal(out.daily[0].day, all[1])
  assert.equal(out.daily[out.daily.length - 1].day, all[MAX_SLOTS])
})

test('H 粒度槽数恰为 MAX_SLOTS 时不出现 truncated', () => {
  const from = '2020-05-01T00'
  const all = hourKeysInRange(from, '2020-12-31T23')
  const to = all[MAX_SLOTS - 1]
  const out = aggregateRange([], 'H', from, to)
  assert.equal('truncated' in out, false)
  assert.equal(out.daily.length, MAX_SLOTS)
  assert.equal(out.daily[0].day, all[0])
  assert.equal(out.daily[out.daily.length - 1].day, to)
  assert.equal(out.from, from)
  assert.equal(out.to, to)
})

// ---- attachCosts 聚合计价:计价唯一以 H 桶起点匹配,费用精度=小时级 ----

const ruleOf = (overrides = {}) => ({
  model: '*/*',
  currency: '¥',
  price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  conditions: [],
  ...overrides,
})

const inputPrice = (input) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 })

test('speed 配对聚合:仅 durationMs>0 行计入分子分母,老行只进 tokens', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', inputTokens: 5, outputTokens: 20, durationMs: 6500 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', outputTokens: 30, durationMs: 2500 }),
    // 存量旧格式行:无 durationMs,token 计入总量但速度分母不含
    makeRow({ bucket: '2020-01-03', model: 'm1', provider: 'p1', outputTokens: 100 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-03')
  const entry = out.models.find((item) => item.model === 'm1')
  assert.equal(entry.tokens, 25 + 30 + 100)
  assert.equal(entry.speed, (20 + 30) / ((6500 + 2500) / 1000))
})

test('无 durationMs 数据时 models 条目无 speed 字段', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 30 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.models.length, 1)
  assert.equal('speed' in out.models[0], false)
})

test('纯缓存行带时长:输出 0 计入分母,speed 为 0', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', cacheReadTokens: 10, outputTokens: 0, durationMs: 4000 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.models[0].speed, 0)
})

test('槽级 speed 配对聚合:同槽带时长行合计,无时长槽无 speed 字段', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 20, durationMs: 6500 }),
    makeRow({ bucket: '2020-01-01', model: 'm2', provider: 'p2', outputTokens: 30, durationMs: 2500 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', outputTokens: 100 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  assert.equal(out.daily[0].speed, (20 + 30) / ((6500 + 2500) / 1000))
  assert.equal('speed' in out.daily[1], false)
})

test('attachCosts 保留槽级 speed 字段供曲线消费', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', provider: 'p1', outputTokens: 20, durationMs: 4000 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T02')
  const out = attachCosts(result, rows, 'H', [ruleOf()])
  assert.equal(out.daily[1].speed, 5)
})

test('decode 口径:速度分子取 decodeTokens,timing 样本零桶不稀释 token 总量', () => {
  const rows = [
    // token 样本行:只有 token 桶,无时长
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 20 }),
    // 纯 timing 增量行:零 token 桶 + decode 配对
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', outputTokens: 0, decodeTokens: 30, durationMs: 2500 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  const entry = out.models.find((item) => item.model === 'm1')
  assert.equal(entry.tokens, 20)
  assert.equal(entry.speed, 30 / (2500 / 1000))
})

test('旧格式行 durationMs 无 decodeTokens:分子回落 outputTokens', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 20, durationMs: 4000 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.models[0].speed, 5)
})

test('ttft 模型级聚合:加权平均,无 ttft 行不参与,无数据不挂字段', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 20, ttftMs: 1000, ttftSteps: 1 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', outputTokens: 30, ttftMs: 3000, ttftSteps: 2 }),
    makeRow({ bucket: '2020-01-03', model: 'm1', provider: 'p1', outputTokens: 100 }),
    makeRow({ bucket: '2020-01-01', model: 'm2', provider: 'p2', outputTokens: 5 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-03')
  const m1 = out.models.find((item) => item.model === 'm1')
  assert.equal(m1.ttft, (1000 + 3000) / (1 + 2))
  const m2 = out.models.find((item) => item.model === 'm2')
  assert.equal('ttft' in m2, false)
})

test('模型级四桶聚合:models 条目带输入输出与缓存拆分,按该模型行累加', () => {
  // Given 两模型多行四桶用量 When D 粒度聚合 Then models 每项四桶为该模型行累加,排序与占比不变
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 10 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', inputTokens: 30, outputTokens: 70 }),
    makeRow({ bucket: '2020-01-01', model: 'm2', provider: 'p2', inputTokens: 5, outputTokens: 25, cacheWriteTokens: 8 }),
  ]
  const out = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  assert.deepEqual(out.models, [
    {
      model: 'm1',
      provider: 'p1',
      tokens: 460,
      percent: (460 / 498) * 100,
      inputTokens: 130,
      outputTokens: 120,
      cacheReadTokens: 200,
      cacheWriteTokens: 10,
    },
    {
      model: 'm2',
      provider: 'p2',
      tokens: 38,
      percent: (38 / 498) * 100,
      inputTokens: 5,
      outputTokens: 25,
      cacheReadTokens: 0,
      cacheWriteTokens: 8,
    },
  ])
})

test('槽级 ttft 聚合:同槽配对,无 ttft 槽不挂字段,attachCosts 保留', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', outputTokens: 20, ttftMs: 2000, ttftSteps: 1 }),
    makeRow({ bucket: '2020-01-01', model: 'm2', provider: 'p2', outputTokens: 30, ttftMs: 4000, ttftSteps: 1 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', outputTokens: 100 }),
  ]
  const result = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  assert.equal(result.daily[0].ttft, (2000 + 4000) / 2)
  assert.equal('ttft' in result.daily[1], false)
  const out = attachCosts(result, rows, 'D', [ruleOf()])
  assert.equal(out.daily[0].ttft, 3000)
})

test('attachCosts D 无 H 行时按日桶起点兜底计价', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', provider: 'p1', inputTokens: 2000000 }),
  ]
  const result = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  const out = attachCosts(result, [], 'D', [ruleOf({ model: 'default/m1', price: inputPrice(1) })], rows)
  assert.deepEqual(out.daily.map((slot) => slot.cost), [1, 2])
  assert.equal(out.cost, 3)
  assert.deepEqual(out.daily[0].costByModel, { 'm1': 1 })
  assert.equal(out.models[0].cost, 3)
})

test('attachCosts D 同日已有 H 行时不重复用日桶兜底', () => {
  const dailyRows = [makeRow({ bucket: '2020-01-01', model: 'm1', provider: 'p1', inputTokens: 1000000 })]
  const hourlyRows = [makeRow({ bucket: '2020-01-01T01', model: 'm1', provider: 'p1', inputTokens: 1000000 })]
  const result = aggregateRange(dailyRows, 'D', '2020-01-01', '2020-01-01')
  const out = attachCosts(result, hourlyRows, 'D', [ruleOf({ model: 'default/m1', price: inputPrice(1) })], dailyRows)
  assert.equal(out.daily[0].cost, 1)
  assert.equal(out.cost, 1)
})

test('attachCosts 小时保留期跨日时按工作区和模型扣除四桶，仅对余额使用午夜价', () => {
  const day = '2020-01-01'
  const million = 1_000_000
  const row = (bucket, workspaceId, model, amounts) => makeRow({
    bucket, workspaceId, model,
    inputTokens: amounts[0] * million, outputTokens: amounts[1] * million,
    cacheReadTokens: amounts[2] * million, cacheWriteTokens: amounts[3] * million,
  })
  const daily = [
    row(day, 'w1', 'p/m', [3, 2, 2, 1]),
    row(day, 'w2', 'p/m', [2, 0, 0, 0]),
    row(day, 'w1', 'p/fixed', [1, 0, 0, 0]),
  ]
  const hourly = [
    row(`${day}T12`, 'w1', 'p/m', [1, 1, 0, 0]),
    row(`${day}T13`, 'w1', 'p/m', [2, 0, 1, 0]),
  ]
  const peak = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }
  const base = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }
  const rules = [
    ruleOf({ model: 'p/m', price: peak, conditions: [{ kind: 'dailyWindow', from: '09:00', to: '18:00' }] }),
    ruleOf({ model: 'p/m', price: base }),
    ruleOf({ model: 'p/fixed', price: inputPrice(7) }),
  ]
  const out = attachCosts(aggregateRange(daily, 'D', day, day), hourly, 'D', rules, daily)
  assert.deepEqual(out.daily[0].costByModel, { 'p/m': 80 + 9 + 2, 'p/fixed': 7 })
  assert.equal(out.cost, 98)
})

test('attachCosts H 槽按桶起点计价并归集 totals 与 models', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', provider: 'p1', inputTokens: 1000000, outputTokens: 500000 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T02')
  const out = attachCosts(result, rows, 'H', [ruleOf({ model: 'default/m1', price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } })])
  assert.equal(out.daily[1].cost, 2)
  assert.equal(out.cost, 2)
  assert.equal(out.unpriced, 0)
  assert.deepEqual(out.models, [{ model: 'm1', provider: 'p1', tokens: 1500000, inputTokens: 1000000, outputTokens: 500000, cacheReadTokens: 0, cacheWriteTokens: 0, percent: 100, cost: 2 }])
  assert.equal(out.from, '2020-01-01T00')
  assert.equal(out.tokens, 1500000)
  // 纯函数:入参 result 不被修改
  assert.equal('cost' in result.daily[1], false)
  assert.equal('cost' in result, false)
})

test('attachCosts 多行同桶多规则累加且残缺规则跳过后回落通配', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T01', model: 'm2', inputTokens: 1000000 }),
  ]
  const rules = [
    ruleOf({ model: 'default/m1', price: inputPrice(1) }),
    { model: 'm2' },
    ruleOf({ price: inputPrice(3) }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T01', '2020-01-01T01')
  const out = attachCosts(result, rows, 'H', rules)
  assert.equal(out.daily[0].cost, 4)
  assert.deepEqual(out.models.map((entry) => entry.cost), [1, 3])
  assert.equal(out.unpriced, 0)
})

test('attachCosts 无规则时不挂 cost/unpriced,不把未配置显示成零价', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T01', model: 'm2', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T02', model: 'm1', outputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T02', model: 'm1', requests: 1 }),
    makeRow({ bucket: '2020-01-01T00', model: 'm1', turns: 1 }),
  ]
  for (const rules of [[], undefined]) {
    const result = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T02')
    const out = attachCosts(result, rows, 'H', rules)
    assert.equal(out.cost, undefined)
    assert.equal(out.unpriced, undefined)
    assert.deepEqual(out.daily.map((slot) => slot.cost), [undefined, undefined, undefined])
    assert.deepEqual(out.models.map((entry) => entry.cost), [undefined, undefined])
  }
})

test('attachCosts 有规则但模型未命中:该模型不挂 cost,不把未定价显示成 ¥0.00', () => {
  // Given 两条规则命中 m1、m2 未命中任何规则 When 聚合计价 Then 未命中模型保持无 cost 字段
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T01', model: 'm2', inputTokens: 1000000 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T01', '2020-01-01T01')
  const out = attachCosts(result, rows, 'H', [ruleOf({ model: 'default/m1', price: inputPrice(1) })])
  const priced = out.models.find((entry) => entry.model === 'm1')
  const unpriced = out.models.find((entry) => entry.model === 'm2')
  assert.equal(priced.cost, 1)
  assert.equal('cost' in unpriced, false, '未命中规则的模型不得携带 cost:0')
  assert.equal(out.cost, 1)
  assert.equal(out.unpriced, 1)
  assert.equal(out.daily[0].cost, 1)
  assert.deepEqual(out.daily[0].costByModel, { m1: 1 })
})

test('attachCosts 槽内全部模型未命中:槽不挂 cost/costByModel,顶层不挂 cost', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T02', model: 'm2', inputTokens: 500000 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T01', '2020-01-01T02')
  const out = attachCosts(result, rows, 'H', [ruleOf({ model: 'default/m3', price: inputPrice(1) })])
  assert.equal('cost' in out.daily[0], false, '未定价槽不得携带 cost:0')
  assert.equal('costByModel' in out.daily[0], false)
  assert.equal('cost' in out, false, '全部未定价时顶层不得携带 cost:0')
  assert.equal(out.unpriced, 2)
  assert.deepEqual(out.models.map((entry) => entry.cost), [undefined, undefined])
})

test('attachCosts M 行按父 H 桶起点匹配价格且全桶计入分钟槽', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01:10', model: 'm1', inputTokens: 500000 }),
    makeRow({ bucket: '2020-01-01T01:20', model: 'm1', inputTokens: 500000 }),
  ]
  const result = aggregateRange(rows, 'M', '2020-01-01T01:10', '2020-01-01T01:20')
  const out = attachCosts(result, rows, 'M', [ruleOf({ price: inputPrice(1) })])
  assert.deepEqual(out.daily.map((slot) => slot.cost), [0.5, 0.5])
  assert.equal(out.cost, 1)
  assert.equal(out.unpriced, 0)
  assert.equal(out.models[0].cost, 1)
})

test('attachCosts M 行 unpriced 按父 H 桶去重', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T01:10', model: 'm1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T01:20', model: 'm1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T02:00', model: 'm1', inputTokens: 5 }),
  ]
  const result = aggregateRange(rows, 'M', '2020-01-01T01:10', '2020-01-01T02:00')
  const out = attachCosts(result, rows, 'M', [ruleOf({ model: 'other/*' })])
  assert.equal(out.unpriced, 2)
})

test('attachCosts D 端点按 H 行桶起点计价折叠到日槽', () => {
  // 双闭:两日期段不相邻不重叠,22/23 桶起点 01-01 落段一,00 桶起点 01-02 落段二
  const costRows = [
    makeRow({ bucket: '2020-01-01T22', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T23', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-02T00', model: 'm1', inputTokens: 1000000 }),
  ]
  const aggregateRows = [
    makeRow({ bucket: '2020-01-01', model: 'm1', inputTokens: 2000000 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', inputTokens: 1000000 }),
  ]
  const rules = [
    ruleOf({ price: inputPrice(1), conditions: [{ kind: 'dateRange', from: '2020-01-01', to: '2020-01-01' }] }),
    ruleOf({ price: inputPrice(3), conditions: [{ kind: 'dateRange', from: '2020-01-02', to: '2020-01-03' }] }),
  ]
  const result = aggregateRange(aggregateRows, 'D', '2020-01-01', '2020-01-02')
  const out = attachCosts(result, costRows, 'D', rules)
  assert.equal(out.daily[0].cost, 2)
  assert.equal(out.daily[1].cost, 3)
  assert.equal(out.cost, 5)
  assert.equal(out.models[0].cost, 5)
  assert.equal(out.unpriced, 0)
})

test('attachCosts D 端点 unpriced 按 H 行桶去重而非日', () => {
  const rows = [
    makeRow({ bucket: '2020-01-01T22', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T23', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-02T00', inputTokens: 5 }),
  ]
  const result = aggregateRange(rows, 'D', '2020-01-01', '2020-01-02')
  const out = attachCosts(result, rows, 'D', [ruleOf({ model: 'other/*' })])
  assert.equal(out.unpriced, 3)
})

test('attachCosts 截断后被丢槽的行整体不参与计价', () => {
  const from = '2020-01-01'
  const to = '2025-06-23'
  const dropped = makeRow({ bucket: '2020-01-01T05', model: 'm1', inputTokens: 1000000 })
  const kept = makeRow({ bucket: '2025-06-23T07', model: 'm1', inputTokens: 1000000 })
  const aggregateRows = [makeRow({ bucket: '2025-06-23', model: 'm1', inputTokens: 1000000 })]
  const result = aggregateRange(aggregateRows, 'D', from, to)
  assert.equal(result.truncated, true)
  const out = attachCosts(result, [dropped, kept], 'D', [ruleOf({ price: inputPrice(2) })])
  assert.equal(out.cost, 2)
  assert.deepEqual(out.daily.filter((slot) => slot.cost !== undefined && slot.cost > 0).map((slot) => slot.day), ['2025-06-23'])
  assert.deepEqual(out.models.map((entry) => entry.cost), [2])
  assert.equal(out.unpriced, 0)
  const unpricedOnly = attachCosts(result, [dropped, kept], 'D', [ruleOf({ model: 'other/*' })])
  assert.equal(unpricedOnly.unpriced, 1)
})

test('attachCosts 空串模型行的费用跟随 models 空串条目', () => {
  const rows = [makeRow({ bucket: '2020-01-01T01', model: '', inputTokens: 1000000 })]
  const result = aggregateRange(rows, 'H', '2020-01-01T01', '2020-01-01T01')
  const out = attachCosts(result, rows, 'H', [ruleOf({ price: inputPrice(1) })])
  assert.equal(out.cost, 1)
  assert.deepEqual(out.models.map((entry) => [entry.model, entry.cost]), [['', 1]])
})

test('attachCosts 计价时间恒为 H 桶起点(非分钟/日起点)', () => {
  // M 判别:窗口 01:05~01:55 下父 H 01:00 出窗回落价 3,按分钟起点判则
  // 01:10/01:20 均在窗走价 1
  const minuteWindow = ruleOf({ price: inputPrice(1), conditions: [{ kind: 'dailyWindow', from: '01:05', to: '01:55' }] })
  const minuteRows = [
    makeRow({ bucket: '2020-01-01T01:10', model: 'm1', inputTokens: 500000 }),
    makeRow({ bucket: '2020-01-01T01:20', model: 'm1', inputTokens: 500000 }),
  ]
  const minuteResult = aggregateRange(minuteRows, 'M', '2020-01-01T01:10', '2020-01-01T01:20')
  const minuteOut = attachCosts(minuteResult, minuteRows, 'M', [minuteWindow, ruleOf({ price: inputPrice(3) })])
  assert.deepEqual(minuteOut.daily.map((slot) => slot.cost), [1.5, 1.5])
  // D 判别:窗口 00:05~23:55 含 H 23:00 不含日起点 00:00,按日起点判则两日均出窗
  const dayWindow = ruleOf({ price: inputPrice(1), conditions: [{ kind: 'dailyWindow', from: '00:05', to: '23:55' }] })
  const hourRows = [
    makeRow({ bucket: '2020-01-01T23', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-02T00', model: 'm1', inputTokens: 1000000 }),
  ]
  const dayResult = aggregateRange([
    makeRow({ bucket: '2020-01-01', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-02', model: 'm1', inputTokens: 1000000 }),
  ], 'D', '2020-01-01', '2020-01-02')
  const dayOut = attachCosts(dayResult, hourRows, 'D', [dayWindow, ruleOf({ price: inputPrice(3) })])
  assert.deepEqual(dayOut.daily.map((slot) => slot.cost), [1, 3])
})

test('attachCosts 槽级 costByModel 按模型拆分费用', () => {
  // Given 同桶两模型不同单价 When H 槽计价 Then 槽 costByModel 为逐模型费用,合计等于槽 cost
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T01', model: 'm2', inputTokens: 1000000 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T01')
  const out = attachCosts(result, rows, 'H', [ruleOf({ price: inputPrice(1) })])
  assert.deepEqual(out.daily[1].costByModel, { m1: 1, m2: 1 })
  assert.equal(out.daily[1].cost, 2)
  // 纯函数:入参 result 不被修改
  assert.equal('costByModel' in result.daily[1], false)
})

test('attachCosts D 折叠按日归集 costByModel', () => {
  // Given 同模型 H 行落同日多桶 When D 计价 Then 日槽 costByModel 为该模型桶累加
  const costRows = [
    makeRow({ bucket: '2020-01-01T22', model: 'm1', inputTokens: 1000000 }),
    makeRow({ bucket: '2020-01-01T23', model: 'm1', inputTokens: 500000 }),
  ]
  const aggregateRows = [makeRow({ bucket: '2020-01-01', model: 'm1', inputTokens: 1500000 })]
  const result = aggregateRange(aggregateRows, 'D', '2020-01-01', '2020-01-01')
  const out = attachCosts(result, costRows, 'D', [ruleOf({ price: inputPrice(2) })])
  assert.deepEqual(out.daily[0].costByModel, { m1: 3 })
})

test('attachCosts 无规则不挂费用字段,有规则但无命中也不挂', () => {
  // Given 无规则 When 计价 Then 连 cost/costByModel 都不出现;有规则但无命中同样不挂,避免 ¥0.00 假读数
  const rows = [
    makeRow({ bucket: '2020-01-01T01', model: 'm1', inputTokens: 5 }),
    makeRow({ bucket: '2020-01-01T02', model: 'm1', inputTokens: 5 }),
  ]
  const result = aggregateRange(rows, 'H', '2020-01-01T00', '2020-01-01T02')
  const empty = attachCosts(result, rows, 'H', [])
  assert.equal(empty.cost, undefined)
  assert.deepEqual(empty.daily.map((slot) => slot.costByModel), [undefined, undefined, undefined])
  const unmatched = attachCosts(result, rows, 'H', [ruleOf({ model: 'other/*' })])
  assert.deepEqual(unmatched.daily.map((slot) => slot.costByModel), [undefined, undefined, undefined])
  assert.equal(unmatched.cost, undefined)
  assert.equal(unmatched.unpriced, 2)
})

test('attachCosts M 槽 costByModel 按模型拆分', () => {
  // Given 同分钟桶两模型 When M 计价 Then 分钟槽 costByModel 为逐模型费用
  const rows = [
    makeRow({ bucket: '2020-01-01T01:10', model: 'm1', inputTokens: 500000 }),
    makeRow({ bucket: '2020-01-01T01:10', model: 'm2', inputTokens: 500000 }),
  ]
  const result = aggregateRange(rows, 'M', '2020-01-01T01:10', '2020-01-01T01:10')
  const out = attachCosts(result, rows, 'M', [ruleOf({ price: inputPrice(1) })])
  assert.deepEqual(out.daily[0].costByModel, { m1: 0.5, m2: 0.5 })
  assert.equal(out.daily[0].cost, 1)
})

// ── 会话数量:窗口内真实会话去重计数(排除项由采集侧预筛,聚合只做并集) ──────
const sessionRow = (bucket, sessions) => ({ bucket, sessions })

test('aggregateRange:跨桶会话行并集去重得到真实会话数', () => {
  const out = aggregateRange(
    [makeRow({ bucket: '2020-01-01' }), makeRow({ bucket: '2020-01-02' })],
    'D', '2020-01-01', '2020-01-02',
    [sessionRow('2020-01-01', ['a', 'b']), sessionRow('2020-01-02', ['b', 'c'])],
  )
  assert.equal(out.sessions, 3)
})

test('aggregateRange:无会话行时为 0,不污染其它汇总', () => {
  const out = aggregateRange([makeRow({ bucket: '2020-01-01', turns: 1 })], 'D', '2020-01-01', '2020-01-01')
  assert.equal(out.sessions, 0)
  assert.equal(out.turns, 1)
})

test('aggregateRange:会话行畸形容错,非数组 sessions 忽略', () => {
  const out = aggregateRange(
    [makeRow({ bucket: '2020-01-01' })],
    'D', '2020-01-01', '2020-01-01',
    [sessionRow('2020-01-01', ['a']), { bucket: '2020-01-01' }, null, sessionRow('2020-01-01', ['a', 'b'])],
  )
  assert.equal(out.sessions, 2)
})

test('aggregateRange:主会话与子代理会话分两列去重,不混算', () => {
  const out = aggregateRange(
    [makeRow({ bucket: '2020-01-01' })],
    'D', '2020-01-01', '2020-01-01',
    [
      { bucket: '2020-01-01', sessions: ['a', 'b'], subagents: ['x', 'y'] },
      { bucket: '2020-01-02', sessions: ['b'], subagents: ['y', 'z'] },
    ],
  )
  assert.equal(out.sessions, 2, '主会话计数只认 sessions 列')
  assert.equal(out.subagentSessions, 3, '子代理计数只认 subagents 列')
})

test('aggregateRange:旧会话行无子代理列时子代理计数为 0', () => {
  const out = aggregateRange(
    [makeRow({ bucket: '2020-01-01' })],
    'D', '2020-01-01', '2020-01-01',
    [sessionRow('2020-01-01', ['a'])],
  )
  assert.equal(out.subagentSessions, 0)
})

test('aggregateRange:小时视图会话行同样并集去重', () => {  const out = aggregateRange(
    [makeRow({ bucket: '2020-01-01T10' }), makeRow({ bucket: '2020-01-01T11' })],
    'H', '2020-01-01T10', '2020-01-01T11',
    [sessionRow('2020-01-01T10', ['a']), sessionRow('2020-01-01T11', ['a'])],
  )
  assert.equal(out.sessions, 1)
})
