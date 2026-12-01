import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))
const ok = (data, status = 200) => Response.json({ ok: true, data }, { status })
const fixture = (revision = 1) => ({ serverEpoch: 'fixture', snapshotSeq: revision, routingRevision: 4, control: { revision, providers: [], routes: [], preferences: {}, watchlist: { items: {}, order: [] } }, quotes: {}, routeSelections: {} })
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
function storage() {
  const entries = new Map()
  return { getItem: key => entries.get(key) ?? null, setItem: (key, text) => entries.set(key, text), removeItem: key => entries.delete(key), dump: () => [...entries.values()].join('') }
}
function mount(t, handler, store = storage(), timers = {}) {
  let plugin
  const window = { sessionStorage: store, __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({})) } } }
  vm.runInNewContext(source, { window, sessionStorage: store, crypto, AbortController, URLSearchParams, Date, setTimeout, clearTimeout, setInterval, clearInterval, ...timers })
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const calls = []
  const runtime = plugin.__testing.createPageRuntime({ document,
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }), subscribe: () => () => {} } },
    bus: { publish() {}, subscribe: () => () => {} }, tools: { createSnapshotRefresh: fn => ({ refresh: fn, dispose() {} }) },
    fetch: (url, opts) => {
      const target = new URL(url, 'http://fixture.invalid'), path = target.pathname.split('/').at(-1)
      const call = { path, method: opts.method, body: opts.body && JSON.parse(opts.body), id: target.searchParams.get('operationId'), signal: opts.signal }
      calls.push(call)
      return handler(call) ?? ok(fixture())
    },
  })
  t.after(() => runtime.dispose())
  return { runtime, calls, store, document }
}

for (const [path, invoke, result] of [
  ['watchlist', runtime => runtime.mutate('remove', { securityId: 'XSHG:equity:600519' }), { revision: 2, unchanged: false }],
  ['preferences', runtime => runtime.preferences({ refreshSeconds: 30 }), { revision: 2, unchanged: false }],
  ['configuration', runtime => runtime.configuration({ providers: [], routes: [] }), { revision: 2, unchanged: true }],
  ['credential', runtime => runtime.saveCredential({ ref: 'FIXTURE_REF', value: 'fixture-only', providers: [], routes: [] }), { ref: 'FIXTURE_REF', present: true }],
]) {
  test(`${path}：202 不作成功；查询原 ID 已提交后才读取快照并完成`, async t => {
    const lookup = Promise.withResolvers(), fresh = Promise.withResolvers()
    let writing = false
    const { runtime, calls } = mount(t, call => {
      if (call.method === 'POST') { writing = true; return ok({ operationId: call.body.operationId, status: 'pending' }, 202) }
      if (call.path === 'operation') return lookup.promise
      if (call.path === 'snapshot' && writing) return fresh.promise
    })
    await flush(); calls.length = 0
    let done = false
    const work = invoke(runtime).finally(() => { done = true }); work.catch(() => {})
    await flush()
    assert.deepEqual(calls.map(c => c.path), [path, 'operation'])
    assert.match(calls[0].body.operationId, uuid); assert.equal(calls[1].id, calls[0].body.operationId)
    assert.equal(done, false)
    lookup.resolve(ok({ operationId: calls[1].id, status: 'committed', result })); await flush()
    assert.deepEqual(calls.map(c => c.path), [path, 'operation', 'snapshot']); assert.equal(done, false)
    fresh.resolve(ok(fixture(2))); await work
    assert.equal(runtime.getSnapshot().data.control.revision, 2)
    if (path === 'watchlist') assert.equal(runtime.getSnapshot().undo.removeOperationId, calls[0].body.operationId)
  })
}

test('断线与未知结果跨页面刷新保留原 ID；同类重试与恢复查询单飞，不把旧凭据结果冒充新保存', async t => {
  const store = storage(); let original, writes = 0
  const first = mount(t, call => {
    if (call.path === 'credential') { writes++; original = call.body.operationId; throw new TypeError('连接断开') }
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'unknown' })
  }, store)
  await flush()
  const save = (page, value) => page.runtime.saveCredential({ ref: 'PRIVATE_REF', value, providers: [], routes: [] })
  await assert.rejects(save(first, 'PRIVATE_VALUE'), /未知|未确认|无法确认/)
  assert.match(store.dump(), new RegExp(original)); assert.doesNotMatch(store.dump(), /PRIVATE_REF|PRIVATE_VALUE/)
  first.runtime.dispose()
  const held = Promise.withResolvers()
  const next = mount(t, call => {
    if (call.method === 'POST') { writes++; return ok({ ref: 'PRIVATE_REF', present: true }) }
    if (call.path === 'operation') return held.promise
  }, store)
  await flush()
  const resumed = next.runtime.reconcileWrites()
  const retry = save(next, 'DIFFERENT_VALUE'); retry.catch(() => {})
  const duplicate = next.runtime.reconcileWrites(); await flush()
  assert.deepEqual(next.calls.filter(c => c.path === 'operation').map(c => c.id), [original]); assert.equal(writes, 1)
  held.resolve(ok({ operationId: original, status: 'committed', result: { ref: 'PRIVATE_REF', present: true } }))
  await Promise.all([resumed, duplicate]); await assert.rejects(retry, /此前|上次|上一笔/)
  assert.equal(writes, 1); assert.doesNotMatch(store.dump(), new RegExp(original))
})

test('查询失败是明确失败，下一次有意提交生成不同 ID', async t => {
  let failing = true
  const { runtime, calls, store } = mount(t, call => {
    if (call.path === 'preferences') return failing ? ok({ operationId: call.body.operationId, status: 'pending' }, 202) : ok({ revision: 2 })
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'failed', error: { code: 'STORAGE_WRITE_FAILED', message: '存储拒绝写入' } })
  })
  await flush(); await assert.rejects(runtime.preferences({ refreshSeconds: 30 }), { code: 'STORAGE_WRITE_FAILED' })
  assert.equal(runtime.getSnapshot().error, '存储拒绝写入'); failing = false
  await runtime.preferences({ refreshSeconds: 30 })
  const posts = calls.filter(c => c.method === 'POST'); assert.equal(posts.length, 2); assert.notEqual(posts[0].body.operationId, posts[1].body.operationId)
  assert.doesNotMatch(store.dump(), new RegExp(posts[0].body.operationId))
})

test('重试待确认凭据时，即使数据源草稿有变化也只对账，不触发前置配置写入', async t => {
  const { runtime, calls } = mount(t, call => {
    if (call.method === 'POST') return ok({ operationId: call.body.operationId, status: 'pending' }, 202)
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'unknown' })
  })
  await flush()
  const submit = providers => runtime.saveCredential({ ref: 'FIXTURE_REF', value: 'fixture-only', providers, routes: [] })
  await assert.rejects(submit([]), { code: 'WRITE_UNCONFIRMED' })
  await assert.rejects(submit([{ id: 'different' }]), { code: 'WRITE_UNCONFIRMED' })
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.path), ['credential'])
})

test('凭据存储返回 503 CREDENTIAL_OUTCOME_UNKNOWN，重试仍然只查询原编号', async t => {
  const { runtime, calls, store } = mount(t, call => {
    if (call.path === 'credential') return Response.json({ ok: false, error: { code: 'CREDENTIAL_OUTCOME_UNKNOWN', message: '无法确认存储结果' } }, { status: 503 })
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'unknown' })
  })
  await flush()
  const submit = () => runtime.saveCredential({ ref: 'FIXTURE_REF', value: 'fixture-only', providers: [], routes: [] })
  await assert.rejects(submit(), { code: 'WRITE_UNCONFIRMED' }); await assert.rejects(submit(), { code: 'WRITE_UNCONFIRMED' })
  const posts = calls.filter(c => c.method === 'POST'); assert.equal(posts.length, 1)
  assert.deepEqual(calls.filter(c => c.path === 'operation').map(c => c.id), [posts[0].body.operationId, posts[0].body.operationId])
  assert.match(store.dump(), new RegExp(posts[0].body.operationId))
})

test('持久写 HTTP 超时后立即查询原编号，已提交结果独立于快照可用性', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let writing = false
  const { runtime, calls, store } = mount(t, call => {
    if (call.path === 'preferences') {
      writing = true
      return new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true }))
    }
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'committed', result: { revision: 2, unchanged: false } })
    if (call.path === 'snapshot' && writing) throw new TypeError('无法读取快照')
  })
  await flush(); calls.length = 0
  const saving = runtime.preferences({ refreshSeconds: 30 })
  t.mock.timers.tick(11 * 1000); await saving
  assert.deepEqual(calls.map(c => c.path), ['preferences', 'operation', 'snapshot']); assert.equal(calls[0].body.operationId, calls[1].id)
  assert.ok(runtime.getSnapshot().dataError); assert.equal(runtime.getSnapshot().error, ''); assert.equal(store.dump(), '')
})

test('待确认写入退避期间销毁页面，此后零请求并保留恢复编号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { runtime, calls, store } = mount(t, call => {
    if (call.path === 'watchlist') return ok({ operationId: call.body.operationId, status: 'pending' }, 202)
    if (call.path === 'operation') return ok({ operationId: call.id, status: 'pending' })
  })
  await flush(); calls.length = 0
  await assert.rejects(runtime.mutate('add', { securityId: 'XSHG:equity:600519' }), { code: 'WRITE_UNCONFIRMED' })
  t.mock.timers.tick(2 * 1000); await flush()
  assert.deepEqual(calls.map(c => c.path), ['watchlist', 'operation', 'operation'])
  runtime.dispose(); t.mock.timers.tick(60 * 1000); await flush()
  assert.equal(calls.length, 3); assert.match(store.dump(), new RegExp(calls[0].body.operationId))
})

test('浏览器拒绝记录待确认编号时，在发送 POST 之前报告失败', async t => {
  const store = storage(); store.setItem = () => { throw new Error('QuotaExceededError') }
  const { runtime, calls } = mount(t, () => undefined, store)
  await flush()
  await assert.rejects(runtime.preferences({ refreshSeconds: 30 }), /未发送/)
  assert.equal(calls.some(c => c.method === 'POST'), false); assert.equal(runtime.getSnapshot().pendingWrites.length, 0)
})

test('人工结束追踪仅作用于未知结果，随后不发任何 POST', async t => {
  const { runtime, calls, store } = mount(t, call => {
    if (call.path === 'watchlist') return ok({ operationId: call.body.operationId, status: 'pending' }, 202)
    if (call.path === 'operation') return ok({ operationId: crypto.randomUUID(), status: 'committed', result: { revision: 2 } })
  })
  await flush(); await assert.rejects(runtime.mutate('add', { securityId: 'XSHG:equity:600519' }), { code: 'WRITE_UNCONFIRMED' })
  const [{ id, status }] = runtime.getSnapshot().pendingWrites; assert.equal(status, 'unknown')
  const before = calls.length
  runtime.stopTrackingWrite(id); await runtime.reconcileWrites()
  assert.equal(store.dump(), ''); assert.equal(runtime.getSnapshot().pendingWrites.length, 0); assert.equal(calls.length, before)
})

test('配置已提交但新鲜快照失败：不得根据旧路由继续写入凭据', async t => {
  let written = false
  const { runtime, calls } = mount(t, call => {
    if (call.path === 'configuration') { written = true; return ok({ revision: 2 }) }
    if (written && call.path === 'snapshot') throw new TypeError('断线')
  })
  await flush(); await assert.rejects(runtime.saveCredential({ ref: 'FIXTURE_REF', value: 'fixture-only', providers: [{ id: 'new' }], routes: [] }), /配置已保存.*凭据未/)
  assert.equal(calls.filter(c => c.path === 'credential').length, 0)
})
