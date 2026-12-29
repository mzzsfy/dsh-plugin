import assert from 'node:assert/strict'
import test from 'node:test'
import { createTrust } from '../src/trust.mjs'

function fixture() {
  const connection = { trustedHosts: ['static.invalid'] }
  const listeners = new Set()
  const ctx = {
    registry: new Map(),
    get: name => name === 'connection' ? connection : undefined,
    on(event, listener) {
      if (event !== 'internal/plugin') throw new Error('意外事件')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const trust = createTrust(ctx)
  const visit = host => trust.observe({ headers: { host } })
  return { ctx, connection, listeners, trust, visit }
}

test('AUTH-12 默认不登记；显式启用只登记新入口，关停只撤销自己的条目', () => {
  const { connection, trust, visit } = fixture()
  visit('off.invalid')
  assert.equal(trust.status().active, false)
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])

  trust.configure({ autoTrust: true })
  visit('STATIC.invalid:9000')
  visit('Dynamic.INVALID:443')
  assert.equal(trust.status().active, true)
  assert.deepEqual(trust.status().hosts, ['dynamic.invalid'])
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'dynamic.invalid'])

  connection.trustedHosts.push('other.invalid')
  trust.configure({ autoTrust: false })
  visit('off.invalid')
  assert.equal(trust.status().active, false)
  assert.deepEqual(trust.status().hosts, [])
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'other.invalid'])
})

test('AUTH-12 热入口续期，淘汰与容量缩减按 LRU 生效，宿主入口不计入容量', () => {
  const { trust, visit, connection } = fixture()
  trust.configure({ autoTrust: true, maxHosts: 2 })
  for (const host of ['a.invalid', 'b.invalid', 'a.invalid:80', 'static.invalid', 'c.invalid']) visit(host)
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'a.invalid', 'c.invalid'])
  assert.deepEqual(trust.status().hosts, ['a.invalid', 'c.invalid'])
  visit('a.invalid')
  trust.configure({ autoTrust: true, maxHosts: 1 })
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'a.invalid'])
  assert.deepEqual(trust.status().hosts, ['a.invalid'])
})

test('AUTH-12 未填容量按默认上限，非法容量不继续登记', () => {
  const { trust, visit, connection } = fixture()
  trust.configure({ autoTrust: true })
  for (let i = 0; i <= 100; ++i) visit(`${i}.invalid`)
  assert.equal(trust.status().hosts.length, 100)
  assert.equal(connection.trustedHosts.includes('0.invalid'), false)
  for (const maxHosts of [0, 1.5, '5', null, 4097, Infinity]) {
    trust.configure({ autoTrust: true, maxHosts })
    visit('ignored.invalid')
    assert.equal(trust.status().active, false)
    assert.deepEqual(connection.trustedHosts, ['static.invalid'])
  }
})

test('AUTH-12 独立插件先装时内置登记让位，明确说明原因且不写信任表', () => {
  const { ctx, trust, connection, visit } = fixture()
  ctx.registry.set('standalone', { name: 'dsh-auto-trust-all' })
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  assert.equal(trust.status().active, false)
  assert.match(trust.status().reason, /dsh-auto-trust-all/)
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
})

test('AUTH-12 后装独立插件时在其启动前撤回，变更配置与关闭均不积累监听', () => {
  const { ctx, trust, connection, visit, listeners } = fixture()
  trust.configure({ autoTrust: true })
  trust.configure({ autoTrust: true, maxHosts: 1 })
  assert.equal(listeners.size, 1)
  visit('a.invalid')
  const runtime = { name: 'dsh-auto-trust-all' }
  ctx.registry.set('standalone', runtime)
  for (const listener of listeners) listener({ uid: 5, runtime })
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
  assert.match(trust.status().reason, /dsh-auto-trust-all/)
  visit('b.invalid')
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
  ctx.registry.clear()
  trust.configure({ autoTrust: true })
  visit('c.invalid')
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'c.invalid'])
  trust.close()
  trust.close()
  trust.configure({ autoTrust: true })
  visit('d.invalid')
  assert.equal(listeners.size, 0)
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
})

test('AUTH-08 只采集普通 HTTP 的 Host，不改写请求、不裁决来源、不登记升级', () => {
  const { trust, connection } = fixture()
  trust.configure({ autoTrust: true })
  const headers = Object.freeze({
    host: '[2001:db8::1]:9000', origin: 'https://other.invalid', 'x-forwarded-host': 'proxy.invalid',
  })
  assert.equal(trust.observe(Object.freeze({ headers })), undefined)
  trust.observe({ headers: { host: 'ws.invalid', upgrade: 'websocket' } })
  assert.deepEqual(connection.trustedHosts, ['static.invalid', '[2001:db8::1]'])
})

test('AUTH-08 回环、非规范 Host、缺失 Host 均不登记，正常后续请求仍生效', () => {
  const { trust, visit, connection } = fixture()
  trust.configure({ autoTrust: true })
  for (const host of [undefined, null, '', [], ['a.invalid'], 'bad host', '[]', 'user@a.invalid',
    'a.invalid/path', 'a.invalid#hash', 'a.invalid:', 'a.invalid:00080', 'b.invalid:65536',
    'localhost:90', '[::1]', '127.5.4.3:443']) visit(host)
  visit('Valid.invalid:80')
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'valid.invalid'])
})

test('AUTH-10 清单、监听或服务不可用时只停用登记，原因不暴露异常内容', () => {
  const fail = () => { throw new Error('sensitive information') }
  for (const unavailable of [{ registry: undefined }, { on: fail }, { on: () => undefined }, { get: fail },
    { get: () => undefined }, { get: () => ({ trustedHosts: {} }) },
    { get: () => ({ trustedHosts: Object.freeze([]) }) }]) {
    const { trust, ctx, listeners, visit } = fixture()
    Object.assign(ctx, unavailable)
    trust.configure({ autoTrust: true })
    visit('a.invalid')
    assert.equal(trust.status().active, false)
    assert.ok(trust.status().reason)
    assert.doesNotMatch(trust.status().reason, /sensitive/)
    assert.equal(listeners.size, 0)
    trust.close()
  }
})

test('AUTH-10 观察时宿主异常不影响请求，撤回旧条目，显式重新启用后恢复', () => {
  const { trust, ctx, connection, visit } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  const get = ctx.get
  ctx.get = () => { throw new Error('sensitive information') }
  assert.equal(visit('b.invalid'), undefined)
  assert.equal(trust.status().active, false)
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
  ctx.get = get
  trust.configure({ autoTrust: true })
  visit('c.invalid')
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'c.invalid'])
})

test('AUTH-10 数组重建后只清原数组，本代不认领新数组中已存在的同名条目', () => {
  const { trust, connection, visit } = fixture()
  const original = connection.trustedHosts
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  connection.trustedHosts = ['a.invalid']
  visit('b.invalid')
  assert.deepEqual(original, ['static.invalid'])
  assert.deepEqual(connection.trustedHosts, ['a.invalid', 'b.invalid'])
  assert.deepEqual(trust.status().hosts, ['b.invalid'])
  trust.close()
  assert.deepEqual(connection.trustedHosts, ['a.invalid'])
})

test('AUTH-10 宿主运行中冻结数组时不抛错、不谎报已撤回', () => {
  const { trust, connection, visit } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  Object.freeze(connection.trustedHosts)
  visit('b.invalid')
  trust.close()
  assert.equal(trust.status().active, false)
  assert.match(trust.status().reason, /撤回/)
  assert.deepEqual(trust.status().hosts, ['a.invalid'])
})

test('AUTH-10 监听释放异常时仍撤回入口且不传播异常', () => {
  const { trust, ctx, connection, visit } = fixture()
  ctx.on = () => () => { throw new Error('sensitive information') }
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'a.invalid'])
  trust.close()
  assert.equal(trust.status().active, false)
  assert.match(trust.status().reason, /监听/)
  assert.deepEqual(connection.trustedHosts, ['static.invalid'])
})
