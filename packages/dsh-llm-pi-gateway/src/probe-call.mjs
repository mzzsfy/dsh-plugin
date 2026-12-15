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
    streamSimple: async (options) => {
      // 关闭思考:宿主把 effort='off' 翻译成「不传 reasoning 字段」,上游对不传的请求
      // 默认开启思考;要真正关掉得显式发 reasoning_effort=none,而那只能由 pi-ai 从
      // 模型的 thinkingLevelMap.off 得到。这里给模型一份 off='none' 的克隆。
      if (options?.reasoningEffort === 'off') {
        const offStream = await streamWithOffDisabled(adapter, options, provider, model)
        if (offStream !== null) return offStream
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
        return call.stream(dispatchOptions)
      }
      if (typeof adapter.prepareCall === 'function') {
        const call = await adapter.prepareCall(provider, model)
        return call.stream({ ...options, provider, model })
      }
      return adapter.stream({ ...options, provider, model })
    },
  }
}

/**
 * 用「off 映射到 none」的模型克隆走 adapter 的 streamWithSnapshot;拿不到内部入口时返回 null,
 * 由调用方回退到宿主 prepareCall。
 */
async function streamWithOffDisabled(adapter, options, provider, model) {
  if (typeof adapter.current !== 'function' || typeof adapter.streamWithSnapshot !== 'function') return null
  const snapshot = adapter.current()
  if (snapshot?.models?.getModel === undefined) return null
  const original = snapshot.models.getModel(provider, model)
  if (original === undefined || original === null) return null
  const cloned = { ...original, thinkingLevelMap: { ...original.thinkingLevelMap, off: 'none' } }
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
  return adapter.streamWithSnapshot({ ...options, provider, model }, { ...snapshot, models: proxied })
}
