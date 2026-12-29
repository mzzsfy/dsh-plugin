import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openAccounts } from '../src/accounts.mjs'

const DAY = 24 * 60 * 60 * 1000
const client = {
  username: '测试管理员', password: '测试专用密码-一个管理员',
  audience: 'test.invalid:443', ip: '192.0.2.1', label: '浏览器',
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'web-auth-'))
  const revoked = []
  const faults = []
  const clock = { time: Date.UTC(2026, 0, 1) }
  const stores = []
  t.after(() => {
    for (const accounts of stores) accounts.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const open = () => {
    const accounts = openAccounts({ directory, onRevoke: id => revoked.push(id), onFault: () => faults.push(true), now: () => clock.time })
    stores.push(accounts)
    return accounts
  }
  return { directory, revoked, faults, clock, open, accounts: open() }
}

test('AUTH-01 两个独立句柄并发首注只有一个成功，账号与首个会话原子落盘', async t => {
  const { accounts, open, clock, directory } = fixture(t)
  assert.equal(accounts.initialized(), false)
  const other = open()
  const users = [client, { ...client, username: '另一位' }]
  const results = await Promise.allSettled([accounts.setup(users[0]), other.setup(users[1])])
  const winner = results.findIndex(r => r.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(results[1 - winner].reason.status, 409)
  const { token, id, expiresAt } = results[winner].value
  assert.equal(expiresAt, clock.time + 30 * DAY)
  assert.equal(accounts.initialized(), true)
  await assert.rejects(accounts.setup(client), { status: 409 })
  accounts.close()
  other.close()
  for (const file of readdirSync(directory)) {
    const bytes = readFileSync(join(directory, file))
    assert.equal(bytes.includes(client.password), false)
    assert.equal(bytes.includes(token), false)
  }
  const restored = open()
  assert.deepEqual(restored.lookup({ token, audience: client.audience }), { id, expiresAt })
  assert.equal(restored.lookup({ token, audience: 'other.invalid:443' }), undefined)
  assert.equal(restored.lookup({ token: id, audience: client.audience }), undefined)
  assert.deepEqual(restored.settings({ id }), {
    username: users[winner].username, sessionDays: 30, autoTrust: false, maxHosts: 100,
    sessions: [{ id, label: client.label, createdAt: clock.time, expiresAt }],
  })
})

test('AUTH-01 同实例首注在途冲突不代表已提交，失败后仍能创建管理员', async t => {
  const { accounts } = fixture(t)
  const [first, other] = await Promise.allSettled([
    accounts.setup({ ...client, audience: '' }), accounts.setup(client),
  ])
  assert.equal(first.reason.status, 400)
  assert.equal(other.reason.status, 409)
  assert.doesNotMatch(other.reason.message, /已初始化|已创建/)
  assert.equal(accounts.initialized(), false)
  const session = await accounts.setup(client)
  await assert.rejects(accounts.setup({ ...client, username: '另一位' }), { status: 409 })
  assert.equal(accounts.settings(session).username, client.username)
})

test('AUTH-01 首会话写入失败时回滚账号，重开后能重新首注且只有一个会话', async t => {
  const { accounts, directory, faults, open } = fixture(t)
  const store = new DatabaseSync(join(directory, 'accounts.sqlite'))
  try {
    store.exec(`CREATE TRIGGER reject_first_session BEFORE INSERT ON sessions
      BEGIN SELECT RAISE(ABORT, 'session write failed'); END`)
    await assert.rejects(accounts.setup(client), { status: 503 })
    assert.equal(faults.length, 1)
    assert.throws(() => accounts.initialized(), { status: 503 })
    assert.equal(store.prepare('SELECT count(*) AS n FROM sessions').get().n, 0)
    store.exec('DROP TRIGGER reject_first_session')
  } finally { store.close() }
  const restored = open()
  assert.equal(restored.initialized(), false)
  const first = await restored.setup({ ...client, username: '重新首注' })
  assert.deepEqual(restored.settings(first).sessions.map(session => session.id), [first.id])
})

test('AUTH-01 首注拒绝含回车或换行的口令，不落盘也不占用首注资格', async t => {
  const { accounts, open } = fixture(t)
  for (const password of ['\r' + client.password, client.password + '\n']) {
    await assert.rejects(accounts.setup({ ...client, password }), { status: 400 })
  }
  accounts.close()
  const restored = open()
  assert.equal(restored.initialized(), false)
  await restored.setup(client)
})

test('AUTH-03 改密拒绝含回车或换行的口令，保留原账号及会话', async t => {
  const { accounts, revoked } = fixture(t)
  const first = await accounts.setup(client)
  for (const separator of ['\r', '\n']) {
    await assert.rejects(accounts.change({
      id: first.id, currentPassword: client.password, username: '另一位', password: `新密码${separator}${client.password}`,
    }), { status: 400 })
  }
  assert.deepEqual(revoked, [])
  assert.equal(accounts.settings(first).username, client.username)
  await accounts.login(client)
})

test('AUTH-02 密码长度按码点计，不截断空白；错误账号与错误密码均不建会话', async t => {
  const { accounts } = fixture(t)
  const password = '𠮷'.repeat(11) + ' '
  for (const invalid of ['𠮷'.repeat(11), 'x'.repeat(129), 'x'.repeat(12) + '\uD800', null]) {
    await assert.rejects(accounts.setup({ ...client, password: invalid }), { status: 400 })
  }
  const first = await accounts.setup({ ...client, password })
  const login = args => accounts.login({ ...client, password, ...args })
  const denied = { status: 401, message: '用户名或密码错误' }
  await assert.rejects(login({ username: '不是管理员' }), denied)
  await assert.rejects(login({ password: password.trim() }), denied)
  assert.equal(accounts.settings(first).sessions.length, 1)
  const second = await login({})
  assert.notEqual(second.token, first.token)
  assert.notEqual(second.id, first.id)
  assert.equal(accounts.settings(second).sessions.length, 2)
})

test('AUTH-02 同一来源和全局分别限制失败尝试，窗口结束后恢复', async t => {
  const { accounts, clock } = fixture(t)
  await accounts.setup(client)
  for (let i = 0; i < 5; i++) {
    await assert.rejects(accounts.login({ ...client, password: '短' }), { status: 401 })
  }
  await assert.rejects(accounts.login(client), { status: 429 })
  const other = { ...client, ip: '192.0.2.2' }
  await accounts.login(other)
  for (let i = 0; i < 15; i++) {
    await assert.rejects(accounts.login({ ...client, ip: `192.0.2.${10 + i}`, password: '' }), { status: 401 })
  }
  await assert.rejects(accounts.login(other), { status: 429 })
  clock.time += 60 * 1000
  const recovered = await accounts.login(client)
  assert.equal(accounts.settings(recovered).sessions.length, 3)
})

test('AUTH-15 改设置校验当前口令和取值；天数仅作用于新会话，设置重启保持', async t => {
  const { accounts, open, clock } = fixture(t)
  const first = await accounts.setup(client)
  const options = { id: first.id, currentPassword: client.password }
  for (const invalid of [{ sessionDays: 0 }, { sessionDays: 181 }, { maxHosts: 0 }, { maxHosts: 4097 },
    { sessionDays: '3' }, { autoTrust: 1 }, { maxHosts: 1.5 }, { maxHosts: null }]) {
    await assert.rejects(accounts.configure({ ...options, ...invalid }), { status: 400 })
  }
  await assert.rejects(accounts.configure({ ...options, currentPassword: '', autoTrust: true }), { status: 401 })
  assert.deepEqual(accounts.policy(), { sessionDays: 30, autoTrust: false, maxHosts: 100 })
  await accounts.configure({ ...options, autoTrust: true, maxHosts: 4096 })
  await accounts.configure({ ...options, sessionDays: 1 })
  accounts.close()
  const restored = open()
  assert.deepEqual(restored.policy(), { sessionDays: 1, autoTrust: true, maxHosts: 4096 })
  assert.equal(restored.lookup({ token: first.token, audience: client.audience }).expiresAt, clock.time + 30 * DAY)
  const second = await restored.login(client)
  assert.equal(second.expiresAt, clock.time + DAY)
})

test('AUTH-15 设置读取跨过期边界时仍列出当前设备，下一次读取拒绝过期会话', async t => {
  const { accounts, clock } = fixture(t)
  const { id, expiresAt } = await accounts.setup(client)
  let time = expiresAt - 1
  Object.defineProperty(clock, 'time', { get: () => time++ })

  const { sessions } = accounts.settings({ id })
  assert.ok(sessions.some(session => session.id === id))
  assert.throws(() => accounts.settings({ id }), { status: 401 })
})

test('AUTH-03 设置写入在口令校验期间过期，提交时按最新时间拒绝', async t => {
  const { accounts, clock } = fixture(t)
  const { id, expiresAt } = await accounts.setup(client)
  clock.time = expiresAt - 1
  const pending = accounts.configure({ id, currentPassword: client.password, autoTrust: true })
  clock.time = expiresAt
  await assert.rejects(pending, { status: 401 })
  assert.equal(accounts.policy().autoTrust, false)
})

test('AUTH-03 撤指定会话只通知一次；在途设置请求不能越过撤销', async t => {
  const { accounts, revoked, open } = fixture(t)
  const first = await accounts.setup(client)
  const second = await accounts.login(client)
  const pending = accounts.configure({ id: first.id, currentPassword: client.password, autoTrust: true })
  accounts.revoke({ id: first.id })
  accounts.revoke({ id: first.id })
  await assert.rejects(pending, { status: 401 })
  assert.deepEqual(revoked, [first.id])
  assert.throws(() => accounts.settings(first), { status: 401 })
  accounts.close()
  const restored = open()
  assert.equal(restored.lookup({ token: first.token, audience: client.audience }), undefined)
  assert.equal(restored.settings(second).autoTrust, false)
  assert.deepEqual(restored.settings(second).sessions.map(session => session.id), [second.id])
})

test('AUTH-03 改密、改名和离线重置原子撤全，旧凭据不再有效', async t => {
  const { accounts, revoked, open } = fixture(t)
  const first = await accounts.setup(client)
  const second = await accounts.login(client)
  const changed = { ...client, username: '新名称', password: 'p'.repeat(128) }
  await assert.rejects(accounts.change({ ...changed, id: first.id, currentPassword: '错误' }), { status: 401 })
  assert.equal(accounts.settings(second).sessions.length, 2)
  await accounts.change({ id: second.id, username: changed.username, password: changed.password, currentPassword: client.password })
  assert.deepEqual(new Set(revoked), new Set([first.id, second.id]))
  await assert.rejects(accounts.login(client), { status: 401 })
  const third = await accounts.login(changed)
  assert.deepEqual(accounts.settings(third).sessions.map(s => s.id), [third.id])
  await accounts.reset({ username: client.username, password: client.password })
  assert.equal(revoked.at(-1), third.id)
  accounts.close()
  const restored = open()
  for (const { token } of [first, second, third]) {
    assert.equal(restored.lookup({ token, audience: client.audience }), undefined)
  }
  await assert.rejects(restored.login(changed), { status: 401 })
  const current = await restored.login(client)
  assert.equal(restored.settings(current).username, client.username)
})

test('AUTH-03 过期边界由时钟决定，即使定时器尚未调度也不放行或复活', async t => {
  const { accounts, clock, revoked, open } = fixture(t)
  const { id, expiresAt, token } = await accounts.setup(client)
  const lookup = () => accounts.lookup({ token, audience: client.audience })
  clock.time = expiresAt - 1
  assert.deepEqual(lookup(), { id, expiresAt })
  clock.time++
  assert.equal(lookup(), undefined)
  assert.deepEqual(revoked, [id])
  assert.throws(() => accounts.settings({ id }), { status: 401 })
  accounts.close()
  clock.time--
  assert.equal(open().lookup({ token, audience: client.audience }), undefined)
})

test('AUTH-03 重开后首次读取和定时调度共用一次采时，不能同时返回又撤销', async t => {
  const { accounts, open, clock, revoked } = fixture(t)
  const { id, expiresAt, token } = await accounts.setup(client)
  accounts.close()
  revoked.length = 0
  const restored = open()
  let time = expiresAt - 1
  Object.defineProperty(clock, 'time', { get: () => time++ })
  const read = () => restored.lookup({ token, audience: client.audience })

  assert.deepEqual(read(), { id, expiresAt })
  assert.deepEqual(revoked, [])
  assert.equal(read(), undefined)
  assert.deepEqual(revoked, [id])
  assert.equal(read(), undefined)
  assert.deepEqual(revoked, [id])
})

test('AUTH-06 长有效期超过单次计时范围，空闲连接到期仍收到撤销通知', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { accounts, clock, revoked } = fixture(t)
  const { id, expiresAt } = await accounts.setup(client)
  clock.time += 20 * DAY
  t.mock.timers.tick(20 * DAY)
  assert.deepEqual(revoked, [])
  clock.time = expiresAt - 1
  t.mock.timers.tick(10 * DAY - 1)
  assert.deepEqual(revoked, [])
  clock.time++
  t.mock.timers.tick(1)
  assert.deepEqual(revoked, [id])
})

test('AUTH-13 事务写入受阻时停用实例、拒绝旧身份并通知断开，错误不暴露细节', async t => {
  const { accounts, directory, revoked, faults } = fixture(t)
  const first = await accounts.setup(client)
  const holder = new DatabaseSync(join(directory, 'accounts.sqlite'))
  try {
    holder.exec('BEGIN IMMEDIATE')
    assert.throws(() => accounts.revoke({ id: first.id }), error => {
      assert.equal(error.status, 503)
      assert.doesNotMatch(error.message, /sqlite|locked/i)
      assert.equal(error.message.includes(directory), false)
      return true
    })
  } finally { holder.close() }
  assert.throws(() => accounts.lookup({ token: first.token, audience: client.audience }), { status: 503 })
  assert.deepEqual(revoked, [first.id])
  assert.equal(faults.length, 1)
})

test('AUTH-13 损坏、丢失的存储均拒绝打开，不能重新首注或静默覆盖', async t => {
  const { accounts, directory, open } = fixture(t)
  accounts.close()
  const path = join(directory, 'accounts.sqlite')
  renameSync(path, join(directory, 'detached.sqlite'))
  assert.throws(open, { status: 503 })
  writeFileSync(path, 'not a database')
  assert.throws(open, { status: 503 })
  assert.equal(readFileSync(path, 'utf8'), 'not a database')
  assert.throws(() => openAccounts({ directory: path }), { status: 503 })
})

test('AUTH-13 运行期非法策略不得转换为自动登记，报错后只通知一次且重开拒绝', async t => {
  const { accounts, directory, revoked, faults, open } = fixture(t)
  const first = await accounts.setup(client)
  const store = new DatabaseSync(join(directory, 'accounts.sqlite'))
  try {
    store.exec('PRAGMA ignore_check_constraints=ON; UPDATE admin SET trust=2')
  } finally { store.close() }
  assert.throws(() => accounts.settings(first), { status: 503 })
  assert.throws(() => accounts.policy(), { status: 503 })
  assert.deepEqual(revoked, [first.id])
  assert.equal(faults.length, 1)
  assert.throws(open, { status: 503 })
})

test('AUTH-13 已注册账号的凭据意外清空时不得承认旧身份或重回首注', async t => {
  const { accounts, directory, revoked, faults, open } = fixture(t)
  const first = await accounts.setup(client)
  const store = new DatabaseSync(join(directory, 'accounts.sqlite'))
  try {
    store.exec('PRAGMA ignore_check_constraints=ON; UPDATE admin SET username=NULL,salt=NULL,verifier=NULL')
  } finally { store.close() }
  assert.throws(() => accounts.lookup({ token: first.token, audience: client.audience }), { status: 503 })
  assert.deepEqual(revoked, [first.id])
  assert.equal(faults.length, 1)
  assert.throws(open, { status: 503 })
})

test('AUTH-03 会话数量有界，签发清理过期会话并撤销最旧会话', async t => {
  const { accounts, directory, revoked, clock } = fixture(t)
  const first = await accounts.setup(client)
  const store = new DatabaseSync(join(directory, 'accounts.sqlite'))
  const timestamp = clock.time
  try {
    // 用数据库夹具填满剩余容量，无需重复执行密码派生。
    store.exec('BEGIN')
    const fill = store.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 1; i <= 31; i++) {
      fill.run(`test-${i}`, `hash-${i}`, client.audience, client.label, timestamp + i, first.expiresAt + i)
    }
    fill.run('expired', 'expired-hash', client.audience, client.label, timestamp - DAY, timestamp)
    store.exec('COMMIT')
    clock.time += 1000
    const next = await accounts.login(client)
    assert.equal(store.prepare('SELECT count(*) AS n FROM sessions').get().n, 32)
    assert.equal(accounts.settings(next).sessions.length, 32)
    assert.equal(accounts.lookup({ token: first.token, audience: client.audience }), undefined)
    assert.ok(revoked.includes(first.id))
  } finally { store.close() }
})
