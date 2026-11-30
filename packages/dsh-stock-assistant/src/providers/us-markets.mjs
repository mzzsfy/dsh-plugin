// 东财市场号映射到插件的美股身份；插件在 XNYS 下同时收录 NYSE 和 AMEX。
export const US_MARKET_EXCHANGE = { 105: 'XNAS', 106: 'XNYS', 107: 'XNYS' }
export const isUSExchange = exchange => exchange === 'XNAS' || exchange === 'XNYS'
export const marketMatchesUS = (market, mktNum) => isUSExchange(market) && US_MARKET_EXCHANGE[mktNum] === market
