import test from 'node:test'
import assert from 'node:assert/strict'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { makeSecurity } from '../src/market-model.mjs'

// 目录 fs 是来源侧的过滤规则: 场内 ETF/LOF 在沪深两市是不同的分类号, 漏一个就整类票进不了自选
function fakeCatalog(rows) {
  return async url => {
    const body = { rc: 0, data: { total: rows.length, diff: rows } }
    return { ok: true, status: 200, clone: () => ({ text: async () => JSON.stringify(body) }), json: async () => body, text: async () => JSON.stringify(body), headers: new Map() }
  }
}
const context = fetch => ({ fetch, now: () => 1700000000000, signal: new AbortController().signal, pauseForNextPage: async () => {}, usSymbols: new Map() })

test('ETF01 沪深目录过滤器包含场内基金分类', () => {
  // 分类号实测: 沪市 t:1 基金 / t:23 指数股(ETF 与其标的在一栏), 深市 t:6 基金 / t:80 指数股; 跳过 ETF 就是自选里搜不到 510300
  const fs = ['XSHG', 'XSHE'].map(market => {
    const captured = []
    return eastmoney.catalog({ market, providerInstanceId: 'em', probe: true }, { ...context(async url => { captured.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ rc: 0, data: { total: 0, diff: null } }), json: async () => ({ rc: 0, data: { total: 0, diff: null } }), clone: () => ({ text: async () => '{}' }), headers: new Map() } }), }).then(() => decodeURIComponent(captured[0]).match(/fs=([^&]+)/)[1])
  })
  return Promise.all(fs).then(filters => {
    assert.match(filters[0], /t:1/, '沪市基金分类')
    assert.match(filters[0], /t:23/, '沪市 ETF/指数股分类')
    assert.match(filters[1], /t:6/, '深市基金分类')
    assert.match(filters[1], /t:80/, '深市 ETF/指数股分类')
  })
})

// 目录页只回落 f12/f13/f14, 所以 ETF 的身份与股票完全一致; 这里守住"ETF 代码能进目录"
test('ETF02 场内 ETF 代码进目录并保持 equity 身份', async () => {
  const rows = [{ f12: '510300', f13: 1, f14: '沪深300ETF' }, { f12: '159915', f13: 0, f14: '创业板ETF' }]
  const result = await eastmoney.catalog({ market: 'XSHG', providerInstanceId: 'em', probe: true }, context(fakeCatalog([rows[0]])))
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].id, 'XSHG:equity:510300')
  assert.equal(result.items[0].officialName, '沪深300ETF')
  assert.equal(result.items[0].priceScale, 2)
  const sz = await eastmoney.catalog({ market: 'XSHE', providerInstanceId: 'em', probe: true }, context(fakeCatalog([rows[1]])))
  assert.equal(sz.items[0].id, 'XSHE:equity:159915')
})

// 搜索里的 ETF 必须保留: 基金类过滤只该挡场外基金与债券, ETF 是场内可交易的权益品种
test('ETF03 搜索保留场内 ETF、挡掉债券', async () => {
  const body = { QuotationCodeTable: { Data: [
    { MktNum: '1', Code: '510300', Name: '沪深300ETF', Classify: 'AStock', SecurityTypeName: 'ETF' },
    { MktNum: '1', Code: '019999', Name: '某国债', Classify: 'Bond', SecurityTypeName: '债券' },
  ] } }
  const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body, clone: () => ({ text: async () => JSON.stringify(body) }), headers: new Map() })
  const result = await eastmoney.search({ q: '300', market: 'XSHG', limit: 10, providerInstanceId: 'em' }, context(fetch))
  assert.deepEqual(result.items.map(item => item.code), ['510300'])
  assert.equal(result.items[0].id, 'XSHG:equity:510300')
})
