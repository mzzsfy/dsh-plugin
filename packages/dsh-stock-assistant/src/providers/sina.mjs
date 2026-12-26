// 新浪公开行情接口适配器:quotes(沪深港美)/catalog(沪深)。非官方端点,需Referer,无SLA;延迟未知,时间为来源快照时间。
import { MARKET_META, normalizeQuote, numberOrNull, parseQuoteTime, makeSecurity, securityId, StockError } from '../market-model.mjs'
const ENDPOINT = 'https://hq.sinajs.cn/list='
const CATALOG_ENDPOINT = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.'
const HEADERS = { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0' }
// 行业板块只有沪深这份数据, 其他市场没有对应来源: 明确拒绝, 不回空表
const FLOW_MARKETS = new Set(['XSHG', 'XSHE'])
const FLOW_URL = 'https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php'
// 板块行是逗号分隔的定长表, 列义由来源固定
const FLOW_COL = { code: 0, name: 1, count: 2, changePct: 5, volume: 6, amount: 7 }
const FLOW_BODY = /=\s*(\{[\s\S]*\})/
// 空字段与缺字段一律给 null: Number('') 是 0, 直接用会把"没给"画成"零"
// 板块成分股: 板块级接口只给汇总, 个股明细与市值要走成分股接口, node 参数就是板块 key
const MEMBERS_URL = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData'
const MEMBERS_PAGE_SIZE = 100, MEMBERS_PAGE_LIMIT = 1
// 全部板块都要拉成分股: 只拉一部分的话, 没拉的那些在图上只剩一块纯色,
// 既看不出结构也点不进下一层。并发拉全部只需几百毫秒, 省这点请求不值得
// 成分股返回的 symbol 带交易所前缀: sh/sz 决定个股属于哪个市场
const FLOW_MARKET_OF = symbol => String(symbol ?? '').startsWith('sh') ? 'XSHG' : 'XSHE'

const numericOrNull = value => {
  // 板块接口给字符串, 成分股接口给数字, 两种都认; 非数字类型不能落到 trim 上
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : null
}
// 成分股: 云图第二层要个股的市值与涨跌。一次拉全部板块的个股会把额度打爆,
// 所以只取成交额靠前的若干板块 —— 它们在图上本来就占大部分面积
// 板块动辄几十个, 逐个 await 会让整张图等到超时; 并发拉, 但限流免得打爆上游
const MEMBERS_CONCURRENCY = 8
async function membersOf(items, ctx) {
  const groups = {}
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const sector = items[cursor]
      cursor += 1
      try {
        const detail = await sina.members({ sector: sector.code }, ctx)
        groups[sector.code] = detail.items
      } catch (e) {
        // 单个板块拉不到不该毁掉整张图: 那一块只显示行业自身
        if (ctx.signal?.aborted) throw e
        groups[sector.code] = []
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MEMBERS_CONCURRENCY, items.length) }, worker))
  return groups
}
// 报价前缀与币种随市场派生(单一事实源);美股代码在来源侧是小写
const BY_MARKET = {
  XSHG: { prefix: 'sh', currency: 'CNY' },
  XSHE: { prefix: 'sz', currency: 'CNY' },
  XHKG: { prefix: 'rt_hk', currency: 'HKD' },
  XNAS: { prefix: 'gb_', currency: 'USD' },
  XNYS: { prefix: 'gb_', currency: 'USD' },
}
const symbolOf = security => {
  const meta = BY_MARKET[security.exchange]
  const code = meta.prefix === 'gb_' ? String(security.code).toLowerCase() : security.code
  return `${meta.prefix}${code}`
}
// 探针代表证券(各市场实测可达的流动性标的)
const PROBE_SECURITY = { XSHG: '600519', XSHE: '000001', XHKG: '00700', XNAS: 'AAPL', XNYS: 'BABA' }
const count = value => { const parsed = numberOrNull(value); return parsed === null ? null : String(Math.round(parsed)) }
const PAGE_SIZE = 80, MAX_PAGES = 100, PAGE_GAP = 600, SHORT_PAGE_BACKOFF = 3 * 1000
const CATALOG_NODES = { XSHG: { prefix: 'sh', node: 'sh_a' }, XSHE: { prefix: 'sz', node: 'sz_a' } }

async function fetchCatalogJson(path, ctx) {
  let response
  try {
    response = await ctx.fetch(`${CATALOG_ENDPOINT}${path}`, { headers: HEADERS, signal: ctx.signal, redirect: 'error' })
  } catch (e) {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (e instanceof StockError) throw e
    throw new StockError('NETWORK', '无法连接行情来源', 502, { retryable: true })
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
  }
  return response.json().catch(e => {
    if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
    if (!(e instanceof SyntaxError)) throw new StockError('NETWORK', '无法读取目录响应', 502, { retryable: true })
    throw new StockError('BAD_PAYLOAD', '目录响应不是JSON', 502)
  })
}

async function fetchCatalogTotal(market, ctx) {
  const { node } = CATALOG_NODES[market]
  const body = await fetchCatalogJson(`getHQNodeStockCount?node=${node}`, ctx)
  const total = Number(body)
  if (!(typeof body === 'number' || typeof body === 'string' && /^\d+$/.test(body.trim())) || !Number.isSafeInteger(total) || total < 0) {
    throw new StockError('BAD_PAYLOAD', '目录总数字段异常', 502)
  }
  return total
}

async function fetchCatalogPage(market, ctx, page, size) {
  const { prefix, node } = CATALOG_NODES[market]
  const rows = await fetchCatalogJson(`getHQNodeData?page=${page}&num=${size}&sort=symbol&asc=1&node=${node}`, ctx)
  if (!Array.isArray(rows) || rows.length > size) throw new StockError('BAD_PAYLOAD', '目录字段结构异常', 502)
  const valid = rows.filter(row => typeof row?.code === 'string' && /^\d{6}$/.test(row.code) && row.symbol === `${prefix}${row.code}` && typeof row.name === 'string' && row.name.trim())
  if (rows.length && !valid.length) throw new StockError('BAD_PAYLOAD', '目录没有可校验的证券身份', 502)
  return { rows: valid, size: rows.length }
}
// 各市场字段位置:沪深34列、港股25列、美股36列,同一行内的列义由前缀决定
const FIELD_MAP = {
  cn: f => ({ open: f[1], previousClose: f[2], last: f[3], high: f[4], low: f[5], volume: f[8], amount: f[9], quoteAt: `${f[30]} ${f[31]}` }),
  hk: f => ({ open: f[2], previousClose: f[3], high: f[4], low: f[5], last: f[6], volume: f[12], amount: f[11], quoteAt: `${String(f[17]).replace(/\//g, '-')} ${f[18]}` }),
  us: f => ({ open: f[5], previousClose: f[26], last: f[1], high: f[6], low: f[7], volume: f[10], quoteAt: f[3] }),
}
const kindOf = providerSymbol => providerSymbol.startsWith('rt_hk') ? 'hk' : providerSymbol.startsWith('gb_') ? 'us' : 'cn'
const MIN_FIELDS = { cn: 32, hk: 20, us: 28 }
// 美股完整时间也按北京时间给出；同行的美东交易时分只用于核对，不能覆盖日期与秒。
const easternClock = new Intl.DateTimeFormat('en-US', {
  timeZone: MARKET_META.XNAS.timezone, month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true, timeZoneName: 'short',
})
function sinaQuoteTime(value, eastern) {
  const stamp = parseQuoteTime(value)
  if (!stamp || !eastern) return stamp
  const match = /^([a-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)\s+(EST|EDT)$/i.exec(eastern.trim())
  if (!match) return stamp
  const [, month, day, hour, minute, period, zone] = match
  const local = Object.fromEntries(easternClock.formatToParts(new Date(stamp)).map(part => [part.type, part.value]))
  return month.toLowerCase() === local.month.toLowerCase() && +day === +local.day && +hour === +local.hour && minute === local.minute
    && period.toUpperCase() === local.dayPeriod && zone.toUpperCase() === local.timeZoneName ? stamp : null
}
export const sina = {
  descriptor: { adapterId: 'sina', capabilities: ['quotes', 'catalog', 'flow'], markets: ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS'], capabilityMarkets: { catalog: ['XSHG', 'XSHE'], flow: ['XSHG', 'XSHE'] }, instruments: ['equity'], maxQuoteBatch: 60, pagedCatalog: true, credential: 'none', description: '新浪公开接口：免凭据，沪深港美行情、沪深目录与沪深行业板块' },
  async probe(request, ctx) {
    if (request.capability === 'catalog') {
      if (!CATALOG_NODES[request.market]) throw new StockError('UNSUPPORTED_CAPABILITY', '新浪目录只覆盖沪深', 422)
      const { rows } = await fetchCatalogPage(request.market, ctx, 1, 5)
      if (!rows.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
      return { status: 'ready', capability: 'catalog', market: request.market, instrument: 'equity' }
    }
    const security = request.securities?.[0] || { exchange: request.market, code: PROBE_SECURITY[request.market] || '600519' }
    const rows = await this.quotes({ ...request, securities: [security] }, ctx)
    if (!rows.items.length) throw new StockError('NO_DATA', '来源未返回可校验数据，暂不能确认能力就绪', 422)
    return { status: 'ready', capability: 'quotes', market: request.market, instrument: 'equity' }
  },
  async catalog(request, ctx) {
    if (!CATALOG_NODES[request.market]) throw new StockError('UNSUPPORTED_CAPABILITY', '新浪目录只覆盖沪深', 422)
    const items = [], seen = new Set()
    const single = request.cursor != null
    const firstPage = single ? Math.max(1, Number(request.cursor) + 1) : 1
    // 首页和预计的尾页核对来源总数；中间页复用本轮已确认的总数。
    const known = request.total
    const total = single && firstPage > 1 && Number.isSafeInteger(known) && firstPage * PAGE_SIZE < known ? known : await fetchCatalogTotal(request.market, ctx)
    const pages = Math.min(Math.ceil(total / PAGE_SIZE), MAX_PAGES)
    if (total === 0 || single && firstPage > pages) {
      const valid = total === 0 && firstPage === 1
      return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items: [], errors: [], total, valid, complete: valid }
    }
    const lastPage = single ? firstPage : pages
    let hasGap = false, lastFetched = 0
    for (let page = firstPage; page <= lastPage; page++) {
      await ctx.pauseForNextPage(page === firstPage ? 0 : PAGE_GAP)
      lastFetched = page
      const expected = Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE)
      let current = await fetchCatalogPage(request.market, ctx, page, PAGE_SIZE)
      if (current.size < expected) {
        const first = current
        await ctx.pauseForNextPage(SHORT_PAGE_BACKOFF)
        current = await fetchCatalogPage(request.market, ctx, page, PAGE_SIZE)
        // 重试即使补满，丢了已见身份也不能证明完整。
        const confirmed = new Set(current.rows.map(row => row.code))
        if (new Set(first.rows.map(row => row.code)).size !== first.size || first.rows.some(row => !confirmed.has(row.code))) hasGap = true
        if (first.rows.length > current.rows.length) current = first
      }
      if (current.size !== expected || current.rows.length !== current.size) hasGap = true
      for (const row of current.rows) {
        const id = securityId(request.market, row.code)
        if (seen.has(id)) throw new StockError(single ? 'INCOMPLETE_CATALOG' : 'BAD_PAYLOAD', '目录身份冲突', 502)
        seen.add(id)
        items.push(makeSecurity(request.market, row.code, row.name, { cnspell: '', catalogSource: request.providerInstanceId }))
      }
    }
    const done = single ? lastFetched * PAGE_SIZE >= total : items.length === total
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: [], valid: !hasGap, complete: !hasGap && done, total }
  },
  // 行业板块: 新浪一次返回全部板块, 不需要分页。只有沪深有这份数据, 其他市场明确拒绝,
  // 不能回空表——空表会被当成"这个市场今天全平", 而实际是根本没有来源
  // 板块成分股: 云图第二层要的是个股的市值与涨跌, 板块级接口给不了
  async members(request, ctx) {
    const sector = request.sector
    if (typeof sector !== 'string' || !sector) throw new StockError('INVALID_REQUEST', '缺少板块标识', 400)
    const rows = []
    for (let page = 1; page <= MEMBERS_PAGE_LIMIT; page += 1) {
      // 按市值倒序取第一页: 云图里大票本来就占大部分面积, 长尾再翻页只是拖慢整图
      const url = `${MEMBERS_URL}?page=${page}&num=${MEMBERS_PAGE_SIZE}&sort=mktcap&asc=0&node=${encodeURIComponent(sector)}`
      let response
      try { response = await ctx.fetch(url, { signal: ctx.signal, headers: HEADERS, redirect: 'error' }) }
      catch (e) {
        if (e?.name === 'AbortError' || ctx.signal?.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
        if (e instanceof StockError) throw e
        throw new StockError('NETWORK', '无法连接板块成分来源', 502, { retryable: true })
      }
      if (!response.ok) { response.body?.cancel().catch(() => {}); throw new StockError('NETWORK', '板块成分来源暂不可用', 502, { retryable: true }) }
      let page_rows
      try { page_rows = await response.json() } catch { throw new StockError('BAD_PAYLOAD', '成分股响应不是合法 JSON', 502) }
      // 空页是正常结束: 上游没有总数, 只能翻到没有为止
      if (!Array.isArray(page_rows) || !page_rows.length) break
      rows.push(...page_rows)
      if (page_rows.length < MEMBERS_PAGE_SIZE) break
    }
    const items = rows.flatMap(row => {
      const code = row?.code, name = row?.name
      if (!code || !name) return []
      // 市值缺失时置 null: 没有市值就画不出面积, 由上层决定是跳过还是退回别的口径
      const marketCap = numericOrNull(row.nmc) ?? numericOrNull(row.mktcap)
      const changePct = numericOrNull(row.changepercent)
      if (changePct === null) return []
      return [{ id: `${FLOW_MARKET_OF(row.symbol)}:equity:${code}`, exchange: FLOW_MARKET_OF(row.symbol), code, name, marketCap, changePct, amount: numericOrNull(row.amount) }]
    })
    return { sector, items }
  },
  async flow(request, ctx) {
    const market = request.market
    if (!FLOW_MARKETS.has(market)) throw new StockError('UNSUPPORTED_MARKET', `新浪板块只提供沪深市场，不提供 ${market}`, 400)
    let response
    try { response = await ctx.fetch(FLOW_URL, { signal: ctx.signal, headers: HEADERS, redirect: 'error' }) }
    catch (e) {
      if (e?.name === 'AbortError' || ctx.signal?.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
      if (e instanceof StockError) throw e
      throw new StockError('NETWORK', '无法连接板块来源', 502, { retryable: true })
    }
    if (!response.ok) { response.body?.cancel().catch(() => {}); throw new StockError('NETWORK', '板块来源暂不可用', 502, { retryable: true }) }
    // 板块名称是 GBK: 用 utf8 解出来是乱码, 且不会报错, 只能靠显式解码
    const text = new TextDecoder('gbk').decode(await response.arrayBuffer())
    const parsed = FLOW_BODY.exec(text)
    if (!parsed) throw new StockError('BAD_PAYLOAD', '板块响应结构异常', 502)
    let table
    try { table = JSON.parse(parsed[1]) } catch { throw new StockError('BAD_PAYLOAD', '板块响应不是合法 JSON', 502) }
    const items = Object.values(table).flatMap(row => {
      const cols = typeof row === 'string' ? row.split(',') : []
      const code = cols[FLOW_COL.code], name = cols[FLOW_COL.name]
      if (!code || !name) return []
      // Number('') 是 0: 空字段必须先挡掉, 否则"没给涨跌幅"会被读成"平盘",
      // 在云图里画出一个其实没数据的平静板块
      const pctText = (cols[FLOW_COL.changePct] ?? '').trim()
      if (!pctText) return []
      const changePct = Number(pctText)
      if (!Number.isFinite(changePct)) return []
      // 成分股数缺省时置 null, 不能退成 0: 0 只还留在协议面上, 由客户端决定怎么画
      const countText = (cols[FLOW_COL.count] ?? '').trim()
      const count = countText ? Number(countText) : null
      // 成交额/成交量是面积的备选口径: 它们缺失时同样置 null, 让界面能退回别的口径而不是画成 0 面积
      const amount = numericOrNull(cols[FLOW_COL.amount])
      const volume = numericOrNull(cols[FLOW_COL.volume])
      return [{ code, name, changePct, count: Number.isFinite(count) ? count : null, amount, volume }]
    })
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), market, items, members: await membersOf(items, ctx) }
  },

  async quotes(request, ctx) {
    const symbols = new Map(request.securities.map(s => [symbolOf(s), s]))
    let response
    try {
      response = await ctx.fetch(ENDPOINT + [...symbols.keys()].join(','), { headers: HEADERS, signal: ctx.signal, redirect: 'error' })
    } catch (e) {
      if (ctx.signal.aborted) throw new StockError('CANCELLED', '请求已取消', 503)
      if (e instanceof StockError) throw e
      throw new StockError('NETWORK', '无法连接行情来源', 502, { retryable: true })
    }
    if (!response.ok) {
      response.body?.cancel().catch(() => {})
      throw new StockError('NETWORK', '来源服务暂不可用', 502, { retryable: true })
    }
    const text = new TextDecoder('gbk').decode(await response.arrayBuffer())
    const seen = new Set(), items = []
    for (const line of text.split(';')) {
      const match = /var hq_str_(\w+)="([^"]*)"/.exec(line)
      if (!match) continue
      const providerSymbol = match[1], security = symbols.get(providerSymbol)
      if (!security) continue
      // 停牌/无值行来源返回空串: 不记 seen, 由 errors 记 NO_DATA; 不拖垮同批其它证券。
      // 只有非空行字段不足才是来源结构异常
      if (match[2].trim() === '') continue
      if (seen.has(providerSymbol)) throw new StockError('BAD_PAYLOAD', '报价身份冲突', 502)
      seen.add(providerSymbol)
      const f = match[2].split(','), kind = kindOf(providerSymbol)
      if (f.length < MIN_FIELDS[kind]) throw new StockError('BAD_PAYLOAD', '来源字段数量异常', 502)
      const mapped = FIELD_MAP[kind](f)
      items.push(normalizeQuote({
        securityId: security.id, providerInstanceId: request.providerInstanceId, adapterId: 'sina', providerSymbol,
        last: mapped.last, previousClose: mapped.previousClose, open: mapped.open, high: mapped.high, low: mapped.low,
        volume: count(mapped.volume), volumeUnit: 'share', amount: count(mapped.amount), amountUnit: BY_MARKET[security.exchange].currency,
        quoteAt: sinaQuoteTime(mapped.quoteAt, kind === 'us' ? f[25] : null), timestampKind: 'trade',
        receivedAt: ctx.now(), delayKind: 'unknown', delaySeconds: null, securityState: 'unknown',
      }))
    }
    return { providerInstanceId: request.providerInstanceId, fetchedAt: ctx.now(), items, errors: request.securities.filter(s => !seen.has(symbolOf(s))).map(s => ({ securityId: s.id, code: 'NO_DATA', message: '来源未返回此证券报价' })) }
  },
}
