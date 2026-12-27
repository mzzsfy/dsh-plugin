// 各包独立发布。只修改 common-tools 内的源文件，再运行 scripts/sync-route-gate.mjs。
const DEFAULT_REJECTION = 403
const UNAVAILABLE = 503

export function rejectionStatus(status) {
  if (status === undefined) return undefined
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : DEFAULT_REJECTION
}

// 仅精简上下文可省略 bail；required 没有裁决不等于允许匿名访问。
export function hostRejection(ctx, req, transport) {
  try {
    if (typeof ctx?.bail !== 'function') return undefined
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
    const admission = ctx.bail(webServer, 'webserver/authorize', {
      headers: req.headers ?? {},
      method: req.method,
      url: new URL(req.url ?? '/', 'http://dsh.invalid'),
      transport,
      signal: req.signal,
      socket: req.socket,
    }, 'required')
    if (admission === undefined) return UNAVAILABLE
    if (admission?.kind !== 'allow') return rejectionStatus(admission?.status) ?? DEFAULT_REJECTION
    const aborted = admission.peer?.signal?.aborted
    if (typeof aborted !== 'boolean') return UNAVAILABLE
    return aborted ? 401 : undefined
  } catch {
    return DEFAULT_REJECTION
  }
}

export function rejectUnadmitted(ctx, req, res) {
  const status = hostRejection(ctx, req, 'http')
  if (status === undefined) return false
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(status === 401 ? 'unauthorized' : status === UNAVAILABLE ? 'service unavailable' : 'forbidden')
  return true
}

export function withHostGate(ctx, handler) {
  return async (req, res) => {
    if (rejectUnadmitted(ctx, req, res)) return
    await handler(req, res)
  }
}

function sendGuardJson(res, status, error) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error }))
}

// 非浏览器请求可以不带 Origin，携带时只按 Host 比对。
export function canPublishFrom(origin, host) {
  if (origin === undefined) return true
  try {
    return typeof host === 'string' && new URL(origin).host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

export function rejectCrossOrigin(req, res) {
  if (canPublishFrom(req.headers?.origin, req.headers?.host)) return false
  sendGuardJson(res, 403, '跨源请求被拒绝')
  return true
}

export const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])
export function rejectNonJson(req, res) {
  const essence = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (essence === 'application/json') return false
  sendGuardJson(res, 400, 'content-type 须为 application/json')
  return true
}

export function withRouteGate(ctx, handler) {
  return withHostGate(ctx, async (req, res) => {
    if (WRITE_METHODS.has(String(req.method ?? '').toUpperCase())) {
      if (rejectCrossOrigin(req, res) || rejectNonJson(req, res)) return
    }
    await handler(req, res)
  })
}
