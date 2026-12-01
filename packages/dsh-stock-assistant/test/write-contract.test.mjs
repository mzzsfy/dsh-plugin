import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { createApplication } from '../src/application.mjs'
import { registerRoutes } from '../src/routes.mjs'
import { memoryStorage, operation } from './helpers.mjs'

const flush = () => new Promise(resolve => setImmediate(resolve))
const mockOptions = { providers: [], env: {} }
function fixture(app, ctx) {
  const routes = new Map()
  const stop = registerRoutes({ register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } }, app, ctx)
  function request(name, method = 'GET', payload) {
    const req = Object.assign(new PassThrough(), { method, url: '/api/stock-assistant/' + name, headers: { 'content-type': 'application/json' } })
    const res = Object.assign(new EventEmitter(), { setHeader() {}, writeHead(code) { this.status = code }, end(text) { this.writableEnded = true; this.text = text } })
    const flight = routes.get(req.url.split('?')[0])(req, res)
    if (payload !== undefined) req.end(JSON.stringify(payload))
    return { req, res, flight }
  }
  return { stop, request }
}
for (const mode of ['timeout', 'dispose']) test('未完成的入站读取在 ' + mode + ' 时结束且不派发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let calls = 0
  const { request, stop } = fixture({ routeTimeoutMs: () => 250, preferences() { calls++ } }); t.after(stop)
  const { req, res, flight } = request('preferences', 'POST')
  if (mode === 'dispose') stop(); else t.mock.timers.tick(250)
  await flush()
  assert.equal(res.status, mode === 'dispose' ? 503 : 504)
  req.end(JSON.stringify({ ...operation(), patch: {} })); await flight; await flush()
  assert.equal(calls, 0)
})

test('已接受偏好写超过回执期限后返回操作号，完成后跨代可查且不重写', async t => {
  const storage = memoryStorage(), opened = await storage.open(), entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const storageDomain = { open: () => ({ ...opened, table(name) { const table = opened.table(name); return { ...table, async update(...args) { entered.resolve(); await finish.promise; return table.update(...args) } } } }) }
  const app = await createApplication({ storageDomain, providers: [], env: {} })
  const { request, stop } = fixture({ ...app, routeTimeoutMs: () => 150 }); t.after(stop)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const input = { ...operation(), patch: { refreshSeconds: 30 } }
  const { res, flight } = request('preferences', 'POST', input)
  try {
    await entered.promise; t.mock.timers.tick(150); await flight
    assert.equal(res.status, 202); assert.deepEqual(JSON.parse(res.text).data, { operationId: input.operationId, status: 'pending' })
    const read = request('operation?operationId=' + input.operationId); await read.flight
    assert.equal(JSON.parse(read.res.text).data.status, 'pending')
    const duplicate = request('preferences', 'POST', input)
    finish.resolve(); await duplicate.flight; assert.equal(duplicate.res.status, 200)
  } finally { finish.resolve(); await app.close() }
  const next = await createApplication({ storageDomain, providers: [], env: {} }); t.after(() => next.close())
  assert.deepEqual(next.operation(input.operationId), { operationId: input.operationId, status: 'committed', result: { revision: 1, unchanged: false } })
  assert.equal((await next.preferences({ ...operation(), payload: input.patch })).revision, 1)
  assert.equal(storage.writes, 1)
})

test('接受后断开仅放弃 HTTP 等待，重连查询宿主不可确定的结果不重发', async t => {
  const storageDomain = memoryStorage(), ref = 'DSH_STOCK_TEST'
  storageDomain.maps.control.get('root').providers[0].credentialRef = ref
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(); let calls = 0
  const credentials = { async set() { calls++; entered.resolve(); await finish.promise; throw Error('fixture-private') }, unset() {}, resolve() {} }
  const app = await createApplication({ storageDomain, credentials, ...mockOptions })
  t.after(() => app.close())
  const { request, stop } = fixture(app); t.after(stop)
  const { serverEpoch, routingRevision } = app.snapshot()
  const input = { operationId: crypto.randomUUID(), expectedServerEpoch: serverEpoch, expectedRoutingRevision: routingRevision, ref, value: 'fixture-value' }
  const posted = request('credential', 'POST', input)
  try {
    await entered.promise; posted.res.destroyed = true; posted.res.emit('close'); await posted.flight
    assert.equal(posted.res.text, undefined)
    const pending = request('operation?operationId=' + input.operationId); await pending.flight
    assert.equal(JSON.parse(pending.res.text).data.status, 'pending')
  } finally { finish.resolve() }
  await flush()
  const read = request('operation?operationId=' + input.operationId); await read.flight
  const { data } = JSON.parse(read.res.text); assert.equal(data.status, 'unknown'); assert.equal(data.error.code, 'CREDENTIAL_OUTCOME_UNKNOWN')
  assert.equal(read.res.text.includes('fixture-'), false)
  const retry = request('credential', 'POST', input); await retry.flight
  assert.equal(retry.res.status, 503); assert.equal(calls, 1)
})

test('无变更不写盘，但同代可查；重复有效提交共用已落盘的结果即使通知失败', async t => {
  const storageDomain = memoryStorage()
  const app = await createApplication({ storageDomain, ...mockOptions, publish() { throw Error('notification failed') } }); t.after(() => app.close())
  const same = { ...operation(2), payload: { refreshSeconds: 15 } }
  await app.preferences(same)
  assert.deepEqual(app.operation(same.operationId).result, { revision: 0, unchanged: true }); assert.equal(storageDomain.writes, 0)
  const update = { ...operation(3), payload: { refreshSeconds: 30 } }
  const both = await Promise.all([app.preferences(update), app.preferences(update)])
  assert.deepEqual(both, [{ revision: 1, unchanged: false }, { revision: 1, unchanged: false }]); assert.equal(storageDomain.writes, 1)
  assert.equal(app.operation(update.operationId).status, 'committed')
  const stale = { ...operation(4), payload: { refreshSeconds: 60 } }
  await assert.rejects(app.preferences(stale), { code: 'REVISION_CONFLICT' })
  assert.equal(app.operation(stale.operationId).status, 'failed'); assert.equal(app.operation(stale.operationId).error.code, 'REVISION_CONFLICT')
})

test('派发前复查同步预算推导中发生的停止', async () => {
  let calls = 0
  const { request, stop } = fixture({ providerCheckTimeoutMs() { stop(); return 5000 }, providerCheck() { calls++ } })
  const check = request('provider-check', 'POST', {}); await check.flight
  assert.equal(check.res.status, 503); assert.equal(calls, 0)
})

test('凭据回执同代去重、内容冲突，普通关闭等待宿主且不在控制域保留凭据材料', async () => {
  const storageDomain = memoryStorage(), read = storageDomain.maps.control.get('root')
  read.providers[0].credentialRef = 'DSH_STOCK_TEST'
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(); let calls = 0
  const credentials = { async set() { calls++; entered.resolve(); await finish.promise }, unset() {}, resolve() {} }
  const app = await createApplication({ storageDomain, credentials, providers: [], env: {} })
  const input = { operationId: crypto.randomUUID(), expectedServerEpoch: app.snapshot().serverEpoch, ref: 'DSH_STOCK_TEST', value: 'placeholder-test-value' }
  const first = app.credential(input); const other = app.credential(input)
  try {
    await entered.promise
    await assert.rejects(app.credential({ ...input, value: 'different-test-value' }), { code: 'OPERATION_REUSED' })
    assert.deepEqual(app.operation(input.operationId), { operationId: input.operationId, status: 'pending' })
    const closing = app.close(); await flush(); assert.equal(storageDomain.closed, false)
    finish.resolve(); await Promise.all([first, other, closing]); assert.equal(calls, 1)
  } finally { finish.resolve(); await Promise.allSettled([first, other]); await app.close() }
  assert.equal(storageDomain.writes, 0)
  const next = await createApplication({ storageDomain, credentials, providers: [], env: {} })
  try { assert.equal(next.operation(input.operationId).status, 'unknown'); await assert.rejects(next.credential(input), { code: 'REVISION_CONFLICT' }) }
  finally { await next.close() }
})
