import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openAccounts } from '../src/accounts.mjs'
import { acquireLock } from '../src/reset.mjs'

const compat = resolve(import.meta.dirname, '../../../.compat')
const cli = resolve(import.meta.dirname, '../src/reset.mjs')
const confirm = '--confirm-stopped'
const client = { username: '原测试用户', password: '旧的密码是测试用而非真实密码', audience: 'lab.invalid' }
const replacement = { username: '新测试用户', password: '\t新的密码仅用于隔离单元测试 ' }
const payload = JSON.stringify(replacement)

function station(t) {
  mkdirSync(compat, { recursive: true })
  assert.ok(lstatSync(compat).isDirectory())
  const root = mkdtempSync(join(compat, 'auth-reset-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const dirs = {
    DSH_HOME: join(root, 'home'), DSH_HISTORY_CACHE_DIR: join(root, 'history'),
    DSH_USAGE_PANEL_DATA_DIR: join(root, 'usage'), DSH_CRON_BOARD_DATA_DIR: join(root, 'cron'),
  }
  for (const path of Object.values(dirs)) mkdirSync(path)
  const directory = join(dirs.DSH_HOME, 'web-auth-lab')
  function run({ args = [confirm], env, input = payload, stdin = 'pipe', preload } = {}) {
    const options = preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []
    const result = spawnSync(process.execPath, [...options, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 15 * 1000, windowsHide: true,
      stdio: [stdin, 'pipe', 'pipe'], input: stdin === 'pipe' ? input : undefined,
      env: { ...dirs, DSH_WEB_AUTH_LAB: '1', DSH_WEB_AUTH_LAB_PORT: String(randomInt(9296, 9311)), ...env },
    })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    for (const internal of [root, cli, replacement.username, replacement.password, client.username, client.password]) {
      assert.equal(output.includes(internal), false)
    }
    return result
  }
  return { directory, root, run }
}

async function setup(directory) {
  const accounts = openAccounts({ directory })
  try { return await accounts.setup(client) } finally { accounts.close() }
}

test('AUTH-13 工位锁独占且重复释放不能撤掉后继持有者，离线重置不抢锁', async t => {
  const { directory, run } = station(t)
  const release = acquireLock(directory)
  assert.throws(() => acquireLock(directory), { status: 503 })
  await setup(directory)
  release()
  const next = acquireLock(directory)
  release()
  try {
    assert.equal(run().status, 1)
    assert.throws(() => acquireLock(directory), { status: 503 })
  } finally { next() }
  const accounts = openAccounts({ directory })
  try { await accounts.login(client) } finally { accounts.close() }
})

test('AUTH-13 已停机的健康工位只从管道完成改密，旧会话与旧口令都失效', async t => {
  const { directory, run } = station(t)
  const first = await setup(directory)
  const result = run({ input: payload + '\r\n' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /重置成功/)
  assert.equal(result.stderr, '')
  const release = acquireLock(directory)
  const accounts = openAccounts({ directory })
  try {
    assert.equal(accounts.lookup({ token: first.token, audience: client.audience }), undefined)
    await assert.rejects(accounts.login(client), { status: 401 })
    await assert.rejects(accounts.login({ ...client, ...replacement, password: replacement.password.trim() }), { status: 401 })
    const second = await accounts.login({ ...client, ...replacement })
    assert.equal(accounts.settings(second).username, replacement.username)
  } finally { accounts.close(); release() }
})

test('AUTH-13 重置拒绝非法用户名或含回车换行的口令，不写入账号库或清理过期会话', async t => {
  const { directory, run } = station(t)
  const first = await setup(directory)
  const path = join(directory, 'accounts.sqlite')
  const store = new DatabaseSync(path)
  try {
    store.exec('UPDATE sessions SET expires=0')
    const before = readFileSync(path)
    const invalid = [
      { username: '' }, { username: ' \t\u3000' }, { username: replacement.username.padEnd(65, '名') },
      { username: replacement.username + '\0' }, { username: replacement.username + '\uD800' },
      { password: replacement.password + '\r' }, { password: replacement.password + '\n' },
    ]
    for (const fields of invalid) {
      const result = run({ input: JSON.stringify({ ...replacement, ...fields }) })
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /重置失败/)
      assert.ok(store.prepare('SELECT id FROM sessions').get()?.id === first.id)
      assert.ok(readFileSync(path).equals(before))
    }
  } finally { store.close() }
  const accounts = openAccounts({ directory })
  try { await accounts.login(client) } finally { accounts.close() }
})

for (const [stage, lockRemains, preload] of [
  ['关闭账号库', false, `
    import { DatabaseSync } from 'node:sqlite'
    const close = DatabaseSync.prototype.close
    DatabaseSync.prototype.close = function () { close.call(this); throw new Error('fixture-close') }
  `],
  ['释放工位锁', true, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    fs.unlinkSync = () => { throw new Error('fixture-unlink') }
    syncBuiltinESMExports()
  `],
]) {
  test(`AUTH-13 重置提交后${stage}失败，非零退出并说明账号已更新、旧会话已撤销`, async t => {
    const { directory, run } = station(t)
    const first = await setup(directory)
    const result = run({ preload })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /重置失败|fixture-/)
    assert.match(result.stderr, /已重置.*旧会话已撤销.*清理失败/)
    assert.equal(existsSync(join(directory, 'accounts.lock')), lockRemains)
    const accounts = openAccounts({ directory })
    try {
      assert.equal(accounts.lookup({ token: first.token, audience: client.audience }), undefined)
      await assert.rejects(accounts.login(client), { status: 401 })
      const second = await accounts.login({ ...client, ...replacement })
      assert.equal(accounts.settings(second).username, replacement.username)
    } finally { accounts.close() }
  })
}

test('AUTH-13 缺失、未初始化、损坏的库不允许离线重置，不建库或覆盖旧内容', t => {
  const { directory, run } = station(t)
  assert.equal(run().status, 1)
  assert.equal(existsSync(directory), false)
  mkdirSync(directory)
  assert.equal(run().status, 1)
  assert.deepEqual(readdirSync(directory), [])
  openAccounts({ directory }).close()
  assert.equal(run().status, 1)
  const accounts = openAccounts({ directory })
  try { assert.equal(accounts.initialized(), false) } finally { accounts.close() }
  const path = join(directory, 'accounts.sqlite')
  writeFileSync(path, 'invalid sqlite')
  assert.equal(run().status, 1)
  assert.equal(readFileSync(path, 'utf8'), 'invalid sqlite')
})

test('AUTH-13 确认缺失、非隔离配置、非法载荷和普通文件重定向不改变账号或会话', async t => {
  const { directory, root, run } = station(t)
  const first = await setup(directory)
  const cases = [
    { args: [] }, { args: [confirm, '--username', replacement.username] },
    { env: { DSH_WEB_AUTH_LAB: '' } }, { env: { DSH_WEB_AUTH_LAB_PORT: '0' } },
    { env: { DSH_WEB_AUTH_USERNAME: replacement.username, DSH_WEB_AUTH_PASSWORD: replacement.password }, input: '' },
    { input: payload + ' '.repeat(4096) }, { input: payload + '[' }, { input: 'null' },
    { input: JSON.stringify({ ...replacement, extra: true }) },
    { input: JSON.stringify({ ...replacement, password: '短' }) },
  ]
  for (const options of cases) {
    const result = run(options)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /重置失败/)
  }
  const file = join(root, 'stdin-fixture')
  writeFileSync(file, payload)
  const fd = openSync(file, 'r')
  try { assert.equal(run({ stdin: fd }).status, 1) } finally { closeSync(fd) }
  const accounts = openAccounts({ directory })
  try {
    assert.equal(accounts.lookup({ token: first.token, audience: client.audience }).id, first.id)
    await accounts.login(client)
  } finally { accounts.close() }
})
