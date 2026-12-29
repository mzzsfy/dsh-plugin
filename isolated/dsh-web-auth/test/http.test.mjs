import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { installRoutes } from '../src/http.mjs'
import { createTrust } from '../src/trust.mjs'

function fixture() {
  const routes = new Map()
  const setupCode = randomBytes(32).toString('base64url')
  const ctx = {
    webServer: { protocol: 'http:', register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    registry: new Map(),
    connection: { trustedHosts: [] },
    get(key) { return ctx[key] },
    on() { return () => {} },
  }
  const accounts = {
    initialized: () => false,
    setup: async () => ({ id: 'first' }),
    settings: () => ({ username: 'test' }),
  }
  const gate = { cookie: session => session?.id ?? 'expired', lookup: () => ({ id: 'first' }) }
  const trust = createTrust(ctx)
  installRoutes(ctx, { accounts, gate, trust, setupCode, routes: new DisposableStack() })
  async function send(action, body, headers = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    req.method = body ? 'POST' : 'GET'
    req.url = action === 'page' ? '/login' : `/api/web-auth/${action}`
    req.headers = { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', ...headers }
    req.socket = { remoteAddress: '127.0.0.1' }
    const response = {
      writeHead(status, h) { this.status = status; this.headers = h },
      end(text) { this.text = text },
    }
    await routes.get(req.url).handler(req, response, { signal: { aborted: false } })
    return response
  }
  return { send, setupCode, routes, gate, accounts, ctx, trust }
}

test('匿名入口仅含登录与初始化，不暴露敏感信息，登录页脚本受 CSP 约束', async () => {
  const { routes, send, setupCode } = fixture()
  assert.deepEqual([...routes.values()].filter(r => r.auth === 'anonymous').map(r => r.path).sort(),
    ['/api/web-auth/login', '/api/web-auth/setup', '/api/web-auth/status', '/login'])
  assert.ok([...routes.values()].every(r => r.kind === 'exact'))
  const status = await send('status')
  assert.deepEqual(JSON.parse(status.text), { initialized: false })
  const page = await send('page')
  assert.ok(!page.text.includes(setupCode))
  assert.match(page.headers['content-security-policy'], /script-src 'sha256-/)
  assert.match(page.headers['cache-control'], /no-store/)
})

test('非 JSON、非同源、缺初始化码和超大请求不触发写入，正确请求登录', async () => {
  const { send, accounts, setupCode } = fixture()
  let writes = 0
  accounts.setup = async args => { writes++; assert.equal(args.ip, '127.0.0.1'); return { id: 'first' } }
  assert.equal((await send('setup', { setupCode }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await send('setup', { setupCode }, { origin: 'https://localhost' })).status, 403)
  assert.equal((await send('setup', { setupCode }, { origin: undefined })).status, 403)
  assert.equal((await send('setup', {})).status, 403)
  assert.equal((await send('setup', { setupCode, value: 'a'.repeat(16 * 1024) })).status, 413)
  assert.equal(writes, 0)
  const result = await send('setup', { setupCode }, { 'x-forwarded-for': 'ignored' })
  assert.equal(writes, 1)
  assert.equal(result.headers['set-cookie'], 'first')
  assert.deepEqual(JSON.parse(result.text), { ok: true })
})

test('管理接口必须有当前账号会话；不泄露底层错误', async () => {
  const { send, gate, accounts } = fixture()
  assert.equal(JSON.parse((await send('settings')).text).currentId, 'first')
  accounts.settings = () => { throw new Error('private detail') }
  const fault = await send('settings')
  assert.equal(fault.status, 503)
  assert.ok(!fault.text.includes('private detail'))
  gate.lookup = () => undefined
  assert.equal((await send('settings')).status, 401)
  assert.equal((await send('revoke', { id: 'other' })).status, 401)
})

test('初始化竞争和已有账号均返回中性冲突，不能断言创建成功或登录', async () => {
  const { send, accounts, setupCode } = fixture()
  accounts.setup = async () => { throw Object.assign(new Error('internal'), { status: 409 }) }
  for (const initialized of [false, true]) {
    accounts.initialized = () => initialized
    const conflict = await send('setup', { setupCode })
    assert.equal(conflict.status, 409)
    assert.deepEqual(JSON.parse(conflict.text), { error: '初始化冲突，请刷新后重试' })
    assert.equal(conflict.headers['set-cookie'], undefined)
  }
})

test('AUTH-12 宿主入口状态异常不影响回环读取账号设置与当前会话', async () => {
  const { send, ctx, trust } = fixture()
  trust.configure({ autoTrust: true })
  assert.equal(JSON.parse((await send('settings')).text).trust.active, true)
  ctx.get = () => { throw new Error('private detail') }
  const result = await send('settings')
  assert.equal(result.status, 200)
  const settings = JSON.parse(result.text)
  assert.equal(settings.username, 'test')
  assert.equal(settings.currentId, 'first')
  assert.equal(settings.trust.active, false)
  assert.doesNotMatch(result.text, /private detail/)
})
