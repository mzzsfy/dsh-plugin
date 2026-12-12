// 币安适配器: 24h 行情/目录批量/K线/分时, 全部离线夹具
import test from 'node:test'
import assert from 'node:assert/strict'
import { binance } from '../src/providers/binance.mjs'
import { StockError, makeSecurity, priceScaleAllowed, MARKET_META } from '../src/market-model.mjs'

const security = (code, priceScale = 2) => makeSecurity('BINANCE', code, `${code.replace('USDT', '')}/USDT`, { priceScale })
const tickerRow = (symbol, extra = {}) => ({ symbol, lastPrice: '52755.58', openPrice: '59742.06', highPrice: '60199.28', lowPrice: '50855.00', volume: '87111.85', quoteVolume: '4775775812.87', closeTime: 1796306709012, ...extra })
const response = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => payload })
const klineRow = (openTime, close, extra = { volume: '10.5', quote: '100.5' }) => [openTime, String(Number(close) - 1), String(Number(close) + 2), String(Number(close) - 2), String(close), extra.volume, openTime + 89999, extra.quote, 10, '5', '50', '0']

function harness(handler) {
  const calls = []
  const ctx = { now: () => 1000, signal: new AbortController().signal, fetch: async url => { calls.push(String(url)); return handler(String(url)) } }
  return { ctx, calls }
}

test('报价映射: 滚动 24h 开盘为基准, 体量按基础币, 精度按交易对', async () => {
  const { ctx, calls } = harness(url => response([tickerRow('BTCUSDT')]))
  const result = await binance.quotes({ providerInstanceId: 'bn', securities: [security('BTCUSDT')] }, ctx)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].startsWith('https://data-api.binance.vision/api/v3/ticker/24hr?symbols='))
  const quote = result.items[0]
  assert.deepEqual({ last: quote.last, open: quote.open, previousClose: quote.previousClose, high: quote.high, low: quote.low, volume: quote.volume, amount: quote.amount }, { last: '52755.58', open: '59742.06', previousClose: '59742.06', high: '60199.28', low: '50855.00', volume: '87111.85', amount: '4775775812.87' })
  assert.equal(quote.changePct, '-11.69')
  assert.equal(quote.previousCloseKind, 'rolling24h')
  assert.equal(quote.volumeUnit, 'base')
  assert.equal(quote.amountUnit, 'USDT')
  assert.equal(quote.quoteAt, new Date(1796306709012).toISOString())
  assert.equal(result.errors.length, 0)
})

test('报价缺行报 NO_DATA, 不编造缺失报价', async () => {
  const { ctx } = harness(url => response([tickerRow('ETHUSDT')]))
  const result = await binance.quotes({ providerInstanceId: 'bn', securities: [security('BTCUSDT'), security('ETHUSDT')] }, ctx)
  assert.equal(result.items.length, 1)
  assert.deepEqual(result.errors.map(e => ({ securityId: e.securityId, code: e.code })), [{ securityId: 'BINANCE:crypto:BTCUSDT', code: 'NO_DATA' }])
})

test('非法交易对代码直接拒绝, 不发请求', async () => {
  const { ctx, calls } = harness(() => { throw Error('should not fetch') })
  await assert.rejects(() => binance.quotes({ providerInstanceId: 'bn', securities: [{ id: 'BINANCE:crypto:btcusdt', exchange: 'BINANCE', code: 'btcusdt', priceScale: 2 }] }, ctx), error => error.code === 'INVALID_PARAM')
  assert.equal(calls.length, 0)
})

test('限流 418/429 归 RATE_LIMIT, 5xx 归 NETWORK, 未知交易对归 NO_DATA', async () => {
  for (const [status, code] of [[429, 'RATE_LIMIT'], [418, 'RATE_LIMIT'], [500, 'NETWORK']]) {
    const { ctx } = harness(() => response({ code: -1, msg: 'x' }, status))
    await assert.rejects(() => binance.quotes({ providerInstanceId: 'bn', securities: [security('BTCUSDT')] }, ctx), error => error instanceof StockError && error.code === code)
  }
  const { ctx } = harness(() => response({ code: -1121, msg: 'Invalid symbol.' }, 400))
  await assert.rejects(() => binance.quotes({ providerInstanceId: 'bn', securities: [security('BTCUSDT')] }, ctx), error => error.code === 'NO_DATA')
})

test('网络错误折叠成可重试的 NETWORK', async () => {
  const { ctx } = harness(() => { throw Error('socket hung up') })
  await assert.rejects(() => binance.quotes({ providerInstanceId: 'bn', securities: [security('BTCUSDT')] }, ctx), error => error.code === 'NETWORK' && error.retryable)
})

test('目录: 全量清单分批取信息, 只留在市 USDT 现货, 精度从 tickSize 推', async () => {
  const info = (symbol, base, tick, extra = {}) => ({ symbol, status: 'TRADING', baseAsset: base, quoteAsset: 'USDT', isSpotTradingAllowed: true, permissions: ['SPOT'], filters: [{ filterType: 'PRICE_FILTER', tickSize: tick }], ...extra })
  const prices = [{ symbol: 'BTCUSDT' }, { symbol: 'DOGEUSDT' }, { symbol: 'ETHUPUSDT' }, { symbol: 'FOOBAR' }]
  const symbols = [info('BTCUSDT', 'BTC', '0.01000000'), info('DOGEUSDT', 'DOGE', '0.00001000'), info('ETHUPUSDT', 'ETHUP', '1', { status: 'BREAK' })]
  const { ctx, calls } = harness(url => {
    if (url.includes('ticker/price')) return response(prices)
    const batch = JSON.parse(decodeURIComponent(url.split('symbols=')[1]))
    return response({ symbols: batch.map(s => symbols.find(row => row.symbol === s)).filter(Boolean) })
  })
  const result = await binance.catalog({ providerInstanceId: 'bn', market: 'BINANCE', capability: 'catalog' }, ctx)
  assert.ok(calls[0].includes('ticker/price'))
  assert.equal(calls.length, 2, '清单一次 + 信息一批')
  const codes = result.items.map(item => item.code)
  assert.deepEqual(codes, ['BTCUSDT', 'DOGEUSDT'])
  assert.ok(result.complete)
  assert.equal(result.items[0].priceScale, 2, '分位精度的对读两位')
  assert.equal(result.items[1].priceScale, 3, '五位可交易精度按量级收成三位展示')
  assert.equal(result.items[0].officialName, 'BTC/USDT')
  assert.equal(result.items[0].listingStatus, 'listed')
})

test('目录探针: 走 probe 且只拉单交易对信息一次', async () => {
  const { ctx, calls } = harness(url => {
    if (!url.includes('exchangeInfo')) throw Error('unexpected ' + url)
    return response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01000000' }] }] })
  })
  const probe = await binance.probe({ capability: 'catalog', market: 'BINANCE' }, ctx)
  assert.equal(probe.status, 'ready')
  assert.equal(calls.length, 1)
})

test('精度字段缺失或越界直接失败, 不静默按整数价入库', async () => {
  const missing = harness(() => response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', filters: [] }] }))
  await assert.rejects(() => binance.instrumentOf('BTCUSDT', missing.ctx), error => error.code === 'BAD_PAYLOAD')
  const outOfRange = harness(() => response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.0000000001' }] }] }))
  await assert.rejects(() => binance.instrumentOf('BTCUSDT', outOfRange.ctx), error => error.code === 'BAD_PAYLOAD')
})

test('K线: 白名单周期, 列序映射, 昨收取倒数第二根收盘', async () => {
  const day = 24 * 60 * 60 * 1000
  const rows = [0, 1, 2].map(index => klineRow(Date.UTC(2026, 11, 1 + index), 100 + index))
  const { ctx, calls } = harness(url => { assert.ok(url.includes('interval=1d')); assert.ok(url.includes('symbol=BTCUSDT')); return response(rows) })
  const result = await binance.kline({ providerInstanceId: 'bn', market: 'BINANCE', code: 'BTCUSDT', period: '1d', adjust: 'none', limit: 3 }, ctx)
  assert.deepEqual(result.candles.map(candle => candle.time), ['2026-12-01', '2026-12-02', '2026-12-03'])
  assert.deepEqual(result.candles.map(candle => [candle.open, candle.close, candle.high, candle.low]), [[99, 100, 102, 98], [100, 101, 103, 99], [101, 102, 104, 100]])
  assert.deepEqual(result.candles.map(candle => [candle.volume, candle.amount]), [[10.5, 100.5], [10.5, 100.5], [10.5, 100.5]])
  assert.equal(result.preClose, 101)
  assert.equal(result.complete, true)
})

test('K线拒绝非白名单周期, 不透传给来源', async () => {
  const { ctx, calls } = harness(() => { throw Error('should not fetch') })
  await assert.rejects(() => binance.kline({ market: 'BINANCE', code: 'BTCUSDT', period: '3d', limit: 10 }, ctx), error => error.code === 'INVALID_PARAM')
  assert.equal(calls.length, 0)
})

test('分时: 24h 窗口 5 分钟线, preClose 取窗口首根开盘', async () => {
  const now = 1796306709012
  const rows = Array.from({ length: 288 }, (_, index) => klineRow(now - 24 * 60 * 60 * 1000 + index * 5 * 60 * 1000, index))
  const { ctx, calls } = harness(url => {
    assert.ok(url.includes('interval=5m'), '固定 5 分钟间隔')
    assert.ok(url.includes(`startTime=${now - 24 * 60 * 60 * 1000}`), '窗口起点是 24h 前')
    return response(rows)
  })
  ctx.now = () => now
  const result = await binance.trend({ providerInstanceId: 'bn', market: 'BINANCE', code: 'BTCUSDT' }, ctx)
  assert.equal(result.candles.length, 288)
  assert.equal(result.candles[0].time, new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(11, 16))
  assert.equal(result.candles[0].at, (now - 24 * 60 * 60 * 1000) / 1000)
  assert.equal(result.preClose, result.candles[0].open)
  assert.equal(result.complete, true)
})

test('能力矩阵: 只声明 BINANCE/crypto, 精度声明在市场范围内', async () => {
  assert.deepEqual(binance.descriptor.markets, ['BINANCE'])
  assert.deepEqual(binance.descriptor.instruments, ['crypto'])
  assert.ok(binance.descriptor.capabilities.includes('quotes') && binance.descriptor.capabilities.includes('catalog') && binance.descriptor.capabilities.includes('kline') && binance.descriptor.capabilities.includes('trend'))
  for (let scale = 0; scale <= 12; scale++) assert.equal(priceScaleAllowed(MARKET_META.BINANCE, scale), scale <= 8, `scale ${scale}`)
})

test('探针: quotes/catalog/kline/trend 都能给出 ready', async () => {
  const info = { symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01000000' }] }] }
  const day = 24 * 60 * 60 * 1000
  const { ctx } = harness(url => {
    if (url.includes('exchangeInfo')) return response(info)
    if (url.includes('ticker/24hr')) return response([tickerRow('BTCUSDT')])
    if (url.includes('klines')) return response(url.includes('5m') ? [klineRow(1796222400000, 1), klineRow(1796222700000, 2)] : [klineRow(Date.UTC(2026, 11, 1), 100), klineRow(Date.UTC(2026, 11, 2), 101)])
    throw Error('unexpected ' + url)
  })
  for (const capability of ['quotes', 'catalog', 'kline', 'trend']) {
    const probe = await binance.probe({ capability, market: 'BINANCE' }, ctx)
    assert.equal(probe.status, 'ready', capability)
    assert.equal(probe.instrument, 'crypto')
  }
})
