// 模型指纹检测:被动观测真实流式响应(零额外请求)。结论只作证据展示,不声称鉴定出
// 某个模型;黑盒 API 无法证明具体模型身份。

import { createHash } from 'node:crypto'

/** 被动指纹环形缓冲容量(每 route 最近几次观测)。 */
export const OBSERVATION_LIMIT = 32

const shortHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12)

/** 响应 model 回显与请求 model 是否不一致。 */
function modelMismatch(observedModel, requestedModel) {
  if (typeof observedModel !== 'string' || typeof requestedModel !== 'string') return false
  if (observedModel.length === 0 || requestedModel.length === 0) return false
  return observedModel.toLowerCase() !== requestedModel.toLowerCase()
}

/** 响应 id 家族:去掉不确定长度,只留可比前缀/形状。 */
export function idFamily(value) {
  if (typeof value !== 'string' || value.length === 0) return 'none'
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return 'uuid'
  const prefix = /^[A-Za-z][A-Za-z0-9]{0,11}[-_]/.exec(value)?.[0]
  const rest = prefix === undefined ? value : value.slice(prefix.length)
  const hex = /^[0-9a-f]+$/i.test(rest)
  const shape = hex ? `hex${Math.min(rest.length, 64)}` : `alnum${Math.min(rest.length, 64)}`
  return prefix === undefined ? shape : `${prefix.slice(0, -1).toLowerCase()}:${shape}`
}

const usageKeysOf = (usage) => (usage === null || typeof usage !== 'object' ? [] : Object.keys(usage).sort())

// 协议族仅作展示与聚合,不参与模型身份判定
const PROTOCOL_FAMILY = {
  'openai-completions': 'chat-completions',
  'openai-responses': 'responses',
  'anthropic-messages': 'messages',
}
const familyOf = (api) => PROTOCOL_FAMILY[api] ?? (typeof api === 'string' && api.length > 0 ? api : 'unknown')

/**
 * 内部观测记录:一次真实响应。
 * @param {{api?: string, requestedModel?: string, events: unknown[], startedAt: number, respondedAt: number, source: string}} input
 */
function buildObservation({ api, requestedModel, events, startedAt, respondedAt, source }) {
  let systemFingerprint = ''
  let responseModel = ''
  let responseId = ''
  let stopReason = ''
  let usage = null
  let chunkCount = 0
  let textChars = 0
  let reasoningChars = 0
  const blockTypes = new Set()
  let firstChunkAt = null
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    // pi-ai 事件层(done/error 携带完整 message)
    const message = event.type === 'done' ? event.message : event.type === 'error' ? event.error : undefined
    if (message !== undefined && typeof message === 'object') {
      if (typeof message.systemFingerprint === 'string') systemFingerprint = message.systemFingerprint
      if (typeof message.model === 'string') responseModel = message.model
      if (typeof message.responseId === 'string') responseId = message.responseId
      else if (typeof message.id === 'string') responseId = message.id
      if (typeof message.stopReason === 'string') stopReason = message.stopReason
      if (message.usage !== undefined) usage = message.usage
      if (Array.isArray(message.content)) for (const block of message.content) {
        if (block && typeof block.type === 'string') blockTypes.add(block.type)
      }
    }
    if (event.partial !== undefined && typeof event.partial === 'object') {
      if (typeof event.partial.model === 'string') responseModel = event.partial.model
      if (typeof event.partial.systemFingerprint === 'string') systemFingerprint = event.partial.systemFingerprint
      if (Array.isArray(event.partial.content)) for (const block of event.partial.content) {
        if (block && typeof block.type === 'string') blockTypes.add(block.type)
      }
    }
    // pi-ai 事件层
    if (event.type === 'text_start') blockTypes.add('text')
    if (event.type === 'thinking_start') blockTypes.add('thinking')
    if (event.type === 'toolcall_start') blockTypes.add('toolCall')
    if (event.type === 'text_delta' && typeof event.delta === 'string') {
      textChars += event.delta.length
      chunkCount += 1
    }
    if (event.type === 'thinking_delta' && typeof event.delta === 'string') {
      reasoningChars += event.delta.length
      chunkCount += 1
    }
    // dsh-llm chunk 协议(识别经宿主 prepareCall 流经此层)
    if (event.type === 'block-start' && typeof event.blockType === 'string') blockTypes.add(event.blockType)
    if (event.type === 'block-end' && event.block?.type === 'text' && typeof event.block.text === 'string') {
      textChars += event.block.text.length
      chunkCount += 1
    }
    if (event.type === 'block-end' && event.block?.type === 'reasoning' && typeof event.block.text === 'string') {
      reasoningChars += event.block.text.length
      chunkCount += 1
    }
    if (event.type === 'text-delta' && typeof event.text === 'string') {
      textChars += event.text.length
      chunkCount += 1
    }
    if (event.type === 'reasoning-delta' && typeof event.text === 'string') {
      reasoningChars += event.text.length
      chunkCount += 1
    }
    if (event.type === 'usage' && event.usage !== undefined) usage = event.usage
    if (event.type === 'finish' && event.reason !== undefined && typeof event.reason === 'object') {
      if (typeof event.reason.kind === 'string') stopReason = event.reason.kind
    }
    if (firstChunkAt === null) firstChunkAt = Date.now()
  }
  const protocol = {
    api: typeof api === 'string' ? api : '',
    family: familyOf(api),
    requestedModel: typeof requestedModel === 'string' ? requestedModel : '',
    responseModel,
  }
  const response = {
    idFamily: idFamily(responseId),
    systemFingerprint,
    stopReason,
    usageKeys: usageKeysOf(usage),
  }
  const behavior = {
    chunkCount,
    textChars,
    reasoningChars,
    firstChunkMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
    totalMs: respondedAt - startedAt,
    blockTypes: [...blockTypes].sort(),
  }
  return {
    source,
    protocol,
    response,
    behavior,
    mismatch: modelMismatch(responseModel, protocol.requestedModel),
    empty: textChars === 0 && reasoningChars === 0 && responseModel.length === 0
      && responseId.length === 0 && stopReason.length === 0,
    fingerprint: `fp_${shortHash({ protocol, response })}`,
  }
}

/** 合并多个观测为 route 摘要(指纹集合 + 响应字段形状集合)。 */
function summarize(observations) {
  const fingerprints = new Set()
  const ids = new Set()
  const models = new Set()
  const systemFingerprints = new Set()
  const usageSets = new Set()
  let mismatch = false
  let empty = true
  for (const observation of observations) {
    fingerprints.add(observation.fingerprint)
    ids.add(observation.response.idFamily)
    if (observation.protocol.responseModel) models.add(observation.protocol.responseModel)
    if (observation.response.systemFingerprint) systemFingerprints.add(observation.response.systemFingerprint)
    if (observation.response.usageKeys.length > 0) usageSets.add(observation.response.usageKeys.join(','))
    if (observation.mismatch) mismatch = true
    if (!observation.empty) empty = false
  }
  return {
    count: observations.length,
    fingerprints: [...fingerprints],
    idFamilies: [...ids],
    responseModels: [...models],
    systemFingerprints: [...systemFingerprints],
    usageShapes: [...usageSets],
    mismatch,
    empty,
    last: observations.at(-1) ?? null,
  }
}

const routeKeyOf = (req) => `${req.provider}\u0000${req.model}`

/** 装饰器侧把 (options, model) 归一为指纹路由 req:provider/model/api。 */
export function routeRequestOf(options, model) {
  return {
    provider: typeof options?.provider === 'string' ? options.provider : undefined,
    model: typeof model?.id === 'string' ? model.id : undefined,
    api: typeof model?.api === 'string' ? model.api : undefined,
  }
}

/**
 * 建立模型指纹检测器:被动观测挂在 streamSimple 返回的异步流外侧。
 */
export function createModelFingerprint() {
  const routes = new Map()
  const routeOf = (req) => {
    const key = routeKeyOf(req)
    let route = routes.get(key)
    if (route === undefined) {
      route = { provider: req.provider, model: req.model, observations: [] }
      routes.set(key, route)
    }
    return route
  }

  /** 记录一条被动观测;同一路由超过上限按最旧淘汰。 */
  const record = (req, observation) => {
    const route = routeOf(req)
    route.observations.push(observation)
    if (route.observations.length > OBSERVATION_LIMIT) {
      route.observations.splice(0, route.observations.length - OBSERVATION_LIMIT)
    }
    return observation
  }

  /**
   * 被动观察:包装真实 streamSimple 的异步返回,喂给观测器,不消费也不改写内容。
   * 整条流只在终止 chunk 落一条观测(流中间态与终止事件合并成同一记录)。
   * @param {{provider?: string, model?: string, api?: string}} req
   * @param {unknown} value 原始 streamSimple 返回值
   */
  const observeStream = (req, value) => {
    if (typeof req?.provider !== 'string' || typeof req?.model !== 'string') return value
    if (value === null || typeof value !== 'object' || typeof value[Symbol.asyncIterator] !== 'function') return value
    const startedAt = Date.now()
    const events = []
    const iterator = value[Symbol.asyncIterator]()
    const wrap = {
      async next(...args) {
        const result = await iterator.next(...args)
        if (result?.done) {
          record(req, buildObservation({
            api: req.api,
            requestedModel: req.model,
            events,
            startedAt,
            respondedAt: Date.now(),
            source: 'passive',
          }))
          return result
        }
        events.push(result.value)
        return result
      },
      async return(...args) {
        return typeof iterator.return === 'function' ? iterator.return(...args) : { done: true, value: undefined }
      },
      async throw(...args) {
        return typeof iterator.throw === 'function' ? iterator.throw(...args) : Promise.reject(args[0])
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
    return { [Symbol.asyncIterator]: () => wrap }
  }

  const snapshot = () => [...routes.values()].map((route) => ({
    provider: route.provider,
    model: route.model,
    passive: summarize(route.observations),
  }))

  return { observeStream, record, snapshot }
}
