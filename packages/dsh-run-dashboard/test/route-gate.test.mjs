// 宿主闸门导出守卫:本包 route-gate.mjs 必须与仓库同源副本逐字节一致,
// 且四态语义正确——服务缺失放行、401/403 按码、闸门抛错按拒绝。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

import { rejectUnadmitted, rejectCrossOrigin, rejectNonJson, withHostGate, withRouteGate, WRITE_METHODS } from '../src/route-gate.mjs'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_COPY = join(PKG_ROOT, '..', 'dsh-tunnel', 'src', 'route-gate.mjs')
const LOCAL_COPY = join(PKG_ROOT, 'src', 'route-gate.mjs')

test('导出形状齐全', () => {
  assert.equal(typeof rejectUnadmitted, 'function')
  assert.equal(typeof withHostGate, 'function')
  assert.equal(typeof rejectCrossOrigin, 'function')
  assert.equal(typeof rejectNonJson, 'function')
  assert.equal(typeof withRouteGate, 'function')
  assert.ok(WRITE_METHODS instanceof Set)
  assert.deepEqual([...WRITE_METHODS].sort(), ['DELETE', 'PATCH', 'POST', 'PUT'])
})

test('与仓库源副本同源:逐字节一致', () => {
  const source = readFileSync(SOURCE_COPY, 'utf8')
  const local = readFileSync(LOCAL_COPY, 'utf8')
  assert.equal(local, source)
})

const ctxWith = (connection) => ({ get: (name) => (name === 'connection' ? connection : undefined) })

function makeRes() {
  const res = { status: null, body: null, ended: 0 }
  res.writeHead = (status) => {
    if (!Number.isInteger(status) || status < 100 || status > 999) throw new RangeError(`Invalid status code: ${status}`)
    res.status = status
  }
  res.end = (body) => {
    res.ended += 1
    res.body = body
  }
  return res
}

test('G1 无 connection 服务或缺 requestRejection 时放行', () => {
  for (const ctx of [ctxWith(undefined), ctxWith({}), { get: () => undefined }]) {
    const res = makeRes()
    assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), false)
    assert.equal(res.ended, 0)
  }
})

test('G2 拒绝值按 401/403 回纯文本并结束响应', () => {
  for (const [status, text] of [[401, 'unauthorized'], [403, 'forbidden']]) {
    const res = makeRes()
    assert.equal(rejectUnadmitted(ctxWith({ requestRejection: () => status }), { headers: {} }, res), true)
    assert.equal(res.status, status)
    assert.equal(res.body, text)
  }
})

test('G3 非法拒绝值(对象/Promise/null/越界)收敛为 403,writeHead 不抛错', () => {
  const rejections = [null, 0, { status: 401 }, Promise.resolve(401), '401', Number.NaN, 399, 600]
  for (const rejection of rejections) {
    const res = makeRes()
    assert.doesNotThrow(() => rejectUnadmitted(ctxWith({ requestRejection: () => rejection }), { headers: {} }, res))
    assert.equal(res.status, 403)
    assert.equal(res.ended, 1)
  }
})

test('G4 闸门抛错按拒绝处理,不把故障当认证通过', () => {
  const res = makeRes()
  const ctx = ctxWith({ requestRejection: () => { throw new Error('boom') } })
  assert.equal(rejectUnadmitted(ctx, { headers: {} }, res), true)
  assert.equal(res.status, 403)
})

test('G5 withHostGate 拒绝时业务不执行,放行时透传 req/res', async () => {
  let called = 0
  await withHostGate(ctxWith({ requestRejection: () => 401 }), async () => { called += 1 })({ headers: {} }, makeRes())
  assert.equal(called, 0)
  const seen = []
  const req = { headers: {} }
  const res = makeRes()
  await withHostGate(ctxWith(undefined), async (request, response) => { seen.push(request, response) })(req, res)
  assert.deepEqual(seen, [req, res])
})

test('G6 withRouteGate 写方法叠加同源与 JSON 校验,读方法只过宿主闸门', async () => {
  let called = 0
  const gated = withRouteGate(ctxWith(undefined), async () => { called += 1 })
  // 跨源写请求:Origin 与 Host 不同源即拒绝
  const cross = makeRes()
  await gated({ method: 'POST', headers: { origin: 'http://evil.test', host: '127.0.0.1' } }, cross)
  assert.equal(cross.status, 403)
  // 同源但非 JSON:拒绝
  const plain = makeRes()
  await gated({ method: 'POST', headers: { origin: 'http://127.0.0.1', host: '127.0.0.1', 'content-type': 'text/plain' } }, plain)
  assert.equal(plain.status, 400)
  // 同源 JSON:放行
  await gated({ method: 'POST', headers: { origin: 'http://127.0.0.1', host: '127.0.0.1', 'content-type': 'application/json; charset=utf-8' } }, makeRes())
  assert.equal(called, 1)
  // GET 无写副作用:只过宿主闸门
  await gated({ method: 'GET', headers: { origin: 'http://evil.test', host: '127.0.0.1' } }, makeRes())
  assert.equal(called, 2)
})
