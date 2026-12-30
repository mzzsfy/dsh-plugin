// 自定义地址:只填域名覆盖默认主机(可省略协议),带路径视为完整请求地址。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'usage-url-'))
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

const accountsPost = (routes, body) => call(routes, '/api/usage-panel/accounts', makeReq('POST', body))
const queryAccount = (routes, id) => call(routes, '/api/usage-panel/query', makeReq('POST', { id }))

const DEEPSEEK_BODY = {
  is_available: true,
  balance_infos: [{ currency: 'CNY', total_balance: '12.5' }],
}

test('地址归一:省略协议按 https,其余协议原样接受由解析校验', () => {
  assert.equal(__test.normalizeEndpointText('www.kkhub.com'), 'https://www.kkhub.com')
  assert.equal(__test.normalizeEndpointText('www.kkhub.com/api/user/self'), 'https://www.kkhub.com/api/user/self')
  assert.equal(__test.normalizeEndpointText('http://www.kkhub.com'), 'http://www.kkhub.com')
  assert.equal(__test.normalizeEndpointText('  '), '')
})

test('请求地址:仅主机追加平台路径,带路径或查询完整覆盖', () => {
  assert.equal(
    __test.requestUrlFor('https://www.kkhub.com', '/user/balance'),
    'https://www.kkhub.com/user/balance',
  )
  assert.equal(
    __test.requestUrlFor('https://www.kkhub.com/', '/user/balance'),
    'https://www.kkhub.com/user/balance',
  )
  assert.equal(
    __test.requestUrlFor('https://www.kkhub.com/api/user/self', '/user/balance'),
    'https://www.kkhub.com/api/user/self',
  )
  assert.equal(
    __test.requestUrlFor('https://www.kkhub.com/user/balance?x=1', '/user/balance'),
    'https://www.kkhub.com/user/balance?x=1',
  )
})

test('保存并查询:域名与完整地址两种写法都生效,省略协议落盘归一为 https', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const saved = await accountsPost(routes, {
      accounts: [
        { id: 'acct-host', name: '域名', type: 'deepseek', apiKey: 'sk-a', baseUrl: 'www.kkhub.com' },
        { id: 'acct-full', name: '完整', type: 'deepseek', apiKey: 'sk-b', baseUrl: 'https://www.kkhub.com/api/user/self' },
      ],
    })
    assert.equal(saved.status, 200)
    const disk = JSON.parse(await readFile(join(tempDir, 'accounts.json'), 'utf8'))
    assert.equal(disk.accounts[0].baseUrl, 'https://www.kkhub.com')

    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return { ok: true, status: 200, text: async () => JSON.stringify(DEEPSEEK_BODY) }
    }
    const host = await queryAccount(routes, 'acct-host')
    const full = await queryAccount(routes, 'acct-full')
    assert.equal(host.payload.ok, true, JSON.stringify(host.payload))
    assert.equal(full.payload.ok, true, JSON.stringify(full.payload))
    assert.deepEqual(calls.map((item) => item.url), [
      'https://www.kkhub.com/user/balance',
      'https://www.kkhub.com/api/user/self',
    ])
  } finally {
    globalThis.fetch = original
  }
})
