// 模型指纹路由测试:宿主闸门复用、写请求同源/JSON 闸门、快照与识别的
// 请求校验和响应形状(识别经注入的 resolveCall 走假 streamSimple)。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerFingerprintRoutes } from '../src/routes.mjs'
import { createModelFingerprint } from '../src/fingerprint.mjs'
import { createMonitor } from '../src/monitor.mjs'
import { DEFAULT_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS } from '../src/history.mjs'

const SNAPSHOT_PATH = '/api/dsh-llm-pi-gateway/fingerprint'
const IDENTIFY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/identify'
const REFRESH_PATH = '/api/dsh-llm-pi-gateway/fingerprint/refresh'
const HISTORY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/history'
const MONITOR_PATH = '/api/dsh-llm-pi-gateway/fingerprint/monitor'
const NOTIFY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/notify'
const IM_TARGETS_PATH = `${NOTIFY_PATH}/im-targets`
const TEST_WEBHOOK_PATH = `${NOTIFY_PATH}/test-webhook`
const TEST_IM_PATH = `${NOTIFY_PATH}/test-im`

function makeReq({ method = 'GET', url = SNAPSHOT_PATH, headers = {}, body } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  if (body !== undefined) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    req[Symbol.asyncIterator] = async function* () { yield Buffer.from(payload) }
  } else {
    req[Symbol.asyncIterator] = async function* () { /* 空体 */ }
  }
  return req
}

function makeRes() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    write(chunk) {
      this.body += chunk ?? ''
      return true
    },
    end(text) {
      this.body += text ?? ''
    },
  }
}

function makeServer() {
  const registered = new Map()
  const disposed = []
  return {
    register(route) {
      registered.set(route.path, route)
      return () => disposed.push(route.path)
    },
    handler(path) {
      return registered.get(path)?.handler
    },
    registered,
    disposed,
  }
}

function makeCtx({ server, bail = () => ({ kind: 'allow', peer: { signal: { aborted: false } } }), dshIm } = {}) {
  return {
    get: (name) => (name === 'webServer' ? server : name === 'dshIm' ? dshIm : undefined),
    bail,
  }
}

function makeDeps(overrides = {}) {
  const fingerprint = createModelFingerprint()
  return {
    fingerprint,
    providersFor: () => [{ provider: 'echo-openai', models: [{ provider: 'echo-openai', id: 'm1', api: 'openai-completions' }] }],
    resolveCall: () => ({
      provider: 'echo-openai',
      model: 'm1',
      api: 'openai-completions',
      streamSimple: async () => (async function* () {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', message: { model: 'm1', responseId: 'id-1', stopReason: 'stop', usage: { input: 1, output: 1 } } }
      })(),
    }),
    ...overrides,
  }
}

test('快照路由:GET 返回 providers 与 routes,过宿主闸门', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  const dispose = registerFingerprintRoutes(ctx, makeDeps())
  assert.equal(typeof dispose, 'function')

  const res = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(body.providers[0].provider, 'echo-openai')
  assert.deepEqual(body.routes, [])
})

test('宿主拒绝时，全部指纹入口都先检查授权，不读取请求体或调用模型', async () => {
  const server = makeServer()
  const calls = []
  const ctx = makeCtx({ server, bail: (...args) => {
    calls.push(args)
    return { kind: 'deny', status: 401 }
  } })
  registerFingerprintRoutes(ctx, makeDeps({ identify: assert.fail, refresh: assert.fail, providersFor: assert.fail }))
  const writes = [IDENTIFY_PATH, REFRESH_PATH, HISTORY_PATH, MONITOR_PATH, NOTIFY_PATH, TEST_WEBHOOK_PATH, TEST_IM_PATH]
  const reads = [SNAPSHOT_PATH, MONITOR_PATH, NOTIFY_PATH, HISTORY_PATH, IM_TARGETS_PATH]
  for (const [url, method] of [...reads.map(path => [path, 'GET']), ...writes.map(path => [path, 'POST'])]) {
    const res = makeRes()
    const req = makeReq({ url, method })
    req[Symbol.asyncIterator] = assert.fail
    await server.handler(url)(req, res)
    assert.equal(res.status, 401, url)
    assert.equal(res.body, 'unauthorized')
    assert.equal(calls.length, 1)
    const [subject, event, request, policy] = calls.pop()
    assert.equal(subject, server)
    assert.equal(event, 'webserver/authorize')
    assert.equal(policy, 'required')
    assert.equal(request.transport, 'http')
    assert.equal(request.url.pathname, url)
  }
})

test('宿主闸门抛错:按 403 拒绝而非放行', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, bail: () => { throw new Error('boom') } })
  registerFingerprintRoutes(ctx, makeDeps())
  const res = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.status, 403)
})

test('未注册的路径与方法返回 404', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps())
  const notFound = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({
    method: 'DELETE', url: SNAPSHOT_PATH,
    headers: { host: 'example.com', origin: 'http://example.com', 'content-type': 'application/json' },
  }), notFound)
  // 同源 JSON 只约束写方法;DELETE 属写方法但路径不匹配 → 业务 404
  assert.equal(notFound.status, 404)

  const wrongPath = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: '/elsewhere' }), wrongPath)
  assert.equal(wrongPath.status, 404)
})

test('无 webServer 服务时返回空注销器,不报错', () => {
  const ctx = makeCtx({ server: undefined })
  const dispose = registerFingerprintRoutes(ctx, makeDeps())
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

test('注销器释放全部路由注册', () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  const dispose = registerFingerprintRoutes(ctx, makeDeps())
  dispose()
  assert.deepEqual(server.disposed.sort(), [SNAPSHOT_PATH, IDENTIFY_PATH, REFRESH_PATH, HISTORY_PATH, MONITOR_PATH,
    NOTIFY_PATH, IM_TARGETS_PATH, TEST_WEBHOOK_PATH, TEST_IM_PATH].sort())
})

test('巡检接口: 只接受明确开关、合法间隔及官方目录里的模型，路由移除后仍可停止和查询', async () => {
  const server = makeServer()
  const saved = []
  let available = true
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({
    monitor: { configure: async row => saved.push(row), snapshot: () => saved.slice(-1),
      canEnable: () => true, verified: () => ['echo/a/b', 'echo/missing'] },
    monitorRoute: async (p, m) => available && p === 'echo' && m === 'a/b' ? {} : null,
  }))
  const send = async (body, extra) => {
    const res = makeRes()
    await server.handler(MONITOR_PATH)(makeReq({ url: MONITOR_PATH, method: body ? 'POST' : 'GET', body,
      headers: { 'content-type': 'application/json', ...extra } }), res)
    return res
  }
  const config = { provider: 'echo', model: 'a/b', enabled: true }
  for (const patch of [{ enabled: 1 }, { intervalSeconds: MIN_INTERVAL_SECONDS - 1 }, { intervalSeconds: 0 },
    { intervalSeconds: 1.5 }, { intervalSeconds: MAX_INTERVAL_SECONDS + 1 },
    { reasoningEffort: 'high' }, { model: ' a' }, { model: '' }, { enabled: undefined }, { changes: [] }, { verified: true }]) {
    assert.equal((await send({ ...config, ...patch })).status, 400)
  }
  assert.equal((await send(config, { origin: 'https://other.invalid', host: 'local.invalid' })).status, 403)
  assert.equal((await send(config, { 'content-type': 'text/plain' })).status, 400)
  assert.equal((await send({ ...config, model: 'missing' })).status, 404)
  assert.deepEqual(saved, [])
  const res = await send(config)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body).monitors, [{ ...config, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off' }])
  available = false
  assert.equal((await send({ ...config, enabled: false })).status, 200)
  assert.equal(JSON.parse((await send()).body).monitors[0].enabled, false)
  const targets = [{ provider: 'one', model: 'm' }, { provider: 'two', model: 'm' }]
  for (const stop of [[], [targets[0], { ...targets[1], enabled: true }], Array(201).fill(targets[0])]) {
    assert.equal((await send({ stop })).status, 400)
  }
  assert.equal(saved.length, 2)
  assert.equal((await send({ stop: targets })).status, 200)
  assert.deepEqual(saved.slice(2), targets.map(row => ({ ...row, enabled: false })))
})

test('两个窗口的启停交错：停止提交后，先前还在查目录的开启不能复活巡检', async () => {
  const server = makeServer()
  const started = Promise.withResolvers(), lookup = Promise.withResolvers()
  const writes = []
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({
    monitor: { configure: async row => writes.push(row.enabled), snapshot: () => [],
      canEnable: () => true, verified: () => ['echo/m'] },
    monitorRoute: () => { started.resolve(); return lookup.promise },
  }))
  const send = async enabled => {
    const res = makeRes()
    await server.handler(MONITOR_PATH)(makeReq({ url: MONITOR_PATH, method: 'POST',
      headers: { 'content-type': 'application/json' }, body: { provider: 'echo', model: 'm', enabled } }), res)
    return res.status
  }
  const early = send(true)
  await started.promise
  assert.equal(await send(false), 200)
  lookup.resolve({})
  assert.equal(await early, 409)
  assert.deepEqual(writes, [false])
})

const model = { provider: 'echo', model: 'm/x' }
const enable = { ...model, enabled: true }
const scored = { decision: 'scored', prediction: 'a', usedOutputs: 3,
  samples: Array.from({ length: 3 }, () => ({ complete: true, stopReason: 'stop' })) }

function verificationRoutes(t, { identify = async () => scored, monitorRoute = async () => ({}),
  rows = new Map(), putMonitor = async row => rows.set(`${row.provider}/${row.model}`, row) } = {}) {
  const server = makeServer(), active = new Set(), notifications = []
  const history = { ...makeHistory(), monitors: () => rows.values(), putMonitor }
  const monitor = createMonitor({ history, active, resolveCall: monitorRoute, sample: assert.fail,
    refresh: () => notifications.push(monitor.verified()) })
  monitor.restore()
  const dispose = registerFingerprintRoutes(makeCtx({ server }), makeDeps({ active, monitor, history, monitorRoute, identify }))
  t.after(() => { dispose(); return monitor.dispose() })
  const request = async (url, body) => {
    const res = makeRes()
    await server.handler(url)(makeReq({ url, body, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' } }), res)
    return { status: res.status, body: body?.stream ? JSON.parse(/event: result\ndata: (.*)/.exec(res.body)[1]) : JSON.parse(res.body) }
  }
  return { server, notifications, active, monitor, dispose, check: body => request(IDENTIFY_PATH, body), config: body => request(MONITOR_PATH, body),
    summary: body => request(HISTORY_PATH, body) }
}

test('跨页快照只标记在途手测，区分同名渠道，进入和异常退出均通知刷新', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  const f = verificationRoutes(t, { identify: item => item.provider === 'echo' ? first.promise : second.promise })
  f.active.add('background/m/x')
  const checking = f.check(model)
  const other = f.check({ ...model, provider: 'other' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await f.config()).body.identifying, ['echo/m/x', 'other/m/x'])
  assert.equal(f.notifications.length, 2)
  first.reject(new Error('offline'))
  await checking
  assert.deepEqual((await f.config({ ...enable, enabled: false })).body.identifying, ['other/m/x'])
  assert.equal(f.notifications.length, 3)
  second.resolve({ decision: 'partial' })
  await other
  assert.deepEqual((await f.config()).body, { monitors: [], verified: [] })
  assert.equal(f.notifications.length, 4)
})

test('复测报错并停止后，重新识别通过才能恢复巡检', async t => {
  const rows = new Map([['echo/m/x', {
    provider: 'echo', model: 'm/x', enabled: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off',
    verified: true, match: null, matchedAt: null, ttftMs: null, speed: null, changes: [],
  }]])
  let identifyOk = false
  const f = verificationRoutes(t, {
    rows,
    identify: () => { if (!identifyOk) throw new Error('上游超时'); return scored },
    putMonitor: async row => { rows.set('echo/m/x', row) },
  })
  assert.equal((await f.check(model)).body.results[0].verified, false)
  assert.equal(rows.get('echo/m/x').enabled, true, '报错不停止仍在计费的任务')
  assert.equal((await f.config({ ...enable, enabled: false })).status, 200)
  assert.equal((await f.config(enable)).status, 409)
  identifyOk = true
  assert.equal((await f.check(model)).body.results[0].verified, true)
  assert.equal((await f.config(enable)).status, 200)
  assert.equal(rows.get('echo/m/x').enabled, true)
})

test('目录不可用时仍可恢复已停用的验证任务，首次开启仍要求可巡检路由', async t => {
  const stopped = { provider: 'echo', model: 'm/x', enabled: false, intervalSeconds: 5 * 60, reasoningEffort: 'low',
    verified: true, match: null, matchedAt: null, ttftMs: null, speed: null, changes: [] }
  const rows = new Map([['echo/m/x', stopped]])
  const f = verificationRoutes(t, { rows, monitorRoute: () => { throw new Error('目录不可用') } })
  const restored = await f.config({ provider: 'echo', model: 'm/x', enabled: true, intervalSeconds: 5 * 60, reasoningEffort: 'low' })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.monitors[0].enabled, true)
  assert.equal(rows.get('echo/m/x').enabled, true)
  await f.monitor.verify({ provider: 'echo', model: 'unseen' }, true)
  const opened = await f.config({ provider: 'echo', model: 'unseen', enabled: true })
  assert.equal(opened.status, 503)
  assert.equal(rows.get('echo/unseen').enabled, undefined)
})

test('路由注销后在途手测退出释放互斥，不再通知刷新', async t => {
  const started = Promise.withResolvers(), result = Promise.withResolvers()
  const f = verificationRoutes(t, { identify: () => { started.resolve(); return result.promise } })
  const res = makeRes()
  const checking = f.server.handler(IDENTIFY_PATH)(makeReq({ url: IDENTIFY_PATH, method: 'POST',
    headers: { 'content-type': 'application/json' }, body: model }), res)
  await started.promise
  f.dispose()
  result.resolve(scored)
  await checking
  assert.equal(f.active.size, 0)
  assert.deepEqual(f.notifications, [[]])
})

test('原位改间隔只接受独立的合法命令，仅对已验证的运行项生效，不重复查目录', async t => {
  const command = { ...model, action: 'interval', intervalSeconds: MAX_INTERVAL_SECONDS }
  const rows = new Map()
  let lookups = 0, writable = true
  const f = verificationRoutes(t, { rows, monitorRoute: () => { lookups++; return {} },
    putMonitor: async row => { if (!writable) throw Error('disk'); rows.set('echo/m/x', row) } })
  await f.check(model)
  assert.equal((await f.config(command)).status, 409)
  const opened = await f.config({ ...enable, reasoningEffort: 'low' })
  for (const patch of [{ intervalSeconds: undefined }, { intervalSeconds: MIN_INTERVAL_SECONDS - 1 },
    { intervalSeconds: 0 }, { intervalSeconds: 1.5 }, { intervalSeconds: MAX_INTERVAL_SECONDS + 1 },
    { intervalSeconds: '2' }, { action: 'other' }, { enabled: true },
    { enabled: false }, { reasoningEffort: 'off' }, { stop: [model] }, { provider: 'other/path' }]) {
    assert.equal((await f.config({ ...command, ...patch })).status, 400)
  }
  writable = false
  assert.equal((await f.config(command)).status, 503)
  assert.deepEqual(await f.config(), opened)
  writable = true
  const changed = await f.config(command)
  assert.equal(changed.status, 200)
  assert.deepEqual(changed.body, { verified: ['echo/m/x'], monitors: [{ ...opened.body.monitors[0], intervalSeconds: MAX_INTERVAL_SECONDS }] })
  assert.deepEqual((await verificationRoutes(t, { rows }).config()).body, changed.body)
  assert.equal(lookups, 1)
  assert.equal((await f.config({ ...enable, enabled: false })).status, 200)
  assert.equal((await f.config({ ...command, intervalSeconds: MIN_INTERVAL_SECONDS })).status, 409)
  assert.equal(rows.get('echo/m/x').enabled, false)
})

test('原位改间隔拒绝复测中及复测失败后仍在运行的巡检，不替用户停用', async t => {
  const started = Promise.withResolvers(), result = Promise.withResolvers()
  const command = { ...model, action: 'interval', intervalSeconds: 2 * 60 }
  const rows = new Map([['echo/m/x', { ...enable, verified: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off', match: null, changes: [] }]])
  const f = verificationRoutes(t, { rows, identify: () => { started.resolve(); return result.promise } })
  const checking = f.check(model)
  await started.promise
  assert.equal((await f.config(command)).status, 409)
  result.resolve({ decision: 'partial' })
  await checking
  assert.equal((await f.config(command)).status, 409)
  const row = rows.get('echo/m/x')
  assert.equal(row.enabled, true)
  assert.equal(row.verified, false)
  assert.equal(row.intervalSeconds, DEFAULT_INTERVAL_SECONDS)
})

test('页面提交成功历史不能解锁；手动识别落盘后 SSE 与巡检快照只解锁同一路由', async t => {
  const lookups = []
  const f = verificationRoutes(t, { monitorRoute: (...args) => { lookups.push(args); return {} } })
  assert.equal((await f.summary({ key: 'echo/m/x', verified: true, failed: false, ...scored })).status, 200)
  const denied = await f.config(enable)
  assert.equal(denied.status, 409)
  assert.match(denied.body.error, /先.*识别/)
  assert.deepEqual((await f.check({ ...model, stream: true })).body.verified, true)
  assert.deepEqual(f.notifications, [[], ['echo/m/x'], ['echo/m/x']])
  assert.deepEqual((await f.config()).body, { monitors: [], verified: ['echo/m/x'] })
  assert.equal((await f.config({ ...enable, provider: 'other' })).status, 409)
  assert.equal((await f.config({ ...enable, model: 'other' })).status, 409)
  assert.deepEqual(lookups, [])
  const opened = await f.config(enable)
  assert.equal(opened.status, 200)
  assert.equal(opened.body.monitors[0].enabled, true)
  assert.deepEqual(opened.body.verified, ['echo/m/x'])
  assert.equal((await f.config({ ...enable, enabled: false })).status, 200)
})

test('复测撤销旧资格：在途重启、并发开启和之前已在查目录的开启均不能复用旧结果', async t => {
  const rows = new Map(), lookup = Promise.withResolvers(), started = Promise.withResolvers()
  const checking = Promise.withResolvers(), result = Promise.withResolvers()
  const f = verificationRoutes(t, { rows,
    identify: async () => { if (!rows.size) return scored; checking.resolve(); return result.promise },
    monitorRoute: () => { started.resolve(); return lookup.promise },
  })
  assert.equal((await f.check(model)).body.results[0].verified, true)
  const opening = f.config(enable)
  await started.promise
  const retest = f.check(model)
  await checking.promise
  assert.deepEqual((await f.config()).body, { monitors: [], verified: [], identifying: ['echo/m/x'] })
  lookup.resolve({})
  assert.equal((await opening).status, 409)
  assert.equal((await f.config(enable)).status, 409)
  const restarted = verificationRoutes(t, { rows })
  assert.deepEqual((await restarted.config()).body, { monitors: [], verified: [] })
  result.resolve({ ...scored, usedOutputs: 2 })
  const repeated = (await retest).body.results[0]
  assert.equal(repeated.verified, false)
  assert.match(repeated.verificationError, /样本或排名不完整/)
  assert.equal((await f.config(enable)).status, 409)
  assert.deepEqual(f.notifications, [[], ['echo/m/x'], ['echo/m/x'], ['echo/m/x'], [], []])
})

test('开启落盘时拒绝并发复测，避免新失败和旧启动交错', async t => {
  const writing = Promise.withResolvers(), resume = Promise.withResolvers()
  let attempts = 0
  const f = verificationRoutes(t, { identify: () => ++attempts === 1 ? scored : { decision: 'partial' },
    putMonitor: async row => { if (row.enabled) { writing.resolve(); await resume.promise } } })
  await f.check(model)
  const opening = f.config(enable)
  await writing.promise
  assert.equal((await f.config(enable)).status, 409)
  const check = f.check(model)
  await new Promise(resolve => setImmediate(resolve))
  resume.resolve()
  assert.equal((await check).status, 409)
  assert.equal(attempts, 1)
  assert.equal((await opening).status, 200)
  await f.config({ ...enable, enabled: false })
})

test('旧验证无法撤销时不发复测，恢复存储后重试，失败结果重启仍不能开启', async t => {
  const rows = new Map([['echo/m/x', { ...model, verified: true }]])
  let writable = false, calls = 0
  const f = verificationRoutes(t, { rows, identify: () => { calls++; return { decision: 'partial' } },
    putMonitor: async row => { if (!writable) throw Error('disk'); rows.set('echo/m/x', row) } })
  assert.equal((await f.check(model)).status, 503)
  assert.equal((await f.check(model)).status, 503)
  assert.equal(calls, 0)
  assert.equal((await f.config(enable)).status, 409)
  writable = true
  assert.equal((await f.check(model)).body.results[0].verified, false)
  assert.equal(calls, 1)
  assert.equal((await verificationRoutes(t, { rows }).config(enable)).status, 409)
})

test('SSE 授予资格落盘期间断开，不发布资格且不留可恢复的验证', async t => {
  const rows = new Map(), writing = Promise.withResolvers(), resume = Promise.withResolvers()
  const f = verificationRoutes(t, { rows, putMonitor: async row => {
    if (row.verified) { writing.resolve(); await resume.promise }
    rows.set('echo/m/x', row)
  } })
  const res = Object.assign(new EventEmitter(), makeRes())
  const pending = f.server.handler(IDENTIFY_PATH)(makeReq({ url: IDENTIFY_PATH, method: 'POST',
    headers: { 'content-type': 'application/json' }, body: { ...model, stream: true } }), res)
  await writing.promise
  const during = await f.config()
  res.destroyed = true
  res.emit('close')
  resume.resolve()
  await pending
  assert.deepEqual(during.body.identifying, ['echo/m/x'])
  assert.doesNotMatch(res.body, /event: result/)
  assert.deepEqual((await f.config()).body, { monitors: [], verified: [] })
  assert.deepEqual(f.notifications, [[], [], []], '进入手测、清除未完成的授权和退出手测均通知其他页面')
  assert.equal((await verificationRoutes(t, { rows }).config(enable)).status, 409)
})

test('资格写入异常不抹掉手动结果；识别抛错仍返回未验证结果', async t => {
  const f = verificationRoutes(t, { putMonitor: async () => { throw new Error('disk') } })
  const res = await f.check(model)
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.results[0], { ...model, ...scored, verified: false, verificationError: '巡检资格未保存，请检查宿主存储' })
  assert.match((await f.check({ ...model, stream: true })).body.verificationError, /巡检资格未保存/)
  assert.equal((await f.config(enable)).status, 409)
  const failed = verificationRoutes(t, { identify: () => { throw new Error('upstream') } })
  assert.deepEqual((await failed.check(model)).body.results[0], { ...model, error: 'upstream', verified: false })
})

test('巡检已占用同一模型时手动识别不另发挑战', async () => {
  const server = makeServer()
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({ active: new Set(['echo/m']), identify: assert.fail }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({ url: IDENTIFY_PATH, method: 'POST',
    headers: { 'content-type': 'application/json' }, body: { provider: 'echo', model: 'm' } }), res)
  assert.equal(res.status, 409)
})

test('识别路由:注入 identify 时校验 provider/model 并透传结果', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  const calls = []
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req, route) => {
      calls.push({ req, route })
      return { decision: 'scored', predictionName: 'glm-5.3-flash', top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { provider: 'echo-openai', model: 'm1' },
  }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).results[0].predictionName, 'glm-5.3-flash')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].req.provider, 'echo-openai')
  assert.equal(calls[0].route.provider, 'echo-openai')
})

test('拒绝与模型路径冲突的供应商标识，不得误向同名前缀站点发问', async () => {
  const server = makeServer()
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({ identify: assert.fail }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({ url: IDENTIFY_PATH, method: 'POST',
    headers: { 'content-type': 'application/json' }, body: { provider: 'echo/other', model: 'm' } }), res)
  assert.equal(res.status, 400)
})

test('识别路由:拒绝批次请求，不发起计费调用', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  const seen = []
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req) => {
      seen.push(req.model)
      return { decision: 'scored', predictionName: `pred-${req.model}`, top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { targets: [{ provider: 'echo-openai', model: 'm1' }, { provider: 'echo-openai', model: 'm2' }] },
  }), res)
  assert.equal(res.status, 400)
  assert.deepEqual(seen, [])
})

test('同模型重复请求直接拒绝，其他模型可完成，断连只取消所属运行并释放锁', async () => {
  const server = makeServer()
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const calls = []
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({
    identify: async ({ model }, route, { signal }) => {
      calls.push(model)
      if (calls.length === 1) {
        started.resolve(signal)
        await release.promise
      }
      return { predictionName: model }
    },
  }))
  const post = async (model, res = makeRes()) => {
    await server.handler(IDENTIFY_PATH)(makeReq({ method: 'POST', url: IDENTIFY_PATH,
      headers: { 'content-type': 'application/json' }, body: { provider: 'p', model, stream: true } }), res)
    return res
  }
  const res = Object.assign(new EventEmitter(), makeRes())
  const first = post('a', res)
  const signal = await started.promise
  assert.equal((await post('a')).status, 409)
  assert.equal((await post('a ')).status, 400)
  assert.match((await post('b')).body, /event: result/)
  assert.equal(signal.aborted, false)
  res.emit('close')
  assert.equal(signal.aborted, true)
  release.resolve()
  await first
  assert.doesNotMatch(res.body, /event: result/)
  assert.equal((await post('a')).status, 200)
  assert.deepEqual(calls, ['a', 'b', 'a'])
})

test('识别路由:stream 为真时按 SSE 推出挑战、片段与评分', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req, route, hooks) => {
      hooks.onChallenge(0, '提示', 300)
      hooks.onDelta(0, '1,2,3')
      hooks.onSample(0, { numbers: 3, stopReason: 'stop' })
      return { decision: 'scored', predictionName: 'glm-5.3-flash', top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { provider: 'echo-openai', model: 'm1', stream: true },
  }), res)
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /text\/event-stream/)
  const events = res.body.split('\n\n').filter((block) => block.includes('event:'))
  const names = events.map((block) => /event: (.+)/.exec(block)[1])
  assert.ok(names.includes('challenge'), '应有挑战事件')
  assert.ok(names.includes('delta'), '应有实时片段事件')
  assert.ok(names.includes('result'), '应有评分事件')
  assert.ok(names.includes('done'), '应有结束事件')
  const result = events.find((block) => block.startsWith('event: result'))
  assert.match(result, /glm-5\.3-flash/)
})

test('识别路由:SSE 的 sample 事件带首字与吞吐,结果事件带首字与平均吞吐', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req, route, hooks) => {
      hooks.onSample(0, { numbers: 3, stopReason: 'stop', elapsedMs: 850, ttftMs: 100, outputTokens: 30, speed: 40 })
      return { decision: 'scored', predictionName: 'glm-5.3-flash', ttftMs: 100, speed: 40, top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { provider: 'echo-openai', model: 'm1', stream: true },
  }), res)
  const events = res.body.split('\n\n').filter((block) => block.includes('event:'))
  const payloadOf = (name) => {
    const block = events.find((item) => item.startsWith(`event: ${name}`))
    return JSON.parse(/data: (.*)/.exec(block)[1])
  }
  const sample = payloadOf('sample')
  assert.equal(sample.ttftMs, 100)
  assert.equal(sample.speed, 40)
  assert.equal(sample.outputTokens, 30)
  assert.equal(sample.elapsedMs, 850)
  const result = payloadOf('result')
  assert.ok(Number.isFinite(result.finishedAt))
  assert.equal(result.ttftMs, 100)
  assert.equal(result.speed, 40)
})

test('识别路由:SSE 透传思考等级自动重试事件', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req, route, hooks) => {
      hooks.onRetry(0, { from: 'off', to: 'low' })
      return { decision: 'scored', predictionName: 'glm-5.3-flash', top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { provider: 'echo-openai', model: 'm1', stream: true, reasoningEffort: 'off' },
  }), res)
  assert.equal(res.status, 200)
  const block = res.body.split('\n\n').find((item) => item.startsWith('event: retry'))
  assert.ok(block !== undefined, '应有 retry 事件')
  const payload = JSON.parse(/data: (.*)/.exec(block)[1])
  assert.deepEqual({ from: payload.from, to: payload.to }, { from: 'off', to: 'low' })
})

test('识别路由:分析请求体里的思考等级并透传给 identify', async () => {
  const server = makeServer()
  const seen = []
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({
    identify: async (req) => {
      seen.push(req.reasoningEffort)
      return { decision: 'scored', predictionName: 'glm-5.3-flash', top: [] }
    },
  }))
  const res = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST',
    url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { provider: 'echo-openai', model: 'm1', reasoningEffort: 'low' },
  }), res)
  assert.equal(res.status, 200)
  assert.deepEqual(seen, ['low'])
})

test('识别路由:缺少 provider/model 时 400,未注入 identify 时 501', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({ identify: async () => ({}) }))
  const bad = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST', url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' }, body: { provider: 'echo-openai' },
  }), bad)
  assert.equal(bad.status, 400)

  const server2 = makeServer()
  const ctx2 = makeCtx({ server: server2 })
  registerFingerprintRoutes(ctx2, makeDeps())
  const missing = makeRes()
  await server2.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST', url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' }, body: { provider: 'echo-openai', model: 'm1' },
  }), missing)
  assert.equal(missing.status, 501)
})

test('刷新路由:调用注入的 refresh 并返回构建时间', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  let called = 0
  registerFingerprintRoutes(ctx, makeDeps({ refresh: async () => { called += 1; return { builtAt: 'now' } } }))
  const res = makeRes()
  await server.handler(REFRESH_PATH)(makeReq({
    method: 'POST', url: REFRESH_PATH,
    headers: { 'content-type': 'application/json' }, body: {},
  }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).builtAt, 'now')
  assert.equal(called, 1)
})

// 历史存储桩:putSummaries 写内存,镜像宿主 storageDomain 表的读快照
function makeHistory() {
  const rows = new Map()
  return {
    rows,
    snapshot() {
      const grouped = {}
      for (const [key, value] of rows) {
        const provider = key.slice(0, key.indexOf('/'))
        ;(grouped[provider] ??= {})[key] = value
      }
      return grouped
    },
    async putSummaries(items) {
      for (const item of items) rows.set(item.key, item)
      return items
    },
  }
}

test('历史路由:GET/POST 走宿主持久化并进入快照汇总', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  const history = makeHistory()
  registerFingerprintRoutes(ctx, makeDeps({ history }))
  const summary = { key: 'echo-openai/m1', failed: false, verdict: 'glm-5.3-flash (62%)', at: 1700000000000 }

  const postRes = makeRes()
  await server.handler(HISTORY_PATH)(makeReq({
    method: 'POST', url: HISTORY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { summaries: [summary] },
  }), postRes)
  assert.equal(postRes.status, 200)
  assert.deepEqual(JSON.parse(postRes.body).history['echo-openai']['echo-openai/m1'], summary)
  assert.deepEqual(history.rows.get('echo-openai/m1'), summary, '写入宿主存储')

  const getRes = makeRes()
  await server.handler(HISTORY_PATH)(makeReq({ url: HISTORY_PATH }), getRes)
  assert.equal(getRes.status, 200)
  assert.deepEqual(JSON.parse(getRes.body).history['echo-openai']['echo-openai/m1'], summary)

  const snapRes = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), snapRes)
  assert.deepEqual(JSON.parse(snapRes.body).history['echo-openai']['echo-openai/m1'], summary, '快照含历史')
})

test('历史路由:缺 key 摘要 400,未注入历史存储 501,写路由同源闸门生效', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server })
  registerFingerprintRoutes(ctx, makeDeps({ history: makeHistory() }))
  const bad = makeRes()
  await server.handler(HISTORY_PATH)(makeReq({
    method: 'POST', url: HISTORY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { summaries: [{ failed: false }] },
  }), bad)
  assert.equal(bad.status, 400)

  const cross = makeRes()
  await server.handler(HISTORY_PATH)(makeReq({
    method: 'POST', url: HISTORY_PATH,
    headers: { 'content-type': 'application/json', host: 'example.com', origin: 'http://evil.test' },
    body: { key: 'p/m', failed: false, verdict: 'x', at: null },
  }), cross)
  assert.equal(cross.status, 403)

  const server2 = makeServer()
  const ctx2 = makeCtx({ server: server2 })
  registerFingerprintRoutes(ctx2, makeDeps())
  const missing = makeRes()
  await server2.handler(HISTORY_PATH)(makeReq({
    method: 'POST', url: HISTORY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { summaries: [{ key: 'p/m', failed: false, verdict: 'x', at: null }] },
  }), missing)
  assert.equal(missing.status, 501)
})

// 通知配置存储桩:patchNotify 合并保存,镜像宿主 notify 表的读写面
function makeNotifyHistory(initial = {}, { failPatch = false } = {}) {
  let config = { webhookUrl: '', imTargets: [], ...initial }
  return {
    snapshot: () => ({}),
    notify: () => config,
    async patchNotify(patch) {
      if (failPatch) throw new Error('storage down')
      config = { ...config, ...patch }
      return config
    },
  }
}

test('通知配置路由:GET 不回显 webhook 原文，POST 校验后保存，非法与存储失败各有状态码', async () => {
  const server = makeServer()
  const history = makeNotifyHistory({ webhookUrl: 'https://hook.example/secret' })
  registerFingerprintRoutes(makeCtx({ server, dshIm: {} }), makeDeps({ history }))

  const getRes = makeRes()
  await server.handler(NOTIFY_PATH)(makeReq({ url: NOTIFY_PATH }), getRes)
  assert.equal(getRes.status, 200)
  assert.deepEqual(JSON.parse(getRes.body), {
    notify: { webhookConfigured: true, imTargets: [] }, imAvailable: true,
  })
  assert.doesNotMatch(getRes.body, /hook\.example/)

  const target = { botId: 'wx_aaa', targetId: 'tgt_1' }
  const postRes = makeRes()
  await server.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'application/json' },
    body: { imTargets: [target] },
  }), postRes)
  assert.equal(postRes.status, 200)
  assert.deepEqual(JSON.parse(postRes.body).notify.imTargets, [target])
  assert.deepEqual(history.notify().imTargets, [target])

  const badRes = makeRes()
  await server.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'application/json' },
    body: { webhookUrl: 'https://user:pass@hook.example/x' },
  }), badRes)
  assert.equal(badRes.status, 400)
  assert.equal(history.notify().webhookUrl, 'https://hook.example/secret', '非法补丁不落库')

  const unknownRes = makeRes()
  await server.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'application/json' }, body: { other: 1 },
  }), unknownRes)
  assert.equal(unknownRes.status, 400)

  const jsonRes = makeRes()
  await server.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'text/plain' }, body: {},
  }), jsonRes)
  assert.equal(jsonRes.status, 400)

  const server2 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server2 }), makeDeps({ history: makeNotifyHistory({}, { failPatch: true }) }))
  const failedRes = makeRes()
  await server2.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'application/json' }, body: { imTargets: [] },
  }), failedRes)
  assert.equal(failedRes.status, 503)

  const server3 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server3 }), makeDeps())
  const missingRes = makeRes()
  await server3.handler(NOTIFY_PATH)(makeReq({
    method: 'POST', url: NOTIFY_PATH, headers: { 'content-type': 'application/json' }, body: { imTargets: [] },
  }), missingRes)
  assert.equal(missingRes.status, 503)
})

test('IM 目标目录路由:未装 dsh-im 503、botId 非法 400、目录只返回三字段、错误码映射', async () => {
  const server = makeServer()
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({ history: makeNotifyHistory() }))
  const absent = makeRes()
  await server.handler(IM_TARGETS_PATH)(makeReq({ url: `${IM_TARGETS_PATH}?botId=wx_aaa` }), absent)
  assert.equal(absent.status, 503)

  const listed = []
  const server2 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server2, dshIm: {
    async listTargets(botId) {
      listed.push(botId)
      return [{ targetId: 'owner', name: '我', kind: 'user', route: 'internal', extra: true }]
    },
  } }), makeDeps({ history: makeNotifyHistory() }))
  const bad = makeRes()
  await server2.handler(IM_TARGETS_PATH)(makeReq({ url: `${IM_TARGETS_PATH}?botId=bad/id` }), bad)
  assert.equal(bad.status, 400)
  const ok = makeRes()
  await server2.handler(IM_TARGETS_PATH)(makeReq({ url: `${IM_TARGETS_PATH}?botId=wx_aaa` }), ok)
  assert.equal(ok.status, 200)
  assert.deepEqual(listed, ['wx_aaa'])
  assert.deepEqual(JSON.parse(ok.body), { targets: [{ targetId: 'owner', name: '我', kind: 'user' }] })

  const server3 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server3, dshIm: {
    async listTargets() { throw Object.assign(new Error('unknown'), { code: 'unknown-bot' }) },
  } }), makeDeps({ history: makeNotifyHistory() }))
  const unknown = makeRes()
  await server3.handler(IM_TARGETS_PATH)(makeReq({ url: `${IM_TARGETS_PATH}?botId=wx_aaa` }), unknown)
  assert.equal(unknown.status, 404)
  assert.deepEqual(JSON.parse(unknown.body), { error: 'unknown-bot' })
})

test('测试推送路由:使用已保存地址发测试 payload，失败脱敏，未配置不发起请求', async () => {
  const server = makeServer()
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({
    history: makeNotifyHistory({ webhookUrl: 'https://hook.example/x' }),
  }))
  const original = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 204 }
    }
    const ok = makeRes()
    await server.handler(TEST_WEBHOOK_PATH)(makeReq({
      method: 'POST', url: TEST_WEBHOOK_PATH, headers: { 'content-type': 'application/json' }, body: {},
    }), ok)
    assert.equal(ok.status, 200)
    assert.deepEqual(JSON.parse(ok.body), { ok: true, detail: 'HTTP 204' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://hook.example/x')
    assert.equal(calls[0].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[0].init.body), { text: '模型指纹匹配变更：测试通知', event: 'test' })

    globalThis.fetch = async () => { throw new Error('failed https://user:pass@hook.example/x') }
    const failed = makeRes()
    await server.handler(TEST_WEBHOOK_PATH)(makeReq({
      method: 'POST', url: TEST_WEBHOOK_PATH, headers: { 'content-type': 'application/json' }, body: {},
    }), failed)
    assert.equal(failed.status, 200)
    assert.deepEqual(JSON.parse(failed.body), { ok: false, detail: 'failed https://***@hook.example/x' })

    const server2 = makeServer()
    registerFingerprintRoutes(makeCtx({ server: server2 }), makeDeps({ history: makeNotifyHistory() }))
    const empty = makeRes()
    await server2.handler(TEST_WEBHOOK_PATH)(makeReq({
      method: 'POST', url: TEST_WEBHOOK_PATH, headers: { 'content-type': 'application/json' }, body: {},
    }), empty)
    assert.equal(empty.status, 200)
    assert.deepEqual(JSON.parse(empty.body), { ok: false, detail: '未配置 webhook' })
  } finally {
    globalThis.fetch = original
  }
})

test('测试聊天推送路由:未装 dsh-im 与未选目标均如实返回，逐目标结算结果', async () => {
  const server = makeServer()
  registerFingerprintRoutes(makeCtx({ server }), makeDeps({ history: makeNotifyHistory() }))
  const absent = makeRes()
  await server.handler(TEST_IM_PATH)(makeReq({
    method: 'POST', url: TEST_IM_PATH, headers: { 'content-type': 'application/json' }, body: {},
  }), absent)
  assert.deepEqual(JSON.parse(absent.body), { ok: false, detail: 'dsh-im 未安装' })

  const targets = [{ botId: 'wx_aaa', targetId: 't1' }, { botId: 'wx_aaa', targetId: 't2' }]
  const sent = []
  const server2 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server2, dshIm: {
    async send(botId, targetId, text) {
      sent.push([botId, targetId, text])
      if (targetId === 't2') throw Object.assign(new Error('offline'), { code: 'bot-not-connected' })
    },
  } }), makeDeps({ history: makeNotifyHistory({ imTargets: targets }) }))
  const result = makeRes()
  await server2.handler(TEST_IM_PATH)(makeReq({
    method: 'POST', url: TEST_IM_PATH, headers: { 'content-type': 'application/json' }, body: {},
  }), result)
  assert.equal(result.status, 200)
  assert.deepEqual(JSON.parse(result.body), {
    ok: false,
    results: [
      { botId: 'wx_aaa', targetId: 't1', ok: true, detail: 'sent' },
      { botId: 'wx_aaa', targetId: 't2', ok: false, detail: 'bot-not-connected' },
    ],
  })
  assert.deepEqual(sent, [
    ['wx_aaa', 't1', '模型指纹匹配变更：测试通知'],
    ['wx_aaa', 't2', '模型指纹匹配变更：测试通知'],
  ])

  const server3 = makeServer()
  registerFingerprintRoutes(makeCtx({ server: server3, dshIm: {} }), makeDeps({ history: makeNotifyHistory() }))
  const empty = makeRes()
  await server3.handler(TEST_IM_PATH)(makeReq({
    method: 'POST', url: TEST_IM_PATH, headers: { 'content-type': 'application/json' }, body: {},
  }), empty)
  assert.deepEqual(JSON.parse(empty.body), { ok: false, detail: '未配置投递目标' })
})
