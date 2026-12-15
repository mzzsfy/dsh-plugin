// 指纹测试:被动观测(零额外请求、不改流)、主动探针(固定提示)、
// route 摘要与 id 家族/usage 形状归一。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createModelFingerprint, idFamily, OBSERVATION_LIMIT } from '../src/fingerprint.mjs'

// 造一段 pi-ai 风格事件流,返回异步可迭代对象
async function* makeStream(events) {
  for (const event of events) yield event
}

const doneEvent = ({ model, id, systemFingerprint, usage = { input: 1, output: 2, totalTokens: 3 } }) => ({
  type: 'done',
  message: { model, responseId: id, systemFingerprint, stopReason: 'stop', usage, content: [{ type: 'text', text: 'OK' }] },
})

test('被动观测:流内容不被消费,回调记录指纹且不改变返回流', async () => {
  const fp = createModelFingerprint()
  const events = [
    { type: 'text_start', contentIndex: 0 },
    { type: 'text_delta', delta: 'OK' },
    doneEvent({ model: 'claude-x', id: 'chatcmpl-abc123', systemFingerprint: 'fp_xyz' }),
  ]
  const observed = fp.observeStream({ provider: 'p', model: 'claude-x', api: 'anthropic-messages' }, makeStream(events))
  const got = []
  for await (const event of observed) got.push(event)
  assert.equal(got.length, events.length)
  assert.deepEqual(got, events)
  const snapshot = fp.snapshot()
  assert.equal(snapshot.length, 1)
  assert.equal(snapshot[0].passive.count, 1)
  assert.equal(snapshot[0].passive.responseModels[0], 'claude-x')
  assert.equal(snapshot[0].passive.idFamilies[0], 'chatcmpl:hex6')
  assert.equal(snapshot[0].passive.systemFingerprints[0], 'fp_xyz')
  assert.equal(snapshot[0].passive.mismatch, false)
})

test('被动观测:响应 model 回显与请求不一致被标记', async () => {
  const fp = createModelFingerprint()
  const observed = fp.observeStream({ provider: 'p', model: 'gpt-4o', api: 'openai-completions' }, makeStream([
    doneEvent({ model: 'gpt-4o-mini', id: 'msg_123', systemFingerprint: '' }),
  ]))
  for await (const _ of observed) { /* 消费完 */ }
  const snapshot = fp.snapshot()
  assert.equal(snapshot[0].passive.mismatch, true)
  assert.deepEqual(snapshot[0].passive.responseModels, ['gpt-4o-mini'])
})

test('被动观测:非异步可迭代返回值原样返回', () => {
  const fp = createModelFingerprint()
  const same = fp.observeStream({ provider: 'p', model: 'm', api: 'openai-completions' }, 'raw')
  assert.equal(same, 'raw')
})

test('被动观测:同 route 观测超过上限按最旧淘汰', async () => {
  const fp = createModelFingerprint()
  const total = OBSERVATION_LIMIT + 5
  for (let index = 0; index < total; index += 1) {
    const observed = fp.observeStream({ provider: 'p', model: 'm', api: 'openai-completions' }, makeStream([
      doneEvent({ model: 'm', id: `id-${index}`, systemFingerprint: '' }),
    ]))
    for await (const _ of observed) { /* 消费完 */ }
  }
  const snapshot = fp.snapshot()
  assert.equal(snapshot[0].passive.count, OBSERVATION_LIMIT)
})

test('id 家族:uuid/hex/前缀族/无值归一', () => {
  assert.equal(idFamily(''), 'none')
  assert.equal(idFamily('123e4567-e89b-12d3-a456-426614174000'), 'uuid')
  assert.equal(idFamily('chatcmpl-6eb0c4a4f'), 'chatcmpl:hex9')
  assert.equal(idFamily('msg_0123456789abcdef'), 'msg:hex16')
  assert.equal(idFamily('plain'), 'alnum5')
})

test('空响应:无内容无字段时 summary.empty 为真,有任意字段后为假', async () => {
  const fp = createModelFingerprint()
  const emptyStream = fp.observeStream({ provider: 'p', model: 'm', api: 'openai-completions' }, (async function* () {
    yield { type: 'text_delta', delta: '' }
  })())
  for await (const _ of emptyStream) { /* 消费完 */ }
  const emptySummary = fp.snapshot()[0].passive
  assert.equal(emptySummary.empty, true)

  const real = fp.observeStream({ provider: 'p', model: 'm', api: 'openai-completions' }, (async function* () {
    yield doneEvent({ model: 'm', id: 'id-1', systemFingerprint: '' })
  })())
  for await (const _ of real) { /* 消费完 */ }
  assert.equal(fp.snapshot()[0].passive.empty, false)
})
