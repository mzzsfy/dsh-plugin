import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const files = await Promise.all(['../../dsh-common-tools/src/client.js', '../src/client.js'].map(path => readFile(new URL(path, import.meta.url), 'utf8')))
const flush = () => new Promise(resolve => setImmediate(resolve))
const snapshot = seq => ({ serverEpoch: 'fixture', snapshotSeq: seq, routingRevision: 1, control: { revision: 1, watchlist: { items: {}, order: [] } }, routeSelections: {}, quotes: {} })
const ok = data => Response.json({ ok: true, data })
function mount(t, fetch, active = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  const modules = {}, doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const window = { __ModuleLoader__: { load({ id, factory }) { modules[id] = factory(name => modules[name] || {}) } } }
  const sandbox = vm.createContext({ window, console, crypto, AbortController, URLSearchParams, TextEncoder, Date, setTimeout, clearTimeout, setInterval, clearInterval })
  for (const source of files) vm.runInContext(source, sandbox)
  let notifyLayout, notifyBus, reset
  const runtime = modules['@mzzsfy/dsh-stock-assistant'].__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: active ? 'stock-assistant' : 'other' }), subscribe(fn) { notifyLayout = fn; return () => {} } } },
    bus: { publish() {}, subscribe(fn, options) { notifyBus = fn; reset = options.onReset; return () => {} } },
    tools: modules['@mzzsfy/dsh-common-tools'], document: doc, fetch,
  })
  t.after(() => runtime.dispose())
  return { runtime, invalidate: () => notifyBus({ type: 'invalidate' }), reset, select(value) { active = value; notifyLayout() }, hide(value) { doc.visibilityState = value ? 'hidden' : 'visible'; doc.dispatchEvent(new Event('visibilitychange')) } }
}

test('无可见消费者时失效风暴不发快照，恢复后只对账一次；可见浮窗继续接收失效', async t => {
  const calls = []
  const page = mount(t, async url => { calls.push(url); return ok(snapshot(calls.length)) })
  for (let i = 0; i < 10; i++) page.invalidate()
  await flush()
  assert.equal(calls.length, 0)
  page.select(true); await flush()
  assert.equal(calls.length, 1)
  page.select(false); page.invalidate(); t.mock.timers.tick(1000); await flush()
  assert.equal(calls.length, 1)
  page.runtime.setFloatingOpen(true); await flush()
  assert.equal(calls.length, 2)
  page.hide(true); page.invalidate(); t.mock.timers.tick(1000); await flush()
  assert.equal(calls.length, 2)
  page.hide(false); await flush()
  assert.equal(calls.length, 3)
})

test('同飞读取可 await；要新鲜结果的调用共用限频后的末尾读取', async t => {
  const flights = []
  const page = mount(t, (_url, options) => { const flight = Promise.withResolvers(); flights.push({ ...flight, signal: options.signal, at: Date.now() }); return flight.promise }, true)
  assert.equal(flights.length, 1)
  const first = page.runtime.loadPageSnapshot(), next = page.runtime.loadPageSnapshot({ fresh: true })
  page.invalidate(); const alsoNext = page.runtime.loadPageSnapshot({ fresh: true })
  flights[0].resolve(ok(snapshot(1))); assert.equal((await first).snapshotSeq, 1)
  await flush(); t.mock.timers.tick(999); assert.equal(flights.length, 1)
  t.mock.timers.tick(1); assert.equal(flights.length, 2)
  flights[1].resolve(ok(snapshot(2))); assert.equal((await next).snapshotSeq, 2); assert.equal((await alsoNext).snapshotSeq, 2)
  await flush(); t.mock.timers.tick(5000); assert.equal(flights.length, 2)
})

test('等待末尾刷新时退出消费者，立即释放等待、取消在飞并拒绝迟到数据', async t => {
  const held = Promise.withResolvers(); let signal
  const page = mount(t, (_url, options) => { signal = options.signal; return held.promise }, true)
  const queued = page.runtime.loadPageSnapshot({ fresh: true })
  page.hide(true); assert.ok(signal.aborted); assert.equal(await queued, undefined)
  held.resolve(ok(snapshot(1))); await flush(); assert.equal(page.runtime.getSnapshot().data, null)
})

test('旧传输忽略取消时，重新显示仍可立即对账而不等待旧响应', async t => {
  const old = Promise.withResolvers(), calls = []
  const page = mount(t, (url, { signal }) => { calls.push(signal); return calls.length === 1 ? old.promise : ok(snapshot(2)) }, true)
  page.hide(true); await flush(); t.mock.timers.tick(1000); page.hide(false); await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].aborted, true)
  assert.equal(page.runtime.getSnapshot().data.snapshotSeq, 2)
  old.resolve(ok(snapshot(1))); await flush()
  assert.equal(page.runtime.getSnapshot().data.snapshotSeq, 2)
})

test('新鲜读取未能确认本页基线时，不用内存快照冒充服务端确认', async t => {
  const { runtime } = mount(t, () => ok(snapshot(1)), true)
  runtime.applySnapshot(snapshot(2))
  assert.equal(await runtime.loadPageSnapshot(), undefined)
  assert.equal(runtime.getSnapshot().data.snapshotSeq, 2)
})

test('总线重置中止可重建请求并保留持久写及操作查询', async t => {
  const calls = []
  const page = mount(t, (url, { signal }) => { const reply = Promise.withResolvers(); calls.push({ url, signal, reply }); return reply.promise })
  const paths = ['/watchlist', '/preferences', '/configuration', '/credential', '/operation?operationId=fixture', '/refresh', '/kline?period=1d']
  const all = paths.map(path => page.runtime.api(path, path.includes('?') ? 'GET' : 'POST').catch(error => error))
  page.reset()
  assert.deepEqual(calls.map(c => c.signal.aborted), [false, false, false, false, false, true, true])
  calls.forEach(c => c.reply.resolve(ok('done'))); await Promise.all(all)
})

test('坏快照不能淘汰正确宿主，下一份有效快照能恢复', async t => {
  const replies = [snapshot(1), {}, { ...snapshot(2), serverEpoch: {} }, snapshot(2)]
  const { runtime } = mount(t, () => ok(replies.shift()), true)
  await runtime.loadPageSnapshot(); await flush()
  for (const seq of [1, 1, 2]) {
    t.mock.timers.tick(1000); const data = await runtime.loadPageSnapshot({ fresh: true }); await flush()
    assert.equal(data?.snapshotSeq, seq === 1 ? undefined : 2)
    assert.equal(runtime.getSnapshot().data.snapshotSeq, seq)
    assert.equal(Boolean(runtime.getSnapshot().dataError), seq === 1)
  }
})

for (const status of [401, 403]) test(`宿主明确返回 ${status} 时不查询未知操作`, async t => {
  const calls = []
  const { runtime } = mount(t, url => { calls.push(url); return new Response('rejected', { status }) })
  await assert.rejects(runtime.mutate('add', {}), { code: status === 401 ? 'AUTH_REQUIRED' : 'FORBIDDEN' })
  assert.equal(calls.length, 1)
  assert.equal(runtime.getSnapshot().pendingWrites.length, 0)
})

test('离开搜索页清除防抖；隐藏页面取消在飞搜索且不再远程补查', async t => {
  const calls = [], held = Promise.withResolvers()
  const page = mount(t, (url, { signal }) => {
    if (url.endsWith('/snapshot')) return ok(snapshot(1))
    calls.push(signal); return held.promise
  }, true)
  const { runtime } = page; await runtime.loadPageSnapshot()
  runtime.updateView({ view: 'search' }); runtime.search('600519'); runtime.updateView({ view: 'list' })
  t.mock.timers.tick(400); assert.equal(calls.length, 0)
  runtime.updateView({ view: 'search' }); runtime.search('000001'); t.mock.timers.tick(400)
  assert.equal(calls.length, 1); page.hide(true); assert.equal(calls[0].aborted, true)
  held.resolve(ok({ routingRevision: 1, items: [] })); await flush(); assert.equal(calls.length, 1)
})

test('搜索中改词后隐藏，恢复时只补查当前关键词且不保留上次候选', async t => {
  const terms = []
  const page = mount(t, url => {
    if (url.endsWith('/snapshot')) return ok(snapshot(1))
    const q = new URL(url, 'http://fixture').searchParams.get('q'); terms.push(q)
    return ok({ routingRevision: 1, items: [{ id: q }] })
  }, true)
  const { runtime } = page; await runtime.loadPageSnapshot()
  runtime.updateView({ view: 'search' }); runtime.search('600519'); t.mock.timers.tick(300); await flush()
  assert.equal(runtime.getSnapshot().candidates[0]?.id, '600519')
  runtime.search('000001'); page.hide(true); t.mock.timers.tick(500)
  assert.equal(runtime.getSnapshot().candidates.length, 0)
  page.hide(false); t.mock.timers.tick(300); await flush()
  assert.equal(runtime.getSnapshot().candidates[0]?.id, '000001')
  assert.deepEqual(terms, ['600519', '600519', '000001', '000001'])
})

test('预取消请求零出包；传输失败、坏 JSON 与读取截断分开识别', async t => {
  const replies = [() => { throw new TypeError('Failed to fetch') }, () => new Response('{', { status: 200 }), () => ({ status: 200, ok: true, json: async () => { throw new TypeError('terminated') } }), () => Response.json(null)]
  const { runtime } = mount(t, () => replies.shift()())
  await assert.rejects(runtime.api('/kline', 'GET', undefined, AbortSignal.abort()), { code: 'CANCELLED' })
  assert.equal(replies.length, 4)
  for (const code of ['NETWORK', 'INVALID_RESPONSE', 'INVALID_RESPONSE', 'INVALID_RESPONSE']) await assert.rejects(runtime.api('/kline'), { code })
})
