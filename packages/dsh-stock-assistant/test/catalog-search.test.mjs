import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog, setBounded } from '../src/catalog.mjs'
import { makeSecurity, StockError } from '../src/market-model.mjs'
import { openState } from '../src/state.mjs'
import { memoryStorage } from './helpers.mjs'

const MARKETS = ['XSHG', 'XSHE', 'XHKG', 'XNAS']
const route = market => ({ id: `${market.toLowerCase()}-search`, capability: 'search', market, instrument: 'equity', primaryInstanceId: 'em', fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })

async function harness({ items = [makeSecurity('XSHG', '600519', '贵州茅台')], run } = {}) {
  const state = await openState(memoryStorage())
  const config = { routingRevision: 1, providers: [{ id: 'em', adapterId: 'eastmoney', enabled: true }], routes: MARKETS.map(route) }
  const calls = []
  const executor = { run: run || (async (instance, capability, request) => { calls.push({ instance: instance.id, capability, market: request.market, q: request.q }); return { items, errors: [] } }) }
  const catalog = createCatalog({ state, getControl: () => config, router: { select: (_, market) => ({ instance: config.providers.find(p => p.id === config.routes.find(r => r.market === market)?.primaryInstanceId) }) }, executor })
  return { catalog, calls, state, config }
}

test('S01 全市场搜索每个实例只调用一次远端且不限市场', async () => {
  const { catalog, calls, state } = await harness()
  const items = await catalog.remote('茅台')
  assert.equal(calls.length, 1, '四市场合成一次远端调用')
  assert.equal(calls[0].market, null, '不限市场取全量候选')
  assert.equal(calls[0].capability, 'search')
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 'XSHG:equity:600519')
  catalog.dispose(); await state.close()
})

test('S02 同查询走结果缓存不再打远端', async () => {
  const { catalog, calls, state } = await harness()
  await catalog.remote('茅台')
  const first = calls.length
  const again = await catalog.remote('茅台')
  assert.equal(calls.length, first, '缓存命中零远端调用')
  assert.equal(again[0].id, 'XSHG:equity:600519')
  await catalog.remote('茅台 ')
  assert.equal(calls.length, first, '空白归一后仍命中')
  await catalog.remote('五粮液')
  assert.equal(calls.length, first + 1, '不同查询重新远端')
  catalog.dispose(); await state.close()
})

test('S03 同查询并发合并为一次远端调用', async () => {
  const pending = []
  const { catalog, calls, state } = await harness({ run: (instance, capability, request) => { calls.push(request.q); return new Promise(resolve => pending.push(() => resolve({ items: [makeSecurity('XSHG', '600519', '贵州茅台')], errors: [] }))) } })
  const both = Promise.all([catalog.remote('茅台'), catalog.remote('茅台')])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1, '在途请求合并')
  pending.forEach(fn => fn())
  const [a, b] = await both
  assert.equal(a[0].id, b[0].id)
  catalog.dispose(); await state.close()
})

test('关闭首个搜索请求不会取消同词的另一个等待者', async t => {
  const first = new AbortController()
  let finish, upstream, calls = 0
  const { catalog, state } = await harness({ run: (_, __, ___, { signal }) => {
    calls++; upstream = signal
    return new Promise((resolve, reject) => {
      finish = () => resolve({ items: [makeSecurity('XSHG', '600519', '贵州茅台')] })
      signal.addEventListener('abort', () => reject(new StockError('CANCELLED', '已取消', 503)), { once: true })
    })
  } })
  t.after(async () => { await catalog.dispose(); await state.close() })
  const cancelled = assert.rejects(catalog.remote('茅台', first.signal), { code: 'CANCELLED' })
  const other = catalog.remote('茅台')
  await new Promise(resolve => setImmediate(resolve))
  first.abort(); finish()
  const [, result] = await Promise.all([cancelled, other])
  assert.equal(upstream.aborted, false)
  assert.equal(calls, 1)
  assert.equal(result[0].id, 'XSHG:equity:600519')
})

test('仅为配置了搜索路由的市场接收远程结果', async t => {
  const state = await openState(memoryStorage())
  const config = { routingRevision: 1, providers: [{ id: 'em', adapterId: 'eastmoney', enabled: true }], routes: [route('XSHG')] }
  const catalog = createCatalog({ state, getControl: () => config, router: { select: () => ({ instance: config.providers[0] }) }, executor: { run: async () => ({ items: [makeSecurity('XSHG', '600519', '茅台'), makeSecurity('XHKG', '00700', '腾讯')] }) } })
  t.after(async () => { await catalog.dispose(); await state.close() })
  assert.deepEqual((await catalog.remote('夹具')).map(s => s.exchange), ['XSHG'])
})

test('S04 单实例限流不终止整个搜索', async () => {
  const rateLimited = () => { const e = new Error('限流'); e.code = 'RATE_LIMIT'; return e }
  const { catalog, state } = await harness({ run: async () => { throw rateLimited() } })
  const items = await catalog.remote('茅台')
  assert.deepEqual(items, [], '限流时不抛错且返回已有本地结果')
  catalog.dispose(); await state.close()
})

test('部分限流不缓存，来源恢复后同词可补全', async t => {
  const sh = makeSecurity('XSHG', '600519', '沪市'), sz = makeSecurity('XSHE', '000001', '深市')
  let limited = true
  const { catalog, config, state } = await harness({ run: async instance => {
    if (instance.id === 'em') return { items: [sh] }
    if (limited) throw new StockError('RATE_LIMIT', '限流', 429, { retryAfterMs: 1000 })
    return { items: [sz] }
  } })
  config.providers.push({ id: 'sz-source' })
  config.routes.find(r => r.market === 'XSHE').primaryInstanceId = 'sz-source'
  t.after(async () => { await catalog.dispose(); await state.close() })
  assert.deepEqual(await catalog.remote('同词'), [sh])
  limited = false
  assert.deepEqual(await catalog.remote('同词'), [sh, sz])
})

test('缓存命中重新登记因容量淘汰的可添加候选', async t => {
  let calls = 0
  const { catalog, state } = await harness({ run: async () => {
    const base = 600000 + calls++ * 20
    return { items: Array.from({ length: 20 }, (_, i) => makeSecurity('XSHG', String(base + i), `证券${base + i}`)) }
  } })
  t.after(async () => { await catalog.dispose(); await state.close() })
  const [first] = await catalog.remote('首词')
  for (let i = 0; i < 10; i++) await catalog.remote(`后来${i}`)
  assert.equal(catalog.resolve(first.id), null)
  assert.deepEqual((await catalog.remote('首词'))[0], first)
  assert.deepEqual(catalog.resolve(first.id), first)
  assert.equal(calls, 11)
})

test('共享工作启动前换代时搜索和目录都不派发', async t => {
  let calls = 0
  const { catalog, config, state } = await harness({ run: async () => { calls++; return { items: [], complete: true } } })
  t.after(async () => { await catalog.dispose(); await state.close() })
  const search = assert.rejects(catalog.remote('同词'), { code: 'ROUTE_CONFLICT' })
  const sync = catalog.sync('XSHG', ['catalog'])
  config.routingRevision++
  assert.equal((await sync)[0].error.code, 'ROUTE_CONFLICT')
  await search
  assert.equal(calls, 0)
})

test('搜索期间新同步的目录参与合并且同词重查可见', async t => {
  const security = makeSecurity('XSHG', '600519', '贵州茅台')
  let finish, searchCalls = 0
  const { catalog, state } = await harness({ run: async (_, capability) => {
    if (capability === 'catalog') return { items: [security], complete: true }
    searchCalls++
    return new Promise(resolve => { finish = () => resolve({ items: [] }) })
  } })
  t.after(async () => { finish?.(); await catalog.dispose(); await state.close() })
  const pending = catalog.remote('茅台')
  await new Promise(resolve => setImmediate(resolve))
  await catalog.sync('XSHG', ['catalog'])
  finish()
  assert.deepEqual(await pending, [security])
  assert.deepEqual(await catalog.remote('茅台'), [security])
  assert.equal(searchCalls, 1)
})

test('S05 缓存有界: 大量不同查询后缓存与在途表不越界', async () => {
  const map = new Map()
  for (let i = 0; i < 100; i++) setBounded(map, `k${i}`, i, 16)
  assert.equal(map.size, 16, '写入超限即淘汰最早条目')
  assert.equal(map.has('k99'), true, '保留最新条目')
  assert.equal(map.has('k0'), false, '淘汰最早条目')
  const { catalog, state } = await harness()
  for (let i = 0; i < 100; i++) await catalog.remote(`查询${i}`)
  const stats = catalog.stats()
  assert.ok(stats.searchCache <= 64, `结果缓存不越界(${stats.searchCache})`)
  assert.ok(stats.candidates <= 200, `候选表不越界(${stats.candidates})`)
  assert.equal(stats.searchFlights, 0, '在途表在完成后清空')
  catalog.dispose(); await state.close()
})
