import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../src/index.js'
import { acquireLock } from '../src/reset.mjs'

const host = '127.0.0.1'
const port = 9296
const authority = `${host}:${port}`
const origin = `http://${authority}`
const compat = resolve(import.meta.dirname, '../../../.compat')

function station(t) {
  mkdirSync(compat, { recursive: true })
  assert.ok(lstatSync(compat).isDirectory())
  const root = mkdtempSync(join(compat, 'auth-lifecycle-'))
  const dirs = {
    DSH_HOME: join(root, 'home'),
    DSH_CRON_BOARD_DATA_DIR: join(root, 'data', 'cron'),
    DSH_HISTORY_CACHE_DIR: join(root, 'data', 'history'),
    DSH_USAGE_PANEL_DATA_DIR: join(root, 'data', 'usage'),
  }
  const env = { ...dirs, DSH_WEB_AUTH_LAB: '1', DSH_WEB_AUTH_SETUP_CODE: randomBytes(32).toString('base64url') }
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]])
  const instances = []
  t.after(async () => {
    try {
      for (const instance of instances.reverse()) await instance.dispose()
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
  for (const path of Object.values(dirs)) mkdirSync(path, { recursive: true })
  Object.assign(process.env, env)
  return {
    directory: join(dirs.DSH_HOME, 'web-auth-lab'),
    start(options) {
      const instance = context(options)
      instances.push(instance)
      apply(instance.ctx)
      return instance
    },
  }
}

function context({ admission = { kind: 'allow' }, routes = new Map(), failRoute, failReady,
  failWithdraw, failRemoval, abortOnWithdraw, authenticationKey = 'connection:authentication',
  fiberSignal = true } = {}) {
  const life = new AbortController()
  const fiber = fiberSignal ? { signal: life.signal } : {}
  let current = true
  let readyValue
  const hooks = new Map()
  const removals = []
  const effects = []
  const decisions = []
  const ready = []
  const warnings = []
  let withdrawals = 0
  let provider
  const ctx = {
    fiber,
    logger: { warn(message) { warnings.push(message) } },
    registry: new Map(),
    connection: {
      trustedHosts: [],
      authentication: { register(value) { provider = value } },
      createPeer() {
        const peer = new AbortController()
        return { id: 'owner', signal: peer.signal, async dispose() { peer.abort() } }
      },
    },
    webServer: {
      host, port, protocol: 'http:',
      register(route) {
        if (route.path === failRoute || routes.has(route.path)) throw new Error('注册失败')
        routes.set(route.path, route)
        return () => {
          removals.push(route.path)
          if (route.path === failRemoval) throw new Error('internal exception')
          routes.delete(route.path)
        }
      },
    },
    get(key) {
      if (key === authenticationKey) return ctx.connection.authentication
      if (key === 'webAuthReady') return current ? readyValue : undefined
      return ctx[key]
    },
    inject(keys, callback) {
      if (keys.includes(authenticationKey)) callback(ctx)
    },
    on(event, fn) {
      hooks.set(event, fn)
      return () => {
        removals.push(event)
        if (event === failRemoval) throw new Error('internal exception')
        hooks.delete(event)
      }
    },
    effect(fn) { effects.push(fn()) },
    bail(service, event, request, policy) {
      decisions.push({ service, event, request, policy })
      return hooks.get(event)?.(request, policy) ?? admission
    },
    provide(key) {
      if (key === 'webAuthReady') {
        if (failReady === 'missing') return
        if (failReady) throw new Error('发布失败')
        const value = {}
        readyValue = value
        ready.push({ routes: [...routes.keys()], provider, admission: hooks.get('webserver/authorize')?.({ headers: {} }, 'required') })
        return () => {
          if (readyValue === value) readyValue = undefined
          withdrawals++
          if (abortOnWithdraw) life.abort()
          if (failWithdraw) throw new Error('internal exception')
        }
      }
    },
  }
  return {
    ctx, hooks, routes, ready, decisions, warnings, removals, withdrawals: () => withdrawals,
    abort() { life.abort() },
    unload() {
      current = false
      hooks.get('internal/status')?.(ctx.fiber, 2)
    },
    async dispose() {
      life.abort()
      for (const cleanup of [...effects].reverse()) await cleanup?.()
    },
  }
}

function response() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end() { this.writableEnded = true },
  }
}

test('AUTH-10 发布就绪时，账号准入、验证器和路由均已生效', t => {
  const instance = station(t).start()
  assert.equal(instance.ready.length, 1)
  const [snapshot] = instance.ready
  assert.deepEqual(snapshot.admission, { kind: 'deny', status: 401 })
  assert.equal(typeof snapshot.provider?.authenticate, 'function')
  assert.ok(snapshot.routes.includes('/login') && snapshot.routes.includes('/api/web-auth/logout'))
  assert.deepEqual(snapshot.routes, [...instance.routes.keys()])
})

test('AUTH-10 撤回就绪异常不影响关门、解锁，重复清理不重复撤回', async t => {
  const lab = station(t)
  const instance = lab.start({ failWithdraw: true })
  instance.abort()
  assert.equal(instance.withdrawals(), 1)
  assert.equal(instance.hooks.get('webserver/authorize')({ headers: {} }, 'required').status, 503)
  acquireLock(lab.directory)()
  await instance.dispose()
  assert.equal(instance.withdrawals(), 1)
  assert.equal(instance.warnings.length, 1)
  assert.doesNotMatch(instance.warnings[0], /internal exception/)
})

test('AUTH-10 路由注册失败不发布就绪，已安装的准入拒绝业务并释放锁', t => {
  const lab = station(t)
  const instance = lab.start({ failRoute: '/api/web-auth/logout' })
  assert.equal(instance.ready.length, 0)
  assert.equal(instance.routes.size, 0)
  assert.equal(instance.hooks.has('webserver/request'), false)
  assert.deepEqual(instance.hooks.get('webserver/authorize')({ headers: {} }, 'required'), { kind: 'deny', status: 503 })
  acquireLock(lab.directory)()
})

test('AUTH-10 就绪发布失败立即撤回全部路由与首页跳转，稍后卸载不影响同表后继', async t => {
  const lab = station(t)
  const first = lab.start({ failReady: true })
  assert.equal(first.ready.length, 0)
  assert.equal(first.hooks.has('webserver/request'), false)
  assert.equal(first.routes.size, 0)
  assert.equal(first.hooks.get('webserver/authorize')({ headers: {} }, 'required').status, 503)
  const next = lab.start({ routes: first.routes })
  assert.equal(next.ready.length, 1)
  const mounted = [...next.routes.values()]
  await first.dispose()
  await first.dispose()
  assert.deepEqual([...next.routes.values()], mounted)
  assert.deepEqual(first.removals.sort(), [...next.ready[0].routes, 'webserver/request'].sort())
})

test('AUTH-10 就绪服务缺少撤回句柄时不继续提供账号入口', t => {
  const lab = station(t)
  const instance = lab.start({ failReady: 'missing' })
  assert.equal(instance.hooks.get('webserver/authorize')({ headers: {} }, 'required').status, 503)
  assert.equal(instance.routes.size, 0)
  assert.equal(instance.hooks.has('webserver/request'), false)
  acquireLock(lab.directory)()
})

for (const failRemoval of ['/login', 'webserver/request']) {
  test(`AUTH-10 撤销 ${failRemoval} 失败不影响其余清理，残留处理器停止服务且只尝试一次`, async t => {
    const lab = station(t)
    const instance = lab.start({ failRemoval })
    instance.abort()
    const req = { method: 'GET', url: '/', headers: { host: authority }, socket: {} }
    const res = response()
    if (failRemoval === '/login') {
      assert.deepEqual([...instance.routes.keys()], ['/login'])
      assert.equal(instance.hooks.has('webserver/request'), false)
      await instance.routes.get('/login').handler(req, res)
      assert.equal(res.status, 503)
    } else {
      assert.equal(instance.routes.size, 0)
      let passed = false
      await instance.hooks.get('webserver/request')(req, res, () => { passed = true })
      assert.equal(passed, true)
      assert.equal(res.status, undefined)
    }
    assert.equal(instance.withdrawals(), 1)
    assert.equal(instance.hooks.get('webserver/authorize')(req, 'required').status, 503)
    acquireLock(lab.directory)()
    await instance.dispose()
    assert.equal(instance.warnings.length, 1)
    assert.doesNotMatch(instance.warnings[0], /internal exception/)
    assert.deepEqual(instance.removals.sort(), [...instance.ready[0].routes, 'webserver/request'].sort())
  })
}

test('AUTH-13 账号库损坏时不发布就绪、不开放首注，离线工具仍可取得锁', t => {
  const lab = station(t)
  mkdirSync(lab.directory)
  writeFileSync(join(lab.directory, 'accounts.initialized'), '1')
  writeFileSync(join(lab.directory, 'accounts.sqlite'), 'not a database')
  const instance = lab.start()
  assert.equal(instance.ready.length, 0)
  assert.equal(instance.routes.has('/api/web-auth/setup'), false)
  acquireLock(lab.directory)()
})

test('AUTH-13 运行中发现错误的持久策略，立即撤下就绪并停接，重入和重复卸载幂等', async t => {
  const lab = station(t)
  const instance = lab.start({ abortOnWithdraw: true })
  const db = new DatabaseSync(join(lab.directory, 'accounts.sqlite'))
  try { db.exec('UPDATE admin SET days = 0') } finally { db.close() }
  const req = { method: 'GET', headers: { host: authority }, socket: { remoteAddress: host } }
  const res = response()
  await instance.routes.get('/api/web-auth/status').handler(req, res)
  assert.equal(res.status, 503)
  assert.equal(instance.withdrawals(), 1)
  assert.equal(instance.routes.size, 0)
  assert.equal(instance.hooks.has('webserver/request'), false)
  assert.equal(instance.hooks.get('webserver/authorize')(req, 'required').status, 503)
  await instance.dispose()
  assert.equal(instance.withdrawals(), 1)
})

test('AUTH-10 同一工位的在线实例和离线重置互斥，竞争失败不能释放他人的锁', async t => {
  const lab = station(t)
  const first = lab.start()
  assert.equal(first.ready.length, 1)
  const second = lab.start()
  assert.equal(second.ready.length, 0)
  await second.dispose()
  assert.throws(() => acquireLock(lab.directory), { status: 503 })
  await first.dispose()
  const release = acquireLock(lab.directory)
  try { assert.equal(lab.start().ready.length, 0) } finally { release() }
})

test('AUTH-10 fiber 中止即同步拒绝已有身份并解锁，迟到的清理不得影响新实例', async t => {
  const lab = station(t)
  const first = lab.start()
  const req = Readable.from([Buffer.from(JSON.stringify({
    setupCode: process.env.DSH_WEB_AUTH_SETUP_CODE, username: 'tester', password: randomBytes(24).toString('base64url'),
  }))])
  req.method = 'POST'
  req.headers = { host: authority, origin, 'content-type': 'application/json' }
  req.socket = { remoteAddress: host }
  const res = response()
  await first.routes.get('/api/web-auth/setup').handler(req, res)
  assert.equal(res.status, 200)
  const request = { headers: { host: authority, cookie: res.headers['set-cookie'].split(';')[0] }, url: new URL(origin), transport: 'http' }
  const admit = first.hooks.get('webserver/authorize')
  const { provider } = first.ready[0]
  assert.equal(admit(request, 'required'), undefined)
  const peer = provider.authenticate(request)
  assert.equal(peer.signal.aborted, false)
  first.abort()
  assert.deepEqual(admit(request, 'required'), { kind: 'deny', status: 503 })
  assert.equal(provider.authenticate(request), undefined)
  assert.equal(peer.signal.aborted, true)
  const second = lab.start()
  assert.equal(second.ready.length, 1)
  await first.dispose()
  await first.dispose()
  assert.equal(first.routes.size, 0)
  assert.throws(() => acquireLock(lab.directory), { status: 503 })
  assert.equal(second.hooks.get('webserver/authorize')(request, 'required'), undefined)
})

for (const allowed of [true, false]) {
  test(`AUTH-08 首页登录重定向须先经宿主匿名来源判定：${allowed ? '允许' : '拒绝'}`, async t => {
    const admission = allowed ? { kind: 'allow' } : { kind: 'deny', status: 403 }
    const instance = station(t).start({ admission })
    const headers = { host: authority, origin: allowed ? origin : 'https://external.invalid' }
    const req = { method: 'GET', url: '/', headers, socket: { destroyed: false, remoteAddress: host } }
    const res = response()
    let passed = false
    await instance.hooks.get('webserver/request')(req, res, async () => { passed = true })
    assert.equal(instance.decisions.length, 1)
    const [decision] = instance.decisions
    assert.equal(decision.service, instance.ctx.webServer)
    assert.equal(decision.event, 'webserver/authorize')
    assert.equal(decision.policy, 'anonymous')
    assert.equal(decision.request.transport, 'http')
    assert.ok(decision.request.url instanceof URL)
    assert.equal(decision.request.headers.origin, headers.origin)
    assert.equal(decision.request.headers.host, authority)
    assert.equal(passed, false)
    assert.equal(res.status, allowed ? 303 : 403)
    assert.equal(res.headers?.location, allowed ? '/login' : undefined)
  })
}

test('AUTH-17 DSH 0.3 只提供点号认证关联服务时仍启用账号认证', t => {
  const instance = station(t).start({ authenticationKey: 'connection.authentication' })
  assert.equal(instance.ready.length, 1)
  assert.equal(typeof instance.ready[0].provider?.authenticate, 'function')
  assert.ok(instance.routes.has('/login'))
})

test('AUTH-17 两代认证关联服务都不可用时不注册入口也不发布就绪', t => {
  const lab = station(t)
  const instance = lab.start({ authenticationKey: null })
  assert.equal(instance.ready.length, 0)
  assert.equal(instance.routes.size, 0)
  assert.equal(instance.hooks.size, 0)
  assert.equal(instance.warnings.length, 1)
  assert.match(instance.warnings[0], /宿主接口不满足实验契约/)
  acquireLock(lab.directory)()
})

test('AUTH-17 DSH 0.3 无 Fiber 信号时在状态离场同步停接并解锁', async t => {
  const lab = station(t)
  const instance = lab.start({ authenticationKey: 'connection.authentication', fiberSignal: false })
  const admit = instance.hooks.get('webserver/authorize')
  assert.equal(admit({ headers: {} }, 'required').status, 401)
  instance.unload()
  assert.deepEqual(admit({ headers: {} }, 'required'), { kind: 'deny', status: 503 })
  acquireLock(lab.directory)()
  await instance.dispose()
})
