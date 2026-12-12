import { marketDate, StockError } from './market-model.mjs'
// 数据日期取最后一根分时的时间，避免把盘前收到的上个交易日数据当成当天数据。
const windowKeyOf = ({ market, code, limit, routeKey = '' }) => `trend:${market}:${code}:${limit}:${routeKey}`
// 离线缓存不按路由代次拆分: 当天真实分时换源后仍是同一只股票的有效兜底
const cacheKeyOf = ({ market, code, limit }) => `trend:${market}:${code}:${limit}`
const TREND_INTERVAL_MS = 60 * 1000
const MAX_WINDOWS = 1024
const cancelled = () => new StockError('CANCELLED', '分时请求已取消', 503)
const cooling = retryAfterMs => new StockError('RATE_LIMIT', '分时尚未到刷新时间', 429, { retryable: true, retryAfterMs })
export function trendSessionDate(market, payload) {
  const at = payload?.candles?.at(-1)?.at
  return Number.isFinite(at) ? marketDate(market, at * 1000) : null
}
export function createTrendCache({ table, now = Date.now }) {
  const flights = new Map(), windows = new Map(), sourceCooldowns = new Map()
  let cooldownRevision = null
  const cooldownsFor = routingRevision => {
    if (cooldownRevision !== routingRevision) { sourceCooldowns.clear(); cooldownRevision = routingRevision }
    return sourceCooldowns
  }
  const wait = async (flight, signal) => {
    flight.waiters++
    const sharedSignal = flight.controller.signal
    const waitingSignal = signal ? AbortSignal.any([signal, sharedSignal]) : sharedSignal
    let onAbort
    try {
      return await Promise.race([flight.promise, new Promise((_, reject) => {
        onAbort = () => reject(cancelled())
        waitingSignal.addEventListener('abort', onAbort, { once: true })
        if (waitingSignal.aborted) onAbort()
      })])
    } finally {
      waitingSignal.removeEventListener('abort', onAbort)
      if (--flight.waiters === 0 && !flight.settled) flight.controller.abort(cancelled())
    }
  }
  return {
    sourceWait(routingRevision, instanceId) {
      const cooldowns = cooldownsFor(routingRevision)
      const remaining = (cooldowns.get(instanceId) ?? 0) - now()
      if (remaining <= 0) cooldowns.delete(instanceId)
      return Math.max(0, remaining)
    },
    coolSource(routingRevision, instanceId, delay) {
      const cooldowns = cooldownsFor(routingRevision)
      const until = now() + (delay > 0 ? delay : TREND_INTERVAL_MS)
      cooldowns.set(instanceId, Math.max(cooldowns.get(instanceId) ?? 0, until))
    },
    async fetch(key, signal, fetchTrend) {
      if (signal?.aborted) throw cancelled()
      const day = marketDate(key.market, now())
      let id = `${windowKeyOf(key)}:${day}`
      const currentFlight = flights.get(id)
      if (currentFlight && !currentFlight.controller.signal.aborted) return wait(currentFlight, signal)
      const at = now(), previous = windows.get(id)
      if (previous?.nextAt > at) {
        if (previous.error) {
          if (previous.error.code === 'CANCELLED') throw cooling(previous.nextAt - at)
          const { code, message, status, retryable, routeEpoch } = previous.error
          throw new StockError(code, message, status, { retryable, routeEpoch, retryAfterMs: previous.nextAt - at })
        }
        if (previous.result) return previous.result
        // 上一拍确认过为空: 同一窗口内继续回空, 不重复打上游
        if (previous.empty) return previous.empty
        throw cooling(previous.nextAt - at)
      }
      for (const [windowId, window] of windows) {
        if (window.nextAt <= at && !flights.has(windowId)) windows.delete(windowId)
      }
      if (windows.size >= MAX_WINDOWS && !previous) throw cooling(TREND_INTERVAL_MS)
      const window = { nextAt: at + TREND_INTERVAL_MS }, controller = new AbortController()
      windows.set(id, window)
      const flight = { controller, waiters: 0, settled: false, promise: null }
      flights.set(id, flight)
      // 本轮触发切源时，备源已经由同一轮尝试。把在飞与冷却移到新选择，避免换代马上重复回源。
      const moveTo = nextKey => {
        if (flights.get(id) !== flight) return
        const nextId = `${windowKeyOf(nextKey)}:${day}`
        // 目标键已有另一轮在飞或冷却: 让那一轮保持原样, 本轮的窗口留在旧键
        if (flights.has(nextId) || windows.has(nextId)) return
        flights.delete(id)
        windows.delete(id)
        id = nextId
        flights.set(id, flight)
        windows.set(id, window)
      }
      flight.promise = Promise.resolve().then(async () => {
        try {
          if (controller.signal.aborted) throw cancelled()
          const result = await fetchTrend(controller.signal, moveTo)
          if (controller.signal.aborted) throw cancelled()
          // 空响应只占刷新窗口、不进结果位: 把空结果存进缓存等于"一分钟内不再回源",
          // 上游抖一下就会变成整分钟空图。非空结果(含盘前上一交易日)才可在同一窗口内复用；
          // 只有属于当天的完整真分时才写离线表。
          // 空结果记成"本窗口内已知为空": 窗口期内直接回空数组而不是抛冷却错误,
          // 因为"取到 0 条"是有效响应, 不是限流; 但它不进结果位, 下一窗口一定会重新回源
          if (result.candles?.length) { if (!result.offline && result.complete !== false) window.result = result }
          else window.empty = result
          return result
        } catch (error) {
          window.error = error
          if (error.retryAfterMs > 0) window.nextAt = Math.max(window.nextAt, now() + error.retryAfterMs)
          throw error
        } finally {
          // 执行器排队和同轮补救也耗时，从整轮收尾算下一次刷新时间。
          window.nextAt = Math.max(window.nextAt, now() + TREND_INTERVAL_MS)
          flight.settled = true
          if (flights.get(id) === flight) flights.delete(id)
        }
      })
      return wait(flight, signal)
    },
    dispose() {
      for (const flight of flights.values()) flight.controller.abort(cancelled())
      flights.clear()
      windows.clear()
      sourceCooldowns.clear()
    },
    async get(key) {
      const id = cacheKeyOf(key), raw = table.get(id)
      // 对内存表连续检查和删除，避免在两步间清掉后来写入的当日条目。
      const stale = !raw || raw.kind !== 'trend' || !raw.payload?.candles?.length || raw.sessionDate !== marketDate(key.market, now())
      if (!stale) return raw
      if (raw) await table.delete(id).catch(() => {})
      return null
    },
    // 空结果(上游成功但没数据)和兜底结果都不写: 缓存只存"完整的一次真分时"
    async put(key, result) {
      const sessionDate = trendSessionDate(key.market, result)
      if (!sessionDate || result.complete === false || result.offline || sessionDate !== marketDate(key.market, now())) return
      await table.put(cacheKeyOf(key), { kind: 'trend', sessionDate, cachedAt: now(), payload: result }).catch(() => {})
    },
  }
}
