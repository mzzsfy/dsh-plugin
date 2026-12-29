// 投影注册生命周期:按 statsLine 偏好启停注册与发布,并为按需路由读取完整会话状态。
// 关闭后不注册;重新开启会重新注册并让宿主按日志重算,不依赖旧缓存。

export const PROJECTION_ERROR_DISABLED = 'usage_projection_disabled'
export const PROJECTION_ERROR_UNAVAILABLE = 'usage_projection_unavailable'

const codedError = (code, message) => {
  const error = new Error(message)
  error.code = code
  return error
}

const withProjectionCause = (error, cause) => {
  if (cause !== undefined) error.cause = cause
  return error
}

export function createProjectionUnits({ ctx, projections, config, definitions, needsOf, logger }) {
  const slots = new Map(Object.keys(definitions).map((key) => [key, {
    key,
    definition: definitions[key],
    wanted: false,
    token: 0,
    handle: null,
    pending: null,
  }]))
  let disposed = false

  const warn = (message, error) => {
    logger?.warn?.(`usage-dash: ${message} ${error instanceof Error ? error.message : String(error)}`)
  }

  const releaseHandle = (handle) => {
    if (!handle) return
    try {
      Promise.resolve(handle.dispose?.()).catch((error) => warn('投影注销失败', error))
    } catch (error) {
      warn('投影注销失败', error)
    }
  }

  const setWanted = (slot, want) => {
    if (slot.wanted === want) return
    slot.wanted = want
    slot.token += 1
    const token = slot.token
    const previous = slot.handle
    slot.handle = null
    slot.pending = null
    if (previous) releaseHandle(previous)
    if (!want) return
    try {
      const pending = projections.register(slot.definition)
      slot.pending = Promise.resolve(pending).then((handle) => {
        if (slot.token !== token || disposed) {
          releaseHandle(handle)
          return
        }
        slot.handle = handle
        slot.pending = null
      }).catch((error) => {
        if (slot.token === token) slot.pending = null
        if (!disposed) warn(`${slot.key} 注册失败`, error)
      })
    } catch (error) {
      warn(`${slot.key} 注册失败`, error)
    }
  }

  const sync = () => {
    if (disposed) return
    let needs
    try {
      needs = needsOf(config?.get?.()) ?? {}
    } catch (error) {
      warn('读取投影偏好失败', error)
      return
    }
    for (const slot of slots.values()) setWanted(slot, needs[slot.key] === true)
  }

  const waitHandle = async (slot) => {
    if (slot.handle) return slot.handle
    if (slot.pending) {
      try {
        await slot.pending
      } catch {
        // 注册失败由 pending 的 catch 记录;此处只按不可用收口
      }
      if (slot.handle) return slot.handle
    }
    throw codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${slot.key} unavailable`)
  }

  const read = async (key, sessionId, signal) => {
    const slot = slots.get(key)
    if (!slot || !slot.wanted) {
      throw codedError(PROJECTION_ERROR_DISABLED, `projection ${key} disabled`)
    }
    const handle = await waitHandle(slot)
    const live = ctx.sessions?.get?.(sessionId)
    if (live) {
      let value
      try {
        value = handle.stateOf(live)
      } catch (error) {
        throw withProjectionCause(codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${key} unavailable`), error)
      }
      if (value === undefined) throw codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${key} unavailable`)
      return value
    }
    const query = ctx.sessionQuery ?? (typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined)
    if (typeof query?.observeSession !== 'function') {
      throw codedError(PROJECTION_ERROR_UNAVAILABLE, 'session query unavailable')
    }
    const observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
    try {
      let entry
      try {
        entry = observation?.data?.getState?.(key)
      } catch (error) {
        if (typeof error?.code === 'string' && error.code.startsWith('SESSION_QUERY_')) throw error
        throw withProjectionCause(codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${key} unavailable`), error)
      }
      if (entry === undefined) throw codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${key} unavailable`)
      if (entry.meta?.error || entry.error) {
        throw withProjectionCause(codedError(PROJECTION_ERROR_UNAVAILABLE, `projection ${key} unavailable`), entry.error ?? entry.meta.error)
      }
      return entry.value
    } finally {
      try {
        observation?.[Symbol.dispose]?.()
      } catch {
        // 观测租约释放失败不覆盖读取结果
      }
    }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const slot of slots.values()) {
      slot.wanted = false
      slot.token += 1
      const handle = slot.handle
      slot.handle = null
      slot.pending = null
      releaseHandle(handle)
    }
  }

  return { sync, read, dispose }
}
