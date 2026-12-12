// 雪球公开行情接口适配器:quotes(沪深港美)。
// 与新浪/东财的差别:同一请求可混装多市场,且额外给出换手率/振幅/市值/总股本。
// 接口需要 xq_a_token cookie,匿名访问首页即可拿到,本适配器惰性获取并按 TTL 缓存。
import { normalizeQuote, numberOrNull, MARKET_META, StockError } from '../market-model.mjs'
const ENDPOINT = 'https://stock.xueqiu.com/v5/stock/batch/quote.json'
const HOME = 'https://www.xueqiu.com/'
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
const TOKEN_TTL = 30 * 60 * 1000
// 出口与其传输生命周期绑定，避免在直连和代理之间混用匿名凭据。
const tokenByEgress = new WeakMap()
const tokenRejected = response => response.status === 400 || response.status === 401
const cancelled = () => new StockError('CANCELLED', '请求已取消', 503)
// 沪深用大写市场前缀, 港股与美股直接用代码本身(实测 HK00700 返回空, 00700 才有数据)
const symbolOf = security => (security.exchange === 'XSHG' ? 'SH' : security.exchange === 'XSHE' ? 'SZ' : '') + security.code
const PROBE_SECURITY = { XSHG: '600519', XSHE: '000001', XHKG: '00700', XNAS: 'AAPL', XNYS: 'BABA' }

export const xueqiu = {
  descriptor: { adapterId: 'xueqiu', capabilities: ['quotes'], markets: ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS'], instruments: ['equity'], maxQuoteBatch: 60, credential: 'none', description: '雪球公开接口：免凭据（匿名 token），沪深港美行情，可混装多市场，额外提供换手率与市值' },
  async probe(request, ctx) {
    const security = request.securities?.[0] || { exchange: request.market, code: PROBE_SECURITY[request.market] }
    if (!security.code) throw new StockError('UNSUPPORTED_CAPABILITY', '雪球来源不提供该市场行情', 422)
    const rows = await this.quotes({ ...request, securities: [security] }, ctx)
    if (!rows.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
    return { status: 'ready', capability: 'quotes', market: request.market, instrument: 'equity' }
  },
  async quotes(request, ctx) {
    const symbols = new Map(request.securities.map(s => [symbolOf(s), s]))
    const key = ctx.egressKey ?? ctx.fetch
    const requestQuotes = token => ctx.fetch(`${ENDPOINT}?symbol=${[...symbols.keys()].join(',')}`, { headers: { ...HEADERS, Cookie: token.value, Referer: HOME }, signal: ctx.signal, redirect: 'error' })
    let response
    try {
      let token = await tokenOf(ctx, key)
      response = await requestQuotes(token)
      if (tokenRejected(response)) {
        response.body?.cancel().catch(() => {})
        token = await tokenOf(ctx, key, token)
        response = await requestQuotes(token)
        if (tokenRejected(response) && tokenByEgress.get(key)?.token === token) tokenByEgress.delete(key)
      }
    } catch (e) {
      if (ctx.signal.aborted) throw cancelled()
      if (e instanceof StockError) throw e
      throw new StockError('NETWORK', '无法连接行情来源', 502, { retryable: true })
    }
    if (!response.ok) {
      response.body?.cancel().catch(() => {})
      throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
    }
    const body = await response.json().catch(() => { throw new StockError('BAD_PAYLOAD', '来源响应不是JSON', 502) })
    const items = body?.data?.items
    if (!Array.isArray(items)) throw new StockError('BAD_PAYLOAD', '来源字段结构异常', 502)
    const seen = new Set(), result = []
    for (const entry of items) {
      const row = entry?.quote
      if (!row) continue
      const security = symbols.get(String(row.symbol || ''))
      if (!security) continue
      if (seen.has(security.id)) throw new StockError('BAD_PAYLOAD', '报价身份冲突', 502)
      seen.add(security.id)
      // 雪球 volume 统一是股, amount 统一是元; 时间戳是毫秒 Unix
      const volume = numberOrNull(row.volume), amount = numberOrNull(row.amount), marketCapital = numberOrNull(row.market_capital), stamp = numberOrNull(row.timestamp)
      result.push(normalizeQuote({
        securityId: security.id, providerInstanceId: request.providerInstanceId, adapterId: 'xueqiu', providerSymbol: row.symbol,
        last: row.current, previousClose: row.last_close, open: row.open, high: row.high, low: row.low,
        volume: volume === null ? null : String(Math.round(volume)), volumeUnit: 'share',
        // 币种从市场派生, 不取上游行内字段: 雪球多市场混装时该列可能整行为空,
        // 而东财/腾讯/新浪都是按 MARKET_META 派生, 这里取上游会造成来源之间的口径分裂
        amount: amount === null ? null : String(Math.round(amount)), amountUnit: MARKET_META[security.exchange]?.currency ?? null,
        quoteAt: stamp === null ? null : new Date(stamp).toISOString(), timestampKind: 'trade',
        receivedAt: ctx.now(), delayKind: 'unknown', delaySeconds: null, securityState: 'unknown',
        turnoverRate: numberOrNull(row.turnover_rate),
        marketCapital: marketCapital === null ? null : Math.round(marketCapital),
      }))
    }
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items: result, errors: request.securities.filter(s => !seen.has(s.id)).map(s => ({ securityId: s.id, code: 'NO_DATA', message: '来源未返回此证券报价' })) }
  },
}

async function tokenOf(ctx, key, rejected) {
  if (ctx.signal.aborted) throw cancelled()
  const current = tokenByEgress.get(key)
  if (current?.token !== rejected && current?.token?.until > ctx.now()) return current.token
  if (current?.pending) {
    // 等待者可独立取消，不关闭当前出口上共享的首页请求。
    let onAbort
    const aborted = new Promise((_, reject) => { onAbort = () => reject(cancelled()) })
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([current.pending, aborted])
    } catch (error) {
      // 本地配额和生命周期属于发起者，不属于出口。
      if (ctx.signal.aborted || !(error.local || ['CANCELLED', 'RATE_LIMIT', 'BUDGET_UNKNOWN'].includes(error.code))) throw error
      return tokenOf(ctx, key, rejected)
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }
  const pending = fetchToken(ctx)
  tokenByEgress.set(key, { pending })
  try {
    const token = await pending
    tokenByEgress.set(key, { token })
    return token
  } catch (error) {
    tokenByEgress.delete(key)
    throw error
  }
}

async function fetchToken(ctx) {
  let response
  try {
    response = await ctx.fetch(HOME, { headers: HEADERS, signal: ctx.signal, redirect: 'follow' })
  } catch (error) {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    throw error
  }
  response.body?.cancel().catch(() => {})
  if (!response.ok) throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
  const cookies = response.headers?.getSetCookie?.() ?? []
  const value = cookies.map(cookie => cookie.split(';', 1)[0].trim()).find(cookie => /^xq_a_token=[^\s;]+$/.test(cookie))
  if (!value) throw new StockError('BAD_PAYLOAD', '来源未返回访问令牌', 502)
  return { value, until: ctx.now() + TOKEN_TTL }
}
