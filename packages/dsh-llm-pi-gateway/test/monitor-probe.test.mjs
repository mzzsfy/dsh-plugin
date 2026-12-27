import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import * as detector from '../src/dubias.mjs'

afterEach(() => detector.setDetectorForTest(null))

const target = { provider: 'echo', model: 'route/x' }
test('手动识别必须完整排名且每条回答均可用于巡检，单条异常也不授予资格', () => {
  const sample = { stopReason: 'stop', errorMessage: '', complete: true, numbers: 2, expected_count: 3 }
  const full = { decision: 'scored', prediction: 'a', usedOutputs: 3, samples: [sample, sample, sample] }
  const valid = detector.isVerifiedIdentification
  assert.equal(valid(full), true)
  for (const patch of [{ error: 'failure' }, { decision: 'partial' }, { usedOutputs: 2 }, { prediction: '' },
    { samples: undefined }, { samples: full.samples.slice(1) }]) {
    assert.equal(valid({ ...full, ...patch }), false)
  }
  for (const patch of [{ stopReason: '' }, { stopReason: 'error' }, { stopReason: 'timeout' }, { stopReason: 'abort' },
    { stopReason: 'aborted' }, { errorMessage: 'error' }, { complete: false, numbers: 1 }]) {
    assert.equal(valid({ ...full, samples: [sample, { ...sample, ...patch }, sample] }), false)
  }
})

function fixture(replies, decision = 'scored') {
  const calls = [], evaluations = []
  detector.setDetectorForTest({
    sdk: {
      generateChallenges: n => Array.from({ length: n }, () => ({ prompt: 'numbers', expected_count: 3 })),
      parseNumbers: text => text.match(/\d+/g) ?? [],
    },
    loaded: { analyze(outputs) {
      evaluations.push(outputs.map(item => [item.text, item.expected_count]))
      return { decision, used_outputs: decision === 'partial' ? 2 : 3, prediction: 'a', prediction_name: 'A', probability: 0.7 }
    } },
  })
  const route = { async *streamSimple(options) {
    calls.push(options)
    const reply = replies.shift()
    if (typeof reply === 'string') yield { type: 'text-delta', text: reply }
    else yield* reply
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const run = (previous = []) => detector.sampleFingerprint(target, route, previous, new AbortController().signal)
  return { calls, evaluations, run }
}

test('每轮只新增一次付费请求；新样本与最近两次成功样本滚动评分', async () => {
  const { calls, evaluations, run } = fixture(['1,1', '2,2', '3,3', '4,4'])
  const first = await run()
  const second = await run(first.outputs)
  assert.equal(calls.length, 2)
  assert.deepEqual(evaluations, [])
  const third = await run(second.outputs)
  assert.deepEqual(third.match, { id: 'a', name: 'A', probability: 0.7 })
  assert.equal(third.ttftMs, third.outputs.reduce((sum, sample) => sum + sample.ttftMs, 0) / 3)
  assert.ok(third.speed === null || third.speed > 0)
  await run(third.outputs)
  assert.equal(calls.length, 4)
  assert.deepEqual(evaluations, [
    [['1,1', 3], ['2,2', 3], ['3,3', 3]],
    [['2,2', 3], ['3,3', 3], ['4,4', 3]],
  ])
})

test('数字不足、带正文的错误和思考等级拒绝不污染窗口，拒绝时不额外重发', async () => {
  const { calls, evaluations, run } = fixture(['1,1', '2,2', '3', [
    { type: 'text-delta', text: '4,4' }, { type: 'error', error: { message: 'secret' } },
  ], [{ type: 'error', error: { message: "unsupported reasoning_effort 'none', use low" } }]])
  const previous = (await run((await run()).outputs)).outputs
  for (let i = 0; i < 3; i++) {
    const next = await run(previous)
    assert.deepEqual(next.outputs, previous)
    assert.ok(next.error)
    assert.doesNotMatch(next.error, /secret/)
    if (i === 2) assert.equal(next.retry, 'low')
  }
  assert.equal(calls.length, 5)
  assert.deepEqual(evaluations, [])
})

test('流断开缺失结束帧时，数字足够也不得替换原样本', async () => {
  fixture([])
  const result = await detector.sampleFingerprint(target, { async *streamSimple() {
    yield { type: 'text-delta', text: '1,2,3' }
  } }, [], new AbortController().signal)
  assert.ok(result.error)
  assert.deepEqual(result.outputs, [])
})

test('窗口已满但参考库不给完整排名时，不拿说明语或部分排名作匹配', async () => {
  for (const decision of ['partial', 'not_model', 'unscorable']) {
    const { run } = fixture(['1,1', '2,2', '3,3'], decision)
    const result = await run((await run((await run()).outputs)).outputs)
    assert.ok(!result.match)
    assert.ok(result.error)
  }
})
