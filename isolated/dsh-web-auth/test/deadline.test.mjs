import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import http from 'node:http'
import test from 'node:test'
import { verify as verifyFault } from './behavior/fault.mjs'
import { ready } from './e2e/run.mjs'

function fixture(t) {
  const clock = { now: 8 }
  t.mock.method(Date, 'now', () => clock.now)
  const controller = new AbortController()
  const station = { mode: 'B', base: 'http://fixture.invalid', owns: () => true,
    signal: controller.signal, deadline: 10, nativeEntry: () => undefined }
  const budgets = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    budgets.push(ms)
    return new AbortController().signal
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }))
  // 保留 ws 的握手和关闭，仅替换出站 HTTP 请求。
  const handshakes = []
  t.mock.method(http, 'request', options => {
    const request = Object.assign(new EventEmitter(), {
      setHeader() {}, abort() { request.closed = true },
      end() {
        if (clock.onRequest) return clock.onRequest()
        queueMicrotask(() => {
          clock.beforeReply?.()
          request.emit('response', { statusCode: 403, headers: {}, resume() {} })
        })
      },
    })
    handshakes.push({ request, timeout: options.timeout })
    return request
  })
  t.after(() => {
    assert.ok(handshakes.every(({ request }) => request.closed))
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
  return { station, clock, budgets, handshakes, fetch, controller }
}

test('HTTP 和 WS 各自只使用剩余预算，全部按时完成才就绪', async t => {
  const { station, clock, budgets, handshakes, fetch } = fixture(t)
  fetch.mock.mockImplementationOnce(async () => {
    clock.now = 9
    return new Response(null, { status: 401 })
  })
  await ready(station)
  assert.deepEqual(budgets, [2])
  assert.deepEqual(handshakes.map(item => item.timeout), [1])
})

test('HTTP 响应体读完时已超时，不再发起 WS', async t => {
  const { station, clock, fetch, handshakes } = fixture(t)
  fetch.mock.mockImplementationOnce(async () => ({ status: 401, headers: new Headers(),
    text() { clock.now = 11; return '' } }))
  await assert.rejects(ready(station), { fixture: 'ready-timeout' })
  assert.equal(handshakes.length, 0)
})

test('WS 回应到达截止线，不接受就绪且关闭连接', async t => {
  const { station, clock } = fixture(t)
  clock.beforeReply = () => { clock.now = 10 }
  await assert.rejects(ready(station), { fixture: 'ready-timeout' })
})

test('WS 构造期间越界，终止握手的异步错误不能逃逸', async t => {
  const { station, clock, handshakes } = fixture(t)
  clock.onRequest = () => { clock.now = 10 }
  await assert.rejects(ready(station), { fixture: 'ready-timeout' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(handshakes.length, 1)
})

test('工位取消时即使收到 WS 回应也不再就绪', async t => {
  const { station, clock, controller } = fixture(t)
  clock.beforeReply = () => controller.abort()
  await assert.rejects(ready(station), { name: 'AbortError' })
})

test('故障工位的图标读完已过截止，不能继续设置', async t => {
  const { station, clock, budgets, fetch } = fixture(t)
  fetch.mock.mockImplementationOnce(async () => {
    clock.now = 11
    return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
  })
  fetch.mock.mockImplementation(() => { throw new Error('past-startup') })
  await assert.rejects(verifyFault(station, { released: () => true }), { fixture: 'startup' })
  assert.deepEqual(budgets, [2])
  assert.equal(fetch.mock.callCount(), 1)
})
