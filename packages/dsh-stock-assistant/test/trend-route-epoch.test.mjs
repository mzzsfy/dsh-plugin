// 默认路由只按能力与市场分派,不带 instrument;分时路由换代后必须仍能匹配到默认路由。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const id = 'XHKG:equity:02513'
const ok = data => ({ ok: true, json: async () => ({ ok: true, data }) })
const route = { id: 'xhkg-trend', capability: 'trend', market: 'XHKG', primaryInstanceId: 'em-default', fallbackInstanceIds: [] }
const snapshot = routeEpoch => ({
  serverEpoch: 'a', snapshotSeq: 1, routingRevision: 18,
  control: {
    revision: 1, routes: [route], routeSelections: {},
    watchlist: { order: [id], items: { [id]: { id, code: '02513', exchange: 'XHKG', officialName: '智谱' } } },
  },
  routeSelections: { 'xhkg-trend': { routeEpoch } },
})

test('默认路由无 instrument:分时 routeEpoch>0 仍按当前代次取数,不报来源变化', async t => {
  let plugin
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, AbortController, URLSearchParams, crypto, setTimeout, clearTimeout, setInterval, clearInterval })
  const requests = []
  const runtime = plugin.__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }), subscribe: () => () => {} } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    bus: { publish() {}, subscribe: () => () => {} },
    tools: { createSnapshotRefresh: fn => ({ refresh() { fn() }, dispose() {} }) },
    fetch: async url => {
      const parsed = new URL(url, 'http://fixture')
      requests.push(parsed.pathname)
      if (parsed.pathname.endsWith('/snapshot')) return ok(snapshot(1))
      return ok({ serverEpoch: 'a', routingRevision: 18, routeEpoch: 1, sessionDate: '2026-11-26',
        candles: [{ at: Date.parse('2026-11-26T01:30:00Z') / 1000, open: 10, high: 10, low: 10, close: 10, volume: 1 }] })
    },
  })
  t.after(() => runtime.dispose())
  runtime.applySnapshot(snapshot(1))
  const snapshotsBefore = requests.filter(url => url.endsWith('/snapshot')).length
  const result = await runtime.loadTrend(id, undefined, true)
  assert.equal(result.error, '', '不能报行情来源已变化')
  assert.equal(result.candles[0].close, 10)
  assert.equal(requests.filter(url => url.endsWith('/snapshot')).length, snapshotsBefore, '代次一致不应触发快照校准')
})
