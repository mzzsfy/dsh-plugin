import { z } from 'zod'
import { StockError, fail } from './market-model.mjs'
import { withRouteGate } from './route-gate.mjs'
const PREFIX = '/api/stock-assistant'
const PROVIDER_CHECK_TIMEOUT_MS = 60 * 1000, DEFAULT_ROUTE_TIMEOUT_MS = 10 * 1000
const RECEIPT_WRITES = new Set(['watchlist', 'preferences', 'configuration', 'credential'])
const budget = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
const operationSchema = z.object({ operationId: z.uuid(), expectedRevision: z.number().int().nonnegative() })
const expectedServerEpoch = z.uuid().optional()
const configurationOperationSchema = operationSchema.extend({ expectedServerEpoch })
const credentialVersionsSchema = z.object({ operationId: z.uuid(), expectedServerEpoch: z.uuid(), expectedRoutingRevision: z.number().int().nonnegative() })
function body(req, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0
    const cleanup = () => {
      req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted)
      signal.removeEventListener('abort', cancel)
    }
    const error = reason => { cleanup(); req.pause(); reject(reason) }
    const cancel = () => error(signal.reason)
    const aborted = () => error(new StockError('CANCELLED', '请求已断开', 503))
    const data = chunk => {
      size += chunk.length
      if (size > 64 * 1024) return error(new StockError('BODY_TOO_LARGE', '请求内容过大', 413))
      chunks.push(chunk)
    }
    const end = () => {
      cleanup()
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch { reject(new StockError('INVALID_JSON', '请求必须为JSON', 400)) }
    }
    if (signal.aborted) return cancel()
    if (req.aborted || req.destroyed) return aborted()
    req.once('error', error); req.once('aborted', aborted); req.once('end', end); req.on('data', data)
    signal.addEventListener('abort', cancel, { once: true })
  })
}
function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value))
}
export function registerRoutes(webServer, app, ctx) {
  const handlers = {
    snapshot: ['GET', () => app.snapshot()],
    operation: ['GET', input => app.operation(z.uuid().parse(input.operationId))],
    search: ['GET', async (input, signal) => await app.search(input.q || '', input.phase === 'remote' ? 'remote' : 'local', signal)],
    browse: ['GET', (input, signal) => app.browse(input, signal)],
    watchlist: ['POST', input => { operationSchema.parse(input); return app.watchlist(input) }],
    preferences: ['POST', input => { operationSchema.parse(input); return app.preferences({ ...input, payload: input.patch }) }],
    configuration: ['POST', input => { configurationOperationSchema.parse(input); return app.configuration({ ...input, payload: { providers: input.providers, routes: input.routes } }) }],
    'provider-check': ['POST', (input, signal) => app.providerCheck(input, signal)],
    credential: ['POST', input => { credentialVersionsSchema.parse(input); return app.credential(input) }],
    'catalog-sync': ['POST', (input, signal) => app.sync(input, signal)],
    'route-selection': ['POST', (input, signal) => app.routeSelection(input, signal)],
    refresh: ['POST', (input, signal) => app.refresh(input, signal)],
    kline: ['GET', (input, signal) => app.kline(input, signal)],
    info: ['GET', (input, signal) => app.info({ since: input.since === undefined ? null : Number(input.since) }, signal)],
    flow: ['GET', (input, signal) => app.flow({ market: input.market }, signal)],
    // 组合文件走独立路由而不是塞进 watchlist: 它是整体替换语义, 与单条自选操作不是一回事
    'portfolio-export': ['GET', () => app.exportPortfolio()],
    'portfolio-import': ['POST', input => app.mergePortfolio(input.file)],
  }
  const controllers = new Set(), disposers = []
  let stopped = false
  try {
    for (const [name, [method, action]] of Object.entries(handlers)) {
      // 写方法与读方法统一走共享闸门: 宿主闸门恒过; 写方法再叠同源与 JSON content-type。
      // GET 无写副作用, 只回问宿主闸门。
      const handle = async (req, res) => {
        if (stopped) return json(res, 503, { ok: false, error: { code: 'STOPPED', message: '工具已停止' } })
        if (req.method !== method) { res.setHeader('Allow', method); return json(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持' } }) }
        const controller = new AbortController(); controllers.add(controller)
        const { signal } = controller, start = Date.now()
        const onClose = () => { if (!res.writableEnded) controller.abort(new StockError('CANCELLED', '请求已断开', 503)) }
        res.on('close', onClose)
        let timer, deadline, accepted, releaseWait
        const expire = () => controller.abort(new StockError('TIMEOUT', '操作超时，请稍后核对结果', 504))
        const arm = timeout => {
          clearTimeout(timer); deadline = start + timeout
          if (Date.now() >= deadline) expire(); else timer = setTimeout(expire, deadline - Date.now())
        }
        const check = () => { if (Date.now() >= deadline) expire(); if (res.destroyed) onClose(); signal.throwIfAborted() }
        try {
          arm(budget(app.routeTimeoutMs?.(), DEFAULT_ROUTE_TIMEOUT_MS)); check()
          const input = method === 'GET' ? Object.fromEntries(new URL(req.url, 'http://local').searchParams) : await body(req, signal)
          check()
          if (method === 'POST' && (input === null || typeof input !== 'object' || Array.isArray(input))) fail('INVALID_REQUEST', '请求内容必须为JSON对象')
          if (name === 'provider-check') arm(budget(app.providerCheckTimeoutMs?.(input), PROVIDER_CHECK_TIMEOUT_MS))
          check()
          const cancelled = new Promise((_, reject) => {
            const abort = () => reject(signal.reason)
            signal.addEventListener('abort', abort, { once: true }); releaseWait = () => signal.removeEventListener('abort', abort)
          })
          const work = action(input, signal)
          if (RECEIPT_WRITES.has(name)) accepted = input.operationId
          const data = await Promise.race([work, cancelled])
          json(res, 200, { ok: true, data })
        } catch (e) {
          if (accepted && signal.aborted && e === signal.reason) return json(res, 202, { ok: true, data: { operationId: accepted, status: 'pending' } })
          // 中止未读完的请求体后不复用该连接，响应仍有机会送达。
          if (method === 'POST' && req.complete === false) res.setHeader('Connection', 'close')
          const error = e instanceof StockError ? e : new StockError('INVALID_REQUEST', e instanceof z.ZodError ? '请求参数格式错误' : '股票工具请求失败', e instanceof z.ZodError ? 400 : 500)
          // 服务端失败必须有痕迹: 只记路由与错误码, 不记文案(文案可能带上游地址与凭据形态)。
          // 客户端关页/切详情触发的取消不是故障, 记成 5xx 只会让日志看起来一直在报错
          if (error.status >= 500 && error.code !== 'CANCELLED') ctx?.logger?.warn?.(`股票助手请求失败: ${name} ${error.code} (${error.status})`)
          json(res, error.status, { ok: false, error: { code: error.code, message: error.message, retryable: error.retryable, retryAfterMs: error.retryAfterMs }, ...(error.details === undefined ? {} : { details: error.details }), ...(error.revision === undefined ? {} : { revision: error.revision }), ...(e.snapshot ? { snapshot: e.snapshot } : {}) })
        } finally { clearTimeout(timer); releaseWait?.(); controllers.delete(controller); res.removeListener('close', onClose) }
      }
      disposers.push(webServer.register({ kind: 'exact', path: `${PREFIX}/${name}`, handler: withRouteGate(ctx, handle) }))
    }
  } catch (e) { for (const dispose of disposers.reverse()) dispose(); throw e }
  return () => { stopped = true; for (const dispose of disposers.reverse()) dispose(); for (const c of controllers) c.abort(new StockError('CANCELLED', '工具已停止', 503)); controllers.clear() }
}
