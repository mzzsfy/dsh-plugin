import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { check } from './station.mjs'

const API = '/api/web-auth'

export async function setupCandidate(station, credentials, { stage, http, record, observe }) {
  stage('AUTH-01:setup-code-required')
  const missing = await http(station, `${API}/setup`, { data: credentials })
  const state = await http(station, `${API}/status`)
  record({ status: missing.status, initialized: state.json?.initialized === true },
    missing.status === 403 && !missing.cookie && state.json?.initialized === false)
  stage('AUTH-01:setup')
  const setup = await http(station, `${API}/setup`, { data: { ...credentials, setupCode: station.setupCode } })
  record({ status: setup.status, issued: Boolean(setup.cookie) }, setup.status === 200 && setup.json?.ok === true && Boolean(setup.cookie))
  stage('AUTH-01:settings')
  const settings = await http(station, `${API}/settings`, { cookie: setup.cookie })
  record({ status: settings.status, autoTrust: settings.json?.autoTrust === true },
    settings.status === 200 && Boolean(settings.json?.currentId) && settings.json.autoTrust === false)
  stage('AUTH-03:setup-logout')
  const logout = await http(station, `${API}/logout`, { cookie: setup.cookie, data: {} })
  record({ status: logout.status }, logout.status === 200 && logout.json?.ok === true)
  await observe(station, 'AUTH-03:revoked-setup', setup.cookie, false)
}

export async function launch(env, signal) {
  for (const channel of [undefined, 'chrome', 'msedge']) {
    signal.throwIfAborted()
    let browser
    try {
      browser = await chromium.launch({
        channel, headless: true, env, handleSIGINT: false, handleSIGTERM: false,
        args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1'],
      })
    } catch {
      signal.throwIfAborted()
      continue
    }
    // 启动不能中途打断；取消后返回的实例由这里收回，不交给调用方。
    if (signal.aborted) {
      await browser.close()
      signal.throwIfAborted()
    }
    return browser
  }
  check(false, 'browser-unavailable')
}

function trackMux(page, endpoint) {
  const connections = []
  page.on('websocket', socket => {
    if (socket.url() !== endpoint) return
    const state = { ready: false, failed: false, get closed() { return socket.isClosed() } }
    connections.push(state)
    const streams = new Set()
    socket.on('framesent', ({ payload }) => {
      try {
        const message = JSON.parse(String(payload))
        if (message.type === 'open' && message.endpoint === '$events') streams.add(message.streamId)
      } catch { /* 非事件帧不能证明登录成功 */ }
    })
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload))
        if (streams.has(frame.streamId) && frame.type === 'item' && frame.value?.type === 'ready' && frame.value.clientId) state.ready = true
      } catch { /* 只认匹配的就绪帧 */ }
    })
    socket.on('socketerror', () => { state.failed = true })
  })
  return connections
}

export async function browserLogout(station, active, post, { stage, record, requireHost }) {
  const { signal, mode } = station
  stage('AUTH-06:before-logout-ws')
  requireHost(station)
  const live = active.ready && !active.failed && !active.closed
  record({ live }, live)
  // 保持同一观测对象；退出请求在途时发生的关闭也计入，不能等响应后再监听。
  stage('AUTH-03:browser-logout')
  const logout = await post()
  record({ status: logout.status() }, logout.status() === 200 && (await logout.json()).ok === true)
  stage('AUTH-06:logout-ws')
  const closeDeadline = Date.now() + 5 * 1000
  while (!active.closed && Date.now() < closeDeadline) await delay(100, undefined, { signal })
  requireHost(station)
  record({ closed: active.closed }, mode === 'A' ? undefined : active.closed)
}

export async function passwordBrowser(station, credentials, tools) {
  const { stage, record, requireHost, rpcEnvelope, rpcOk, RPC, MUX, IO_MS } = tools
  const { base, mode, plugin, signal } = station
  const api = mode === 'A' ? '/api/auth' : API
  const wsBase = base.replace('http:', 'ws:')
  stage('AUTH-15:browser')
  const browser = await launch(station.env, signal)
  const stop = () => { void browser.close().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    requireHost(station)
    tools.browser(browser.version())
    const context = await browser.newContext({ serviceWorkers: 'block' })
    context.setDefaultTimeout(IO_MS)
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      return station.owns() && url.origin === base && !url.searchParams.has('token') ? route.continue() : route.abort()
    })
    await context.routeWebSocket(url => !station.owns() || url.origin !== wsBase, route => route.close())
    const page = await context.newPage()
    const connections = trackMux(page, `${wsBase}${MUX}`)
    let errors = 0
    page.on('pageerror', () => { errors++ })
    stage('AUTH-02:clean-context')
    const empty = (await context.cookies()).length === 0
    record({ empty }, empty)
    const entry = await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
    check(entry?.status() === 200 && page.url() === `${base}/login`, 'login-page')
    await page.locator('input[name="username"]').fill(credentials.username)
    await page.locator('input[name="password"]').fill(credentials.password)
    stage('AUTH-02:password-login')
    const [login] = await Promise.all([
      page.waitForResponse(res => res.url() === `${base}${api}/login` && res.request().method() === 'POST'),
      page.locator('button[type="submit"]').click(),
    ])
    // 页面收到成功 JSON 后立即导航；不能等旧文档销毁后再读取响应体。
    record({ status: login.status() }, login.status() === 200)
    await page.waitForURL(`${base}/`, { waitUntil: 'domcontentloaded' })
    let active
    for (const action of ['login', 'refresh']) {
      stage(`AUTH-06:${action}:browser-ws`)
      const start = action === 'refresh' ? connections.length : 0
      if (action === 'refresh') await page.reload({ waitUntil: 'domcontentloaded' })
      const deadline = Date.now() + IO_MS * 3
      do {
        requireHost(station)
        active = connections.findLast((ws, index) => index >= start && ws.ready && !ws.failed && !ws.closed)
        if (!active) await delay(100, undefined, { signal })
      } while (!active && Date.now() < deadline)
      record({ ready: Boolean(active), sockets: connections.length }, Boolean(active))
      stage(`AUTH-05:${action}:browser-rpc`)
      const data = rpcEnvelope()
      const response = await page.evaluate(async ({ path, data, timeout }) => {
        const result = await fetch(path, { method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(timeout) })
        return { status: result.status, json: await result.json() }
      }, { path: `/api/${RPC}`, data, timeout: IO_MS })
      const business = rpcOk(response.json, data.rpcId, plugin)
      record({ status: response.status, business }, response.status === 200 && business)
    }
    stage('AUTH-15:session')
    requireHost(station)
    const options = { maxRedirects: 0, timeout: IO_MS, headers: { origin: base, referer: `${base}/` } }
    const settings = await context.request.get(`${base}${api}/${mode === 'A' ? 'status' : 'settings'}`, options)
    const body = await settings.json()
    const current = mode === 'A' ? body.session === true : Boolean(body.currentId) && body.autoTrust === false
    record({ status: settings.status(), current }, settings.status() === 200 && current && body.username === credentials.username)
    await browserLogout(station, active, () => context.request.post(`${base}${api}/logout`, { ...options, data: {} }), tools)
    stage('AUTH-03:browser-after-logout')
    requireHost(station)
    const denied = await context.request.post(`${base}/api/${RPC}`, { ...options, data: rpcEnvelope() })
    record({ status: denied.status() }, [401, 403].includes(denied.status()))
    stage('AUTH-15:page-errors')
    record({ errors }, errors === 0)
    await context.close()
  } finally {
    signal.removeEventListener('abort', stop)
    await browser.close()
  }
}
