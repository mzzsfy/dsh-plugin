// 分时换代: 校准后仍对不上就不许把旧代次画上图, 但必须退出载入态并给出可读提示 + 尽快重取,
// 而不是留一个永远转的骨架(既没有错误也没有重试按钮)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const ok = data => ({ ok: true, json: async () => ({ ok: true, data }) })
const securityId = 'XHKG:equity:02513'
const trendRoute = { id: 'xhkg-trend', capability: 'trend', market: 'XHKG', instrument: 'equity', primaryInstanceId: 'tx', fallbackInstanceIds: [] }
const klineRoute = { id: 'xhkg-kline', capability: 'kline', market: 'XHKG', instrument: 'equity', primaryInstanceId: 'tx', fallbackInstanceIds: [] }
const snapshot = ({ seq = 1, routingRevision = 18, trendEpoch = 0 } = {}) => ({
  serverEpoch: 'a', snapshotSeq: seq, routingRevision, routeSelections: { 'xhkg-trend': { routeEpoch: trendEpoch }, 'xhkg-kline': { routeEpoch: 0 } }, quotes: {},
  control: { revision: 1, providers: [{ id: 'tx', label: '腾讯' }], routes: [trendRoute, klineRoute], watchlist: { order: [securityId], items: { [securityId]: { id: securityId, code: '02513', exchange: 'XHKG', officialName: '智谱' } } }, preferences: {} },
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

test('分时换代后不留转不停的骨架: 退出载入态, 给出提示, 且很快重取', { timeout: 5000 }, async t => {
  let trendCalls = 0, value
  const newer = snapshot({ seq: 2, trendEpoch: 1 })
  value = runtime(t, async url => {
    if (url.pathname.endsWith('/snapshot')) return ok(newer)
    trendCalls += 1
    // 返回的分时代次与校准前后两份快照都不匹配。
    return ok({ serverEpoch: 'a', routingRevision: 18, routeEpoch: 2, sessionDate: '2026-12-01', candles: [{ at: '2026-12-01T09:30', close: 1 }] })
  })
  value.applySnapshot(snapshot())
  value.updateView({ detailId: securityId, overlay: 'detail' })
  await value.loadTrend(securityId)
  const view = value.getTrend(securityId)
  assert.equal(view?.loading, false, '不许停在载入态')
  assert.equal(view?.candles, null, '旧代次分时不得画上图')
  assert.match(view?.error || '', /行情来源已变化/, '必须给用户可读提示')
  assert.equal(trendCalls, 1)
  // 重取窗口应当远小于常规一分钟轮询, 而不是让用户干等
  const delay = value.trendDelay(securityId)
  assert.ok(delay <= 5000, `重取窗口应≤5s, 实际 ${delay}ms`)
})