import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { snapshotFixture } from './client-snapshot-fixture.mjs'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const ok = data => ({ ok: true, json: async () => ({ ok: true, data }) })
const failure = (code, message) => ({ ok: false, json: async () => ({ ok: false, error: { code, message } }) })
const deferred = () => Promise.withResolvers()
const securityId = 'XSHG:equity:600519'
const candle = close => ({ time: '2026-11-26', open: close, high: close, low: close, close })
const route = (capability, provider = 'primary') => ({ id: `sh-${capability}`, capability, market: 'XSHG', instrument: 'equity', primaryInstanceId: provider, fallbackInstanceIds: [] })
const providers = [{ id: 'primary', label: '初始来源' }]
const snapshot = ({ epoch = 'a', seq = 1, revision = 1, routingRevision = 5, routeEpoch = 0 } = {}) => ({
  serverEpoch: epoch, snapshotSeq: seq, routingRevision, routeSelections: { 'sh-kline': { routeEpoch } }, quotes: {},
  control: { revision, providers, routes: [route('kline')], watchlist: { order: [], items: {} }, preferences: {} },
})
function runtime(t, request, timers = {}) {
  const tools = snapshotFixture()
  let plugin
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})) } } }
  vm.runInNewContext(source, { window, AbortController, URLSearchParams, crypto, setTimeout, clearTimeout, setInterval, clearInterval, ...timers })
  const value = plugin.__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'stock-assistant' }), subscribe: () => () => {} } },
    bus: { publish() {}, subscribe: () => () => {} },
    tools,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: (url, options) => request(new URL(url, 'http://fixture'), options),
  })
  tools.ready()
  t.after(() => value.dispose())
  return value
}

for (const [name, newer] of [
  ['另一页提交新 revision', snapshot({ seq: 2, revision: 2 })],
  ['宿主重启且 revision 碰巧相同', snapshot({ epoch: 'b' })],
]) {
  test(`设置草稿在${name}后保留原基线、显示冲突且禁止覆盖`, async t => {
    const writes = []
    const value = runtime(t, async (url, options) => { writes.push(JSON.parse(options.body)); return ok({ revision: 3 }) })
    value.applySnapshot(snapshot())
    const draft = { providers: [{ id: 'primary', label: '本页未保存' }], routes: [route('kline')], expectedRevision: 1, epoch: 'a' }
    value.updateView({ settingsDraft: draft })
    value.applySnapshot(newer)
    assert.equal(value.getSnapshot().view.settingsDraft.expectedRevision, 1)
    assert.equal(value.getSnapshot().view.settingsDraft.epoch, 'a')
    await assert.rejects(value.configuration({ providers: draft.providers, routes: draft.routes }), { code: 'REVISION_CONFLICT' })
    assert.match(value.getSnapshot().error, /草稿/)
    assert.equal(value.getSnapshot().view.settingsDraft.providers[0].label, '本页未保存')
    assert.equal(writes.length, 0)
    value.updateView({ settingsDraft: null })
    await value.configuration({ providers, routes: [route('kline')] })
    assert.equal(writes[0].expectedRevision, newer.control.revision)
    assert.equal(writes[0].expectedServerEpoch, newer.serverEpoch)
  })
}

test('前置配置保存期间宿主重启，不向新宿主写凭据', async t => {
  const response = deferred(), calls = []
  const value = runtime(t, async url => {
    calls.push(url.pathname.split('/').at(-1))
    return url.pathname.endsWith('/configuration') ? response.promise : ok(snapshot({ epoch: 'b' }))
  })
  value.applySnapshot(snapshot())
  const draft = { providers: [{ id: 'primary', credentialRef: 'FIXTURE_REF' }], routes: [route('kline')], expectedRevision: 1, epoch: 'a' }
  value.updateView({ settingsDraft: draft })
  const flight = value.saveCredential({ ref: 'FIXTURE_REF', value: 'fixture-value', providers: draft.providers, routes: draft.routes })
  value.applySnapshot(snapshot({ epoch: 'b' }))
  response.resolve(ok({ revision: 2 }))
  await assert.rejects(flight, { code: 'REVISION_CONFLICT' })
  assert.deepEqual(calls, ['configuration'])
  assert.equal(value.getSnapshot().view.settingsDraft.epoch, 'a')
})

test('推荐检查允许宿主使用 120 秒预算，额外保留响应余量', async t => {
  const timers = new Map()
  let now = 0
  const response = deferred()
  let signal
  const value = runtime(t, (url, options) => {
    signal = options.signal
    signal.addEventListener('abort', () => response.reject(signal.reason), { once: true })
    return response.promise
  }, { setTimeout: (callback, ms) => { const key = Symbol(); timers.set(key, { callback, at: now + ms }); return key }, clearTimeout: key => timers.delete(key) })
  const pending = value.check({})
  void pending.catch(() => {})
  now += 120 * 1000
  for (const timer of timers.values()) if (timer.at <= now) timer.callback()
  assert.equal(signal.aborted, false, '宿主跑满 120 秒仍能回包')
  response.resolve(ok({ checks: [] }))
  await pending
})

test('应用推荐配置只写配置，不探针也不剪枝', async t => {
  const calls = []
  const routes = [route('quotes', 'broken'), route('kline'), route('catalog'), route('trend')]
  const value = runtime(t, async (url, options) => {
    calls.push({ path: url.pathname, body: options?.body ? JSON.parse(options.body) : null })
    if (url.pathname.endsWith('/configuration')) return ok({ revision: 2, serverEpoch: 'a' })
    return ok(snapshot({ seq: 2 }))
  })
  value.applySnapshot({ ...snapshot(), suggested: { providers: [...providers, { id: 'broken' }], routes } })
  value.updateView({ view: 'list', overlay: 'settings' })
  await value.applyRecommended()
  assert.equal(calls.filter(call => call.path.endsWith('/provider-check')).length, 0, '应用不做探针')
  assert.equal(value.getSnapshot().view.overlay, null, '应用后关闭设置页，提示才看得见')
  const write = calls.find(call => call.path.endsWith('/configuration'))
  assert.deepEqual(write.body.routes.map(r => r.capability), ['quotes', 'kline', 'catalog', 'trend'], '推荐矩阵原样写入')
  assert.equal(write.body.routes[0].primaryInstanceId, 'broken', '探针未跑，失败来源不会被剪掉')
  const notice = value.getSnapshot().view.notice
  assert.match(notice, /已应用推荐配置/)
  assert.match(notice, /检查推荐配置/, '应用后指向独立的检查入口')
  assert.doesNotMatch(notice, /项.*(失败|未测)/, '应用不再把探针计数写进提示')
  assert.equal(value.getSnapshot().view.recommendedCheck, null, '应用清掉旧的检查结果')
})

test('检查推荐配置逐能力探针并保留失败明细，不含分时遗漏', async t => {
  const calls = []
  const routes = [route('quotes', 'broken'), route('kline'), route('catalog'), route('trend')]
  const value = runtime(t, async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ path: url.pathname, body })
    const checks = body.capabilities.flatMap(capability => body.routes.filter(r => r.capability === capability).flatMap(r => [{
      providerInstanceId: r.primaryInstanceId, capability, market: r.market, ms: 7,
      status: capability === 'catalog' ? 'denied' : 'ready',
      ...(capability === 'catalog' ? { error: { code: 'NETWORK', message: '与行情来源的连接已断开' } } : {}),
    }]))
    return ok({ checks })
  })
  value.applySnapshot({ ...snapshot(), suggested: { providers: [...providers, { id: 'broken' }], routes } })
  await value.checkRecommended()
  assert.ok(calls.every(call => call.path.endsWith('/provider-check')), '检查只读，不写配置')
  assert.deepEqual(calls.map(call => call.body.capabilities.join(',')), ['quotes', 'kline', 'trend', 'catalog'], '一次请求只探一个能力，分时在目录前')
  const probed = calls.flatMap(call => call.body.capabilities)
  for (const capability of ['quotes', 'kline', 'catalog', 'trend']) assert.ok(probed.includes(capability), `${capability} 必须被探测`)
  const result = value.getSnapshot().view.recommendedCheck
  assert.equal(result.total, 4)
  assert.equal(result.ready, 3)
  const catalog = result.groups.find(group => group.capability === 'catalog')
  assert.equal(catalog.denied, 1)
  assert.equal(catalog.failures.map(failure => `${failure.market}:${failure.error.code}`).join('|'), 'XSHG:NETWORK')
  assert.equal(result.groups.find(group => group.capability === 'trend').ready, 1, '分时没有单独的结果组')
  assert.equal(value.getSnapshot().data.control.revision, 1, '检查不动配置版本')
})

test('推荐配置缺失时应用与检查都报错且不发请求', async t => {
  const calls = []
  const value = runtime(t, async url => { calls.push(url.pathname); return ok({}) })
  value.applySnapshot(snapshot())
  await value.applyRecommended()
  assert.equal(value.getSnapshot().error, '推荐配置不可用')
  await value.checkRecommended()
  assert.equal(value.getSnapshot().error, '推荐配置不可用')
  assert.equal(calls.length, 0)
})

test('检查中途失败保留已完成的能力结果，并清掉进度', async t => {
  const routes = [route('quotes'), route('kline')]
  let index = 0
  const value = runtime(t, async (url, options) => {
    const body = JSON.parse(options.body)
    index += 1
    if (index === 2) throw new Error('网络中断')
    return ok({ checks: body.capabilities.map(capability => ({ providerInstanceId: body.routes.find(r => r.capability === capability).primaryInstanceId, capability, market: 'XSHG', ms: 3, status: 'ready' })) })
  })
  value.applySnapshot({ ...snapshot(), suggested: { providers, routes } })
  await assert.rejects(() => value.checkRecommended(), /连接股票工具失败/)
  const result = value.getSnapshot().view.recommendedCheck
  assert.equal(result.total, 1, '失败前已完成的能力留在面板里')
  assert.equal(result.groups.map(group => group.capability).join('|'), 'quotes')
  assert.ok(value.getSnapshot().error.length > 0, '错误进横幅')
  assert.equal(value.getSnapshot().view.checkProgress ?? null, null)
  assert.equal(value.getSnapshot().busy.checkRecommended, false, '失败也清 busy')
})

for (const [label, newer] of [
  ['路由修订', snapshot({ seq: 2, routingRevision: 6 })],
  ['K线有效来源代次', snapshot({ seq: 2, routeEpoch: 1 })],
  ['宿主 epoch', snapshot({ epoch: 'b' })],
]) {
  test(`日周月缓存随${label}失效`, async t => {
    let current = snapshot(), requests = 0
    const value = runtime(t, async () => ok({ candles: [candle(++requests)], serverEpoch: current.serverEpoch, routingRevision: current.routingRevision, routeEpoch: current.routeSelections['sh-kline'].routeEpoch }))
    value.applySnapshot(current)
    await value.loadKline(securityId, '1w')
    assert.equal(value.getKlineResult(securityId, '1w').candles[0].close, 1)
    value.applySnapshot(current = newer)
    assert.equal(value.getKlineResult(securityId, '1w'), null)
    await value.loadKline(securityId, '1w')
    assert.equal(value.getKlineResult(securityId, '1w').candles[0].close, 2)
    assert.equal(requests, 2)
  })
}

test('代次切换立即作废在途 K 线，旧结果迟到不入缓存', async t => {
  const started = deferred(), finish = deferred()
  const value = runtime(t, () => { started.resolve(); return finish.promise })
  value.applySnapshot(snapshot())
  const flight = value.loadKline(securityId, '1mo')
  await started.promise
  value.applySnapshot(snapshot({ seq: 2, routeEpoch: 1 }))
  finish.resolve(ok({ candles: [candle(1)], serverEpoch: 'a', routingRevision: 5, routeEpoch: 0 }))
  await flight
  assert.equal(value.getKlineResult(securityId, '1mo'), null)
})

test('同轮 K 线切到备用源，先校准快照再接受新 routeEpoch', async t => {
  const requests = []
  const value = runtime(t, async url => {
    requests.push(url.pathname.split('/').at(-1))
    return url.pathname.endsWith('/snapshot') ? ok(snapshot({ seq: 2, routeEpoch: 1 })) : ok({ candles: [candle(3)], serverEpoch: 'a', routingRevision: 5, routeEpoch: 1 })
  })
  value.applySnapshot(snapshot())
  await value.loadKline(securityId, '1d')
  assert.deepEqual(requests, ['kline', 'snapshot'])
  assert.equal(value.getKlineResult(securityId, '1d').candles[0].close, 3)
})

for (const status of ['syncing', 'failure']) {
  test(`浏览市场切换后 ${status} 不展示旧市场指数，独立概览不被快照覆盖`, async t => {
    const next = deferred()
    const value = runtime(t, async url => url.searchParams.get('market') === 'XSHG'
      ? ok({ items: [], total: 0, overview: { name: '上证指数' }, routingRevision: 5 }) : next.promise)
    value.applySnapshot(snapshot())
    value.updateView({ view: 'browse' })
    await value.loadBrowse('XSHG', 0)
    value.applySnapshot(snapshot({ seq: 2 }))
    assert.equal(value.getSnapshot().view.browseOverview?.data?.name, '上证指数')
    assert.equal(value.getSnapshot().data.browseOverview, undefined)
    const pending = value.loadBrowse('XSHE', 0)
    void pending.catch(() => {})
    assert.equal(value.getSnapshot().view.browseMarket, 'XSHE')
    assert.equal(value.getSnapshot().view.browseOverview, null)
    next.resolve(status === 'syncing' ? ok({ syncing: true, syncError: { message: '稍后重试' } }) : failure('NETWORK', '目录请求失败'))
    if (status === 'failure') await assert.rejects(pending, /目录请求失败/)
    else await pending
    assert.equal(value.getSnapshot().view.browseMarket, 'XSHE')
    assert.equal(value.getSnapshot().view.browseOverview, null)
  })
}

test('浏览路由换代立刻清旧目录并补拉，迟到旧响应不能覆盖新目录', async t => {
  const old = deferred(), started = deferred(), next = deferred(), requests = []
  const value = runtime(t, async url => {
    requests.push(url.searchParams.get('market'))
    if (requests.length === 1) return ok({ items: [{ id: 'old' }], total: 1, overview: { name: '旧指数' }, routingRevision: 5 })
    if (requests.length === 2) { started.resolve(); return old.promise }
    return next.promise
  })
  value.applySnapshot(snapshot())
  value.updateView({ view: 'browse' })
  await value.loadBrowse('XSHG', 0)
  const flight = value.loadBrowse('XSHG', 0)
  await started.promise
  value.applySnapshot(snapshot({ seq: 2, routingRevision: 6 }))
  assert.equal(value.getSnapshot().view.browseRows, null)
  await Promise.resolve()
  assert.deepEqual(requests, ['XSHG', 'XSHG', 'XSHG'])
  next.resolve(ok({ items: [{ id: 'new' }], total: 1, overview: { name: '新指数' }, routingRevision: 6 }))
  await new Promise(resolve => setImmediate(resolve))
  old.resolve(ok({ items: [{ id: 'late-old' }], total: 1, routingRevision: 5 }))
  await flight
  assert.equal(value.getSnapshot().view.browseRows[0].id, 'new')
  assert.equal(value.getSnapshot().view.browseOverview.data.name, '新指数')
  value.applySnapshot(snapshot({ seq: 3, routingRevision: 7 }))
  assert.equal(value.getSnapshot().view.browseRows, null, '已渲染的旧目录也须立即清空')
  assert.equal(value.getSnapshot().view.browseOverview, null)
})

test('非自选从 A 切到 B 时 B 立刻刷新，A 的迟到失败不污染 B', async t => {
  const quotes = { A: deferred(), B: deferred() }, requests = []
  const value = runtime(t, async (url, options) => {
    const id = JSON.parse(options.body).securities[0].id
    requests.push(id)
    return quotes[id].promise
  })
  const entry = { health: 'ok', quote: { last: '12.30' } }
  value.applySnapshot(snapshot())
  value.updateView({ detailId: 'A', overlay: 'detail' })
  const a = value.refresh([{ id: 'A' }]).catch(() => {})
  value.updateView({ detailId: 'B', overlay: 'detail' })
  const b = value.refresh([{ id: 'B' }])
  assert.deepEqual(requests, ['A', 'B'])
  quotes.B.resolve(ok({ ...snapshot({ seq: 2 }), quotes: { B: entry } }))
  await b
  quotes.A.resolve(failure('NETWORK', 'A 的报价请求失败'))
  await a
  assert.equal(value.getSnapshot().peekQuotes.B?.quote.last, '12.30')
  assert.equal(value.getSnapshot().data.quotes.B, undefined, '非自选详情的报价只属于详情视图')
  assert.equal(value.getSnapshot().error, '')
})
