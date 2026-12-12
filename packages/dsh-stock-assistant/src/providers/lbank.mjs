// LBank 公开行情适配器(V2):quotes/catalog/kline/trend。免凭据,非官方端点,无SLA;
// V2 已被官方标记 2027-01 下线, 届时迁 V3。报价走全市场快照, 一次请求覆盖 QUOTE_BATCH 只; 只查一只时改用单对端点。
import { normalizeQuote, makeSecurity, StockError, MARKET_META, priceScaleOf } from '../market-model.mjs'
const DEFAULT_ENDPOINTS = {
  quotes: 'https://api.lbkex.com/v2/ticker/24hr.do',
  instruments: 'https://api.lbkex.com/v2/accuracy.do',
  kline: 'https://api.lbkex.com/v2/kline.do',
}
const endpointOf = (ctx, key) => ctx.endpoints?.[key] || DEFAULT_ENDPOINTS[key]
const MARKET = 'LBANK'
// 报价端点只收单个交易对, 多只报价走全量快照一次拿全市场: 批量语义是"一次请求覆盖 N 只",
// 与逐对扇出相比省掉 N-1 次组内间隔, 也才对得上编队与额度的请求计数
const QUOTE_BATCH = 60
// 行情端点报错按业务缺失处理: result=false 是"无此交易对", 不是网络故障
// K线端点要求 time 必填, 语义是「从 time 那根起向后给 size 根」(不含未来, 日/周/月网格按 UTC+8 日界);
// size 就是返回根数上限, 所以按 limit 一次取满, 不需要翻页。周/月步长按 7/30 天近似, 网格由上游对齐
const KLINE_TYPES = { '1d': 'day1', '1w': 'week1', '1M': 'month1' }
const KLINE_STEP_SECONDS = { day1: 24 * 60 * 60, week1: 7 * 24 * 60 * 60 }
// 月线没有固定秒数: 以 UTC+8 每月一号为零点回推 months 个月(跨年由 Date 归一)
function monthStartOf(nowMs, months) {
  const local = new Date(nowMs + MARKET_OFFSET_MS)
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - months, 1) - MARKET_OFFSET_MS
}
// K线时间戳与标签都按 UTC+8 日界, 与 MARKET_META.LBANK.timezone 同源
const MARKET_OFFSET_MS = 8 * 60 * 60 * 1000
const TREND_TYPE = 'minute5'
const TREND_BARS = (24 * 60) / 5
const PROBE_CODE = 'BTCUSDT'
const num = value => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : null
}
// 交易对代码对外用大写无分隔(BTCUSDT); LBank 接口用小写下划线对(btc_usdt)
const LBANK_CODE = code => `${code.replace(/USDT$/, '')}_usdt`.toLowerCase()
const API_CODE = pair => pair.replace('_', '').toUpperCase()
async function fetchJson(url, ctx, label) {
  let response
  try {
    response = await ctx.fetch(url, { signal: ctx.signal, redirect: 'error', headers: { Accept: 'application/json' } })
  } catch (e) {
    // executor 已把限流/额度/超时归好类, 再包一层会把 RATE_LIMIT 降级成网络故障, 冷却与退避全失效
    if (e instanceof StockError) throw e
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    throw new StockError('NETWORK', `无法连接${label}`, 502, { retryable: true })
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    if (response.status === 429) throw new StockError('RATE_LIMIT', '来源请求额度受限', 429, { retryable: true, retryAfterMs: 60 * 1000 })
    if (response.status >= 500) throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
    throw new StockError('NO_DATA', `${label}未返回此交易对`, 422)
  }
  const body = await response.json().catch(e => {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (!(e instanceof SyntaxError)) throw new StockError('NETWORK', `无法读取${label}响应`, 502, { retryable: true })
    throw new StockError('BAD_PAYLOAD', `${label}响应不是JSON`, 502)
  })
  // LBank 把业务失败包在 HTTP 200 里: result=false + error_code
  if (body?.result === 'false' || body?.result === false) throw new StockError('NO_DATA', `${label}: ${body.msg || '来源拒绝该查询'}`, 422)
  if (body?.result !== 'true' && body?.result !== true) throw new StockError('BAD_PAYLOAD', `${label}响应结构异常`, 502)
  return body.data
}
function assertCode(code) {
  if (!MARKET_META[MARKET].codePattern.test(code)) throw new StockError('INVALID_PARAM', 'LBank 交易对代码无效', 400)
  return code
}
// 单只走单对端点(几百字节); 多只走全市场快照一次拿全, 缺行记 NO_DATA 而不是整批失败
async function quoteRows(securities, ctx) {
  if (securities.length === 1) {
    const pair = LBANK_CODE(securities[0].code)
    const data = await fetchJson(`${endpointOf(ctx, 'quotes')}?symbol=${encodeURIComponent(pair)}`, ctx, 'LBank 行情')
    const row = Array.isArray(data) ? data.find(item => item.symbol === pair) : null
    return new Map(row ? [[securities[0].code, row]] : [])
  }
  const data = await fetchJson(`${endpointOf(ctx, 'quotes')}?symbol=all`, ctx, 'LBank 行情快照')
  if (!Array.isArray(data)) throw new StockError('BAD_PAYLOAD', '行情快照结构异常', 502)
  // 快照是千级行, 先建索引再按批内交易对取, 不在每次刷新里对每只证券扫全表
  const byPair = new Map(data.filter(row => row?.ticker).map(row => [row.symbol, row]))
  const rows = new Map()
  for (const security of securities) {
    const row = byPair.get(LBANK_CODE(security.code))
    if (row) rows.set(security.code, row)
  }
  return rows
}
function quoteOf(security, row, providerInstanceId, now) {
  const ticker = row.ticker ?? {}
  // 无 previousClose 字段: 涨跌幅 change 是百分比, 反推 24h 基准 = 最新价 / (1 + change%)。
  // 两端都按十进制定点展开, 极小价格(1e-8 级)的指数记法由 normalizeQuote 统一处理
  const last = num(ticker.latest), changePct = num(ticker.change)
  const previousClose = last !== null && changePct !== null && changePct > -100 ? last / (1 + changePct / 100) : null
  return normalizeQuote({
    securityId: security.id, providerInstanceId, adapterId: 'lbank', providerSymbol: String(row.symbol).toUpperCase(),
    last: ticker.latest ?? null, previousClose, open: previousClose, high: ticker.high, low: ticker.low,
    volume: ticker.vol ?? null, volumeUnit: 'base', amount: ticker.turnover ?? null, amountUnit: MARKET_META[MARKET].currency,
    quoteAt: Number.isFinite(Number(row.timestamp)) ? new Date(Number(row.timestamp)).toISOString() : null, timestampKind: 'snapshot',
    receivedAt: now, delayKind: 'unknown', delaySeconds: null, previousCloseKind: 'rolling24h',
  }, security.priceScale)
}
function candleOf(row) {
  if (!Array.isArray(row) || row.length < 6) throw new StockError('BAD_PAYLOAD', 'K线列数不足', 502)
  const openTime = Number(row[0]) * 1000
  if (!Number.isFinite(openTime)) throw new StockError('BAD_PAYLOAD', 'K线时间戳异常', 502)
  return { openTime, time: new Date(openTime + MARKET_OFFSET_MS).toISOString().slice(0, 10), open: num(row[1]), close: num(row[4]), high: num(row[2]), low: num(row[3]), volume: num(row[5]), amount: null }
}
export const lbank = {
  descriptor: {
    adapterId: 'lbank', capabilities: ['quotes', 'catalog', 'kline', 'trend'], markets: [MARKET], instruments: ['crypto'],
    maxQuoteBatch: QUOTE_BATCH, credential: 'none',
    description: 'LBank 公开接口(V2)：免凭据，USDT 现货交易对目录/行情/K线/分时，基准价由涨跌幅反推，V2 将于 2027-01 下线',
    endpointKeys: [{ key: 'quotes', label: '24h 行情' }, { key: 'instruments', label: '交易对精度' }, { key: 'kline', label: 'K线历史' }],
  },
  // 单交易对精度: accuracy.do 是 KB 级全量表, 直接取一行; 精度超出市场上限的对无法定点表示, 按缺失处理
  async instrumentOf(symbol, ctx) {
    const accRows = await fetchJson(endpointOf(ctx, 'instruments'), ctx, 'LBank 交易对精度')
    if (!Array.isArray(accRows)) throw new StockError('BAD_PAYLOAD', '精度字段结构异常', 502)
    const row = accRows.find(item => item.symbol === LBANK_CODE(symbol))
    const priceScale = displayScaleOf(row?.priceAccuracy)
    if (priceScale === null) throw new StockError('NO_DATA', '来源未返回该交易对', 422)
    return makeSecurity(MARKET, symbol, `${symbol.replace(/USDT$/, '')}/USDT`, { priceScale })
  },
  async catalog(request, ctx) {
    const [tickers, accRows] = await Promise.all([
      fetchJson(`${endpointOf(ctx, 'quotes')}?symbol=all`, ctx, 'LBank 交易对清单'),
      fetchJson(endpointOf(ctx, 'instruments'), ctx, 'LBank 交易对精度'),
    ])
    if (!Array.isArray(tickers) || !Array.isArray(accRows)) throw new StockError('BAD_PAYLOAD', '清单字段结构异常', 502)
    const accuracy = new Map(accRows.map(row => [row.symbol, row]))
    const items = []
    const seen = new Set()
    for (const row of tickers) {
      const pair = row.symbol
      if (typeof pair !== 'string' || !pair.endsWith('_usdt') || seen.has(pair)) continue
      const priceScale = displayScaleOf(accuracy.get(pair)?.priceAccuracy)
      if (priceScale === null) continue
      const code = API_CODE(pair)
      if (!MARKET_META[MARKET].codePattern.test(code)) continue
      seen.add(pair)
      items.push(makeSecurity(MARKET, code, `${code.replace(/USDT$/, '')}/USDT`, { priceScale, catalogSource: request.providerInstanceId }))
    }
    if (!items.length) throw new StockError('NO_DATA', '来源没有可用的 USDT 交易对', 422)
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: [], valid: true, complete: true, total: items.length }
  },
  async quotes(request, ctx) {
    const securities = request.securities.map(security => ({ ...security, code: assertCode(security.code) }))
    const rows = await quoteRows(securities, ctx)
    const items = [], errors = []
    for (const security of securities) {
      const row = rows.get(security.code)
      if (row) items.push(quoteOf(security, row, request.providerInstanceId, ctx.now()))
      else errors.push({ securityId: security.id, code: 'NO_DATA', message: '来源未返回此交易对报价' })
    }
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors }
  },
  async kline(request, ctx) {
    const type = KLINE_TYPES[request.period]
    if (!type) throw new StockError('INVALID_PARAM', 'LBank K 线只支持日/周/月，分时请走分时能力', 400)
    const symbol = LBANK_CODE(assertCode(request.code))
    const limit = Math.min(2000, Math.max(1, request.limit))
    // 上游语义是「从 time 那根起向后给 size 根」(不含未来): 起点落在目标首根上, 末根正好是当前尚未收完的那根。
    // 日/周有固定步长, 月没有: 按月线起点用 UTC+8 日历月回推, 用 30 天近似会在 limit 大时整段偏移
    const anchor = type === 'month1' ? monthStartOf(ctx.now(), limit - 1) / 1000 : Math.floor(ctx.now() / 1000) - (limit - 1) * KLINE_STEP_SECONDS[type]
    const rows = await fetchJson(`${endpointOf(ctx, 'kline')}?${new URLSearchParams({ symbol, size: String(limit), type, time: String(anchor) })}`, ctx, 'LBank K线')
    if (!Array.isArray(rows)) throw new StockError('BAD_PAYLOAD', 'K线字段结构异常', 502)
    const candles = []
    let prevTime = -Infinity
    for (const row of rows.slice(-limit)) {
      const candle = candleOf(row)
      if (candle.openTime <= prevTime) throw new StockError('BAD_PAYLOAD', 'K线时间戳重复或乱序', 502)
      prevTime = candle.openTime
      const { openTime, ...rest } = candle
      candles.push(rest)
    }
    // 昨收等价于上一根已收K线的收盘: 与客户端日K涨跌口径一致
    const preClose = candles.length >= 2 ? candles[candles.length - 2].close : null
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), complete: candles.length >= limit, preClose, candles }
  },
  // 分时: 滚动 24h 的 5 分钟线。起点按「末根是当前 5 分钟」定, 不用 24h 前对齐(整点时刻会漏掉当根)
  async trend(request, ctx) {
    const symbol = LBANK_CODE(assertCode(request.code))
    const now = ctx.now()
    const windowStart = Math.floor(now / 300000) * 300000 - (TREND_BARS - 1) * 300000
    const params = new URLSearchParams({ symbol, size: String(TREND_BARS), type: TREND_TYPE, time: String(windowStart / 1000) })
    const rows = await fetchJson(`${endpointOf(ctx, 'kline')}?${params}`, ctx, 'LBank 分时')
    if (!Array.isArray(rows)) throw new StockError('BAD_PAYLOAD', '分时字段结构异常', 502)
    const candles = []
    let prevTime = -Infinity
    for (const row of rows) {
      const candle = candleOf(row)
      if (candle.openTime <= prevTime) throw new StockError('BAD_PAYLOAD', '分时时间戳重复或乱序', 502)
      prevTime = candle.openTime
      candles.push({
        // 横轴标签与 MARKET_META.LBANK.timezone 同源(UTC+8), 与日/周/月的日界一致
        time: new Date(candle.openTime + MARKET_OFFSET_MS).toISOString().slice(11, 16),
        at: candle.openTime / 1000,
        open: candle.open, close: candle.close, high: candle.high, low: candle.low,
        volume: candle.volume, amount: candle.amount, avg: null,
      })
    }
    if (!candles.length) throw new StockError('NO_DATA', '来源未返回此交易对分时', 422)
    // 24h 窗口没有"昨收": 基准取窗口首根开盘价, 与 24h 涨跌的口径一致; 不足整窗要如实标不完整, 否则会被当日缓存复用
    return { providerInstanceId: request.providerInstanceId, fetchedAt: now, complete: candles.length >= TREND_BARS, preClose: candles[0].open, candles }
  },
  async probe(request, ctx) {
    if (request.capability === 'catalog') {
      const security = await this.instrumentOf(PROBE_CODE, ctx)
      return { status: 'ready', capability: 'catalog', market: MARKET, instrument: 'crypto', items: [security] }
    }
    if (request.capability === 'kline' || request.capability === 'trend') {
      const result = await this[request.capability]({ ...request, securityId: `${MARKET}:crypto:${PROBE_CODE}`, code: PROBE_CODE, period: '1d', adjust: 'none', limit: 3 }, ctx)
      if (!result.candles.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability: request.capability, market: MARKET, instrument: 'crypto' }
    }
    const security = request.securities?.[0] || makeSecurity(MARKET, 'BTCUSDT', 'BTC/USDT', { priceScale: 2 })
    const rows = await this.quotes({ ...request, securities: [security] }, ctx)
    if (!rows.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
    return { status: 'ready', capability: 'quotes', market: MARKET, instrument: 'crypto' }
  },
}
// priceAccuracy 是十进制位数("2"=分): 缺精度或精度超出市场上限(12)的交易对无法定点表示, 一律不进目录
function scaleOfAccuracy(accuracy) {
  // Number(null) 是 0, 会把缺失精度当成「整数价」写进目录
  if (accuracy == null || accuracy === '') return null
  const value = Number(accuracy)
  const max = MARKET_META[MARKET].priceScaleRange[1]
  return Number.isInteger(value) && value >= 0 && value <= max ? value : null
}
// 可交易精度换成展示档: 2 位以上的对少读一位, 读数不再拖到分位以下
const displayScaleOf = accuracy => {
  const tickScale = scaleOfAccuracy(accuracy)
  return tickScale === null ? null : priceScaleOf(MARKET_META[MARKET], tickScale)
}
