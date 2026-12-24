import test from 'node:test'
import assert from 'node:assert/strict'
import { MARKET_META, securityId, parseSecurityId, makeSecurity, normalizeQuote, priceScaleAllowed, cryptoDisplayScale } from '../src/market-model.mjs'
import { tagName } from '../src/schemas.mjs'

test('MARKET_META 全市场齐全且默认源全部实测通过', () => {
  assert.deepEqual(Object.keys(MARKET_META), ['XSHG', 'XSHE', 'XHKG', 'XNAS', 'XNYS', 'XJPX', 'XKRX', 'XLON', 'BINANCE', 'LBANK', 'OTHER'])
  assert.equal(Object.values(MARKET_META).filter(m => m.verifiedByDefault).length, 11)
  // 市场标签会直接写进 control 记录: 不满足 tagName 的取值会让添加自选在写入兜底处 500
  for (const [exchange, meta] of Object.entries(MARKET_META)) assert.ok(tagName.safeParse(meta.tag).success, `${exchange} 的市场标签必须合法: ${meta.tag}`)
})

test('虚拟币市场: 身份带 crypto, 精度按交易对覆盖, 越界回落到市场缺省', () => {
  assert.equal(securityId('BINANCE', 'BTCUSDT'), 'BINANCE:crypto:BTCUSDT')
  assert.throws(() => securityId('BINANCE', 'btcusdt'))
  // 品种段不承载约束: 同一交易所内的股票与场内基金共用代码空间, 标签由调用方给, 读取时只校验代码形态
  assert.equal(parseSecurityId('BINANCE:equity:BTCUSDT').code, 'BTCUSDT')
  assert.throws(() => parseSecurityId('BINANCE:equity:XXXX'))
  const btc = makeSecurity('BINANCE', 'BTCUSDT', 'BTC/USDT', { priceScale: 2 })
  assert.deepEqual({ id: btc.id, currency: btc.currency, timezone: btc.timezone, priceScale: btc.priceScale }, { id: 'BINANCE:crypto:BTCUSDT', currency: 'USDT', timezone: 'UTC', priceScale: 2 })
  // 越界精度回落到市场缺省, 不能把来源字段写进证券记录
  assert.equal(makeSecurity('BINANCE', 'SHIBUSDT', 'SHIB/USDT', { priceScale: 9 }).priceScale, cryptoDisplayScale(8))
  // 逐对精度是可交易粒度, 落库的是展示档: 大额价最多读 2 位, 小数价少读一位
  assert.equal(makeSecurity('BINANCE', 'BTCUSDT', 'BTC/USDT', { priceScale: 2 }).priceScale, 2)
  assert.equal(makeSecurity('BINANCE', 'ETHUSDT', 'ETH/USDT', { priceScale: 1 }).priceScale, 2)
  assert.equal(makeSecurity('BINANCE', 'DOGEUSDT', 'DOGE/USDT', { priceScale: 5 }).priceScale, 4)
  assert.equal(makeSecurity('BINANCE', 'SHIBUSDT', 'SHIB/USDT', { priceScale: 8 }).priceScale, 6)
  // 分档是单调不减的: 精度更细的交易对不会读出更少的位
  const bands = Array.from({ length: 9 }, (_, tick) => makeSecurity('BINANCE', 'BTCUSDT', 'BTC/USDT', { priceScale: tick }).priceScale)
  assert.deepEqual(bands, [...bands].sort((a, b) => a - b))
  assert.ok(bands.every(scale => priceScaleAllowed(MARKET_META.BINANCE, scale)), '分档结果仍在市场范围内')
  const tiny = normalizeQuote({ securityId: 'BINANCE:crypto:SHIBUSDT', last: '0.00001234', previousClose: '0.00001200' }, 8)
  assert.deepEqual({ last: tiny.last, change: tiny.change }, { last: '0.00001234', change: '0.00000034' })
  assert.equal(tiny.changePct, '2.83')
})

test('指数记法的极小价格也能定点: JSON 数字 1.535e-8 不能当缺失丢掉', () => {
  // LBank 的行情端点把价格直接给成 JSON 数字, 绝对值小于 1e-6 时会被序列化成指数记法
  const tiny = normalizeQuote({ securityId: 'LBANK:crypto:ELONUSDT', last: 1.535e-8, previousClose: 1.3644444444444444e-8 }, 12)
  assert.equal(tiny.last, '0.000000015350')
  assert.equal(tiny.previousClose, '0.000000013644')
  assert.equal(tiny.change, '0.000000001706')
  // 12 位精度下 8.19e-13 四舍五入到 1e-12(进一位), 4e-13 进不到, 按缺失处理而不是写成 0
  assert.equal(normalizeQuote({ last: 8.19e-13 }, 12).last, '0.000000000001')
  assert.equal(normalizeQuote({ last: 4e-13 }, 12).last, null)
})

test('多市场证券构造: 港/美/日按 MARKET_META 派生币种时区精度', () => {
  const hk = makeSecurity('XHKG', '00700', '腾讯控股')
  assert.equal(hk.id, 'XHKG:equity:00700')
  assert.deepEqual({ currency: hk.currency, timezone: hk.timezone, priceScale: hk.priceScale }, { currency: 'HKD', timezone: 'Asia/Hong_Kong', priceScale: 2 })
  const us = makeSecurity('XNAS', 'AAPL', 'Apple')
  assert.deepEqual({ currency: us.currency, priceScale: us.priceScale }, { currency: 'USD', priceScale: 2 })
  const jp = makeSecurity('XJPX', '7203', 'トヨタ')
  assert.deepEqual({ currency: jp.currency, priceScale: jp.priceScale }, { currency: 'JPY', priceScale: 0 })
})

test('沪深既有值不变且美股大写代码约束', () => {
  const sh = makeSecurity('XSHG', '600519', '贵州茅台')
  assert.deepEqual({ currency: sh.currency, timezone: sh.timezone, priceScale: sh.priceScale }, { currency: 'CNY', timezone: 'Asia/Shanghai', priceScale: 2 })
  assert.throws(() => securityId('XHKG', 'ABC'))
  assert.doesNotThrow(() => securityId('XNAS', 'AAPL'))
  assert.throws(() => securityId('XX', '600519'))
})

test('parseSecurityId 正反例', () => {
  const parsed = parseSecurityId('XHKG:equity:00700')
  assert.deepEqual({ exchange: parsed.exchange, code: parsed.code }, { exchange: 'XHKG', code: '00700' })
  assert.equal(parsed.meta.currency, 'HKD')
  assert.throws(() => parseSecurityId('XHKG:equity:ABC'))
  // 第二段是品种标签, 任何非空标签都能读回; 代码形态不合才是错
  assert.equal(parseSecurityId('XSHG:bond:600519').code, '600519')
  assert.throws(() => parseSecurityId('XSHG:bond:ABC12'))
  assert.throws(() => parseSecurityId('garbage'))
})

test('G11 归一到分: 来源三位及以上小数按四舍五入保留, 不再整行判无效', async () => {
  const { normalizeQuote } = await import('../src/market-model.mjs')
  const quote = last => normalizeQuote({ securityId: 'XNAS:equity:GT', last, previousClose: '4.55' })
  assert.equal(quote('4.755').last, '4.76', '三位小数向上进位')
  assert.equal(quote('4.745').last, '4.75', '三位小数向上进位')
  assert.equal(quote('189.285').last, '189.29', '大额价格同样进位')
  assert.equal(quote('4.754').last, '4.75', '第三位小于五不进位')
  assert.equal(quote('4.7').last, '4.70', '一位小数补齐两位')
  assert.equal(quote('4.75').last, '4.75', '两位小数原样保留')
  assert.equal(quote('0.001').last, null, '进位后为零仍视为无值')
  assert.equal(quote('4.755').change, '0.21', '涨跌额随归一分值计算')
})

test('缺失值的两种写法都保持缺失, 不顺 Number() 折成 0', async () => {
  const { numberOrNull } = await import('../src/market-model.mjs')
  // null/空串是"来源没给", 不能显示成 0 价、0 量、0.00% 换手率
  assert.equal(numberOrNull(null), null)
  assert.equal(numberOrNull(undefined), null)
  assert.equal(numberOrNull(''), null)
  assert.equal(numberOrNull('0'), 0, '真实的 0 是有效数据')
  assert.equal(numberOrNull(0), 0)
  assert.equal(numberOrNull('12.5'), 12.5)
  assert.equal(numberOrNull('abc'), null, '解析不了同样记缺失')
})
