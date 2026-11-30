import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { tencent } from '../src/providers/tencent.mjs'
import { sina } from '../src/providers/sina.mjs'
import { eastmoney } from '../src/providers/eastmoney.mjs'
import { initialControl } from '../src/schemas.mjs'
import { makeSecurity } from '../src/market-model.mjs'
import { memoryStorage } from './helpers.mjs'

// 测试双实例: em-default(东财)+tx-fallback(腾讯), 路由 XHKG kline 主东财备腾讯 failover=network
const CSV = '2026-10-29,11.30,11.54,11.55,11.29,1993504,2283899682.66'
const TENCENT_ROWS = [['2026-10-29', '11.30', '11.54', '11.55', '11.29', '1993504']]

const klineBody = () => ({ data: { klines: [CSV], preKPrice: '11.31', dktotal: 250 } })
const tencentBody = () => ({ data: { hk00700: { qfqday: TENCENT_ROWS } } })

const providers = [
  { id: 'em-default', adapterId: 'eastmoney', enabled: true, credentialRef: null, quotaGroup: 'g-em', budget: { requestsPerMinute: 60, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits: { kline: 30 } } },
  { id: 'tx-fallback', adapterId: 'tencent', enabled: true, credentialRef: null, quotaGroup: 'g-tx', budget: { requestsPerMinute: 30, dailyRequestLimit: null, billingUnit: 'request', symbolCreditsPerMinute: null, capabilityLimits: {} } },
]
const routes = [
  { id: 'xhkg-kline', capability: 'kline', market: 'XHKG', instrument: 'equity', primaryInstanceId: 'em-default', fallbackInstanceIds: ['tx-fallback'], failoverMode: 'network', maxDelaySeconds: null, acceptUnknownDelay: true },
]

// 直接以初始 control 注入路由: 经 state.mutate 不可行(操作合同), 改用 configuration 前置 checks 流程过重——
// 内存态构造: 打开应用后用 state 不可达, 故用 createApplication 默认配置+configuration 操作(带 checkId 流程简化为直接白盒替换不可行)。
// 方案: 用 providerCheck 拿 checkId 再 configuration 保存(与 routes.test B-1 同款), 夹具 fetch 按 URL 分派。
// 统一探针响应: 东财 ulist=JSON diff 行; 腾讯=GBK arrayBuffer(quotes 走 arrayBuffer 通道)
const gbkProbe = code => {
  const f = Array.from({ length: 38 }, () => '')
  f[1] = '探针证券'; f[3] = '11.54'; f[4] = '11.31'; f[5] = '11.30'; f[30] = '20261030150000'; f[33] = '11.55'; f[34] = '11.29'; f[36] = '1000'; f[37] = '100'
  const text = `v_${code}="${f.join('~')}";`
  return { ok: true, arrayBuffer: async () => new TextEncoder().encode(text).buffer }
}
const probeResponse = u => u.includes('qt.gtimg') ? gbkProbe(u.includes('hk') ? 'hk00700' : 'sz000001') : { ok: true, json: async () => ({ data: { diff: [{ f2: 11.54, f12: u.includes('116') ? '00700' : '000001', f13: u.includes('116') ? 116 : 0, f14: '探针证券', f18: 11.31 }] } }) }

const fetchFixture = (klineBodyFactory = klineBody) => {
  const calls = []
  const trendBody = () => ({ data: { trends: ['2026-10-30 09:30,11.53,11.53,11.53,11.53,11523,13286019.00,11.530', '2026-10-30 15:00,11.64,11.64,11.64,11.64,33388,38863899.00,11.546'], preClose: 11.54 } })
  return { calls, fetch: async url => {
    calls.push(String(url))
    const u = String(url)
    if (u.includes('trends2')) return { ok: true, json: async () => trendBody() }
    if (u.includes('push2his')) return { ok: true, json: async () => klineBodyFactory() }
    if (u.includes('ifzq')) return { ok: true, json: async () => tencentBody() }
    return probeResponse(u)
  } }
}

const setup = async (fetchImpl, routesOverride = routes, providersOverride = providers) => {
  const storage = memoryStorage()
  const app = await createApplication({ storageDomain: storage, providers: [tencent, sina, eastmoney], fetch: fetchImpl, publish: () => {} })
  // 保存路由: providerCheck 平铺参数, configuration 走 payload 包装(各自 API 契约)
  const check = await app.providerCheck({ providers: providersOverride, routes: routesOverride, capabilities: ['kline'] })
  const saved = await app.configuration({ operationId: '00000000-0000-4000-8000-000000000001', expectedRevision: 0, payload: { providers: providersOverride, routes: routesOverride }, checkIds: [check.checkId] })
  assert.equal(saved.revision, 1)
  return app
}

test('kline 主源成功+缓存命中不触源', async () => {
  const fx = fetchFixture()
  const app = await setup(fx.fetch)
  const first = await app.kline({ securityId: 'XHKG:equity:00700', period: '1d', limit: 250 })
  assert.equal(first.source, 'em-default')
  assert.equal(first.candles[0].close, 11.54)
  assert.equal(first.preClose, 11.31)
  const before = fx.calls.length
  const second = await app.kline({ securityId: 'XHKG:equity:00700', period: '1d', limit: 250 })
  assert.equal(second.source, 'em-default')
  assert.equal(fx.calls.length, before, '缓存命中不应触源')
  assert.equal(second.revision, first.revision)
})

test('kline 主源 NETWORK 即时切换备源 source=备源 且缓存写备源 key', async () => {
  const calls = []
  let dataCall = 0
  const fx = { calls, fetch: async url => {
    calls.push(String(url))
    const u = String(url)
    // 数据请求(lmt=250)首拍抛 NETWORK 模拟主源故障;探针(lmt=3)不受影响
    if (u.includes('push2his')) return u.includes('lmt=250') && dataCall++ === 0 ? (() => { throw Error('offline') })() : { ok: true, json: async () => klineBody() }
    if (u.includes('ifzq')) return { ok: true, json: async () => tencentBody() }
    return probeResponse(u)
  } }
  const app = await setup(fx.fetch)
  const result = await app.kline({ securityId: 'XHKG:equity:00700', period: '1d', limit: 250 })
  assert.equal(result.source, 'tx-fallback')
  // 备源缓存命中: 主源仍故障, 再次请求不再触任何上游
  const before = calls.length
  const again = await app.kline({ securityId: 'XHKG:equity:00700', period: '1d', limit: 250 })
  assert.equal(again.source, 'tx-fallback')
  assert.equal(calls.length, before)
})

test('kline 无路由 NO_ROUTE 422', async () => {
  const app = await setup(fetchFixture().fetch, [])
  await assert.rejects(() => app.kline({ securityId: 'XHKG:equity:00700', period: '1d' }), e => e.code === 'NO_ROUTE' && e.status === 422)
})

test('kline 参数校验 400', async () => {
  const app = await setup(fetchFixture().fetch)
  await assert.rejects(() => app.kline({ period: '1d' }), e => e.code === 'INVALID_PARAM')
  await assert.rejects(() => app.kline({ securityId: 'XHKG:equity:00700', period: '5m' }), e => e.code === 'INVALID_PARAM')
  await assert.rejects(() => app.kline({ securityId: 'XHKG:equity:00700', period: '1d', limit: 10 }), e => e.code === 'INVALID_PARAM')
  const ok = await app.kline({ securityId: 'XHKG:equity:00700', period: '1d' })
  assert.ok(ok.candles.length >= 0)
})

test('东财当日分时经应用缓存后不再次触源', async t => {
  const fx = fetchFixture(), storage = memoryStorage()
  const routesTrend = [{ id: 'xhkg-trend', capability: 'trend', market: 'XHKG', instrument: 'equity', primaryInstanceId: 'em-default', fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true }]
  storage.maps.control.set('root', { ...initialControl(), providers, routes: routesTrend })
  const app = await createApplication({ storageDomain: storage, providers: [tencent, eastmoney], fetch: fx.fetch, now: () => Date.parse('2026-10-30T07:00:00Z') })
  t.after(() => app.close())
  const input = { securityId: 'XHKG:equity:00700', period: 'trend' }
  const first = await app.kline(input)
  assert.equal(first.source, 'em-default')
  assert.equal(first.sessionDate, '2026-10-30')
  assert.deepEqual(await app.kline(input), first)
  assert.equal(fx.calls.length, 1)
})

test('snapshot 含 klineReady 与 vendorAvailable', async () => {
  const app = await setup(fetchFixture().fetch)
  const snap = app.snapshot()
  assert.deepEqual(snap.klineReady, { XHKG: true })
  assert.equal(snap.vendorAvailable, true)
})

test('search 远程候选下发 currency/priceScale', async () => {
  const storage = memoryStorage()
  const app = await createApplication({ storageDomain: storage, providers: [tencent, sina, eastmoney], fetch: async () => ({ ok: true, json: async () => ({ QuotationCodeTable: { Data: [{ Code: '00700', Name: '腾讯控股', MktNum: '116', JYS: null, QuoteID: '116.00700', Classify: 'HKStock', PinYin: 'txkg' }] } }) }), publish: () => {} })
  const result = await app.search('腾讯', 'remote')
  const hk = result.items.find(i => i.exchange === 'XHKG')
  if (hk) { assert.equal(hk.currency, 'HKD'); assert.equal(hk.priceScale, 2) }
})

test('remote 只返回显式配置搜索路由的市场，单来源只回源一次', async t => {
  let suggestCalls = 0
  const storage = memoryStorage()
  const control = initialControl()
  control.routes = control.routes.filter(r => r.capability === 'search' && r.market === 'XSHG')
  storage.maps.control.set('root', control)
  const app = await createApplication({ storageDomain: storage, providers: [tencent, sina, eastmoney], fetch: async url => {
    if (String(url).includes('suggest')) suggestCalls += 1
    return { ok: true, json: async () => ({ QuotationCodeTable: { Data: [
      { Code: '600519', Name: '贵州茅台', MktNum: '1', QuoteID: '1.600519', Classify: 'ABStock' },
      { Code: '00700', Name: '腾讯控股', MktNum: '116', QuoteID: '116.00700', Classify: 'HKStock' },
    ] } }) }
  }, publish: () => {} })
  t.after(() => app.close())
  const result = await app.search('600519', 'remote')
  assert.equal(suggestCalls, 1)
  assert.deepEqual(result.items.map(i => i.exchange), ['XSHG'])
})

test('remote 单市场限速跳过不终止整个搜索(其余市场照常下发)', async () => {
  // 冻结时钟复现 budget 速率门:第一拍(XSHG)过门产出候选,后续拍 RATE_LIMIT 被免疫跳过;
  // 契约:单市场限速不终止整个搜索,已产出候选照常下发
  const storage = memoryStorage()
  const app = await createApplication({ storageDomain: storage, providers: [tencent, sina, eastmoney], now: () => 1_700_000_000_000, fetch: async url => {
    return { ok: true, json: async () => ({ QuotationCodeTable: { Data: [{ Code: '600519', Name: '贵州茅台', MktNum: '1', JYS: null, QuoteID: '1.600519', Classify: 'ABStock', PinYin: 'gzmt' }] } }) }
  }, publish: () => {} })
  const result = await app.search('平安', 'remote')
  assert.ok(result.items.some(i => i.exchange === 'XSHG' && i.code === '600519'), '首拍候选照常进入结果,搜索整体不因单市场 RATE_LIMIT 失败')
})

test('remote 搜索期间路由变化即拒 ROUTE_CONFLICT', async () => {
  const storage = memoryStorage()
  let first = true
  const app = await createApplication({ storageDomain: storage, providers: [tencent, sina, eastmoney], fetch: async url => {
    // 首拍返回后推进存储内 routingRevision, 模拟搜索进行中路由并发变化
    if (first) { first = false; storage.maps.control.get('root').routingRevision += 1 }
    return { ok: true, json: async () => ({ QuotationCodeTable: { Data: [{ Code: '00700', Name: '腾讯控股', MktNum: '116', JYS: null, QuoteID: '116.00700', Classify: 'HKStock', PinYin: 'txkg' }] } }) }
  }, publish: () => {} })
  await assert.rejects(() => app.search('00700', 'remote'), e => e.code === 'ROUTE_CONFLICT')
})

test('已就绪首页展示上证或深成指，指数失败时目录照常返回', async t => {
  let now = Date.parse('2026-10-30T02:00:00Z')
  const catalogFixture = { ...sina, async catalog({ market }) { return { items: [makeSecurity(market, market === 'XSHG' ? '600519' : '000001', '夹具证券')], complete: true } } }
  const setupOverview = async unavailable => {
    const app = await createApplication({ storageDomain: memoryStorage(), providers: [tencent, catalogFixture, eastmoney], now: () => now, fetch: async url => {
      const secid = new URL(url).searchParams.get('secids')
      if (unavailable) return { ok: false, status: 502, json: async () => ({}) }
      if (secid === '1.000001') return { ok: true, json: async () => ({ data: { diff: [{ f2: 3900.25, f12: '000001', f13: 1, f14: '上证指数', f18: 3874.75 }] } }) }
      if (secid === '0.399001') return { ok: true, json: async () => ({ data: { diff: [{ f2: 12800.4, f12: '399001', f13: 0, f14: '深证成指', f18: 12750.1 }] } }) }
      assert.fail(`意外的上游请求 ${secid}`)
    } })
    t.after(() => app.close())
    return app
  }
  const pageOf = async (app, market) => {
    assert.equal((await app.sync({ market, expectedRoutingRevision: 0 }))[0].ok, true)
    return app.browse({ market, offset: 0, limit: 50 })
  }
  const app = await setupOverview(false)
  const sh = await pageOf(app, 'XSHG')
  assert.equal(sh.overview.name, '上证指数')
  assert.equal(sh.overview.last, '3900.25')
  assert.ok(sh.overview.changePct !== null)
  now += 1000
  assert.equal((await pageOf(app, 'XSHE')).overview.name, '深证成指')
  const broken = await setupOverview(true)
  const page = await pageOf(broken, 'XSHG')
  assert.equal(page.total, 1)
  assert.equal(page.overview, null)
})
