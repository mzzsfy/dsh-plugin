// 币安公开行情适配器:quotes/catalog/kline/trend。免凭据, 官方域名下的公开接口, 无正式合同与SLA;
// 默认走 data-api.binance.vision(只读行情域, 在 api.binance.com 不可达的网络里仍可用), 可由实例 endpoints 覆盖。
import { normalizeQuote, makeSecurity, StockError, priceScaleAllowed, priceScaleOf, MARKET_META } from '../market-model.mjs'
const DEFAULT_ENDPOINTS = {
  quotes: 'https://data-api.binance.vision/api/v3/ticker/24hr',
  symbols: 'https://data-api.binance.vision/api/v3/ticker/price',
  instruments: 'https://data-api.binance.vision/api/v3/exchangeInfo',
  kline: 'https://data-api.binance.vision/api/v3/klines',
}
const endpointOf = (ctx, key) => ctx.endpoints?.[key] || DEFAULT_ENDPOINTS[key]
const MARKET = 'BINANCE'
// 24h 行情端点一次最多接受 100 个交易对, 但 21-100 个时单次 weight 是 40, 1-20 个只要 2:
// 自选批量按 20 个一组取, 每分钟额度占用最低
const MAX_SYMBOLS = 20
// 交易对信息按批取: 单次 URL 保持可控, 一次目录同步的请求数随交易对数量线性增长
const INSTRUMENT_BATCH = 100
const PERIODS = { '1d': '1d', '1w': '1w', '1M': '1M' }
// 分时窗口: 24h 滚动, 5 分钟一根, 端点单次上限 500 根
const TREND_INTERVAL = '5m'
const TREND_LIMIT = (24 * 60) / 5
const PROBE_SYMBOL = 'BTCUSDT'
const num = value => { const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN; return Number.isFinite(parsed) ? parsed : null }
// tickSize 是定长小数串("0.01000000"/"1.00000000"), 去掉尾零后的位数就是该交易对的报价精度。
// 缺字段或形态变了就整批失败: 按 0 位精度入库会把 BTC 显示成整数价, 比报错更难发现
function scaleOfTick(tickSize) {
  const match = /^(\d+)\.(\d+)$/.exec(String(tickSize ?? ''))
  if (!match) throw new StockError('BAD_PAYLOAD', '交易对精度字段异常', 502)
  const scale = match[2].replace(/0+$/, '').length
  if (!priceScaleAllowed(MARKET_META[MARKET], scale)) throw new StockError('BAD_PAYLOAD', '交易对精度超出市场范围', 502)
  return scale
}
// 报价精度是合约可交易粒度, 展示位按价格量级分档: 直接照抄 8 位会把 BTC 读成一串没意义的分位小数
const displayScaleOfTick = tickSize => priceScaleOf(MARKET_META[MARKET], scaleOfTick(tickSize))
function assertSymbol(code) {
  if (!MARKET_META[MARKET].codePattern.test(code)) throw new StockError('INVALID_PARAM', '币安交易对代码无效', 400)
  return code
}
async function fetchJson(url, ctx, label) {
  let response
  try {
    response = await ctx.fetch(url, { signal: ctx.signal, redirect: 'error', headers: { Accept: 'application/json' } })
  } catch (e) {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (e instanceof StockError) throw e
    throw new StockError('NETWORK', `无法连接${label}`, 502, { retryable: true })
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    // 418/429 是限流, 5xx 是来源故障; 其余 4xx(无效交易对/参数)属于业务缺失, 不该无限重试
    if (response.status === 418 || response.status === 429) throw new StockError('RATE_LIMIT', '来源请求额度受限', 429, { retryable: true, retryAfterMs: 60 * 1000 })
    if (response.status >= 500) throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
    throw new StockError('NO_DATA', `${label}未返回此交易对`, 422)
  }
  const body = await response.json().catch(e => {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (!(e instanceof SyntaxError)) throw new StockError('NETWORK', `无法读取${label}响应`, 502, { retryable: true })
    throw new StockError('BAD_PAYLOAD', `${label}响应不是JSON`, 502)
  })
  return body
}
function quoteOf(security, row, providerInstanceId, now) {
  const scale = security.priceScale
  // 24h 行情以滚动 24h 开盘价为基准: openPrice 与 priceChange/priceChangePercent 同源,
  // 不能用 prevClosePrice(昨收) 混算, 否则涨跌幅与最高/最低不在同一时间窗
  return normalizeQuote({
    securityId: security.id, providerInstanceId, adapterId: 'binance', providerSymbol: row.symbol,
    last: row.lastPrice, previousClose: row.openPrice, open: row.openPrice, high: row.highPrice, low: row.lowPrice,
    volume: row.volume ?? null, volumeUnit: 'base', amount: row.quoteVolume ?? null, amountUnit: MARKET_META[MARKET].currency,
    quoteAt: Number.isFinite(Number(row.closeTime)) ? new Date(Number(row.closeTime)).toISOString() : null, timestampKind: 'trade',
    receivedAt: now, delayKind: 'unknown', delaySeconds: null, previousCloseKind: 'rolling24h',
  }, scale)
}
function candleOf(row) {
  if (!Array.isArray(row) || row.length < 8) throw new StockError('BAD_PAYLOAD', 'K线列数不足', 502)
  const openTime = Number(row[0])
  if (!Number.isFinite(openTime)) throw new StockError('BAD_PAYLOAD', 'K线时间戳异常', 502)
  return { openTime, time: new Date(openTime).toISOString().slice(0, 10), open: num(row[1]), close: num(row[4]), high: num(row[2]), low: num(row[3]), volume: num(row[5]), amount: num(row[7]) }
}
export const binance = {
  descriptor: {
    adapterId: 'binance', capabilities: ['quotes', 'catalog', 'kline', 'trend'], markets: [MARKET], instruments: ['crypto'],
    maxQuoteBatch: MAX_SYMBOLS, credential: 'none',
    description: '币安公开接口：免凭据，USDT 现货交易对目录/行情/K线/分时，24h 行情语义，非官方无SLA',
    endpointKeys: [{ key: 'quotes', label: '24h 行情批量' }, { key: 'symbols', label: '交易对清单' }, { key: 'instruments', label: '交易对信息' }, { key: 'kline', label: 'K线历史' }],
  },
  async probe(request, ctx) {
    if (request.capability === 'catalog') {
      const security = await this.instrumentOf(PROBE_SYMBOL, ctx)
      return { status: 'ready', capability: 'catalog', market: MARKET, instrument: 'crypto', items: [security] }
    }
    if (request.capability === 'kline') {
      const result = await this.kline({ ...request, securityId: `${MARKET}:crypto:${PROBE_SYMBOL}`, code: PROBE_SYMBOL, period: '1d', adjust: 'none', limit: 3 }, ctx)
      if (!result.candles.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability: 'kline', market: MARKET, instrument: 'crypto' }
    }
    if (request.capability === 'trend') {
      const result = await this.trend({ ...request, securityId: `${MARKET}:crypto:${PROBE_SYMBOL}`, code: PROBE_SYMBOL }, ctx)
      if (!result.candles.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability: 'trend', market: MARKET, instrument: 'crypto' }
    }
    const security = request.securities?.[0] || makeSecurity(MARKET, PROBE_SYMBOL, 'BTC/USDT', { priceScale: 2 })
    const rows = await this.quotes({ ...request, securities: [security] }, ctx)
    if (!rows.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
    return { status: 'ready', capability: 'quotes', market: MARKET, instrument: 'crypto' }
  },
  // 单交易对信息: 探针与按代码补精度共用, 避免为了一个交易对拉整张目录
  async instrumentOf(symbol, ctx) {
    const body = await fetchJson(`${endpointOf(ctx, 'instruments')}?symbols=${encodeURIComponent(JSON.stringify([symbol]))}`, ctx, '币安交易对信息')
    const row = Array.isArray(body?.symbols) ? body.symbols.find(item => item.symbol === symbol) : null
    if (!row || row.status !== 'TRADING' || row.quoteAsset !== 'USDT') throw new StockError('NO_DATA', '来源未返回该交易对', 422)
    const tick = row.filters?.find(filter => filter.filterType === 'PRICE_FILTER')?.tickSize
    return makeSecurity(MARKET, symbol, `${row.baseAsset}/USDT`, { priceScale: scaleOfTick(tick) })
  },
  async catalog(request, ctx) {
    const prices = await fetchJson(endpointOf(ctx, 'symbols'), ctx, '币安交易对清单')
    if (!Array.isArray(prices)) throw new StockError('BAD_PAYLOAD', '交易对清单字段结构异常', 502)
    // 只收 USDT 现货交易对: 币安另有 BUSD/USDC 与杠杆代币, 与统一报价口径不同
    const symbols = [...new Set(prices.filter(row => typeof row?.symbol === 'string' && row.symbol.endsWith('USDT')).map(row => row.symbol))].filter(symbol => MARKET_META[MARKET].codePattern.test(symbol))
    if (!symbols.length) throw new StockError('NO_DATA', '来源未返回 USDT 交易对', 422)
    const items = new Map()
    for (let start = 0; start < symbols.length; start += INSTRUMENT_BATCH) {
      const batch = symbols.slice(start, start + INSTRUMENT_BATCH)
      const body = await fetchJson(`${endpointOf(ctx, 'instruments')}?symbols=${encodeURIComponent(JSON.stringify(batch))}`, ctx, '币安交易对信息')
      const rows = Array.isArray(body?.symbols) ? body.symbols : []
      if (!rows.length) throw new StockError('BAD_PAYLOAD', '交易对信息为空', 502)
      for (const row of rows) {
        if (row.status !== 'TRADING' || row.quoteAsset !== 'USDT' || row.isSpotTradingAllowed === false) continue
        if (Array.isArray(row.permissions) && row.permissions.length && !row.permissions.includes('SPOT')) continue
        if (!batch.includes(row.symbol)) continue
        const tickScale = displayScaleOfTick(row.filters?.find(filter => filter.filterType === 'PRICE_FILTER')?.tickSize)
        items.set(row.symbol, makeSecurity(MARKET, row.symbol, `${row.baseAsset}/USDT`, { priceScale: tickScale, catalogSource: request.providerInstanceId }))
      }
    }
    // 交易对随时可能下架: 缺失批次不是错误, 但全空说明来源形态已变
    if (!items.size) throw new StockError('NO_DATA', '来源没有可用的 USDT 交易对', 422)
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items: [...items.values()], errors: [], valid: true, complete: true, total: items.size }
  },
  async quotes(request, ctx) {
    const symbols = new Map(request.securities.map(security => [assertSymbol(security.code), security]))
    // 超过一次请求上限是调用方的编队错误: 静默截断会把剩下的证券伪装成来源缺数据
    if (symbols.size > MAX_SYMBOLS) throw new StockError('INVALID_PARAM', `币安行情一次最多 ${MAX_SYMBOLS} 只`, 400)
    const params = new URLSearchParams({ symbols: JSON.stringify([...symbols.keys()]) })
    const body = await fetchJson(`${endpointOf(ctx, 'quotes')}?${params}`, ctx, '币安行情')
    if (!Array.isArray(body)) throw new StockError('BAD_PAYLOAD', '行情字段结构异常', 502)
    const seen = new Set(), items = []
    for (const row of body) {
      const security = symbols.get(row?.symbol)
      if (!security) continue
      if (seen.has(row.symbol)) throw new StockError('BAD_PAYLOAD', '报价身份冲突', 502)
      seen.add(row.symbol)
      const quote = quoteOf(security, row, request.providerInstanceId, ctx.now())
      items.push(quote)
    }
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: request.securities.filter(security => !seen.has(security.code)).map(security => ({ securityId: security.id, code: 'NO_DATA', message: '来源未返回此交易对报价' })) }
  },
  async kline(request, ctx) {
    const interval = PERIODS[request.period]
    if (!interval) throw new StockError('INVALID_PARAM', '币安 K 线只支持日/周/月，分时请走分时能力', 400)
    const symbol = assertSymbol(request.code)
    const params = new URLSearchParams({ symbol, interval, limit: String(Math.min(1000, Math.max(1, request.limit))) })
    const rows = await fetchJson(`${endpointOf(ctx, 'kline')}?${params}`, ctx, '币安K线')
    if (!Array.isArray(rows)) throw new StockError('BAD_PAYLOAD', 'K线字段结构异常', 502)
    const candles = []
    let prevTime = -Infinity
    for (const row of rows) {
      const candle = candleOf(row)
      if (candle.openTime <= prevTime) throw new StockError('BAD_PAYLOAD', 'K线时间戳重复或乱序', 502)
      prevTime = candle.openTime
      const { openTime, ...rest } = candle
      candles.push(rest)
    }
    // 昨收等价于上一根已收K线的收盘: 与客户端日K涨跌口径一致, 不额外拉一次日线
    const preClose = candles.length >= 2 ? candles[candles.length - 2].close : null
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), complete: candles.length >= Math.min(1000, request.limit), preClose, candles }
  },
  // 分时: 滚动 24h 的 5 分钟线, 横轴时间按 UTC(市场时区), 与日K的 UTC 日界一致
  async trend(request, ctx) {
    const symbol = assertSymbol(request.code)
    const now = ctx.now()
    const startTime = now - 24 * 60 * 60 * 1000
    const params = new URLSearchParams({ symbol, interval: TREND_INTERVAL, startTime: String(startTime), limit: String(TREND_LIMIT) })
    const rows = await fetchJson(`${endpointOf(ctx, 'kline')}?${params}`, ctx, '币安分时')
    if (!Array.isArray(rows)) throw new StockError('BAD_PAYLOAD', '分时字段结构异常', 502)
    const candles = []
    let prevTime = -Infinity
    for (const row of rows) {
      const candle = candleOf(row)
      if (candle.openTime <= prevTime) throw new StockError('BAD_PAYLOAD', '分时时间戳重复或乱序', 502)
      prevTime = candle.openTime
      const at = candle.openTime / 1000
      candles.push({
        time: new Date(candle.openTime).toISOString().slice(11, 16),
        at,
        open: candle.open, close: candle.close, high: candle.high, low: candle.low,
        volume: candle.volume, amount: candle.amount, avg: null,
      })
    }
    if (!candles.length) throw new StockError('NO_DATA', '来源未返回此交易对分时', 422)
    // 24h 窗口没有"昨收": 基准取窗口首根开盘价, 与 24h 涨跌的口径一致
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), complete: true, preClose: candles[0].open, candles }
  },
}
