import test from 'node:test'
import assert from 'node:assert/strict'
import { speciesOf, speciesLabelOf } from '../src/species.mjs'

// 品种只用于显示: 身份由交易所与代码确定, 同市场的股票与场内基金共用代码空间(见 market-model)
test('S01 沪深场内基金按代码空间判为 ETF', () => {
  for (const [market, code] of [
    ['XSHG', '510300'], ['XSHG', '513130'], ['XSHG', '513180'], ['XSHG', '520920'], ['XSHG', '588000'], ['XSHG', '563520'],
    ['XSHE', '159740'], ['XSHE', '159915'], ['XSHE', '158042'], ['XSHE', '161725'],
  ]) assert.equal(speciesOf(market, code), 'etf', `${market} ${code}`)
})
test('S02 同市场的普通股票与 ETF 分开, 但身份不区分', () => {
  for (const [market, code] of [['XSHG', '600519'], ['XSHG', '688981'], ['XSHE', '000001'], ['XSHE', '300750']]) assert.equal(speciesOf(market, code), 'equity', `${market} ${code}`)
})
test('S03 港股没有稳定代码空间时给默认值而不是猜品种', () => {
  // 港股 ETF(03032)与港股股票、权证共用 Classify 与代码形态, 上游无可判别字段; 猜只会把普通股票标成基金
  for (const code of ['03032', '03033', '00700', '14735']) assert.equal(speciesOf('XHKG', code), 'equity', code)
  assert.equal(speciesOf('XJPX', '7203'), 'equity')
  assert.equal(speciesOf('XKRX', '005930'), 'equity')
  assert.equal(speciesOf('XLON', 'SHEL'), 'equity')
})
test('S04 美股宽基 ETF 按代码空间标注, 代码大小写不敏感', () => {
  assert.equal(speciesOf('XNAS', 'SPY'), 'etf')
  assert.equal(speciesOf('XNAS', 'QQQ'), 'etf')
  assert.equal(speciesOf('XNYS', 'SPY'), 'etf')
  assert.equal(speciesOf('XNAS', 'spy'), 'etf')
  assert.equal(speciesOf('XNAS', 'AAPL'), 'equity')
  assert.equal(speciesOf('XNYS', 'BABA'), 'equity')
})
test('S05 虚拟币市场默认品种是虚拟币', () => {
  assert.equal(speciesOf('BINANCE', 'BTCUSDT'), 'crypto')
  assert.equal(speciesOf('LBANK', 'DOGEUSDT'), 'crypto')
})
test('S06 徽标只有场内基金带, 虚拟币市场标签已说明自己是币', () => {
  assert.equal(speciesLabelOf('XSHG', '513130'), 'ETF')
  assert.equal(speciesLabelOf('XSHG', '600519'), '')
  assert.equal(speciesOf('BINANCE', 'BTCUSDT'), 'crypto')
  assert.equal(speciesLabelOf('BINANCE', 'BTCUSDT'), '')
  assert.equal(speciesLabelOf('XHKG', '03032'), '')
  assert.equal(speciesLabelOf('XX', '513130'), '', '未知市场按默认品种')
})
