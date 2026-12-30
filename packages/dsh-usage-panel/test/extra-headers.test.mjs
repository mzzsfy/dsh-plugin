// 账号级额外请求头:同名覆盖基础头、随查询发送、脱敏回存与占位拒绝。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'usage-headers-'))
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
const persisted = async () => JSON.parse(await readFile(join(tempDir, 'accounts.json'), 'utf8'))

const DEEPSEEK_BODY = {
  is_available: true,
  balance_infos: [{ currency: 'CNY', total_balance: '12.5' }],
}

function deepseekAccount(extraHeaders) {
  return {
    id: 'acct-deepseek',
    name: 'DeepSeek',
    type: 'deepseek',
    apiKey: 'sk-deepseek',
    extraHeaders,
  }
}

test('合并规则:同名不区分大小写覆盖,值去除换行,非字符串忽略', () => {
  const base = { Authorization: 'Bearer key', Accept: 'application/json' }
  const merged = __test.mergeHeaders(base, {
    authorization: 'Bearer proxy',
    'X-Proxy-Token': 'token\r\nX-Injected: 1',
    'X-Number': 1,
  })
  assert.equal(merged.Authorization, 'Bearer proxy')
  assert.equal(merged.authorization, undefined)
  assert.equal(merged['X-Proxy-Token'], 'token X-Injected: 1')
  assert.equal(merged['X-Number'], undefined)
  assert.equal(merged.Accept, 'application/json')
  assert.equal(base.Authorization, 'Bearer key', '基础头对象不得被修改')
})

test('额外请求头脱敏回存:占位按旧值还原,新账号占位拒绝落盘', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const headers = { 'X-Proxy-Token': 'proxy-secret-1', Authorization: 'Bearer proxy-secret-2' }
  const saved = await accountsPost(routes, { accounts: [deepseekAccount(headers)] })
  assert.equal(saved.status, 200)

  const fetched = await accountsGet(routes)
  assert.equal(JSON.stringify(fetched.payload).includes('proxy-secret'), false)
  assert.deepEqual(fetched.payload.accounts[0].extraHeaders, {
    'X-Proxy-Token': '[已隐藏]',
    Authorization: '[已隐藏]',
  })

  const edited = {
    ...fetched.payload.accounts[0],
    name: '改名',
    apiKey: '',
  }
  const resaved = await accountsPost(routes, {
    accounts: [edited],
    revision: fetched.payload.revision,
  })
  assert.equal(resaved.status, 200)
  const disk = await persisted()
  assert.equal(disk.accounts[0].extraHeaders['X-Proxy-Token'], 'proxy-secret-1')
  assert.equal(disk.accounts[0].extraHeaders.Authorization, 'Bearer proxy-secret-2')

  const bad = await accountsPost(routes, {
    accounts: [{ ...deepseekAccount({ 'X-Proxy-Token': '[已隐藏]' }), id: 'acct-new' }],
    revision: resaved.payload.revision,
  })
  assert.equal(bad.status, 400)
  assert.match(bad.payload.error, /额外请求头的隐藏项无法还原/)
})

test('平台查询发送额外请求头并覆盖同名默认头,错误体按请求头凭据脱敏', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const headers = { 'X-Proxy-Token': 'proxy-secret', authorization: 'Bearer proxy-override' }
    await accountsPost(routes, { accounts: [deepseekAccount(headers)] })

    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return { ok: true, status: 200, text: async () => JSON.stringify(DEEPSEEK_BODY) }
    }
    const ok = await queryAccount(routes, 'acct-deepseek')
    assert.equal(ok.payload.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.headers['X-Proxy-Token'], 'proxy-secret')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer proxy-override')
    assert.equal(calls[0].init.headers.authorization, undefined)

    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      text: async () => 'denied for proxy-secret',
    })
    const failed = await queryAccount(routes, 'acct-deepseek')
    assert.equal(failed.payload.ok, false)
    assert.equal(JSON.stringify(failed.payload).includes('proxy-secret'), false)
  } finally {
    globalThis.fetch = original
  }
})

test('Command Code 四步查询均携带额外请求头', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    await accountsPost(routes, {
      accounts: [{
        id: 'acct-commandcode',
        name: 'Command Code',
        type: 'commandcode',
        apiKey: 'sk-command',
        extraHeaders: { 'X-Proxy-Token': 'proxy-command' },
      }],
    })
    const bodies = [
      { success: true, user: { id: 'u-1' }, org: { id: 'org-1' } },
      {
        credits: { monthlyCredits: 70, purchasedCredits: 0, freeCredits: 0 },
        windowLimits: {
          limited: true,
          fiveHour: { used: 0, cap: 14, resetAt: 0 },
          weekly: { used: 0, cap: 35, resetAt: 0 },
        },
      },
      { success: true, data: { status: 'active', currentPeriodStart: '2026-09-13T01:01:27.000Z' } },
      { totalCost: 0, periodBasis: 'billing-period' },
    ]
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      const body = bodies[calls.length - 1]
      if (body === undefined) throw new Error('Unexpected Command Code request')
      return { ok: true, status: 200, text: async () => JSON.stringify(body) }
    }
    const res = await queryAccount(routes, 'acct-commandcode')
    assert.equal(res.payload.ok, true)
    assert.equal(calls.length, 4)
    for (const item of calls) {
      assert.equal(item.init.headers['X-Proxy-Token'], 'proxy-command')
      assert.equal(item.init.headers.Authorization, 'Bearer sk-command')
    }
  } finally {
    globalThis.fetch = original
  }
})

test('火山方舟签名请求在签名后追加额外请求头', async () => {
  const original = globalThis.fetch
  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    await accountsPost(routes, {
      accounts: [{
        id: 'acct-volcengine',
        name: '火山方舟',
        type: 'volcengine',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
        apiKey: 'AKLTtest',
        apiSecret: 'secretkey',
        extraHeaders: { 'X-Proxy-Token': 'proxy-volc' },
      }],
    })
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ResponseMetadata: { RequestId: 'req-1' },
          Result: {
            Status: 'Running',
            QuotaUsage: [{ Level: 'session', Percent: 0, ResetTimestamp: -1 }],
          },
        }),
      }
    }
    const res = await queryAccount(routes, 'acct-volcengine')
    assert.equal(res.payload.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.headers['X-Proxy-Token'], 'proxy-volc')
    assert.match(calls[0].init.headers.Authorization, /^HMAC-SHA256 Credential=AKLTtest\//)
  } finally {
    globalThis.fetch = original
  }
})
