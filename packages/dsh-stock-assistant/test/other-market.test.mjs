// 其他市场(OTHER)端到端: 目录同步 → 浏览 → 搜索 → 加自选 → 报价 → K线/分时, 全程走真实路由与东财适配器, 只把网络换成夹具。
// 夹具的行形取自实测响应: 118 上海金交所黄金9999、133 离岸人民币外汇、119 外汇、101 国际期货。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { initialControl, defaultConfig } from '../src/schemas.mjs'
import { makeSecurity, instrumentOf, parseSecurityId } from '../src/market-model.mjs'
import { memoryStorage, operation } from './helpers.mjs'

const now = Date.UTC(2026, 11, 23, 7, 0, 0)
const ok = body => ({ ok: true, status: 200, json: async () => body })

// 夹具时钟每次请求前进一秒: 目录探针与目录同步是两个节拍, 同一时刻会撞上组内配额
function fixtureFetch() {
  const calls = []
  let clockMs = now
  const fetch = async (url, init) => {
    calls.push(String(url))
    const at = clockMs
    clockMs += 1000
    assert.equal(init?.redirect, 'error', '禁止跟随重定向')
    if (url.includes('/clist/get')) {
      const fs = new URL(url).searchParams.get('fs')
      const all = [
        { f12: 'AU9999', f13: 118, f14: '黄金9999', f2: 777.3 },
        { f12: 'USDCNH', f13: 133, f14: '美元兑离岸人民币', f2: 6.71 },
      ]
      const rows = all.filter(row => fs.includes(`m:${row.f13}`))
      const diff = Object.fromEntries(rows.map((row, index) => [String(index), row]))
      return ok({ rc: 0, data: { total: rows.length, diff } })
    }
    if (url.includes('ulist.np/get')) {
      const secids = new URL(url).searchParams.get('secids').split(',')
      const rows = {
        '118.AU9999': { f2: 777.3, f12: 'AU9999', f13: 118, f14: '黄金9999', f15: 781.0, f16: 770.1, f17: 776.0, f18: 778.27, f5: 723598, f6: 5630135552.0, f124: at / 1000 },
        '133.USDCNH': { f2: 6.7093, f12: 'USDCNH', f13: 133, f14: '美元兑离岸人民币', f15: 6.7153, f16: 6.708, f17: 6.7107, f18: 6.711, f5: 0, f6: '-', f124: at / 1000 },
      }
      return ok({ rc: 0, data: { total: secids.length, diff: secids.filter(id => rows[id]).map(id => rows[id]) } })
    }
    if (url.includes('suggest/get')) return ok({ QuotationCodeTable: { Data: [{ Code: 'USDCNH', Name: '美元兑离岸人民币', MktNum: '133', QuoteID: '133.USDCNH', Classify: 'FOREX' }] } })
    if (url.includes('stock/kline/get')) {
      const secid = new URL(url).searchParams.get('secid')
      if (secid !== '118.AU9999' && secid !== '133.USDCNH') return ok({ rc: 100, data: null })
      const row = secid === '118.AU9999' ? '2026-12-22,787.49,778.27,793.00,776.56,988606,0.0000' : '2026-12-22,6.7093,6.7110,6.7153,6.7080,0,0.0000'
      return ok({ rc: 0, data: { code: secid.split('.')[1], market: Number(secid.split('.')[0]), klines: [row], preKPrice: '6.711', dktotal: 100 } })
    }
    if (url.includes('trends2/get')) return ok({ rc: 0, data: { code: 'AU9999', market: 118, trends: ['2026-12-23 14:00,777.20,777.20,777.20,777.20,0,0.0000,0.00000'], preClose: 778.27 } })
    throw Error('未预料的请求: ' + url)
  }
  return { fetch, calls, clock: () => clockMs }
}

// 只留东财实例与它自己的路由: 其他实例没注册时按未安装适配器拒绝整份配置; 带备用源的路由也去掉
function otherControl() {
  const { providers, routes } = defaultConfig()
  const kept = providers.filter(provider => provider.id === 'em-default')
  return { ...initialControl(), providers: kept, routes: routes.filter(route => route.primaryInstanceId === 'em-default' && !route.fallbackInstanceIds.length) }
}

test('其他市场: 汇率与贵金属同一市场, 品种由代码推导', () => {
  assert.equal(makeSecurity('OTHER', 'USDCNH', '美元兑离岸人民币').id, 'OTHER:forex:USDCNH')
  assert.equal(makeSecurity('OTHER', 'AU9999', '黄金9999').id, 'OTHER:metal:AU9999')
  assert.equal(makeSecurity('OTHER', 'GC00Y', 'COMEX黄金').id, 'OTHER:metal:GC00Y')
  assert.equal(instrumentOf('OTHER', 'GBPUSD'), 'forex')
  // 品种段读取时不承载约束: 存量标签照旧可读
  assert.equal(parseSecurityId('OTHER:equity:AU9999').code, 'AU9999')
  assert.equal(parseSecurityId('OTHER:forex:USDCNH').exchange, 'OTHER')
  assert.throws(() => parseSecurityId('OTHER:forex:工具'))
})

test('其他市场链路: 目录同步 → 浏览 → 搜索 → 报价 → K线/分时 全部走真实路由', async () => {
  const storage = memoryStorage()
  storage.maps.control.set('root', otherControl())
  const fixture = fixtureFetch()
  const app = await createApplication({ storageDomain: storage, providers: [eastmoney], env: {}, fetch: fixture.fetch, now: fixture.clock })
  try {
    const snap = app.snapshot()
    assert.deepEqual(snap.markets.OTHER, { currency: 'CNY', verified: true, instrument: 'metal', continuous: false, timezone: 'Asia/Shanghai' })

    const sync = await app.sync({ market: 'OTHER', expectedRoutingRevision: snap.routingRevision })
    assert.equal(sync.find(entry => entry.capability === 'catalog')?.ok, true)
    for (let turn = 0; turn < 3000; turn++) {
      const state = app.snapshot().catalogs.find(entry => entry.market === 'OTHER' && entry.capability === 'catalog')
      if (state?.complete && !state.syncing) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const page = await app.browse({ market: 'OTHER', cursor: 0 })
    assert.deepEqual(page.items.map(item => item.id).sort(), ['OTHER:forex:USDCNH', 'OTHER:metal:AU9999'])

    const found = await app.search('USDCNH', 'remote')
    assert.ok(found.items.some(item => item.id === 'OTHER:forex:USDCNH'), '搜索命中外汇')

    await app.watchlist({ ...operation(1, app.snapshot().control.revision), action: 'add', payload: { securityId: 'OTHER:metal:AU9999' } })
    await app.watchlist({ ...operation(2, app.snapshot().control.revision), action: 'add', payload: { securityId: 'OTHER:forex:USDCNH' } })
    const refreshed = await app.refresh({ securities: app.snapshot().control.watchlist.order, expectedRoutingRevision: snap.routingRevision })
    const gold = refreshed.quotes['OTHER:metal:AU9999']?.quote
    assert.equal(gold.last, '777.30', '金价按金属精度两位定点')
    assert.equal(gold.previousClose, '778.27')
    const fx = refreshed.quotes['OTHER:forex:USDCNH']?.quote
    assert.equal(fx.last, '6.71', '外汇按来源市场号 133 的两位定点')

    const daily = await app.kline({ securityId: 'OTHER:metal:AU9999', period: '1d', limit: 20 })
    assert.equal(daily.source, 'em-default')
    assert.equal(daily.candles[0].time, '2026-12-22')
    const trend = await app.kline({ securityId: 'OTHER:metal:AU9999', period: 'trend', limit: 50 })
    assert.equal(trend.source, 'em-default')
    assert.equal(trend.candles.length, 1)
  } finally { await app.close() }
})

test('其他市场: 报价按来源市场号回填精度, K线按金属候选前缀取数', async () => {
  const log = []
  const ctx = { now: () => 1000, signal: new AbortController().signal, usSymbols: new Map(), fetch: async url => {
    log.push(String(url))
    if (url.includes('ulist.np/get')) {
      return ok({ rc: 0, data: { total: 1, diff: [{ f2: 6.71, f12: 'USDCNH', f13: 133, f14: '美元兑离岸人民币', f15: 6.715, f16: 6.708, f17: 6.7107, f18: 6.711, f5: 0, f6: '-', f124: 1 }] } })
    }
    if (url.includes('stock/kline/get')) {
      const secid = new URL(url).searchParams.get('secid')
      if (secid === '118.AU9999') return ok({ rc: 0, data: { code: 'AU9999', market: 118, klines: ['2026-12-22,787.49,778.27,793.00,776.56,988606,0.0000'], preKPrice: '778.27', dktotal: 100 } })
      return ok({ rc: 100, data: null })
    }
    throw Error('未预料的请求: ' + url)
  } }
  // 外汇先试 119 再试 133: 首轮 119.USDCNH 无数据回落 133
  const quotes = await eastmoney.quotes({ providerInstanceId: 'em-default', securities: [{ id: 'OTHER:forex:USDCNH', exchange: 'OTHER', code: 'USDCNH', instrument: 'forex' }] }, ctx)
  assert.equal(quotes.items[0].last, '6.71')
  assert.equal(log.filter(url => url.includes('secids=119.USDCNH')).length, 1)
  assert.equal(log.filter(url => url.includes('secids=133.USDCNH')).length, 1)
  // 金属先试 118; 101 前缀无数据, 不请求
  const kline = await eastmoney.kline({ providerInstanceId: 'em-default', market: 'OTHER', code: 'AU9999', period: '1d', limit: 20, adjust: 'qfq' }, ctx)
  assert.equal(kline.candles[0].close, 778.27)
  assert.ok(log.some(url => url.includes('secid=118.AU9999')), '金属先试 118')
})

test('存量配置缺其他市场路由时启动补齐', async () => {
  const storage = memoryStorage()
  const legacy = initialControl()
  delete legacy.routeMigration
  storage.maps.control.set('root', { ...legacy, providers: legacy.providers.filter(p => p.id === 'em-default'), routes: legacy.routes.filter(r => r.market !== 'OTHER' && r.primaryInstanceId === 'em-default' && !r.fallbackInstanceIds.length) })
  const first = await createApplication({ storageDomain: storage, providers: [eastmoney], env: {}, now: () => 1000 })
  try {
    const added = first.snapshot().control.routes.filter(r => r.market === 'OTHER')
    assert.deepEqual(added.map(r => r.capability).sort(), ['catalog', 'kline', 'quotes', 'search', 'trend'])
    assert.ok(added.every(r => r.primaryInstanceId === 'em-default'))
    assert.ok(first.snapshot().control.routeMigration >= 4, '迁移标记推进')
  } finally { await first.close() }
})

test('暂时没有能承接其他市场的来源时不烧迁移标记', async () => {
  const bare = memoryStorage()
  const legacy = initialControl()
  delete legacy.routeMigration
  const tx = legacy.providers.find(p => p.id === 'tx-backup')
  bare.maps.control.set('root', { ...legacy, providers: [tx], routes: [{ id: 'xhkg-kline', capability: 'kline', market: 'XHKG', primaryInstanceId: 'tx-backup', fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true }] })
  const app = await createApplication({ storageDomain: bare, providers: [], env: {}, now: () => 1000 })
  try {
    assert.equal(app.snapshot().control.routes.some(r => r.market === 'OTHER'), false, '没有可承接的来源就不补空路由')
    assert.equal(bare.maps.control.get('root').routeMigration, undefined, '不烧标记, 留给能补的时候')
  } finally { await app.close() }
})
