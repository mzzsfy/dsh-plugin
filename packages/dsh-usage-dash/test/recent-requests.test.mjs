// 最近请求详情投影:每个 step 的完整可测指标与当前生成态。
// Given/When/Then 场景内嵌于用例描述。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { recentRequestsProjectionDefinition as definition, __test } from '../src/recent-requests.js'
import { recentSummaryOf } from '../src/recent-summary.js'

const ev = (type, time, data = {}) => ({ type, time, data })
const usage = (extra = {}) => ({
  inputTokens: 100,
  outputTokens: 40,
  cacheReadTokens: 20,
  cacheWriteTokens: 5,
  ...extra,
})
const stream = (first) => [{ type: 'text-chunks', time0: first, index: 0, dt: [], texts: ['x'] }]
const start = (time = 1000, turn = 0, step = 0) => ev('step/start', time, { turn, step })
const attempt = (time, turn, step, first) => ev('assistant/attempt', time, { turn, step, stream: stream(first) })
const message = (time, turn, step, extra = {}) => ev('assistant/message', time, {
  turn,
  step,
  usage: usage(),
  message: { source: { provider: 'deepseek', model: 'chat' } },
  ...extra,
})

const run = (events) => events.reduce((state, event) => definition.apply(state, event), definition.init())

test('Given step 启动、首 token 与完成 When 折叠 Then 行内保留完整 token、模型与时长', () => {
  const state = run([
    ev('request/context', 900, { provider: 'deepseek', model: 'chat' }),
    start(),
    message(7000, 0, 0, { stream: stream(2000) }),
  ])
  assert.equal(state.open, null)
  assert.equal(state.rows.length, 1)
  const row = state.rows[0]
  assert.equal(row.ttftMs, 1000)
  assert.equal(row.decodeMs, 5000)
  assert.equal(row.startedAt, 1000)
  assert.equal(row.completedAt, 7000)
  assert.equal(row.model, 'deepseek/chat')
  assert.deepEqual(row.usage, {
    uncachedInputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
  })
})

const textRun = (time0, dt, texts = ['a', 'b']) => ({ type: 'text-chunks', time0, dt, texts })
const chunk = (time, value) => ({ type: 'chunk', time, chunk: value })
const completed = (stream, extra = {}, preceding = []) => run([
  start(1000),
  ...preceding,
  message(5000, 0, 0, { stream, usage: usage({ outputTokens: 300 }), ...extra }),
]).rows[0]

const summary = (events) => definition.wire.view(run(events))

function uniformRun(span) {
  const times = Array.from({ length: 20 }, (_, index) => Math.round(index * span / 19))
  return textRun(2000, times.slice(1).map((time, index) => time - times[index]), times.map(() => 'abcdefghij'))
}

for (const span of [150, 500]) {
  test(`200 token 在 ${span}ms 均匀到达，使用首末跨度并扣除首批`, () => {
    const row = completed([uniformRun(span)], { usage: usage({ outputTokens: 200 }) })
    assert.equal(row.streamSpanMs, span)
    assert.equal(row.streamSampleReason, null)
    assert.equal(row.streamOutputTokens, 190)
    assert.equal(row.elapsedMs, 4000)
    assert.equal(row.ttftMs, 1000)
    assert.equal(row.usage.outputTokens, 200)
  })
}

for (const [name, records, reason, span] of [
  ['两个大批间隔 500ms', [textRun(2000, [500])], 'concentrated', 500],
  ['首批 190 后补两批各 5', [textRun(2000, [250, 250], ['a'.repeat(190), 'bbbbb', 'ccccc'])], 'concentrated', 500],
  ['单块且结算较晚', [textRun(2000, [], ['whole response'])], 'concentrated', 0],
  ['同毫秒到达', [textRun(2000, [0])], 'concentrated', 0],
  ['元数据及空尾块没有内容量', [textRun(2000, [2900], ['a', '']), chunk(4900, { type: 'usage' }), chunk(4950, { type: 'finish' })], 'concentrated', 0],
  ['工具名不贡献内容量', [{ type: 'tool-call-chunks', time0: 1500, name: 'tool', dt: [500], args: ['', '{}'] }], 'concentrated', 0],
  ['时戳缺失', [textRun(2000, [])], 'timing', null],
  ['时戳倒退', [textRun(2000, [-1])], 'timing', null],
  ['时戳落在结算之后', [textRun(2000, [3500])], 'timing', null],
  ['没有流记录', [], 'timing', null],
  ['紧凑流缺正文数组', [{ type: 'text-chunks', time0: 2000, dt: [] }], 'timing', null],
]) {
  test(`${name}时保留全程用量并标记流速排除原因`, () => {
    const row = completed(records)
    assert.equal(row.streamSpanMs, span)
    assert.equal(row.streamSampleReason, reason)
    const estimated = name === '两个大批间隔 500ms' ? 150 : name === '首批 190 后补两批各 5' ? 15 : null
    assert.equal(row.streamOutputTokens, estimated)
    assert.equal(row.reportedOutputTokens, 300)
  })
}

for (const [type, field] of [['reasoning-chunks', 'texts'], ['tool-call-chunks', 'args']]) {
  test(`仅 ${type} 持续输出也可测速`, () => {
    const { time0, dt, texts } = uniformRun(150)
    const row = completed([{ type, time0, dt, [field]: texts }])
    assert.equal(row.streamSpanMs, 150)
    assert.equal(row.streamOutputTokens, 285)
  })
}

for (const [volumes, reason, estimatedTokens] of [
  [[60, 10, 0, 15, 15], null, 120],
  [[61, 10, 0, 15, 14], null, 117],
  [[60, 9, 1, 15, 15], null, 120],
  [[80, 5, 0, 10, 5], null, 60],
  [[81, 5, 0, 10, 4], 'concentrated', 57],
  [[80, 4, 1, 10, 5], 'concentrated', 60],
]) {
  test(`四段内容边界 ${volumes.join('/')} 对应 ${reason ?? '合格'}`, () => {
    const row = completed([textRun(2000, [25, 25, 25, 25], volumes.map((size) => 'x'.repeat(size)))])
    assert.equal(row.streamSampleReason, reason)
    assert.equal(row.streamSpanMs, 100)
    assert.ok(Math.abs(row.streamOutputTokens - estimatedTokens) < 1e-9)
  })
}

test('同毫秒的三种输出一并从测速分子扣除', () => {
  const row = completed([
    textRun(2000, [], ['😀']),
    chunk(2000, { type: 'reasoning-delta', text: 'b' }),
    chunk(2000, { type: 'tool-call-delta', argumentsDelta: 'c' }),
    textRun(2125, [125, 125, 125], ['dddd', 'eeee', 'ffff', 'gggg']),
  ])
  assert.equal(row.streamSpanMs, 500)
  assert.equal(row.streamOutputTokens, 240)
})

for (const [raw, reported, reason] of [[undefined, null, 'usage'], [0, 0, 'small'], [15, 15, 'small'], [16, 16, null]]) {
  test(`输出上报 ${raw} 时独立判断全程用量与流速`, () => {
    const row = completed([uniformRun(500)], { usage: usage({ outputTokens: raw }) })
    assert.equal(row.reportedOutputTokens, reported)
    assert.equal(row.streamSampleReason, reason)
    assert.equal(row.elapsedMs, 4000)
  })
}

test('Given 中断的流留下部分消息 When 步骤结束 Then 不占已完成窗口', () => {
  const key = { turn: 0, step: 0 }
  const events = [start(), message(5000, 0, 0, { interrupted: true, stream: [textRun(2000, [1000])] }), ev('step/end', 5001, key)]
  assert.deepEqual(summary(events), { count: 0, open: false, speed: null, ttftSeconds: null, updatedAt: 0 })
})

test('Given 失败或取消且没有完成消息 When 步骤结束 Then 不残留生成行', () => {
  const key = { turn: 0, step: 0 }
  const events = [start(), attempt(1200, 0, 0, 1100), ev('step/end', 1201, key)]
  assert.deepEqual(summary(events), { count: 0, open: false, speed: null, ttftSeconds: null, updatedAt: 0 })
})

test('Given 同一 step 重报 When 折叠 Then 原位替换而不重复计数', () => {
  const first = run([start(), attempt(2000, 0, 0, 1500), message(5000, 0, 0)])
  const second = definition.apply(first, message(6000, 0, 0, { usage: usage({ outputTokens: 80 }) }))
  assert.equal(second.rows.length, 1)
  assert.equal(second.rows[0].usage.outputTokens, 80)
})

test('Given 超过窗口上限 When 折叠 Then 只保留最近 10 条', () => {
  const events = []
  for (let index = 0; index < 12; index += 1) {
    events.push(start(1000 + index * 1000, 0, index))
    events.push(attempt(1200 + index * 1000, 0, index, 1100 + index * 1000))
    events.push(message(2000 + index * 1000, 0, index))
  }
  const state = run(events)
  assert.equal(state.rows.length, 10)
  assert.equal(state.rows[0].step, 2)
  assert.equal(state.rows[9].step, 11)
})

for (const markers of [[], [ev('llm/retry-started', 2500, { turn: 0, step: 0 })]]) {
  test(`Given 失败后重试${markers.length ? '且有' : '但无'}宿主重试标记 When 再次成功 Then 记录两次尝试且排除测速`, () => {
    const row = completed([textRun(3000, [1500])], {}, [attempt(2000, 0, 0, 1500), ...markers])
    assert.equal(row.attempts, 2)
    assert.equal(row.firstTokenTime, 1500)
    assert.equal(row.streamOutputTokens, 150)
    assert.equal(row.streamSampleReason, 'retry')
    assert.equal(row.reportedOutputTokens, 300)
  })
}

test('首字落在合法请求区间之外时，不计入平均首字', () => {
  const early = completed([stream(900)[0]])
  const late = completed([stream(5500)[0]])
  const endBeforeStart = run([start(1000), message(900, 0, 0, { stream: stream(1200) })]).rows[0]
  for (const row of [early, late, endBeforeStart]) {
    assert.equal(row.ttftMs, null)
    assert.equal(row.decodeMs, null)
  }
  assert.equal(early.elapsedMs, 4000)
  assert.equal(endBeforeStart.elapsedMs, null)
})

test('Given 首 token 缺席 When 完成 Then 行仍保留 token,TTFT 与 decode 为空', () => {
  const state = run([start(), message(5000, 0, 0)])
  assert.equal(state.rows.length, 1)
  assert.equal(state.rows[0].ttftMs, null)
  assert.equal(state.rows[0].decodeMs, null)
})

test('Given 流式 usage chunk When 生成中 Then open 暴露部分 token 供当前行展示', () => {
  const state = run([
    start(),
    ev('assistant/chunk', 1500, {
      turn: 0,
      step: 0,
      chunk: { type: 'usage', usage: usage({ outputTokens: 12 }) },
    }),
  ])
  assert.equal(state.open.usage.outputTokens, 12)
  assert.deepEqual(Object.keys(definition.wire.view(state)).sort(), ['count', 'open', 'speed', 'ttftSeconds', 'updatedAt'])
  assert.equal(definition.wire.view(state).open, true)
  assert.equal(Object.hasOwn(definition.wire.view(state), 'rows'), false)
})

test('Given assistant/message 缺 turn/step When 完成 Then 忽略且不产生坏行', () => {
  const initial = run([start()])
  const next = definition.apply(initial, ev('assistant/message', 5000, { usage: usage() }))
  assert.equal(next, initial)
  assert.equal(next.open.turn, 0)
})

test('Given step 或 message 缺时间 When 折叠 Then 状态不变且不产生坏行', () => {
  const initial = definition.init()
  assert.equal(definition.apply(initial, ev('step/start', undefined, { turn: 0, step: 0 })), initial)
  const started = definition.apply(initial, start())
  assert.equal(definition.apply(started, ev('assistant/message', undefined, {
    turn: 0,
    step: 0,
    usage: usage(),
  })), started)
})

test('Given 无关事件或缺 turn/step When 折叠 Then 状态不变', () => {
  const initial = definition.init()
  assert.equal(definition.apply(initial, ev('tool/result', 1, {})), initial)
  assert.equal(definition.apply(initial, ev('step/start', 1, {})), initial)
  assert.equal(__test.usageOf(ev('assistant/message', 1, {})), undefined)
})

test('Given 重复的 usage chunk When 折叠 Then 状态与摘要引用都不变', () => {
  const state = run([
    start(),
    ev('assistant/chunk', 1500, {
      turn: 0,
      step: 0,
      chunk: { type: 'usage', usage: usage({ outputTokens: 12 }) },
    }),
  ])
  const next = definition.apply(state, ev('assistant/chunk', 1600, {
    turn: 0,
    step: 0,
    chunk: { type: 'usage', usage: usage({ outputTokens: 12 }) },
  }))
  assert.equal(next, state)
  assert.equal(definition.wire.view(next), definition.wire.view(state))
})

test('Given 完成行后重报相同内容 When 折叠 Then 状态不变', () => {
  const state = run([start(), message(5000, 0, 0)])
  assert.equal(definition.apply(state, message(5000, 0, 0)), state)
})

test('Given 摘要不变的状态变化 When 生成 wire Then 复用同一引用', () => {
  const state = run([start()])
  const next = definition.apply(state, ev('assistant/chunk', 1500, {
    turn: 0,
    step: 0,
    chunk: { type: 'usage', usage: usage({ outputTokens: 12 }) },
  }))
  assert.notEqual(next, state)
  assert.equal(definition.wire.view(next), definition.wire.view(state))
})

test('Given 完成请求 When 生成摘要 Then 与 host 汇总口径一致且不含完整行', () => {
  const state = run([
    start(1000),
    message(5000, 0, 0, { stream: uniformRun(500), usage: usage({ outputTokens: 300 }) }),
  ])
  const view = definition.wire.view(state)
  assert.deepEqual(view, recentSummaryOf(state))
  assert.equal(view.count, 1)
  assert.equal(view.updatedAt, 5000)
  assert.equal(Object.hasOwn(view, 'rows'), false)
  assert.equal(typeof view.speed, 'number')
})
