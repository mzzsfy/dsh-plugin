// 宿主闸门:插件路由经 webserver/authorize bail 事件回问宿主认证,未认证请求不得进业务面
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { rejectUnadmitted, withHostGate } from '../lib/route-gate.mjs'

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
  }
})

test('G3 宿主允许(allow)须携带存活 Peer 才放行', () => {
  const alive = makeRes()
  assert.equal(rejectUnadmitted(ctxWith({ kind: 'allow', peer: { signal: { aborted: false } } }), { headers: {} }, alive), false)
  assert.equal(alive.ended, false)
  const noPeer = makeRes()
  assert.equal(rejectUnadmitted(ctxWith({ kind: 'allow' }), { headers: {} }, noPeer), true)
  assert.equal(noPeer.status, 503)
  const aborted = makeRes()
  assert.equal(rejectUnadmitted(ctxWith({ kind: 'allow', peer: { signal: { aborted: true } } }), { headers: {} }, aborted), true)
  assert.equal(aborted.status, 401)
})

test('G4 闸门抛错按拒绝处理,不把故障当认证通过', () => {
  const res = makeRes()
  const ctx = ctxWith(() => { throw new Error('boom') })
  assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), true)
  assert.equal(res.status, 403)
})

test('G5 withHostGate 拒绝时业务不执行,放行时透传', async () => {
  let called = 0
  const blocked = withHostGate(ctxWith({ kind: 'deny', status: 401 }), async () => { called += 1 })
  await blocked({ headers: {} }, makeRes())
  assert.equal(called, 0)
  const seen = []
  const pass = withHostGate(ctxWith({ kind: 'allow', peer: { signal: { aborted: false } } }), async (req, res) => { seen.push(req, res) })
  const req = { headers: {} }
  const res = makeRes()
  await pass(req, res)
  assert.deepEqual(seen, [req, res])
})
