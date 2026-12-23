// 东财公开行情接口适配器:quotes/catalog/search/kline。非官方端点,无SLA;延迟未知,f124为来源秒级时间戳。
import { normalizeQuote, makeSecurity, securityId, StockError, MARKET_META, sharesFromLots, zonedUnixSeconds, instrumentOf } from '../market-model.mjs'
import { isUSExchange, marketMatchesUS, US_MARKET_EXCHANGE } from './us-markets.mjs'
// 官方默认端点表(key 供 instance.endpoints 覆盖, 反代/镜像场景由 ctx.endpoints 提供同名 key)
const DEFAULT_ENDPOINTS = {
  quotes: 'https://push2.eastmoney.com/api/qt/ulist.np/get',
  list: 'https://push2.eastmoney.com/api/qt/clist/get',
  search: 'https://searchapi.eastmoney.com/api/suggest/get',
  kline: 'https://push2his.eastmoney.com/api/qt/stock/kline/get',
  trend: 'https://push2his.eastmoney.com/api/qt/stock/trends2/get',
  info: 'https://np-listapi.eastmoney.com/comm/web/getFastNewsList',
}
const endpointOf = (ctx, key) => ctx.endpoints?.[key] || DEFAULT_ENDPOINTS[key]
// suggest 接口的公开站点参数(不是本插件凭据), 两处调用必须同源
const SUGGEST_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8'
const QUOTE_INDEX_SECID = { 'XHKG:index:HSI': '100.HSI' }
// OTHER(其他)是东财多个来源市场号合成的市场: 119 外汇、133 离岸人民币外汇、118 上海金交所与期交所金属、101 国际期货
const OTHER_PREFIXES = ['119', '133', '118', '101']
// 合成市场的来源市场号顺序决定 specid 候选顺序: 外汇先 119 再 133, 金属先 118 再 101
const OTHER_CANDIDATE_PREFIX = { forex: ['119', '133'], metal: ['118', '101'] }
const EXCHANGE_BY_PREFIX = { 1: 'XSHG', 0: 'XSHE', 116: 'XHKG', ...US_MARKET_EXCHANGE, 176: 'XJPX', 177: 'XKRX', 155: 'XLON', 119: 'OTHER', 133: 'OTHER', 118: 'OTHER', 101: 'OTHER' }
const SECID_PREFIX = { XSHG: '1', XSHE: '0', XHKG: '116', XNAS: '105', XNYS: '106', XJPX: '176', XKRX: '177', XLON: '155' }
const US_MKTNUMS = Object.keys(US_MARKET_EXCHANGE)
// 缓存只加速同交易所查询，未命中时优先用静态前缀。
function usSecidPrefixes(security, ctx) {
  const cached = ctx.usSymbols?.get(`US:${security.code}`)?.mktNum
  return [...new Set([cached, SECID_PREFIX[security.exchange], ...US_MKTNUMS].filter(mktNum => marketMatchesUS(security.exchange, mktNum)).map(String))]
}
// 合成市场的 secid 候选: 先按品种给定来源市场号顺序, 报价/K线/分时逐个尝试
const otherPrefixes = code => OTHER_CANDIDATE_PREFIX[instrumentOf('OTHER', code)] || OTHER_PREFIXES
// 合成市场按来源市场号给出报价精度: 118/133/119 两位到四位, 101 一位; 报价按该精度定点
const OTHER_SCALE_BY_PREFIX = { 101: 1, 118: 2, 119: 2, 133: 2 }
const quoteScaleOf = (exchange, prefix) => exchange === 'OTHER' ? (OTHER_SCALE_BY_PREFIX[prefix] ?? MARKET_META.OTHER.priceScale) : MARKET_META[exchange]?.priceScale ?? 2
const secidFor = (security, ctx) => isUSExchange(security.exchange) ? `${usSecidPrefixes(security, ctx)[0]}.${security.code}` : security.exchange === 'OTHER' ? `${otherPrefixes(security.code)[0]}.${security.code}` : `${SECID_PREFIX[security.exchange]}.${security.code}`
// klt 周期映射(实测): 日101/周102/月103; trends2 无 klt。
const KLT = { '1d': 101, '1w': 102, '1M': 103 }
// 目录 fs 按市场给出; 英股 m:155 含债券与结构性产品, 加 t:1 只取股票; 日韩不支持 t: 细分, 全量即股票。
// 沪深两支把基金分类一并收进目录(t:1 股票/t:2 基金/t:23 指数与 ETF; 深市基金在 t:6/t:80), 按代码形态收录, 不做品种筛选
const LIST_FS = { XSHG: 'm:1+t:1,m:1+t:2,m:1+t:23', XSHE: 'm:0+t:6,m:0+t:80', XHKG: 'm:116+t:3,m:116+t:4', XNAS: 'm:105+t:1', XNYS: 'm:106+t:1,m:107+t:1', XJPX: 'm:176', XKRX: 'm:177', XLON: 'm:155+t:1', OTHER: OTHER_PREFIXES.map(prefix => `m:${prefix}`).join(',') }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value)) && Number.isSafeInteger(Number(value)) && Number(value) >= 0

function readDiff(data, label) {
  const diff = data?.diff
  if (isObject(data)) {
    if (Array.isArray(diff)) return diff
    if (isObject(diff) && Object.keys(diff).every(key => /^(0|[1-9]\d*)$/.test(key))) return Object.values(diff)
  }
  throw new StockError('BAD_PAYLOAD', `${label}字段结构异常`, 502)
}

function validateStatus(body) {
  if (!isObject(body)) throw new StockError('BAD_PAYLOAD', '来源字段结构异常', 502)
  if (!Object.hasOwn(body, 'rc')) return
  const rc = body.rc
  if (!(typeof rc === 'number' || typeof rc === 'string' && /^-?\d+$/.test(rc)) || !Number.isSafeInteger(Number(rc))) throw new StockError('BAD_PAYLOAD', '来源状态字段异常', 502)
  if (Number(body.rc) !== 0) throw new StockError('NETWORK', '东财未能处理请求', 502, { retryable: true })
}

// 搜索联想只按代码形态与市场号校验, 不做品种筛选: 沪深 ETF 在场内与股票同一代码空间,
// 上游把它们标成 Fund/基金, 港股则根本没有可判别的品种字段(ETF 与权证同为 HK/港股, 只靠名称区分)。
// 任何按品类或名称的筛选都会把 513130 这类票挡在候选之外, 而同号证券由交易所与代码天然区分。
// 形态不符的行照旧丢弃; 来源原样给出数据行(含畸形行)时就不再判结构异常, 只有整表一个对象都没有才算来源坏了
function suggestRows(body) {
  const table = body.QuotationCodeTable
  if (table === null) return []
  if (isObject(table)) {
    if (table.Data === null) return []
    if (Array.isArray(table.Data)) {
      const rows = table.Data.filter(row => isObject(row) && isCount(row.MktNum) && typeof row.Code === 'string' && row.Code.trim() !== '' && typeof row.Name === 'string' && row.Name.trim() !== '' && (row.Classify == null || typeof row.Classify === 'string') && (MARKET_META[EXCHANGE_BY_PREFIX[row.MktNum]]?.codePattern.test(row.Code) ?? true))
      if (!table.Data.length || rows.length || table.Data.some(row => isObject(row))) return rows
    }
  }
  throw new StockError('BAD_PAYLOAD', '搜索字段结构异常', 502)
}

function hasHistory(body, secid, field, label) {
  const { data } = body
  if (data === null) return false
  if (!isObject(data)) throw new StockError('BAD_PAYLOAD', `${label}字段结构异常`, 502)
  const dot = secid.indexOf('.')
  const market = secid.slice(0, dot), code = secid.slice(dot + 1)
  if (Object.hasOwn(data, 'code') && data.code !== code || Object.hasOwn(data, 'market') && String(data.market) !== market) {
    throw new StockError('BAD_PAYLOAD', `${label}证券身份不匹配`, 502)
  }
  const rows = data[field]
  if (rows === null) return false
  if (!Array.isArray(rows) || rows.some(row => typeof row !== 'string')) throw new StockError('BAD_PAYLOAD', `${label}字段结构异常`, 502)
  return rows.length > 0
}
const usSymbolOf = (row, at) => ({ mktNum: String(row.MktNum), jys: row.JYS || null, at })
// 探针代表证券(实测可用的各市场流动性代表),quotes/kline 探针按市场取用。
// 合成市场的探针代码按品种分开: 目录/搜索/报价用外汇, K线/分时用金属, 两类代码空间都要证明
const PROBE_SECURITY = { XSHG: '600519', XSHE: '000001', XHKG: '00700', XNAS: 'AAPL', XNYS: 'BABA', XJPX: '7203', XKRX: '005930', XLON: 'SHEL', OTHER: 'USDCNH' }
const PROBE_KLINE_SECURITY = { OTHER: 'AU9999' }
const probeCodeOf = (market, capability) => (capability === 'kline' || capability === 'trend' ? PROBE_KLINE_SECURITY[market] : undefined) || PROBE_SECURITY[market] || '000001'
// 探针回报的品种: 由代码推导, 与 makeSecurity 同源
const probeInstrument = (market, code) => instrumentOf(market, code) || 'equity'
// klines CSV 前 7 列固定语义(实测 fields2=f51-f57); f53=close 在 f54=high 前为东财原生序。
const KLINE_FIELDS = 'f51,f52,f53,f54,f55,f56,f57'
const TREND_FIELDS = 'f51,f52,f53,f54,f55,f56,f57,f58'
// 分时时间戳的来源时区: 东财统一用北京时间, 与证券所属市场无关
const SOURCE_ZONE = 'Asia/Shanghai'
const num = value => value == null || typeof value === 'number' && !Number.isFinite(value) ? null : value === '-' ? null : String(value)
// 换手率/量比是纯数值语义(不参与定点价格格式化), 统一收敛成 number; 缺失仍是 null
const rate = value => { const text = num(value); const n = Number(text); return text === null || !Number.isFinite(n) ? null : n }
// 风控页是 HTML: 不嗅探就会被当成「响应不是JSON」, 用户看不到「去浏览器过滑块」这条唯一出路
const CHALLENGE_HINT = /验证码|人机验证|安全验证|滑块|拖动|geetest|tcaptcha|captcha/i
const challenged = async response => {
  try {
    const text = await response.clone().text()
    return /^\s*</.test(text) || CHALLENGE_HINT.test(text)
  } catch { return false }
}
async function getJson(ctx, url) {
  let response
  try {
    response = await ctx.fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': 'Mozilla/5.0' }, signal: ctx.signal, redirect: 'error' })
  } catch (e) {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (e instanceof StockError) throw e
    const cause = String(e.cause?.code || '')
    if (/UND_ERR_SOCKET|UND_ERR_CLOSED|ECONNRESET|EPIPE/.test(cause)) throw new StockError('NETWORK', '与行情来源的连接已断开', 502)
    throw new StockError('NETWORK', '无法连接行情来源', 502, { retryable: true })
  }
  // 只对正常响应及访问被拒的响应嗅探验证页，普通 HTTP 错误不读取正文。
  const challenge = (response.ok || response.status === 403 || response.status == null) && await challenged(response)
  if (challenge || !response.ok) {
    response.body?.cancel().catch(() => {})
    if (challenge) throw new StockError('CHALLENGE', '东财要求人机验证：用浏览器打开 www.eastmoney.com 完成验证后自动恢复', 502)
    throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
  }
  const body = await response.json().catch(() => { throw new StockError('BAD_PAYLOAD', '来源响应不是JSON', 502) })
  validateStatus(body)
  return body
}
export const eastmoney = {
  descriptor: { adapterId: 'eastmoney', capabilities: ['quotes', 'catalog', 'search', 'kline', 'trend', 'info'], markets: ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS', 'XJPX', 'XKRX', 'XLON', 'OTHER'], instruments: ['equity', 'forex', 'metal'], maxQuoteBatch: 60, pagedCatalog: true, credential: 'none', description: '东方财富公开接口：免凭据，八市场与其他（汇率/贵金属）目录，行情/K线/分时/搜索/快讯，非官方无SLA', endpointKeys: [{ key: 'quotes', label: '行情批量' }, { key: 'list', label: '证券目录' }, { key: 'search', label: '搜索联想' }, { key: 'kline', label: 'K线历史' }, { key: 'trend', label: '分时' }, { key: 'info', label: '7×24 快讯' }] },
  async probe(request, ctx) {
    if (request.capability === 'catalog' || request.capability === 'search') {
      // 探针词按市场用代表证券代码(茅台/平安只对沪深有效, 其他市场返回 0 项会误判 denied)。
      const probeCode = probeCodeOf(request.market, request.capability)
      const result = await this[request.capability]({ ...request, probe: true, q: probeCode || '平安', limit: 5 }, ctx)
      if (!result.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability: request.capability, market: request.market, instrument: probeInstrument(request.market, probeCode) }
    }
    // kline 探针直接拉代表证券 3 根日K(实测列义/端点全链), trend 探针拉当日分时, quotes 探针沿用行情行。
    // 各能力必须探各自的上游端点: 拿行情接口冒充分时, 「分时就绪」只会是假阳性
    if (request.capability === 'kline' || request.capability === 'trend') {
      const capability = request.capability
      const code = probeCodeOf(request.market, capability)
      const instrument = probeInstrument(request.market, code)
      const result = await this[capability](capability === 'kline'
        ? { ...request, securityId: `${request.market}:${instrument}:${code}`, code, period: '1d', adjust: 'qfq', limit: 3 }
        : { ...request, securityId: `${request.market}:${instrument}:${code}`, code, period: 'trend', limit: 50 }, ctx)
      if (!result.candles.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability, market: request.market, instrument }
    }
    // 美股前缀的逐个试探已收敛进 quotes,探针只需一次结果,避免探针与真实取价走两套路径
    const security = request.securities?.[0] || { exchange: request.market, code: probeCodeOf(request.market, 'quotes') }
    const rows = await this.quotes({ ...request, securities: [security] }, ctx)
    if (!rows.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
    return { status: 'ready', capability: 'quotes', market: request.market, instrument: probeInstrument(request.market, security.code) }
  },
  async quotes(request, ctx) {
    const fields = 'f2,f3,f4,f5,f6,f8,f10,f12,f13,f14,f15,f16,f17,f18,f124'
    const seen = new Set(), invalidPrices = new Set(), items = []
    // 一次请求取一批 secid;data:null 表示整批 secid 均无效(如整批退市),降级为逐证券缺失。
    const ingest = async symbols => {
      const body = await getJson(ctx, `${endpointOf(ctx, 'quotes')}?secids=${[...symbols.keys()].join(',')}&fields=${fields}&fltt=2&invt=2`)
      if (body.data === null) return
      const rows = readDiff(body.data, '报价')
      let hasIdentity = false
      for (const row of rows) {
        const exchange = EXCHANGE_BY_PREFIX[row?.f13]
        const secid = `${row?.f13}.${row?.f12}`
        const security = symbols.get(secid)
        const knownIndex = security && QUOTE_INDEX_SECID[security.id] === secid
        if (!knownIndex && !(typeof row?.f12 === 'string' && MARKET_META[exchange]?.codePattern.test(row.f12))) continue
        hasIdentity = true
        if (!security) continue
        if (seen.has(security.id)) throw new StockError('BAD_PAYLOAD', '报价身份冲突', 502)
        seen.add(security.id)
        // fltt=2时价格为已缩放数值, "-"表示停牌等无值;f124为来源Unix秒;成交额币种按市场派生(单一事实源 MARKET_META.currency)。
        // f8 换手率(百分数原值)、f10 量比在沪深港美同义(实测 116.00700 与 105.AAPL 均可读)
        const quoteAt = Number.isFinite(row.f124) ? new Date(row.f124 * 1000).toISOString() : null
        const currency = MARKET_META[security.exchange]?.currency || 'CNY'
        const scale = quoteScaleOf(security.exchange, String(row.f13))
        const quote = normalizeQuote({
          securityId: security.id, providerInstanceId: request.providerInstanceId, adapterId: 'eastmoney', providerSymbol: secid,
          last: num(row.f2), previousClose: num(row.f18), open: num(row.f17), high: num(row.f15), low: num(row.f16),
          volume: sharesFromLots(num(row.f5), security.exchange), volumeUnit: 'share', amount: num(row.f6), amountUnit: currency,
          turnoverRate: rate(row.f8), volumeRatio: rate(row.f10),
          quoteAt, timestampKind: 'trade',
          receivedAt: ctx.now(), delayKind: 'unknown', delaySeconds: null, securityState: 'unknown',
        }, scale)
        if (quote.last === null && row.f2 !== '-') invalidPrices.add(security.id)
        else items.push(quote)
      }
      if (rows.length && !hasIdentity) throw new StockError('BAD_PAYLOAD', '报价没有可校验的证券身份', 502)
    }
    await ingest(new Map(request.securities.map(s => [QUOTE_INDEX_SECID[s.id] ?? secidFor(s, ctx), s])))
    // 只对首轮落空的证券补齐同交易所候选，一次批量发完。
    const orphanUS = request.securities.filter(s => !seen.has(s.id) && isUSExchange(s.exchange))
    const altSymbols = new Map()
    for (const security of orphanUS) for (const mktNum of usSecidPrefixes(security, ctx).slice(1)) altSymbols.set(`${mktNum}.${security.code}`, security)
    for (const security of request.securities.filter(s => !seen.has(s.id) && s.exchange === 'OTHER')) for (const prefix of otherPrefixes(security.code).slice(1)) altSymbols.set(`${prefix}.${security.code}`, security)
    if (altSymbols.size) await ingest(altSymbols)
    if (!items.length && invalidPrices.size) throw new StockError('BAD_PAYLOAD', '报价价格字段异常', 502)
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: request.securities.filter(s => !seen.has(s.id) || invalidPrices.has(s.id)).map(s => ({ securityId: s.id, code: 'NO_DATA', message: '来源未返回此证券报价' })) }
  },
  async catalog(request, ctx) {
    const items = [], seen = new Set()
    // 页数上限按真实市场容量给足: 沪深 A 股已过 5000 只, 50 页×100 永远拼不完整, 只会每次重打 50 页再失败
    const PAGE_SIZE = 100, MAX_PAGES = 80
    const PAGE_GAP = 1000
    // 游标只计入已验证并接受的页。
    const single = request.cursor != null
    // 探针只拉一页: executor 单请求 8 秒预算内完成, 全量翻页是同步通道的职责
    const pages = single || request.probe ? 1 : MAX_PAGES
    const first = single ? Math.max(1, Number(request.cursor) + 1) : 1
    let complete = false, total, hasDrift = false, dropped = false
    for (let page = first; page < first + pages; page++) {
      if (page > first) await ctx.pauseForNextPage(PAGE_GAP)
      const url = `${endpointOf(ctx, 'list')}?pn=${page}&pz=${PAGE_SIZE}&po=1&np=1&fltt=2&invt=2&fid=f12&fs=${LIST_FS[request.market]}&fields=f12,f13,f14`
      const body = await getJson(ctx, url)
      if (body.data === null) {
        if (single) throw new StockError('INCOMPLETE_CATALOG', '来源缺少本页目录', 502)
        break
      }
      if (!isCount(body.data?.total)) throw new StockError('BAD_PAYLOAD', '目录总数异常', 502)
      const reportedTotal = Number(body.data.total)
      const diff = reportedTotal === 0 && body.data.diff === null ? [] : readDiff(body.data, '目录')
      if (total !== undefined && total !== reportedTotal) hasDrift = true
      total = Math.max(total ?? reportedTotal, reportedTotal)
      for (const row of diff) {
        const exchange = EXCHANGE_BY_PREFIX[row?.f13]
        if (exchange !== request.market || typeof row.f12 !== 'string' || !MARKET_META[request.market].codePattern.test(row.f12) || typeof row.f14 !== 'string' || !row.f14.trim()) { dropped = true; continue }
        const id = securityId(exchange, row.f12)
        if (seen.has(id)) { if (request.market === 'OTHER') continue; throw new StockError(single ? 'INCOMPLETE_CATALOG' : 'BAD_PAYLOAD', '目录身份冲突', 502) }
        seen.add(id)
        items.push(makeSecurity(exchange, row.f12, row.f14, { cnspell: '', catalogSource: request.providerInstanceId }))
      }
      if (single) {
        const remaining = total - (page - 1) * PAGE_SIZE
        const valid = !dropped && (remaining > 0 || page === 1 && total === 0) && diff.length === Math.min(PAGE_SIZE, remaining)
        return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: [], total, valid, complete: valid && remaining <= PAGE_SIZE }
      }
      complete = items.length === total && !hasDrift && !dropped
      if (items.length >= total || diff.length === 0) break
    }
    // valid 在分页模式下同样要产出: 上游给了行但身份不合规(混入别的市场/代码形态不符)时,
    // 行数看起来是够的, 只有 dropped 能指出这一页不能用; catalog 据此拒页并重试原游标
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: [], valid: !dropped, complete, total }
  },
  async search(request, ctx) {
    // 不限市场时扩大候选量: 单次响应要覆盖调用方负责的多个市场
    const count = request.market ? Math.min(20, request.limit || 10) : Math.min(50, (request.limit || 10) * 3)
    const url = `${endpointOf(ctx, 'search')}?input=${encodeURIComponent(request.q)}&type=14&token=${SUGGEST_TOKEN}&count=${count}`
    const body = await getJson(ctx, url)
    const items = []
    for (const row of suggestRows(body)) {
      const exchange = EXCHANGE_BY_PREFIX[row?.MktNum]
      const meta = MARKET_META[exchange]
      if (!meta || (request.market && exchange !== request.market)) continue
      if (typeof row.Code !== 'string' || !meta.codePattern.test(row.Code) || typeof row.Name !== 'string' || !row.Name.trim()) continue
      if (isUSExchange(exchange)) ctx.usSymbols?.set(`US:${row.Code}`, usSymbolOf(row, ctx.now()))
      items.push(makeSecurity(exchange, row.Code, row.Name, { cnspell: typeof row.PinYin === 'string' ? row.PinYin.toLowerCase() : '', catalogSource: request.providerInstanceId }))
    }
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: [] }
  },
  // 与 quotes 同源的 secid;猜错时调用方走 suggest 重试路径(搜索结果是市场号的权威来源)。
  secidOf(request, ctx) {
    return secidFor({ exchange: request.market, code: request.code }, ctx)
  },
  // 默认前缀没有数据时，只允许搜索证明的同市场候选重试一次; 合成市场按品种顺序逐候选尝试。
  async withUsFallback(request, ctx, buildUrl, field, label) {
    const secid = this.secidOf(request, ctx)
    let body = await getJson(ctx, buildUrl(secid))
    if (hasHistory(body, secid, field, label)) return body
    if (request.market === 'OTHER') {
      for (const prefix of otherPrefixes(request.code).slice(1)) {
        const alternate = `${prefix}.${request.code}`
        const next = await getJson(ctx, buildUrl(alternate))
        if (hasHistory(next, alternate, field, label)) return next
      }
      throw new StockError('NO_DATA', `来源未返回此证券${label}`, 422)
    }
    if (!isUSExchange(request.market)) throw new StockError('NO_DATA', `来源未返回此证券${label}`, 422)
    const resolved = await this.resolveUsSecid(request, ctx)
    const alternate = resolved && `${resolved.mktNum}.${request.code}`
    if (!alternate || alternate === secid) throw new StockError('NO_DATA', `来源未返回此证券${label}`, 422)
    body = await getJson(ctx, buildUrl(alternate))
    if (!hasHistory(body, alternate, field, label)) throw new StockError('NO_DATA', `来源未返回此证券${label}`, 422)
    ctx.usSymbols?.set(`US:${request.code}`, resolved)
    return body
  },
  async kline(request, ctx) {
    const klt = KLT[request.period]
    if (!klt) throw new StockError('INVALID_PARAM', '东财 K 线只支持日/周/月，分时请走分时能力', 400)
    const body = await this.withUsFallback(request, ctx, secid => `${endpointOf(ctx, 'kline')}?secid=${secid}&fields1=f1,f2,f3&fields2=${KLINE_FIELDS}&klt=${klt}&fqt=1&end=20500101&lmt=${request.limit}`, 'klines', 'K线')
    return buildKlineResponse(request, body.data, ctx)
  },
  async resolveUsSecid(request, ctx) {
    const url = `${endpointOf(ctx, 'search')}?input=${encodeURIComponent(request.code)}&type=14&token=${SUGGEST_TOKEN}&count=5`
    const body = await getJson(ctx, url)
    const row = suggestRows(body).find(r => r?.Code === request.code && marketMatchesUS(request.market, r.MktNum))
    return row ? usSymbolOf(row, ctx.now()) : null
  },
  // 7×24 快讯: 与行情共用实例与预算, 但条目不携带证券身份, 因此不进任何行情路由的降级判断。
  // since 按来源时间做增量: 上游一次只给最新一页, 客户端断线重连后靠它补齐而不是全量重拉
  async info(request, ctx) {
    const body = await getJson(ctx, `${endpointOf(ctx, 'info')}?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=50&req_trace=${Date.now()}`)
    const rows = body?.data?.fastNewsList
    if (!Array.isArray(rows) || rows.some(row => row === null || typeof row !== 'object' || typeof row.code !== 'string' || typeof row.showTime !== 'string' || typeof row.title !== 'string')) {
      throw new StockError('BAD_PAYLOAD', '快讯字段结构异常', 502)
    }
    const items = rows.map(row => {
      const at = zonedUnixSeconds(row.showTime, SOURCE_ZONE)
      if (at === null) throw new StockError('BAD_PAYLOAD', '快讯时间字段异常', 502)
      return {
        id: row.code, at,
        title: row.title.trim(),
        digest: typeof row.digest === 'string' ? row.digest.trim() : '',
        url: typeof row.url_unique === 'string' && /^https?:\/\//.test(row.url_unique) ? row.url_unique : null,
        // 来源用 titleColor 区分重要性: 只把"非 0"当作重要, 缺字段时按普通处理, 不猜测
        important: row.titleColor != null && String(row.titleColor) !== '0',
      }
    }).filter(item => item.title)
    const since = Number.isFinite(request.since) ? Number(request.since) : null
    const fresh = since === null ? items : items.filter(item => item.at > since)
    // 倒序由来源保证, 这里再排一次: since 过滤后顺序不能依赖上游
    fresh.sort((a, b) => b.at - a.at)
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items: fresh }
  },
  async trend(request, ctx) {
    const body = await this.withUsFallback(request, ctx, secid => `${endpointOf(ctx, 'trend')}?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6,f7,f8&fields2=${TREND_FIELDS}&iscr=0&ndays=1`, 'trends', '分时')
    // 东财分时的时间戳一律按北京时间给出(八市场实测: 日股 08:00 对应东京 09:00 开盘, 英股 16:00 对应伦敦 08:00),
    // 不是市场本地时间; 之前按市场时区解释, 日韩英的横轴整体偏了几小时。
    const candles = body.data.trends.map(row => {
      const cols = row.split(',')
      if (cols.length < 8) throw new StockError('BAD_PAYLOAD', '分时列数不足', 502)
      const [, time] = cols[0].split(' ')
      const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null }
      // at 是来源时刻的 Unix 秒:只留 HH:MM 会让客户端按索引自造时间轴,横轴整体平移
      // f56 与日K 同为手: 沪深要按 100 股换算, 否则分时图例的量和日K/详情差两个数量级
      return { time, at: zonedUnixSeconds(cols[0], SOURCE_ZONE), open: num(cols[1]), close: num(cols[2]), high: num(cols[3]), low: num(cols[4]), volume: sharesFromLots(num(cols[5]), request.market), amount: num(cols[6]), avg: num(cols[7]) }
    })
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), complete: true, preClose: num_or_null(body.data.preClose), candles }
  },
}

function num_or_null(v) { const n = parseFloat(v); return Number.isFinite(n) ? n : null }


// klines CSV → 合同响应: 逐行解析/升序/重复拒绝; complete 由 dktotal 与请求量判定(源截断标志)。
function buildKlineResponse(request, data, ctx) {
  const candles = []
  let prevTime = ''
  for (const row of data.klines) {
    const cols = row.split(',')
    if (cols.length < 7) throw new StockError('BAD_PAYLOAD', 'K线列数不足', 502)
    if (cols[0] <= prevTime) throw new StockError('BAD_PAYLOAD', 'K线时间戳重复或乱序', 502)
    prevTime = cols[0]
    const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null }
    candles.push({ time: cols[0], open: num(cols[1]), close: num(cols[2]), high: num(cols[3]), low: num(cols[4]), volume: sharesFromLots(num(cols[5]), request.market), amount: num(cols[6]) })
  }
  const total = Number(data.dktotal)
  return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), complete: Number.isFinite(total) ? request.limit <= total : true, preClose: num_or_null(data.preKPrice), candles }
}
