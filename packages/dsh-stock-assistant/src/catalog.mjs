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
const MANUAL_SYNC_COOLDOWN_MS = 30 * 1000
// 连续失败按倍数退避: 目录是日级数据, 失败后从 30 秒开始退, 退到 1 小时就该停手, 等窗口过去再试
const AUTO_SYNC_BACKOFF_MAX_MS = 60 * 60 * 1000
const autoSyncDelay = failures => Math.min(AUTO_SYNC_RETRY_MS * 2 ** Math.max(0, (failures || 1) - 1), AUTO_SYNC_BACKOFF_MAX_MS)
// 逐页同步的间隔: 日级数据不赶时间, 慢一点换上游不翻脸
const PAGE_INTERVAL_MS = 1000
// 单次同步的页数硬上限: 正常由来源报告总数收尾, 这里只防「永远说没翻完」的来源拖死后台
const MAX_SYNC_PAGES = 100
// 构建快照的有效期: 超过这个时间的半成品不再续, 从头重建, 避免拿着几天前的断点拼一份错目录
const BUILD_TTL = 15 * 60 * 1000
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
export function createCatalog({ state, getControl = state.get, router, executor, now = Date.now, changed = () => {}, timers = globalThis, isPaged = () => false }) {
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
        if (map.get(key) === current) {
          map.delete(key)
          if (map === flights && !stopped && !controller.signal.aborted) changed()
        }
      })
      map.set(key, flight)
      activeFlights.add(flight)
    }
    // 无调用方信号的是宿主任务，只需持有一个等待者，POST 和浏览可反复认领同一任务。
    if (!signal) return flight.owner ??= joinFlight(flight)
    return joinFlight(flight, signal)
  }
  const recordCache = new Map()
  function records(kind) {
    const revision = getControl().routingRevision, version = state.cache.version
    const prior = recordCache.get(kind)
    if (prior?.revision === revision && prior.version === version) return prior.result
    const latest = new Map()
    for (const [, cache] of state.cache.entries()) {
      if (!cache || cache.kind !== kind || cache.payload?.routingRevision !== revision || !Array.isArray(cache.payload.items) || kind === 'catalog' && cache.payload.items.some(s => !securitySchema.safeParse(s).success) || kind === 'calendar' && cache.payload.items.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d?.date) || typeof d.isOpen !== 'boolean')) continue
      const market = cache.payload.market
      if (!latest.has(market) || cache.fetchedAt >= latest.get(market).fetchedAt) latest.set(market, cache)
    }
    const result = [...latest.values()]
    recordCache.set(kind, { revision, version, result })
    return result
  }
  // 构建中的快照不进正式目录索引: 半成品只用来给首次浏览顶上首页
  function builds() {
    const config = getControl(), result = []
    for (const [, cache] of state.cache.entries()) {
      if (cache?.kind !== 'catalog-build' || cache.payload?.routingRevision !== config.routingRevision || !Array.isArray(cache.payload?.items) || typeof cache.payload.market !== 'string') continue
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
  const pausePage = signal => new Promise((resolve, reject) => {
    const timer = timers.setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve() }, PAGE_INTERVAL_MS)
    const onAbort = () => { timers.clearTimeout(timer); reject(cancelled()) }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.('abort', onAbort, { once: true })
  })
  const flightKey = (market, capability) => `${getControl().routingRevision}:${market}:${capability}`
  const attemptOf = (market, capability) => {
    const attempt = syncAttempts.get(`${capability}:${market}`)
    return attempt?.revision === getControl().routingRevision ? attempt : null
  }
  const retryWait = (attempt, automatic) => {
    if (!attempt) return 0
    const delay = attempt.ok ? (automatic ? 0 : MANUAL_SYNC_COOLDOWN_MS)
      : Math.max(attempt.error.retryAfterMs || 0, automatic ? autoSyncDelay(attempt.failures) : 0)
    return Math.max(0, attempt.at + delay - now())
  }
  const incomplete = message => fail('INCOMPLETE_CATALOG', message, 502)
  const freshBuild = cache => cache?.kind === 'catalog-build' && cache.payload.routingRevision === getControl().routingRevision && now() - cache.payload.startedAt < BUILD_TTL
  async function syncPages(instance, request, sharedSignal, assertRevision) {
    const { market, routingRevision } = request
    const official = `catalog:${instance.id}:${market}`, staging = `build:${official}`
    const checkpoint = state.cache.get(staging)
    let build = freshBuild(checkpoint) ? checkpoint.payload : null
    let restarted = build?.restarted ?? false
    let seen = new Set(build?.items.map(s => s.id))
    for (let calls = 0; calls < MAX_SYNC_PAGES; calls++) {
      sharedSignal.throwIfAborted(); assertRevision()
      const assertFresh = () => {
        assertRevision()
        if (build && now() - build.startedAt >= BUILD_TTL) incomplete('构建的目录已过期，请从首页重新同步')
      }
      assertFresh()
      const cursor = build?.cursor ?? 0
      const page = await executor.run(instance, 'catalog', { ...request, cursor, total: build?.total }, { signal: sharedSignal, beforeDispatch: assertFresh })
      sharedSignal.throwIfAborted(); assertFresh()
      if (!Number.isSafeInteger(page?.total) || page.total < 0 || !Array.isArray(page.items)) fail('BAD_PAYLOAD', '目录页缺少可信总数或证券列表', 502)
      if (build && page.total !== build.total) {
        await state.cache.delete(staging)
        if (restarted) incomplete('来源总数连续变化，目录未发布')
        restarted = true; build = null; seen = new Set()
        await pausePage(sharedSignal)
        continue
      }
      const { items, total } = page
      if (items.some(s => !securitySchema.safeParse(s).success || s.exchange !== market)) fail('BAD_PAYLOAD', '目录来源返回不受支持的证券身份', 502)
      const width = build?.width ?? items.length, count = seen.size + items.length
      const ids = new Set(items.map(s => s.id))
      // 所有条件检查通过后才接纳整页: 短页、重页、空页一律不能推进断点。
      // 短页判定用首轮宽度当基准: 上游按固定页宽分页, 最后一页之外给不满就是被截断了。
      // valid 由适配器给出, 分页与单页模式都必须产出 —— 它承载的是"行数够但身份不合规"这类
      // 本层看不见的失效(上游混入别的市场的行, 被适配器丢掉了)
      if (page.valid === false || ids.size !== items.length || items.some(s => seen.has(s.id)) || items.length !== Math.min(width, total - seen.size) || !items.length && (total !== 0 || cursor !== 0) || (page.complete === true) !== (count === total)) incomplete('来源未返回完整且不重复的目录页')
      const accepted = [...(build?.items ?? []), ...items]
      if (page.complete === true) {
        await state.cache.put(official, { kind: 'catalog', source: instance.id, fetchedAt: now(), payload: { routingRevision, market, complete: true, total, items: accepted } })
        await state.cache.delete(staging)
        return accepted.length
      }
      if (cursor + 1 >= MAX_SYNC_PAGES) break
      for (const id of ids) seen.add(id)
      build = { routingRevision, market, items: accepted, cursor: cursor + 1, width, total, startedAt: build?.startedAt ?? now(), restarted }
      await state.cache.put(staging, { kind: 'catalog-build', source: instance.id, fetchedAt: now(), payload: build })
      await pausePage(sharedSignal)
    }
    await state.cache.delete(staging)
    incomplete('目录超过单轮分页上限，未发布')
  }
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
          if (capability === 'catalog' && isPaged(selected.instance)) {
            const count = await syncPages(selected.instance, request, sharedSignal, assertRevision)
            setBounded(syncAttempts, `${capability}:${market}`, { ok: true, at: now(), revision }, SYNC_ATTEMPT_LIMIT)
            return { capability, ok: true, count, complete: true }
          }
          const batch = await executor.run(selected.instance, capability, request, { signal: sharedSignal, beforeDispatch: assertRevision })
          sharedSignal.throwIfAborted()
          assertRevision()
          if (!Array.isArray(batch.items) || capability === 'catalog' && batch.items.some(s => !securitySchema.safeParse(s).success || s.exchange !== market) || capability === 'calendar' && batch.items.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || typeof d.isOpen !== 'boolean')) fail('BAD_PAYLOAD', '来源返回不受支持的证券身份', 502)
          const items = batch.items
          if (capability === 'calendar' && batch.complete === false) fail('INCOMPLETE_CALENDAR', '来源未返回完整交易日历，未更新缓存', 502)
          // valid 与分页分支同义: 适配器丢弃过身份不合规的行时, 行数看起来可能仍对得上,
          // 但它已经是残缺目录, 不能写进正式快照
          if (capability === 'catalog' && (batch.valid === false || batch.complete !== true || new Set(items.map(s => s.id)).size !== items.length || batch.total !== undefined && items.length !== batch.total)) incomplete('来源未返回完整且不重复的目录，未更新缓存')
          await state.cache.put(`${capability}:${selected.instance.id}:${market}`, { kind: capability, source: selected.instance.id, fetchedAt: now(), payload: { routingRevision: revision, market, complete: batch.complete ?? true, items } })
          if (capability === 'calendar') marketStateCache.clear()
          setBounded(syncAttempts, `${capability}:${market}`, { ok: true, at: now(), revision, failures: 0 }, SYNC_ATTEMPT_LIMIT)
          return { capability, ok: true, count: items.length }
        } catch (e) {
          sharedSignal.throwIfAborted()
          const error = { code: e.code ?? 'NETWORK', message: e.message, ...(Number.isFinite(e.retryAfterMs) && e.retryAfterMs > 0 ? { retryAfterMs: e.retryAfterMs } : {}) }
          if (getControl().routingRevision === revision) setBounded(syncAttempts, `${capability}:${market}`, { ok: false, at: now(), revision, failures: (attemptOf(market, capability)?.failures ?? 0) + 1, error }, SYNC_ATTEMPT_LIMIT)
          return { capability, ok: false, error }
        }
      }))
    }
    return status
  }
  const currentFlight = (market, capability) => {
    const flight = flights.get(flightKey(market, capability))
    return flight && !flight.controller.signal.aborted ? flight : null
  }
  const startBackground = (market, capability) => {
    if (!currentFlight(market, capability)?.owner) sync(market, [capability]).catch(() => {})
  }
  const latestBuild = market => builds().filter(b => b.payload.market === market && freshBuild(b)).sort((a, b) => b.fetchedAt - a.fetchedAt)[0]
  const officialOf = (market, capability) => records(capability).find(r => r.payload.market === market)
  const viewOf = (market, capability, official, build) => {
    const attempt = attemptOf(market, capability), syncing = !!currentFlight(market, capability)
    // 失败原因不能只在"没在重试"时可见: 自动重试期间 syncing 恒为真, 界面就只剩一句"同步中",
    // 用户看不到"来源不可达"这种决定性信息, 只能一直等。所以本轮的失败要跟着 syncing 一起报
    const failed = attempt?.ok === false
    return {
      market, capability, source: build?.source ?? official?.source ?? getControl().routes?.find(r => r.market === market && r.capability === capability)?.primaryInstanceId ?? null,
      complete: official?.payload.complete === true, fetchedAt: official?.fetchedAt ?? null,
      stale: !!official && now() - official.fetchedAt >= (capability === 'calendar' ? CALENDAR_TTL : CATALOG_TTL),
      syncing, progress: build ? { loaded: build.payload.items.length, total: build.payload.total } : null,
      syncError: failed ? attempt.error : null, syncAttemptAt: failed ? attempt.at : null,
      // 重试中不带等待毫秒: 那会让界面以为"再过 N 秒就好", 而实际要等的是源恢复
      retryAfterMs: failed && !syncing ? retryWait(attempt, false) : 0,
    }
  }
  return {
    search,
    requestSync(market, capabilities) {
      return capabilities.map(capability => {
        const attempt = attemptOf(market, capability)
        const wait = retryWait(attempt, false)
        if (!currentFlight(market, capability) && wait > 0) return { capability, ok: false, error: { ...(attempt.ok ? { code: 'COOLDOWN', message: '刚同步过，请稍后再试' } : attempt.error), retryAfterMs: wait } }
        startBackground(market, capability)
        return { capability, ok: true, pending: true }
      })
    },
    async browse({ market, offset, limit }) {
      const official = officialOf(market, 'catalog'), build = latestBuild(market)
      if ((!official || official.payload.complete !== true || build || now() - official.fetchedAt >= CATALOG_TTL) && !retryWait(attemptOf(market, 'catalog'), true)) startBackground(market, 'catalog')
      const rows = [...(official?.payload.items ?? build?.payload.items ?? [])].sort((a, b) => a.code.localeCompare(b.code))
      const start = Math.max(0, Math.trunc(Number(offset) || 0)), size = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)))
      return { ...viewOf(market, 'catalog', official, build), total: rows.length, items: rows.slice(start, start + size) }
    },
    resolve(id) {
      const cached = indexOf().byId.get(id)
      if (cached) return cached
      const market = id.split(':', 1)[0]
      if (!officialOf(market, 'catalog')) {
        const partial = latestBuild(market)?.payload.items.find(s => s.id === id)
        if (partial) return partial
      }
      const candidate = candidates.get(id)
      return candidate && candidate.until > now() && candidate.revision === getControl().routingRevision ? candidate.security : null
    },
    status() {
      const keys = new Set(), revision = getControl().routingRevision
      for (const capability of ['catalog', 'calendar']) for (const c of records(capability)) keys.add(`${capability}:${c.payload.market}`)
      for (const b of builds()) if (freshBuild(b)) keys.add(`catalog:${b.payload.market}`)
      for (const [key, attempt] of syncAttempts) if (attempt.revision === revision) keys.add(key)
      for (const [key, flight] of flights) {
        const [rev, market, capability] = key.split(':')
        if (rev === String(revision) && !flight.controller.signal.aborted) keys.add(`${capability}:${market}`)
      }
      return [...keys].map(key => {
        const [capability, market] = key.split(':')
        return viewOf(market, capability, officialOf(market, capability), capability === 'catalog' && latestBuild(market))
      })
    },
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
    async ensure(signal, markets) {
      const wanted = new Set(markets)
      for (const route of getControl().routes.filter(r => r.capability === 'calendar' && wanted.has(r.market))) {
        if (signal?.aborted) throw cancelled()
        const instance = getControl().providers.find(p => p.id === route.primaryInstanceId)
        if (instance?.enabled === false || instance?.budget?.requestsPerMinute === null || retryWait(attemptOf(route.market, 'calendar'), true)) continue
        const cache = officialOf(route.market, 'calendar'), today = marketDate(route.market, now())
        if (!cache || now() - cache.fetchedAt >= CALENDAR_TTL || !cache.payload.items.some(day => day.date === today)) await sync(route.market, ['calendar'], signal)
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
    // 连续失败退避可被用例直接核对: 限流期自动同步不能越试越密
    __testing: { autoSyncDelay },
    async dispose() {
      stopped = true
      const pending = [...activeFlights]
      for (const flight of pending) flight.controller.abort(cancelled())
      candidates.clear(); searchCache.clear()
      await Promise.allSettled(pending.map(flight => flight.job))
    },
  }
}
