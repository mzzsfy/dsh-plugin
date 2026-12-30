// 账号额度换算:汇率缩放余额金额、符号替换币种标识,变更后清旧余额历史。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'usage-conversion-'))
process.env.DSH_USAGE_PANEL_DATA_DIR = tempDir

const { apply, __test } = await import('../src/index.js')

after(async () => {
  delete process.env.DSH_USAGE_PANEL_DATA_DIR
  await rm(tempDir, { recursive: true, force: true })
})

function makeCtx() {
  const routes = new Map()
  const settings = { register() {}, get: () => ({ notify: { enabled: false } }), update: async () => {} }
  const ctx = {
    get: (name) => (name === 'settings' ? settings : undefined),
    effect: (fn) => { fn() },
    inject: (_deps, fn) => fn({ settings, interval: () => {} }),
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  return { ctx, routes }
}

function makeReq(method, body) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: 'localhost:3000' }
  if (body !== undefined) {
    req.headers['content-type'] = 'application/json'
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    process.nextTick(() => {
      req.emit('data', Buffer.from(text))
      req.emit('end')
    })
  }
  return req
}

async function call(routes, path, req) {
  if (req.url === undefined) req.url = path
  const res = { status: null, payload: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.payload = text ? JSON.parse(text) : null }
  await routes.get(path)(req, res)
  return res
}

const accountsGet = (routes) => call(routes, '/api/usage-panel/accounts', makeReq('GET'))
const accountsPost = (routes, body) => call(routes, '/api/usage-panel/accounts', makeReq('POST', body))
const queryAccount = (routes, id) => call(routes, '/api/usage-panel/query', makeReq('POST', { id }))
const historyGet = (routes) => call(routes, '/api/usage-panel/history', makeReq('GET'))

const DEEPSEEK_BODY = {
  is_available: true,
  balance_infos: [{ currency: 'CNY', total_balance: '10' }],
}

test('换算纯逻辑:余额金额缩放与符号替换,额度窗口不参与', () => {
  const reading = {
    kind: 'balance',
    entries: [{ currency: 'USD', total: 10, remaining: 8, used: 2, granted: 1, toppedUp: 9 }],
  }
  const converted = __test.applyConversion(reading, { rate: 7.2, symbol: 'CNY' })
  assert.equal(converted.entries[0].currency, 'CNY')
  assert.equal(converted.entries[0].total, 72)
  assert.ok(Math.abs(converted.entries[0].remaining - 57.6) < 1e-9)
  assert.ok(Math.abs(converted.entries[0].used - 14.4) < 1e-9)
  assert.equal(converted.entries[0].granted, 7.2)
  assert.equal(converted.entries[0].toppedUp, 64.8)

  assert.equal(__test.applyConversion({ kind: 'quota', windows: [] }, { rate: 7.2, symbol: 'CNY' }).kind, 'quota')
  assert.equal(__test.applyConversion(reading, { rate: 1, symbol: '' }), reading)
  assert.deepEqual(__test.conversionOf({}), { rate: 1, symbol: '' })
  assert.deepEqual(__test.conversionOf({ conversion: { rate: 7, symbol: 'cny' } }), { rate: 7, symbol: 'CNY' })
})

test('查询应用换算:读数与历史按换算后币种与金额落盘', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const saved = await accountsPost(routes, {
      accounts: [{
        id: 'acct-conv',
        name: '换算',
        type: 'deepseek',
        apiKey: 'sk-conv',
        conversion: { rate: 7.2, symbol: '¥' },
      }],
    })
    assert.equal(saved.status, 200)
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(DEEPSEEK_BODY) })
    const queried = await queryAccount(routes, 'acct-conv')
    assert.equal(queried.payload.ok, true, JSON.stringify(queried.payload))
    const entry = queried.payload.account.last.reading.entries[0]
    assert.equal(entry.currency, '¥')
    assert.equal(entry.remaining, 72)
    const history = await historyGet(routes)
    assert.ok(Object.keys(history.payload.sequences).some((key) => key === 'acct-conv:balance:¥'))
  } finally {
    globalThis.fetch = original
  }
})

test('换算变更:清旧余额历史与旧读数,其他历史保留', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    await accountsPost(routes, {
      accounts: [{
        id: 'acct-switch',
        name: '换算',
        type: 'deepseek',
        apiKey: 'sk-switch',
        conversion: { rate: 1, symbol: '' },
      }],
    })
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(DEEPSEEK_BODY) })
    await queryAccount(routes, 'acct-switch')
    let history = await historyGet(routes)
    assert.ok(Object.keys(history.payload.sequences).some((key) => key.startsWith('acct-switch:balance:')))
    const before = await accountsGet(routes)
    const account = before.payload.accounts[0]
    assert.notEqual(account.last, null)

    const edited = { ...account, conversion: { rate: 7.2, symbol: '¥' } }
    const resaved = await accountsPost(routes, {
      accounts: [edited],
      revision: before.payload.revision,
    })
    assert.equal(resaved.status, 200, JSON.stringify(resaved.payload))
    assert.equal(resaved.payload.accounts[0].last, null)
    history = await historyGet(routes)
    assert.equal(
      Object.keys(history.payload.sequences).some((key) => key.startsWith('acct-switch:balance:')),
      false,
    )
  } finally {
    globalThis.fetch = original
  }
})

test('换算配置校验:汇率须为正数,符号限长且不含空白', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const base = { id: 'acct-invalid', name: '校验', type: 'deepseek', apiKey: 'sk-invalid' }
  for (const conversion of [
    { rate: 0, symbol: '' },
    { rate: -1, symbol: '' },
    { rate: '7.2', symbol: '' },
    { rate: 1, symbol: '¥ ¥' },
    { rate: 1, symbol: 'x'.repeat(17) },
  ]) {
    const res = await accountsPost(routes, { accounts: [{ ...base, conversion }] })
    assert.equal(res.status, 400, JSON.stringify(conversion))
  }
})
