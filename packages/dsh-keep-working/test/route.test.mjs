// 配置路由接线测试:handler 真实调用守卫,拒绝路径必须回 403/415 而不是抛错
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'

// 路由测试会登记真实待发回执，不能读写外部会话或上次中断的测试记录。
const home = mkdtempSync(join(tmpdir(), 'kw-route-'))
process.env.DSH_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))

function makeRes() {
  const res = { status: null, payload: null, ended: false }
  res.headers = {}
  res.setHeader = (name, value) => {
    res.headers[name] = value
  }
  res.writeHead = (status) => {
    res.status = status
  }
  Object.defineProperty(res, 'statusCode', {
    get: () => res.status,
    set: (value) => {
      res.status = value
    },
  })
  res.end = (text) => {
    res.ended = true
    res.payload = text ? JSON.parse(text) : null
  }
  return res
}

function makeReq({ method = 'POST', body, headers = {} } = {}) {
  return {
    method,
    headers: { host: 'localhost:3080', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body === undefined) return
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
}

async function makeHarness({ settings, value = {} } = {}) {
  const routes = new Map()
  const handlers = new Map()
  const sections = []
  const writes = []
  const systemPromptStub = {
    getSectionOrder: () => 0,
    section: () => {
      sections.push(1)
      return () => {}
    },
  }
  // undefined 用默认桩;null 表示宿主未提供 settings 服务
  const settingsService = settings === undefined ? {
    describe: () => [{ ns: 'keep-working', value, revision: writes.length }],
    async update(namespace, patch, revision) {
      writes.push({ namespace, patch, revision })
      value = { ...value, ...patch }
      return patch
    },
  } : settings
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => {
        sections.push(1)
        return () => {}
      },
    },
    agents: { get: () => undefined, list: () => [] },
    on: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    effect: (factory) => factory(),
    fiber: { state: 2 },
    get: (name) => {
      if (name === 'systemPrompt') return systemPromptStub
      if (name === 'sessionQuery') return { observeSession: async () => undefined }
      return name === 'settings' && settingsService !== null ? settingsService : undefined
    },
    inject: (deps, fn) => {
      const stub = {
        effect: (factory) => factory(),
        on: ctx.on,
        webServer: {
          register: (route) => {
            routes.set(route.path, route.handler)
            return () => routes.delete(route.path)
          },
        },
      }
      fn(stub)
    },
  }
  await apply(ctx, { scanOnBoot: false })
  const handler = routes.get('/api/keep-working/config')
  assert.ok(handler, '配置路由必须注册')
  return { handler, retry: routes.get('/api/keep-working/retry'), writes, handlers, ctx, sections }
}

const PATH = '/api/keep-working/config'

async function post(handler, body) {
  const res = makeRes()
  await handler(makeReq({ body, headers: { 'content-type': 'application/json' } }), res)
  return res
}

test('不继续接口：按实际整数上限下发次数和剩余时间，取消不推进次数', async () => {
  const { retry, ctx, handlers, writes } = await makeHarness({ value: { maxGoalFailures: 6.5 } })
  assert.equal(typeof retry, 'function')
  const session = { id: 'retry-route', header: {} }
  const events = []
  const get = ctx.get
  ctx.get = name => {
    if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
    if (name === 'sessionQuery') return { observeSession: async () => ({ header: session.header, events }) }
    return get(name)
  }
  const read = async sessionId => {
    const res = makeRes()
    await retry({ ...makeReq({ method: 'GET' }), url: `/api/keep-working/retry?sessionId=${sessionId}` }, res)
    assert.equal(res.status, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    return res.payload.retry
  }
  const emit = async (type, data) => {
    const event = { seq: events.length, type, data }
    events.push(event)
    await handlers.get('session/event')(session, event)
  }
  assert.equal(await read(session.id), null)
  for (const turn of [1, 2]) {
    await emit('turn/start', { turn })
    await emit('turn/end', { turn, reason: { kind: 'error', error: { code: 'AUTH', message: '不应出现在界面接口' } } })
    assert.equal(await read('other'), null)
    const item = await read(session.id)
    assert.deepEqual(item, { seq: events.length - 1, remainingMs: item.remainingMs, attempt: 1, limit: 7 })
    assert.ok(item.remainingMs >= 0 && item.remainingMs <= 1_000)
    const click = seq => post(retry, { sessionId: session.id, seq })
    if (turn === 2) assert.deepEqual((await click(1)).payload, { ok: true, stopped: false })
    assert.deepEqual((await click(item.seq)).payload, { ok: true, stopped: true })
    assert.equal(await read(session.id), null)
    assert.deepEqual((await click(item.seq)).payload, { ok: true, stopped: false })
  }
  await emit('turn/start', { turn: 3 })
  assert.deepEqual(writes, [])
})

test('不继续接口：复用宿主授权、同源和 JSON 闸门，校验会话与错误序号', async () => {
  const { retry, ctx } = await makeHarness()
  assert.equal(typeof retry, 'function')
  for (const body of [{}, null, [], { sessionId: ' ', seq: 1 }, { sessionId: 'x', seq: -1 },
    { sessionId: 'x', seq: '2' }, { sessionId: 'x', seq: 2.5 }, { sessionId: 'x', seq: 2 ** 54 }]) {
    assert.equal((await post(retry, body)).status, 400)
  }
  const check = async (options, status) => {
    const res = makeRes()
    if (status === 401) res.end = text => assert.equal(text, 'unauthorized')
    await retry(makeReq(options), res)
    assert.equal(res.status, status)
  }
  await check({ method: 'GET' }, 400)
  await check({ method: 'OPTIONS' }, 405)
  await check({ headers: { origin: 'http://evil.example' } }, 403)
  await check({ headers: { 'content-type': 'text/plain' } }, 400)
  ctx.bail = () => ({ kind: 'deny', status: 401 })
  await check({ method: 'GET' }, 401)
  await check({ method: 'POST' }, 401)
})

test('设置接口：下发报错重试间隔，不作为设置项保存', async () => {
  const { handler, writes } = await makeHarness()
  const get = makeRes()
  await handler(makeReq({ method: 'GET' }), get)
  assert.deepEqual(get.payload.retryDelaysMs, [1000, 4000, 16000, 64000, 180000])
  assert.equal(get.payload.defaults.maxGoalFailures, 4)
  assert.ok(!Object.hasOwn(get.payload.defaults, 'retryDelaysMs'))
  await post(handler, { retryDelaysMs: [9999], maxGoalFailures: 3 })
  assert.deepEqual(writes.map(({ patch }) => patch), [{ maxGoalFailures: 3 }])
})

test('目标开关不一致时 GET 与无关保存如实回读,不允许直接改 resumeGoals', async () => {
  const { handler, writes } = await makeHarness({ value: { resumeGoals: false, resumePausedGoals: true } })
  const get = makeRes()
  await handler(makeReq({ method: 'GET' }), get)
  const saved = await post(handler, { scanLimit: 1, freshMs: 0, resumeGoals: true, backoffFactor: 7, unknown: 0 })
  assert.deepEqual(writes.map(({ patch }) => patch), [{ scanLimit: 1, freshMs: 0 }])
  for (const { status, payload } of [get, saved]) {
    assert.equal(status, 200)
    assert.equal(Object.keys(payload.value).length, 27)
    assert.equal(payload.value.resumeGoals, false)
    assert.equal(payload.value.resumePausedGoals, true)
  }
  assert.equal(Object.keys(get.payload.defaults).length, 19)
  assert.equal(Object.hasOwn(get.payload.defaults, 'resumeGoals'), false)
})

test('显式编辑目标开关时只写一次,两个目标键同步且不能被直传值覆盖', async () => {
  const { handler, writes } = await makeHarness()
  for (const [revision, enabled] of [false, true].entries()) {
    const res = await post(handler, { resumePausedGoals: enabled, resumeGoals: !enabled })
    const patch = { resumePausedGoals: enabled, resumeGoals: enabled }
    assert.equal(res.status, 200)
    assert.deepEqual(writes[revision], { namespace: 'keep-working', patch, revision })
    assert.equal(res.payload.value.resumeGoals, enabled)
    assert.equal(res.payload.value.resumePausedGoals, enabled)
  }
  assert.equal(writes.length, 2)
})

test('只有未知字段或非面板字段不调用设置更新', async () => {
  const { handler, writes } = await makeHarness()
  const res = await post(handler, { resumeGoals: false, retryableErrorPatterns: 42, unknown: null })
  assert.equal(res.status, 200)
  assert.equal(res.payload.value.resumeGoals, true)
  assert.equal(writes.length, 0)
})

test('面板非法输入整批拒绝,合法字段也不写入', async () => {
  const { handler, writes } = await makeHarness()
  const invalid = [
    { resumePausedGoals: 'false' }, { scanOnBoot: 0 }, { closureText: null }, { restartText: [] },
    { graceMs: 300_001 }, { cooldownMs: 3_600_001 }, { freshMs: 604_800_001 },
    { graceMs: -0.1 }, { cooldownMs: '10' }, { freshMs: null },
  ]
  for (const key of ['maxConsecutive', 'maxGoalFailures', 'scanLimit']) {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2']) invalid.push({ [key]: value })
  }
  for (const patch of invalid) {
    const res = await post(handler, { paused: true, ...patch })
    assert.equal(res.status, 400, JSON.stringify(patch))
    assert.equal(res.payload.ok, false)
  }
  assert.equal((await post(handler, '{"freshMs":1e999}')).status, 400)
  assert.equal(writes.length, 0)
})

test('面板允许计数边界、零和小数时长,空白模板回读默认值', async () => {
  const { handler } = await makeHarness()
  for (const patch of [
    { maxConsecutive: 1, maxGoalFailures: 1, scanLimit: Number.MAX_SAFE_INTEGER },
    { graceMs: 0, cooldownMs: 0, freshMs: 0 },
    { graceMs: 0.25, cooldownMs: 2.5, freshMs: 3.75 },
    { graceMs: 300_000, cooldownMs: 3_600_000, freshMs: 604_800_000 },
  ]) {
    const res = await post(handler, { ...patch, restartText: '  ' })
    assert.equal(res.status, 200)
    for (const [key, value] of Object.entries(patch)) assert.equal(res.payload.value[key], value)
    assert.equal(res.payload.value.restartText, '[keepWork] 继续,dsh已重启')
  }
})

test('接线:同源 JSON 写入生效', async () => {
  const { handler, writes } = await makeHarness()
  const res = makeRes()
  await handler(makeReq({ body: { maxConsecutive: 5 }, headers: { origin: 'http://localhost:3080', 'content-type': 'application/json' } }), res)
  assert.equal(res.status, 200)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].patch.maxConsecutive, 5)
})

test('接线:结案强制开关可经面板关闭', async () => {
  const { handler, writes } = await makeHarness()
  const res = makeRes()
  await handler(
    makeReq({ body: { enforceClosure: false }, headers: { origin: 'http://localhost:3080', 'content-type': 'application/json' } }),
    res,
  )
  assert.equal(res.status, 200)
  assert.equal(writes[0].patch.enforceClosure, false)
})

test('接线:结案强制关闭时提示词段落照常注册,GET 回读为 false', async () => {
  const settings = {
    describe: () => [{ ns: 'keep-working', value: { enforceClosure: false }, revision: 1 }],
  }
  const { handler, sections } = await makeHarness({ settings })
  assert.equal(sections.length, 1, '提示词段落不随开关变化')
  const res = makeRes()
  await handler(makeReq({ method: 'GET' }), res)
  assert.equal(res.payload.value.enforceClosure, false)
})

test('接线:跨源 Origin 回 403 且不写设置', async () => {
  const { handler, writes } = await makeHarness()
  const res = makeRes()
  await handler(makeReq({ body: { maxConsecutive: 5 }, headers: { origin: 'http://evil.example', 'content-type': 'application/json' } }), res)
  assert.equal(res.status, 403)
  assert.match(res.payload.error, /跨源/)
  assert.equal(writes.length, 0)
})

test('接线:非 JSON 体回 400 且不写设置', async () => {
  const { handler, writes } = await makeHarness()
  const res = makeRes()
  await handler(
    makeReq({ body: { maxConsecutive: 5 }, headers: { origin: 'http://localhost:3080', 'content-type': 'text/plain' } }),
    res,
  )
  assert.equal(res.status, 400)
  assert.match(res.payload.error, /application\/json/)
  assert.equal(writes.length, 0)
})

test('接线:无 Origin 的本地调用放行', async () => {
  const { handler, writes } = await makeHarness()
  const res = makeRes()
  await handler(makeReq({ body: { maxConsecutive: 7 }, headers: { 'content-type': 'application/json' } }), res)
  assert.equal(res.status, 200)
  assert.equal(writes[0].patch.maxConsecutive, 7)
})

test('接线:GET 回读走默认值,非 POST 方法 405', async () => {
  const { handler } = await makeHarness()
  const get = makeRes()
  await handler(makeReq({ method: 'GET' }), get)
  assert.equal(get.status, 200)
  assert.equal(typeof get.payload.value.graceMs, 'number')
  assert.equal(get.payload.value.enforceClosure, true)
  const put = makeRes()
  await handler(makeReq({ method: 'PUT', headers: { 'content-type': 'application/json' } }), put)
  assert.equal(put.status, 405)
})

test('接线:设置服务缺失回 503', async () => {
  const { handler } = await makeHarness({ settings: null })
  const res = makeRes()
  await handler(makeReq({ body: { maxConsecutive: 2 }, headers: { 'content-type': 'application/json' } }), res)
  assert.equal(res.status, 503)
})

test('路由 path 常量与文档一致', () => {
  assert.equal(PATH, '/api/keep-working/config')
})
test('接线:非对象请求体回 400 且不写设置', async () => {
  const { handler, writes } = await makeHarness()
  for (const body of ['null', '[1,2]', '"text"', '42']) {
    const res = makeRes()
    await handler(
      makeReq({ body, headers: { origin: 'http://localhost:3080', 'content-type': 'application/json' } }),
      res,
    )
    assert.equal(res.status, 400, body)
    assert.equal(res.payload.ok, false)
  }
  assert.equal(writes.length, 0)
})

test('接线:设置修订冲突回 409 并带原因', async () => {
  const conflict = Object.assign(new Error('设置已被其他窗口修改'), { code: 'SETTINGS_CONFLICT' })
  const { handler } = await makeHarness({
    settings: {
      async update() {
        throw conflict
      },
    },
  })
  const res = makeRes()
  await handler(
    makeReq({ body: { maxConsecutive: 5 }, headers: { origin: 'http://localhost:3080', 'content-type': 'application/json' } }),
    res,
  )
  assert.equal(res.status, 409)
  assert.equal(res.payload.ok, false)
  assert.match(res.payload.error, /其他窗口/)
})

test('真实 socket:70KB 请求体回 413 且不写设置', async () => {
  const { handler, writes } = await makeHarness()
  const server = createServer((req, res) => handler(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}${PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: 'x'.repeat(70 * 1024),
    })
    assert.equal(response.status, 413)
    const payload = await response.json()
    assert.equal(payload.ok, false)
    assert.match(payload.error, /过大/)
    assert.equal(writes.length, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('两类热更事件合批,引擎和扫描每批只读一次设置并解箱一次', async () => {
  let reads = 0
  let unboxes = 0
  const settings = { describe() {
    reads++
    return [{ ns: 'keep-working', value: { paused: { get: () => ++unboxes > 1 } } }]
  } }
  const { handlers } = await makeHarness({ settings })
  assert.equal(reads, 1)
  handlers.get('settings/document-updated')('keep-working')
  handlers.get('loader/volatile-update')()
  await Promise.resolve()
  assert.equal(reads, 2)
  assert.equal(unboxes, 2)
})

test('接线:loader/volatile-update 不重新注册提示词段', async () => {
  const h = await makeHarness()
  const listener = h.handlers.get('loader/volatile-update')
  assert.equal(typeof listener, 'function', '必须订阅宿主 volatile 更新')
  const before = h.sections.length
  listener()
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(h.sections.length, before, '设置更新不应重新注册提示词段')
})

test('接线:卸载后微任务不再重建', async () => {
  const h = await makeHarness()
  const listener = h.handlers.get('loader/volatile-update')
  h.ctx.fiber.state = 4
  const before = h.sections.length
  listener()
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(h.sections.length, before, '已卸载的插件不得再重建')
})
