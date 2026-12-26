import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket from 'ws'
import { fixture, until } from './_ws-fixture.mjs'
import { setupCommonTools, __test } from '../src/host.js'

const ROUTE = '/api/bus/ws'
const { rejectionStatus } = __test

test('Given 闸门非错误码返回值 When 收敛状态码 Then 一律 403 且 undefined 放行', () => {
  assert.equal(rejectionStatus(undefined), undefined)
  for (const value of [401, 403, 499, 500, 503, 599]) assert.equal(rejectionStatus(value), value, `rejection=${value} 应按码`)
  // null/0/对象/Promise/NaN 拼进状态行会产出非法 HTTP 状态行,须收敛为 403
  for (const value of [null, 0, {}, [], NaN, '403', '401', true, false, 399, 600, Infinity, Promise.resolve(401)]) {
    assert.equal(rejectionStatus(value), 403, `rejection=${String(value)} 应收敛为 403`)
  }
})

test('升级前按 upgrade 和 required 回问宿主，存活身份才能完成握手', async t => {
  const f = await fixture(t)
  const ctx = f.context()
  const calls = []
  ctx.bail = (...args) => {
    calls.push(args)
    return { kind: 'allow', peer: { signal: new AbortController().signal } }
  }
  setupCommonTools(ctx)
  const client = new WebSocket(f.base.replace('http:', 'ws:') + ROUTE)
  t.after(() => client.terminate())
  await once(client, 'open')
  assert.equal(calls.length, 1)
  const [subject, event, request, policy] = calls[0]
  assert.equal(subject, ctx.webServer)
  assert.equal(event, 'webserver/authorize')
  assert.equal(policy, 'required')
  assert.equal(request.transport, 'upgrade')
  assert.equal(request.method, 'GET')
  assert.equal(request.url.pathname, ROUTE)
  assert.ok(f.sockets.has(request.socket))
})

test('拒绝、无裁决、身份失效或授权异常时客户端收到完整拒绝响应，连接关闭', async t => {
  const f = await fixture(t)
  const ctx = f.context()
  let decide
  ctx.bail = () => decide()
  setupCommonTools(ctx)
  const cases = [
    [() => undefined, 503],
    [() => ({ kind: 'allow' }), 503],
    [() => ({ kind: 'allow', peer: { signal: AbortSignal.abort() } }), 401],
    [() => { throw new Error('boom') }, 403],
    ...[401, 403, 503, 599].map(status => [() => ({ kind: 'deny', status }), status]),
    ...[null, 0, {}, NaN, '401', 399, 600].map(status => [() => ({ kind: 'deny', status }), 403]),
  ]
  for (const [decision, status] of cases) {
    decide = decision
    const response = await new Promise((resolve, reject) => {
      const client = new WebSocket(f.base.replace('http:', 'ws:') + ROUTE, { handshakeTimeout: 3000 })
      client.once('error', reject)
      client.once('open', () => { client.terminate(); reject(new Error('被拒请求完成了握手')) })
      client.once('unexpected-response', (_req, res) => {
        res.once('error', reject)
        res.once('end', () => resolve(res))
        res.resume()
      })
    })
    assert.equal(response.statusCode, status)
    if (status === 401) assert.equal(response.statusMessage, 'Unauthorized')
    assert.equal(response.headers['cache-control'], 'no-store')
    await until(() => f.sockets.size === 0, '拒绝后仍保留连接')
  }
})
