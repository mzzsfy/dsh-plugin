// 证券品种: 只用于显示与筛选, 不参与身份、路由与去重。
// 身份由交易所与代码唯一确定(见 market-model.securityId), 同一交易所内的股票与场内基金共用代码空间,
// 上游也不给可判定的品种字段——沪市 ETF 的 Classify 是 Fund/基金, 港股 ETF 与权证一律是 HK/港股。
// 所以品种只能由该交易所的代码空间推出来: 每个列表按代码前缀匹配, 未命中即该市场的默认品种。
const RULES = {
  // 沪市: 51/56/58 与 52 开头的场内基金(ETF、LOF)
  XSHG: { byPrefix: [['51', 'etf'], ['52', 'etf'], ['56', 'etf'], ['58', 'etf']], fallback: 'equity' },
  // 深市: 15/16 开头为场内基金, 18 开头为封闭式基金
  XSHE: { byPrefix: [['15', 'etf'], ['16', 'etf'], ['18', 'etf']], fallback: 'equity' },
  // 港股没有稳定的代码空间划分, 只能给默认值; 刻意不猜, 避免把普通股票标成基金
  XHKG: { byPrefix: [], fallback: 'equity' },
  XNAS: { byPrefix: [['SPY', 'etf'], ['QQQ', 'etf'], ['IWM', 'etf'], ['DIA', 'etf']], fallback: 'equity' },
  XNYS: { byPrefix: [['SPY', 'etf']], fallback: 'equity' },
  XJPX: { byPrefix: [], fallback: 'equity' },
  XKRX: { byPrefix: [], fallback: 'equity' },
  XLON: { byPrefix: [], fallback: 'equity' },
  BINANCE: { byPrefix: [], fallback: 'crypto' },
  LBANK: { byPrefix: [], fallback: 'crypto' },
}
export function speciesOf(exchange, code) {
  const rule = RULES[exchange]
  if (!rule || typeof code !== 'string') return 'equity'
  const upper = code.toUpperCase()
  const hit = rule.byPrefix.find(([prefix]) => upper.startsWith(prefix))
  return hit ? hit[1] : rule.fallback
}
// 徽标只给场内基金: 虚拟币市场的短名本身已是「币」, 再标一次就是重复。空串表示不渲染
export const speciesLabelOf = (exchange, code) => (speciesOf(exchange, code) === 'etf' ? 'ETF' : '')
