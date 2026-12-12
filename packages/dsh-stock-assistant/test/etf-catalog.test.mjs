import test from 'node:test'
import assert from 'node:assert/strict'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { makeSecurity, parseSecurityId, securityId } from '../src/market-model.mjs'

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

// 搜索不做品种筛选: 沪深 ETF 的 Classify 实测是 Fund/基金(513130、513180 等), 与股票同代码空间,
// 按品类挡就等于让 ETF 搜不到。同号证券由交易所与代码区分, 品种标签不参与身份
test('ETF03 搜索收录场内 ETF, 品种标签不参与过滤', async () => {
  const body = { QuotationCodeTable: { Data: [
    { MktNum: '1', Code: '510300', Name: '沪深300ETF华泰柏瑞', Classify: 'Fund', SecurityTypeName: '基金' },
    { MktNum: '1', Code: '513130', Name: '恒生科技ETF华泰柏瑞', Classify: 'Fund', SecurityTypeName: '基金' },
    { MktNum: '116', Code: '03032', Name: '恒生科技ETF', Classify: 'HK', SecurityTypeName: '港股' },
  ] } }
  const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body, clone: () => ({ text: async () => JSON.stringify(body) }), headers: new Map() })
  const result = await eastmoney.search({ q: 'ETF', limit: 10, providerInstanceId: 'em' }, context(fetch))
  assert.deepEqual(result.items.map(item => item.code), ['510300', '513130', '03032'])
  assert.equal(result.items[1].id, 'XSHG:equity:513130')
})
// 场内 ETF 与股票共用代码空间, 代码形态校验通过即收录; 品种标签取市场默认值, 不影响身份
test('ETF04 沪深 ETF 代码按本市场代码形态生成身份', () => {
  for (const [market, code, name] of [['XSHG', '513130', '恒生科技ETF华泰柏瑞'], ['XSHE', '159915', '创业板ETF易方达'], ['XSHG', '510300', '沪深300ETF华泰柏瑞']]) {
    assert.equal(makeSecurity(market, code, name).id, `${market}:equity:${code}`)
  }
})
// 同号证券靠交易所区分, 不靠品种: 同一代码在两市场各是一个身份, 名称是否相同都不影响去重
test('ETF05 同号不同市场是不同的证券身份', () => {
  const sh = makeSecurity('XSHG', '600519', '贵州茅台')
  const hk = makeSecurity('XHKG', '06005', '恒生科技ETF')
  assert.notEqual(sh.id, hk.id)
  assert.equal(securityId('XSHG', '600519'), 'XSHG:equity:600519')
  assert.equal(securityId('XHKG', '06005'), 'XHKG:equity:06005')
  const parsed = parseSecurityId(hk.id)
  assert.deepEqual([parsed.exchange, parsed.code], ['XHKG', '06005'])
})
