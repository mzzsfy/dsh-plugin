import { createHash, timingSafeEqual } from 'node:crypto'
import { audience } from './gate.mjs'
import { loginPage } from './login.mjs'

const BODY_LIMIT = 8 * 1024
const READ_DEADLINE = 10 * 1000
const PREFIX = '/api/web-auth/'
const HEADERS = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'strict-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}
const fail = status => { throw Object.assign(new Error(), { status }) }
const sha256 = text => createHash('sha256').update(text).digest()

function loginDocument() {
  const html = loginPage().replaceAll('\r\n', '\n')
  const hash = tag => {
    const text = html.split(`<${tag}>`)[1].split(`</${tag}>`)[0]
    return `'sha256-${sha256(text).toString('base64')}'`
  }
  return { html, csp: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; script-src ${hash('script')}; style-src ${hash('style')}` }
}

function json(res, status, body, cookie) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    ...HEADERS, 'content-type': 'application/json; charset=utf-8',
    ...(cookie ? { 'set-cookie': cookie } : {}),
  })
  res.end(JSON.stringify(body))
}

async function readBody(req, origin) {
  if (!origin || req.headers.origin !== origin) fail(403)
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(415)
  if (Number(req.headers['content-length']) > BODY_LIMIT) fail(413)
  const chunks = []
  let length = 0
  const timer = setTimeout(() => req.destroy(), READ_DEADLINE)
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > BODY_LIMIT) fail(413)
      chunks.push(chunk)
    }
  } finally { clearTimeout(timer) }
  let body
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } catch { fail(400) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400)
  return body
}

const errors = {
  400: '请求参数无效', 401: '登录凭据无效', 403: '请求未获授权', 405: '请求方法不支持',
  409: '初始化冲突，请刷新后重试', 413: '请求内容过大', 415: '仅接受 JSON', 429: '尝试次数过多，请稍后再试',
  503: '认证服务暂不可用',
}

export function installRoutes(ctx, { accounts, gate, trust, setupCode, routes }) {
  const { protocol } = ctx.webServer
  const page = loginDocument()
  const setupHash = typeof setupCode === 'string' && setupCode.length >= 32 ? sha256(setupCode) : undefined

  function route(path, auth, methods, run) {
    routes.defer(ctx.webServer.register({
      kind: 'exact', path, auth,
      async handler(req, res, peer) {
        try {
          if (routes.disposed) fail(503)
          if (!methods.includes(req.method)) fail(405)
          const origin = audience(req, protocol)
          const body = req.method === 'POST' ? await readBody(req, origin) : undefined
          // 读取请求体期间可能发生撤销；身份和账号会话都必须仍然有效。
          const session = auth === 'required' ? gate.lookup(req) : undefined
          if (auth === 'required' && (!session || peer?.signal?.aborted !== false)) fail(401)
          await run({ req, res, body, origin, id: session?.id, ip: req.socket.remoteAddress })
        } catch (error) {
          const status = Object.hasOwn(errors, error?.status) ? error.status : 503
          json(res, status, { error: errors[status] })
        }
      },
    }))
  }

  route('/login', 'anonymous', ['GET', 'HEAD'], ({ req, res }) => {
    res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': page.csp })
    res.end(req.method === 'HEAD' ? undefined : page.html)
  })
  route(PREFIX + 'status', 'anonymous', ['GET'], ({ res }) => json(res, 200, { initialized: accounts.initialized() }))
  for (const action of ['setup', 'login']) {
    route(PREFIX + action, 'anonymous', ['POST'], async ({ req, res, body, origin, ip }) => {
      if (action === 'setup') {
        if (accounts.initialized()) fail(409)
        if (!setupHash) fail(503)
        if (typeof body.setupCode !== 'string' || !timingSafeEqual(setupHash, sha256(body.setupCode))) fail(403)
      }
      const session = await accounts[action]({ username: body.username, password: body.password,
        audience: origin, ip, label: req.headers['user-agent'] })
      json(res, 200, { ok: true }, gate.cookie(session))
    })
  }
  route(PREFIX + 'settings', 'required', ['GET', 'POST'], async ({ res, body, id, ip }) => {
    if (!body) {
      json(res, 200, { ...accounts.settings({ id }), currentId: id, trust: trust.status() })
      return
    }
    const { currentPassword, sessionDays, autoTrust, maxHosts } = body
    await accounts.configure({ id, currentPassword, sessionDays, autoTrust, maxHosts, ip })
    trust.configure(accounts.policy())
    json(res, 200, { ok: true })
  })
  route(PREFIX + 'account', 'required', ['POST'], async ({ res, body, id, ip }) => {
    const { currentPassword, username, password } = body
    await accounts.change({ id, ip, currentPassword, username, password })
    json(res, 200, { ok: true }, gate.cookie(null))
  })
  for (const action of ['revoke', 'logout']) {
    route(PREFIX + action, 'required', ['POST'], ({ res, body, id }) => {
      const target = action === 'logout' ? id : body.id
      accounts.revoke({ id: target })
      json(res, 200, { ok: true }, target === id ? gate.cookie(null) : undefined)
    })
  }

  routes.defer(ctx.on('webserver/request', async (req, res, next) => {
    if (routes.disposed) return next()
    let redirect
    try {
      trust.observe(req)
      const url = new URL(req.url, 'http://dsh.invalid')
      redirect = req.method === 'GET' && url.pathname === '/' && !url.searchParams.has('token') && !gate.lookup(req)
      if (redirect) {
        const source = ctx.bail(ctx.webServer, 'webserver/authorize', {
          url, method: req.method, headers: req.headers, socket: req.socket, transport: 'http',
        }, 'anonymous')
        if (source?.kind !== 'allow') {
          const status = source?.kind === 'deny' ? 403 : 503
          json(res, status, { error: errors[status] })
          return
        }
      }
    } catch { json(res, 503, { error: errors[503] }); return }
    if (!redirect) return next()
    res.writeHead(303, { ...HEADERS, location: '/login' })
    res.end()
  }, { prepend: true }))
}
