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

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
  res.end(JSON.stringify(payload))
}

function openStream(res, key, signal) {
  res.writeHead(200, {
    'content-type': SSE_CONTENT_TYPE,
    connection: 'keep-alive',
    'cache-control': 'no-cache',
  })
  const send = (event, data) => {
    if (signal.aborted || res.destroyed || res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify({ ...data, key })}\n\n`)
  }
  send('start')
  return {
    hooks: {
      onChallenge: (index, prompt, expected) => send('challenge', { index, prompt, expected }),
      onRequest: (index, request) => send('request', { index, ...request }),
      onRetry: (index, detail) => send('retry', { index, ...detail }),
      onDelta: (index, text) => send('delta', { index, text }),
      onReasoning: (index, text) => send('reasoning', { index, text }),
      onSample: (index, note) => send('sample', { index, ...note }),
    },
    finish(result) {
      send('result', result)
      send('done')
      res.end()
    },
  }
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
  const active = new Set()
  const lifetime = new AbortController()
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
        if (res.destroyed) return
        if (lifetime.signal.aborted) return sendJson(res, 503, { error: '识别服务已关闭' })
        const { provider, model, reasoningEffort } = body ?? {}
        if ([provider, model].some(id => typeof id !== 'string' || !id || id.trim() !== id) || body.targets !== undefined) {
          return sendJson(res, 400, { error: '每次识别须指定一个 provider 和 model' })
        }
        const key = `${provider}/${model}`
        if (active.has(key)) return sendJson(res, 409, { error: '该模型正在识别' })
        const target = resolveCall(provider, model)
        if (!target) return sendJson(res, 404, { error: `未找到可识别的官方 route: ${key}` })
        const item = { provider, model, reasoningEffort }
        const controller = new AbortController()
        const signal = AbortSignal.any([controller.signal, lifetime.signal])
        const abort = () => { if (!res.writableEnded) controller.abort() }
        active.add(key)
        res.once?.('close', abort)
        try {
          const stream = body.stream === true ? openStream(res, key, signal) : null
          let result
          try {
            result = await identify(item, target, { signal, ...stream?.hooks })
          } catch (error) {
            result = { error: errorMessageOf(error instanceof Error ? error.message : String(error)) }
          }
          if (controller.signal.aborted || res.destroyed) return
          if (signal.aborted) return res.end()
          if (stream) return stream.finish({ ...item, ...result })
          return sendJson(res, 200, { results: [{ ...item, ...result }] })
        } finally {
          active.delete(key)
          res.removeListener?.('close', abort)
        }
      } catch (error) {
        if (res.destroyed) return
        if (res.headersSent) return res.end()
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
    lifetime.abort()
    for (const dispose of disposers) if (typeof dispose === 'function') dispose()
  }
}
