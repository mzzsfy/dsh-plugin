// 会话列表瘦身:列表行只消费宿主摘要投影中的少数几项。
// 本模块在 remote 方法返回前按白名单裁剪并缓存结果。任何失败路径都降级为原行为:
// 未装载、形状不符、原方法抛错一律透传,不影响本插件的其它补丁。
// sessionController 经 ctx.inject 可选依赖取得,宿主缺该服务时静默等待。
// 缓存只服务 owner/本地调用:非 owner Remote 主体直接透传原方法,避免跨主体命中共享缓存。

// 列表行消费的投影;其余键不下发。被裁掉的投影仍由会话详情接口完整返回。
// subagent* / forkLineage 是跨插件数据面:宿主 client 用列表 block 播种 projection
// store(applyListBlock),未打开的会话无详情刷新,裁掉会让子会话行/徽标/血缘消失。
export const KEEP_PROJECTIONS = [
  'title',
  'sessionListMetadata',
  'inbox',
  'modelSelection',
  'tokenUsage',
  'subagentCatalog',
  'subagentTiming',
  'subagent',
  'forkLineage',
  'workingDirectory',
  'agentPreset',
  'agentPresetSelectable',
  'agentTeam',
]

// 缓存有效期:会话增删立即失效,TTL 只兜底标题与运行时状态的漂移。
export const TTL_MS = 15 * 1000

const LOG_PREFIX = '[dsh-bug-perf] 列表瘦身'
const INSTALL_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/list-slim')
const WRAPPED_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/list-slim/wrapped')

/**
 * 当前 receiver 是否来自非 owner Remote 主体。
 * 与宿主 remoteAccess.allows 的判定同源:owner 或非 Remote 调用没有 principal。
 * @param receiver - 列表方法调用时的 this。
 * @returns 非 owner 主体返回 true。
 */
function isNonOwner(receiver) {
  const principal = receiver?.ctx?.invocation?.peer?.principal
  return principal !== undefined && principal.kind !== 'owner'
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// 摘要里与投影无关的标量字段;宿主 projectionsFor 失败或冷缓存为空时摘要不带 projections。
const SUMMARY_FIELDS = ['sessionId', 'updatedAt', 'agentAvailable', 'running', 'blank', 'formatStatus', 'parentSessionId', 'origin', 'cwd']

function isSessionSummary(value) {
  return isRecord(value)
    && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && Number.isFinite(value.updatedAt)
    && typeof value.agentAvailable === 'boolean'
    && typeof value.running === 'boolean'
    && typeof value.blank === 'boolean'
    && (value.formatStatus === undefined || value.formatStatus === 'current')
    && (value.projections === undefined || (
      isRecord(value.projections)
      && value.projections.kind === 'sequenced'
      && Number.isSafeInteger(value.projections.asOfSeq) && value.projections.asOfSeq >= -1
      && isRecord(value.projections.values)
    ))
}

// 只替换宿主已返回的行。冷提示不能和实时序号比较;实时列表可能已读到更晚的切片。
// 不带投影的摘要只刷新标量字段,保留行内已有投影;带投影的按水位合并。
function reconcile(list, changes) {
  if (!changes.size) return list
  let reorder = false
  const items = list.items.map((row) => {
    const change = changes.get(row?.sessionId)
    if (!change) return row
    const { summary, dirtyInbox } = change
    if (summary && (summary.origin !== row.origin || summary.parentSessionId !== row.parentSessionId || summary.cwd !== row.cwd)) return row
    changes.delete(row.sessionId)
    const projections = summary?.projections
    const newer = projections !== undefined && row.projections?.kind === 'sequenced' && row.projections.asOfSeq > projections.asOfSeq
    const item = !summary ? row
      : projections === undefined ? pick(row, summary, SUMMARY_FIELDS)
        : newer ? row : summary
    if (item.updatedAt !== row.updatedAt) reorder = true
    if (!dirtyInbox || !isRecord(item.projections?.values) || !('inbox' in item.projections.values)) return item
    const values = { ...item.projections.values }
    delete values.inbox
    return { ...item, projections: { ...item.projections, values } }
  })
  if (reorder) items.sort((a, b) => b?.updatedAt - a?.updatedAt)
  return { items }
}

/** 用摘要里出现的标量字段覆盖行,摘要省略的键保持行内原值。 */
function pick(row, summary, fields) {
  const item = { ...row }
  for (const key of fields) if (key in summary) item[key] = summary[key]
  return item
}

/**
 * 让一个调用者按自己的 signal 等待共享构建,取消只影响本次等待。
 * @param promise - 共享的列表构建。
 * @param signal - 调用者的取消信号。
 * @returns 本调用者的等待结果。
 */
function raceWithSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * 裁剪一条列表项的投影,只保留白名单里的键。
 * @param item - 宿主返回的列表项。
 * @param keep - 保留的投影键。
 * @returns 投影已裁剪的列表项;形状不符时原样返回。
 */
export function slimItem(item, keep = KEEP_PROJECTIONS) {
  const values = item?.projections?.values
  if (values === null || typeof values !== 'object' || Array.isArray(values)) return item
  const picked = {}
  for (const key of keep) if (key in values) picked[key] = values[key]
  return { ...item, projections: { ...item.projections, values: picked } }
}

/**
 * 给 sessionController.list 装上裁剪与缓存。
 * @param ctx - 宿主上下文。
 * @param options - 开关、白名单与缓存有效期。
 * @returns 是否提交了装载回调;sessionController 缺席时回调不执行,宿主行为不变。
 */
export function installListSlim(ctx, options = {}) {
  const {
    isEnabled,
    keep = KEEP_PROJECTIONS,
    ttlMs = TTL_MS,
  } = options
  const warn = (message) => ctx.logger?.warn?.(LOG_PREFIX + ' ' + message)
  try {
    ctx.inject(['sessionController'], (scope) => {
      try {
        const controller = scope.sessionController
        const original = controller?.list
        if (typeof original !== 'function') {
          warn('sessionController.list 不可用,跳过')
          return
        }
        if (controller[INSTALL_MARKER] !== undefined && controller.list?.[WRAPPED_MARKER] === true) return
        let cache
        let cachedAt = 0
        let inflight
        const builds = new Set()
        const changes = new Map()
        let active = true

        const fresh = () => cache !== undefined && Date.now() - cachedAt < ttlMs
        const invalidate = () => {
          changes.clear()
          cache = undefined
          inflight = undefined
        }
        const updateCache = (list) => {
          const result = reconcile(list, changes)
          // 未匹配的新增行不能直接插入,也不能把不完整的列表留给后续请求。
          cache = changes.size && [...changes.values()].some((change) => change.summary) ? undefined : result
          changes.clear()
          // 合并已有会话的摘要不算一次新鲜枚举,不推迟 TTL 到期。
          return result
        }
        scope.on('api-session/added', (summary) => {
          if (!inflight && !fresh()) return
          if (!isSessionSummary(summary)) return invalidate()
          changes.set(summary.sessionId, { summary: slimItem(summary, keep) })
        })
        scope.on('api-session/removed', invalidate)
        scope.on('session/event', (session, event) => {
          if (event?.type !== 'agent/inbox/spliced' || (!inflight && !fresh())) return
          // 仅撤回这一行的过期提示,不编造空队列或投影水位。
          if (typeof session?.id === 'string' && !changes.get(session.id)?.dirtyInbox) {
            changes.set(session.id, { ...changes.get(session.id), dirtyInbox: true })
          }
        })

        // 每个调用者独立等待共享构建;所有等待者都取消时中止构建,避免挂起被后续调用复用
        const awaitBuild = (entry, signal) => {
          const waiter = {}
          entry.waiters.add(waiter)
          const result = raceWithSignal(entry.promise, signal)
          const settle = () => {
            entry.waiters.delete(waiter)
            if (entry.waiters.size === 0 && builds.delete(entry)) {
              if (inflight === entry) inflight = undefined
              entry.controller.abort()
            }
          }
          result.then(settle, settle)
          return result
        }

        // 非 owner 不读写缓存。
        // 普通函数保留调用方 receiver:宿主在 list 内按 invocation 做逐项鉴权。
        const wrapped = function list(request, signal) {
          const receiver = this
          // 卸载、关闭、已取消或非 owner:不裁剪、不缓存,原样交给宿主
          if (!active || signal?.aborted || (isEnabled !== undefined && !isEnabled()) || isNonOwner(receiver)) {
            return original.call(receiver, request, signal)
          }
          if (fresh()) {
            if (changes.size) updateCache(cache)
            if (cache) return cache
          }
          // 共享构建不绑定任何调用者的 signal;调用者取消只结束自己的等待
          if (inflight !== undefined) return awaitBuild(inflight, signal)
          invalidate()
          const buildController = new AbortController()
          const entry = { controller: buildController, waiters: new Set() }
          inflight = entry
          builds.add(entry)
          entry.promise = (async () => {
            try {
              const value = await original.call(receiver, request, buildController.signal)
              if (!Array.isArray(value?.items)) return value
              const slimmed = { items: value.items.map((item) => slimItem(item, keep)) }
              if (inflight !== entry) return slimmed
              cachedAt = Date.now()
              return updateCache(slimmed)
            } finally {
              builds.delete(entry)
              if (inflight === entry) inflight = undefined
            }
          })()
          return awaitBuild(entry, signal)
        }
        Object.defineProperty(controller, INSTALL_MARKER, { value: wrapped, configurable: true })
        Object.defineProperty(wrapped, WRAPPED_MARKER, { value: true })
        try {
          controller.list = wrapped
        } catch (error) {
          if (controller[INSTALL_MARKER] === wrapped) delete controller[INSTALL_MARKER]
          throw error
        }
        // 卸载恢复原方法:按包装标记与归属判断,不摘掉后装或其它实例的包装;
        // 已被后装引用时由 active 失活,链上继续透传;在途构建一并中止
        const dispose = () => {
          active = false
          invalidate()
          for (const entry of builds) entry.controller.abort()
          builds.clear()
          if (controller[INSTALL_MARKER] === wrapped && controller.list?.[WRAPPED_MARKER] === true) controller.list = original
          if (controller[INSTALL_MARKER] === wrapped) delete controller[INSTALL_MARKER]
        }
        try {
          scope.effect(() => dispose)
        } catch (error) {
          // effect 注册失败时回滚包装与标记,避免留下无法卸载的包装
          dispose()
          throw error
        }
        ctx.logger?.info?.(`${LOG_PREFIX} 已装载 (keep=${keep.join(',')} ttl=${ttlMs}ms)`)
      } catch (error) {
        warn('装载失败,保持原行为: ' + String(error?.message ?? error))
      }
    })
    return true
  } catch (error) {
    warn('未启用: ' + String(error?.message ?? error))
    return false
  }
}
