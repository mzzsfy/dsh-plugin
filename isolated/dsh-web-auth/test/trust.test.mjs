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

for (const [action, maxHosts, shrinkTo] of [['新增', 2], ['缩容到单项', 2, 1], ['缩容仍有余位', 3, 2]]) {
  test(`AUTH-12 宿主已删较新入口，未读状态直接${action}时准确保留归属`, () => {
    const { trust, visit, connection } = fixture()
    trust.configure({ autoTrust: true, maxHosts })
    visit('a.invalid')
    visit('b.invalid')
    connection.trustedHosts.pop()

    if (shrinkTo) trust.configure({ autoTrust: true, maxHosts: shrinkTo })
    else visit('c.invalid')

    const remaining = shrinkTo ? ['a.invalid'] : ['a.invalid', 'c.invalid']
    assert.deepEqual(connection.trustedHosts, ['static.invalid', ...remaining])
    connection.trustedHosts.push('b.invalid')
    assert.deepEqual(trust.status(), { active: true, reason: '', hosts: remaining })
    trust.close()
    assert.deepEqual(connection.trustedHosts, ['static.invalid', 'b.invalid'])
  })
}

test('AUTH-12 核减宿主删除项后仍需淘汰，按剩余入口的访问顺序而非数组顺序缩容', () => {
  const { trust, visit, connection } = fixture()
  trust.configure({ autoTrust: true, maxHosts: 3 })
  for (const host of ['a.invalid', 'b.invalid', 'a.invalid', 'c.invalid']) visit(host)
  connection.trustedHosts.pop()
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

test('AUTH-12 读取状态即发现换表，清理旧表且不认领新表的同名项', () => {
  const { trust, connection, visit } = fixture()
  const old = connection.trustedHosts
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  connection.trustedHosts = ['a.invalid']
  assert.deepEqual(trust.status(), { active: true, reason: '', hosts: [] })
  assert.deepEqual(old, ['static.invalid'])
  trust.close()
  assert.deepEqual(connection.trustedHosts, ['a.invalid'])
})

test('AUTH-12 原数组纯删除后读取状态即放弃归属，不撤回后来加入的同名项', () => {
  const { trust, connection, visit } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  visit('b.invalid')
  connection.trustedHosts.splice(1, 1)
  assert.deepEqual(trust.status(), { active: true, reason: '', hosts: ['b.invalid'] })
  connection.trustedHosts.push('a.invalid')
  visit('a.invalid')
  trust.close()
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'a.invalid'])
})

test('AUTH-10 读取时原表冻结，失去归属的条目不在未撤回清单中', () => {
  const { trust, connection, visit, listeners } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  visit('b.invalid')
  connection.trustedHosts.pop()
  Object.freeze(connection.trustedHosts)
  const state = trust.status()
  assert.equal(state.active, false)
  assert.match(state.reason, /撤回/)
  assert.deepEqual(state.hosts, ['a.invalid'])
  assert.equal(listeners.size, 0)
  assert.deepEqual(trust.status(), state)
})

for (const loopback of [true, false]) {
  test(`AUTH-10 可扩展入口表长度只读，${loopback ? '回环读取状态' : '新增请求'}停用登记且原表完整`, () => {
    const { trust, connection, visit, listeners } = fixture()
    const hosts = connection.trustedHosts
    trust.configure({ autoTrust: true, maxHosts: 2 })
    visit('a.invalid')
    visit('b.invalid')
    hosts.push('other.invalid')
    Object.defineProperty(hosts, 'length', { writable: false })

    visit(loopback ? 'localhost' : 'c.invalid')
    const state = trust.status()
    assert.equal(state.active, false)
    assert.deepEqual(hosts, ['static.invalid', 'a.invalid', 'b.invalid', 'other.invalid'])
    assert.deepEqual(state.hosts, ['a.invalid', 'b.invalid'])
    assert.match(state.reason, /不可用/)
    assert.match(state.reason, /撤回/)
    assert.equal(listeners.size, 0)
    assert.deepEqual(trust.status(), state)
  })
}

test('AUTH-10 密封宿主表时只报告残留，不在移除失败前移动其他项', () => {
  const { trust, connection, visit } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  connection.trustedHosts.push('other.invalid')
  Object.seal(connection.trustedHosts)
  const state = trust.status()
  assert.equal(state.active, false)
  assert.deepEqual(connection.trustedHosts, ['static.invalid', 'a.invalid', 'other.invalid'])
  assert.deepEqual(state.hosts, ['a.invalid'])
})

for (const [restriction, index, descriptor] of [
  ['尾项不可删除', 4, { configurable: false }],
  ['中间项只读', 3, { writable: false }],
]) {
  for (const action of ['关闭', '缩容', '淘汰']) {
    test(`AUTH-10 可扩展入口表${restriction}，${action}不移动他人项且准确报告残留`, () => {
      const { trust, connection, visit, listeners } = fixture()
      const hosts = connection.trustedHosts
      trust.configure({ autoTrust: true, maxHosts: 2 })
      visit('a.invalid')
      visit('b.invalid')
      hosts.push('other.invalid', 'last.invalid')
      Object.defineProperty(hosts, index, descriptor)

      if (action === '关闭') trust.close()
      else if (action === '缩容') trust.configure({ autoTrust: true, maxHosts: 1 })
      else visit('c.invalid')

      const state = trust.status()
      assert.deepEqual(hosts, ['static.invalid', 'a.invalid', 'b.invalid', 'other.invalid', 'last.invalid'])
      assert.equal(state.active, false)
      assert.deepEqual(state.hosts, ['a.invalid', 'b.invalid'])
      assert.match(state.reason, /未能撤回/)
      assert.equal(listeners.size, 0)
      assert.deepEqual(trust.status(), state)
    })
  }
}

test('AUTH-10 批量缩容第二次删除受限时整表不动，宿主追加后可重试并按原 LRU 缩容', () => {
  const { trust, connection, visit } = fixture()
  const hosts = connection.trustedHosts
  trust.configure({ autoTrust: true, maxHosts: 3 })
  for (const host of ['a.invalid', 'b.invalid', 'c.invalid', 'a.invalid']) visit(host)
  hosts.push('other.invalid')
  Object.defineProperty(hosts, 3, { configurable: false })

  trust.configure({ autoTrust: true, maxHosts: 1 })
  assert.deepEqual(hosts, ['static.invalid', 'a.invalid', 'b.invalid', 'c.invalid', 'other.invalid'])
  assert.deepEqual(trust.status().hosts, ['b.invalid', 'c.invalid', 'a.invalid'])
  assert.match(trust.status().reason, /未能撤回/)

  hosts.push('last.invalid')
  trust.configure({ autoTrust: true, maxHosts: 1 })
  assert.deepEqual(hosts, ['static.invalid', 'a.invalid', 'other.invalid', 'last.invalid'])
  assert.deepEqual(trust.status(), { active: true, reason: '', hosts: ['a.invalid'] })
})

test('AUTH-12 前缀只读、移位目标不可删除、尾项仅可删除时仍可安全淘汰', () => {
  const { trust, connection, visit } = fixture()
  const hosts = connection.trustedHosts
  Object.defineProperty(hosts, 0, { writable: false, configurable: false })
  trust.configure({ autoTrust: true, maxHosts: 1 })
  visit('a.invalid')
  hosts.push('other.invalid')
  Object.defineProperty(hosts, 1, { configurable: false })
  Object.defineProperty(hosts, 2, { writable: false })

  visit('b.invalid')
  assert.deepEqual(hosts, ['static.invalid', 'other.invalid', 'b.invalid'])
  assert.deepEqual(trust.status(), { active: true, reason: '', hosts: ['b.invalid'] })
})

test('AUTH-10 未读状态直接换表时，不改动长度只读的旧表，也不认领新表同名入口', () => {
  const { trust, connection, visit } = fixture()
  const old = connection.trustedHosts
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  old.push('other.invalid')
  Object.defineProperty(old, 'length', { writable: false })
  connection.trustedHosts = ['a.invalid']
  assert.deepEqual(trust.status(), { active: true, reason: '', hosts: [] })
  assert.deepEqual(old, ['static.invalid', 'a.invalid', 'other.invalid'])
  trust.close()
  assert.deepEqual(connection.trustedHosts, ['a.invalid'])
})

test('AUTH-10 冻结后切换入口表，不把旧表残留计入新表，重新启用不认领同名项', () => {
  for (const readBefore of [false, true]) {
    const { trust, connection, visit } = fixture()
    trust.configure({ autoTrust: true })
    visit('a.invalid')
    Object.freeze(connection.trustedHosts)
    if (readBefore) assert.deepEqual(trust.status().hosts, ['a.invalid'])
    connection.trustedHosts = ['a.invalid']
    const state = trust.status()
    assert.deepEqual(state.hosts, [])
    if (readBefore) assert.equal(state.active, false)
    trust.configure({ autoTrust: true })
    visit('b.invalid')
    assert.deepEqual(trust.status().hosts, ['b.invalid'])
    trust.close()
    assert.deepEqual(connection.trustedHosts, ['a.invalid'])
  }
})

test('AUTH-10 入口撤回失败后宿主自行移除，状态不再误报残留也不重新启用', () => {
  const { trust, connection, visit } = fixture()
  trust.configure({ autoTrust: true })
  visit('a.invalid')
  const hosts = connection.trustedHosts
  hosts.splice = () => { throw new Error('sensitive information') }
  trust.configure({ autoTrust: false })
  assert.match(trust.status().reason, /撤回/)
  hosts.pop()
  const state = trust.status()
  assert.equal(state.active, false)
  assert.deepEqual(state.hosts, [])
  assert.doesNotMatch(state.reason, /撤回|sensitive/)
})

test('AUTH-10 读取状态时入口表已移除或服务异常，撤回原表且不泄露异常', () => {
  for (const removed of [true, false]) {
    const { trust, ctx, connection, visit, listeners } = fixture()
    const old = connection.trustedHosts
    trust.configure({ autoTrust: true })
    visit('a.invalid')
    if (removed) delete connection.trustedHosts
    else ctx.get = () => { throw new Error('sensitive information') }
    const state = trust.status()
    assert.equal(state.active, false)
    assert.match(state.reason, /不可用/)
    assert.doesNotMatch(state.reason, /sensitive/)
    assert.deepEqual(state.hosts, [])
    assert.deepEqual(old, ['static.invalid'])
    assert.equal(listeners.size, 0)
  }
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
