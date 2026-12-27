// 「允许 ai 使用」开关注册面 BDD: 开关决定 tunnel 统一入口工具是否向 ai 注册,
// 关闭即注销(干净禁用), GUI/REST 同表不受影响。覆盖双形态读写:
// legacy 设置节(watch 回写)与 0.1.7+ volatile ref(loader 原地热更 + loader/volatile-update)。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { busStub, resetBusStub } from './_mocks.common-tools.mjs'
import { FakeHost } from './support/fake-host.mjs'

const TOOL_NAMES = ['tunnel']

// 工具注册面桩: 只关心「谁被注册/何时被注销」
function createToolsService() {
  const registered = new Map()
  const names = () => [...registered.keys()]
  return {
    names,
    register(tool) {
      registered.set(tool.name, tool)
      return () => registered.delete(tool.name)
    },
  }
}

function createCtx({ tools, settings, configEditor, fiber } = {}) {
  const events = new Map()
  const effectDisposers = []
  const injectCalls = []
  const runEffect = (fn) => {
    const disposer = fn()
    if (typeof disposer === 'function') effectDisposers.push(disposer)
    return disposer
  }
  // 总线 publish 桩:桥接到最近 createCtx 的 published 供断言
  resetBusStub()
  const published = busStub.published
  const ctx = {
    webServer: undefined,
    fiber,
    get: (name) => (name === 'configEditor' ? configEditor : undefined),
    on: (event, handler) => {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(handler)
      return () => { events.set(event, events.get(event).filter((cb) => cb !== handler)) }
    },
    effect: runEffect,
    inject(names, cb) {
      const result = cb({ tools, settings, effect: runEffect })
      injectCalls.push({ names, cb, cleanup: typeof result === 'function' ? result : undefined })
    },
  }
  return { ctx, events, effectDisposers, published, injectCalls }
}

// legacy mock settings: 与 tunnel.test.mjs 同款语义(内存存储 + watch 登记 + 手动触发)
function createSettingsService(initial = {}) {
  const store = { tunnel: { ...initial } }
  const watchers = []
  return {
    store,
    service: {
      get: (ns) => store[ns],
      update: (ns, patch) => { store[ns] = { ...(store[ns] ?? {}), ...patch } },
      register: (ns) => ({ watch: (cb) => watchers.push(cb) }),
    },
    setTunnel(patch) { store.tunnel = { ...store.tunnel, ...patch }; for (const cb of watchers) cb() },
  }
}

function volatileRef(value) {
  return { get: () => (typeof value === 'function' ? value() : value) }
}

const tempDataDirs = new Set()
const defaultDataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tunnel-ai-'))
  tempDataDirs.add(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tempDataDirs) rmSync(dir, { recursive: true, force: true })
})

async function applyPlugin(config = {}, services = {}) {
  const { apply } = await import('../src/index.js')
  const tools = services.tools ?? createToolsService()
  const webServer = new FakeHost()
  await webServer.listen()
  webServer.installFallback('host-fallback')
  const { ctx, events, effectDisposers, injectCalls } = createCtx({ ...services, tools })
  ctx.webServer = webServer
  const full = { connectTimeoutMs: 10 * 1000, dataDir: defaultDataDir(), ...config }
  const dispose = apply(ctx, full)
  const disposeAll = () => {
    dispose()
    for (const disposer of effectDisposers.reverse()) disposer()
    return webServer.dispose()
  }
  return { webServer, tools, events, injectCalls, dispose: disposeAll }
}

async function callApi(webServer, method, path, body) {
  const route = webServer.prefixes.get('/api/tunnel')
  assert.ok(route, 'REST 前缀路由未注册')
  const req = new EventEmitter()
  req.method = method
  req.url = '/api/tunnel' + path
  req.headers = { host: 'localhost:3080', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }
  const res = { status: null, payload: null, finishListeners: [] }
  res.writeHead = (status) => { res.status = status }
  res.on = (event, listener) => { if (event === 'finish') res.finishListeners.push(listener) }
  res.end = (text) => {
    try { res.payload = JSON.parse(text) } catch { res.payload = null }
    for (const listener of res.finishListeners) listener()
  }
  const done = route.handler(req, res)
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  await done
  return res
}

const openTunnel = (webServer) => callApi(webServer, 'POST', '/tunnels', { name: 'app', targetPort: 80 })

test('默认注册五件工具, status 暴露 aiTools 开', async () => {
  const { webServer, tools, dispose } = await applyPlugin()
  try {
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
    const status = await callApi(webServer, 'GET', '/status')
    assert.equal(status.payload.ui.aiTools, true)
  } finally { dispose() }
})

test('config.aiTools=false 不注册工具, 看板 REST 增删照常', async () => {
  const { webServer, tools, dispose } = await applyPlugin({ aiTools: false })
  try {
    assert.deepEqual(tools.names(), [])
    const opened = await openTunnel(webServer)
    assert.equal(opened.payload.ok, true)
    const listed = await callApi(webServer, 'GET', '/tunnels')
    assert.deepEqual(listed.payload.items.map((row) => row.name), ['app'])
    const status = await callApi(webServer, 'GET', '/status')
    assert.equal(status.payload.ui.aiTools, false)
  } finally { dispose() }
})

test('legacy 设置节运行时翻转: 关闭注销, 重开恢复', async () => {
  const settings = createSettingsService()
  const { tools, dispose } = await applyPlugin({}, { settings: settings.service })
  try {
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
    settings.setTunnel({ aiTools: false })
    assert.deepEqual(tools.names(), [])
    settings.setTunnel({ aiTools: true })
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
  } finally { dispose() }
})

test('legacy 设置节初值 false: 激活后保持注销', async () => {
  const settings = createSettingsService({ aiTools: false })
  const { tools, dispose } = await applyPlugin({}, { settings: settings.service })
  try {
    assert.deepEqual(tools.names(), [])
  } finally { dispose() }
})

test('0.1.7 形态: volatile ref 初值生效, volatile-update 驱动翻转', async () => {
  let aiValue = false
  const { tools, events, dispose } = await applyPlugin({
    aiTools: volatileRef(() => aiValue),
    connectTimeoutMs: volatileRef(5 * 1000),
  })
  try {
    assert.deepEqual(tools.names(), [])
    aiValue = true
    for (const handler of events.get('loader/volatile-update') ?? []) handler()
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
    aiValue = false
    for (const handler of events.get('loader/volatile-update') ?? []) handler()
    assert.deepEqual(tools.names(), [])
  } finally { dispose() }
})

test('REST ui-settings 翻转 aiTools: 工具注销且回写 ui(legacy 通道)', async () => {
  const settings = createSettingsService()
  const { webServer, tools, dispose } = await applyPlugin({}, { settings: settings.service })
  try {
    const flipped = await callApi(webServer, 'POST', '/ui-settings', { aiTools: false })
    assert.equal(flipped.status, 200)
    assert.equal(flipped.payload.ok, true)
    assert.equal(flipped.payload.ui.aiTools, false)
    assert.deepEqual(settings.store.tunnel.aiTools, false)
    assert.deepEqual(tools.names(), [])
    const restored = await callApi(webServer, 'POST', '/ui-settings', { aiTools: true })
    assert.equal(restored.payload.ui.aiTools, true)
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
  } finally { dispose() }
})

test('0.1.7 写路径: aiTools 经 configEditor 落 profile 条目, ref 写穿后注册面跟随', async () => {
  // mock loader updateVolatile 语义: edit 落条目 → volatile ref 原地换值 → 偏好重读生效
  const entry = { aiTools: true }
  const configEditor = {
    edit: async (_entry, change) => { Object.assign(entry, change({ ...entry })) },
  }
  const { webServer, tools, dispose } = await applyPlugin({
    aiTools: volatileRef(() => entry.aiTools),
  }, { configEditor, fiber: { entry: { id: 'row-1' } } })
  try {
    const flipped = await callApi(webServer, 'POST', '/ui-settings', { aiTools: false })
    assert.equal(flipped.payload.ok, true)
    assert.deepEqual(entry, { aiTools: false })
    assert.deepEqual(tools.names(), [])
  } finally { dispose() }
})

test('REST ui-settings 更新 requestLogLimit: 合法值即时生效, 越界 400', async () => {
  const settings = createSettingsService({ requestLogLimit: 500 })
  const { webServer, dispose } = await applyPlugin({}, { settings: settings.service })
  try {
    const bad = await callApi(webServer, 'POST', '/ui-settings', { requestLogLimit: 2001 })
    assert.equal(bad.status, 400)
    assert.match(bad.payload.error, /requestLogLimit/)
    const badFraction = await callApi(webServer, 'POST', '/ui-settings', { requestLogLimit: 1.5 })
    assert.equal(badFraction.status, 400)
    const ok = await callApi(webServer, 'POST', '/ui-settings', { requestLogLimit: 2 })
    assert.equal(ok.payload.ok, true)
    assert.equal(ok.payload.ui.requestLogLimit, 2)
    assert.equal(settings.store.tunnel.requestLogLimit, 2)
    const logs = await callApi(webServer, 'GET', '/logs')
    assert.equal(logs.payload.limit, 2)
  } finally { dispose() }
})

test('ui-settings 校验: 非布尔 400, 空补丁 400', async () => {
  const { webServer, dispose } = await applyPlugin()
  try {
    const bad = await callApi(webServer, 'POST', '/ui-settings', { aiTools: 'yes' })
    assert.equal(bad.status, 400)
    assert.match(bad.payload.error, /aiTools 须为布尔/)
    const empty = await callApi(webServer, 'POST', '/ui-settings', {})
    assert.equal(empty.status, 400)
    assert.match(empty.payload.error, /须为布尔/)
  } finally { dispose() }
})

test('写路径服务缺失降级: updateUi 返回 ok:false', async () => {
  const { webServer, tools, dispose } = await applyPlugin()
  try {
    const res = await callApi(webServer, 'POST', '/ui-settings', { aiTools: false })
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, false)
    assert.match(res.payload.error, /设置服务不可用/)
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort(), '写失败不得翻转注册面')
  } finally { dispose() }
})

// legacy 通道写失败必须回给调用方: 不 await 时 rejection 逃逸成未捕获异常(可终止进程), 写盘失败还被当成功
test('legacy 写失败: Given settings.update 拒绝 Then 400 且注册面不翻转', async () => {
  const settings = createSettingsService()
  settings.service.update = async () => { throw new Error('设置写盘失败') }
  const { webServer, tools, dispose } = await applyPlugin({}, { settings: settings.service })
  try {
    const res = await callApi(webServer, 'POST', '/ui-settings', { aiTools: false })
    assert.equal(res.status, 400)
    assert.match(res.payload.error, /设置写盘失败/)
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort(), '写失败不得翻转注册面')
  } finally { dispose() }
})

test('插件停用回收工具注册', async () => {
  const { tools, dispose } = await applyPlugin()
  assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
  dispose()
  assert.deepEqual(tools.names(), [])
})

// cordis inject 在依赖服务换代时卸载旧子 fiber(调用其返回的清理函数)再重新执行回调
test('tools 服务换代: 新服务重新注册 AI 工具,旧服务不残留', async () => {
  const { tools, injectCalls, dispose } = await applyPlugin()
  const toolsCall = injectCalls.find((call) => call.names.includes('tools'))
  try {
    assert.deepEqual(tools.names().sort(), [...TOOL_NAMES].sort())
    const next = createToolsService()
    toolsCall.cleanup?.()
    const result = toolsCall.cb({ tools: next, settings: undefined, effect: (fn) => fn() })
    toolsCall.cleanup = typeof result === 'function' ? result : undefined
    assert.deepEqual(next.names().sort(), [...TOOL_NAMES].sort(), '新工具服务应重新注册 AI 工具')
    assert.deepEqual(tools.names(), [], '旧工具服务的注册应已清理')
  } finally { dispose() }
})

test('Config volatile 标记面: 偏好字段 live, dataDir 不进 UI', async () => {
  const { Config, SETTINGS_SCHEMA } = await import('../src/index.js')
  assert.equal(Config.dict.aiTools.meta.volatile, true)
  assert.equal(Config.dict.connectTimeoutMs.meta.volatile, true)
  assert.equal(Config.dict.requestLogLimit.meta.volatile, true)
  assert.equal(Config.dict.dataDir.meta.volatile, undefined)
  assert.equal(SETTINGS_SCHEMA.dict.aiTools.meta.default, true)
  assert.equal(SETTINGS_SCHEMA.dict.requestLogLimit.meta.default, 500)
  assert.equal(SETTINGS_SCHEMA.dict.dataDir, undefined, 'legacy 设置节不收环境路径')
})

test('dataDir 默认值跟随 DSH_HOME', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tunnel-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // Config 的默认值在模块求值期读取环境,必须用新实例验证而不是读已缓存模块
    const { Config } = await import(`../src/index.js?dsh-home=${Date.now()}`)
    assert.equal(Config({}).dataDir, join(home, 'dsh-tunnel'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
