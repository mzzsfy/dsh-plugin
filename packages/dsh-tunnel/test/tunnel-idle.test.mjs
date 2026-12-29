// 空闲自动停用的端到端行为: 真实宿主替身 + 虚拟时钟(只虚拟 Date/setInterval, 网络仍走真实 socket)。
// 覆盖默认开启/在途请求/关闭开关/手动恢复/非法阈值/WS 回收/重启计时起点。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { mock } from 'node:test'
import { mkdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'

import { FakeHost, FUNCTION_FALLBACK, startTarget } from './support/fake-host.mjs'
import { applyPlugin, close, createSettingsService, eventsOf, list, open, storeRows, tempDataDir, toolOf, update } from './support/plugin.mjs'
import { DEFAULT_IDLE_STOP_MINUTES, IDLE_STOP_MAX, IDLE_SWEEP_MS, MS_PER_MINUTE } from '../src/idle-stop.mjs'

const cleanup = []
test.after(async () => {
  for (const dispose of cleanup.reverse()) {
    await Promise.race([
      Promise.resolve(dispose()).then(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ])
  }
})

const WS_HEADERS = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
}

function request(host, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: host.port,
      path,
      method: options.method ?? 'GET',
      headers: { host: options.host ?? `127.0.0.1:${host.port}`, ...options.headers },
    }, async (res) => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

const patchTunnel = (host, name, patch) => request(host, '/api/tunnel/tunnels/' + name, {
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(patch),
})

const saveUi = (host, body) => request(host, '/api/tunnel/ui-settings', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const statusUi = async (host) => JSON.parse((await request(host, '/api/tunnel/status')).body).ui

// 真实 socket 上的 upgrade 连接: 保持打开直到宿主回收
function openUpgrade(host, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: host.port, path, headers: { host: `127.0.0.1:${host.port}`, ...WS_HEADERS },
    })
    const timer = setTimeout(() => { req.destroy(); reject(new Error('upgrade timeout')) }, 3000)
    req.once('upgrade', (res, socket) => { clearTimeout(timer); resolve(socket) })
    req.once('response', (res) => { clearTimeout(timer); reject(new Error(`status ${res.statusCode}`)) })
    req.once('error', (error) => { clearTimeout(timer); reject(error) })
    req.end()
  })
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('waitFor 超时')
}

async function scenario(options = {}) {
  const host = new FakeHost({ fallbackShape: FUNCTION_FALLBACK })
  await host.listen()
  host.installFallback('host-fallback')
  const plugin = await applyPlugin(host, options)
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  return { host, plugin }
}

// 只虚拟时钟与扫描定时器: 网络与文件仍真实, 断言才有可信度
async function withMockClock(run) {
  const base = Date.parse('2026-12-04T00:00:00.000Z')
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: base })
  try {
    return await run(base)
  } finally {
    mock.timers.reset()
  }
}

test('Given 默认配置 When 无请求满 10 分钟 Then 自动停用并落盘, 重启保持停用', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()

  const opened = await open(plugin, { name: 'idle', targetPort: target.port, entry: 'path' })
  assert.equal(opened.ok, true)
  assert.equal(opened.idleStopMinutes, DEFAULT_IDLE_STOP_MINUTES, 'open 要告知调用方停用策略')
  assert.equal((await request(host, '/p/idle/')).body, 'ok')

  mock.timers.tick(9 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '未到阈值不得停用')

  mock.timers.tick(2 * MS_PER_MINUTE)
  const row = (await list(plugin)).tunnels[0]
  assert.equal(row.enabled, false)
  assert.equal(row.active, false)
  assert.equal(row.status, 'disabled')
  assert.equal(typeof row.lastAccessAt, 'string', 'list 行要暴露最近访问时间')
  assert.equal(typeof row.autoStoppedAt, 'string', '必须能区分自动停用与手动停用')
  assert.equal((await request(host, '/p/idle/')).body, 'host-fallback', '停用后地址回到宿主')

  const persisted = storeRows(plugin.dataDir)[0]
  assert.equal(persisted.enabled, false)
  assert.equal(persisted.autoStoppedAt, row.autoStoppedAt)

  plugin.dispose()
  const restarted = await applyPlugin(host, { dataDir: plugin.dataDir })
  cleanup.push(() => restarted.dispose())
  const back = (await list(restarted)).tunnels[0]
  assert.equal(back.enabled, false, '自动停用状态跨重启保持')
  assert.equal(back.autoStoppedAt, row.autoStoppedAt)
}))

test('Given 有请求仍在传输 When 超过阈值 Then 不停用; 传输结束后的下一次扫描才停', async () => withMockClock(async () => {
  let pending = null
  const target = await startTarget((req, res) => {
    res.writeHead(200)
    pending = res
  })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'slow', targetPort: target.port, entry: 'path' })).ok, true)

  // 上游迟迟不结束响应: 客户端请求处于在途状态
  const inflight = request(host, '/p/slow/')
  await waitFor(() => pending !== null)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '在途请求期间不得停用')

  pending.end('slow')
  assert.equal((await inflight).body, 'slow')
  mock.timers.tick(IDLE_SWEEP_MS)
  assert.equal((await list(plugin)).tunnels[0].enabled, false, '请求结束后按最后一次请求时间判定')
}))

test('Given 关闭开关 When 空闲很久 Then 保持开放; 非法阈值 400 且不落盘', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { service } = createSettingsService()
  const { host, plugin } = await scenario({ settings: service })
  assert.equal((await open(plugin, { name: 'always', targetPort: target.port, entry: 'path' })).ok, true)

  const saved = await saveUi(host, { idleStopMinutes: 0 })
  assert.equal(saved.status, 200)
  assert.equal(JSON.parse(saved.body).ui.idleStopMinutes, 0)
  mock.timers.tick(60 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '0 表示关闭')

  const tooBig = await saveUi(host, { idleStopMinutes: IDLE_STOP_MAX + 1 })
  assert.equal(tooBig.status, 400)
  const notInteger = await saveUi(host, { idleStopMinutes: 1.5 })
  assert.equal(notInteger.status, 400)
  assert.equal((await statusUi(host)).idleStopMinutes, 0, '非法值不得写回')

  const enabled = await saveUi(host, { idleStopMinutes: 1 })
  assert.equal(enabled.status, 200)
  assert.equal((await statusUi(host)).idleStopMinutes, 1)
  mock.timers.tick(2 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false, '改小阈值即时生效')
}))

test('Given 自动停用行 When 手动启用 Then 原因清除且重新计满一个窗口', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'revive', targetPort: target.port, entry: 'path' })).ok, true)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)

  const revived = await patchTunnel(host, 'revive', { enabled: true })
  assert.equal(revived.status, 200)
  const row = (await list(plugin)).tunnels[0]
  assert.equal(row.enabled, true)
  assert.equal(row.autoStoppedAt, undefined, '手动启用清掉自动停用原因')
  assert.equal((await request(host, '/p/revive/')).body, 'ok')

  mock.timers.tick(9 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '重新启用从当前时刻重新计时')
  mock.timers.tick(2 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)
}))

test('TUN-01 握手重置计时，收发 WS 帧不续期，到期仍回收', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'ws', targetPort: target.port, entry: 'path' })).ok, true)

  mock.timers.tick(9 * MS_PER_MINUTE)
  const socket = await openUpgrade(host, '/p/ws/socket')
  const closed = once(socket, 'close')
  mock.timers.tick(9 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true)
  const echo = once(socket, 'data', { signal: AbortSignal.timeout(3000) })
  socket.write(Buffer.from([0x89, 0x80, 1, 2, 3, 4]))
  await echo
  mock.timers.tick(2 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)
  await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('hung'), 3000))])
  assert.equal(socket.destroyed, true)
  assert.match(toolOf(plugin, 'tunnel').description, /握手.*帧.*不续期/)
}))

test('TUN-03 空闲后仅启用保留原目标与子域入口，同名 open 采用新参数', async () => withMockClock(async () => {
  const { plugin } = await scenario()
  const target = await startTarget((req, res) => res.end('ok'))
  cleanup.push(() => target.stop())
  const name = 'resume'
  await open(plugin, { name, targetHost: '127.0.0.1', targetPort: target.port, entry: 'subdomain' })
  mock.timers.tick(11 * MS_PER_MINUTE)
  const restored = await update(plugin, { name, patch: { enabled: true } })
  assert.equal(restored.entry, 'subdomain')
  assert.equal(restored.targetHost, '127.0.0.1')
  assert.equal(restored.targetPort, target.port)
  assert.equal((await open(plugin, { name, targetPort: target.port })).ok, false)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await open(plugin, { name, targetPort: target.port })).entry, 'path')
  assert.equal((await list(plugin)).tunnels[0].targetHost, '')
  assert.match(toolOf(plugin, 'tunnel').description, /update.*enabled.*true.*保留.*目标/)
}))

test('TUN-05 写盘故障期间自动停用、启用、停止全部、删除均告警，整表写成功才消除', async () => withMockClock(async () => {
  const { host, plugin } = await scenario()
  const name = 'dirty'
  const target = await startTarget((req, res) => res.end('ok'))
  cleanup.push(() => target.stop())
  await open(plugin, { name, targetPort: target.port })
  const store = join(plugin.dataDir, 'tunnels.json')
  const before = store + '.before'
  renameSync(store, before)
  mkdirSync(store)
  const warning = /写盘失败.*重启.*重新开放/
  mock.timers.tick(11 * MS_PER_MINUTE)
  const snapshot = await list(plugin)
  assert.equal(snapshot.tunnels[0].active, false)
  assert.match(snapshot.persistenceWarning, warning)
  assert.ok(eventsOf(plugin).some((line) => line.includes('写盘失败')), '写盘失败须落插件事件日志')
  assert.match(JSON.parse((await request(host, '/api/tunnel/tunnels')).body).persistenceWarning, warning)
  assert.match((await update(plugin, { name, patch: { enabled: true } })).persistenceWarning, warning)
  const stop = await request(host, '/api/tunnel/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  const stopped = JSON.parse(stop.body)
  assert.equal(stopped.stopped, 1)
  assert.match(stopped.persistenceWarning, warning)
  assert.equal((await request(host, '/p/dirty/')).body, 'host-fallback')
  assert.match((await close(plugin, name)).persistenceWarning, warning)
  assert.match((await list(plugin)).persistenceWarning, warning)
  rmdirSync(store)
  renameSync(before, store)
  assert.equal(storeRows(plugin.dataDir)[0].enabled, true)
  await open(plugin, { name: 'new', targetPort: target.port })
  assert.equal((await list(plugin)).persistenceWarning, undefined)
  assert.deepEqual(storeRows(plugin.dataDir).map(row => row.name), ['new'])
}))

test('Given 客户端中途断开 When 连接收尾 Then 在途计数归零后才按空闲停用', async () => withMockClock(async () => {
  let pending = null
  const target = await startTarget((req, res) => {
    res.writeHead(200)
    pending = res
  })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'abort', targetPort: target.port, entry: 'path' })).ok, true)

  const req = http.request({ host: '127.0.0.1', port: host.port, path: '/p/abort/', headers: { host: `127.0.0.1:${host.port}` } })
  req.on('error', () => {})
  req.end()
  await waitFor(() => pending !== null)
  req.destroy()
  // 客户端断开后服务端 res 的 close 收尾在途计数
  await waitFor(() => pending.destroyed === true || pending.writableEnded === true)

  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false, '异常收尾后不得残留 inflight 阻塞停用')
}))

test('Given 自动停用行 When 手动停用 Then 原因清除且不再自动恢复', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'manual', targetPort: target.port, entry: 'path' })).ok, true)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)

  const stopped = await patchTunnel(host, 'manual', { enabled: false })
  assert.equal(stopped.status, 200)
  const row = (await list(plugin)).tunnels[0]
  assert.equal(row.enabled, false)
  assert.equal(row.autoStoppedAt, undefined, '手动停用后不再标为自动停用')
}))

test('Given 设置里存了非法阈值 When 启动恢复 Then 回退默认 10 而不是关闭', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  // null 是能区分 fail-open 的取值: 强转会把 null 当 0(关闭), strict 判断必须回退默认
  const { service } = createSettingsService({ idleStopMinutes: null })
  const { plugin } = await scenario({ settings: service })
  const opened = await open(plugin, { name: 'fallback', targetPort: target.port, entry: 'path' })
  assert.equal(opened.ok, true)
  assert.equal(opened.idleStopMinutes, DEFAULT_IDLE_STOP_MINUTES)
}))

test('Given 在途长请求 When 编辑该行 Then 编辑重置计时但不误用旧请求的计数', async () => withMockClock(async () => {
  let pending = null
  const target = await startTarget((req, res) => {
    res.writeHead(200)
    pending = res
  })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'edit', targetPort: target.port, entry: 'path' })).ok, true)

  const req = http.request({ host: '127.0.0.1', port: host.port, path: '/p/edit/', headers: { host: `127.0.0.1:${host.port}` } })
  req.on('error', () => {})
  req.end()
  await waitFor(() => pending !== null)
  // 编辑触发 deactivate + activate: 旧请求仍在途, 不能被清零成"空闲"
  assert.equal((await patchTunnel(host, 'edit', { targetPort: target.port })).status, 200)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '旧请求在途时不得被误停')
  pending.end('done')
  await waitFor(() => pending.writableEnded === true)
  // 等代理侧 res 的 close 事件落定(真实事件循环, 不受 mock timer 控制)
  await new Promise((resolve) => setTimeout(resolve, 100))
  mock.timers.tick(MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false, '旧请求收尾后恢复空闲判定')
}))

test('Given 手动停用的行 When 重新启用 Then 重新给满一个窗口', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  assert.equal((await open(plugin, { name: 'revive', targetPort: target.port, entry: 'path' })).ok, true)
  mock.timers.tick(11 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)
  assert.equal((await patchTunnel(host, 'revive', { enabled: false })).status, 200)
  assert.equal((await patchTunnel(host, 'revive', { enabled: true })).status, 200)
  mock.timers.tick((DEFAULT_IDLE_STOP_MINUTES - 1) * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, true, '重新启用后重新计满一个窗口')
  mock.timers.tick(2 * MS_PER_MINUTE)
  assert.equal((await list(plugin)).tunnels[0].enabled, false)
}))

test('Given 宿主重启 When 恢复行的计时起点 Then 重新给满一个窗口而非立即停用', async () => withMockClock(async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('ok') })
  cleanup.push(() => target.stop())
  const dataDir = tempDataDir()
  const first = await scenario({ dataDir })
  assert.equal((await open(first.plugin, { name: 'boot', targetPort: target.port, entry: 'path' })).ok, true)
  first.plugin.dispose()
  // 停机两小时后再启动: 旧会话的空闲时间不延续, 否则恢复即被误停
  mock.timers.tick(120 * MS_PER_MINUTE)
  const second = await scenario({ dataDir })
  assert.equal((await list(second.plugin)).tunnels[0].enabled, true)
  mock.timers.tick((DEFAULT_IDLE_STOP_MINUTES - 1) * MS_PER_MINUTE)
  assert.equal((await list(second.plugin)).tunnels[0].enabled, true)
  mock.timers.tick(2 * MS_PER_MINUTE)
  assert.equal((await list(second.plugin)).tunnels[0].enabled, false)
}))
