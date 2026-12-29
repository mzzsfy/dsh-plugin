// api: REST 路由 /api/tunnel/*。宿主 webServer 仅支持 exact/prefix 注册,
// 本插件注册一条 prefix, handler 内按 method + 路径段表驱动分发(:name 路径段捕获);
// 隧道增删改查直通宿主半区 tunnelsApi(open/list/close 同一入口, 与 ai 工具面同表);
// 错误语义对齐仓内惯例: 业务错误中文透传, 系统级错误收敛固定文案并落插件事件日志。

const BODY_MAX_BYTES = 64 * 1024

export const ROUTE_PREFIX = '/api/tunnel'

export const MESSAGES = {
  notFound: '接口不存在',
  badJsonBody: '请求体不是合法 JSON',
  bodyTooLarge: '请求体超过上限',
  crossOrigin: '跨源请求被拒绝',
  badContentType: 'content-type 须为 application/json',
  systemError: '操作失败(系统级错误, 详见插件事件日志)',
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

// 跨源防护: 浏览器侧 CSRF 防线, 非身份认证(仓库安全边界约定: 上限即 Origin 与 Host
// 同源比对, 不做 Host 白名单/token)。无 Origin 的请求(非浏览器、同源导航)放行。
function rejectCrossOrigin(req, res) {
  const origin = req.headers?.origin
  if (typeof origin !== 'string' || origin === '') return false
  let sameOrigin = false
  try {
    sameOrigin = new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase()
  } catch {
    sameOrigin = false
  }
  if (sameOrigin) return false
  sendJson(res, 403, { error: MESSAGES.crossOrigin })
  return true
}

// 写路由强制 JSON: 简单请求(content-type 非 JSON)不触发预检, 是跨站写入的唯一通道。
// 媒体类型按 essence 精确比较(对齐 route-gate), 子串混入的伪装形态一律拒绝。
function rejectNonJson(req, res) {
  const contentType = req.headers ? String(req.headers['content-type'] || '') : ''
  const essence = contentType.split(';', 1)[0].trim().toLowerCase()
  if (essence === 'application/json') return false
  sendJson(res, 400, { error: MESSAGES.badContentType })
  return true
}

function respondError(res, error, logSystem) {
  const isSystem = Boolean(error && typeof error.code === 'string' && error.code !== '')
  if (isSystem && logSystem) logSystem(String(error && error.stack || error))
  const message = isSystem ? MESSAGES.systemError : (error && error.message ? error.message : String(error))
  sendJson(res, 400, { error: message })
}

// 读请求体: 超限只暂停流入并标记, 不销毁 socket——连接毁了 413 就送不出去;
// 响应收尾(finish)后再销毁请求, 防已暂停的流入把 socket 挂住
function readBody(req, res) {
  return new Promise((resolve, reject) => {
    let size = 0
    let over = false
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_MAX_BYTES) {
        over = true
        req.pause()
        reject(Object.assign(new Error(MESSAGES.bodyTooLarge), { overLimit: true }))
        return
      }
      if (!over) chunks.push(chunk)
    })
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', () => { if (!over) reject(new Error(MESSAGES.badJsonBody)) })
    res.on('finish', () => { if (over) req.destroy() })
  })
}

async function readJsonBody(req, res) {
  let body
  try {
    body = JSON.parse(await readBody(req, res))
  } catch (error) {
    if (error?.overLimit === true) throw error
    throw new Error(MESSAGES.badJsonBody)
  }
  return body && typeof body === 'object' ? body : {}
}

// readUi/updateUi: 设置读写在宿主半区(settings 服务语义归属 index.js), 此处仅路由
export function createApi({ tunnelsApi, readUi, updateUi, lanOrigin, logSystem }) {
  const routes = [
    { method: 'GET', segments: ['tunnels'], handler: async ({ url }) => {
      const result = await tunnelsApi.list({ probe: url.searchParams.get('probe') === '1' })
      return { items: result.tunnels, ...(result.persistenceWarning ? { persistenceWarning: result.persistenceWarning } : {}) }
    } },
    { method: 'POST', segments: ['tunnels'], handler: ({ req, body }) => {
      // entryHost: 本次管理请求所在的 Host, 唯一会因同名子域名隧道自劫持的地址
      const outcome = tunnelsApi.open({ ...body, entryHost: req.headers.host })
      if (!outcome.ok) throw new Error(outcome.error)
      return outcome
    } },
    { method: 'PATCH', segments: ['tunnels', ':name'], handler: async ({ req, params, body }) => {
      const outcome = await tunnelsApi.update({ name: params.name, patch: body, entryHost: req.headers.host })
      if (!outcome.ok) throw new Error(outcome.error)
      return outcome
    } },
    { method: 'DELETE', segments: ['tunnels', ':name'], handler: ({ params }) => tunnelsApi.close({ name: params.name }) },
    // 停止全部: 只改启用状态, 条目保留; 语义与逐条 PATCH enabled:false 一致
    { method: 'POST', segments: ['stop'], handler: () => tunnelsApi.stopAll() },
    { method: 'GET', segments: ['logs'], handler: ({ url }) => {
      const limit = url.searchParams.get('limit')
      const minMs = url.searchParams.get('minMs')
      const sinceMinutes = url.searchParams.get('sinceMinutes')
      return tunnelsApi.logs({
        name: url.searchParams.get('name') ?? undefined,
        limit: limit === null ? undefined : Number(limit),
        status: url.searchParams.get('status') ?? undefined,
        minMs: minMs === null ? undefined : Number(minMs),
        sinceMinutes: sinceMinutes === null ? undefined : Number(sinceMinutes),
        detail: url.searchParams.get('detail') === '1',
      })
    } },
    // 单条详情: 列表不带头部, 点开某条才取完整条目
    { method: 'GET', segments: ['logs', ':id'], handler: ({ params }) => {
      const outcome = tunnelsApi.logDetail({ id: Number(params.id) })
      if (!outcome.ok) throw new Error(outcome.error)
      return outcome
    } },
    { method: 'POST', segments: ['logs', 'clear'], handler: () => tunnelsApi.clearLogs() },
    { method: 'GET', segments: ['status'], handler: async () => {
      const result = await tunnelsApi.list()
      return { ui: readUi(), total: result.tunnels.length, lanOrigin: lanOrigin?.() }
    } },
    { method: 'GET', segments: ['ports'], handler: ({ url }) => tunnelsApi.listPorts({
      all: url.searchParams.get('all') === '1',
      refresh: url.searchParams.get('refresh') === '1',
    }) },
    { method: 'GET', segments: ['probe'], handler: async ({ url }) => {
      // host 缺省即本机; 带了就必须显式透传, 否则远端目标的探活会退化成探本机
      const outcome = await tunnelsApi.probePort(Number(url.searchParams.get('port')), url.searchParams.get('host') ?? undefined)
      if (!outcome.ok) throw new Error(outcome.error)
      return outcome
    } },
    { method: 'POST', segments: ['ui-settings'], handler: ({ body }) => updateUi(body) },
  ]

  function matchRoute(method, segments) {
    for (const route of routes) {
      if (route.method !== method || route.segments.length !== segments.length) continue
      const params = {}
      let matched = true
      for (let i = 0; i < segments.length && matched; i++) {
        const expected = route.segments[i]
        if (expected.startsWith(':')) {
          try {
            params[expected.slice(1)] = decodeURIComponent(segments[i])
          } catch {
            matched = false
          }
        } else matched = expected === segments[i]
      }
      if (matched) return { route, params }
    }
    return null
  }

  return {
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost')
      const pathname = url.pathname.startsWith(ROUTE_PREFIX + '/')
        ? url.pathname.slice(ROUTE_PREFIX.length)
        : url.pathname === ROUTE_PREFIX ? '/' : null
      if (pathname === null) {
        sendJson(res, 404, { error: MESSAGES.notFound })
        return
      }
      const segments = pathname.split('/').filter(Boolean)
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          if (rejectCrossOrigin(req, res)) return
          if (rejectNonJson(req, res)) return
        }
        const matched = matchRoute(req.method, segments)
        if (!matched) {
          sendJson(res, 404, { error: MESSAGES.notFound })
          return
        }
        const body = req.method === 'POST' || req.method === 'PATCH' ? await readJsonBody(req, res) : undefined
        sendJson(res, 200, await matched.route.handler({ req, res, url, params: matched.params, body }))
      } catch (error) {
        if (error?.overLimit === true) {
          sendJson(res, 413, { error: error.message })
          return
        }
        respondError(res, error, logSystem)
      }
    },
  }
}
