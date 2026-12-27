// 识别入口:宿主 llm.prepareCall 正式面优先(0.2.2+),缺失时回退 adapter 方法。
// 单独成模块便于单测与 route 复用。

/** 由目录条目取模型元信息(api 等);目录缺失时返回 undefined。 */
export function modelInfoOf(llm, provider, model) {
  if (!(llm?.directory instanceof Map)) return undefined
  for (const entry of llm.directory.values()) {
    if (entry?.settingsNs !== 'llm-pi-ai' || entry.provider !== provider) continue
    for (const item of Array.isArray(entry.models) ? entry.models : []) {
      if (item?.id === model) return item
    }
  }
  return undefined
}

/**
 * 解析一个官方 route 的识别入口:与真实对话走同一条 adapter 代际。
 * @returns {{provider: string, model: string, api?: string, streamSimple: (options: object) => Promise<AsyncIterable>} | null}
 */
export function resolveProbeCall(llm, provider, model) {
  const entry = llm?.adapters instanceof Map ? llm.adapters.get(provider) : undefined
  const adapter = entry?.adapter
  if (adapter === null || typeof adapter !== 'object') return null
  return {
    provider,
    model,
    api: modelInfoOf(llm, provider, model)?.api,
    streamSimple: async (options, onSend) => {
      options?.signal?.throwIfAborted()
      // 识别请求的思考等级强制覆盖:不看模型目录声明是否支持,直接给模型一份
      // thinkingLevelMap 克隆——off 映射到 none(宿主对 off 会不传字段,上游默认思考),
      // 其他等级按原值下发。
      if (options?.reasoningEffort !== undefined) {
        const forcedStream = await streamWithForcedEffort(adapter, options, provider, model, onSend)
        if (forcedStream !== null) return forcedStream
        options.signal?.throwIfAborted()
      }
      if (typeof llm.prepareCall === 'function') {
        // 宿主 prepareCall 的 stream(options) 要求 options 与解析后的 config 严格相等;
        // 把识别控制项交给 prepareCall 的 config(而不是事后塞到 options)
        const call = await llm.prepareCall({
          provider,
          model,
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          reasoningEffort: options?.reasoningEffort,
        })
        const dispatchOptions = { ...options, ...call.config, provider, model }
        options?.signal?.throwIfAborted()
        onSend?.()
        return call.stream(dispatchOptions)
      }
      if (typeof adapter.prepareCall === 'function') {
        const call = await adapter.prepareCall(provider, model)
        options?.signal?.throwIfAborted()
        onSend?.()
        return call.stream({ ...options, provider, model })
      }
      onSend?.()
      return adapter.stream({ ...options, provider, model })
    },
  }
}

// 强制下发时 off 的线上值:宿主对 off 不传字段,只有 none 才真正关掉思考。
const FORCED_WIRE_EFFORT = { off: 'none' }

/**
 * 用「思考等级映射到 wire 值」的模型克隆走 adapter 的 streamWithSnapshot;拿不到内部入口时返回 null,
 * 由调用方回退到宿主 prepareCall。
 */
async function streamWithForcedEffort(adapter, options, provider, model, onSend) {
  if (typeof adapter.current !== 'function' || typeof adapter.streamWithSnapshot !== 'function') return null
  const snapshot = adapter.current()
  if (snapshot?.models?.getModel === undefined) return null
  const original = snapshot.models.getModel(provider, model)
  if (original === undefined || original === null) return null
  const effort = options.reasoningEffort
  const wire = FORCED_WIRE_EFFORT[effort] ?? effort
  // 强制覆盖:即使模型目录声明不支持该等级(映射为 null)或非思考模型,也按请求下发
  const cloned = {
    ...original,
    reasoning: true,
    thinkingLevelMap: { ...original.thinkingLevelMap, [effort]: wire },
  }
  const proxied = new Proxy(snapshot.models, {
    get(target, key) {
      if (key === 'getModel') return (p, id) => (p === provider && id === model ? cloned : target.getModel(p, id))
      const value = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      return (...args) => {
        const bound = value.apply(target, args)
        return bound
      }
    },
  })
  onSend?.()
  return adapter.streamWithSnapshot({ ...options, provider, model }, { ...snapshot, models: proxied })
}
