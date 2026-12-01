import test from 'node:test'
import assert from 'node:assert/strict'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { sina } from '../src/providers/sina.mjs'
import { tencent } from '../src/providers/tencent.mjs'
import { finnhub } from '../src/providers/finnhub.mjs'
import { tushare } from '../src/providers/tushare.mjs'
import { StockError } from '../src/market-model.mjs'

const cn = { id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }
const us = { id: 'XNAS:equity:AAPL', exchange: 'XNAS', code: 'AAPL' }
const history = { providerInstanceId: 'fixture', market: cn.exchange, code: cn.code, period: '1d', limit: 1 }
const quote = (provider, security = cn) => ctx => provider.quotes({ providerInstanceId: 'fixture', securities: [security] }, ctx)
const context = fetch => ({ fetch, now: () => 0, signal: new AbortController().signal, credential: () => 'fixture' })
const network = { code: 'NETWORK', status: 502, retryable: true }

for (const [name, invoke, status, expected] of [
  ['东财报价', quote(eastmoney), 503, network],
  ['新浪报价', quote(sina), 500, network],
  ['新浪目录', ctx => sina.catalog(history, ctx), 503, network],
  ['腾讯报价', quote(tencent), 502, network],
  ['腾讯 K 线', ctx => tencent.kline(history, ctx), 500, network],
  ['腾讯分时', ctx => tencent.trend(history, ctx), 503, network],
  ['Finnhub 报价', quote(finnhub, us), 500, network],
  ['Finnhub 鉴权', quote(finnhub, us), 403, { code: 'AUTH', status: 401 }],
  ['Finnhub 限流', quote(finnhub, us), 429, { code: 'RATE_LIMIT', retryAfterMs: 60 * 1000 }],
  ['Tushare 报价', quote(tushare), 503, network],
  ['Tushare 限流', quote(tushare), 429, { code: 'RATE_LIMIT', retryAfterMs: 20 * 1000 }],
]) {
  test(`${name} 独立收到 HTTP ${status} 时释放未读体，保留原状态错误`, async () => {
    // 源的取消失败不能取代已经收到的 HTTP 状态。
    let cancellations = 0
    const body = new ReadableStream({
      pull(controller) { controller.close() },
      cancel() { cancellations++; throw Error('cancel failed') },
    }, { highWaterMark: 0 })
    const response = new Response(body, { status, headers: { 'Retry-After': '20' } })
    await assert.rejects(invoke(context(async () => response)), expected)
    assert.equal(cancellations, 1, '未读的错误体应主动取消一次')
  })
}

for (const status of [200, 403]) {
  test(`东财 HTTP ${status} 验证页仍报 CHALLENGE 且不遗留原始响应体`, async () => {
    const response = new Response('<html>安全验证</html>', { status })
    await assert.rejects(quote(eastmoney)(context(async () => response)), { code: 'CHALLENGE' })
    assert.equal(response.bodyUsed, true)
  })
}

test('物理出口的限流错误不被 provider 包装或清空冷却窗口', async () => {
  const error = new StockError('RATE_LIMIT', 'fixture', 429, { retryable: true, retryAfterMs: 2 * 60 * 1000 })
  for (const invoke of [quote(eastmoney), quote(sina), ctx => sina.catalog(history, ctx), quote(tencent), quote(finnhub, us), quote(tushare)]) {
    await assert.rejects(invoke(context(async () => { throw error })), e => e === error)
  }
})
