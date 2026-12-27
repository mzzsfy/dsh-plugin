// activation 源编排:两个来源各成功 / 任一失败降级 / 全失败返回 attempts。
// 锁定四条不变量:source 记录实际使用的源;全部失败不得抛错也不得折叠成 liveAll=true;
// findings 只在声明了该面的源上给真值;不可得时是 findingsAvailable=false + -1 而不是 0。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readActivation, readL3Activation, ACTIVATION_SOURCES, ACTIVATION_SOURCE_TABLE, FINDINGS_UNAVAILABLE } from './activation-source.mjs'
import { judgeActivationSnapshot } from './compat-judges.mjs'

const BUNDLES = ['@mzzsfy/dsh-alpha', '@mzzsfy/dsh-beta']

function serve(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

function workDir() {
  const dir = mkdtempSync(join(tmpdir(), 'compat-activation-source-'))
  return { dir, manifest: join(dir, 'package.json') }
}

// 0.2 形态:dshmarket 路由给出 activation + diagnostics
function dshMarketBody(states, findings = []) {
  return JSON.stringify({
    activation: Object.fromEntries(Object.entries(states).map(([name, state]) => [name, { state }])),
    diagnostics: { findings },
  })
}

// 0.3 形态:宿主 Loader 清单投影
function inventoryBody(entries) {
  return JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: true, value: { entries } } })
}

const entry = (moduleName, fiberPhase = 'active', extra = {}) => ({ entryId: `include:${moduleName}`, moduleName, enabled: true, fiberPhase, ...extra })

// 路由桩:每个路径一个响应(值或返回值的同步函数);记录实际被访问的路径顺序。
// listen 必须先完成再读地址,否则 address() 返回 null。
async function routes(handlers) {
  const seen = []
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://dsh.invalid').pathname
    seen.push(path)
    const handler = handlers[path]
    if (handler === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    const { status = 200, body = '' } = typeof handler === 'function' ? handler(req) : handler
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}`, seen }
}

test('源清单优先级:dshmarket 在前,宿主清单在后', () => {
  assert.deepEqual(ACTIVATION_SOURCES, ['dsh-market', 'plugin-inventory'])
  // findings 面归属随源声明,与宿主版本无关
  assert.deepEqual(ACTIVATION_SOURCE_TABLE.map((source) => [source.name, source.hasFindings]), [
    ['dsh-market', true],
    ['plugin-inventory', false],
  ])
})

// 判定矩阵:findings 可用且 0 → 通过;可用且非 0 → 失败;
// 不可得且 liveAll=true → 通过(降级);不可得且 liveAll=false → 失败。
// 从真实读数喂给 judgeActivationSnapshot,锁住"源声明"到"判定"的整条链。
async function judgeFrom(dshMarketRoute, inventoryEntries) {
  const { dir } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': dshMarketRoute,
    '/api/pluginInventory/list': { body: inventoryBody(inventoryEntries) },
  })
  try {
    const snapshot = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    return { snapshot, verdict: judgeActivationSnapshot(snapshot) }
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}

const ALL_LIVE_ENTRIES = [entry('@mzzsfy/dsh-alpha'), entry('@mzzsfy/dsh-beta')]
const ALL_LIVE_MARKET = { '@mzzsfy/dsh-alpha': 'live', '@mzzsfy/dsh-beta': 'live' }

test('判定四种情形:findings 可用且 0 → 通过', async () => {
  const { snapshot, verdict } = await judgeFrom({ body: dshMarketBody(ALL_LIVE_MARKET, []) }, ALL_LIVE_ENTRIES)
  assert.equal(snapshot.source, 'dsh-market')
  assert.equal(snapshot.findingsAvailable, true)
  assert.equal(snapshot.findingsCount, 0)
  assert.equal(verdict, true)
})

test('判定四种情形:findings 可用且非 0 → 失败', async () => {
  const findings = [{ package: '@mzzsfy/dsh-alpha', field: 'peerDependencies', message: 'span' }]
  const { snapshot, verdict } = await judgeFrom({ body: dshMarketBody(ALL_LIVE_MARKET, findings) }, ALL_LIVE_ENTRIES)
  assert.equal(snapshot.source, 'dsh-market')
  assert.equal(snapshot.findingsAvailable, true)
  assert.equal(snapshot.findingsCount, 1)
  assert.equal(verdict, false, 'findings 面可用时 0 是硬门槛')
})

test('判定四种情形:findings 不可得且 liveAll=true → 通过但标降级', async () => {
  const { snapshot, verdict } = await judgeFrom({ status: 404, body: '' }, ALL_LIVE_ENTRIES)
  assert.equal(snapshot.source, 'plugin-inventory')
  assert.equal(snapshot.findingsAvailable, false)
  assert.equal(snapshot.findingsCount, FINDINGS_UNAVAILABLE)
  assert.equal(snapshot.liveAll, true)
  assert.equal(verdict, true)
})

test('判定四种情形:findings 不可得且 liveAll=false → 失败', async () => {
  const { snapshot, verdict } = await judgeFrom({ status: 404, body: '' }, [entry('@mzzsfy/dsh-alpha')])
  assert.equal(snapshot.source, 'plugin-inventory')
  assert.equal(snapshot.findingsAvailable, false)
  assert.equal(snapshot.liveAll, false)
  assert.equal(verdict, false, '降级只免 findings 一维,liveAll 仍是硬门槛')
})

test('dshmarket 可用时用它,source 记为 dsh-market', async () => {
  const { dir, manifest } = workDir()
  const { server, base, seen } = await routes({
    '/dsh-market/installed': { body: dshMarketBody({ '@mzzsfy/dsh-alpha': 'live', '@mzzsfy/dsh-beta': 'live' }) },
    '/api/pluginInventory/list': { status: 404, body: 'not found' },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, 'dsh-market')
    assert.equal(result.liveAll, true)
    assert.equal(result.findingsAvailable, true)
    assert.equal(result.findingsCount, 0)
    assert.deepEqual(result.live, BUNDLES)
    assert.deepEqual(seen, ['/dsh-market/installed'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dshmarket 404(0.3 拒绝装载)时降级到宿主清单', async () => {
  const { dir, manifest } = workDir()
  const { server, base, seen } = await routes({
    '/dsh-market/installed': { status: 404, body: '' },
    '/api/pluginInventory/list': {
      body: inventoryBody([
        entry('cordis:include'),
        entry('@mzzsfy/dsh-alpha'),
        // 子路径条目同样证明该包在跑
        entry('@mzzsfy/dsh-beta/guard'),
      ]),
    },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, 'plugin-inventory')
    assert.equal(result.liveAll, true)
    assert.deepEqual(result.live, BUNDLES)
    // 宿主面不产出 findings:声明不可得且计 -1,不得折叠成 0
    assert.equal(result.findingsAvailable, false)
    assert.equal(result.findingsCount, -1)
    assert.equal(result.status, 200)
    assert.deepEqual(seen, ['/dsh-market/installed', '/api/pluginInventory/list'])
    assert.deepEqual(result.attempts.map((a) => [a.source, a.ok]), [['dsh-market', false], ['plugin-inventory', true]])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('市场缺席按轮计数，单次 404 后恢复仍优先市场诊断', async t => {
  for (const cookie of ['', 'stale=1']) for (const missing of [1, Infinity]) {
    const { dir } = workDir()
    let requests = 0
    const { server, base } = await routes({
      '/dsh-market/installed': req => {
        if (req.headers.cookie) return { status: 401 }
        return ++requests <= missing ? { status: 404 } : { body: dshMarketBody(ALL_LIVE_MARKET) }
      },
      '/api/pluginInventory/list': { body: inventoryBody(ALL_LIVE_ENTRIES) },
    })
    t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
    const result = await readActivation({ base, cookie, bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 5 })
    assert.equal(requests, 2)
    assert.equal(result.source, missing === 1 ? 'dsh-market' : 'plugin-inventory')
    assert.equal(result.liveAll, true)
  }
})

test('只读清单遇到连接中断可重新取证，持续失败保留错误类型', async t => {
  for (const failures of [1, Infinity]) {
    let requests = 0
    const { server, base } = await serve((req, res) => {
      if (++requests <= failures) return req.socket.destroy()
      res.end(inventoryBody(ALL_LIVE_ENTRIES))
    })
    t.after(() => server.close())
    const result = await readActivation({ base, bundleNames: BUNDLES, sources: ['plugin-inventory'] })
    assert.equal(requests, 2)
    assert.equal(result.liveAll, failures === 1)
    if (failures === Infinity) {
      assert.equal(result.source, null)
      assert.match(result.attempts[0].error, /^(TypeError|UND_ERR_SOCKET|ECONNRESET)$/)
    }
  }
})

test('拒绝响应正文断流仍按已知状态处理：市场换认证，清单不重试', async t => {
  const { dir } = workDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname, searchParams } = new URL(url)
    const inventory = pathname === '/api/pluginInventory/list'
    calls.push(inventory ? 'inventory' : searchParams.has('token') ? 'token' : 'cookie')
    return { status: inventory ? 403 : 401, async text() { throw new TypeError('terminated') } }
  })
  const result = await readActivation({ base: 'http://dsh.invalid', cookie: 'stale=1', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 3 })
  assert.deepEqual(calls, ['cookie', 'token', 'inventory'])
  assert.deepEqual(result.attempts.map(a => a.status), [401, 403])
  assert.equal(result.liveAll, false)
})

test('已有市场诊断时后续 404 不得被无诊断清单洗绿', async t => {
  const { dir } = workDir()
  const raw = dshMarketBody(ALL_LIVE_MARKET, [{ code: 'dependency-missing' }])
  let requests = 0
  const { server, base, seen } = await routes({
    '/dsh-market/installed': () => ++requests === 1
      ? { body: raw }
      : { status: 404 },
    '/api/pluginInventory/list': { body: inventoryBody(ALL_LIVE_ENTRIES) },
  })
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  const result = await readActivation({ base, bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 3 })
  assert.equal(result.source, 'dsh-market')
  assert.equal(result.findingsCount, 1)
  assert.equal(result.bodySample, raw)
  assert.equal(readFileSync(join(dir, 'installed.json'), 'utf8'), raw)
  assert.equal(seen.includes('/api/pluginInventory/list'), false)
  assert.equal(judgeActivationSnapshot(result), false)
})

test('宿主清单里失败的条目不算 live,并保留诊断', async () => {
  const { dir, manifest } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': { status: 404, body: '' },
    '/api/pluginInventory/list': {
      body: inventoryBody([
        entry('@mzzsfy/dsh-alpha'),
        entry('@mzzsfy/dsh-beta', 'failed', { diagnostic: 'boom' }),
      ]),
    },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, 'plugin-inventory')
    assert.equal(result.liveAll, false)
    assert.deepEqual(result.notLive, ['@mzzsfy/dsh-beta'])
    assert.deepEqual(result.failedEntries, [{ moduleName: '@mzzsfy/dsh-beta', diagnostic: 'boom' }])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('清单缺某包时按未 live 处理,profile 声明不扩大期望集', async () => {
  const { dir, manifest } = workDir()
  // profile 声明里另有 gamma,但期望集只认调用方给的 bundleNames
  mkdirSync(join(dir, 'profiles'), { recursive: true })
  writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles: [...BUNDLES, '@mzzsfy/dsh-gamma'] } } }), 'utf8')
  const { server, base } = await routes({
    '/dsh-market/installed': { status: 404, body: '' },
    '/api/pluginInventory/list': { body: inventoryBody([entry('@mzzsfy/dsh-alpha')]) },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.liveAll, false)
    // beta 在清单里缺席 -> 未 live;gamma 不在期望集 -> 不计入
    assert.deepEqual(result.notLive, ['@mzzsfy/dsh-beta'])
    assert.deepEqual(result.live, ['@mzzsfy/dsh-alpha'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('全部源失败:不抛错、liveAll=false、findings -1、attempts 记录每源原因', async () => {
  const { dir, manifest } = workDir()
  const { server, base } = await routes({})
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, null)
    assert.equal(result.liveAll, false)
    assert.equal(result.findingsAvailable, false)
    assert.equal(result.findingsCount, -1)
    assert.deepEqual(result.notLive, BUNDLES)
    assert.deepEqual(result.attempts.map((a) => [a.source, a.ok, a.reason, a.status]), [
      ['dsh-market', false, 'no-evidence', 404],
      ['plugin-inventory', false, 'no-evidence', 404],
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('宿主不可达(连接失败)同样降级为 attempts,不抛错', async () => {
  const { dir, manifest } = workDir()
  // 先取一个必然关闭的端口
  const { server, base } = await serve((req, res) => { res.writeHead(200); res.end() })
  await new Promise((resolve) => server.close(resolve))
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1, sources: ['plugin-inventory'] })
    assert.equal(result.source, null)
    assert.equal(result.liveAll, false)
    assert.equal(result.attempts.length, 1)
    assert.equal(result.attempts[0].reason, 'no-evidence')
    assert.equal(result.attempts[0].status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dshmarket 认证拒绝(401)后仍降级到宿主清单', async () => {
  const { dir, manifest } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': { status: 401, body: 'unauthorized' },
    '/api/pluginInventory/list': { body: inventoryBody([entry('@mzzsfy/dsh-alpha'), entry('@mzzsfy/dsh-beta')]) },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, 'plugin-inventory')
    assert.equal(result.attempts[0].status, 401)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('跳过 dshmarket 也能通过(只启用宿主清单源)', async () => {
  const { dir, manifest } = workDir()
  const { server, base, seen } = await routes({
    '/api/pluginInventory/list': { body: inventoryBody([entry('@mzzsfy/dsh-alpha'), entry('@mzzsfy/dsh-beta')]) },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1, sources: ['plugin-inventory'] })
    assert.equal(result.source, 'plugin-inventory')
    assert.equal(result.liveAll, true)
    assert.equal(result.findingsAvailable, false)
    assert.deepEqual(seen, ['/api/pluginInventory/list'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RPC 业务错误(ok=false)不算命中,继续下一个源', async () => {
  const { dir, manifest } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': { status: 404, body: '' },
    '/api/pluginInventory/list': { body: JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: false, error: { code: 'gateway/service-unavailable', message: 'no service', details: {} } } }) },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1 })
    assert.equal(result.source, null)
    assert.equal(result.liveAll, false)
    assert.equal(result.attempts.at(-1).reason, 'no-evidence')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('未知源名记为 unknown-source,不中断后续源', async () => {
  const { dir, manifest } = workDir()
  const { server, base } = await routes({
    '/api/pluginInventory/list': { body: inventoryBody([entry('@mzzsfy/dsh-alpha'), entry('@mzzsfy/dsh-beta')]) },
  })
  try {
    const result = await readActivation({ base, cookie: 'session=good', bundleNames: BUNDLES, workDir: dir, pollMs: 0, maxAttempts: 1, sources: ['nope', 'plugin-inventory'] })
    assert.equal(result.source, 'plugin-inventory')
    assert.deepEqual(result.attempts.map((a) => [a.source, a.ok, a.reason]), [['nope', false, 'unknown-source'], ['plugin-inventory', true, undefined]])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

// L3 单包观测:与 run.mjs 走同一 readActivation 面,期望集只含被测包
test('L3 源可用:dsh-market 命中时单包 live 且 findings 真值', async () => {
  const { dir } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': { body: dshMarketBody(ALL_LIVE_MARKET) },
  })
  try {
    const result = await readL3Activation({ base, cookie: 'session=good', pkg: '@mzzsfy/dsh-alpha', workDir: dir })
    assert.equal(result.source, 'dsh-market')
    assert.equal(result.liveAll, true)
    assert.equal(result.findingsAvailable, true)
    assert.equal(result.findingsCount, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L3 降级:dsh-market 缺席走宿主清单,findingsAvailable=false 且 attempts 留痕', async () => {
  const { dir } = workDir()
  const { server, base } = await routes({
    '/dsh-market/installed': { status: 404, body: '' },
    '/api/pluginInventory/list': { body: inventoryBody([entry('@mzzsfy/dsh-alpha')]) },
  })
  try {
    const result = await readL3Activation({ base, cookie: 'session=good', pkg: '@mzzsfy/dsh-alpha', workDir: dir })
    assert.equal(result.source, 'plugin-inventory')
    assert.equal(result.liveAll, true)
    assert.equal(result.findingsAvailable, false)
    assert.equal(result.findingsCount, FINDINGS_UNAVAILABLE)
    assert.deepEqual(result.attempts.map((a) => [a.source, a.ok]), [['dsh-market', false], ['plugin-inventory', true]])
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L3 全源失败:source=null 且 liveAll=false,不抛错不静默通过', async () => {
  const { dir } = workDir()
  const { server, base } = await routes({})
  try {
    const result = await readL3Activation({ base, cookie: 'session=good', pkg: '@mzzsfy/dsh-alpha', workDir: dir })
    assert.equal(result.source, null)
    assert.equal(result.liveAll, false)
    assert.equal(result.findingsAvailable, false)
    assert.equal(result.findingsCount, FINDINGS_UNAVAILABLE)
    assert.equal(result.attempts.length, ACTIVATION_SOURCES.length)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
