// 宿主闸门 + 写路由同源守卫:插件路由经 webserver/authorize bail 事件回问宿主认证,
// POST 必须同源且 JSON
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { rejectCrossOrigin, rejectNonJson, rejectUnadmitted, withRouteGate } from '../src/route-gate.mjs'

// 0.3.0-rc.4 宿主:connection 已无 requestRejection,认证入口是 webserver/authorize bail 事件
function ctxWith(admission) {
  const state = { calls: [] }
  const ctx = {
    get: (name) => (name === 'webServer' ? { name: 'webServer' } : undefined),
    bail: (subject, event, request, policy) => {
      state.calls.push({ subject, event, request, policy })
      return typeof admission === 'function' ? admission(request, policy) : admission
    },
    state,
  }
  return ctx
}

function makeRes() {
  const res = { status: null, body: null, headers: null, ended: false }
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.end = (body) => {
    res.ended = true
    res.body = body
  }
  return res
}

function req(method, headers) {
  return { method, headers: headers || {} }
}

test('G1 无 bail(精简上下文)时放行', () => {
  const res = makeRes()
  assert.equal(rejectUnadmitted({ get: () => undefined }, { headers: {} }, res), false)
  assert.equal(res.ended, false)
})

test('G2 宿主拒绝(deny)时按状态码回纯文本', () => {
  for (const [status, text] of [[401, 'unauthorized'], [403, 'forbidden'], [503, 'service unavailable']]) {
    const res = makeRes()
    const ctx = ctxWith({ kind: 'deny', status })
    assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), true)
    assert.equal(res.status, status)
    assert.equal(res.body, text)
    assert.equal(ctx.state.calls.length, 1)
    assert.equal(ctx.state.calls[0].event, 'webserver/authorize')
    assert.equal(ctx.state.calls[0].policy, 'required')
  }
})

test('G3 宿主允许(allow)须携带存活 Peer 才放行', () => {
  const res = makeRes()
  const alive = makeRes()
  const ctx = ctxWith({ kind: 'allow', peer: { signal: { aborted: false } } })
  assert.equal(rejectUnadmitted(ctx, { headers: {} }, alive), false)
  assert.equal(alive.ended, false)
  const noPeer = ctxWith({ kind: 'allow' })
  assert.equal(rejectUnadmitted(noPeer, { headers: {} }, res), true)
  assert.equal(res.status, 503)
  const aborted = makeRes()
  const ctxAborted = ctxWith({ kind: 'allow', peer: { signal: { aborted: true } } })
  assert.equal(rejectUnadmitted(ctxAborted, { headers: {} }, aborted), true)
  assert.equal(aborted.status, 401)
})

test('G3b 同进程有 handler 但无人裁决时应拒绝,不放行', () => {
  const res = makeRes()
  const ctx = ctxWith({ kind: 'deny', status: 503 })
  assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), true)
  assert.equal(res.status, 503)
})

test('G4 闸门抛错按拒绝处理,不把故障当认证通过', () => {
  const res = makeRes()
  const ctx = ctxWith(() => { throw new Error('boom') })
  assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), true)
  assert.equal(res.status, 403)
})

test('G5 非整数/非法拒绝码一律收敛为 403,不写坏状态行', () => {
  for (const admission of [null, 0, {}, { kind: 'deny', status: '401' }, { kind: 'deny', status: NaN }]) {
    const res = makeRes()
    assert.equal(rejectUnadmitted(ctxWith(admission), { headers: {} }, res), true, JSON.stringify(admission))
    assert.equal(res.status, 403)
  }
})

test('G6 回问请求必须是 WebAuthRequest 形状(headers/method/url/transport)', () => {
  let captured
  const ctx = {
    get: (name) => (name === 'webServer' ? {} : undefined),
    bail: (subject, event, request) => { captured = { subject, event, request }; return { kind: 'allow' } },
  }
  rejectUnadmitted(ctx, { method: 'POST', headers: { host: 'h' }, url: '/api/session-manager/delete' }, makeRes())
  assert.equal(captured.event, 'webserver/authorize')
  assert.equal(captured.request.method, 'POST')
  assert.equal(captured.request.transport, 'http')
  assert.equal(captured.request.url.pathname, '/api/session-manager/delete')
  assert.deepEqual(captured.request.headers, { host: 'h' })
})

test('G7 withRouteGate 拒绝时业务不执行,放行时透传', async () => {
  let called = 0
  const blocked = withRouteGate(ctxWith({ kind: 'deny', status: 401 }), async () => { called += 1 })
  await blocked(req('POST', { 'content-type': 'application/json' }), makeRes())
  assert.equal(called, 0)
  const seen = []
  const pass = withRouteGate(ctxWith({ kind: 'allow', peer: { signal: { aborted: false } } }), async (request, response) => { seen.push(request, response) })
  const request = req('GET', {})
  const res = makeRes()
  await pass(request, res)
  assert.deepEqual(seen, [request, res])
})

test('C1 无 Origin 的非浏览器请求放行', () => {
  const res = makeRes()
  assert.equal(rejectCrossOrigin(req('POST', { host: '127.0.0.1:3080' }), res), false)
})

test('C2 Origin 与 Host 同源放行(大小写不敏感)', () => {
  const res = makeRes()
  assert.equal(rejectCrossOrigin(req('POST', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), res), false)
  assert.equal(rejectCrossOrigin(req('POST', { host: 'LOCALHOST:3080', origin: 'http://localhost:3080' }), res), false)
})

test('C3 跨源或非法 Origin 一律 403', () => {
  for (const origin of ['http://evil.example', 'null', 'http://127.0.0.1:9999', 'not a url']) {
    const res = makeRes()
    assert.equal(rejectCrossOrigin(req('POST', { host: '127.0.0.1:3080', origin }), res), true, origin)
    assert.equal(res.status, 403)
  }
})

test('C4 POST 非 JSON content-type 一律 400(含缺失)', () => {
  for (const contentType of [undefined, '', 'text/plain', 'application/x-www-form-urlencoded', 'text/plain; charset=utf-8']) {
    const res = makeRes()
    assert.equal(rejectNonJson(req('POST', contentType === undefined ? {} : { 'content-type': contentType }), res), true, String(contentType))
    assert.equal(res.status, 400)
  }
  for (const contentType of ['application/json', 'application/json; charset=utf-8', 'Application/JSON']) {
    const res = makeRes()
    assert.equal(rejectNonJson(req('POST', { 'content-type': contentType }), res), false, contentType)
  }
})

test('C5 content-type 按 essence 精确比较:子串混入的伪装形态一律 400', () => {
  for (const contentType of ['application/jsonp', 'text/plain; application/json', 'application/jsonx', 'application/vnd.api+json']) {
    const res = makeRes()
    assert.equal(rejectNonJson(req('POST', { 'content-type': contentType }), res), true, contentType)
    assert.equal(res.status, 400)
  }
  for (const contentType of [' application/json ; charset=utf-8', 'application/json; boundary=x']) {
    const res = makeRes()
    assert.equal(rejectNonJson(req('POST', { 'content-type': contentType }), res), false, contentType)
  }
})

test('C6 withRouteGate:POST 跨源先于业务;GET 不受 Origin/JSON 约束', async () => {
  let called = 0
  const handler = withRouteGate(ctxWith({ kind: 'allow', peer: { signal: { aborted: false } } }), async () => { called += 1 })
  const cross = makeRes()
  await handler(req('POST', { host: '127.0.0.1:3080', origin: 'http://evil.example', 'content-type': 'application/json' }), cross)
  assert.equal(cross.status, 403)
  const nonJson = makeRes()
  await handler(req('POST', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'text/plain' }), nonJson)
  assert.equal(nonJson.status, 400)
  const missingType = makeRes()
  await handler(req('POST', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), missingType)
  assert.equal(missingType.status, 400, '缺 content-type 不得放行进业务(旧本地守卫在此放行)')
  assert.equal(called, 0, '被拒绝的写请求不得进入业务')
  const get = makeRes()
  await handler(req('GET', { origin: 'http://evil.example' }), get)
  assert.equal(called, 1, 'GET 不走写守卫')
})
