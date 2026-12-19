import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createIdentifyScheduler, nextReasoningRetry } from '../src/identify-run.mjs'

test('同一识别按启动间隔排队，慢响应不挡，各自独立', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const scheduler = createIdentifyScheduler()
  const starts = []
  const slow = Promise.withResolvers()
  const record = () => starts.push(Date.now())
  const firstRound = scheduler.go()
  const first = firstRound.run(() => { record(); return slow.promise })
  await setImmediate()
  const next = Promise.all([firstRound.run(record), firstRound.run(record)])
  const other = scheduler.go().run(record)
  await setImmediate()
  assert.deepEqual(starts, [0, 0])
  await other
  t.mock.timers.tick(1500)
  await setImmediate()
  assert.deepEqual(starts, [0, 0, 1500])
  t.mock.timers.tick(999)
  await setImmediate()
  assert.deepEqual(starts, [0, 0, 1500])
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(starts.at(-1), 2500)
  assert.deepEqual(await next, [3, 4])
  slow.resolve('late')
  assert.equal(await first, 'late')
  const again = scheduler.go().run(record)
  await setImmediate()
  assert.equal(starts.length, 5)
  t.mock.timers.tick(1000)
  await again
  assert.equal(starts.at(-1), 2500)
})

test('请求发出前的同步准备不抵扣同轮间隔', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const scheduler = createIdentifyScheduler()
  const starts = []
  const record = () => starts.push(Date.now())
  const first = scheduler.go()
  await first.run(() => { t.mock.timers.tick(100); record() })
  const nextRound = scheduler.go()
  // 上一轮结束后，下一轮在真实发出时重新计满一秒。
  const joined = Promise.all([nextRound.run(record), nextRound.run(record)])
  await setImmediate()
  t.mock.timers.tick(999)
  await setImmediate()
  assert.deepEqual(starts, [100, 100])
  t.mock.timers.tick(1)
  await joined
  assert.deepEqual(starts, [100, 100, 1100])
})

test('同一识别的已取消请求不调用上游，也不挡住后续请求', async () => {
  const scheduler = createIdentifyScheduler()
  const round = scheduler.go()
  const aborted = scheduler.go()
  let ahead = 0
  const cancelled = new AbortController()
  cancelled.abort()
  const first = round.run(() => 1)
  const stopped = Promise.allSettled([
    round.run(() => { ahead += 1 }, cancelled.signal),
    aborted.run(() => { ahead += 1 }, AbortSignal.abort()),
  ])
  const after = round.run(() => 2)
  assert.equal(await first, 1)
  assert.deepEqual(await after, 2)
  assert.equal((await stopped).every(result => result.status === 'rejected'), true)
  assert.equal(ahead, 0)
})

test('仅明确拒绝 none 时改 low，不跟随任意候选值', () => {
  assert.equal(nextReasoningRetry('Invalid reasoning_effort: "none". Supported values: low, medium, high'), 'low')
  assert.equal(nextReasoningRetry('Invalid reasoning_effort: "none". Supported values: medium, high'), null)
  assert.equal(nextReasoningRetry('does not support reasoning effort "none"'), 'low')
  assert.equal(nextReasoningRetry("Unsupported value: 'reasoning.effort' does not support 'none' with this model."), 'low')
  assert.equal(nextReasoningRetry('does not support reasoning effort "none"; use medium, low'), 'low')
  assert.equal(nextReasoningRetry('does not support reasoning effort "high"; use medium'), null)
  assert.equal(nextReasoningRetry('普通错误'), null)
  assert.equal(nextReasoningRetry('does not support reasoning effort "none"; use none'), null)
})
