// 雪球适配器: 5 市场报价、匿名 token 缓存、多余字段透传
import test from 'node:test'
import assert from 'node:assert/strict'
import { xueqiu } from '../src/providers/xueqiu.mjs'
import { StockError } from '../src/market-model.mjs'

const HOME = 'https://www.xueqiu.com/'
const homeResponse = (...cookies) => ({ ok: true, headers: { getSetCookie: () => cookies } })
const quoteResponse = (...rows) => ({ ok: true, json: async () => body(rows) })
const cnRequest = () => ({ providerInstanceId: 'xq', securities: [security('XSHG', '600519')] })
const security = (exchange, code) => ({ id: `${exchange}:equity:${code}`, exchange, code, officialName: code, instrument: 'equity' })
const body = (rows) => ({ data: { items: rows.map(quote => ({ quote })) } })
const row = (symbol, extra = {}) => ({ symbol, name: symbol, currency: 'CNY', current: 10, last_close: 9, open: 9.5, high: 10.5, low: 9.4, volume: 1234, amount: 5678, turnover_rate: 0.5, market_capital: 9000, timestamp: 1793862000000, ...extra })

function harness(handler) {
  const calls = []
  const ctx = {
    now: () => 1000,
    signal: new AbortController().signal,
    fetch: async (url, init) => { calls.push({ url: String(url), headers: init?.headers || {} }); return handler(String(url), init, calls.length) },
  }
  return { ctx, calls }
}

test('X01 沪深港美一次混装: symbol 拼装与字段映射', async () => {
  const { ctx, calls } = harness(async (url) => {
    if (url.includes('xueqiu.com/') && !url.includes('batch')) return { ok: true, status: 200, headers: { getSetCookie: () => ['xq_a_token=abc; Path=/'] } }
    return { ok: true, status: 200, json: async () => body([row('SH600519'), row('SZ000001'), row('00700', { currency: 'HKD' }), row('AAPL', { currency: 'USD' })]) }
  })
  const result = await xueqiu.quotes({ providerInstanceId: 'xq', securities: [security('XSHG', '600519'), security('XSHE', '000001'), security('XHKG', '00700'), security('XNAS', 'AAPL')] }, ctx)
  assert.equal(calls.length, 2, '先取 token 再批量报价')
  assert.equal(calls[0].url, 'https://www.xueqiu.com/', '冷启动直接访问雪球首页，省掉重定向')
  assert.ok(calls[1].url.includes('symbol=SH600519,SZ000001,00700,AAPL'), '港美不加前缀')
  assert.ok(String(calls[1].headers.Cookie).includes('xq_a_token=abc'))
  assert.equal(result.items.length, 4)
  const hk = result.items.find(i => i.securityId === 'XHKG:equity:00700')
  assert.equal(hk.last, '10.00')
  assert.equal(hk.volume, '1234')
  assert.equal(hk.amountUnit, 'HKD')
  assert.equal(hk.turnoverRate, 0.5)
  assert.equal(hk.marketCapital, 9000)
  assert.equal(hk.quoteAt, new Date(1793862000000).toISOString())
})

test('X02 token 进程内缓存, 第二次请求不再访问首页', async () => {
  const { ctx, calls } = harness(async (url) => {
    if (url.includes('xueqiu.com/') && !url.includes('batch')) return { ok: true, status: 200, headers: { getSetCookie: () => ['xq_a_token=abc; Path=/'] } }
    return { ok: true, status: 200, json: async () => body([row('SH600519')]) }
  })
  const request = { providerInstanceId: 'xq', securities: [security('XSHG', '600519')] }
  await xueqiu.quotes(request, ctx)
  const after = calls.length
  await xueqiu.quotes(request, ctx)
  assert.equal(calls.length, after + 1, '只多一次报价请求')
})

test('雪球 token 到 TTL 才重新访问首页', async () => {
  let now = 1000, homes = 0
  const { ctx, calls } = harness(async url => url === HOME ? homeResponse(`xq_a_token=${++homes}; Path=/`) : quoteResponse(row('SH600519')))
  ctx.now = () => now
  await xueqiu.quotes(cnRequest(), ctx)
  now += 30 * 60 * 1000 - 1
  await xueqiu.quotes(cnRequest(), ctx)
  now++
  await xueqiu.quotes(cnRequest(), ctx)
  assert.equal(homes, 2)
  assert.deepEqual(calls.filter(call => call.url !== HOME).map(call => call.headers.Cookie), ['xq_a_token=1', 'xq_a_token=1', 'xq_a_token=2'])
})

test('雪球同一出口冷启动只获取一次 token，取消等待者不发送报价', async () => {
  const egressKey = {}, cancelled = new AbortController()
  let releaseHome
  const homepage = new Promise(resolve => { releaseHome = resolve })
  const handler = async url => url === HOME ? homepage : quoteResponse(row('SH600519'))
  const primary = harness(handler), waiting = harness(handler)
  primary.ctx.egressKey = waiting.ctx.egressKey = egressKey
  waiting.ctx.signal = cancelled.signal
  const first = xueqiu.quotes(cnRequest(), primary.ctx)
  const second = xueqiu.quotes(cnRequest(), waiting.ctx)
  cancelled.abort()
  releaseHome(homeResponse('xq_a_token=shared; Path=/'))
  await assert.rejects(second, { code: 'CANCELLED' })
  assert.equal((await first).items[0]?.last, '10.00')
  assert.deepEqual(primary.calls.map(call => call.url === HOME), [true, false])
  assert.deepEqual(waiting.calls, [])
})

test('雪球同出口 A 的本地限额不影响 B 获取 token', async () => {
  const egressKey = {}
  let rejectHome
  const blocked = new Promise((_, reject) => { rejectHome = reject })
  const a = harness(async () => blocked)
  const b = harness(async url => url === HOME ? homeResponse('xq_a_token=b; Path=/') : quoteResponse(row('SH600519')))
  a.ctx.egressKey = b.ctx.egressKey = egressKey
  const denied = assert.rejects(xueqiu.quotes(cnRequest(), a.ctx), { code: 'RATE_LIMIT' })
  const allowed = xueqiu.quotes(cnRequest(), b.ctx)
  rejectHome(new StockError('RATE_LIMIT', 'A quota', 429, { budgetLimit: 'day' }))
  await denied
  assert.equal((await allowed).items[0]?.last, '10.00')
  assert.deepEqual(b.calls.map(call => call.url === HOME), [true, false])
})

test('X03 令牌失效后首页只返回其他 cookie 时，终止且不使用其他 cookie', async () => {
  let homes = 0
  const { ctx, calls } = harness(async url => {
    if (url === HOME) return ++homes === 1 ? homeResponse('xq_a_token=old; Path=/') : homeResponse('device_id=fallback; Path=/', 'xq_a_token=; Path=/')
    return { ok: false, status: 400 }
  })
  await assert.rejects(xueqiu.quotes(cnRequest(), ctx), { code: 'BAD_PAYLOAD' })
  assert.equal(calls.filter(call => call.url !== HOME).length, 1)
})

for (const status of [400, 401]) {
  test(`雪球 ${status} 刷新一次，两次请求都仅带 xq_a_token 及 Referer`, async () => {
    let homes = 0
    const { ctx, calls } = harness(async (url, init) => {
      if (url === HOME) return homeResponse('log_id=ignored; Path=/', `xq_a_token=${++homes === 1 ? 'old' : 'new'}; Path=/`, 'other=ignored; Path=/')
      return init.headers.Cookie === 'xq_a_token=new' ? quoteResponse(row('SH600519')) : { ok: false, status }
    })
    assert.equal((await xueqiu.quotes(cnRequest(), ctx)).items[0]?.last, '10.00')
    assert.equal(homes, 2)
    assert.deepEqual(calls.filter(call => call.url !== HOME).map(call => [call.headers.Cookie, call.headers.Referer]), [['xq_a_token=old', HOME], ['xq_a_token=new', HOME]])
  })
}

test('雪球第二次仍 401 时终止重试', async () => {
  const { ctx, calls } = harness(async url => url === HOME ? homeResponse('xq_a_token=bad; Path=/') : { ok: false, status: 401 })
  await assert.rejects(xueqiu.quotes(cnRequest(), ctx), { code: 'NETWORK' })
  assert.equal(calls.length, 4)
})

test('雪球不同出口同时取价时各用自己的 token', async () => {
  const fixtures = ['first', 'second'].map(token => harness(async (url, init) => {
    if (url === HOME) return homeResponse(`xq_a_token=${token}; Path=/`)
    assert.equal(init.headers.Cookie, `xq_a_token=${token}`)
    return quoteResponse(row('SH600519'))
  }))
  await Promise.all(fixtures.map(({ ctx }) => xueqiu.quotes(cnRequest(), ctx)))
  await Promise.all(fixtures.map(({ ctx }) => xueqiu.quotes(cnRequest(), ctx)))
  assert.deepEqual(fixtures.map(({ calls }) => calls.filter(call => call.url === HOME).length), [1, 1])
})

test('雪球同一出口两次旧 token 被拒时共用一次刷新，迟到的拒绝不会清掉新 token', async () => {
  const egressKey = {}
  let markDelayed, releaseDelayed
  const delayedStarted = new Promise(resolve => { markDelayed = resolve })
  const release = new Promise(resolve => { releaseDelayed = resolve })
  let homes = 0, warming = true
  const handler = delay => async (url, init) => {
    if (url === HOME) return homeResponse(`xq_a_token=${++homes === 1 ? 'old' : 'new'}; Path=/`)
    if (warming || init.headers.Cookie === 'xq_a_token=new') return quoteResponse(row('SH600519'))
    if (delay) { markDelayed(); await release }
    return { ok: false, status: 400 }
  }
  const fast = { ...harness(handler(false)).ctx, egressKey }
  const slow = { ...harness(handler(true)).ctx, egressKey }
  await xueqiu.quotes(cnRequest(), fast)
  warming = false
  const pending = xueqiu.quotes(cnRequest(), slow)
  try {
    await delayedStarted
    await xueqiu.quotes(cnRequest(), fast)
  } finally { releaseDelayed() }
  const result = await pending
  assert.equal(result.items[0]?.last, '10.00')
  assert.equal(homes, 2)
})

test('雪球现价和 OHLC 按公共分位口径对 4.755 四舍五入', async () => {
  const { ctx } = harness(async url => url === HOME ? homeResponse('xq_a_token=fixture; Path=/') : quoteResponse(row('SH600519', { current: 4.755, last_close: '4.745', open: '4.755', high: 4.755, low: 4.755 })))
  const { last, previousClose, open, high, low, change } = (await xueqiu.quotes(cnRequest(), ctx)).items[0]
  assert.deepEqual([last, previousClose, open, high, low, change], ['4.76', '4.75', '4.76', '4.76', '4.76', '0.01'])
})

test('X04 来源返回 null 报价项时跳过并记 NO_DATA', async () => {
  const { ctx } = harness(async (url) => {
    if (url.includes('xueqiu.com/') && !url.includes('batch')) return { ok: true, status: 200, headers: { getSetCookie: () => ['xq_a_token=abc; Path=/'] } }
    return { ok: true, status: 200, json: async () => body([null]) }
  })
  const result = await xueqiu.quotes({ providerInstanceId: 'xq', securities: [security('XHKG', '00700')] }, ctx)
  assert.equal(result.items.length, 0)
  assert.equal(result.errors[0].code, 'NO_DATA')
})

test('X05 探针覆盖五市场且不支持的交易所直接拒绝', async () => {
  const { ctx } = harness(async (url) => {
    if (url.includes('xueqiu.com/') && !url.includes('batch')) return { ok: true, status: 200, headers: { getSetCookie: () => ['xq_a_token=abc; Path=/'] } }
    return { ok: true, status: 200, json: async () => body([row('00700', { currency: 'HKD' })]) }
  })
  const ready = await xueqiu.probe({ capability: 'quotes', market: 'XHKG' }, ctx)
  assert.equal(ready.status, 'ready')
  await assert.rejects(() => xueqiu.probe({ capability: 'quotes', market: 'XJPX' }, ctx), (e) => e.code === 'UNSUPPORTED_CAPABILITY')
})

test('X06 来源给 null 的字段按缺失下发, 不当成 0', async () => {
  const { ctx } = harness(async (url) => {
    if (url.includes('xueqiu.com/') && !url.includes('batch')) return { ok: true, status: 200, headers: { getSetCookie: () => ['xq_a_token=abc; Path='] } }
    return { ok: true, status: 200, json: async () => body([row('SH600519', { volume: null, amount: null, turnover_rate: null, market_capital: null, timestamp: null })]) }
  })
  const result = await xueqiu.quotes({ providerInstanceId: 'xq', securities: [security('XSHG', '600519')] }, ctx)
  const quote = result.items[0]
  assert.equal(quote.volume, null, '缺量不能变 0 股')
  assert.equal(quote.amount, null, '缺额不能变 0 元')
  assert.equal(quote.turnoverRate, null, '缺换手率不能变 0.00%')
  assert.equal(quote.marketCapital, null, '缺市值不能变 0')
  assert.equal(quote.quoteAt, null, '缺时间戳不能变 1970')
})
