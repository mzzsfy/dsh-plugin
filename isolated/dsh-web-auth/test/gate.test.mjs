import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createGate } from '../src/gate.mjs'

function setup() {
  const token = 'a'.repeat(43)
  const host = 'localhost:9999'
  const hooks = new Map()
  let provider
  const ctx = {
    webServer: { protocol: 'https:', port: 9999 },
    connection: {
      authentication: { register(value) { provider = value } },
      createPeer({ principal }) {
        const life = new AbortController()
        return { id: 'browser', principal, signal: life.signal, async dispose() { life.abort() } }
      },
    },
    on: (name, fn, options) => { assert.equal(options.prepend, true); hooks.set(name, fn) },
  }
  const store = { lookup: args => {
    if (args.token === token && args.audience === `https://${host}`) return { id: 'one' }
  } }
  const gate = createGate(ctx, store)
  const cookie = gate.cookie({ token, expiresAt: Date.now() + 60 * 1000 }).split(';')[0]
  const req = { headers: { host, cookie } }
  return { ctx, gate, req, store, verify: request => provider.authenticate(request),
    decide: hooks.get('webserver/authorize'), upgrade: hooks.get('webserver/upgrade') }
}

test('未就绪或存储异常时关闭业务，匿名协议和已登录用户仍由宿主裁决', () => {
  const { gate, req, decide, store, verify } = setup()
  assert.equal(decide(req, 'required').status, 503)
  assert.equal(verify(req), undefined)
  gate.ready()
  assert.equal(decide(req, 'required'), undefined)
  assert.equal(decide({ headers: {} }, 'anonymous'), undefined)
  const native = { headers: { ...req.headers, cookie: 'native=present' } }
  assert.deepEqual(decide(native, 'required'), { kind: 'deny', status: 401 })
  assert.equal(verify(native), undefined)
  store.lookup = () => { throw new Error('storage') }
  assert.equal(decide(req, 'required').status, 503)
  assert.equal(verify(req), undefined)
})

test('凭据仅适用于签发入口，重复 Cookie 不得建立身份，HTTPS 属性齐全', () => {
  const { gate, req, verify } = setup()
  gate.ready()
  const { cookie } = req.headers
  const flags = gate.cookie({ token: 'x', expiresAt: Date.now() + 60 * 1000 })
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=']) assert.ok(flags.includes(attr))
  assert.ok(!flags.includes('Domain='))
  assert.ok(gate.cookie(null).includes('Max-Age=0'))
  assert.equal(verify(req).principal.kind, 'owner')
  assert.equal(verify({ headers: new Headers(req.headers) }).signal, verify(req).signal)
  assert.equal(verify({ headers: { host: 'localhost:9998', cookie } }), undefined)
  assert.equal(verify({ headers: { ...req.headers, cookie: `${cookie}; ${cookie}` } }), undefined)
})

test('WS 撤销回收所有连接及对应身份，关闭后不再接单', async () => {
  const { gate, req, verify, upgrade, decide } = setup()
  gate.ready()
  const peer = verify(req)
  const sockets = [new EventEmitter(), new EventEmitter()]
  let dispatched = 0
  const other = { destroy() { this.destroyed = true } }
  await upgrade(req, other, null, { ...peer, id: 'other' }, () => { dispatched++ })
  assert.equal(other.destroyed, true)
  assert.equal(dispatched, 0)
  for (const socket of sockets) {
    socket.destroy = () => { socket.destroyed = true; socket.emit('close') }
    await upgrade(req, socket, null, peer, () => { dispatched++ })
  }
  assert.equal(dispatched, 2)
  gate.revoke('one')
  assert.equal(peer.signal.aborted, true)
  assert.ok(sockets.every(socket => socket.destroyed))
  await gate.close()
  assert.equal(verify(req), undefined)
  assert.equal(decide(req, 'required').status, 503)
})
