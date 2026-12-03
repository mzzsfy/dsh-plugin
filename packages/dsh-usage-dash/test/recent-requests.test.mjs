// 最近请求详情投影:每个 step 的完整可测指标与当前生成态。
// Given/When/Then 场景内嵌于用例描述。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { recentRequestsProjectionDefinition as definition, __test } from '../src/recent-requests.js'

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
const completed = (stream, extra = {}, preceding = []) => definition.wire.view(run([
  start(1000),
  ...preceding,
  message(5000, 0, 0, { stream, usage: usage({ outputTokens: 300 }), ...extra }),
])).rows[0]

for (const [name, records, expected] of [
  ['持续流式', [textRun(2000, [2900])], 3000],
  ['间隔恰好到下限', [textRun(2000, [500])], 3000],
  ['低于下限且结算较晚', [textRun(2000, [499])], null],
  ['单块且结算较晚', [textRun(2000, [], ['whole response'])], null],
  ['多块集中交付', [textRun(4850, [50])], null],
  ['多个增量同毫秒到达', [textRun(2000, [0])], null],
  ['空尾块和 usage/finish 不算输出', [textRun(2000, [2900], ['a', '']), chunk(4900, { type: 'usage' }), chunk(4950, { type: 'finish' })], null],
  ['工具名不是参数增量', [{ type: 'tool-call-chunks', time0: 1500, name: 'tool', dt: [500], args: ['', '{}'] }], null],
  ['仅推理流', [{ type: 'reasoning-chunks', time0: 2000, dt: [500], texts: ['a', 'b'] }], 3000],
  ['仅实际工具参数流', [{ type: 'tool-call-chunks', time0: 2000, name: 'tool', dt: [500], args: ['{', '}'] }], 3000],
  ['文本、推理与实际工具参数都可采样', [
    { type: 'tool-call-chunks', time0: 1500, name: 'tool', dt: [500], args: ['', '{'] },
    { type: 'reasoning-chunks', time0: 2500, dt: [], texts: ['reason'] },
    chunk(2600, { type: 'text-delta', text: 'result' }),
  ], 3000],
  ['时戳缺失', [textRun(2000, [])], null],
  ['时戳倒退', [textRun(2000, [-1]), textRun(2900, [], ['c'])], null],
  ['时戳落在结算之后', [textRun(2000, [3500])], null],
]) {
  test(`Given ${name} When 消费完成事件 Then 投影只发布可测速的分母`, () => {
    const row = completed(records)
    assert.equal(row.speedDurationMs, expected)
    assert.equal(row.usage.outputTokens, 300)
  })
}

for (const [name, extra, preceding] of [
  ['重试', {}, [ev('llm/retry-started', 1500, { turn: 0, step: 0 })]],
  ['无有效输出用量', { usage: usage({ outputTokens: undefined }) }, []],
  ['零输出用量', { usage: usage({ outputTokens: 0 }) }, []],
]) {
  test(`Given ${name} When 请求结算 Then 详情保留但没有速度样本`, () => {
    const row = completed([textRun(2000, [2900])], extra, preceding)
    assert.equal(row.decodeMs, 3000)
    assert.equal(row.speedDurationMs, null)
  })
}

test('Given 中断的流留下部分消息 When 步骤结束 Then 不占已完成窗口', () => {
  const key = { turn: 0, step: 0 }
  const events = [start(), message(5000, 0, 0, { interrupted: true, stream: [textRun(2000, [1000])] }), ev('step/end', 5001, key)]
  assert.deepEqual(definition.wire.view(run(events)), { open: null, rows: [] })
})

test('Given 失败或取消且没有完成消息 When 步骤结束 Then 不残留生成行', () => {
  const key = { turn: 0, step: 0 }
  const events = [start(), attempt(1200, 0, 0, 1100), ev('step/end', 1201, key)]
  assert.deepEqual(definition.wire.view(run(events)), { open: null, rows: [] })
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
    assert.equal(row.speedDurationMs, null)
  })
}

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
  assert.equal(definition.wire.view(state).open.usage.outputTokens, 12)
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
