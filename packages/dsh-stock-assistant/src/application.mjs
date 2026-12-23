import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createRegistry, supportsTarget } from './provider-registry.mjs'
import { createRouter, RECOVERY_PROBE_MS, TRANSIENT_CODES } from './provider-router.mjs'
import { createRecovery, createRecoveryLoop } from './recovery.mjs'
import { tushare } from './providers/tushare.mjs'
import { tencent } from './providers/tencent.mjs'
import { sina } from './providers/sina.mjs'
import { eastmoney } from './providers/eastmoney.mjs'
import { xueqiu } from './providers/xueqiu.mjs'
import { finnhub } from './providers/finnhub.mjs'
import { binance } from './providers/binance.mjs'
import { lbank } from './providers/lbank.mjs'
import { openState, digest } from './state.mjs'
import { parseConfiguration, preferencesSchema, defaultConfig, klineQuerySchema, refreshSecuritiesSchema, CAPABILITIES, TREND_ROUTE_MIGRATION, FLOW_ROUTE_MIGRATION, OTHER_ROUTE_MIGRATION, FLOW_MARKET_LIST, tickPeriodMs } from './schemas.mjs'
import { createWatchlistService } from './service.mjs'
import { mergePortfolio, exportPortfolio } from './portfolio.mjs'
import { createBudget } from './budget.mjs'
import { createUsSymbols } from './us-symbols.mjs'
import { createExecutor, routeTimeoutMs, requestBudgetMs, groupGapMs, UPSTREAM_TIMEOUT_MS, EXECUTOR_CONCURRENCY } from './executor.mjs'
import { createCollector, deriveDelay } from './collector.mjs'
import { createCatalog } from './catalog.mjs'
import { createDemand } from './demand.mjs'
import { createKlineCache } from './kline-cache.mjs'
import { createTrendCache, trendSessionDate } from './trend-cache.mjs'
import { createTickStore } from './ticks.mjs'
import { fail, StockError, parseSecurityId, MARKET_META, clockInZone } from './market-model.mjs'
const WINDOW = 5 * 60 * 1000
const OVERVIEW_TIMEOUT_MS = 250
const CREDENTIAL_PRESENCE_TIMEOUT_MS = 2 * 1000
const MARKET_INDEX = {
  XSHG: { id: 'XSHG:index:000001', exchange: 'XSHG', code: '000001', name: '上证指数' },
  XSHE: { id: 'XSHE:index:399001', exchange: 'XSHE', code: '399001', name: '深证成指' },
  XHKG: { id: 'XHKG:index:HSI', exchange: 'XHKG', code: 'HSI', name: '恒生指数' },
  XNAS: { id: 'XNAS:index:NDX', exchange: 'XNAS', code: 'NDX', name: '纳斯达克100' },
  XNYS: { id: 'XNYS:index:DJI', exchange: 'XNYS', code: 'DJI', name: '道琼斯' },
  XJPX: { id: 'XJPX:index:N225', exchange: 'XJPX', code: 'N225', name: '日经225' },
  XKRX: { id: 'XKRX:index:KOSPI', exchange: 'XKRX', code: 'KOSPI', name: '韩国综指' },
  XLON: { id: 'XLON:index:FTSE', exchange: 'XLON', code: 'FTSE', name: '富时100' },
}
// 探针诊断的节流窗口内最多发起多少次检查: 检查会真的打上游, 不能由页面无限触发
const PROBE_CHECK_LIMIT = 64
// 探针总预算上限: 目标多到推导值超过它时不再加长请求, 改为交出已完成的部分诊断
const PROBE_TIMEOUT_CEILING_MS = 2 * 60 * 1000
// 响应收尾(序列化 + 写日志)留在路由计时之内的裕度
const PROBE_RESPONSE_MARGIN_MS = 2 * 1000
export async function createApplication({ storageDomain, providers = [tushare, tencent, sina, eastmoney, xueqiu, finnhub, binance, lbank], publish = () => {}, env = process.env, credentials = null, fetch = globalThis.fetch, now = Date.now, timers = globalThis, vendorAvailable = true }) {
  const serverEpoch = randomUUID()
  // 检查节流按最近一次窗口内的时间戳计: 固定窗口会在边界放行双倍突发, 探针是真的打上游
  const probeTimes = []
  const credentialSlots = ['credentialRef', 'proxyCredentialRef']
  const ownsCredential = ref => typeof ref === 'string' && /^DSH_STOCK_[A-Z0-9_]+$/.test(ref)
  const sameEndpoints = (a = {}, b = {}) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, url]) => url === b[key])
  // 外部引用只能沿用已保存的实例、用途和出口；探针与配置保存共用此边界。
  function assertCredentialBinding(instance, saved) {
    const external = credentialSlots.filter(slot => instance[slot] && !ownsCredential(instance[slot]))
    if (!external.length) return
    const prior = saved.find(p => p.id === instance.id && p.adapterId === instance.adapterId)
    if (!prior || external.some(slot => instance[slot] !== prior[slot]) || instance.proxy !== prior.proxy || !sameEndpoints(instance.endpoints, prior.endpoints)) {
      fail('INVALID_CONFIGURATION', '外部只读凭据只能沿用已保存的实例、用途与出口；新增或更换出口请使用 DSH_STOCK_ 命名空间', 422)
    }
  }
  // 宿主服务可能晚到，按次获取；接口不完整时维持既有环境变量回退。
  const credentialStoreOf = () => {
    try {
      const service = typeof credentials === 'function' ? credentials() : credentials
      return service && ['resolve', 'set', 'unset'].every(method => typeof service[method] === 'function') ? service : null
    } catch { fail('NETWORK', '暂时无法访问凭据服务', 502, { retryable: true }) }
  }
  const resolveCredential = async ref => {
    try {
      const store = credentialStoreOf()
      return store ? (await store.resolve(ref))?.value : env[ref]
    } catch { fail('NETWORK', '暂时无法读取来源凭据', 502, { retryable: true }) }
  }
  const describePresence = async ref => {
    try {
      const store = credentialStoreOf()
      if (typeof store?.describe === 'function') return (await store.describe(ref)).configured === true
      return Boolean(store ? (await store.resolve(ref))?.value : env[ref])
    } catch { return false }
  }
  let snapshotSeq = 0, stopped = false, collector, catalog, demand, watchlist, recoveryLoop
  let ensuring = null, lastEnsure = -Infinity, ensureError = null, hadDemand = false, ensureCaches = () => {}, catalogSyncController = null
  const usSymbols = createUsSymbols({ now })
  const touched = () => snapshotSeq++
  const changed = () => { touched(); publish({ type: 'invalidate', serverEpoch, snapshotSeq, scopes: ['snapshot'] }) }
  // 凭据状态与当前配置绑定。探测期间或解析失败按未就绪显示，旧探测只写自己的状态表。
  let credentialPresence = null
  const credentialPresent = (control, ref) => credentialPresence?.routingRevision === control.routingRevision && credentialPresence.byRef.get(ref) === true
  const refreshCredentialPresence = async (notify = true) => {
    const { providers, routingRevision } = state.get()
    const view = { routingRevision, byRef: new Map() }
    credentialPresence = view
    const refs = new Set(providers.flatMap(p => [p.credentialRef, p.proxyCredentialRef]).filter(Boolean))
    if (!refs.size) return
    let timer
    const expired = new Promise(resolve => { timer = timers.setTimeout(() => resolve(false), CREDENTIAL_PRESENCE_TIMEOUT_MS) })
    try {
      await Promise.all([...refs].map(async ref => {
        const present = await Promise.race([describePresence(ref), expired])
        view.byRef.set(ref, present)
      }))
    } finally { timers.clearTimeout(timer) }
    if (notify && !stopped && credentialPresence === view && state.get().routingRevision === routingRevision) changed()
  }
  let state, registry, executor, getControl, router, klineCache, trendCache, ticks
  try {
    state = await openState(storageDomain, changed, now)
    registry = createRegistry(providers)
    const budget = createBudget(now)
    // 代理出口: undici ProxyAgent + 同一份 undici.fetch。dispatcher 是 undici 私有契约,
    // Node 内置 fetch 不认 userland dispatcher(invalid onRequestStart method), 不能混用。
    // 包不可用时两者都为 null, 代理实例在请求时明确 NETWORK/502, 不静默直连。
    let proxyFactory = null, proxyFetch = null
    try {
      const undici = await import('undici')
      if (typeof undici.fetch === 'function') { proxyFactory = url => new undici.ProxyAgent(url); proxyFetch = (...args) => undici.fetch(...args) }
    } catch {}
    executor = createExecutor({ registry, budget, env, resolveCredential, fetch, proxyFetch, now, timers, usSymbols, proxyFactory, tickPeriodMs: () => tickPeriodMs(state.get().preferences), recordLog: () => state.get().preferences.requestLog === true, requestLogs: state.requestLogs, saveRequestLog: state.saveRequestLog })
    getControl = state.get
    // 路由状态跟随已落盘的配置版本，在第一次读取新配置前切代。
    let routerRevision = getControl().routingRevision
    router = createRouter(() => {
      const control = getControl()
      if (control.routingRevision !== routerRevision) {
        routerRevision = control.routingRevision
        router.reset()
      }
      return control
    }, now, routeId => collector?.routeChanged(routeId))
    klineCache = createKlineCache({ cacheTable: state.klineCache, now })
    // 分时当日缓存走独立小池: 它与报价拍点都只放内存, 不入配置记录
    trendCache = createTrendCache({ table: state.trendCache, now })
    ticks = createTickStore({ now })
    // 回探跟着面板活跃走: 有人看时每 RECOVERY_PROBE_MS 把已降级路由的上级全探一遍, 没人看就停
    // 回探要的是当前生效的 provider/route 表: 传控制记录读取器(整条记录)会让 getConfig() 直接抛错,
    // 而循环把异常吞掉 —— 降级路由的自动回切会静默地一次都不跑
    const probe = createRecovery({
      getConfig: getControl, router, executor,
      deadlineOf: () => now() + routeTimeoutMs(getControl().preferences),
      canProbe: (route, instance, revision) => sourceWait(route.capability, instance.id, revision) === 0,
      onError: (route, instance, error, revision) => coolOnError(route.capability, instance.id, revision, error),
    })
    recoveryLoop = createRecoveryLoop({ probe, timers, interval: RECOVERY_PROBE_MS, canRun: () => executor.idle() })
    catalog = createCatalog({ state, getControl, router, executor, now, timers, changed: () => { changed(); collector?.reconcile() }, isPaged: instance => registry.descriptors().find(d => d.adapterId === instance.adapterId)?.pagedCatalog === true })
    demand = createDemand(() => {
      const wanted = demand.active(), opening = wanted && !hadDemand; hadDemand = wanted
      if (wanted) {
        // 缓存新鲜时进入面板不重复打上游(限流主因); 过期才拉取, 定时器照常量节奏维持
        const freshFor = (getControl().preferences?.refreshSeconds ?? 15) * 1000
        if (opening && !collector?.freshWithin(freshFor)) collector?.refresh(undefined, { automatic: true }).catch(() => {})
        collector?.reconcile()
        // 只取消空闲预热的等待者；显式浏览和手动同步由宿主持有，不随心跳或 HTTP 断开而停止。
        catalogSyncController?.abort()
      } else {
        collector?.cancelIdle(); ensureCaches()
      }
      // 排在首屏刷新之后: 探测也占额度, 不该跟用户要的数据抢顺序
      recoveryLoop.sync(wanted)
    }, now, timers)
    collector = createCollector({ getControl, router, registry, executor, resolveSecurity: catalog.resolve, changed, touched, now, timers, active: demand.active, calendarState: catalog.marketState, ticks })
    watchlist = createWatchlistService(state, catalog.resolve, now)
    // 存量配置升级: 分时能力独立后没有 trend 路由的库在打开时补齐。
    // 补齐失败不该让整个面板躺下(面板可用性高于分时), 记下原因继续, 与目录预热同构
    try { await ensureTrendRoutes() } catch (e) { ensureError = { message: `分时来源补齐失败：${e.message}`, at: now() } }
    try { await ensureFlowRoutes() } catch (e) { ensureError = { message: `板块来源补齐失败：${e.message}`, at: now() } }
    try { await ensureOtherRoutes() } catch (e) { ensureError = { message: `其他市场来源补齐失败：${e.message}`, at: now() } }
    await refreshCredentialPresence(false)
    // 自选行情只需要对应市场的日历；证券目录由明确的浏览或手动请求触发。
    ensureCaches = () => {
      if (ensuring || now() - lastEnsure < 60 * 1000 || demand.active()) return
      const markets = new Set(Object.values(getControl().watchlist.items).map(s => s.exchange))
      if (!markets.size) return
      lastEnsure = now()
      catalogSyncController = new AbortController()
      const { signal } = catalogSyncController
      ensuring = catalog.ensure(signal, markets).catch(e => {
        if (!signal.aborted) { ensureError = { message: e.message, at: now() }; changed() }
      }).finally(() => { ensuring = null; catalogSyncController = null })
    }
  } catch (e) {
    // 打开成功后任何一步初始化失败都要关域: 否则同名域一直占着已打开槽位, 重载只会一直 already-open。
    // 关域自身抛错不能盖掉原始原因。
    try { await state?.close() } catch {}
    throw e
  }
  const snapshot = () => {
    // 台账不随快照下发; 读侧共享同一份冻结快照, 不能原地删字段
    const { operations, ...control } = state.get()
    return { serverEpoch, snapshotSeq, routingRevision: control.routingRevision, control, quotes: collector.watchEntries(), timeouts: { route: routeTimeoutMs(control.preferences) }, routeSelections: router.selections(), catalogs: catalog.status(), adapters: registry.descriptors(), suggested: defaultConfig(), ensureError, vendorAvailable, providerStatus: control.providers.map(p => ({ id: p.id, credentialPresent: p.credentialRef === null || credentialPresent(control, p.credentialRef), credentialRef: p.credentialRef, proxy: !!p.proxy, proxyCredentialRef: p.proxyCredentialRef ?? null, proxyCredentialPresent: p.proxyCredentialRef ? credentialPresent(control, p.proxyCredentialRef) : null, endpointsCovered: Object.keys(p.endpoints || {}).length, recentRequests: executor.recentRequests(p.id) })), klineReady: Object.fromEntries(control.routes.filter(r => r.capability === 'kline').map(r => [r.market, true])), markets: Object.fromEntries(Object.entries(MARKET_META).map(([market, meta]) => [market, { currency: meta.currency, verified: meta.verifiedByDefault, instrument: meta.instrument, continuous: !!meta.continuous, timezone: meta.timezone }])) }
  }
  let closing
  function assertLive() { if (stopped) fail('STOPPED', '股票工具已停止', 503) }
  function sourceWait(capability, instanceId, revision) {
    return capability === 'trend' ? trendCache.sourceWait(revision, instanceId) : 0
  }
  function cooled(retryAfterMs, local = false) {
    return new StockError('RATE_LIMIT', '分时来源正在冷却，请稍后重试', 429, { retryable: true, retryAfterMs, local })
  }
  function assertSourceReady(capability, id, revision) {
    const remaining = sourceWait(capability, id, revision)
    if (remaining > 0) throw cooled(remaining, true)
  }
  function coolOnError(capability, instanceId, revision, error) {
    if (capability === 'trend' && !error.local && error.code === 'RATE_LIMIT' && getControl().routingRevision === revision) trendCache.coolSource(revision, instanceId, error.retryAfterMs)
  }
  // 待测目标表: 一条路由的每个实例各算一个探针, 同 (实例, 能力, 市场) 只测一次。
  // 组内串行由执行器的额度组间隔保证, 所以并行度按额度组切分, 而不是按目标数。
  const probePlan = (config, caps) => {
    const plan = [], seen = new Set(), groups = new Map()
    for (const route of config.routes.filter(r => caps.includes(r.capability))) for (const target of [route.primaryInstanceId, ...route.fallbackInstanceIds]) {
      const instance = config.providers.find(p => p.id === target)
      registry.validate(instance, route)
      const key = `${instance.id}:${route.capability}:${route.market}`
      if (seen.has(key)) continue
      seen.add(key)
      const probe = { key, instance, route, capability: route.capability, market: route.market }
      plan.push(probe)
      const gap = groupGapMs(instance)
      const group = groups.get(instance.quotaGroup)
      groups.set(instance.quotaGroup, { count: (group?.count || 0) + 1, gap: Math.max(group?.gap || 0, gap) })
    }
    return { plan, groups }
  }
  // 预算跟着工作量走: 48 个探针按 1 秒间隔排开已接近一分钟, 再套固定 60 秒必然在中途被掐断。
  // 组内串行、跨组并行, 但探针和行情共用执行器的并发槽: 最长的一组先占一个槽, 其余工作量按槽位数摊
  const probeBudgetMs = groups => {
    let work = 0, worst = 0
    for (const group of groups.values()) {
      const cost = group.count * (group.gap + UPSTREAM_TIMEOUT_MS)
      work += cost
      worst = Math.max(worst, cost)
    }
    // makespan 的上界: 最长一组独占一个槽, 剩余工作量由剩下的槽位分摊
    return Math.min(worst + (work - worst) / EXECUTOR_CONCURRENCY + PROBE_RESPONSE_MARGIN_MS, PROBE_TIMEOUT_CEILING_MS)
  }
  const probeInput = input => {
    const config = parseConfiguration({ providers: input.providers, routes: input.routes })
    const caps = z.array(z.enum(CAPABILITIES)).min(1).max(CAPABILITIES.length).parse(input.capabilities)
    return { config, caps, ...probePlan(config, caps) }
  }
  async function providerCheck(input, signal) {
    assertLive()
    const { config, plan, groups } = probeInput(input)
    const { providers: saved, routingRevision } = getControl()
    for (const instance of config.providers) assertCredentialBinding(instance, saved)
    const at = now()
    while (probeTimes.length && at - probeTimes[0] >= WINDOW) probeTimes.shift()
    if (probeTimes.length >= PROBE_CHECK_LIMIT) fail('CHECK_LIMIT', '检查请求过多，请稍后重试', 429)
    probeTimes.push(at)
    // 自查截止时刻比路由预算早一个裕度: 预算用完时交出已完成的部分诊断, 而不是整条 504
    const deadline = at + probeBudgetMs(groups) - PROBE_RESPONSE_MARGIN_MS
    const results = new Array(plan.length)
    const skipped = (probe, code, message) => ({ key: probe.key, providerInstanceId: probe.instance.id, capability: probe.capability, market: probe.market, status: 'skipped', ms: 0, error: { code, message } })
    const byGroup = new Map()
    for (const [index, probe] of plan.entries()) byGroup.set(probe.instance.quotaGroup, [...(byGroup.get(probe.instance.quotaGroup) || []), { index, probe }])
    await Promise.all([...byGroup.values()].map(async group => {
      for (const { index, probe } of group) {
        if (signal?.aborted) { results[index] = skipped(probe, 'CANCELLED', '检查已取消'); continue }
        if (now() >= deadline) { results[index] = skipped(probe, 'CHECK_DEADLINE', '检查预算用完，此项未执行'); continue }
        // 截止时刻也要打断在途探针: 排队等并发槽的探针既不受现在剩余预算的约束,
        // 也让整条请求越过路由计时器被 504 掉 —— 那样一条诊断都交不出来
        const limiter = new AbortController()
        const expire = () => limiter.abort()
        const abortByOuter = () => limiter.abort()
        const timer = timers.setTimeout(expire, Math.max(0, deadline - now()))
        signal?.addEventListener('abort', abortByOuter, { once: true })
        // 探针耗时就是这一条路由端到端拿数据的真实延迟, 用于把「能不能用」和「快不快」一起回给用户
        const startedAt = now()
        try {
          const beforeDispatch = () => {
            assertCredentialBinding(probe.instance, getControl().providers)
            if (probe.capability !== 'trend') return
            if (routingRevision !== getControl().routingRevision) fail('ROUTE_CONFLICT', '路由配置已变化', 409, { local: true })
            assertSourceReady(probe.capability, probe.instance.id, routingRevision)
          }
          beforeDispatch()
          const result = await executor.run(probe.instance, probe.capability, { market: probe.market }, { probe: true, foregroundProbe: true, signal: limiter.signal, beforeDispatch })
          // 探针必须由同名能力的端点产出: 适配器拿别的能力冒充(漏实现分支)时不能当就绪, 且要说清是谁被验了
          const ready = result?.status === 'ready' && result.capability === probe.capability
          results[index] = { key: probe.key, providerInstanceId: probe.instance.id, capability: probe.capability, market: probe.market, status: ready ? 'ready' : 'unavailable', ms: now() - startedAt, ...(ready ? {} : { error: { code: 'PROBE_MISMATCH', message: `探针校验的是${result?.capability ?? '未知'}能力` } }) }
        } catch (e) {
          if (!limiter.signal.aborted) coolOnError(probe.capability, probe.instance.id, routingRevision, e)
          // 上游暂时限流或本地未派发，都不能证明该来源不支持目标能力。
          if (e.code === 'RATE_LIMIT' || e.local) {
            results[index] = { ...skipped(probe, e.code, e.message), error: { code: e.code, message: e.message, retryAfterMs: e.retryAfterMs } }
          } else {
            results[index] = limiter.signal.aborted && !signal?.aborted
              ? skipped(probe, 'CHECK_DEADLINE', '检查预算用完，此项未执行')
              : { key: probe.key, providerInstanceId: probe.instance.id, capability: probe.capability, market: probe.market, status: 'denied', ms: now() - startedAt, error: { code: e.code, message: e.message } }
          }
        } finally {
          timers.clearTimeout(timer)
          signal?.removeEventListener('abort', abortByOuter)
        }
      }
    }))
    const completed = results.filter(Boolean)
    // 解除采集暂停只认行情: 分时/目录/K 线的探针失败不该左右行情采集状态机
    const quoteResults = completed.filter(r => r.capability === 'quotes')
    if (quoteResults.length && quoteResults.every(r => r.status === 'ready') && digest(config) === digest({ providers: getControl().providers, routes: getControl().routes })) collector.resume()
    const partial = completed.some(r => r.status === 'skipped')
    return { checkId: randomUUID(), checks: completed, partial }
  }
  async function writeCredential(input) {
    assertLive()
    const control = getControl()
    if (input.expectedServerEpoch !== undefined && input.expectedServerEpoch !== serverEpoch) fail('REVISION_CONFLICT', '服务已重启，请刷新配置后重新确认', 409, { revision: control.revision })
    if (input.expectedRoutingRevision !== undefined && input.expectedRoutingRevision !== control.routingRevision) fail('ROUTE_CONFLICT', '路由配置已变化', 409)
    const { ref } = input
    if (!ownsCredential(ref) || !control.providers.some(p => credentialSlots.some(slot => p[slot] === ref))) fail('INVALID_REQUEST', '仅能更改已配置的 DSH_STOCK_ 凭据', 422)
    const value = input.value === null ? null : z.string().min(1).max(512).parse(input.value)
    const store = credentialStoreOf()
    if (!store) fail('UNSUPPORTED', '宿主未提供凭据服务', 501)
    try {
      if (value === null) await store.unset(ref)
      else await store.set(ref, value)
    } catch { fail('CREDENTIAL_OUTCOME_UNKNOWN', '无法确认宿主是否已保存凭据，请核对后再操作', 503) }
    // 宿主已提交；诊断或通知故障不得令客户端误重试本次写入。
    try { await refreshCredentialPresence() } catch {}
    try { collector.recoverCredential(ref) } catch {}
    // 回执只确认宿主覆盖层；清除后环境层仍可生效，有效状态以快照为准。
    return { ref, present: value !== null }
  }
  async function configuration(operation) {
    assertLive()
    if (operation.expectedServerEpoch !== undefined && operation.expectedServerEpoch !== serverEpoch) fail('REVISION_CONFLICT', '服务已重启，请刷新配置后重新确认', 409, { revision: state.get().revision })
    const config = parseConfiguration(operation.payload)
    return state.accept({ ...operation, action: 'configuration', payload: config }, () => saveConfiguration(operation, config))
  }
  async function saveConfiguration(operation, config) {
    // 保存不做连通性闸门: 探针是给人看的诊断信息, 不该把人挡在门外。契约只校验路由自身的合法性,
    // 按能力挑源已经由前端按适配器能力过滤, 后端再校验一次目标是否具备该能力即可。
    for (const route of config.routes) {
      for (const target of [route.primaryInstanceId, ...route.fallbackInstanceIds]) registry.validate(config.providers.find(p => p.id === target), route)
    }
    const result = await state.mutate({ ...operation, action: 'configuration', payload: config }, current => {
      for (const instance of config.providers) assertCredentialBinding(instance, current.providers)
      if (JSON.stringify(current.providers) === JSON.stringify(config.providers) && JSON.stringify(current.routes) === JSON.stringify(config.routes)) return current
      return { ...current, ...config, routingRevision: current.routingRevision + 1 }
    })
    if (!result.unchanged && credentialPresence?.routingRevision !== state.get().routingRevision) {
      collector.reset()
      await refreshCredentialPresence()
    }
    return result
  }

  // 搜索候选项服务端补全市场元数据(单一事实源 MARKET_META),client 零映射表。
  // 只补缺失字段: 目录已给逐对精度时不能被市场缺省值覆盖
  function decorateWithMarketMeta(items) {
    for (const item of items) {
      const meta = item?.exchange ? MARKET_META[item.exchange] : null
      if (!meta) continue
      item.currency ??= meta.currency
      item.priceScale ??= meta.priceScale
    }
  }
  // K 线类请求的即时故障转移: 触发码 NETWORK/TIMEOUT/BAD_PAYLOAD 时顺着「环上下一格」试一次;
  // 只有当前选择自己的失败算一轮, 顺着链试备源是同一轮里的补救, 不额外计次
  // 一条请求(含分批与备源链)共用的截止时刻: 超出即按超时收尾, 不让路由层 504 掉已成功的部分
  const deadlineOf = () => now() + requestBudgetMs(state.get().preferences)

  async function runWithFailover(capability, primary, fallbacks, request, signal, generation) {
    const deadline = deadlineOf(), trend = capability === 'trend'
    const { routingRevision } = request
    let lastError, unsupported, retryAt = Infinity
    const coolingOf = cand => sourceWait(capability, cand.id, routingRevision)
    for (const cand of [primary, ...fallbacks]) {
      generation.assertCurrent()
      const wait = coolingOf(cand)
      if (wait > 0) { retryAt = Math.min(retryAt, now() + wait); continue }
      let result
      const beforeDispatch = () => {
        generation.assertCurrent()
        assertSourceReady(capability, cand.id, routingRevision)
      }
      try {
        result = await executor.run(cand, capability, { ...request, routeEpoch: generation.epoch }, { signal, deadline, beforeDispatch })
      } catch (e) {
        if (signal?.aborted) throw e
        generation.assertCurrent()
        if (e.local) {
          if (!trend || e.code !== 'RATE_LIMIT') throw e
          retryAt = Math.min(retryAt, now() + e.retryAfterMs)
          continue
        }
        if (cand === primary) generation.report(e)
        if (trend && e.code === 'RATE_LIMIT') {
          coolOnError(capability, cand.id, routingRevision, e)
          retryAt = Math.min(retryAt, now() + coolingOf(cand))
          continue
        }
        if (e.code === 'UNSUPPORTED_CAPABILITY') { unsupported ??= e; continue }
        lastError = e
        // 普通瞬时故障只补救一跳；分时冷却中的实例不占这次尝试。
        if (!TRANSIENT_CODES.includes(e.code) || cand !== primary) throw e
        continue
      }
      generation.assertCurrent()
      if (cand === primary) generation.report(null)
      return result
    }
    if (lastError) throw lastError
    if (Number.isFinite(retryAt)) throw cooled(Math.max(1, retryAt - now()))
    throw unsupported
  }
  // 分时没有路由时用户只会看到"未配置数据来源", 看不出缺的是哪一种能力
  function selectRoute(capability, market) {
    try { return router.select(capability, market) }
    catch (e) {
      if (capability === 'trend' && e.code === 'NO_ROUTE') fail('NO_ROUTE', '未配置分时来源：请在设置的能力路由里为分时指定来源', 422)
      throw e
    }
  }
  // 快讯是全局能力: 路由的市场字段只是占位, 选择时按配置里唯一那条 info 路由自己的市场取,
  // 否则用户把它配到别的市场上就会被"沪深没配"误判成未配置
  function infoRoute() {
    const control = state.get(), route = control.routes.find(r => r.capability === 'info')
    if (!route) fail('NO_ROUTE', '未配置快讯来源：请在设置的能力路由里为快讯指定来源', 422)
    const instance = control.providers.find(p => p.id === route.primaryInstanceId)
    if (!instance || instance.enabled === false) fail('NO_ROUTE', '快讯来源已禁用：请在设置里启用或改指其他来源', 422)
    return { route, instance }
  }
  // 分时拆成独立能力之前的存量配置没有 trend 路由: 打开时按适配器能力声明补齐, 优先沿用该市场 K 线的来源。
  // 不能假设某个具体来源: 谁声明了 trend 且覆盖该市场, 谁才有资格承接下来。
  async function ensureTrendRoutes() {
    const control = state.get()
    if (control.routeMigration >= TREND_ROUTE_MIGRATION) return
    const declared = registry.descriptors()
    const capable = (instance, market) => {
      const descriptor = declared.find(d => d.adapterId === instance.adapterId)
      return supportsTarget(descriptor, 'trend', market)
    }
    // 市场面取现有任意路由: 分时不依赖 K 线, 用户删掉 K 线路由不代表这个市场不要分时
    const markets = [...new Set(control.routes.map(r => r.market))]
    const missing = [], spares = []
    for (const market of markets) {
      const route = control.routes.find(r => r.market === market && r.capability === 'trend')
      if (!route) {
        const kline = control.routes.find(r => r.market === market && r.capability === 'kline')
        const order = [kline?.primaryInstanceId, ...control.providers.map(p => p.id)].filter(Boolean)
        const target = order.map(id => control.providers.find(p => p.id === id)).find(instance => instance?.enabled !== false && capable(instance, market))
        if (target) missing.push({ id: `${market.toLowerCase()}-trend`, capability: 'trend', market, primaryInstanceId: target.id, fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
        continue
      }
      // 主源不该是唯一来源: 分时只有一个来源时, 它一断就整块空白。把其它声明分时的实例登记为网络失败后的备源
      // 已有备用源的不再追加: 自动切换是用户开关, 迁移既不替他打开, 也不改他已经配好的备用链
      if (route.fallbackInstanceIds.length) continue
      const spare = control.providers.find(p => p.enabled !== false && p.id !== route.primaryInstanceId && capable(p, market))
      if (spare) spares.push({ id: route.id, fallback: spare.id })
    }
    // 一条也补不出来且当前没有任何分时路由, 说明只是「暂时没有可用分时源」: 不烧迁移标记,
    // 之后装上声明分时的源还能自动补; 已有分时路由(或刚补出来)才算迁移完成, 用户删掉后不该复活
    if (!missing.length && !spares.length && !control.routes.some(r => r.capability === 'trend')) return
    const patch = route => {
      const spare = spares.find(s => s.id === route.id)
      return spare ? { ...route, fallbackInstanceIds: [...route.fallbackInstanceIds, spare.fallback], failoverMode: 'network' } : route
    }
    await state.mutate({ operationId: randomUUID(), expectedRevision: control.revision, action: 'trend-routes', payload: { added: missing.map(r => r.id), spared: spares.map(s => s.id) } }, current => ({ ...current, routeMigration: TREND_ROUTE_MIGRATION, routes: [...current.routes.map(patch), ...missing], routingRevision: missing.length || spares.length ? current.routingRevision + 1 : current.routingRevision }))
  }

  // 板块云图上线前的存量配置没有 flow 路由: 新能力只出现在 defaultConfig 里, 已固化的用户配置
  // 永远补不上, 云图点开就是一片空白。按适配器的能力声明补齐, 与分时那次迁移同一套做法
  async function ensureFlowRoutes() {
    const control = state.get()
    if (control.routeMigration >= FLOW_ROUTE_MIGRATION) return
    const declared = registry.descriptors()
    const capable = (instance, market) => {
      const descriptor = declared.find(d => d.adapterId === instance.adapterId)
      return supportsTarget(descriptor, 'flow', market)
    }
    const missing = []
    for (const market of FLOW_MARKET_LIST) {
      if (control.routes.some(r => r.market === market && r.capability === 'flow')) continue
      const target = control.providers.map(p => p).find(instance => instance.enabled !== false && capable(instance, market))
      if (target) missing.push({ id: `${market.toLowerCase()}-flow`, capability: 'flow', market, primaryInstanceId: target.id, fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
    }
    // 一条也补不出来说明只是暂时没有板块源: 不烧迁移标记, 之后装上能声明 flow 的源还能自动补
    if (!missing.length) return
    await state.mutate({ operationId: randomUUID(), expectedRevision: control.revision, action: 'flow-routes', payload: { added: missing.map(r => r.id) } }, current => ({ ...current, routeMigration: FLOW_ROUTE_MIGRATION, routes: [...current.routes, ...missing], routingRevision: current.routingRevision + 1 }))
  }

  // 其他市场(OTHER)上线前的存量配置没有该市场的路由: 按适配器声明补齐目录/搜索/报价/K线/分时, 与板块迁移同构。
  // 一条也补不出来说明只是暂时没有能承接的源, 不烧迁移标记
  async function ensureOtherRoutes() {
    const control = state.get()
    if (control.routeMigration >= OTHER_ROUTE_MIGRATION) return
    const declared = registry.descriptors()
    const capable = (instance, capability, market) => {
      const descriptor = declared.find(d => d.adapterId === instance.adapterId)
      return supportsTarget(descriptor, capability, market)
    }
    const missing = []
    for (const market of Object.keys(MARKET_META).filter(name => MARKET_META[name].composite)) for (const capability of ['catalog', 'search', 'quotes', 'kline', 'trend']) {
      if (control.routes.some(r => r.market === market && r.capability === capability)) continue
      const target = control.providers.find(instance => instance.enabled !== false && capable(instance, capability, market))
      if (target) missing.push({ id: `${market.toLowerCase()}-${capability}`, capability, market, primaryInstanceId: target.id, fallbackInstanceIds: [], failoverMode: 'off', maxDelaySeconds: null, acceptUnknownDelay: true })
    }
    if (!missing.length) return
    await state.mutate({ operationId: randomUUID(), expectedRevision: control.revision, action: 'other-routes', payload: { added: missing.map(r => r.id) } }, current => ({ ...current, routeMigration: OTHER_ROUTE_MIGRATION, routes: [...current.routes, ...missing], routingRevision: current.routingRevision + 1 }))
  }

  // 分时离线兜底: 只续在当日真实分时后面。
  // 没有真实分时打底时, 几个报价点连成的线说明不了走势, 不如把上游错误如实抛出去
  async function offlineTrend(key, error) {
    const { market, securityId } = key
    const cached = await trendCache.get(key)
    if (!cached) return null
    const real = cached.payload.candles || []
    const lastAt = Number(real.at(-1)?.at)
    // 只补最后一根之后、且不在同一分钟的新报价: 早于它的已经在图里, 同一分钟的会画成重复的一根
    const lastMinute = Math.floor(lastAt / 60)
    const extra = Number.isFinite(lastAt) ? ticks.series(securityId, market).filter(point => point.at > lastAt && Math.floor(point.at / 60) > lastMinute) : []
    const appended = extra.map(point => ({ time: clockInZone(MARKET_META[market].timezone, point.at), at: point.at, open: point.price, high: point.price, low: point.price, close: point.price }))
    return {
      ...cached.payload,
      ...(appended.length ? { complete: false } : {}),
      // 拍点只有收盘价: 开高低补齐成同一个值, 否则客户端按 OHLC 校验会把每根都丢掉, 图上仍然是空的
      candles: [...real, ...appended],
      sessionDate: cached.sessionDate,
      offline: { kind: 'cache', cachedAt: cached.cachedAt, appended: appended.length, reason: error.message },
    }
  }

  async function browseOverview(index, signal) {
    const timeout = new AbortController()
    const timer = timers.setTimeout(() => timeout.abort(), OVERVIEW_TIMEOUT_MS)
    const overviewSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    try {
      const { exchange, id, code, name } = index
      const { routingRevision } = state.get()
      const { instance, routeEpoch } = router.select('quotes', exchange)
      const result = await executor.run(instance, 'quotes', { securities: [{ id, exchange, code }], routingRevision }, { signal: overviewSignal, deadline: now() + OVERVIEW_TIMEOUT_MS })
      if (overviewSignal.aborted || state.get().routingRevision !== routingRevision || router.select('quotes', exchange).routeEpoch !== routeEpoch) return null
      const quote = result.items?.find(q => q.securityId === id)
      if (!quote || quote.last == null) return null
      const phase = catalog.marketState(exchange)
      deriveDelay(quote, now, ['trading', 'auction', 'unknown'].includes(phase.state))
      return { name, last: quote.last, change: quote.change, changePct: quote.changePct, quoteAt: quote.quoteAt, delayKind: quote.delayKind, delaySeconds: quote.delaySeconds, sessionState: phase.state, source: quote.providerInstanceId }
    } catch { return null }
    finally { timers.clearTimeout(timer) }
  }

  return {
    // 路由层超时随刷新档位走: 节拍越慢, 落在拍后半段的请求要等越久, 超时必须盖住这段等待
    routeTimeoutMs: () => routeTimeoutMs(state.get().preferences),
    // 探针预算必须由路由层按同一口径取: 先解析输入算出待测目标数, 再定这条请求的时限
    providerCheckTimeoutMs: input => probeBudgetMs(probeInput(input).groups),
    snapshot, providerCheck, configuration, operation: state.operation,
    demand(message) { assertLive(); demand.update(message) },
    async search(q, phase = 'local', signal) {
      assertLive()
      if (typeof q !== 'string' || [...q].length > 100) fail('INVALID_QUERY', '搜索词过长')
      const items = phase === 'remote' ? await catalog.remote(q, signal) : catalog.search(q)
      decorateWithMarketMeta(items)
      // 美股映射由适配器写入, 上限与过期在容器里保证, 这里不再扫全表
      return { items, catalogs: catalog.status(), routingRevision: state.get().routingRevision }
    },
    async kline(input, signal) {
      assertLive()
      const parsed = klineQuerySchema.safeParse(input)
      if (!parsed.success) fail('INVALID_PARAM', 'K线请求参数无效', 400)
      const { securityId: sid, period, limit, force } = parsed.data
      let exchange, code
      try { ({ exchange, code } = parseSecurityId(sid)) } catch { fail('INVALID_PARAM', '证券身份无效', 400) }
      const config = state.get()
      // 分时与日/周/月是两种上游, 各走各的路由: K 线来源不供分时时, 分时不该跟着一起死
      const capability = period === 'trend' ? 'trend' : 'kline'
      const { route, instance, routeEpoch } = selectRoute(capability, exchange)
      const { routingRevision } = config
      const trend = capability === 'trend'
      const usable = provider => provider && provider.enabled !== false && provider.budget?.requestsPerMinute !== null
      // 日周月保留环上的单次补救。分时可越过冷却中的配置来源，按同一环继续选择。
      const ring = [route.primaryInstanceId, ...route.fallbackInstanceIds], selectedIndex = ring.indexOf(instance.id)
      const next = trend ? [...ring.slice(selectedIndex + 1), ...ring.slice(0, selectedIndex)] : [router.nextInRing(route.id, instance.id)]
      const fallbacks = next.map(id => config.providers.find(p => p.id === id)).filter(usable)
      const request = { securityId: sid, market: exchange, code, period, adjust: 'qfq', limit, routingRevision }
      const assertRoute = epoch => {
        if (stopped || routingRevision !== state.get().routingRevision || router.select(capability, exchange).routeEpoch !== epoch) fail('ROUTE_CONFLICT', `${trend ? '分时' : 'K线'}来源已变化，请重新刷新`, 409)
      }
      const generationOf = (onMove = () => {}) => {
        let epoch = routeEpoch
        const assertCurrent = () => assertRoute(epoch)
        return {
          get epoch() { return epoch },
          assertCurrent,
          report(error) {
            assertCurrent()
            router.recordRound(route.id, error)
            const current = router.select(capability, exchange)
            if (current.routeEpoch !== epoch) {
              epoch = current.routeEpoch
              onMove(epoch, current.instance.id)
            }
          },
        }
      }
      const response = (result, epoch) => ({ ...result, source: result.providerInstanceId, revision: config.revision, serverEpoch, routingRevision, routeEpoch: epoch })
      if (trend) {
        const keyOfSelection = (epoch, instanceId) => ({ market: exchange, code, limit, securityId: sid, routeKey: `${serverEpoch}:${routingRevision}:${route.id}:${epoch}:${instanceId}` })
        const key = keyOfSelection(routeEpoch, instance.id)
        const result = await trendCache.fetch(key, signal, async (sharedSignal, moveTo) => {
          const generation = generationOf((epoch, id) => moveTo(keyOfSelection(epoch, id)))
          try {
            const data = await runWithFailover(capability, instance, fallbacks, request, sharedSignal, generation)
            generation.assertCurrent()
            await trendCache.put(key, data)
            return { ...data, routeEpoch: generation.epoch }
          } catch (error) {
            if (!sharedSignal.aborted) {
              generation.assertCurrent()
              error.routeEpoch = generation.epoch
            }
            throw error
          }
        }).catch(async error => {
          if (['CANCELLED', 'ROUTE_CONFLICT'].includes(error.code)) throw error
          const epoch = error.routeEpoch ?? routeEpoch
          assertRoute(epoch)
          const offline = await offlineTrend(key, error)
          if (!offline) throw error
          return { ...offline, routeEpoch: epoch }
        })
        assertRoute(result.routeEpoch)
        const sessionDate = result.offline ? result.sessionDate : trendSessionDate(exchange, result)
        return { ...response(result, result.routeEpoch), sessionDate }
      }
      const generation = generationOf()
      const keyOf = providerInstanceId => ({ providerInstanceId, market: exchange, period, code, limit, serverEpoch, routingRevision, routeEpoch: generation.epoch })
      if (force !== '1') {
        for (const cand of [instance, ...fallbacks]) {
          const cached = await klineCache.get(keyOf(cand.id))
          generation.assertCurrent()
          if (cached) return response(cached.payload, generation.epoch)
        }
      }
      const result = await runWithFailover(capability, instance, fallbacks, request, signal, generation)
      generation.assertCurrent()
      await klineCache.put(keyOf(result.providerInstanceId), result)
      generation.assertCurrent()
      return response(result, generation.epoch)
    },
    // 7×24 快讯: 不绑证券也不绑市场, 走 info 路由那一个来源。
    // 与 K 线同规走执行器(预算/冷却/超时都在里面), 但不参与任何行情降级判断
    // 板块云图: 只有建了 flow 路由的市场才有来源; 没路由说明这个市场根本没有板块数据,
    // 要明确告诉调用方, 不能回空表让它画一张看起来"市场全平"的空图
    async flow(input = {}, signal) {
      assertLive()
      const market = input.market
      const { routingRevision } = state.get()
      const route = state.get().routes.find(r => r.capability === 'flow' && r.market === market)
      if (!route) fail('NO_ROUTE', `${market} 暂无板块数据来源`, 422)
      const { instance } = selectRoute('flow', market)
      const result = await executor.run(instance, 'flow', { market, routingRevision }, { signal, deadline: deadlineOf(), beforeDispatch: () => {
        if (routingRevision !== state.get().routingRevision) fail('ROUTE_CONFLICT', '板块来源已变化，请重新刷新', 409)
        assertSourceReady('flow', instance.id, routingRevision)
      } })
      return { ...result, market, source: result.providerInstanceId, routingRevision, routeId: route.id }
    },
    async info(input = {}, signal) {
      assertLive()
      const { route, instance } = infoRoute()
      const { routingRevision } = state.get()
      const since = Number.isFinite(input.since) ? Number(input.since) : null
      const result = await executor.run(instance, 'info', { since }, { signal, deadline: deadlineOf(), beforeDispatch: () => {
        if (routingRevision !== state.get().routingRevision) fail('ROUTE_CONFLICT', '快讯来源已变化，请重新刷新', 409)
        assertSourceReady('info', instance.id, routingRevision)
      } })
      return { ...result, source: result.providerInstanceId, routingRevision, routeId: route.id }
    },
    async browse(input, signal) {
      assertLive()
      if (!MARKET_META[input.market]) fail('INVALID_REQUEST', '市场参数无效')
      if (signal?.aborted) fail('CANCELLED', '浏览请求已取消', 503)
      const { routingRevision } = state.get()
      // 冷目录和过期目录优先同步，指数只装饰已就绪的首页。
      // 过期但可用的目录照常返回, 只是要带上 stale 让界面能说明新旧
      const { stale, ...data } = await catalog.browse(input)
      const assertDirectory = () => {
        if (signal?.aborted) fail('CANCELLED', '浏览请求已取消', 503)
        if (routingRevision !== state.get().routingRevision) fail('ROUTE_CONFLICT', '目录路由已变化', 409)
      }
      assertDirectory()
      const index = MARKET_INDEX[input.market]
      const overview = index && data.complete && data.items.length && !data.syncError && !data.syncing && !stale && !(Number(input.offset) > 0) ? await browseOverview(index, signal) : null
      assertDirectory()
      return { ...data, ...(stale ? { stale: true } : {}), overview, catalogs: catalog.status(), routingRevision, serverEpoch }
    },
    async sync(input, signal) {
      assertLive()
      if (!MARKET_META[input.market] || input.expectedRoutingRevision !== state.get().routingRevision) fail('ROUTE_CONFLICT', '目录路由已变化', 409)
      if (signal?.aborted) fail('CANCELLED', '目录同步请求已取消', 503)
      const capabilities = ['catalog', 'calendar'].filter(capability => state.get().routes.some(route => route.capability === capability && route.market === input.market))
      if (!capabilities.length) fail('NO_ROUTE', '该市场未配置目录或日历来源', 422)
      return catalog.requestSync(input.market, capabilities)
    },
    async watchlist(operation) {
      assertLive()
      // 拒绝跨端点借用同名动作，台账沿用自选动作的既有键。
      if (['configuration', 'preferences', 'credential', 'trend-routes'].includes(operation.action)) fail('INVALID_OPERATION', '自选操作参数无效')
      return state.accept(operation, async () => {
        const result = await watchlist.execute(operation)
        if (operation.action === 'remove' && operation.payload?.securityId) collector.prune(operation.payload.securityId)
        collector.reconcile(); return result
      })
    },
    async credential(input) {
      assertLive()
      if (input.expectedServerEpoch !== undefined && input.expectedServerEpoch !== serverEpoch) fail('REVISION_CONFLICT', '服务已重启，请核对凭据状态', 409)
      return state.accept({ operationId: input.operationId ?? randomUUID(), action: 'credential', payload: { ref: input.ref, value: input.value, expectedRoutingRevision: input.expectedRoutingRevision } }, () => writeCredential(input))
    },
    // 组合导出: 只读快照, 不占写队列; 凭据与数据源配置不在控制记录里, 天然不会泄漏
    exportPortfolio() {
      assertLive()
      return exportPortfolio(state.get())
    },
    // 组合导入: 文件解析与合并由 portfolio.mjs 的纯函数完成, 这里只负责把它交给同一条写队列落库
    async mergePortfolio(file) {
      assertLive()
      const operation = { operationId: randomUUID(), expectedRevision: state.get().revision, action: 'portfolio', payload: {} }
      // 回执在 updater 外捕获: 写队列只吃"新控制记录", 差异计数得单独带出来
      const receipt = { added: 0, updated: 0, unchanged: 0, addedIds: [], updatedIds: [] }
      const merged = await state.accept(operation, async () => {
        const result = state.mutate(operation, current => {
          const next = mergePortfolio(current, file)
          Object.assign(receipt, next.receipt)
          return next.control
        })
        collector.reconcile(); return result
      })
      return { ...merged, receipt }
    },
    async preferences(operation) {
      assertLive()
      const parsed = preferencesSchema.partial().safeParse(operation.payload)
      if (!parsed.success) fail('INVALID_PREFERENCES', '显示偏好无效')
      // partial 会给缺省键补默认值, 合并时只取本次提交的键, 否则半更新会把另一项重置成默认
      const submitted = operation.payload && typeof operation.payload === 'object' ? operation.payload : {}
      const patch = Object.fromEntries(Object.entries(parsed.data).filter(([key, value]) => Object.hasOwn(submitted, key) && value !== undefined))
      const write = { ...operation, action: 'preferences' }
      return state.accept(write, async () => {
        const result = await state.mutate(write, current => ({ ...current, preferences: { ...current.preferences, ...patch } }))
        collector.reconcile(); return result
      })
    },
    async refresh(input = {}, signal) {
      assertLive()
      if (input.expectedRoutingRevision !== undefined && input.expectedRoutingRevision !== state.get().routingRevision) fail('ROUTE_CONFLICT', '路由配置已变化', 409)
      const submitted = input.securities === undefined ? undefined : refreshSecuritiesSchema.safeParse(input.securities)
      if (submitted && !submitted.success) {
        const [first] = submitted.error.issues, path = first.path.length ? first.path.join('.') : '根'
        fail('INVALID_REFRESH', `刷新证券参数无效：${path} ${first.message}`, 400)
      }
      let quotes
      try { quotes = await collector.refresh(submitted?.data, { signal, automatic: input.automatic === true, deadline: deadlineOf() }) } catch (e) {
        // peek 刷新失败时 collector 里还留着带 lastError 的条目(否则详情只剩"等待报价");
        // 常驻快照按自选过滤会顺手删掉它, 这里在快照构造前抓一份只随本次错误下发的报价。
        const failed = e.quotes ?? collector.entries()
        e.snapshot = { ...snapshot(), quotes: failed }
        throw e
      }
      // peek 报价只随本次响应下发, 不进常驻快照: 详情关闭后服务端不再保留任何非自选报价
      return { ...snapshot(), quotes }
    },
    async routeSelection(input, signal) {
      assertLive()
      const config = state.get(), route = config.routes.find(r => r.id === input.routeId)
      if (!route || input.target !== 'primary' || input.expectedRoutingRevision !== config.routingRevision) fail('ROUTE_CONFLICT', '路由配置已变化', 409)
      const { routingRevision } = config
      const instance = config.providers.find(p => p.id === route.primaryInstanceId)
      const assertCurrent = () => {
        if (routingRevision !== getControl().routingRevision || router.selections()[route.id]?.routeEpoch !== input.expectedRouteEpoch) fail('ROUTE_CONFLICT', '来源已变化', 409)
      }
      const beforeDispatch = () => {
        assertCurrent()
        assertSourceReady(route.capability, instance.id, routingRevision)
      }
      registry.validate(instance, route)
      beforeDispatch()
      // 回切前按路由自身的能力探测一次。
      let checked
      try {
        checked = await executor.run(instance, route.capability, { market: route.market }, { probe: true, foregroundProbe: true, signal, beforeDispatch })
      } catch (e) {
        if (signal?.aborted) throw e
        assertCurrent()
        coolOnError(route.capability, instance.id, routingRevision, e)
        throw e
      }
      beforeDispatch()
      if (checked?.status !== 'ready' || checked.capability !== route.capability) fail('CHECK_REQUIRED', '主源未就绪', 422)
      router.switchPrimary(route.id, input.expectedRouteEpoch)
      return snapshot()
    },
    close() {
      if (closing) return closing
      stopped = true
      closing = (async () => {
        recoveryLoop?.stop(); demand.dispose(); trendCache.dispose(); executor.dispose()
        // 先截断新受理；凭据提交和控制写的收尾仍可能访问 collector、控制域。
        await state.drain(); await recoveryLoop?.idle?.()
        collector.dispose(); await catalog.dispose(); await ensuring; await state.close()
      })()
      return closing
    },
  }
}
