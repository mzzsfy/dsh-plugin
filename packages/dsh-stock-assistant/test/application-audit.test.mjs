import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createApplication } from '../src/application.mjs'
import { makeSecurity, StockError } from '../src/market-model.mjs'
import { initialControl } from '../src/schemas.mjs'
import { memoryStorage, operation, provider, route, syncCatalog, waitForCatalog } from './helpers.mjs'

const market = 'XSHG'
const security = makeSecurity(market, '600519', '贵州茅台')
const BASE_TIME = Date.parse('2026-11-16T02:00:00Z')
const MINUTE = 60 * 1000
const source = (id, quotaGroup = id) => ({ ...provider(id, 'fixture'), credentialRef: null, quotaGroup })

async function setup(t, { providers = [source('primary'), source('spare')], routes, methods, probe, fetch = async () => assert.fail('意外回源'), timers }) {
  let time = BASE_TIME
  const storageDomain = memoryStorage()
  storageDomain.maps.control.set('root', { ...initialControl(), providers, routes })
  const adapter = {
    descriptor: { adapterId: 'fixture', capabilities: Object.keys(methods), markets: [market], instruments: ['equity'], maxQuoteBatch: 20 },
    probe: probe ?? (async ({ capability }) => ({ status: 'ready', capability })),
    ...methods,
  }
  const app = await createApplication({ storageDomain, providers: [adapter], env: {}, now: () => time, fetch, timers })
  t.after(() => app.close())
  return { app, advance: ms => { time += ms } }
}

const klineRoute = route('primary', market, 'kline')
const query = { securityId: security.id, period: '1d' }
const klinePayload = (providerInstanceId, close) => ({ providerInstanceId, candles: [{ time: '2026-11-16', close }] })
const epochOf = result => ({ serverEpoch: result.serverEpoch, routingRevision: result.routingRevision, routeEpoch: result.routeEpoch })

for (const period of ['1d', '1w', '1M']) {
  test(`${period} K线在手动换代后重拉，同源缓存不串代`, { timeout: 2000 }, async t => {
    let calls = 0
    const { app, advance } = await setup(t, {
      routes: [klineRoute], methods: { async kline({ providerInstanceId }) { return klinePayload(providerInstanceId, ++calls) } },
    })
    const input = { ...query, period }
    const snap = app.snapshot()
    const first = await app.kline(input)
    advance(1000)
    await app.routeSelection({ routeId: klineRoute.id, target: 'primary', expectedRoutingRevision: 0, expectedRouteEpoch: 0 })
    advance(1000)
    const second = await app.kline(input)
    assert.equal(second.candles[0].close, 2)
    assert.deepEqual(epochOf(first), { serverEpoch: snap.serverEpoch, routingRevision: 0, routeEpoch: 0 })
    assert.deepEqual(epochOf(second), { serverEpoch: snap.serverEpoch, routingRevision: 0, routeEpoch: 1 })
    assert.deepEqual(await app.kline(input), second)
  })
}

for (const rejects of [false, true]) {
  test(`在飞旧配置 K线${rejects ? '错误' : '成功'}不改写新代路由计数和缓存`, { timeout: 2000 }, async t => {
    const entered = Promise.withResolvers(), delayed = Promise.withResolvers()
    let calls = 0
    const { app, advance } = await setup(t, { routes: [klineRoute], methods: { async kline({ providerInstanceId }) {
      if (++calls === 1) { entered.resolve(); await delayed.promise; if (rejects) throw Error('旧来源断网'); return klinePayload(providerInstanceId, 1) }
      if (calls === 3) throw Error('新来源断网')
      return klinePayload(providerInstanceId, 2)
    } } })
    const old = app.kline(query)
    old.catch(() => {})
    await entered.promise
    try {
      await app.configuration({ ...operation(), payload: { providers: [source('primary', 'new-group')], routes: [klineRoute] } })
      const fresh = await app.kline(query)
      advance(1000)
      await assert.rejects(app.kline({ ...query, force: '1' }), { code: 'NETWORK' })
      assert.equal(app.snapshot().routeSelections[klineRoute.id].failures, 1)
      delayed.resolve()
      await assert.rejects(old, { code: 'ROUTE_CONFLICT' })
      assert.equal(app.snapshot().routeSelections[klineRoute.id].failures, 1)
      assert.deepEqual(await app.kline(query), fresh)
      assert.equal(calls, 3)
    } finally { delayed.resolve() }
  })
}

test('本地截止时间耗尽不推进 K 线路由故障计数，也不派发备源', { timeout: 2000 }, async t => {
  const calls = []
  const { app, advance } = await setup(t, {
    routes: [{ ...klineRoute, fallbackInstanceIds: ['spare'], failoverMode: 'network' }],
    methods: { async kline({ providerInstanceId }) {
      calls.push(providerInstanceId)
      if (providerInstanceId === 'spare') return klinePayload(providerInstanceId, 2)
      if (calls.length === 1) throw Error('主源断网')
      throw new StockError('TIMEOUT', '请求截止时间已过', 504, { local: true })
    } },
  })
  await app.kline({ ...query, force: '1' })
  advance(MINUTE)
  await assert.rejects(app.kline({ ...query, force: '1' }), { code: 'TIMEOUT', local: true })
  assert.equal(app.snapshot().routeSelections[klineRoute.id].failures, 1)
  assert.deepEqual(calls, ['primary', 'spare', 'primary'])
})

test('K线第三轮真正切到备源后使用新代次，并可复用切换轮的缓存', { timeout: 2000 }, async t => {
  let calls = 0
  const { app, advance } = await setup(t, {
    routes: [{ ...klineRoute, fallbackInstanceIds: ['spare'], failoverMode: 'network' }],
    methods: { async kline({ providerInstanceId }) {
      calls++
      if (providerInstanceId === 'primary') throw Error('主源断网')
      return klinePayload(providerInstanceId, calls)
    } },
  })
  const rounds = []
  for (let i = 0; i < 3; i++) {
    rounds.push(await app.kline({ ...query, force: '1' }))
    advance(MINUTE)
  }
  assert.deepEqual(rounds.map(r => r.routeEpoch), [0, 0, 1])
  assert.deepEqual(rounds.map(r => r.source), ['spare', 'spare', 'spare'])
  assert.deepEqual(await app.kline(query), rounds[2])
  assert.equal(calls, 6)
})

for (const status of [429, 503]) {
  test(`分时 ${status} 经备源成功后保留主源冷却，其他能力照常可用`, { timeout: 2000 }, async t => {
    const upstream = [], retry = 10 * MINUTE
    const trend = { ...route('primary', market, 'trend'), fallbackInstanceIds: ['spare'], failoverMode: 'network' }
    const { app, advance } = await setup(t, {
      routes: [trend, klineRoute],
      methods: {
        async trend({ providerInstanceId }, ctx) {
          await ctx.fetch(`https://fixture.invalid/${providerInstanceId}`, { signal: ctx.signal })
          return { providerInstanceId, complete: true, candles: [{ time: '10:00', at: Math.floor(ctx.now() / 1000), close: 10 }] }
        },
        async kline({ providerInstanceId }) { return klinePayload(providerInstanceId, 8) },
      },
      async fetch(url) {
        const id = new URL(url).pathname.slice(1)
        upstream.push(id)
        if (upstream.length === 1) return new Response(null, { status, headers: { 'Retry-After': String(retry / 1000) } })
        return new Response(null, { status: 200 })
      },
    })
    const request = () => app.kline({ ...query, period: 'trend' })
    assert.equal((await request()).source, 'spare')
    advance(1000)
    assert.equal((await app.kline(query)).source, 'primary')
    advance(MINUTE - 1000)
    assert.equal((await request()).source, 'spare')
    assert.equal(app.snapshot().routeSelections[trend.id].providerInstanceId, 'primary')
    assert.deepEqual(upstream, ['primary', 'spare', 'spare'])
    advance(retry - MINUTE)
    assert.equal((await request()).source, 'primary')
  })
}

test('手动回主源和来源检查均跳过仍在冷却的分时源', { timeout: 2000 }, async t => {
  const checked = [], trend = route('primary', market, 'trend')
  const providers = [source('primary')]
  const { app, advance } = await setup(t, {
    providers, routes: [trend],
    methods: { async trend() { throw new StockError('RATE_LIMIT', '分时限流', 429, { retryAfterMs: 10 * MINUTE }) } },
    async probe({ capability }) { checked.push(capability); return { status: 'ready', capability } },
  })
  await assert.rejects(app.kline({ ...query, period: 'trend' }), { code: 'RATE_LIMIT' })
  advance(MINUTE)
  const back = { routeId: trend.id, target: 'primary', expectedRoutingRevision: 0, expectedRouteEpoch: 0 }
  const selection = await app.routeSelection(back).catch(e => e)
  const { checks } = await app.providerCheck({ providers, routes: [trend], capabilities: ['trend'] })
  assert.deepEqual(checked, [])
  assert.equal(selection.code, 'RATE_LIMIT')
  assert.equal(selection.retryAfterMs, 9 * MINUTE)
  assert.equal(checks[0].error.code, 'RATE_LIMIT')
  assert.equal(checks[0].error.retryAfterMs, 9 * MINUTE)
  assert.equal(app.snapshot().routeSelections[trend.id].routeEpoch, 0)
  advance(9 * MINUTE)
  assert.equal((await app.routeSelection(back)).routeSelections[trend.id].routeEpoch, 1)
  assert.deepEqual(checked, ['trend'])
})

for (const fromSelection of [true, false]) {
  test(`${fromSelection ? '手动回主源' : '手动来源检查'}实际收到限流后，其他分时入口遵循同一冷却`, { timeout: 2000 }, async t => {
    let probes = 0, dataCalls = 0
    const trend = route('primary', market, 'trend'), providers = [source('primary')]
    const { app, advance } = await setup(t, {
      providers, routes: [trend],
      methods: { async trend({ providerInstanceId }) { dataCalls++; return { providerInstanceId, candles: [] } } },
      async probe() { probes++; throw new StockError('RATE_LIMIT', '分时限流', 429, { retryAfterMs: 10 * MINUTE }) },
    })
    const back = { routeId: trend.id, target: 'primary', expectedRoutingRevision: 0, expectedRouteEpoch: 0 }
    const check = () => app.providerCheck({ providers, routes: [trend], capabilities: ['trend'] })
    if (fromSelection) await assert.rejects(app.routeSelection(back), { code: 'RATE_LIMIT' })
    else assert.equal((await check()).checks[0].error.code, 'RATE_LIMIT')
    advance(MINUTE)
    await assert.rejects(app.kline({ ...query, period: 'trend' }), { code: 'RATE_LIMIT', retryAfterMs: 9 * MINUTE })
    assert.equal(probes, 1)
    assert.equal(dataCalls, 0)
  })
}

test('排队的手动回主源在配置换代后不再派发旧探针', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  const probes = []
  const providers = [source('primary')]
  const trend = route('primary', market, 'trend')
  const { app, advance } = await setup(t, {
    providers, routes: [trend], methods: { async trend() { return { candles: [] } } },
    async probe({ capability }) { probes.push(capability); entered.resolve(); await pending.promise; return { status: 'ready', capability } },
  })
  const checking = app.providerCheck({ providers, routes: [trend], capabilities: ['trend'] })
  await entered.promise
  const switching = app.routeSelection({ routeId: trend.id, target: 'primary', expectedRoutingRevision: 0, expectedRouteEpoch: 0 })
  switching.catch(() => {})
  try {
    await app.configuration({ ...operation(), payload: { providers: [source('primary', 'other-group')], routes: [trend] } })
    pending.resolve()
    await checking
    advance(1000)
    const error = await switching.catch(e => e)
    assert.deepEqual(probes, ['trend'])
    assert.equal(error.code, 'ROUTE_CONFLICT')
    assert.equal(app.snapshot().routeSelections[trend.id].routeEpoch, 0)
  } finally { pending.resolve() }
})

test('主源收到限流后，已排队的另一分时键也由备源承接', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  const calls = []
  const trend = { ...route('primary', market, 'trend'), fallbackInstanceIds: ['spare'], failoverMode: 'network' }
  const { app, advance } = await setup(t, {
    routes: [trend],
    methods: { async trend({ providerInstanceId, limit }, ctx) {
      await ctx.fetch(`https://fixture.invalid/${providerInstanceId}/${limit}`, { signal: ctx.signal })
      if (limit === 250) advance(1000)
      return { providerInstanceId, candles: [] }
    } },
    async fetch(url) {
      const path = new URL(url).pathname
      calls.push(path)
      if (path === '/primary/250') { entered.resolve(); return pending.promise }
      return new Response(null, { status: 200 })
    },
  })
  const request = limit => app.kline({ ...query, period: 'trend', limit })
  const first = request(250)
  await entered.promise
  const queued = request(500)
  try {
    await nextTurn()
    advance(1000)
    pending.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '600' } }))
    assert.equal((await first).source, 'spare')
    assert.equal((await queued).source, 'spare')
    assert.deepEqual(calls, ['/primary/250', '/spare/250', '/spare/500'])
  } finally { pending.resolve(new Response(null)) }
})

for (const stale of [false, true]) {
  test(`浏览${stale ? '过期' : '冷启动'}目录不会让装饰指数占用同额度组`, { timeout: 2000 }, async t => {
    const calls = [], refreshing = Promise.withResolvers(), pending = Promise.withResolvers()
    let usesNetwork = false
    const { app, advance } = await setup(t, {
      providers: [source('primary', 'shared'), source('spare', 'shared')],
      routes: [route('primary', market, 'quotes'), route('spare', market, 'catalog')],
      methods: {
        async quotes() { calls.push('index'); return { items: [] } },
        async catalog(_request, ctx) {
          if (usesNetwork) await ctx.fetch('https://fixture.invalid/catalog', { signal: ctx.signal })
          return { items: [security], complete: true }
        },
      },
      async fetch() { calls.push('catalog'); refreshing.resolve(); return pending.promise },
    })
    if (stale) { await syncCatalog(app, market); advance(25 * 60 * MINUTE) }
    usesNetwork = true
    try {
      const result = await app.browse({ market, offset: 0, limit: 50 })
      assert.equal(result.overview, null)
      assert.equal(result.total, stale ? 1 : 0)
      await nextTurn()
      assert.deepEqual(calls, ['catalog'])
      await refreshing.promise
    } finally { pending.resolve(new Response(null, { status: 200 })) }
  })
}

test('关闭浏览时取消已就绪首页的可选指数请求', { timeout: 2000 }, async t => {
  let quoteSignal
  const pending = Promise.withResolvers()
  const { app } = await setup(t, {
    routes: [route('primary', market, 'quotes'), route('spare', market, 'catalog')],
    methods: {
      async quotes(_request, { signal }) { quoteSignal = signal; return pending.promise },
      async catalog() { return { items: [security], complete: true } },
    },
  })
  await syncCatalog(app, market)
  const caller = new AbortController()
  const page = app.browse({ market, offset: 0, limit: 50 }, caller.signal)
  page.catch(() => {})
  try {
    await nextTurn()
    assert.ok(quoteSignal)
    caller.abort()
    await nextTurn()
    assert.equal(quoteSignal.aborted, true)
  } finally { pending.resolve({ items: [] }); await page.catch(() => {}) }
})

test('等待首页指数期间换配置，旧目录不能用新路由版本返回', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  const quotes = route('primary', market, 'quotes'), catalog = route('spare', market, 'catalog')
  const { app } = await setup(t, {
    routes: [quotes, catalog],
    methods: {
      async quotes() { entered.resolve(); return pending.promise },
      async catalog() { return { items: [security], complete: true } },
    },
  })
  await syncCatalog(app, market)
  const page = app.browse({ market, offset: 0, limit: 50 })
  page.catch(() => {})
  try {
    await entered.promise
    await app.configuration({ ...operation(), payload: { providers: [source('primary')], routes: [quotes] } })
    pending.resolve({ items: [] })
    await assert.rejects(page, { code: 'ROUTE_CONFLICT' })
  } finally { pending.resolve({ items: [] }) }
})

test('浏览翻页不启动装饰指数请求', { timeout: 2000 }, async t => {
  let quotes = 0
  const { app } = await setup(t, {
    routes: [route('primary', market, 'quotes'), route('spare', market, 'catalog')],
    methods: {
      async quotes() { quotes++; return { items: [] } },
      async catalog() { return { items: [security], complete: true } },
    },
  })
  await syncCatalog(app, market)
  const result = await app.browse({ market, offset: 50, limit: 50 })
  assert.equal(result.total, 1)
  assert.equal(quotes, 0)
})

test('手动同步立即受理、并发复用，断开后任务仍可完成', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  let catalogSignal, calls = 0
  const { app } = await setup(t, {
    routes: [route('primary', market, 'catalog')],
    methods: { async catalog(_request, { signal }) { calls++; catalogSignal = signal; entered.resolve(); return pending.promise } },
  })
  const caller = new AbortController(), input = { market, expectedRoutingRevision: 0 }
  let receipts
  const sync = Promise.resolve(app.sync(input, caller.signal)).then(result => { receipts = result })
  sync.catch(() => {})
  try {
    await entered.promise
    await nextTurn()
    assert.deepEqual(receipts, [{ capability: 'catalog', ok: true, pending: true }])
    assert.deepEqual(await app.sync(input), receipts)
    caller.abort()
    assert.equal(catalogSignal.aborted, false)
    assert.equal(calls, 1)
    pending.resolve({ items: [security], complete: true })
    await waitForCatalog(app, market, record => record.complete && !record.syncing)
  } finally { pending.resolve({ items: [], complete: true }); await sync.catch(() => {}) }
})
