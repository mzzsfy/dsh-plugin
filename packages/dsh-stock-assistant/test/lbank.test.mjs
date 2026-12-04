// LBank 适配器: 单对并发报价/目录并集/K线窗口分页/分时窗口, 全部离线夹具
import test from 'node:test'
import assert from 'node:assert/strict'
import { lbank } from '../src/providers/lbank.mjs'
import { StockError, makeSecurity } from '../src/market-model.mjs'

const security = (code, priceScale = 2) => makeSecurity('LBANK', code, `${code.replace('USDT', '')}/USDT`, { priceScale })
const ok = data => ({ ok: true, status: 200, json: async () => ({ result: 'true', msg: 'Success', data, error_code: 0, ts: 1 }) })
const tickerRow = (pair, extra = {}) => ({ symbol: pair, ticker: { latest: 52793.99, high: 60181.94, low: 50867.71, change: -11.02, vol: 7119.613, turnover: 391970611.87 }, timestamp: 1796310025944, ...extra })
const klineRow = (openTime, close) => [openTime, close - 1, close + 2, close - 2, close, 11.00667]
const DAY = 24 * 60 * 60
// 日线网格是 UTC+8 零点: 夹具用同一个偏移造行, 否则断言在 UTC 与 UTC+8 下都会通过(观察不到日界错)
const OFFSET_MS = 8 * 60 * 60 * 1000

function harness(routes, now = 1796310025944) {
  const calls = []
  const ctx = { now: () => now, signal: new AbortController().signal, fetch: async url => { calls.push(String(url)); return routes(String(url)) } }
  return { ctx, calls }
}

test('报价: 涨跌幅反推 24h 基准, 体量基础币, 多只走全市场快照一次请求', async () => {
  const { ctx, calls } = harness(url => {
    assert.ok(url.includes('ticker/24hr.do?symbol=all'), url)
    return ok([tickerRow('btc_usdt'), tickerRow('shib_usdt', { ticker: { latest: 0.00000352, change: 2.83, vol: 1, turnover: 2 } })])
  })
  const result = await lbank.quotes({ providerInstanceId: 'lb', securities: [security('BTCUSDT'), security('SHIBUSDT', 8)] }, ctx)
  assert.equal(calls.length, 1, '批量报价是一次上游请求: 编队与额度都按 1 次算')
  const quote = result.items[0]
  assert.equal(quote.last, '52793.99')
  assert.equal(quote.previousCloseKind, 'rolling24h')
  // 反推基准与端点涨跌幅自洽: changePct = (last-prev)/prev*100 ≈ -11.02
  assert.equal(quote.changePct, '-11.02')
  assert.equal(quote.volumeUnit, 'base')
  assert.equal(quote.amountUnit, 'USDT')
  assert.equal(quote.quoteAt, new Date(1796310025944).toISOString())
  // 8 位精度的对按逐对精度归一, 不被市场缺省值改写
  assert.equal(result.items[1].last, '0.00000352')
  assert.equal(result.errors.length, 0)
})

test('极小价格按指数记法给出时也能定点, 不丢成缺失', async () => {
  const { ctx } = harness(url => url.includes('symbol=elon_usdt') ? ok([tickerRow('elon_usdt', { ticker: { latest: 1.535e-8, change: 12.5, vol: 1, turnover: 2 } })]) : ok([]))
  const result = await lbank.quotes({ providerInstanceId: 'lb', securities: [security('ELONUSDT', 12)] }, ctx)
  assert.equal(result.errors.length, 0)
  assert.equal(result.items[0].last, '0.000000015350')
  assert.equal(result.items[0].previousClose, '0.000000013644')
})

test('报价缺行记 NO_DATA 而不整批失败', async () => {
  const { ctx } = harness(() => ok([tickerRow('btc_usdt')]))
  const result = await lbank.quotes({ providerInstanceId: 'lb', securities: [security('BTCUSDT'), security('ETHUSDT')] }, ctx)
  assert.equal(result.items.length, 1)
  assert.deepEqual(result.errors, [{ securityId: 'LBANK:crypto:ETHUSDT', code: 'NO_DATA', message: '来源未返回此交易对报价' }])
})

test('业务形态异常: result=false 归 NO_DATA, 空目录报 NO_DATA, 网络错误归 NETWORK', async () => {
  const refused = harness(() => ({ ok: true, status: 200, json: async () => ({ result: 'false', msg: 'currency pair nonsupport', error_code: 10008 }) }))
  await assert.rejects(() => lbank.kline({ market: 'LBANK', code: 'BTCUSDT', period: '1d', limit: 3 }, refused.ctx), error => error.code === 'NO_DATA')
  await assert.rejects(() => lbank.catalog({ providerInstanceId: 'lb', market: 'LBANK', capability: 'catalog' }, refused.ctx), error => error.code === 'NO_DATA')
  const empty = harness(url => ok(url.includes('symbol=all') ? [] : [{ symbol: 'btc_usdt', priceAccuracy: '2' }]))
  await assert.rejects(() => lbank.catalog({ providerInstanceId: 'lb', market: 'LBANK', capability: 'catalog' }, empty.ctx), error => error.code === 'NO_DATA')
  const down = harness(() => { throw Error('reset') })
  await assert.rejects(() => lbank.kline({ market: 'LBANK', code: 'BTCUSDT', period: '1d', limit: 3 }, down.ctx), error => error.code === 'NETWORK' && error.retryable)
})

test('目录: 行情清单与精度表取交集, 只留有精度的 USDT 对', async () => {
  const { ctx, calls } = harness(url => {
    if (url.includes('symbol=all')) return ok([tickerRow('btc_usdt'), tickerRow('doge_usdt', { ticker: { latest: 0.07 } }), { symbol: 'btc_eth', ticker: { latest: 20 } }])
    if (url.includes('accuracy.do')) return ok([{ symbol: 'btc_usdt', priceAccuracy: '2' }, { symbol: 'doge_usdt', priceAccuracy: '5' }, { symbol: 'noa_usdt', priceAccuracy: '2' }])
    throw Error('unexpected ' + url)
  })
  const result = await lbank.catalog({ providerInstanceId: 'lb', market: 'LBANK', capability: 'catalog' }, ctx)
  assert.equal(calls.length, 2)
  assert.deepEqual(result.items.map(item => item.code), ['BTCUSDT', 'DOGEUSDT'], '无精度的对跳过, 非 USDT 对不收')
  assert.equal(result.items[1].priceScale, 5)
  assert.ok(result.complete)
})

test('目录探针: 走 probe 且只拉精度表一次', async () => {
  const { ctx, calls } = harness(url => ok(url.includes('accuracy.do') ? [{ symbol: 'btc_usdt', priceAccuracy: '2' }] : []))
  const probe = await lbank.probe({ capability: 'catalog', market: 'LBANK' }, ctx)
  assert.equal(probe.status, 'ready')
  assert.equal(calls.length, 1)
})

test('目录丢掉精度超出上限(>12 位)的交易对: 定点表示不了的价格不能入库', async () => {
  const { ctx } = harness(url => {
    if (url.includes('symbol=all')) return ok([tickerRow('btc_usdt'), tickerRow('coon_usdt', { ticker: { latest: 1e-15 } })])
    if (url.includes('accuracy.do')) return ok([{ symbol: 'btc_usdt', priceAccuracy: '2' }, { symbol: 'coon_usdt', priceAccuracy: '15' }])
    throw Error('unexpected ' + url)
  })
  const result = await lbank.catalog({ providerInstanceId: 'lb', market: 'LBANK', capability: 'catalog' }, ctx)
  assert.deepEqual(result.items.map(item => item.code), ['BTCUSDT'])
})

// 上游 K 线语义: 从 time 那根起向后给 size 根, 不含未来。网格按 UTC+8 日界(与 MARKET_META.LBANK.timezone 同源),
// 5 分钟网格被 8 小时整除, 两种周期共用同一对齐; 行数在 now 处截断, 不会造出未来 K
function windowRows(url, nowMs, stepMs, closeOf) {
  const params = new URL(url).searchParams
  const anchorMs = Number(params.get('time')) * 1000, size = Number(params.get('size'))
  const first = Math.floor((anchorMs + OFFSET_MS) / stepMs) * stepMs - OFFSET_MS
  const last = Math.floor((nowMs + OFFSET_MS) / stepMs) * stepMs - OFFSET_MS
  const rows = []
  for (let index = 0; index < size && first + index * stepMs <= last; index += 1) rows.push(klineRow((first + index * stepMs) / 1000, closeOf(first + index * stepMs)))
  return rows
}

test('K线: 起点按 limit 回看, 末根是当根未收完的 K, 昨收取倒数第二根收盘', async () => {
  // 本地时间取在跨日之后(UTC 仍是前一日): 用 UTC 日界造行会落到 12-03, 断言能区分两种日界
  const now = Date.UTC(2026, 11, 3, 17, 30, 25)
  const dayOf = time => Math.floor((time + OFFSET_MS) / (DAY * 1000))
  const harnessK = harness(url => ok(windowRows(url, now, DAY * 1000, time => dayOf(time))), now)
  const result = await lbank.kline({ providerInstanceId: 'lb', market: 'LBANK', code: 'BTCUSDT', period: '1d', adjust: 'none', limit: 5 }, harnessK.ctx)
  assert.deepEqual(result.candles.map(candle => candle.close), [20787, 20788, 20789, 20790, 20791], '恰好 5 根, 从 4 天前到今天')
  assert.equal(result.candles.at(-1).time, '2026-12-04', 'UTC+8 日界标签, 末根是今天')
  assert.equal(result.preClose, 20790, '昨收取上一根收盘, 不是更早一根')
  assert.ok(result.complete)
})

// 月线没有固定步长: 起点是目标首月的 UTC+8 一号零点, 夹具按日历月造行
function monthRows(url, nowMs, closeOf) {
  const params = new URL(url).searchParams
  const anchor = new Date(Number(params.get('time')) * 1000 + OFFSET_MS)
  const rows = []
  for (let index = 0; index < Number(params.get('size')); index += 1) {
    const month = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + index, 1) - OFFSET_MS
    if (month > nowMs) break
    rows.push(klineRow(month / 1000, closeOf(month)))
  }
  return rows
}

test('K线: 月线起点按日历月回推, 不受 30 天近似影响', async () => {
  const now = Date.UTC(2026, 11, 3, 17, 30, 25)
  const monthOf = time => { const local = new Date(time + OFFSET_MS); return local.getUTCFullYear() * 12 + local.getUTCMonth() }
  const harnessK = harness(url => ok(monthRows(url, now, time => monthOf(time) % 100)), now)
  // 36 个月: 30 天近似累计偏出约半个月, 起点会落到上一个月, 末月随之少两根
  const result = await lbank.kline({ providerInstanceId: 'lb', market: 'LBANK', code: 'BTCUSDT', period: '1M', adjust: 'none', limit: 36 }, harnessK.ctx)
  assert.equal(result.candles.length, 36)
  assert.equal(result.candles[0].time, '2024-01-01', '首根是日历回推的那一月')
  assert.equal(result.candles.at(-1).time, '2026-12-01', '末根是当月')
  assert.equal(result.complete, true)
  assert.equal(result.preClose, result.candles[34].close, '昨收取上一根月线收盘')
})

test('K线: 历史不足 limit 时按时长记账, 不向前翻页', async () => {
  const now = Date.UTC(2026, 11, 3, 17, 30, 25)
  const dayOf = time => Math.floor((time + OFFSET_MS) / (DAY * 1000))
  // 只上市 4 天: 起点落在上市前, 上游只回 4 根, 不能拼出更多也不该反复回源
  const harnessK = harness(url => ok(windowRows(url, now, DAY * 1000, time => dayOf(time)).filter(row => dayOf(row[0] * 1000) >= 20788)), now)
  const result = await lbank.kline({ providerInstanceId: 'lb', market: 'LBANK', code: 'BTCUSDT', period: '1d', adjust: 'none', limit: 5 }, harnessK.ctx)
  assert.deepEqual(result.candles.map(candle => candle.close), [20788, 20789, 20790, 20791])
  assert.equal(result.complete, false, '不满 limit 如实报不完整')
  assert.equal(result.preClose, 20790)
  assert.equal(harnessK.calls.length, 1, '一次请求取满, 不回源翻页')
})

test('K线拒绝非白名单周期, 分时末根是当前 5 分钟', async () => {
  const refused = harness(() => { throw Error('should not fetch') })
  await assert.rejects(() => lbank.kline({ market: 'LBANK', code: 'BTCUSDT', period: '3d', limit: 10 }, refused.ctx), error => error.code === 'INVALID_PARAM')
  const now = 1796310025944
  const offset = 8 * 60 * 60
  const trendHarness = harness(url => {
    const params = new URL(url).searchParams
    assert.equal(params.get('type'), 'minute5')
    const anchor = Number(params.get('time')) * 1000
    assert.ok(anchor <= now - 24 * 60 * 60 * 1000 + 5 * 60 * 1000, '窗口起点不早于对齐后的 24h 前')
    assert.equal(anchor % (5 * 60 * 1000), 0, '起点对齐 5 分钟网格')
    return ok(windowRows(url, now, 5 * 60 * 1000, time => time / (DAY * 1000)))
  }, now)
  const result = await lbank.trend({ providerInstanceId: 'lb', market: 'LBANK', code: 'BTCUSDT' }, trendHarness.ctx)
  assert.equal(result.candles.length, 288)
  assert.equal(result.candles.at(-1).at, Math.floor(now / (5 * 60 * 1000)) * 300, '末根是当前未走完的 5 分钟')
  assert.equal(result.candles[287].at - result.candles[0].at, 287 * 300, '整段 288 根无缝')
  // 横轴标签与 MARKET_META.LBANK.timezone 同源(UTC+8)
  assert.equal(result.candles[0].time, new Date(result.candles[0].at * 1000 + offset * 1000).toISOString().slice(11, 16))
  assert.equal(result.preClose, result.candles[0].open)
})

test('能力矩阵与身份: 只声明 LBANK/crypto', async () => {
  assert.deepEqual(lbank.descriptor.markets, ['LBANK'])
  assert.deepEqual(lbank.descriptor.instruments, ['crypto'])
  assert.equal(lbank.descriptor.capabilities.includes('quotes') && lbank.descriptor.capabilities.includes('catalog') && lbank.descriptor.capabilities.includes('kline') && lbank.descriptor.capabilities.includes('trend'), true)
  assert.throws(() => makeSecurity('LBANK', 'btc_usdt', 'BTC/USDT', { priceScale: 2 }), '对外代码必须大写无分隔')
})

test('探针: quotes/catalog/kline/trend 都给出 ready', async () => {
  const day = DAY
  const { ctx } = harness(url => {
    if (url.includes('accuracy.do')) return ok([{ symbol: 'btc_usdt', priceAccuracy: '2' }])
    if (url.includes('ticker/24hr.do')) return ok([tickerRow('btc_usdt')])
    const anchor = Number(new URL(url).searchParams.get('time'))
    return ok(url.includes('minute5') ? [klineRow(anchor, 10), klineRow(anchor + 300, 11)] : [klineRow(anchor, 10), klineRow(anchor + day, 11)])
  })
  for (const capability of ['quotes', 'catalog', 'kline', 'trend']) {
    const probe = await lbank.probe({ capability, market: 'LBANK' }, ctx)
    assert.equal(probe.status, 'ready', capability)
    assert.equal(probe.instrument, 'crypto')
  }
})
