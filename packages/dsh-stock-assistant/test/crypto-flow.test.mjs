// 虚拟币市场端到端: 目录同步 → 浏览 → 加自选 → 采集报价 → K线/分时, 全程走真实路由与适配器, 只把网络换成夹具
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { binance } from '../src/providers/binance.mjs'
import { lbank } from '../src/providers/lbank.mjs'
import { initialControl, defaultConfig } from '../src/schemas.mjs'
import { memoryStorage, operation } from './helpers.mjs'

const DAY_SECONDS = 24 * 60 * 60
const TREND_STEP_SECONDS = 5 * 60
const ok = data => ({ ok: true, status: 200, json: async () => ({ result: 'true', msg: 'Success', data, error_code: 0 }) })
const binanceCandle = (openTime, close) => [openTime, close - 1, close + 2, close - 2, close, 11, openTime + 60000, 100]
const lbankCandle = (openTime, close) => [openTime, close - 1, close + 2, close - 2, close, 11]
const binanceSymbol = { symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', isSpotTradingAllowed: true, permissions: ['SPOT'], filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01000000' }] }

// 目录同步要跨组内节拍等待, 并行跑全量时 3 秒不够: 本文件自带更长的谓词等待
async function syncCatalog(app, market) {
  const results = await app.sync({ market, expectedRoutingRevision: app.snapshot().routingRevision })
  if (!results.some(entry => entry.capability === 'catalog' && entry.ok)) throw Error(`目录任务未受理: ${market}`)
  for (let turn = 0; turn < 3000; turn++) {
    const state = app.snapshot().catalogs.find(entry => entry.market === market && entry.capability === 'catalog')
    if (state?.complete && !state.syncing) return state
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw Error(`目录未到达预期状态: ${market}`)
}

// 只留虚拟币两个实例与它们的路由: 股票实例没注册时按未安装适配器拒绝整份配置
function cryptoControl() {
  const { providers, routes } = defaultConfig()
  const kept = providers.filter(provider => provider.adapterId === 'binance' || provider.adapterId === 'lbank')
  const ids = new Set(kept.map(provider => provider.id))
  return { ...initialControl(), providers: kept, routes: routes.filter(route => ids.has(route.primaryInstanceId)) }
}

// LBank 的 K 线语义是「从 time 那根起向后给 size 根」, 日线网格是 UTC+8 零点; 夹具按同一语义造行并在 now 处截断
const OFFSET_MS = 8 * 60 * 60 * 1000
function lbankKlineRows(url, now) {
  const params = new URL(url).searchParams
  const type = params.get('type')
  const stepMs = type === 'minute5' ? TREND_STEP_SECONDS * 1000 : type === 'day1' ? DAY_SECONDS * 1000 : type === 'week1' ? 7 * DAY_SECONDS * 1000 : 30 * DAY_SECONDS * 1000
  const first = Math.floor((Number(params.get('time')) * 1000 + OFFSET_MS) / stepMs) * stepMs - OFFSET_MS
  const rows = []
  for (let index = 0; index < Number(params.get('size')) && first + index * stepMs <= now; index += 1) rows.push(lbankCandle((first + index * stepMs) / 1000, 50000 + index))
  return rows
}

function fixtureFetch(now) {
  const calls = []
  // 夹具时钟每发一次请求就前进一秒: 组内间隔要真实流逝, 而造行必须与适配器读到的是同一个时刻
  let clockMs = now
  const fetch = async (url, init) => {
    calls.push(String(url))
    const at = clockMs
    clockMs += 1000
    assert.equal(init?.redirect, 'error', '禁止跟随重定向')
    if (url.includes('data-api.binance.vision')) {
      if (url.includes('/ticker/price')) return { ok: true, status: 200, json: async () => [{ symbol: 'BTCUSDT', price: '52445.10' }] }
      if (url.includes('/exchangeInfo')) return { ok: true, status: 200, json: async () => ({ symbols: [binanceSymbol] }) }
      if (url.includes('/ticker/24hr')) return { ok: true, status: 200, json: async () => [{ symbol: 'BTCUSDT', lastPrice: '52445.10', openPrice: '59415.85', highPrice: '60181.94', lowPrice: '50867.71', volume: '1234.5', quoteVolume: '65000000', closeTime: at }] }
      if (url.includes('/klines')) {
        const params = new URL(url).searchParams
        const step = params.get('interval') === '5m' ? TREND_STEP_SECONDS : DAY_SECONDS
        const limit = Math.min(1000, Number(params.get('limit')) || 288)
        return { ok: true, status: 200, json: async () => Array.from({ length: limit }, (_, index) => binanceCandle(Math.floor(at / 1000) - (limit - index) * step, 50000 + index)) }
      }
    }
    if (url.includes('api.lbkex.com')) {
      if (url.includes('accuracy.do')) return ok([{ symbol: 'btc_usdt', priceAccuracy: '2' }])
      const ticker = [{ symbol: 'btc_usdt', ticker: { latest: 54403.4, high: 60181.94, low: 50867.71, change: -8.95, vol: 7484.358, turnover: 411358324.33 }, timestamp: at }]
      if (url.includes('ticker/24hr.do')) return ok(ticker)
      if (url.includes('ticker.do')) return ok(ticker)
      if (url.includes('kline.do')) return ok(lbankKlineRows(String(url), at))
    }
    throw Error('未预料的请求: ' + url)
  }
  return { fetch, calls, clock: () => clockMs }
}

test('虚拟币链路: 目录同步 → 浏览 → 加自选 → 报价 → K线/分时 全部走真实路由', async () => {
  const now = Date.UTC(2026, 11, 3, 15, 0, 25)
  const storage = memoryStorage()
  storage.maps.control.set('root', cryptoControl())
  const fixture = fixtureFetch(now)
  const { calls } = fixture
  const app = await createApplication({ storageDomain: storage, providers: [binance, lbank], env: {}, fetch: fixture.fetch, now: fixture.clock })

  // 快照把连续市场与展示时区下发给客户端
  assert.deepEqual(app.snapshot().markets.BINANCE, { currency: 'USDT', verified: true, instrument: 'crypto', continuous: true, timezone: 'UTC' })

  const revision = app.snapshot().routingRevision
  await syncCatalog(app, 'BINANCE')
  const page = await app.browse({ market: 'BINANCE', cursor: 0 })
  assert.deepEqual(page.items.map(item => item.code), ['BTCUSDT'])
  assert.equal(page.items[0].id, 'BINANCE:crypto:BTCUSDT')
  assert.equal(page.items[0].priceScale, 2, '精度按 tickSize 逐对下发')

  await app.watchlist({ ...operation(1, app.snapshot().control.revision), action: 'add', payload: { securityId: 'BINANCE:crypto:BTCUSDT' } })

  const refreshed = await app.refresh({ securities: [{ id: 'BINANCE:crypto:BTCUSDT', exchange: 'BINANCE', code: 'BTCUSDT', officialName: 'BTC/USDT', priceScale: 2 }], expectedRoutingRevision: revision })
  const quote = refreshed.quotes['BINANCE:crypto:BTCUSDT']?.quote
  assert.equal(quote.last, '52445.10')
  assert.equal(quote.previousCloseKind, 'rolling24h', '报价基准是滚动 24h 开盘价')
  assert.equal(quote.sessionState, 'trading', '7x24 市场恒为交易中')
  assert.equal(quote.volumeUnit, 'base')
  const daily = await app.kline({ securityId: 'BINANCE:crypto:BTCUSDT', period: '1d', limit: 20 })
  assert.equal(daily.source, 'bn-spot')
  assert.equal(daily.candles.length, 20)
  const trend = await app.kline({ securityId: 'BINANCE:crypto:BTCUSDT', period: 'trend', limit: 250 })
  assert.equal(trend.candles.length, 288, '分时固定 24h×5 分钟窗口, 与 limit 无关')
  await app.close()

  // LBank: 目录来自全量快照与精度表交集; 报价多只共一次快照; K线末根是当根未收完的 K
  const second = await createApplication({ storageDomain: (() => { const s = memoryStorage(); s.maps.control.set('root', cryptoControl()); return s })(), providers: [binance, lbank], env: {}, fetch: fixture.fetch, now: fixture.clock })
  await syncCatalog(second, 'LBANK')
  const lbankPage = await second.browse({ market: 'LBANK', cursor: 0 })
  assert.deepEqual(lbankPage.items.map(item => item.code), ['BTCUSDT'])
  const quoteCalls = calls.length
  const lbankQuotes = await second.refresh({ securities: [{ id: 'LBANK:crypto:BTCUSDT', exchange: 'LBANK', code: 'BTCUSDT', priceScale: 2 }] })
  assert.equal(calls.length - quoteCalls, 1, '单只走单对端点, 只发一次请求')
  assert.equal(lbankQuotes.quotes['LBANK:crypto:BTCUSDT']?.quote.previousCloseKind, 'rolling24h')
  const dailyAt = fixture.clock()
  const lbankDaily = await second.kline({ securityId: 'LBANK:crypto:BTCUSDT', period: '1d', limit: 20 })
  assert.equal(lbankDaily.source, 'lb-spot')
  assert.equal(lbankDaily.candles.length, 20)
  // UTC+8 日界: 末根必须落在请求时刻所在的那一天, 不是前一根已收完的 K
  assert.equal(lbankDaily.candles.at(-1).time, new Date(dailyAt + 8 * 60 * 60 * 1000).toISOString().slice(0, 10), '末根落在当前日')
  const trendAt = fixture.clock()
  const lbankTrend = await second.kline({ securityId: 'LBANK:crypto:BTCUSDT', period: 'trend', limit: 250 })
  assert.equal(lbankTrend.candles.length, 288)
  assert.equal(Math.floor(lbankTrend.candles.at(-1).at / TREND_STEP_SECONDS), Math.floor(trendAt / 1000 / TREND_STEP_SECONDS), '分时末根是当前 5 分钟')
  await second.close()
})

// 大额价 BDD: 上游逐对精度(8 位)是合约粒度, 列表与详情按价格量级只读必要的位, 涨跌额按展示精度取整后仍与涨跌幅同号同量级
test('展示精度: 8 位精度的交易对按价格量级读数, 涨跌额与涨跌幅度不互相打架', async () => {
  const now = Date.UTC(2026, 11, 3, 15, 0, 25)
  // 夹具时钟每次请求前进一秒: 目录探针与目录同步是两个节拍, 同一时刻会撞上组内配额
  let clockMs = now
  const storage = memoryStorage()
  storage.maps.control.set('root', cryptoControl())
  // 真实 BTCUSDT 的 tickSize 是 1e-2, 夹具给 8 位是为了覆盖"上游精度远细于价格"的情形
  const fine = { ...binanceSymbol, filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.00000001' }] }
  const fetch = async (url, init) => {
    clockMs += 1000
    assert.equal(init?.redirect, 'error', '禁止跟随重定向')
    if (url.includes('/ticker/price')) return { ok: true, status: 200, json: async () => [{ symbol: 'BTCUSDT', price: '47070.96123456' }] }
    if (url.includes('/exchangeInfo')) return { ok: true, status: 200, json: async () => ({ symbols: [fine] }) }
    if (url.includes('/ticker/24hr')) return { ok: true, status: 200, json: async () => [{ symbol: 'BTCUSDT', lastPrice: '47070.96123456', openPrice: '47028.04000000', highPrice: '48027.96', lowPrice: '46066.66', volume: '1234.5', quoteVolume: '5800000000', closeTime: now }] }
    throw Error('未预料的请求: ' + url)
  }
  const app = await createApplication({ storageDomain: storage, providers: [binance], env: {}, fetch, now: () => clockMs })

  await syncCatalog(app, 'BINANCE')
  const page = await app.browse({ market: 'BINANCE', cursor: 0 })
  assert.equal(page.items[0].priceScale, 5, '八位可交易精度按量级收成五位展示')

  await app.watchlist({ ...operation(1, app.snapshot().control.revision), action: 'add', payload: { securityId: 'BINANCE:crypto:BTCUSDT' } })
  const refreshed = await app.refresh({ securities: [{ id: 'BINANCE:crypto:BTCUSDT', exchange: 'BINANCE', code: 'BTCUSDT', officialName: 'BTC/USDT', priceScale: page.items[0].priceScale }], expectedRoutingRevision: app.snapshot().routingRevision })
  const quote = refreshed.quotes['BINANCE:crypto:BTCUSDT']?.quote
  assert.equal(quote.last, '47070.9612')
  assert.equal(quote.change, '42.9212', '涨跌额按同一定点口径展开')
  assert.ok(Math.abs(Number(quote.change)) < 100, '涨跌额不再是一串 43.00000000 式的长数字')
  assert.equal(quote.changePct, '0.09')
  await app.close()
})