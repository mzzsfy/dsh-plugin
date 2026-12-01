import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const id = 'XSHG:equity:600519'
const ok = data => ({ ok: true, json: async () => ({ ok: true, data }) })
const failed = (code, retryAfterMs) => ({ ok: false, json: async () => ({ ok: false, error: { code, message: code, retryAfterMs } }) })
const flush = () => new Promise(resolve => setImmediate(resolve))
const snapshot = { serverEpoch: 'a', snapshotSeq: 1, routingRevision: 1, control: { revision: 1, routes: [], watchlist: { order: [], items: {} } }, routeSelections: {} }
const data = { ...snapshot, routeEpoch: 0, candles: [{ time: '2026-11-26', close: 1, open: 1, high: 1, low: 1 }] }

function page(t, respond) {
  let plugin, initialized = false
  const calls = []
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, Date, AbortController, crypto, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval })
  const runtime = plugin.__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }), subscribe: () => () => {} } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    bus: { publish() {}, subscribe: () => () => {} },
    tools: { createSnapshotRefresh: fn => ({ refresh() { if (initialized) return fn() }, dispose() {} }) },
    fetch: (url, { signal }) => {
      if (url.endsWith('/snapshot')) return ok(snapshot)
      calls.push({ signal, url })
      return respond(calls.length, signal)
    },
  })
  runtime.applySnapshot(snapshot)
  initialized = true
  t.after(() => runtime.dispose())
  const tick = async ms => { t.mock.timers.tick(ms); await flush() }
  return { runtime, calls, tick }
}

for (const period of ['1d', 'trend']) {
  test(`${period} 两个消费者共享请求，首人退出后幸存者仍能取到结果`, async t => {
    const gate = Promise.withResolvers()
    const { runtime, calls, tick } = page(t, () => gate.promise)
    const a = new AbortController(), b = new AbortController()
    const first = runtime.loadKline(id, period, false, a.signal)
    await tick(0)
    const second = runtime.loadKline(id, period, true, b.signal)
    await tick(0)
    assert.equal(calls.length, 1)
    a.abort()
    assert.equal(calls[0].signal.aborted, false)
    gate.resolve(ok(data))
    assert.equal(await first, undefined)
    assert.equal((await second).candles[0].close, 1)
  })
  test(`${period} 最后一位消费者离开即中止 fetch，忽略取消的迟到响应也不能落地`, async t => {
    const gate = Promise.withResolvers()
    const { runtime, calls, tick } = page(t, () => gate.promise)
    const owner = new AbortController()
    const pending = runtime.loadKline(id, period, false, owner.signal)
    await tick(0)
    owner.abort()
    assert.equal(calls[0].signal.aborted, true)
    assert.equal(await pending, undefined)
    gate.resolve(ok(data))
    await flush()
    assert.equal(runtime.getKlineResult(id, period)?.candles, undefined)
  })
}

test('日K只把清洗后的有效柱同时交给图表和当前状态', async t => {
  const { runtime, tick } = page(t, () => ok({ ...data, candles: [data.candles[0], { time: '2026-11-27', close: 2 }] }))
  const pending = runtime.loadKline(id, '1d')
  await tick(0)
  assert.equal((await pending).candles.length, 1)
  assert.deepEqual(Array.from(runtime.getKlineResult(id, '1d').candles, row => row.time), ['2026-11-26'])
})

for (const errors of [['ROUTE_CONFLICT', 'RATE_LIMIT'], ['NETWORK', 'ROUTE_CONFLICT']]) {
  test(`日K遇 ${errors.join('→')} 时整个意图只补发一次图表请求`, async t => {
    const { runtime, calls, tick } = page(t, index => failed(errors[index - 1] || 'NO_ROUTE', 8_000))
    const result = runtime.loadKline(id, '1d')
    const rejected = assert.rejects(result, { code: errors[1] })
    for (const step of [0, 0, 8_000, 0, 8_000, 0]) await tick(step)
    await rejected
    assert.equal(calls.length, 2)
  })
}

for (const period of ['1d', 'trend']) {
  test(`${period} 暂停期间自动读取停止，手动点击仍可读取`, async t => {
    const { runtime, calls, tick } = page(t, () => ok(data))
    runtime.setPaused(true)
    await runtime.loadKline(id, period)
    assert.equal(calls.length, 0)
    const manual = runtime.loadKline(id, period, true)
    await tick(0)
    assert.equal((await manual).candles[0].close, 1)
    assert.equal(calls.length, 1)
  })
}

test('分时手动重试在服务端等待窗口内保留错误并且零请求，到点才允许一次', async t => {
  const { runtime, calls, tick } = page(t, index => index === 1 ? failed('RATE_LIMIT', 90_000) : ok(data))
  await runtime.loadTrend(id)
  await tick(89_999)
  assert.equal((await runtime.retryTrend(id)).errorCode, 'RATE_LIMIT')
  assert.equal(calls.length, 1)
  await tick(1)
  assert.equal((await runtime.retryTrend(id)).candles.length, 1)
  assert.equal(calls.length, 2)
})

test('日K退避时消费者退出，重开和强刷都不能抢跑服务端窗口', async t => {
  const { runtime, calls, tick } = page(t, index => index === 1 ? failed('RATE_LIMIT', 8_000) : ok(data))
  const owner = new AbortController()
  const pending = runtime.loadKline(id, '1d', false, owner.signal)
  await tick(0)
  owner.abort()
  assert.equal(await pending, undefined)
  await tick(7_999)
  const retry = runtime.loadKline(id, '1d', true)
  await tick(0)
  assert.equal(calls.length, 1)
  await tick(1)
  await tick(0)
  await retry
  assert.equal(calls.length, 2)
})
