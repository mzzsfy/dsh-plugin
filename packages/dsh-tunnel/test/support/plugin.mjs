// 测试夹具: mock ctx + apply + 工具面入口。宿主面一律用 support/fake-host.mjs 的真实
// http.Server 替身, 不再自建分发语义。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { busStub, resetBusStub } from '../_mocks.common-tools.mjs'

export const DEFAULT_CONNECT_TIMEOUT = 10 * 1000
export const PORT_MAX = 65535

// settings 服务桩: 内存存储 + watch 回调, 测试手动触发模拟设置页写入
export function createSettingsService(initial = {}) {
  const store = { tunnel: { ...initial } }
  const watchers = []
  return {
    store,
    watchers,
    setTunnel(patch) {
      store.tunnel = { ...store.tunnel, ...patch }
      for (const callback of watchers) callback()
    },
    service: {
      get: (ns) => store[ns],
      update: (ns, patch) => { store[ns] = { ...(store[ns] ?? {}), ...patch } },
      register: (ns) => ({ watch: (callback) => watchers.push(callback) }),
    },
  }
}

const tempDataDirs = new Set()
export function tempDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tunnel-test-'))
  tempDataDirs.add(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tempDataDirs) rmSync(dir, { recursive: true, force: true })
})

function createCtx(webServer, options = {}) {
  const toolsService = {
    registered: [],
    register(tool) { this.registered.push(tool); return () => {} },
  }
  const effectDisposers = []
  const runEffect = (fn) => {
    const disposer = fn()
    if (typeof disposer === 'function') effectDisposers.push(disposer)
    return disposer
  }
  // 宿主服务面: connection(信任闸门与 trustedHosts 源)、configEditor(0.1.7+ 写路径)
  const services = { connection: options.connection, configEditor: options.configEditor }
  resetBusStub()
  const ctx = {
    webServer,
    fiber: options.fiber,
    get: (name) => services[name],
    on: () => () => {},
    effect: runEffect,
    inject: (names, callback) => callback({ tools: toolsService, settings: options.settings, effect: runEffect }),
  }
  return { ctx, toolsService, effectDisposers, published: busStub.published }
}

export async function applyPlugin(webServer, options = {}) {
  const { apply } = await import('../../src/index.js')
  const { ctx, toolsService, effectDisposers, published } = createCtx(webServer, options)
  const dataDir = options.dataDir ?? tempDataDir()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let dispose
  const config = { connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT, dataDir }
  for (const key of ['requestLogLimit', 'requestLogFile', 'aiTools', 'idleStopMinutes', 'statusBarPosition']) {
    if (options[key] !== undefined) config[key] = options[key]
  }
  try {
    dispose = apply(ctx, config)
  } finally {
    console.warn = originalWarn
  }
  assert.deepEqual(warnings, [], 'apply 期间不得写宿主控制台')
  const tools = Object.fromEntries(toolsService.registered.map((tool) => [tool.name, tool]))
  // 宿主语义: 停用 = apply disposer + 各 effect 清理(逆序, fiber 回收)
  const disposeAll = () => {
    if (typeof dispose === 'function') dispose()
    for (const disposer of effectDisposers.reverse()) disposer()
  }
  return { webServer, tools, dataDir, dispose: disposeAll, ctx, published }
}

export function toolOf(plugin, name) {
  const tool = plugin.tools[name]
  assert.ok(tool, `工具未注册: ${name}`)
  return tool
}

// 工具参数不允许 undefined: 统一在夹具里剔除未给出的键
const compact = (entries) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))
export const open = (plugin, { name, targetPort, entry, targetHost } = {}) => toolOf(plugin, 'tunnel').execute(compact({
  action: 'open',
  name,
  port: targetPort,
  options: entry === undefined && targetHost === undefined ? undefined : compact({ host: targetHost, entry }),
}))
export const list = (plugin, { probe } = {}) => toolOf(plugin, 'tunnel').execute(compact({
  action: 'list',
  options: probe === undefined ? undefined : { refresh: probe },
}))
export const update = (plugin, { name, patch } = {}) => toolOf(plugin, 'tunnel').execute(compact({
  action: 'update',
  name,
  options: patch === undefined ? undefined : { patch },
}))
export const close = (plugin, name) => toolOf(plugin, 'tunnel').execute(compact({ action: 'close', name }))
export const logs = (plugin, { name, limit, status, minMs, sinceMinutes, detail } = {}) => {
  const params = new URLSearchParams()
  if (status !== undefined && status !== null) params.set('status', status)
  if (minMs !== undefined) params.set('minMs', String(minMs))
  if (sinceMinutes !== undefined) params.set('sinceMinutes', String(sinceMinutes))
  if (detail === true) params.set('detail', '1')
  const query = params.toString()
  return toolOf(plugin, 'tunnel').execute(compact({ action: 'logs', name, limit, query: query === '' ? undefined : query }))
}

export function storeRows(dataDir) {
  try {
    return JSON.parse(readFileSync(join(dataDir, 'tunnels.json'), 'utf8'))
  } catch {
    return []
  }
}

// 事件日志是插件自有告警出口: 逐行 JSONL 取 message 供断言
export function eventsOf(plugin) {
  try {
    return readFileSync(join(plugin.dataDir, 'events.log'), 'utf8')
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).message)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export const tunnelPrefixCount = (webServer) => [...webServer.prefixes.keys()].filter((path) => path.startsWith('/p/')).length
