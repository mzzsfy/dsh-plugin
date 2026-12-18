// 宿主 0.3.x 可见面适配回归:0.3.0 起 tools 服务移除了 definitions()/view(),
// 提供 visible(scope) (Map) 与 getAll(scope) (声明数组), 模型步内 exec.toolStep
// .declarations 取代旧 toolSet。本用例构造 0.3 形态假宿主(无 definitions/view),
// 断言主行 apply 不干净禁用: 收敛打标 + tool_search 注册 + 检索按可见面工作。
import test from 'node:test'
import assert from 'node:assert/strict'
import { TOOL_SEARCH_NAME } from '../src/fallback.mjs'
import { apply } from '../src/index.js'

const dataOf = (defs) => new Map(Object.entries(defs).map(([name, definition]) => [name, { definition }]))

function harness(initialLayers, initialConfig = {}) {
  const globalData = dataOf(initialLayers.global ?? {})
  const scoped = new Map()
  for (const [key, defs] of Object.entries(initialLayers.scoped ?? {})) {
    scoped.set(key, { tools: { data: dataOf(defs) } })
  }
  const registered = new Map()
  // 0.3.x 形态:没有 definitions/view,只有 visible(scope) -> Map 与 getAll(scope)。
  const visibleMap = (scope) => {
    const map = new Map()
    for (const [name, entry] of globalData) map.set(name, entry.definition)
    for (const [name, definition] of registered) map.set(name, definition)
    if (scope !== undefined) {
      const layer = scoped.get(scope)
      if (layer) for (const [name, entry] of layer.tools.data) map.set(name, entry.definition)
    }
    return map
  }
  const tools = {
    layers: { global: { tools: { data: globalData } }, scoped },
    visible: (scope) => visibleMap(scope),
    getAll: (scope) => {
      if (initialConfig.getAllThrows === true) {
        const error = new Error('getAll failed')
        error.name = initialConfig.getAllErrorName ?? 'ToolRegistryUnavailableError'
        throw error
      }
      return [...visibleMap(scope).values()]
    },
    register: (definition) => {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  }
  const current = {
    allowlist: initialConfig.allowlist ?? ['read'],
    enabled: initialConfig.enabled ?? true,
    collapse: initialConfig.collapse ?? true,
  }
  const config = {
    allowlist: { get: () => [...current.allowlist] },
    enabled: { get: () => current.enabled },
    collapse: { get: () => current.collapse },
  }
  const listeners = new Map()
  const effects = []
  const logs = { info: [], warn: [] }
  const llm = initialConfig.llm
  const ctx = {
    get: (name) => (name === 'tools' ? tools : undefined),
    inject: (targets, fn) => {
      const services = {
        on: (event, handler) => {
          if (!listeners.has(event)) listeners.set(event, [])
          listeners.get(event).push(handler)
        },
      }
      if (targets.includes('settings')) services.settings = { configure() {} }
      if (targets.includes('llm')) services.llm = llm
      fn(services)
    },
    on: (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
    },
    effect: (factory) => {
      const dispose = factory()
      effects.push(() => { dispose?.() })
      return dispose
    },
    logger: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
    },
  }
  return {
    tools,
    current,
    logs,
    registered,
    definitionOf: (layerKey, name) => ((layerKey === 'global' ? globalData : scoped.get(layerKey).tools.data).get(name))?.definition,
    emit: (event) => {
      for (const handler of listeners.get(event) ?? []) handler()
    },
    dispose: () => {
      for (const factory of effects) factory()?.()
    },
    applyRow: () => apply(ctx, config),
  }
}

test('0.3 可见面:apply 不干净禁用,白名单外打标、白名单内清标', { skip: false }, () => {
  const h = harness({
    global: { read: { name: 'read' }, web_fetch: { name: 'web_fetch' } },
    scoped: { 'agent#1': { shell: { name: 'shell' } } },
  }, { allowlist: ['read'] })
  h.applyRow()
  assert.equal('deferLoading' in h.definitionOf('global', 'read'), false)
  assert.equal(h.definitionOf('global', 'web_fetch').deferLoading, true)
  assert.equal(h.definitionOf('agent#1', 'shell').deferLoading, true)
  assert.equal(h.registered.has(TOOL_SEARCH_NAME), true, 'tool_search 应注册')
  // 不应走到干净禁用(否则无 tools/change 监听、无折叠装饰器)
  assert.equal(h.logs.warn.some((line) => line.includes('干净禁用')), false)
})

test('0.3 可见面:tool_search 模型步内取 exec.toolStep.declarations,无 toolStep 退回 getAll 声明面', async () => {
  const h = harness({
    global: {
      read: { name: 'read', description: '读文件', parameters: {} },
      web_fetch: { name: 'web_fetch', description: '抓网页', parameters: {} },
    },
  }, { allowlist: ['read'] })
  h.applyRow()
  const searchTool = h.registered.get(TOOL_SEARCH_NAME)
  assert.ok(searchTool, 'tool_search 已注册')
  // 模型步内:只声明了 web_fetch,检索面只应看到 web_fetch
  const stepResult = await searchTool.execute({ pattern: 'web' }, {
    agent: 'agent#1',
    toolStep: { declarations: [{ name: 'web_fetch', description: '抓网页', parameters: {} }] },
  })
  assert.equal(stepResult.count, 1)
  assert.ok(stepResult.text.includes('web_fetch'))
  // 无 toolStep:退回 getAll(声明面) 的注册视图
  const plainResult = await searchTool.execute({ pattern: 'read' }, { agent: 'agent#1' })
  assert.equal(plainResult.count, 1)
  assert.ok(plainResult.text.includes('read'))
})

test('0.3 可见面:无 root 装配 getAll 抛出时退回 visible', async () => {
  const h = harness({
    global: { read: { name: 'read', description: '读文件', parameters: {} } },
    scoped: { 'agent#1': { shell: { name: 'shell', description: '执行命令', parameters: {} } } },
  }, { allowlist: ['read'], getAllThrows: true })
  h.applyRow()
  const searchTool = h.registered.get(TOOL_SEARCH_NAME)
  const result = await searchTool.execute({ pattern: 'shell' }, { agent: 'agent#1' })
  assert.equal(result.count, 1)
  assert.ok(result.text.includes('shell'))
})

test('0.3 可见面:getAll 非 ToolRegistryUnavailableError 外抛,不静默兜底', async () => {
  const h = harness({
    global: { read: { name: 'read', description: '读文件', parameters: {} } },
  }, { allowlist: ['read'], getAllThrows: true, getAllErrorName: 'ToolCompositionError' })
  h.applyRow()
  const searchTool = h.registered.get(TOOL_SEARCH_NAME)
  await assert.rejects(
    searchTool.execute({ pattern: 'read' }, { agent: 'agent#1' }),
    /ToolCompositionError/,
  )
})

test('0.3 可见面:无 agent 且无 toolStep 检索全局视图', async () => {
  const h = harness({
    global: { read: { name: 'read', description: '读文件', parameters: {} } },
  }, { allowlist: ['read'] })
  h.applyRow()
  const searchTool = h.registered.get(TOOL_SEARCH_NAME)
  const result = await searchTool.execute({ pattern: 'read' }, undefined)
  assert.equal(result.count, 1)
  assert.ok(result.text.includes('read'))
})
