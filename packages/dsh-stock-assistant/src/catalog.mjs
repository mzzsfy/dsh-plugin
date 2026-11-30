import { securitySchema } from './schemas.mjs'
import { StockError, fail, marketDate, marketStateOf } from './market-model.mjs'
const DAY = 24 * 60 * 60 * 1000
const SEARCH_TTL = 60 * 1000
const SEARCH_CACHE_LIMIT = 64
const SEARCH_FLIGHT_LIMIT = 32
const CANDIDATE_TTL = 5 * 60 * 1000
const CANDIDATE_LIMIT = 200
// 同步失败后自动重试的间隔: 失败原因(缺路由/来源不可达)不会在一秒内自愈, 每次浏览都重试等于打上游;
// 用户仍可从设置页或浏览页手动重试
const AUTO_SYNC_RETRY_MS = 30 * 1000
const SYNC_ATTEMPT_LIMIT = 64
// 目录一天、日历一周过期: 过期数据仍可展示, 但浏览/后台预热要重新同步, 不能一直吃旧快照
const CATALOG_TTL = DAY, CALENDAR_TTL = 7 * DAY
// 市场状态只随分钟粒度的时段边界变化; 5 秒短缓存挡掉采集热路径的重复全量扫描
const MARKET_STATE_TTL = 5 * 1000
const MARKET_STATE_CACHE_LIMIT = 64
// 有界写入: Map 迭代序即插入序, 超限淘汰最早条目, 保证长跑内存不随查询次数增长
export function setBounded(map, key, value, limit) {
  map.set(key, value)
  while (map.size > limit) map.delete(map.keys().next().value)
  return map
}
const cancelled = () => new StockError('CANCELLED', '操作已取消', 503)
function joinFlight(flight, signal) {
  const shared = flight.controller.signal
  const waiting = signal ? AbortSignal.any([signal, shared]) : shared
  flight.waiters++
  let onAbort, released = false
  const release = () => {
    if (released) return
    released = true
    waiting.removeEventListener('abort', onAbort)
    if (--flight.waiters === 0 && !flight.settled) flight.controller.abort(cancelled())
  }
  return Promise.race([flight.job, new Promise((_, reject) => {
    onAbort = () => { reject(waiting.reason instanceof StockError ? waiting.reason : cancelled()); release() }
    waiting.addEventListener('abort', onAbort, { once: true })
    if (waiting.aborted) onAbort()
  })]).finally(release)
}

const shiftDate = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)
export function createCatalog({ state, getControl = state.get, router, executor, now = Date.now, changed = () => {} }) {
  const flights = new Map(), candidates = new Map(), searchCache = new Map(), searchFlights = new Map(), marketStateCache = new Map(), syncAttempts = new Map()
  let stopped = false
  const activeFlights = new Set()
  function share(map, key, signal, work) {
    if (stopped || signal?.aborted) return Promise.reject(signal?.reason instanceof StockError ? signal.reason : cancelled())
    let flight = map.get(key)
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController()
      flight = { controller, waiters: 0, settled: false, job: null }
      const current = flight
      flight.job = Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return work(controller.signal)
      }).finally(() => {
        current.settled = true
        activeFlights.delete(current)
        if (map.get(key) === current) map.delete(key)
      })
      map.set(key, flight)
      activeFlights.add(flight)
    }
    return joinFlight(flight, signal)
  }
  function records(kind) {
    const config = getControl(), result = []
    for (const [, cache] of state.cache.entries()) {
      // 缓存表可能残留空记录(历史 update 语义写坏), 一条坏数据不能拖死整轮报价
      if (!cache || cache.kind !== kind || cache.payload?.routingRevision !== config.routingRevision || !Array.isArray(cache.payload?.items) || kind === 'catalog' && cache.payload.items.some(s => !securitySchema.safeParse(s).success) || kind === 'calendar' && cache.payload.items.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || typeof d.isOpen !== 'boolean')) continue
      result.push(cache)
    }
    return result
  }
  // 整表展平与校验按"路由版本 + 缓存版本"记忆化: 一次搜索的 82% 成本是重复 zod 校验与建表,
  // 目录本身只在 sync 写缓存时变, 缓存版本就是最直接的失效信号
  let index = null
  const indexOf = () => {
    // 版本号是缓存的私有扩展: 传裸 Map 的调用方(基准/夹具)会静默失去失效能力, 宁可早炸
    if (typeof state.cache.version !== 'number') fail('CACHE_CONTRACT', '目录缓存缺版本号', 500)
    const version = `${getControl().routingRevision}:${state.cache.version}`
    if (index?.version === version) return index.value
    const byId = new Map()
    // 同 id 后写者胜: 与缓存写入顺序一致, 换主源后新缓存必须盖掉旧的
    for (const cache of records('catalog')) for (const s of cache.payload.items) byId.set(s.id, s)
    index = { version, value: { items: [...byId.values()], byId } }
    return index.value
  }
  function search(q, limit = 20) {
    const query = q.trim().toLowerCase()
    if (!query) return []
    // 代码大小写不敏感: 美股代码全大写, 逐字比较会让本地目录搜不到 aapl/apple
    const score = s => { const code = s.code.toLowerCase(), name = s.officialName.toLowerCase(); return code === query ? 0 : name === query ? 1 : code.startsWith(query) ? 2 : name.includes(query) ? 3 : s.cnspell?.toLowerCase().startsWith(query) ? 4 : 99 }
    return indexOf().items.map(s => ({ s, rank: score(s) })).filter(r => r.rank < 99).sort((a, b) => a.rank - b.rank || a.s.id.localeCompare(b.s.id)).slice(0, limit).map(r => r.s)
  }
  function rememberCandidates(items, revision) {
    const at = now()
    for (const [id, candidate] of candidates) if (candidate.until <= at) candidates.delete(id)
    for (const security of items) {
      candidates.delete(security.id)
      setBounded(candidates, security.id, { security, until: at + CANDIDATE_TTL, revision }, CANDIDATE_LIMIT)
    }
  }
  // 目录同步走闭包: 挂在返回对象上时 this.sync 一旦被解构或换绑就丢 this
  const sync = async (market, capabilities = ['catalog', 'calendar'], signal) => {
    const revision = getControl().routingRevision
    const assertRevision = () => { if (getControl().routingRevision !== revision) fail('ROUTE_CONFLICT', '来源已变化，旧目录已丢弃', 409) }
    const status = []
    for (const capability of capabilities) {
      assertRevision()
      const key = `${revision}:${market}:${capability}`
      status.push(await share(flights, key, signal, async sharedSignal => {
        try {
          assertRevision()
          const selected = router.select(capability, market)
          const today = marketDate(market, now())
          const request = { market, routingRevision: revision, startDate: shiftDate(today, -7), endDate: shiftDate(today, 45) }
          const batch = await executor.run(selected.instance, capability, request, { signal: sharedSignal, beforeDispatch: assertRevision })
          sharedSignal.throwIfAborted()
          assertRevision()
          if (!Array.isArray(batch.items) || capability === 'catalog' && batch.items.some(s => !securitySchema.safeParse(s).success || s.exchange !== market) || capability === 'calendar' && batch.items.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || typeof d.isOpen !== 'boolean')) fail('BAD_PAYLOAD', '目录来源返回不受支持的证券身份', 502)
          const items = batch.items
          if (capability === 'catalog' && batch.complete !== true) fail('INCOMPLETE_CATALOG', '来源未返回完整目录，未更新目录缓存', 502)
          await state.cache.put(`${capability}:${selected.instance.id}:${market}`, { kind: capability, source: selected.instance.id, fetchedAt: now(), payload: { routingRevision: revision, market, complete: batch.complete ?? true, items } })
          if (capability === 'calendar') marketStateCache.clear()
          setBounded(syncAttempts, `${capability}:${market}`, { ok: true, at: now(), revision }, SYNC_ATTEMPT_LIMIT)
          changed()
          return { capability, ok: true, count: items.length }
        } catch (e) {
          sharedSignal.throwIfAborted()
          const error = { code: e.code, message: e.message }
          if (getControl().routingRevision === revision) setBounded(syncAttempts, `${capability}:${market}`, { ok: false, at: now(), revision, error }, SYNC_ATTEMPT_LIMIT)
          return { capability, ok: false, error }
        }
      }))
    }
    return status
  }
  return {
    search,
    async browse({ market, offset, limit }) {
      // 缓存缺失不再报错甩给用户: 返回 syncing 态并触发后台同步(sync 内部 flights 去重), 同步后为空是合法状态。
      // 失败要带出口: 只回 syncing 会让"首次同步中"永远挂着, 用户既不知道失败也没有重试入口。
      const cached = records('catalog').filter(c => c.payload.market === market)
      const attempt = syncAttempts.get(`catalog:${market}`)
      const failed = attempt?.ok === false && attempt.revision === getControl().routingRevision
      const due = !failed || now() - attempt.at >= AUTO_SYNC_RETRY_MS
      const newest = Math.max(...cached.map(c => c.fetchedAt)), stale = now() - newest > CATALOG_TTL
      if (due && stale) sync(market, ['catalog']).catch(() => {})
      if (!cached.length) return { syncing: true, syncError: failed ? attempt.error : null, syncAttemptAt: failed ? attempt.at : null, total: 0, items: [] }
      const securities = indexOf().items.filter(s => s.exchange === market).sort((a, b) => a.code.localeCompare(b.code))
      const start = Math.max(0, Math.trunc(Number(offset) || 0)), size = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)))
      return { total: securities.length, items: securities.slice(start, start + size), ...(stale ? { stale: true } : {}) }
    },
    resolve(id) {
      const cached = indexOf().byId.get(id)
      if (cached) return cached
      const candidate = candidates.get(id)
      return candidate && candidate.until > now() && candidate.revision === getControl().routingRevision ? candidate.security : null
    },
    status: () => records('catalog').map(c => ({ source: c.source, fetchedAt: c.fetchedAt, complete: c.payload.complete, stale: now() - c.fetchedAt > (c.kind === 'calendar' ? CALENDAR_TTL : CATALOG_TTL) })),
    async remote(q, signal) {
      if (stopped || signal?.aborted) throw cancelled()
      const { routingRevision: revision, routes } = getControl(), key = `${revision}:${q.trim().toLowerCase()}`
      const cached = searchCache.get(key)
      if (cached && cached.until > now() && cached.catalogVersion === state.cache.version) {
        rememberCandidates(cached.items, revision)
        return cached.items
      }
      const searchRoutes = routes.filter(r => r.capability === 'search')
      if (!searchRoutes.length) {
        if (!records('catalog').length) fail('CATALOG_NOT_READY', '目录未就绪，请先在设置中配置目录来源或搜索来源并同步', 422)
        return search(q)
      }
      if (!searchFlights.has(key) && searchFlights.size >= SEARCH_FLIGHT_LIMIT) fail('RATE_LIMIT', '搜索繁忙，请稍后重试', 429, { retryable: true })
      const assertRevision = () => { if (getControl().routingRevision !== revision) fail('ROUTE_CONFLICT', '搜索路由已变化', 409) }
      return share(searchFlights, key, signal, async sharedSignal => {
        assertRevision()
        const assignments = new Map()
        for (const { market } of searchRoutes) {
          const { instance } = router.select('search', market)
          const entry = assignments.get(instance.id) || { instance, markets: new Set() }
          entry.markets.add(market); assignments.set(instance.id, entry)
        }
        const batches = await Promise.allSettled([...assignments.values()].map(async ({ instance, markets }) => ({ markets, batch: await executor.run(instance, 'search', { q, limit: 20, market: null, routingRevision: revision }, { signal: sharedSignal, beforeDispatch: assertRevision }) })))
        sharedSignal.throwIfAborted()
        assertRevision()
        const results = new Map(search(q).map(s => [s.id, s]))
        let limited = false
        for (const settled of batches) {
          if (settled.status === 'rejected') {
            if (settled.reason?.code !== 'RATE_LIMIT') throw settled.reason
            limited = true
            continue
          }
          const { markets, batch } = settled.value
          for (const s of batch.items) {
            if (!securitySchema.safeParse(s).success) fail('BAD_PAYLOAD', '来源返回不受支持的证券身份', 502)
            if (markets.has(s.exchange)) results.set(s.id, s)
          }
        }
        const items = [...results.values()].slice(0, 20)
        rememberCandidates(items, revision)
        if (!limited) setBounded(searchCache, key, { items, until: now() + SEARCH_TTL, catalogVersion: state.cache.version }, SEARCH_CACHE_LIMIT)
        return items
      })
    },
    // 内存占用可观测: 长跑核对缓存不越界
    stats: () => ({ searchCache: searchCache.size, candidates: candidates.size, searchFlights: searchFlights.size, syncFlights: flights.size, syncAttempts: syncAttempts.size }),
    async ensure() {
      for (const route of getControl().routes.filter(r => ['catalog', 'calendar'].includes(r.capability))) {
        if (getControl().providers.find(p => p.id === route.primaryInstanceId)?.budget.requestsPerMinute === null) continue
        const caches = records(route.capability).filter(c => c.payload.market === route.market)
        const cache = caches[0]
        const today = marketDate(route.market, now())
        const ttl = route.capability === 'calendar' ? CALENDAR_TTL : CATALOG_TTL
        const missing = !cache || now() - cache.fetchedAt > ttl || route.capability === 'calendar' && !cache.payload.items.some(day => day.date === today)
        if (missing) await sync(route.market, [route.capability])
      }
    },
    sync,
    marketState(market) {
      const at = now(), date = marketDate(market, at), revision = getControl().routingRevision
      const key = `${market}:${date}:${revision}`
      const cached = marketStateCache.get(key)
      if (cached && at - cached.at < MARKET_STATE_TTL) return { ...cached.value }
      // 没同步过日历就按市场自身时段判断(仍给 nextAt, 休市不再按秒轮询); 有日历时以日历(含节假日)为准
      const days = new Map()
      for (const cache of records('calendar')) if (cache.payload.market === market) for (const day of cache.payload.items) days.set(day.date, day.isOpen)
      const value = marketStateOf(market, at, days)
      marketStateCache.set(key, { at, value })
      while (marketStateCache.size > MARKET_STATE_CACHE_LIMIT) marketStateCache.delete(marketStateCache.keys().next().value)
      return { ...value }
    },
    async dispose() {
      stopped = true
      const pending = [...activeFlights]
      for (const flight of pending) flight.controller.abort(cancelled())
      candidates.clear(); searchCache.clear()
      await Promise.allSettled(pending.map(flight => flight.job))
    },
  }
}
