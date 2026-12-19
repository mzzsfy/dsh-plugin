// 模型指纹路由测试:宿主闸门复用、写请求同源/JSON 闸门、快照与识别的
// 请求校验和响应形状(识别经注入的 resolveCall 走假 streamSimple)。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerFingerprintRoutes } from '../src/routes.mjs'
import { createModelFingerprint } from '../src/fingerprint.mjs'

const SNAPSHOT_PATH = '/api/dsh-llm-pi-gateway/fingerprint'
const IDENTIFY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/identify'
const REFRESH_PATH = '/api/dsh-llm-pi-gateway/fingerprint/refresh'
const HISTORY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/history'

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

function makeCtx({ connection, server } = {}) {
  return {
    get: (name) => (name === 'webServer' ? server : name === 'connection' ? connection : undefined),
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
  const dispose = registerFingerprintRoutes(ctx, makeDeps())
  assert.equal(typeof dispose, 'function')

  const res = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(body.providers[0].provider, 'echo-openai')
  assert.deepEqual(body.routes, [])
})

test('宿主闸门拒绝:401/403 原样结束,不进入业务面', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => 401 } })
  registerFingerprintRoutes(ctx, makeDeps())
  const res = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.status, 401)
  assert.equal(res.body, 'unauthorized')
})

test('宿主闸门抛错:按 403 拒绝而非放行', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => { throw new Error('boom') } } })
  registerFingerprintRoutes(ctx, makeDeps())
  const res = makeRes()
  await server.handler(SNAPSHOT_PATH)(makeReq({ url: SNAPSHOT_PATH }), res)
  assert.equal(res.status, 403)
})

test('未注册的路径与方法返回 404', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
  const dispose = registerFingerprintRoutes(ctx, makeDeps())
  dispose()
  assert.deepEqual(server.disposed.sort(), [SNAPSHOT_PATH, IDENTIFY_PATH, REFRESH_PATH, HISTORY_PATH].sort())
})

test('识别路由:注入 identify 时校验 provider/model 并透传结果', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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

test('识别路由:拒绝批次请求，不发起计费调用', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  assert.equal(result.ttftMs, 100)
  assert.equal(result.speed, 40)
})

test('识别路由:SSE 透传思考等级自动重试事件', async () => {
  const server = makeServer()
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
  registerFingerprintRoutes(ctx, makeDeps({ identify: async () => ({}) }))
  const bad = makeRes()
  await server.handler(IDENTIFY_PATH)(makeReq({
    method: 'POST', url: IDENTIFY_PATH,
    headers: { 'content-type': 'application/json' }, body: { provider: 'echo-openai' },
  }), bad)
  assert.equal(bad.status, 400)

  const server2 = makeServer()
  const ctx2 = makeCtx({ server: server2, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx = makeCtx({ server, connection: { requestRejection: () => undefined } })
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
  const ctx2 = makeCtx({ server: server2, connection: { requestRejection: () => undefined } })
  registerFingerprintRoutes(ctx2, makeDeps())
  const missing = makeRes()
  await server2.handler(HISTORY_PATH)(makeReq({
    method: 'POST', url: HISTORY_PATH,
    headers: { 'content-type': 'application/json' },
    body: { summaries: [{ key: 'p/m', failed: false, verdict: 'x', at: null }] },
  }), missing)
  assert.equal(missing.status, 501)
})
