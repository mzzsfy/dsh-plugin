import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { openState } from '../src/state.mjs'
import { initialControl, DEFAULT_JUMP_SENSITIVITY } from '../src/schemas.mjs'
import { memoryStorage, operation, syncCatalog, waitForCatalog } from './helpers.mjs'
import { provider, route } from './helpers.mjs'
import { makeSecurity, StockError } from '../src/market-model.mjs'
const security = makeSecurity('XSHG', '600519', '贵州茅台')
const fake = { descriptor: { adapterId: 'fake', capabilities: ['quotes', 'catalog', 'calendar'], markets: ['XSHG', 'XSHE'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe(request) { return { status: 'ready', capability: request.capability } }, async catalog() { return { items: [security], complete: true } }, async calendar() { return { items: [] } }, async quotes() { return { items: [{ securityId: security.id, providerInstanceId: 'ts-one', last: '10.00', previousClose: '8.00', receivedAt: 100, quoteAt: null, delayKind: 'unknown' }] } } }
test('P04/P13 配置检查摘要匹配后落独立域，目录源可供标准自选查价', async () => {
  let now = 1000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: { DSH_STOCK_TUSHARE_TOKEN: 'fake' }, now: () => now })
  const config = { providers: [provider('ts-one', 'fake')], routes: [route(), route('ts-one', 'XSHG', 'catalog')] }
  const checked = await app.providerCheck({ ...config, capabilities: ['quotes'] })
  assert.equal(checked.checks[0].status, 'ready')
  now += 1000
  const checkedCatalog = await app.providerCheck({ ...config, capabilities: ['catalog'] })
  await app.configuration({ ...operation(), payload: config, checkIds: [checked.checkId, checkedCatalog.checkId] })
  assert.equal(app.snapshot().control.routingRevision, 1)
  assert.equal(JSON.stringify(app.snapshot()).includes('"fake"'), true)
  assert.equal(JSON.stringify(app.snapshot()).includes('"token"'), false)
  // 增量合同: 清空路由无验证目标, 保存直通(删路由永远无害)
  const emptied = await app.configuration({ ...operation(2, 1), payload: { ...config, routes: [] }, checkIds: [checked.checkId] })
  assert.equal(emptied.routes, undefined)
  assert.equal(app.snapshot().control.routes.length, 0)
  // 恢复路由(重新检查后保存, 覆盖 replay 分支前置态)
  const rechecked = await app.providerCheck({ ...config, capabilities: ['quotes', 'catalog'] })
  void rechecked
  const restored = { ...config, providers: [{ ...config.providers[0] }] }
  now += 1000
  const recheckQuotes = await app.providerCheck({ ...restored, capabilities: ['quotes'] })
  now += 1000
  const recheckCatalog = await app.providerCheck({ ...restored, capabilities: ['catalog'] })
  await app.configuration({ ...operation(7, 2), payload: restored, checkIds: [recheckQuotes.checkId, recheckCatalog.checkId] })
  assert.equal(app.snapshot().control.routes.length, 2)
  now += 6 * 60 * 1000
  const replay = await app.configuration({ ...operation(), payload: restored, checkIds: [] })
  assert.ok(replay.revision >= 1)
  await app.close()
})

test('snapshot 下发实例可观测面: 凭据/代理/端点覆盖/最近请求', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), env: {}, now: () => 1000 })
  const snap = app.snapshot()
  const status = snap.providerStatus.find(s => s.id === 'em-default')
  assert.equal(status.credentialPresent, true)
  assert.equal('proxy' in status, true, '下发是否配置代理')
  assert.equal('endpointsCovered' in status, true, '下发端点覆盖 key 数')
  assert.deepEqual(status.recentRequests, [], '最近请求初始为空')
  const em = snap.adapters.find(a => a.adapterId === 'eastmoney')
  assert.ok(em.endpointKeys?.length >= 5, '适配器下发端点键(供反代 UI)')
  assert.equal(em.endpointKeys[0].label.length > 0, true, '端点键带中文标签')
  await app.close()
})


test('保存不做探针闸门: 未验证的目标照样能存, 校验只针对配置自身', async () => {
  let now = 1000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: { DSH_STOCK_TUSHARE_TOKEN: 'fake' }, now: () => now })
  const generous = { ...provider('ts-one', 'fake'), budget: { ...provider('ts-one', 'fake').budget, requestsPerMinute: 10000, capabilityLimits: { quotes: 10000, catalog: 10000, calendar: 10000 } } }
  const config = { providers: [generous], routes: [route(), route('ts-one', 'XSHG', 'catalog')] }
  // 一次探针都没跑, 直接保存
  await app.configuration({ ...operation(), payload: config })
  assert.equal(app.snapshot().control.routes.length, 2)
  // 从没验证过的全新目标同样能存
  const stranger = { providers: [{ ...provider('ts-two', 'fake') }], routes: [route('ts-two', 'XSHG', 'quotes')] }
  await app.configuration({ ...operation(3, 1), payload: stranger })
  assert.equal(app.snapshot().control.routes[0].primaryInstanceId, 'ts-two')
  // 但配置自身的非法仍要拒绝: 路由指向不存在的实例
  await assert.rejects(app.configuration({ ...operation(5, 2), payload: { providers: [], routes: [route('ghost', 'XSHG', 'quotes')] } }), e => e.code === 'INVALID_ROUTE')
  await app.close()
})

test('F02 进入面板时缓存新鲜则跳过重复拉取, 过期才刷新', async () => {
  let clock = Date.parse('2026-11-25T02:00:00Z'), quoteCalls = 0
  const adapter = { descriptor: { adapterId: 'fake', capabilities: ['quotes', 'catalog', 'calendar'], markets: ['XSHG', 'XSHE'], instruments: ['equity'], maxQuoteBatch: 20 },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog() { return { items: [security], complete: true } },
    async calendar() { return { items: [] } },
    async quotes() { quoteCalls += 1; return { items: [{ securityId: security.id, providerInstanceId: 'ts-one', last: '10.00', previousClose: '8.00', receivedAt: clock, quoteAt: null, delayKind: 'realtime' }] } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [adapter], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => clock })
  const config = { providers: [provider('ts-one', 'fake')], routes: [route(), route('ts-one', 'XSHG', 'catalog')] }
  const checked = await app.providerCheck({ ...config, capabilities: ['quotes'] })
  // 同组探针需间隔一拍: 冻结时钟下同毫秒双探针会撞 RATE_LIMIT
  clock += 1000
  const checkedCatalog = await app.providerCheck({ ...config, capabilities: ['catalog'] })
  await app.configuration({ ...operation(), payload: config, checkIds: [checked.checkId, checkedCatalog.checkId] })
  clock += 1000
  await syncCatalog(app, 'XSHG')
  await app.watchlist({ ...operation(2, app.snapshot().control.revision), action: 'add', payload: { securityId: security.id } })
  const pageId = '00000000-0000-4000-8000-0000000000aa'
  // 每次进入前推进一拍: 组内节拍等待基于冻结时钟, 不推进会真实等待 1 秒
  // 谓词等待: 固定 sleep 在慢机器上会抢跑, 在快机器上白等
  const open = async (generation, expected) => { clock += 1000; app.demand({ pageId, generation, active: true }); await waitFor(() => quoteCalls >= expected, `第 ${generation} 代需求应拉到 ${expected} 次报价`) }
  await open(1, 1)
  assert.equal(quoteCalls, 1, '首次进入拉取一次')
  app.demand({ pageId, generation: 2, active: false })
  await open(3, 1)
  assert.equal(quoteCalls, 1, '缓存新鲜时再次进入不再拉取')
  clock += 20_000
  app.demand({ pageId, generation: 4, active: false })
  await open(5, 2)
  assert.equal(quoteCalls, 2, '缓存过期后进入重新拉取')
  await app.close()
})

// 初始化后半段(适配器合同、执行器、目录)失败时也必须关掉数据域:
// 否则占位留在宿主里, 热重载只会一路 already-open, 只能重启宿主
test('初始化失败后数据域已关闭, 可以重新打开', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-init-fail-'))
  const backend = new JsonStorageBackend(dir)
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'isolated' })
  try {
    await assert.rejects(createApplication({ storageDomain: facility, providers: [{}], publish() {}, timers: globalThis }), error => error.code === 'INVALID_ADAPTER')
    const state = await openState(facility)
    assert.deepEqual(state.get().watchlist.order, [], '域已释放, 能重新打开')
    await state.close()
  } finally {
    await backend.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// 偏好按字段合并: 悬浮盯盘间隔与列表间隔互不影响, 非法值不落盘
test('显示偏好按字段合并, 悬浮盯盘间隔独立于列表', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), env: {}, now: () => 1000 })
  await app.preferences({ ...operation(1, 0), payload: { floatRefreshSeconds: 3 } })
  assert.equal(app.snapshot().control.preferences.floatRefreshSeconds, 3)
  assert.equal(app.snapshot().control.preferences.refreshSeconds, 15, '只改悬浮间隔不动列表间隔')
  await app.preferences({ ...operation(2, 1), payload: { refreshSeconds: 60 } })
  assert.equal(app.snapshot().control.preferences.refreshSeconds, 60)
  assert.equal(app.snapshot().control.preferences.floatRefreshSeconds, 3, '只改列表间隔不动悬浮间隔')
  await assert.rejects(app.preferences({ ...operation(3, 2), payload: { floatRefreshSeconds: 7 } }), e => e.code === 'INVALID_PREFERENCES')
  assert.equal(app.snapshot().control.preferences.floatRefreshSeconds, 3, '非法值不写入')
  await app.close()
})

// K10: 回主源前必须验"这条路由自己的能力" —— 用 quotes 探针验 K 线路由既验错对象,
// 也会在来源没有报价能力时误判。探针请求必须带 route.capability。
test('K10 回主源探针按路由自身能力执行', async () => {
  const probes = []
  const klineAdapter = { descriptor: { adapterId: 'fake-k', capabilities: ['kline'], markets: ['XSHG'], instruments: ['equity'] }, async probe(request) { probes.push(request.capability); return { status: 'ready', capability: request.capability } }, async kline() { return { candles: [] } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [klineAdapter], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => 1000 })
  const config = { providers: [provider('k1', 'fake-k')], routes: [route('k1', 'XSHG', 'kline')] }
  await app.configuration({ ...operation(), payload: config })
  const result = await app.routeSelection({ routeId: 'xshg-kline', target: 'primary', expectedRoutingRevision: app.snapshot().control.routingRevision, expectedRouteEpoch: 0 })
  assert.deepEqual(probes, ['kline'], '探针按 route.capability, 不是恒 quotes')
  assert.equal(result.routeSelections['xshg-kline'].routeEpoch, 1, '检查通过后切回并推进代次')
  await app.close()
})

// K11: 概览的时段判定与采集同源(catalog.marketState), 不用来源报价里的 sessionState 猜 ——
// 来源不带该字段时旧实现恒按"非交易", 交易时段的 2 小时旧报价会被报成"休市/收盘"。
test('K11 概览时段判定与采集同源: 盘中旧报价 delayed, 收盘后 closed', async () => {
  let clock = Date.parse('2026-11-09T02:00:00Z') // 沪深 10:00, 交易中
  const adapter = {
    descriptor: { adapterId: 'fake-q', capabilities: ['quotes', 'catalog'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog() { return { items: [security], complete: true } },
    async quotes() { return { items: [{ securityId: 'XSHG:index:000001', last: '3900.25', previousClose: '3800.00', quoteAt: '2026-11-08T23:30:00Z', receivedAt: clock, providerInstanceId: 'q1', delayKind: 'unknown', delaySeconds: null }] } },
  }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [adapter], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => clock })
  await app.configuration({ ...operation(), payload: { providers: [provider('q1', 'fake-q')], routes: [route('q1', 'XSHG', 'quotes'), route('q1', 'XSHG', 'catalog')] } })
  await syncCatalog(app, 'XSHG')
  clock += 1000
  const trading = await app.browse({ market: 'XSHG', offset: 0, limit: 50 })
  assert.equal(trading.overview.sessionState, 'trading', '概览时段来自市场时段判定')
  assert.equal(trading.overview.delayKind, 'delayed', '盘中旧报价是延迟, 不是休市')
  assert.ok(trading.overview.delaySeconds > 90)
  clock = Date.parse('2026-11-09T13:00:00Z') // 沪深 21:00, 休市
  const closed = await app.browse({ market: 'XSHG', offset: 0, limit: 50 })
  assert.equal(closed.overview.sessionState, 'closed')
  assert.equal(closed.overview.delayKind, 'closed', '休市按收盘时间点报, 不再算延迟')
  assert.equal(closed.overview.delaySeconds, null)
  await app.close()
})

// K2/K3: 存量明文经真实数据域打开后, 快照回显与持久化都不再含账号密码
test('K2 存量代理/端点明文不进快照, 打开后持久化也已清洗', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-legacy-secret-')), backend = new JsonStorageBackend(dir)
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'isolated' })
  try {
    const base = initialControl()
    const userinfo = (host, path = '') => `https://${['legacy-user', 'legacy-secret'].join(':')}@${host}${path}`
    const legacyRoot = {
      ...base,
      providers: base.providers.map((p, index) => index === 0 ? { ...p, proxy: userinfo('proxy.example.com:8443'), endpoints: { kline: userinfo('mirror.example.com', '/kline') } } : p),
      operations: [{ id: crypto.randomUUID(), hash: 'h', at: 1, result: { revision: 1 }, action: 'configuration', payload: { providers: [{ ...base.providers[0], proxy: userinfo('payload.example.com:8443') }] } }],
    }
    await writeFile(join(dir, 'stock_assistant.json'), JSON.stringify({ unit: { name: 'stock_assistant', version: 1 }, global: null, tables: { control: { root: legacyRoot }, cache: {} } }))
    const app = await createApplication({ storageDomain: facility, env: {}, now: () => 1000 })
    const text = JSON.stringify(app.snapshot())
    assert.equal(text.includes('legacy-user'), false, '快照不得含账号')
    assert.equal(text.includes('legacy-secret'), false, '快照不得含密码')
    assert.equal(JSON.parse(text).control.providers[0].endpoints.kline, 'https://mirror.example.com/kline')
    await app.close()
  } finally {
    await backend.close()
    await rm(dir, { recursive: true, force: true })
  }
})

const waitFor = async (predicate, message) => {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.fail(message)
}

// S3: 刷新全失败时 collector 里保留带 lastError 的 peek 条目, 错误快照必须把它带给详情
test('S3 刷新全失败时错误快照保留 peek 的 lastError 条目', async () => {
  const down = {
    descriptor: { adapterId: 'down', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async quotes() { throw new StockError('NETWORK', '网络请求失败', 502) },
  }
  const peer = { id: 'XSHG:equity:600521', exchange: 'XSHG', code: '600521' }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [down], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => 1000 })
  await app.configuration({ ...operation(), payload: { providers: [provider('down-one', 'down')], routes: [route('down-one', 'XSHG', 'quotes')] } })
  const error = await app.refresh({ securities: [peer] }).catch(e => e)
  assert.equal(error.code, 'NETWORK')
  assert.equal(error.snapshot.quotes[peer.id]?.lastError?.code, 'NETWORK', '错误快照要带失败原因, 否则详情只剩等待')
  assert.equal(error.snapshot.quotes[peer.id]?.health, 'error')
  assert.equal(app.snapshot().quotes[peer.id], undefined, 'peek 条目不得进入常驻快照')
  await app.close()
})

test('S5 浏览一个市场只同步该市场，闲置和心跳不预热其他目录', async t => {
  let now = 1_000_000
  const calls = []
  const adapter = {
    descriptor: { adapterId: 'cat', capabilities: ['catalog'], markets: ['XSHG', 'XSHE'], instruments: ['equity'] },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog({ market }) { calls.push(market); return { items: [], complete: true } },
  }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [adapter], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => now })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: { providers: [provider('cat-one', 'cat')], routes: ['XSHG', 'XSHE'].map(market => route('cat-one', market, 'catalog')) } })
  const pageId = crypto.randomUUID()
  app.demand({ pageId, generation: 1, active: true })
  app.demand({ pageId, generation: 2, active: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [])
  await app.browse({ market: 'XSHE', offset: 0, limit: 50 })
  await waitForCatalog(app, 'XSHE', state => state.complete)
  now += 61 * 1000
  app.demand({ pageId, generation: 3, active: true })
  app.demand({ pageId, generation: 4, active: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['XSHE'])
})

// S7: securities 形状由 zod 校验, null 元素与坏市场枚举必须是 400 而不是 500
test('S7 刷新证券参数非法时返回 400 INVALID_REFRESH', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => 1000 })
  const bad = async securities => {
    const error = await app.refresh({ securities }).catch(e => e)
    assert.equal(error.code, 'INVALID_REFRESH')
    assert.equal(error.status, 400)
    return error
  }
  await bad([null])
  await bad([{ id: 'XSHG:equity:600519', exchange: 'NOPE', code: '600519' }])
  await bad([{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '000001' }])
  await bad('XSHG:equity:600519')
  await app.close()
})

// S8: 手动同步只提交该市场真实配置的能力, 没有日历路由时不能必然回一条 NO_ROUTE
test('S8 手动同步按该市场实际能力过滤', async () => {
  const adapter = {
    descriptor: { adapterId: 'cat-quote', capabilities: ['catalog', 'quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog() { return { items: [makeSecurity('XSHG', '600001', '甲')], complete: true } },
    async quotes() { return { items: [] } },
  }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [adapter], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => 1000 })
  await app.configuration({ ...operation(), payload: { providers: [provider('one', 'cat-quote')], routes: [route('one', 'XSHG', 'catalog')] } })
  const results = await app.sync({ market: 'XSHG', expectedRoutingRevision: app.snapshot().control.routingRevision })
  assert.deepEqual([...results.map(r => r.capability)], ['catalog'], '没有日历路由就只同步目录, 不产生假失败')
  assert.equal(results[0].ok, true)
  const revision = app.snapshot().control.routingRevision
  await app.configuration({ ...operation(2, revision), payload: { providers: [provider('one', 'cat-quote')], routes: [route('one', 'XSHG', 'quotes')] } })
  const error = await app.sync({ market: 'XSHG', expectedRoutingRevision: app.snapshot().control.routingRevision }).catch(e => e)
  assert.equal(error.code, 'NO_ROUTE', '没有目录/日历能力时明确报错而不是静默成功')
  assert.equal(error.status, 422)
  await app.close()
})

// S9: 自动故障切换只换来源, 不能重置 collector 让在飞刷新变成假 ROUTE_CONFLICT
test('S9 自动故障切换后当前刷新以真实网络错误结束', async () => {
  const down = adapterId => ({
    descriptor: { adapterId, capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async quotes() { throw new StockError('NETWORK', '网络请求失败', 502) },
  })
  let now = 1_000_000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [down('f-a'), down('f-b')], env: { DSH_STOCK_TUSHARE_TOKEN: 'x' }, now: () => now })
  const primary = provider('p1', 'f-a'), fallback = provider('p2', 'f-b')
  const failoverRoute = { ...route('p1', 'XSHG', 'quotes'), fallbackInstanceIds: ['p2'], failoverMode: 'network' }
  await app.configuration({ ...operation(), payload: { providers: [primary, fallback], routes: [failoverRoute] } })
  const errors = []
  for (let i = 0; i < 3; i++) {
    // 退避按 15s/30s 指数增长(带抖动), 每轮间隔 60 秒才能都打到真实网络
    now += 60 * 1000
    errors.push(await app.refresh({ securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] }).catch(e => e))
  }
  assert.equal(errors[2].code, 'NETWORK', '第三轮应报真实网络错误, 不能是切换导致的 ROUTE_CONFLICT')
  assert.equal(app.snapshot().routeSelections['xshg-quotes'].providerInstanceId, 'p2', '连续网络失败后切换到备源')
  now += 1000
  const afterSwitch = await app.refresh({ securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] }).catch(e => e)
  assert.equal(afterSwitch.code, 'NETWORK', '切换后立即刷新备源, 不能被主源退避误伤成 RATE_LIMIT')
  await app.close()
})
// 目录是重接口: 手动连点两次就是成倍的页突发, 30 秒内必须拒绝并告知还要等多久
test('S8b 手动目录同步 30 秒内重复触发被冷却拦下', async () => {
  const adapter = {
    descriptor: { adapterId: 'cat-quote', capabilities: ['catalog'], markets: ['XSHG'], instruments: ['equity'], credential: 'none' },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog() { return { items: [makeSecurity('XSHG', '600001', '甲')], complete: true } },
  }
  let clock = 1000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [adapter], now: () => clock })
  await app.configuration({ ...operation(), payload: { providers: [{ ...provider('one', 'cat-quote'), credentialRef: null }], routes: [route('one', 'XSHG', 'catalog')] } })
  const revision = () => app.snapshot().control.routingRevision
  await syncCatalog(app, 'XSHG')
  const [blocked] = await app.sync({ market: 'XSHG', expectedRoutingRevision: revision() })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'COOLDOWN')
  assert.equal(blocked.error.retryAfterMs, 30_000, '冷却剩余时间要能被页面显示')
  clock += 30_000
  const again = await app.sync({ market: 'XSHG', expectedRoutingRevision: revision() })
  assert.equal(again[0].ok, true, '冷却结束后可以再同步')
  await app.close()
})
test('S5b 浏览目录连续失败按指数退避，退避窗口内不再回源', async t => {
  let now = 1_000_000, calls = 0
  const down = {
    descriptor: { adapterId: 'cat-down', capabilities: ['catalog'], markets: ['XSHG'], instruments: ['equity'], credential: 'none' },
    async probe(request) { return { status: 'ready', capability: request.capability } },
    async catalog() { calls += 1; throw new StockError('NETWORK', '来源断开了连接', 502) },
  }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [down], now: () => now })
  await app.configuration({ ...operation(), payload: { providers: [{ ...provider('down-one', 'cat-down'), credentialRef: null }], routes: [route('down-one', 'XSHG', 'catalog')] } })
  t.after(() => app.close())
  const browse = () => app.browse({ market: 'XSHG', offset: 0, limit: 50 })
  const attempt = async (elapsed, expected) => {
    now += elapsed
    await browse()
    await waitFor(() => calls === expected, `预期 ${expected} 次回源`)
    await waitForCatalog(app, 'XSHG', state => !state.syncing && state.syncError?.code === 'NETWORK')
  }
  await attempt(0, 1)
  await attempt(30_000, 2)
  await attempt(60_000, 3)
  now += 119_999
  const failed = await browse()
  assert.equal(failed.syncing, false)
  assert.equal(failed.syncError.code, 'NETWORK')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 3)
  await attempt(1, 4)
})

// 上游限速常表现为直接断开, 只凭"成功率"分不清是并发过高还是网络差。
// 每条请求带"本分钟内第几次"与"距上一条多久", 日志本身就能判定是否打太密
test('请求日志带频率台账: 本分钟计数递增, 相邻条带间隔', async () => {
  let now = 1000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: { DSH_STOCK_TUSHARE_TOKEN: 'fake' }, now: () => now })
  const config = { providers: [provider('ts-one', 'fake')], routes: [route(), route('ts-one', 'XSHG', 'catalog')] }
  const checked = await app.providerCheck({ ...config, capabilities: ['quotes'] })
  now += 1000
  await app.configuration({ ...operation(), payload: config, checkIds: [checked.checkId] })
  // 冻结时钟下同毫秒连探三次: 三条请求必然落在同一分钟内, 且间隔为 0 也要记成数字而不是缺省
  // 日志默认关, 这条用例要验证台账本身, 先显式打开
  await app.preferences({ ...operation(2, app.snapshot().control.revision), payload: { requestLog: true } })
  // 探针不走 executor 的通用路径, 这里用目录同步驱动真实的 executor 请求
  // 一次同步里有多条请求(目录+日历), 足够验证台账递增
  await syncCatalog(app, 'XSHG')
  const log = app.snapshot().providerStatus.find(s => s.id === 'ts-one').recentRequests
  assert.ok(log.length >= 1, '有请求记录')
  // 日志倒序: 越靠前越新, 计数必须逐条连续递减
  const counts = log.map(r => r.perMinute)
  if (counts.length > 1) assert.deepEqual(counts, counts.map((_, i) => counts[0] - i), '本分钟计数逐条连续')
  // 间隔是数字(冻结时钟下可为 0), 不能用缺省冒充"没算出来"; 只有首条没有前序可算
  if (log.length > 1) assert.equal(typeof log[0].gapBefore, 'number', '最新一条带与上一条的间隔')
  if (log.length > 1) assert.equal(log[log.length - 1].gapBefore, null, '最早一条没有前序')
  await app.close()
})

// 请求日志本身有成本(每条带堆栈外的字段与截断), 且会把用户在用哪些源、请求多密暴露在快照里。
// 默认关: 排障时显式开启, 不能让它默认影响所有人
test('请求日志默认关闭, 开启后才有记录', async () => {
  let now = 1000
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: { DSH_STOCK_TUSHARE_TOKEN: 'fake' }, now: () => now })
  const config = { providers: [provider('ts-one', 'fake')], routes: [route(), route('ts-one', 'XSHG', 'catalog')] }
  const checked = await app.providerCheck({ ...config, capabilities: ['quotes'] })
  now += 1000
  await app.configuration({ ...operation(), payload: config, checkIds: [checked.checkId] })
  assert.equal(app.snapshot().control.preferences.requestLog, false, '默认关闭')
  await app.providerCheck({ ...config, capabilities: ['quotes'] })
  assert.deepEqual(app.snapshot().providerStatus.find(s => s.id === 'ts-one').recentRequests, [], '关闭时不记录')
  await app.preferences({ ...operation(2, app.snapshot().control.revision), payload: { requestLog: true } })
  assert.equal(app.snapshot().control.preferences.requestLog, true)
  await app.providerCheck({ ...config, capabilities: ['quotes'] })
  assert.ok(app.snapshot().providerStatus.find(s => s.id === 'ts-one').recentRequests.length > 0, '开启后记录')
  await app.close()
})

// 开关必须真的挂在设置页上, 否则用户没有开启它的入口, 日志永远是空的
test('设置页渲染请求日志开关', async () => {
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /记录请求日志（排障用/, '有开关文案')
  assert.match(source, /preferences\(\{ requestLog: value \}\)/, '开关写到偏好')
})

// 日志要跨重启存活: DSH 会反复重启, 只放内存等于每次都被清空, 排查时限什么都没了
test('请求日志落盘, 重启后仍在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-reqlog-'))
  const backend = new JsonStorageBackend(dir)
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'isolated' })
  const fake = { descriptor: { adapterId: 'fake', capabilities: ['quotes', 'catalog'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe() { return { status: 'ready' } }, async catalog() { return { items: [security], complete: true } }, async calendar() { return { items: [] } }, async quotes() { return { items: [] } } }
  const open = async now => createApplication({ storageDomain: facility, providers: [fake], env: { DSH_STOCK_TUSHARE_TOKEN: 'fake' }, now: () => now })
  let now = 1000
  const first = await open(now)
  await first.configuration({ ...operation(), payload: { providers: [provider('ts-one', 'fake')], routes: [route(), route('ts-one', 'XSHG', 'catalog')] } })
  await first.preferences({ ...operation(2, first.snapshot().control.revision), payload: { requestLog: true } })
  await first.sync({ market: 'XSHG', expectedRoutingRevision: first.snapshot().routingRevision })
  await waitForCatalog(first, 'XSHG', e => e.complete && !e.syncing)
  const before = first.snapshot().providerStatus.find(s => s.id === 'ts-one').recentRequests
  assert.ok(before.length > 0, '先有记录')
  await first.close()
  // 重启: 换一个应用实例读同一份磁盘
  const second = await open(now + 5000)
  const after = second.snapshot().providerStatus.find(s => s.id === 'ts-one').recentRequests
  assert.equal(after.length, before.length, '重启后条数不变')
  assert.equal(after[0].perMinute, before[0].perMinute, '频率台账内容保留')
  await second.close()
  await rm(dir, { recursive: true, force: true })
})

// 存量用户的文件是 version 1, 只有控制表。加表升版后必须还能打开, 不能因为版本不符把人挡在门外
test('真实 version 1 存量文件升级后照常打开', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-v1-'))
  const { initialControl } = await import('../src/schemas.mjs')
  const legacy = { unit: { name: 'stock_assistant', version: 1 }, tables: { control: { root: initialControl() } } }
  await writeFile(join(dir, 'stock_assistant.json'), JSON.stringify(legacy))
  const backend = new JsonStorageBackend(dir)
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'isolated' })
  const app = await createApplication({ storageDomain: facility, providers: [], env: {}, now: () => 1000 })
  assert.equal(app.snapshot().control.revision, 0, '旧文件读得出来')
  await app.close()
  await rm(dir, { recursive: true, force: true })
})

// 存量配置里没有 flow 路由: 新能力只在 defaultConfig 里出现, 已固化的用户配置永远补不上,
// 结果就是云图点开一片空白。按能力声明补齐, 与分时那次迁移同一套做法
test('存量配置缺 flow 路由时启动补齐', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-flow-mig-'))
  const facility = () => new DomainFacility({ storage: { backend: { get: () => new JsonStorageBackend(dir) } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'isolated' })
  const sina = { descriptor: { adapterId: 'sina', capabilities: ['quotes', 'catalog', 'flow'], capabilityMarkets: { catalog: ['XSHG', 'XSHE'], flow: ['XSHG', 'XSHE'] }, markets: ['XSHG', 'XSHE'], instruments: ['equity'], maxQuoteBatch: 40 }, async probe() { return { status: 'ready' } }, async catalog() { return { items: [security], complete: true } }, async calendar() { return { items: [] } }, async quotes() { return { items: [] } }, async flow() { return { items: [] } } }
  const first = await createApplication({ storageDomain: facility(), providers: [sina], env: {}, now: () => 1000 })
  await first.configuration({ ...operation(), payload: { providers: [{ ...provider('sn-one', 'sina'), credentialRef: null }], routes: [route('sn-one', 'XSHG', 'catalog')] } })
  await first.close()
  // 存量文件里把迁移标记压回旧值, 模拟云图上线前保存的配置
  const file = join(dir, 'stock_assistant.json'), raw = JSON.parse(await readFile(file, 'utf8'))
  raw.tables.control.root.routes = raw.tables.control.root.routes.filter(r => r.capability !== 'flow')
  raw.tables.control.root.routeMigration = 2
  await writeFile(file, JSON.stringify(raw))
  const second = await createApplication({ storageDomain: facility(), providers: [sina], env: {}, now: () => 1000 })
  const flows = second.snapshot().control.routes.filter(r => r.capability === 'flow')
  assert.deepEqual(flows.map(r => r.market).sort(), ['XSHE', 'XSHG'], '沪深各补一条')
  assert.ok(flows.every(r => r.primaryInstanceId === 'sn-one'), '沿用声明了 flow 的来源')
  assert.equal(second.snapshot().control.routeMigration, 3, '迁移标记推进')
  await second.close()
  await rm(dir, { recursive: true, force: true })
})

// 字号偏好必须真的能存下来: 否则下拉框点完刷新就弹回去
test('悬浮窗字号偏好可写入并在快照里读到', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [], env: {}, now: () => 1000 })
  assert.equal(app.snapshot().control.preferences.floatFontScale, 1, '默认 1 倍')
  await app.preferences({ ...operation(), expectedRevision: app.snapshot().control.revision, payload: { floatFontScale: 1.5 } })
  assert.equal(app.snapshot().control.preferences.floatFontScale, 1.5, '写进去读得回')
  // 不在档位里的值必须拒绝, 不能存进来后再渲染成奇怪的字号
  await assert.rejects(app.preferences({ ...operation(2), expectedRevision: app.snapshot().control.revision, payload: { floatFontScale: 9 } }))
  await app.close()
})

// 灵敏度不是排障开关: 存不下来就等于每次刷新都回到默认档
test('异动提醒灵敏度可写入并在快照里读到', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [], env: {}, now: () => 1000 })
  assert.equal(app.snapshot().control.preferences.jumpSensitivity, DEFAULT_JUMP_SENSITIVITY, '默认档')
  await app.preferences({ ...operation(), expectedRevision: app.snapshot().control.revision, payload: { jumpSensitivity: 0.4 } })
  assert.equal(app.snapshot().control.preferences.jumpSensitivity, 0.4, '写进去读得回')
  await assert.rejects(app.preferences({ ...operation(2), expectedRevision: app.snapshot().control.revision, payload: { jumpSensitivity: 0.45 } }), '半步与越界一律拒')
  await app.close()
})
