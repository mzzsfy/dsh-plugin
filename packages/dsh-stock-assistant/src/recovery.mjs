// 降级后回头试上级: 后台定时跑, 不占用户请求时间, 也不用业务请求去猜上游好坏。
// 每个适配器自己实现探针(probe), 这里只负责按路由顺序点名、把汇报交给路由器。
import { StockError } from './market-model.mjs'

export const RECOVERY_RETRY_MS = 20 * 1000
export function createRecovery({ getConfig, router, executor, canProbe = () => true, onError = () => {}, deadlineOf = () => undefined }) {
  return async function probeRecovery(signal) {
    // 用户请求在跑时整轮跳过。
    if (signal?.aborted || !executor.idle()) return
    const { routes, routingRevision } = getConfig()
    for (const route of routes) {
      if (route.failoverMode !== 'network') continue
      const epoch = router.selections()[route.id]?.routeEpoch
      if (epoch === undefined) continue
      for (const id of router.recoveryCandidates(route.id)) {
        if (signal?.aborted || !executor.idle()) return
        const instance = getConfig().providers.find(p => p.id === id && p.enabled !== false && p.budget?.requestsPerMinute !== null)
        if (!instance || !canProbe(route, instance, routingRevision)) continue
        let ready = false, failure
        const current = () => getConfig().routingRevision === routingRevision && router.selections()[route.id]?.routeEpoch === epoch
        try {
          const result = await executor.run(instance, route.capability, { market: route.market, instrument: route.instrument }, { probe: true, signal, deadline: deadlineOf(), beforeDispatch: () => {
            if (!current() || !canProbe(route, instance, routingRevision)) throw new StockError('CANCELLED', '回探目标已变化', 503, { local: true })
          } })
          // 探针必须由同名能力产出。
          ready = result?.status === 'ready' && result.capability === route.capability
        } catch (e) { failure = e }
        if (signal?.aborted || getConfig().routingRevision !== routingRevision) return
        if (!current()) break
        if (failure?.local || failure?.code === 'CANCELLED') continue
        if (failure) onError(route, instance, failure, routingRevision)
        try { router.recordProbe(route.id, id, ready, epoch) } catch { break }
        if (ready) break
      }
    }
  }
}

// 探测节奏跟着面板走: 有人看才探, 没人看就停; 每次重新活跃先立刻探一次, 不用干等一个周期。
// 上一轮没跑完就跳过这一轮: 探测要逐个实例打上游, 一轮可能比周期还长。
// 用户请求在跑时短重试, 不占首屏的队列
export function createRecoveryLoop({ probe, timers, interval, canRun = () => true }) {
  let timer = null, retry = null, running = false, stopped = false, controller = null, inflight = Promise.resolve()
  const run = () => {
    if (stopped || controller) return
    if (!canRun()) {
      if (retry) return
      retry = timers.setTimeout?.(() => { retry = null; run() }, RECOVERY_RETRY_MS) ?? null
      retry?.unref?.()
      return
    }
    const attempt = controller = new AbortController()
    inflight = Promise.resolve().then(() => probe(attempt.signal)).catch(() => {}).finally(() => {
      if (controller === attempt) controller = null
      if (!stopped && attempt.signal.aborted) run()
    })
  }
  const stop = () => {
    stopped = true
    controller?.abort()
    if (timer) timers.clearInterval?.(timer)
    if (retry) timers.clearTimeout?.(retry)
    timer = null; retry = null; running = false
  }
  return {
    sync(active) {
      if (active === running) return
      if (!active) return stop()
      stopped = false
      run()
      timer = timers.setInterval?.(run, interval) ?? null
      timer?.unref?.()
      running = true
    },
    // 在飞的那一轮, 关闭时等它收尾
    idle: () => inflight,
    stop,
  }
}
