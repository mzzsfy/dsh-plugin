// 统一入口工具 BDD: 单工具 tunnel, 顶层 action/name/port/options, 动作专属选项收进 options;
// 非法 action 由宿主参数校验拒绝, 输出经 render 序列化为 JSON 文本。
// 规格: docs/设计-隧道工具入口.md。
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'

import { FakeHost, startTarget } from './support/fake-host.mjs'
import { applyPlugin, toolOf } from './support/plugin.mjs'

// 插件首次加载时会缓存 promisify(execFile)，在动态加载前替换，禁止读取本机监听表。
const unavailable = mock.fn((_file, _args, _options, done) => done(new Error('fixture: unavailable')))
mock.module('node:child_process', { namedExports: { execFile: unavailable } })

const cleanup = []
test.after(async () => {
  for (const dispose of cleanup.reverse()) await dispose()
})

async function scenario() {
  const host = new FakeHost()
  await host.listen()
  host.installFallback('host-fallback')
  const plugin = await applyPlugin(host, {})
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  return { host, plugin }
}

const call = (plugin, args) => toolOf(plugin, 'tunnel').execute(args)

test('Given apply When 看工具表 Then 只有一个 tunnel 工具, 顶层固定六个参数', async () => {
  const { plugin } = await scenario()
  assert.deepEqual(Object.keys(plugin.tools), ['tunnel'])
  const tool = toolOf(plugin, 'tunnel')
  assert.equal(tool.name, 'tunnel')
  assert.deepEqual(tool.parameters.properties.action.enum, ['open', 'list', 'ports', 'probe', 'update', 'close', 'logs'])
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(Object.keys(tool.parameters.properties), ['action', 'name', 'port', 'limit', 'query', 'options'])
  assert.deepEqual(Object.keys(tool.parameters.properties.options.properties), ['host', 'patch', 'entry', 'fullDomain', 'refresh'])
  assert.equal(tool.parameters.properties.options.required, undefined, 'options 全部可选')
})

test('Given 未知或缺失 action When 调用 Then 宿主参数校验拒绝且不改隧道表', async () => {
  const { plugin } = await scenario()
  const invalid = (error) => error.code === 'INVALID_ARGS'
  await assert.rejects(() => call(plugin, {}), invalid)
  await assert.rejects(() => call(plugin, { action: 'drop' }), invalid)
  assert.deepEqual((await call(plugin, { action: 'list' })).tunnels, [])
})

test('Given open/list/close When 依次调用 Then 同一张隧道表读写', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { plugin } = await scenario()
  const opened = await call(plugin, { action: 'open', name: 'app', port: target.port, options: { entry: 'path' } })
  assert.equal(opened.ok, true)
  assert.equal(opened.path, '/p/app')
  const listed = await call(plugin, { action: 'list' })
  assert.deepEqual(listed.tunnels.map((row) => row.name), ['app'])
  assert.equal(listed.tunnels[0].targetPort, target.port)
  const closed = await call(plugin, { action: 'close', name: 'app' })
  assert.deepEqual(closed, { ok: true, removed: true })
  assert.deepEqual((await call(plugin, { action: 'list' })).tunnels, [])
})

test('Given open 缺 port When 调用 Then 服务层报可读错误而不是开空隧道', async () => {
  const { plugin } = await scenario()
  const outcome = await call(plugin, { action: 'open', name: 'app' })
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /targetPort|port/i)
  assert.deepEqual((await call(plugin, { action: 'list' })).tunnels, [])
})

test('Given open 带 options.fullDomain When 调用 Then 创建完整域名子域名隧道', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { plugin } = await scenario()
  const opened = await call(plugin, {
    action: 'open',
    name: 'https://app.example.com',
    port: target.port,
    options: { entry: 'subdomain', fullDomain: true },
  })
  assert.equal(opened.ok, true)
  assert.equal(opened.fullDomain, true)
  assert.equal(opened.host, 'app.example.com')
  assert.equal(opened.address, 'https://app.example.com')
  assert.equal(opened.url, 'https://app.example.com')
  const listed = await call(plugin, { action: 'list' })
  assert.equal(listed.tunnels[0].name, 'app.example.com')
  assert.equal(listed.tunnels[0].fullDomain, true)
  assert.equal(listed.tunnels[0].address, 'https://app.example.com')
  assert.equal(listed.tunnels[0].access, 'https://app.example.com')
})

test('Given update patch 带 fullDomain When 调用 Then 切换完整域名模式', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { plugin } = await scenario()
  await call(plugin, { action: 'open', name: 'app', port: target.port, options: { entry: 'subdomain' } })
  const updated = await call(plugin, {
    action: 'update',
    name: 'app',
    options: { patch: { name: 'https://app.example.com', fullDomain: true } },
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.name, 'app.example.com')
  assert.equal(updated.fullDomain, true)
  assert.equal(updated.address, 'https://app.example.com')
  assert.equal(updated.access, 'https://app.example.com')
})

test('Given logs When 无请求 Then 返回空摘要与容量', async () => {
  const { plugin } = await scenario()
  const outcome = await call(plugin, { action: 'logs' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.limit, 500)
  assert.deepEqual(outcome.items, [])
  assert.equal(outcome.summary.total, 0)
})

test('Given options 内混入未知键 When 调用 Then 忽略而不报错', async () => {
  const { plugin } = await scenario()
  const outcome = await call(plugin, { action: 'logs', options: { refresh: true, unknown: true } })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.limit, 500)
})

test('Given logs 带 query When 合法 Then 过滤生效, 非法字段与档位报可读错误', async () => {
  const { plugin } = await scenario()
  const outcome = await call(plugin, { action: 'logs', limit: 5, query: 'status=errors&minMs=200&detail=1' })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.items, [])
  await assert.rejects(() => call(plugin, { action: 'logs', query: 'bogus=1' }), /query 不支持字段: bogus/)
  await assert.rejects(() => call(plugin, { action: 'logs', query: 'status=loud' }), /status 须为/)
})

test('Given ports When 当前平台不支持 Then 返回 supported=false 且空列表', async () => {
  const { plugin } = await scenario()
  const outcome = await call(plugin, { action: 'ports' })
  assert.ok(unavailable.mock.callCount() > 0)
  assert.equal(outcome.supported, false)
  assert.deepEqual(outcome.items, [])
  assert.equal(outcome.truncated, false)
  assert.equal(typeof outcome.reason, 'string')
})

test('Given 工具输出 When render Then 为单个 JSON 文本块', async () => {
  const { plugin } = await scenario()
  const tool = toolOf(plugin, 'tunnel')
  const blocks = tool.output.render({ action: 'list' }, { ok: true, tunnels: [] })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.deepEqual(JSON.parse(blocks[0].text), { ok: true, tunnels: [] })
})
