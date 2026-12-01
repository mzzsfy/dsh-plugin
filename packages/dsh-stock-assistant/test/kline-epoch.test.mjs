// 详情 K 线的底线: 只要服务端回了有效数据就必须画出来。代次对账只用于簿记与失效判定,
// 不能变成挡住用户的红条; 真正换代(上下文已变)时旧结果仍必须丢弃, 交给视图按新上下文重取。
// 每条用例都设时限: 「有界重取」的回归表现是无限请求, 没有时限会挂死整套而不是失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const ok = data => ({ ok: true, json: async () => ({ ok: true, data }) })
const fail = (code, message) => ({ ok: false, json: async () => ({ ok: false, error: { code, message } }) })
const securityId = 'XHKG:equity:02513'
const timeout = { timeout: 5000 }
const candle = close => ({ time: '2026-11-26', open: close, high: close, low: close, close })
const klineRoute = { id: 'xhkg-kline', capability: 'kline', market: 'XHKG', instrument: 'equity', primaryInstanceId: 'tx', fallbackInstanceIds: [] }
const snapshot = ({ epoch = 'a', seq = 1, revision = 1, routingRevision = 18, routeEpoch = 0 } = {}) => ({
  serverEpoch: epoch, snapshotSeq: seq, routingRevision, routeSelections: { 'xhkg-kline': { routeEpoch } }, quotes: {},
  control: { revision, providers: [{ id: 'tx', label: '腾讯' }], routes: [klineRoute], watchlist: { order: [securityId], items: { [securityId]: { id: securityId, code: '02513', exchange: 'XHKG', officialName: '智谱' } } }, preferences: {} },
})

function runtime(t, request) {
  let plugin
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, AbortController, URLSearchParams, crypto, setTimeout, clearTimeout, setInterval, clearInterval })
  let ready = false
  const value = plugin.__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }), subscribe: () => () => {} } },
    bus: { publish() {}, subscribe: () => () => {} },
    tools: { createSnapshotRefresh: fn => ({ refresh() { if (ready) return fn() }, dispose() {} }) },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: (url, options) => request(new URL(url, 'http://fixture'), options),
  })
  ready = true
  t.after(() => value.dispose())
  return value
}

// 主线剧情: 快照已经换代, 但服务端只回得出旧代次的数据 —— 数据仍必须画上图, 不能弹红条
test('簿记代次对不上时仍然画出服务端返回的 K 线, 不抛「来源已变化」', timeout, async t => {
  let klineCalls = 0, snapshotCalls = 0
  const value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) { snapshotCalls += 1; return ok(snapshot()) }
    klineCalls += 1
    return ok({ serverEpoch: 'a', routingRevision: 17, routeEpoch: 0, candles: [candle(1)] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  const result = await value.loadKline(securityId, '1d')
  const state = value.getSnapshot()
  assert.equal(state.kline.error, '', '簿记分歧不是用户可见错误')
  assert.equal(state.kline.loading, false)
  assert.equal(state.kline.candles[0].close, 1)
  assert.equal(result.candles[0].close, 1)
  assert.equal(snapshotCalls, 1, '同一意图只校准一次快照')
  assert.equal(klineCalls, 2, '有界重取: 每轮一次上游')
})

// 回头路: 重取拿到与快照对得上的响应时, 落地的必须是这一笔, 且只重取一次
test('校准后重取到新代次响应时, 落地新响应并只重取一次', timeout, async t => {
  let klineCalls = 0
  const value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) return ok(snapshot())
    klineCalls += 1
    return ok({ serverEpoch: 'a', routingRevision: klineCalls === 1 ? 17 : 18, routeEpoch: 0, candles: [candle(klineCalls + 1)] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  const result = await value.loadKline(securityId, '1d')
  assert.equal(klineCalls, 2)
  assert.equal(result.candles[0].close, 3, '落地的是新代次那一笔')
  assert.equal(value.getSnapshot().kline.candles[0].close, 3)
  assert.equal(value.getSnapshot().kline.error, '')
})

// 换代: 旧代次结果既不画上图, 也不把 loading 留在旧上下文; 视图据 klineContext 重取
test('快照换代后旧代次响应被丢弃, 并把上下文交给新代次', timeout, async t => {
  let klineCalls = 0, value
  value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) return ok(snapshot({ routingRevision: 19 }))
    klineCalls += 1
    // 首个请求在飞时别的页面改了配置: 快照换代, 这一轮响应随即过期
    if (klineCalls === 1) value.applySnapshot(snapshot({ routingRevision: 19 }))
    return ok({ serverEpoch: 'a', routingRevision: 18, routeEpoch: 0, candles: [candle(1)] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  assert.equal(await value.loadKline(securityId, '1d'), undefined)
  assert.equal(value.getKlineResult(securityId, '1d'), null, '旧代次数据不得落到图上')
  assert.equal(value.getSnapshot().kline?.error || '', '', '外部换代中止旧轮，不产生错误')
  // 视图按新上下文重取: 这一笔与快照一致, 必须画出来
  const landed = await value.loadKline(securityId, '1d')
  assert.equal(landed.candles.length, 1)
  assert.equal(value.getSnapshot().kline.error, '')
})

test('快照读不到时也不拿红条挡住 K 线, 数据照画', timeout, async t => {
  let klineCalls = 0
  const value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) return fail('SERVICE_UNAVAILABLE', '插件暂不可用，请稍后重试')
    klineCalls += 1
    return ok({ serverEpoch: 'a', routingRevision: 17, routeEpoch: 0, candles: [candle(5)] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  const result = await value.loadKline(securityId, '1d')
  assert.equal(klineCalls, 1, '快照不可用不代表来源变化, 不该再打上游')
  assert.equal(result.candles[0].close, 5)
  assert.equal(value.getSnapshot().kline.error, '')
  assert.equal(value.getSnapshot().kline.loading, false)
})

test('服务端选路漂移 409 时先校准快照, 再按新代次重取一次', timeout, async t => {
  let klineCalls = 0
  const value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) return ok(snapshot({ seq: 2, routeEpoch: 1 }))
    klineCalls += 1
    return klineCalls === 1
      ? fail('ROUTE_CONFLICT', 'K线来源已变化，请重新刷新')
      : ok({ serverEpoch: 'a', routingRevision: 18, routeEpoch: 1, candles: [candle(4)] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  const result = await value.loadKline(securityId, '1d')
  assert.equal(klineCalls, 2)
  assert.equal(result.candles[0].close, 4)
  assert.equal(value.getSnapshot().kline.error, '')
})