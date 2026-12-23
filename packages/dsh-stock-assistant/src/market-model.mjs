// 每市场的币种/时区/价格精度/代码形态/探针门控——securitySchema 与 makeSecurity 的派生源(来源标注见 design.md)
// sessions 是该市场连续竞价的时段(市场本地时间), 用来判断报价此刻处在交易中/午休/休市;
// 只描述周内时点, 法定节假日仍以数据本身(最后一根K线的日期)为准。
// instrument 决定证券身份的第二段: 股票市场恒 equity, 虚拟币市场恒 crypto; 复合市场(OTHER)按代码推导(见 instrumentOf)
export const cryptoDisplayScale = tickScale => {
  if (tickScale <= 2) return 2
  return Math.min(6, tickScale - 1)
}
export const MARKET_META = {
  XSHG: { instrument: 'equity', currency: 'CNY', timezone: 'Asia/Shanghai', priceScale: 2, codePattern: /^\d{6}$/, verifiedByDefault: true, auction: ['09:15', '09:25'], sessions: [['09:30', '11:30'], ['13:00', '15:00']], tag: '沪A' },
  XSHE: { instrument: 'equity', currency: 'CNY', timezone: 'Asia/Shanghai', priceScale: 2, codePattern: /^\d{6}$/, verifiedByDefault: true, auction: ['09:15', '09:25'], sessions: [['09:30', '11:30'], ['13:00', '15:00']], tag: '深A' },
  XHKG: { instrument: 'equity', currency: 'HKD', timezone: 'Asia/Hong_Kong', priceScale: 2, codePattern: /^\d{4,5}$/, verifiedByDefault: true, sessions: [['09:30', '12:00'], ['13:00', '16:00']], tag: '港股' },
  XNAS: { instrument: 'equity', currency: 'USD', timezone: 'America/New_York', priceScale: 2, codePattern: /^[A-Z]{1,5}$/, verifiedByDefault: true, sessions: [['09:30', '16:00']], tag: '纳斯达克' },
  XNYS: { instrument: 'equity', currency: 'USD', timezone: 'America/New_York', priceScale: 2, codePattern: /^[A-Z]{1,5}$/, verifiedByDefault: true, sessions: [['09:30', '16:00']], tag: '纽交所' },
  XJPX: { instrument: 'equity', currency: 'JPY', timezone: 'Asia/Tokyo', priceScale: 0, codePattern: /^\d{4}$/, verifiedByDefault: true, sessions: [['09:00', '11:30'], ['12:30', '15:30']], tag: '日本' },
  XKRX: { instrument: 'equity', currency: 'KRW', timezone: 'Asia/Seoul', priceScale: 0, codePattern: /^\d{6}$/, verifiedByDefault: true, sessions: [['09:00', '15:30']], tag: '韩国' },
  XLON: { instrument: 'equity', currency: 'GBP', timezone: 'Europe/London', priceScale: 2, codePattern: /^[A-Z0-9.]{1,10}$/, verifiedByDefault: true, sessions: [['08:00', '16:30']], tag: '英国' },
  // 虚拟币现货: 7x24 连续交易, 无日历; 交易对精度由目录按 tickSize 逐对下发, priceScale 只是缺省与上限
  // priceScaleBand 把报价小数位收成展示档: 上游 8 位是合约可交易精度, 照抄会让 BTC 这类大额价显示成一长串分位小数
  // 计价币进代码形态: 市场上只有 USDT 现货, 不做后缀校验就能构造出 ETHEUR 这种与 currency 矛盾的身份。
  // 币种名可以是纯数字开头或单字母(A、4 都是真实交易对), 所以只锁后缀与长度
  BINANCE: { instrument: 'crypto', currency: 'USDT', timezone: 'UTC', priceScale: 8, priceScaleRange: [0, 8], priceScaleBand: cryptoDisplayScale, continuous: true, codePattern: /^[A-Z0-9]{1,18}USDT$/, verifiedByDefault: true, tag: '币安' },
  // LBank 现货: 同为 7x24; 日/周/月 K 线按 UTC+8 日界, 所以市场时区取上海而不是 UTC(本项目按交易所文档的日界选定);
  // 精度按 accuracy.do 逐对(上限 12)
  // 缺省精度是展示口径(2 位), 上限 12 位供逐对目录下发: 把上限当缺省会渲染出 12 位小数
  LBANK: { instrument: 'crypto', currency: 'USDT', timezone: 'Asia/Shanghai', priceScale: 2, priceScaleRange: [0, 12], continuous: true, codePattern: /^[A-Z0-9]{1,18}USDT$/, verifiedByDefault: true, tag: 'LBank' },
  // 其他: 东财多市场号(118 上海金交所与期交所贵金属、133 外汇、101 国际期货)合成的一个市场
  // 品种按代码空间推导: 六位字母货币对为外汇, 其余为金属; 精度逐证券由来源给出(f59), 8 位是上限
  // 时段无法按统一交易日描述(外汇近 7x24、上金所日盘+夜盘、COMEX 跨日), 不设 sessions: 状态为 unknown, 采集按刷新档位持续
  OTHER: { instrument: 'metal', composite: true, currency: 'CNY', timezone: 'Asia/Shanghai', priceScale: 2, priceScaleRange: [0, 8], codePattern: /^[A-Za-z][A-Za-z0-9]{2,11}$/, verifiedByDefault: true, tag: '其他' },
}
// 品种全集: 市场默认品种 + 复合市场按代码推导出的额外品种(etf 只是展示品种, 不进身份)
export const INSTRUMENTS = [...new Set([...Object.values(MARKET_META).map(meta => meta.instrument), 'forex'])]
// 六位货币对代码是外汇, 其余复合市场代码是金属; 货币对计价币随代码而定, 不能按市场币种派生
const FOREX_CODE = /^[A-Z]{6}$/
export const isForexCode = code => FOREX_CODE.test(String(code || ''))
// 品种推导: 复合市场按代码分外汇/金属, 其他市场恒为市场默认品种
export const instrumentOf = (exchange, code) => MARKET_META[exchange]?.composite ? (isForexCode(code) ? 'forex' : 'metal') : MARKET_META[exchange]?.instrument
export const priceScaleAllowed = (meta, scale) => Number.isInteger(scale) && meta.priceScaleRange ? scale >= meta.priceScaleRange[0] && scale <= meta.priceScaleRange[1] : scale === meta.priceScale
// 可交易精度换算成展示精度: 有分档的市场(虚拟币)读几位小数取决于价格量级, 不能把逐对精度原样当展示位
export const priceScaleOf = (meta, tickScale) => meta?.priceScaleBand ? meta.priceScaleBand(tickScale) : tickScale
// 交易时段判定按市场时区复用格式化器:逐笔报价判定时新建 formatter 主导成本
const SESSION_FORMATTERS = new Map()

function sessionFormatter(timeZone) {
  let formatter = SESSION_FORMATTERS.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    SESSION_FORMATTERS.set(timeZone, formatter)
  }
  return formatter
}
const toMinutes = stamp => { const [hh, mm] = stamp.split(':').map(Number); return hh * 60 + mm }
const WEEKEND = new Set(['Sat', 'Sun'])
function zonedParts(timeZone, nowMs) {
  const parts = sessionFormatter(timeZone).formatToParts(new Date(nowMs))
  const pick = type => parts.find(part => part.type === type)?.value
  return { weekday: pick('weekday'), date: `${pick('year')}-${pick('month')}-${pick('day')}`, minutes: (Number(pick('hour')) % 24) * 60 + Number(pick('minute')) }
}
// 市场本地日期: 日历记录、休市判断都按证券所属市场的自然日, 不能统一用北京时间
export const marketDate = (exchange, nowMs) => MARKET_META[exchange] ? zonedParts(MARKET_META[exchange].timezone, nowMs).date : new Date(nowMs).toISOString().slice(0, 10)
// 报价时刻是否已过该市场当日收盘: 只有收盘后的成交才算当日收盘价
export const isAfterMarketClose = (exchange, ms) => {
  const meta = MARKET_META[exchange]
  return !!meta?.sessions?.length && zonedParts(meta.timezone, ms).minutes >= toMinutes(meta.sessions.at(-1)[1])
}
// 最近一个已收盘交易日的市场本地日期: 闭市报价只有属于这一天(或今天已收盘)才算最新收盘
function lastCloseDateOf(meta, local, calendarDays) {
  const close = toMinutes(meta.sessions.at(-1)[1])
  const declared = calendarDays?.get(local.date)
  const tradingDay = declared !== false && !(declared === undefined && WEEKEND.has(local.weekday))
  if (tradingDay && local.minutes >= close) return local.date
  for (let offset = 1; offset <= 60; offset++) {
    const date = addDays(local.date, -offset)
    const open = calendarDays?.get(date)
    if (open === false) continue
    if (open === undefined && isWeekend(date)) continue
    return date
  }
  return local.date
}
// 某一时区的时钟文本: 分时横轴用来源时区(东财/腾讯统一按北京时间), 与在线返回的 time 同一基准
export const clockInZone = (timeZone, unixSeconds) => {
  const minutes = zonedParts(timeZone, unixSeconds * 1000).minutes
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}
// 来源给的本地时刻(如 2026-11-16 09:30)换算成 Unix 秒: 分时的 at 必须是来源时刻, 让客户端按真实时间对齐横轴
const STAMP_FORMATTERS = new Map()
const stampFormatter = timeZone => {
  let formatter = STAMP_FORMATTERS.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    STAMP_FORMATTERS.set(timeZone, formatter)
  }
  return formatter
}
export function zonedUnixSeconds(stamp, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(stamp)
  if (!match || !timeZone) return null
  const [, y, mo, d, hh, mm] = match.map(Number)
  // 先当成 UTC 造一个候选时刻, 再用该时区的偏移把它拗回去(含夏令时)
  const localAsUtc = Date.UTC(y, mo - 1, d, hh, mm)
  const parts = stampFormatter(timeZone).formatToParts(new Date(localAsUtc))
  const rendered = Object.fromEntries(parts.map(part => [part.type, part.value]))
  const asUtc = Date.UTC(Number(rendered.year), Number(rendered.month) - 1, Number(rendered.day), Number(rendered.hour) % 24, Number(rendered.minute), Number(rendered.second))
  return Math.floor((localAsUtc - (asUtc - localAsUtc)) / 1000)
}
function addDays(date, days) { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10) }
const isWeekend = date => { const day = new Date(`${date}T00:00:00Z`).getUTCDay(); return day === 0 || day === 6 }
// 市场本地时刻 → epoch: 先按 UTC 构造, 再用该时区的实际偏移回推(两次足够覆盖 DST 偏移)
function epochOf(timeZone, date, minutes) {
  const [y, m, d] = date.split('-').map(Number)
  const target = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60)
  let stamp = target
  for (let i = 0; i < 3; i++) {
    const local = zonedParts(timeZone, stamp)
    const [ly, lm, ld] = local.date.split('-').map(Number)
    const delta = target - Date.UTC(ly, lm - 1, ld, Math.floor(local.minutes / 60), local.minutes % 60)
    if (delta === 0) break
    stamp += delta
  }
  return stamp
}
const firstStartOf = meta => toMinutes((meta.auction || meta.sessions[0])[0])
// 下一个交易日的首个可采集时刻; 有日历按 isOpen 跳过节假日, 无日历只能跳过周末
function nextOpenAt(meta, fromDate, calendarDays) {
  for (let offset = 1; offset <= 60; offset++) {
    const date = addDays(fromDate, offset)
    const open = calendarDays?.get(date)
    if (open === false) continue
    if (open === undefined && isWeekend(date)) continue
    return epochOf(meta.timezone, date, firstStartOf(meta))
  }
  return epochOf(meta.timezone, addDays(fromDate, 1), firstStartOf(meta))
}
// 报价此刻落在市场交易日的哪个阶段, 并给出下一次可采集时刻; 节假日只由日历记录判定
export function marketStateOf(exchange, nowMs, calendarDays = null) {
  const meta = MARKET_META[exchange]
  // 连续市场没有开收概念: 恒为交易中, 采集按刷新档位持续, 不进休市分支
  if (meta?.continuous) return { state: 'trading', lastCloseDate: marketDate(exchange, nowMs) }
  if (!meta?.sessions?.length) return { state: 'unknown' }
  const local = zonedParts(meta.timezone, nowMs)
  const lastCloseDate = lastCloseDateOf(meta, local, calendarDays)
  const dayOpen = calendarDays?.get(local.date)
  if (dayOpen === false) return { state: 'closed', nextAt: nextOpenAt(meta, local.date, calendarDays), lastCloseDate }
  if (dayOpen === undefined && WEEKEND.has(local.weekday)) return { state: 'closed', nextAt: nextOpenAt(meta, local.date, calendarDays), lastCloseDate }
  const minutes = local.minutes
  if (meta.auction) {
    const [auctionFrom, auctionTo] = meta.auction.map(toMinutes)
    if (minutes < auctionFrom) return { state: 'preopen', nextAt: epochOf(meta.timezone, local.date, auctionFrom), lastCloseDate }
    if (minutes < auctionTo) return { state: 'auction', lastCloseDate }
  }
  const bounds = meta.sessions.map(([from, to]) => [toMinutes(from), toMinutes(to)])
  if (minutes < bounds[0][0]) return { state: 'preopen', nextAt: epochOf(meta.timezone, local.date, bounds[0][0]), lastCloseDate }
  if (bounds.some(([from, to]) => minutes >= from && minutes < to)) return { state: 'trading', lastCloseDate }
  // 午休只存在于两段之间: 只比前一段的收尾会把收盘后也算成午休
  const breakIndex = bounds.findIndex(([, to], index) => index < bounds.length - 1 && minutes >= to && minutes < bounds[index + 1][0])
  if (breakIndex >= 0) return { state: 'break', nextAt: epochOf(meta.timezone, local.date, bounds[breakIndex + 1][0]), lastCloseDate }
  return { state: 'closed', nextAt: nextOpenAt(meta, local.date, calendarDays), lastCloseDate }
}
// 兼容旧调用面: 只要阶段
export function sessionStateOf(exchange, nowMs) {
  return marketStateOf(exchange, nowMs).state
}

// 证券身份只用交易所与代码: 同号证券分属不同交易所时天然分开, 同交易所内的股票与场内基金共用身份空间。
// instrument 缺省由市场与代码推导, 调用方只有在明确知道品种时才需要传来。
export function securityId(exchange, code, instrument = instrumentOf(exchange, code)) {
  const meta = MARKET_META[exchange]
  if (!meta || typeof code !== 'string' || !meta.codePattern.test(code) || !instrument) throw new Error('不支持的证券身份')
  return `${exchange}:${instrument}:${code}`
}

// 身份的第二段是品种标签, 读取时只校验代码形态: 标签不承载约束, 存量记录里的任意标签都要能读回
export function parseSecurityId(securityIdValue) {
  const parts = String(securityIdValue || '').split(':')
  const [exchange, instrument, code] = parts
  if (parts.length !== 3) throw new Error('不支持的证券身份')
  securityId(exchange, code, instrument)
  return { exchange, instrument, code, meta: MARKET_META[exchange] }
}
// 只取身份的品种段: 校验整串之前要先把 id 与 exchange/code 比对, 段数不足时整串解析会先抛错
export const instrumentOfId = value => String(value || '').split(':')[1]
// 定点基准按该证券的 priceScale: 股票市场固定 2/0 位, 虚拟币按交易对 tickSize/accuracy 逐对下发。
// 来源允许多于 scale 位小数(美股常见三位, 币安统一 8 位), 超出部分四舍五入到 scale。
// 极小价格的 JSON 数字会被序列化成指数记法(1.535e-8), 先展开成十进制再定点, 否则整条报价会当缺失丢掉
const EXPONENT_TEXT = /^(\d+)(?:\.(\d+))?e([+-]?\d+)$/i
function decimalText(text) {
  const match = EXPONENT_TEXT.exec(text)
  if (!match) return text
  const [, whole, fraction = '', exponent] = match
  const digits = whole + fraction
  const point = whole.length + Number(exponent)
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length)
  return `${digits.slice(0, point)}.${digits.slice(point)}`
}
function scaledValue(value, scale) {
  if (value === null || value === undefined || value === '') return null
  const match = /^(\d+)(?:\.(\d+))?$/.exec(decimalText(String(value).trim()))
  if (!match) return null
  const [, whole, fraction = ''] = match
  const base = 10n ** BigInt(scale)
  let n = BigInt(whole) * base + BigInt(fraction.slice(0, scale).padEnd(scale, '0') || '0')
  if (fraction.length > scale && Number(fraction[scale]) >= 5) n += 1n
  return n > 0n ? n : null
}
// 该数自身写出需要的小数位: 指数记法连指数一起折算, 1.3213e-12 需要 16 位而不是只数到 4 位。
// 尾零不算有效位——那是展示补齐出来的, 不该抬高计算精度
function digitsOf(value) {
  if (value === null || value === undefined || value === '') return 0
  const text = decimalText(String(value).trim())
  return /^\d+(\.\d+)?$/.test(text) ? (text.split('.')[1] || '').replace(/0+$/, '').length : 0
}
function decimal(n, scale = 2) {
  const sign = n < 0n ? '-' : ''
  const abs = n < 0n ? -n : n
  if (scale === 0) return `${sign}${abs}`
  const base = 10n ** BigInt(scale)
  return `${sign}${abs / base}.${String(abs % base).padStart(scale, '0')}`
}
// 上游的"没有数据"有两种写法: null 与空串。两者都必须保持缺失, 不能顺着 Number() 变成 0
export function numberOrNull(value) {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
export function normalizeQuote(input, scale = 2) {
  // 涨跌幅是两点之比, 与展示精度无关: 按展示位定点会把 0.0000000000013256 抹成 0, 比值跟着全废。
  // 比值用两点各自的有效位来算, 精度只是计算用的尺子, 不改变任何展示口径
  const fold = Math.max(scale, digitsOf(input.last), digitsOf(input.previousClose))
  const exactLast = scaledValue(input.last, fold), exactPrevious = scaledValue(input.previousClose, fold)
  const last = scaledValue(input.last, scale), previous = scaledValue(input.previousClose, scale)
  const change = last !== null && previous !== null ? last - previous : null
  const numerator = exactLast === null || exactPrevious === null ? null : (exactLast - exactPrevious) * 10000n
  const abs = numerator === null ? null : numerator < 0n ? -numerator : numerator
  const pct = abs === null ? null : (abs + exactPrevious / 2n) / exactPrevious * (numerator < 0n ? -1n : 1n)
  const price = key => { const n = scaledValue(input[key], scale); return n === null ? null : decimal(n, scale) }
  return { ...input, last: price('last'), previousClose: price('previousClose'), open: price('open'), high: price('high'), low: price('low'), change: change === null ? null : decimal(change, scale), changePct: pct === null ? null : decimal(pct, 2) }
}
// offsetMinutes: 上游回的是本地时间(不带时区)时, 用它把墙上时间换算成 UTC。
// 缺省 +08:00 是沪深港来源的契约; 美股来源回的是美东时间, 必须显式传入, 否则整条报价会偏十几个小时,
// 而 deriveDelay 会把偏晚的时刻算成"实时", 把偏早的算成"延迟", 两种都是错的口径。
export function parseQuoteTime(value, offsetMinutes = 8 * 60) {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/.exec(value)
  if (!match) return null
  const [, y, m, d, hh, mm, ss] = match
  const day = new Date(Date.UTC(+y, +m - 1, +d))
  if (day.getUTCFullYear() !== +y || day.getUTCMonth() + 1 !== +m || day.getUTCDate() !== +d || +hh > 23 || +mm > 59 || +ss > 59) return null
  const sign = offsetMinutes < 0 ? '-' : '+'
  const absolute = Math.abs(offsetMinutes)
  const offset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
  const time = Date.parse(value.replace(' ', 'T') + (match[8] ? '' : offset))
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

export function makeSecurity(exchange, code, officialName, extra = {}) {
  const meta = MARKET_META[exchange]
  if (!meta) throw new Error('不支持的证券身份')
  // extra.priceScale 视为该对可交易精度, 落库前换成展示档
  const tickScale = priceScaleAllowed(meta, extra.priceScale) ? extra.priceScale : meta.priceScale
  const priceScale = priceScaleOf(meta, tickScale)
  // 摊平在末尾: extra 里原样的可交易精度不能覆盖换算后的展示位
  const instrument = instrumentOf(exchange, code)
  return { ...extra, ...{ id: securityId(exchange, code, instrument), exchange, code, officialName, instrument, currency: meta.currency, timezone: meta.timezone, priceScale, listingStatus: 'listed' } }
}

// 成交量单位换算: 沪深来源按手报价(1 手 = 100 股), 港美来源直接给股。对外统一按股呈现。
export const LOTS_EXCHANGES = new Set(['XSHG', 'XSHE'])
export const sharesFromLots = (volume, exchange) => (volume === null || volume === undefined ? null : LOTS_EXCHANGES.has(exchange) ? volume * 100 : volume)
// 成交额单位换算: 沪深来源按万元给, 港美来源直接给元。
export const LOTS_AMOUNT_EXCHANGES = new Set(['XSHG', 'XSHE'])
export const amountFromWan = (amount, exchange) => (amount === null || amount === undefined ? null : LOTS_AMOUNT_EXCHANGES.has(exchange) ? Math.round(amount * 10000) : amount)

export class StockError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message)
    Object.assign(this, { code, status, retryable: false, retryAfterMs: null }, extra)
  }
}
export const fail = (code, message, status = 400, extra = {}) => { throw new StockError(code, message, status, extra) }
