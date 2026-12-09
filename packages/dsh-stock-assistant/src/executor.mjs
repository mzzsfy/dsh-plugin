import { StockError, fail } from './market-model.mjs'
import { tickPeriodMs } from './schemas.mjs'
import { BUDGET_MINUTE_MS } from './budget.mjs'
// 每实例上游请求环形日志容量: 概览"最近请求"展示面
const REQUEST_LOG_LIMIT = 20
const DEFAULT_RETRY_AFTER_MS = 60 * 1000
// 上游给的等待时间不能无限冻结某个证券: 超过一小时按一小时算
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000
// 单次网络活动的超时预算: 分页适配器每次网络活动重置计时
export const UPSTREAM_TIMEOUT_MS = 8 * 1000
// 同一额度组内两次请求的最小间隔; 来源没给每分钟上限时按 10 秒保守排队
// 组内间隔 = 声明额度推出的间隔, 没声明额度时按 10 秒保守排队。探针预算也按它推导, 所以导出
const GROUP_GAP_MS = 1000, GROUP_GAP_UNKNOWN_RPM_MS = 10 * 1000
// 排在另一目录之后，至少容许一次分钟窗口恢复和一次读体。
const QUEUE_TIMEOUT_MS = BUDGET_MINUTE_MS + UPSTREAM_TIMEOUT_MS + GROUP_GAP_UNKNOWN_RPM_MS
// 全局并发槽位数: 探针预算与真实请求共用这条闸门, 预算推导必须按它摊总工作量
export const EXECUTOR_CONCURRENCY = 2
export const groupGapMs = instance => instance?.budget?.requestsPerMinute === null ? GROUP_GAP_UNKNOWN_RPM_MS : GROUP_GAP_MS
// 路由超时: 一个请求最坏要等半个节拍(节拍周期由刷新档位推出) + 组内间隔 + 上游预算。
// 三者之和必须小于路由层超时, 否则落在拍后半段的合法请求会在等待中被 504 掉
const ROUTE_TIMEOUT_MARGIN_MS = 2 * 1000
export const maxTickWaitMs = preferences => Math.ceil(tickPeriodMs(preferences) / 2)
export const routeTimeoutMs = preferences => maxTickWaitMs(preferences) + GROUP_GAP_UNKNOWN_RPM_MS + UPSTREAM_TIMEOUT_MS + ROUTE_TIMEOUT_MARGIN_MS
// 请求内部可用预算: 比分给路由层的超时短一个裕度, 让收尾(序列化响应/写日志)留在路由计时之内
export const requestBudgetMs = preferences => routeTimeoutMs(preferences) - ROUTE_TIMEOUT_MARGIN_MS
// 请求日志会随快照进浏览器: 适配器错误文案可能带请求地址, 凭据类查询参数一律掩码
const MASK = '***'
const SECRET_QUERY = /^(token|api_?key|access_?token|secret|signature|sig|password)$/i
// 文案里嵌 URL(不在串首)时 new URL 解析会失败: 再按查询串形态掩码一遍, 两条路径都盖住
const SECRET_IN_TEXT = /\b(token|api_?key|access_?token|secret|signature|sig|password)=[^&\s"'<>]+/gi
const redactSecrets = text => {
  const raw = String(text)
  let masked = raw
  try {
    const parsed = new URL(raw)
    for (const key of [...parsed.searchParams.keys()]) if (SECRET_QUERY.test(key)) parsed.searchParams.set(key, MASK)
    masked = parsed.toString()
  } catch { /* 整串不是 URL: 交给下面的正则 */ }
  return masked.replace(SECRET_IN_TEXT, (_, key) => `${key}=${MASK}`)
}
function retryDelay(value, now, maximum) {
  const text = value?.trim()
  if (!text) return DEFAULT_RETRY_AFTER_MS
  const delay = /^\d+$/.test(text) ? Number(text) * 1000 : /^[A-Za-z]{3}/.test(text) ? Date.parse(text) - now() : NaN
  return Number.isFinite(delay) ? Math.min(maximum, Math.max(1000, delay)) : DEFAULT_RETRY_AFTER_MS
}
function cancelBody(response) {
  try { response.body?.cancel()?.catch(() => {}) } catch { /* 保留原始 HTTP 错误 */ }
}
const timeoutError = (local = false) => new StockError('TIMEOUT', '来源请求超时', 504, { retryable: true, ...(local ? { local: true } : {}) })
const abortError = signal => signal.reason instanceof StockError ? signal.reason : new StockError('CANCELLED', '请求已取消', 503)
async function untilAbort(work, signal) {
  let abort
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      abort = () => reject(abortError(signal))
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
export function createExecutor({ registry, budget, env = process.env, resolveCredential = async ref => env[ref], fetch: fetchImpl = globalThis.fetch, proxyFetch = null, now = Date.now, timers = globalThis, usSymbols = new Map(), proxyFactory = null, tickPeriodMs = () => 0, tickCapabilities = ['quotes', 'kline', 'trend'], recordLog = () => false, requestLogs = new Map(), saveRequestLog = () => {} }) {
  const queues = new Map(), controllers = new Set(), starts = new Map()
  const proxies = new Map()
  let stopped = false, running = 0
  // probe 标记只给后台探测用: 界面上的"最近请求"只该反映用户请求
  // 频率台账: 上游限速常表现为直接断开连接而不是回 429, 事后只有"成功率"看不出是并发过高还是网络差。
  // 每条记录带上"与上一条的间隔"和"本分钟内该实例已发数", 用日志就能判定是不是打太密。
  // 这两个量必须按"发出时刻"算: 按完成时刻算的话, 慢请求会被记成稀疏, 并行请求会互相穿插,
  // 恰好把"打太密"这个要判定的东西算没
  const minuteCounts = new Map(), lastIssuedAt = new Map()
  const record = (instanceId, label, status, startedAt, probe = false, message = null) => {
    // 默认不记: 请求日志只为排障而存在, 平时既占快照体积, 也把用户在用哪些源、请求多密写进快照
    if (!recordLog()) return
    const log = requestLogs.get(instanceId) || []
    const at = now(), bucket = Math.floor(startedAt / BUDGET_MINUTE_MS)
    const seen = minuteCounts.get(instanceId)
    const perMinute = seen && seen.bucket === bucket ? seen.count + 1 : 1
    // 同一分钟内并发发出的两条, 计数要累计; 跨分钟则重新起算
    minuteCounts.set(instanceId, { bucket, count: perMinute })
    const gapBefore = lastIssuedAt.has(instanceId) ? Math.max(0, startedAt - lastIssuedAt.get(instanceId)) : null
    // 乱序完成时, 先发出但后完成的那条不该把"上一条"改成自己的发出时刻
    if (gapBefore === null || startedAt >= lastIssuedAt.get(instanceId)) lastIssuedAt.set(instanceId, startedAt)
    log.unshift({ at, label, status, ms: Math.max(0, at - startedAt), perMinute, ...(gapBefore === null ? {} : { gapBefore }), ...(message ? { message: redactSecrets(message) } : {}), ...(probe ? { probe: true } : {}) })
    if (log.length > REQUEST_LOG_LIMIT) log.length = REQUEST_LOG_LIMIT
    requestLogs.set(instanceId, log)
    saveRequestLog(instanceId, log)
  }
  // 实例代理 dispatcher: 按代理 URL 惰性创建缓存(多实例共享同代理不重复建); proxyFactory 由宿主注入(undici ProxyAgent)
  // dispatcher 是 undici 的私有契约, Node 内置 fetch 与 userland undici 版本错位时会直接 502:
  // 配了代理就必须用同一份 undici.fetch 发请求; 任一组件缺失都明确报错, 不能静默直连泄露真实出口
  const dispatcherFor = proxy => {
    if (!proxy) return null
    if (typeof proxyFactory !== 'function' || typeof proxyFetch !== 'function') fail('NETWORK', '代理出口不可用：缺少 undici 运行依赖', 502)
    if (!proxies.has(proxy)) {
      let dispatcher
      try { dispatcher = proxyFactory(proxy) } catch (e) { fail('NETWORK', `代理出口不可用：${e.message}`, 502) }
      if (!dispatcher) fail('NETWORK', '代理出口不可用：dispatcher 创建失败', 502)
      proxies.set(proxy, dispatcher)
    }
    return proxies.get(proxy)
  }
  // 代理账号密码只从宿主凭据/环境变量取, 运行时注入 URL; 配置与快照里永远只有 proxyCredentialRef 引用
  const proxyUrlOf = async instance => {
    if (!instance.proxy) return null
    if (!instance.proxyCredentialRef) return instance.proxy
    const secret = await resolveCredential(instance.proxyCredentialRef)
    if (!secret) fail('AUTH', '未配置代理凭据', 422)
    const url = new URL(instance.proxy), separator = secret.indexOf(':')
    url.username = separator < 0 ? secret : secret.slice(0, separator)
    url.password = separator < 0 ? '' : secret.slice(separator + 1)
    return url.toString()
  }
  // 组内节拍等待:上取整加裕度。setTimeout 对非整数 ms 向下取整且唤醒有抖动,
  // 直接 setTimeout(gap) 会在 now-starts<间隔 时醒来,预算层同源时钟误判 RATE_LIMIT
  // (CI 双架构高发竞态);唤醒后 now-starts>=间隔 恒成立,预算门恒过。
  const THROTTLE_SLACK_MS = 5
  const throttleDelay = gap => Math.ceil(gap) + THROTTLE_SLACK_MS
  // 请求级截止时刻: 一条路由请求里的分批与备源共享同一预算。超出按超时收尾,
  // 让已成功的批次照常返回, 而不是整条请求在路由层 504 掉把它们一起丢了
  const remainingOf = deadline => deadline == null ? Infinity : deadline - now()
  const waitFor = (ms, signal) => new Promise((resolve, reject) => {
    const abort = () => { timers.clearTimeout(id); reject(abortError(signal)) }
    const id = timers.setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
  })
  // 兜底节拍: 每个数据源实例一拍最多发一轮请求, 相邻两拍的启用时刻间隔不小于 tickPeriodMs。
  // 一拍内允许多个请求连续发出(报价分批/分时/详情 K 线本来就是一拍的事), 所以只看拍的开拍时刻;
  // 拍的前半段算同一拍, 后半段才封到下一拍 —— 否则同一拍的第二个请求会被推开整整一个周期。
  // 探针与目录同步是一次性动作, 不受节拍约束(否则首次同步会被拖成每页等一个周期)。
  const tickOpenedAt = new Map()
  const tickDelay = (instance, capability, options) => {
    if (options.probe || !tickCapabilities.includes(capability)) return 0
    const period = tickPeriodMs()
    if (!(period > 0)) return 0
    const opened = tickOpenedAt.get(instance.id), at = now()
    return opened !== undefined && at - opened > period / 2 && at - opened < period ? opened + period - at : 0
  }
  const slots = []
  let backgroundRunning = 0
  const canEnter = background => running < EXECUTOR_CONCURRENCY && (!background || backgroundRunning < EXECUTOR_CONCURRENCY - 1)
  function occupy(background) { running++; if (background) backgroundRunning++ }
  async function acquire(signal, background) {
    if (signal.aborted) throw abortError(signal)
    if (canEnter(background)) { occupy(background); return }
    await new Promise((resolve, reject) => {
      const slot = { background, grant() { signal.removeEventListener('abort', abort); occupy(background); resolve() } }
      const abort = () => { slots.splice(slots.indexOf(slot), 1); reject(abortError(signal)) }
      slots.push(slot); signal.addEventListener('abort', abort, { once: true })
    })
  }
  function release(background) {
    running--; if (background) backgroundRunning--
    const next = slots.findIndex(slot => canEnter(slot.background))
    if (next >= 0) slots.splice(next, 1)[0].grant()
  }
  return {
    run(instance, capability, request, options = {}) {
      const { signal: callerSignal, deadline } = options
      if (stopped || callerSignal?.aborted) return Promise.reject(abortError(callerSignal || {}))
      if (!(remainingOf(deadline) > 0)) return Promise.reject(timeoutError(true))
      let adapter
      try { adapter = registry.get(instance.adapterId) } catch (e) { return Promise.reject(e) }
      const paged = !options.probe && capability === 'catalog' && adapter.descriptor?.pagedCatalog === true
      const background = options.probe ? !options.foregroundProbe : capability === 'catalog' || capability === 'calendar'
      const lane = options.probe ? 'probe' : paged ? 'paged' : background ? 'background' : 'request'
      const group = `${lane}:${instance.quotaGroup}`
      const previous = queues.get(group)
      const controller = new AbortController(), signal = controller.signal
      controllers.add(controller)
      const abort = () => controller.abort(callerSignal.reason)
      callerSignal?.addEventListener('abort', abort, { once: true })
      let networkActive = false, networkUntil = Infinity
      // 长目录不能给整单设短限时；每次无外层保护的本地争用、凭据读取独立限时。
      const localWait = async (work, limit) => {
        if (Number.isFinite(deadline)) return untilAbort(work, signal)
        const expires = now() + limit
        const timer = timers.setTimeout(() => controller.abort(timeoutError(true)), limit)
        try {
          const value = await untilAbort(work, signal)
          if (now() >= expires) { controller.abort(timeoutError(true)); throw signal.reason }
          return value
        } finally { timers.clearTimeout(timer) }
      }
      const deadlineTimer = Number.isFinite(deadline) ? timers.setTimeout(() => controller.abort(timeoutError(!networkActive)), Math.ceil(remainingOf(deadline))) : undefined
      const check = () => {
        if (signal.aborted) throw abortError(signal)
        if (stopped) { controller.abort(); throw abortError(signal) }
        const at = now()
        if ((deadline != null && !(at < deadline)) || at >= networkUntil) { controller.abort(timeoutError(!networkActive)); throw signal.reason }
        return at
      }
      const job = (previous ? localWait(previous, QUEUE_TIMEOUT_MS) : Promise.resolve()).then(async () => {
        const startedAt = now(), method = options.probe ? 'probe' : capability
        const label = `${method} ${instance.adapterId}`
        let timeout, acquired = false, used = false, admittedAfter, reservationError, httpLimitError
        const relinquish = () => { if (acquired) { acquired = false; release(background) } }
        const clearActivity = () => { timers.clearTimeout(timeout); networkUntil = Infinity; networkActive = false }
        const armTimeout = () => { timers.clearTimeout(timeout); timeout = timers.setTimeout(() => controller.abort(timeoutError()), UPSTREAM_TIMEOUT_MS) }
        // 不同调度队列仍共享物理额度组。排队期间有别的请求起跑，就按最新起跑时刻重新计算间隔。
        const enter = async ({ tick = false } = {}) => {
          for (;;) {
            check()
            const tickMs = tick ? tickDelay(instance, capability, options) : 0
            if (tickMs) { await waitFor(throttleDelay(tickMs), signal); continue }
            const last = starts.get(instance.quotaGroup)
            const gap = (last ?? -Infinity) + groupGapMs(instance) - now()
            if (gap > 0) {
              clearActivity()
              if (paged) relinquish()
              await waitFor(throttleDelay(gap), signal)
              check()
            }
            if (!acquired) {
              const waiting = !canEnter(background)
              const grant = acquire(signal, background).then(() => { acquired = true })
              if (waiting) await localWait(grant, BUDGET_MINUTE_MS); else await grant
            }
            check()
            if (last === starts.get(instance.quotaGroup) && (!tick || !tickDelay(instance, capability, options))) { admittedAfter = last; return }
            relinquish()
          }
        }
        const reserve = () => {
          const count = request.securities?.length || 1
          const at = check()
          try {
            budget.reserve(instance, capability, count, !!options.periodic, !!options.probe, at)
          } catch (e) {
            reservationError = e
            throw e
          }
          starts.set(instance.quotaGroup, at)
          if (!used && !options.probe && tickCapabilities.includes(capability)) {
            const period = tickPeriodMs(), opened = tickOpenedAt.get(instance.id)
            if (period > 0 && (opened === undefined || at - opened >= period)) tickOpenedAt.set(instance.id, at)
          }
        }
        const pauseForNextPage = async ms => {
          check()
          clearActivity()
          relinquish()
          await waitFor(ms, signal)
          check()
        }
        try {
          check()
          if (typeof adapter[method] !== 'function') fail('UNSUPPORTED_CAPABILITY', '来源不支持该能力', 422)
          // 凭据每次操作解析；本地存储等待计入请求截止时间，但不占用上游活动预算。
          const secret = instance.credentialRef === null ? undefined : await localWait(resolveCredential(instance.credentialRef), UPSTREAM_TIMEOUT_MS)
          check()
          if (instance.credentialRef !== null && !secret) fail('AUTH', '未配置凭据', 422)
          const proxyUrl = instance.proxyCredentialRef ? await localWait(proxyUrlOf(instance), UPSTREAM_TIMEOUT_MS) : instance.proxy
          await enter({ tick: true })
          check()
          armTimeout()
          const ctx = { now, signal, usSymbols, endpoints: instance.endpoints || null, credential: () => secret,
            get egressKey() { check(); return dispatcherFor(proxyUrl) || fetchImpl },
            ...(paged ? { pauseForNextPage } : {}),
            fetch: async (url, init) => {
              check()
              const dispatcher = dispatcherFor(proxyUrl)
              const fetchOptions = { ...init, ...(dispatcher ? { dispatcher } : {}) }
              fetchOptions.signal = fetchOptions.signal && fetchOptions.signal !== signal ? AbortSignal.any([signal, fetchOptions.signal]) : signal
              const retryUntil = Math.min(deadline ?? Infinity, now() + BUDGET_MINUTE_MS)
              for (;;) {
                if (!acquired || used || admittedAfter !== starts.get(instance.quotaGroup)) await enter()
                check()
                if (admittedAfter !== starts.get(instance.quotaGroup)) continue
                options.beforeDispatch?.()
                try { reserve() } catch (e) {
                  if (!paged || e.budgetLimit !== 'minute' || !(e.retryAfterMs > 0) || now() + e.retryAfterMs > retryUntil) throw e
                  await pauseForNextPage(e.retryAfterMs)
                  continue
                }
                used = true
                break
              }
              networkActive = true
              networkUntil = now() + UPSTREAM_TIMEOUT_MS
              armTimeout()
              const response = await (dispatcher ? proxyFetch : fetchImpl)(url, fetchOptions)
              try { check() } catch (error) { cancelBody(response); throw error }
              const retryAfter = response.status === 429 || response.status === 503 ? response.headers?.get('retry-after') : null
              if (response.status === 429 || (response.status === 503 && retryAfter)) {
                const retryAfterMs = retryDelay(retryAfter, now, capability === 'trend' ? MAX_RETRY_AFTER_MS : Number.MAX_SAFE_INTEGER)
                // 先登记物理反馈，再交上层；分页或探针可能自行捕获、推迟传播该错误。
                // 分时不冻结额度组: 它每次刷新都按来源单独冷却(coolSource), 再冻整组会让同组的
                // 报价/K 线连带停摆。前提是分时实例独占自己的 quotaGroup —— 若有人把分时与报价
                // 配进同一组, 这里的豁免就不再成立, 账号级 429 挡不住同组其他实例继续打上游
                if (capability !== 'trend') budget.block?.(instance, retryAfterMs)
                cancelBody(response)
                httpLimitError = new StockError('RATE_LIMIT', '来源请求额度受限', 429, { retryable: true, retryAfterMs })
                throw httpLimitError
              }
              return response
            } }
          options.beforeDispatch?.()
          check()
          const work = Promise.resolve(adapter[method]({ ...request, providerInstanceId: instance.id, capability }, ctx))
          const result = await untilAbort(work, signal)
          check()
          if (!used) {
            while (!acquired || admittedAfter !== starts.get(instance.quotaGroup)) await enter()
            check()
            reserve()
          }
          record(instance.id, label, 'ok', startedAt, !!options.probe)
          return result
        } catch (e) {
          const error = signal.aborted ? abortError(signal) : remainingOf(deadline) > 0 ? e : timeoutError(!networkActive)
          const code = error instanceof StockError ? error.code : 'NETWORK'
          record(instance.id, label, code, startedAt, !!options.probe, error?.message ?? null)
          // 分时的冷却由分时窗口承接, 不再冻结额度组。
          if (code === 'RATE_LIMIT' && !error.local && error !== reservationError && error !== httpLimitError && !options.probe && capability !== 'trend') budget.block?.(instance, Math.min(error.retryAfterMs || DEFAULT_RETRY_AFTER_MS, DEFAULT_RETRY_AFTER_MS))
          if (error instanceof StockError) throw error
          throw new StockError('NETWORK', '数据源请求失败', 502, { retryable: true })
        } finally {
          timers.clearTimeout(timeout)
          relinquish()
        }
      })
      const cleanup = () => {
        timers.clearTimeout(deadlineTimer)
        controllers.delete(controller)
        callerSignal?.removeEventListener('abort', abort)
      }
      job.then(cleanup, cleanup)
      // 调用方可提前收到取消或超时，但队尾只在前面的任务退出后才推进。
      const tail = (previous ? previous.then(() => job) : job).catch(() => {})
      queues.set(group, tail)
      tail.then(() => { if (queues.get(group) === tail) queues.delete(group) })
      return job
    },
    recentRequests: instanceId => [...(requestLogs.get(instanceId) || [])],
    // 有没有活干: 后台探测靠它避让, 不与用户请求抢并发槽和组链
    idle: () => running === 0 && queues.size === 0,
    dispose() {
      stopped = true
      for (const c of controllers) c.abort()
      controllers.clear()
      // 代理 dispatcher 持有 socket 池: 插件禁用/热重载后不关只会等到进程退出
      for (const d of proxies.values()) { try { d.close?.() } catch { } }
      // 请求日志不在这里清: 它由外部持有并落盘, 跨重启存在, 关闭执行器不该抹掉排查依据
      proxies.clear(); queues.clear(); starts.clear(); tickOpenedAt.clear(); minuteCounts.clear(); lastIssuedAt.clear()
    },
  }
}
