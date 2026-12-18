// 模型指纹检测路由:被动快照 + 显式 POST 触发的识别(会真实调用上游并计费)。
// 路由复用宿主连接闸门,不新增认证层;写请求走宿主闸门 + 同源 + JSON 三重闸门。

import { errorMessageOf } from './dubias.mjs'

const ROUTE_PREFIX = '/api/dsh-llm-pi-gateway/fingerprint'
const IDENTIFY_ROUTE = `${ROUTE_PREFIX}/identify`
const REFRESH_ROUTE = `${ROUTE_PREFIX}/refresh`
const HISTORY_ROUTE = `${ROUTE_PREFIX}/history`
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const SSE_CONTENT_TYPE = 'text/event-stream; charset=utf-8'
const MAX_BODY_BYTES = 16 * 1024
const REJECTION_MIN = 400
const REJECTION_MAX = 599
const DEFAULT_REJECTION = 403
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const HISTORY_FIELD_ERROR = '摘要须含 key'

// 历史路由的请求体:单个 summary 或 summaries 数组;缺 key 的条目不写
function historyTargets(body) {
  const list = Array.isArray(body.summaries) ? body.summaries : [body.summary ?? body]
  return list.filter((item) => item !== null && typeof item === 'object'
    && typeof item.key === 'string' && item.key.length > 0)
}

// 识别目标既可以单发 provider/model,也可以发 targets 数组(多模型同时识别)
function identifyTargets(body) {
  const list = Array.isArray(body.targets)
    ? body.targets
    : [{ provider: body.provider, model: body.model }]
  const targets = list
    .map((item) => ({
      provider: typeof item?.provider === 'string' ? item.provider : '',
      model: typeof item?.model === 'string' ? item.model : '',
    }))
    .filter((item) => item.provider.length > 0 && item.model.length > 0)
  return targets.length === 0 ? null : targets
}

const fmt = (item) => `${item.provider}/${item.model}`

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
  res.end(JSON.stringify(payload))
}

// SSE 识别:每个模型各跑一轮,挑战开始/流式片段/样本结束/评分结果分事件推出
async function streamIdentify(res, resolved, identify) {
  res.writeHead(200, {
    'content-type': SSE_CONTENT_TYPE,
    connection: 'keep-alive',
    'cache-control': 'no-cache',
  })
  const send = (event, payload) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  for (const entry of resolved) send('start', { key: entry.key })
  await Promise.all(resolved.map(async (entry) => {
    try {
      const outcome = await identify(entry.item, entry.target, {
        onChallenge: (index, prompt, expected) => send('challenge', { key: entry.key, index, prompt, expected }),
        onRequest: (index, request) => send('request', { key: entry.key, index, ...request }),
        onDelta: (index, text) => send('delta', { key: entry.key, index, text }),
        onReasoning: (index, text) => send('reasoning', { key: entry.key, index, text }),
        onSample: (index, note) => send('sample', { key: entry.key, index, ...note }),
      })
      send('result', { key: entry.key, ...entry.item, ...outcome })
    } catch (error) {
      send('result', {
        key: entry.key,
        ...entry.item,
        error: errorMessageOf(error instanceof Error ? error.message : String(error)),
      })
    }
  }))
  send('done', { count: resolved.length })
  res.end()
}

// 宿主闸门拒绝则按状态码结束响应;服务缺失(非 web 传输)时放行。
function rejectUnadmitted(ctx, req, res) {
  let rejection
  try {
    const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    rejection = connection?.requestRejection?.(req)
  } catch {
    rejection = DEFAULT_REJECTION
  }
  if (rejection === undefined) return false
  const status = Number.isInteger(rejection) && rejection >= REJECTION_MIN && rejection <= REJECTION_MAX
    ? rejection
    : DEFAULT_REJECTION
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(status === 401 ? 'unauthorized' : 'forbidden')
  return true
}

// 写方法只接受 JSON 与同源:跨站表单无预检,内容类型必须显式;Origin 存在即比对 Host。
function rejectWriteGate(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (!WRITE_METHODS.has(method)) return false
  const origin = req.headers?.origin
  const host = req.headers?.host
  if (typeof origin === 'string' && origin.length > 0) {
    let same = false
    try {
      same = typeof host === 'string' && new URL(origin).host.toLowerCase() === host.toLowerCase()
    } catch {
      same = false
    }
    if (!same) {
      sendJson(res, 403, { error: '跨源请求被拒绝' })
      return true
    }
  }
  const essence = String(req.headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (essence !== 'application/json') {
    sendJson(res, 400, { error: 'content-type 须为 application/json' })
    return true
  }
  return false
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * 注册指纹路由(仅宿主 web 传输存在时生效)。
 * @param {object} ctx cordis 上下文
 * @param {{fingerprint: object, providersFor: () => object[] | Promise<object[]>, resolveCall: (provider: string, model: string) => object | null, identify?: (req: object, route: object) => Promise<object>, refresh?: () => Promise<object>, history?: object}} deps
 * @returns {() => void} 注销器
 */
export function registerFingerprintRoutes(ctx, { fingerprint, providersFor, resolveCall, identify, refresh, builtAt, history }) {
  const server = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  if (server === undefined || typeof server.register !== 'function') return () => {}
  const handler = async (req, res) => {
    if (rejectUnadmitted(ctx, req, res)) return
    if (rejectWriteGate(req, res)) return
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === ROUTE_PREFIX && (req.method === 'GET' || req.method === 'HEAD')) {
      const providers = await providersFor()
      const version = typeof builtAt === 'function' ? await Promise.resolve(builtAt()).catch(() => null) : null
      sendJson(res, 200, {
        routes: fingerprint.snapshot(),
        providers,
        builtAt: version,
        history: history?.snapshot?.() ?? {},
      })
      return
    }
    if (url.pathname === HISTORY_ROUTE && req.method === 'GET') {
      sendJson(res, 200, { history: history?.snapshot?.() ?? {} })
      return
    }
    if (url.pathname === HISTORY_ROUTE && req.method === 'POST') {
      if (typeof history?.putSummaries !== 'function') {
        sendJson(res, 501, { error: '指纹历史持久化未启用' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const targets = historyTargets(body)
        if (targets.length === 0) {
          sendJson(res, 400, { error: HISTORY_FIELD_ERROR })
          return
        }
        await history.putSummaries(targets)
        sendJson(res, 200, { history: history.snapshot() })
        return
      } catch (error) {
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    if (url.pathname === IDENTIFY_ROUTE && req.method === 'POST') {
      try {
        if (typeof identify !== 'function') {
          sendJson(res, 501, { error: '模型识别未启用' })
          return
        }
        const body = await readJsonBody(req)
        const targets = identifyTargets(body)
        if (targets === null) {
          sendJson(res, 400, { error: '缺少 provider 或 model' })
          return
        }
        const resolved = targets.map((item) => {
          const target = resolveCall(item.provider, item.model)
          return target === null
            ? null
            : { key: `${item.provider}/${item.model}`, item: { ...item, reasoningEffort: body.reasoningEffort }, target }
        })
        const unavailable = resolved.filter((entry) => entry === null).length > 0
          ? targets.filter((_, index) => resolved[index] === null)
          : []
        if (unavailable.length > 0) {
          sendJson(res, 404, { error: `未找到可识别的官方 route: ${unavailable.map(fmt).join(', ')}` })
          return
        }
        if (body.stream === true) {
          await streamIdentify(res, resolved, identify)
          return
        }
        const results = []
        for (const entry of resolved) {
          try {
            results.push({ ...entry.item, ...(await identify(entry.item, entry.target)) })
          } catch (error) {
            results.push({ ...entry.item, error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
          }
        }
        sendJson(res, 200, { results })
        return
      } catch (error) {
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    if (url.pathname === REFRESH_ROUTE && req.method === 'POST') {
      try {
        if (typeof refresh !== 'function') {
          sendJson(res, 501, { error: '模型识别未启用' })
          return
        }
        const outcome = await refresh()
        sendJson(res, 200, outcome)
        return
      } catch (error) {
        sendJson(res, 502, { error: errorMessageOf(error instanceof Error ? error.message : String(error)) })
        return
      }
    }
    sendJson(res, 404, { error: 'not found' })
  }
  const disposers = [ROUTE_PREFIX, IDENTIFY_ROUTE, REFRESH_ROUTE, HISTORY_ROUTE].map((path) => server.register({ kind: 'exact', path, handler }))
  return () => {
    for (const dispose of disposers) if (typeof dispose === 'function') dispose()
  }
}
