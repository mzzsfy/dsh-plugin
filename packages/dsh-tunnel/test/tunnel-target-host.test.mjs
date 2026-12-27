// 目标主机 BDD: 隧道默认连本机, 可指定任意 IP/主机名映射对端端口。
// 用例覆盖 转发落地 / 探活与状态 / 校验边界 / 自代理环判定 / 持久化与旧盘兼容 / 远端不可达。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'

import { FakeHost, startTarget } from './support/fake-host.mjs'
import {
  applyPlugin, list, open, storeRows, tempDataDir, toolOf, tunnelPrefixCount, update,
} from './support/plugin.mjs'

const cleanup = []
test.after(async () => {
  for (const dispose of cleanup.reverse()) await dispose()
})

async function scenario(options = {}) {
  const host = new FakeHost()
  await host.listen()
  host.installFallback('host-fallback')
  const plugin = await applyPlugin(host, { requestLogConsole: 'off', ...options })
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  return { host, plugin }
}

// 仅在回环上模拟显式目标主机，不向其他网卡开放测试端口。
async function startReachableTarget(body) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(body + ':' + (req.headers['x-probe'] ?? ''))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise((resolve) => server.close(resolve)))
  return server.address().port
}

async function closedPort() {
  const target = await startTarget(() => {})
  await target.stop()
  return target.port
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

const callTool = (plugin, args) => toolOf(plugin, 'tunnel').execute(args)

test('Given 远端 IP 目标 When open Then 转发落到该主机, 且行内记录目标主机', async () => {
  const port = await startReachableTarget('remote')
  const { host, plugin } = await scenario()
  const opened = await open(plugin, { name: 'peer', targetPort: port, targetHost: '127.0.0.1' })
  assert.equal(opened.ok, true)
  const res = await request(host, '/p/peer/hello', { headers: { 'x-probe': 'mark' } })
  assert.equal(res.status, 200)
  assert.equal(res.body, 'remote:mark')

  const [row] = (await list(plugin)).tunnels
  assert.equal(row.targetHost, '127.0.0.1')
  assert.equal(row.targetPort, port)
  assert.equal(row.target, '127.0.0.1:' + port)
})

test('Given 省略目标主机 When open Then 目标仍是本机且对外只显示端口', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('local') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  await open(plugin, { name: 'local', targetPort: target.port })
  assert.equal((await request(host, '/p/local/')).body, 'local')
  const [row] = (await list(plugin)).tunnels
  assert.equal(row.targetHost, '')
  assert.equal(row.target, String(target.port))
})

test('Given 未指定主机 When 落盘与重载 Then 缺省主机随行落盘并原样恢复', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('local') })
  cleanup.push(() => target.stop())
  const dataDir = tempDataDir()
  const { host, plugin } = await scenario({ dataDir })
  await open(plugin, { name: 'keep', targetPort: target.port, targetHost: '127.0.0.1' })
  const [stored] = storeRows(dataDir)
  assert.equal(stored.targetHost, '127.0.0.1')
  assert.equal(stored.targetPort, target.port)
  plugin.dispose()
  const revived = await applyPlugin(host, { dataDir, requestLogConsole: 'off' })
  cleanup.push(() => revived.dispose())
  const [row] = (await list(revived)).tunnels
  assert.equal(row.targetHost, '127.0.0.1')
})

test('Given 旧盘没有 targetHost When 激活恢复 Then 按本机处理', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('legacy') })
  cleanup.push(() => target.stop())
  const dataDir = tempDataDir()
  writeFileSync(join(dataDir, 'tunnels.json'), JSON.stringify([
    { name: 'legacy', entry: 'path', targetPort: target.port, enabled: true, createdAt: 't1' },
  ]))
  const { host, plugin } = await scenario({ dataDir })
  const [row] = (await list(plugin)).tunnels
  assert.equal(row.targetHost, '')
  assert.equal((await request(host, '/p/legacy/')).body, 'legacy')
})

test('Given 非法目标主机 When open 或 PATCH Then 拒建并保持原值', async () => {
  const { plugin } = await scenario()
  for (const targetHost of ['http://1.2.3.4', 'a b', 'host/../x', 'x'.repeat(300)]) {
    const refused = await open(plugin, { name: 'bad', targetPort: 1234, targetHost })
    assert.equal(refused.ok, false, `${targetHost} 应被拒`)
    assert.match(refused.error, /targetHost/)
  }
  const opened = await open(plugin, { name: 'app', targetPort: 1234 })
  assert.equal(opened.ok, true, opened.error)
  const patched = await callTool(plugin, { action: 'list' })
  assert.equal(patched.tunnels.length, 1)
  const patched2 = await update(plugin, { name: 'app', patch: { targetHost: '127.0.0.1' } })
  assert.equal(patched2.ok, true, patched2.error)
  const [final] = (await list(plugin)).tunnels
  assert.equal(final.targetHost, '127.0.0.1')
})

test('Given 目标主机变更 When PATCH Then 路由重挂且新目标生效', async () => {
  const local = await startTarget((req, res) => { res.writeHead(200); res.end('local') })
  cleanup.push(() => local.stop())
  const remotePort = await startReachableTarget('remote')
  const { host, plugin } = await scenario()
  await open(plugin, { name: 'move', targetPort: local.port })
  assert.equal((await request(host, '/p/move/')).body, 'local')
  const updated = await update(plugin, { name: 'move', patch: { targetHost: '127.0.0.1', targetPort: remotePort } })
  assert.equal(updated.ok, true, updated.error)
  assert.equal(updated.targetHost, '127.0.0.1')
  assert.equal((await request(host, '/p/move/')).body, 'remote:')
  assert.equal(tunnelPrefixCount(host), 1)
})

test('Given 远端目标的端口不可达 When 探活与访问 Then 报离线并回网关错误页', { timeout: 30 * 1000 }, async () => {
  const { host, plugin } = await scenario({ connectTimeoutMs: 1500 })
  const port = await closedPort()
  const opened = await open(plugin, { name: 'down', targetPort: port, targetHost: '127.0.0.1' })
  assert.equal(opened.ok, true)
  const probed = await callTool(plugin, { action: 'list', options: { refresh: true } })
  const row = probed.tunnels.find((item) => item.name === 'down')
  assert.equal(row.status, 'offline')
  const json = await request(host, '/p/down/', { headers: { accept: 'application/json' } })
  assert.ok([502, 504].includes(json.status), '不可达目标必须回网关错误: ' + JSON.stringify(json.body))
  assert.match(json.body, /目标不可达/)
  assert.doesNotMatch(json.body, /socket hang up|ECONNREFUSED/, '对外文案不应泄漏 Node 原始错误串')
  const page = await request(host, '/p/down/', { headers: { accept: 'text/html' } })
  assert.ok([502, 504].includes(page.status))
  assert.ok(page.body.includes(`127.0.0.1:${port}`), '错误页要点明目标主机与端口')
})

test('Given 探活带主机 When 调用 probePort Then 按该主机判定', async () => {
  const port = await startReachableTarget('probe')
  const { plugin } = await scenario()
  const reachable = await callTool(plugin, { action: 'probe', port, options: { host: '127.0.0.1' } })
  assert.equal(reachable.ok, true)
  assert.equal(reachable.listening, true)
  const refused = await callTool(plugin, { action: 'probe', port: await closedPort(), options: { host: '127.0.0.1' } })
  assert.equal(refused.ok, true)
  assert.equal(refused.listening, false)
})

test('Given 目标主机为回环 When 端口等于宿主监听端口 Then 仍判自代理环', async () => {
  const { host, plugin } = await scenario()
  for (const targetHost of ['', '127.0.0.1', 'localhost', '::1']) {
    const refused = await open(plugin, { name: 'loop', targetPort: host.port, targetHost })
    assert.equal(refused.ok, false, `${targetHost || '(本机)'} 应判自代理环`)
    assert.match(refused.error, /自代理环/)
  }
  assert.equal(tunnelPrefixCount(host), 0)
})

test('Given 目标主机为别的设备 When 端口恰好等于宿主监听端口 Then 不判环, 照常建立', async () => {
  const { host, plugin } = await scenario()
  const opened = await open(plugin, { name: 'peerloop', targetPort: host.port, targetHost: '198.51.100.7' })
  assert.equal(opened.ok, true, opened.error)
  assert.equal(tunnelPrefixCount(host), 1)
})

test('Given 落盘含 IPv6 字面量 When 激活恢复 Then 原样保留', async () => {
  const dataDir = tempDataDir()
  writeFileSync(join(dataDir, 'tunnels.json'), JSON.stringify([
    { name: 'six', entry: 'path', targetHost: '::1', targetPort: 65001, enabled: false, createdAt: 't1' },
  ]))
  const { plugin } = await scenario({ dataDir })
  const [row] = (await list(plugin)).tunnels
  assert.equal(row.targetHost, '::1')
  assert.equal(row.target, '::1:65001')
})

test('Given 目标主机段非法 When 落盘恢复 Then 跳过该行不影响其它行', async () => {
  const dataDir = tempDataDir()
  writeFileSync(join(dataDir, 'tunnels.json'), JSON.stringify([
    { name: 'broken', entry: 'path', targetHost: 'ftp://x', targetPort: 65002, enabled: true, createdAt: 't1' },
    { name: 'fine', entry: 'path', targetHost: '192.0.2.9', targetPort: 65003, enabled: false, createdAt: 't2' },
  ]))
  const { plugin } = await scenario({ dataDir })
  assert.deepEqual((await list(plugin)).tunnels.map((row) => row.name), ['fine'])
  assert.ok(plugin.warnings.some((line) => line.includes('targetHost')))
})

test('Given 请求日志 When 目标为远端 Then 条目带目标主机', async () => {
  const port = await startReachableTarget('logged')
  const { host, plugin } = await scenario()
  await open(plugin, { name: 'logme', targetPort: port, targetHost: '127.0.0.1' })
  await request(host, '/p/logme/x')
  const logs = await callTool(plugin, { action: 'logs', limit: 10 })
  const entry = logs.items.find((item) => item.tunnel === 'logme')
  assert.ok(entry, JSON.stringify(logs.items.map((item) => item.tunnel)))
  assert.equal(entry.targetHost, '127.0.0.1')
  assert.equal(entry.targetPort, port)
})
