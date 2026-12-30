// 子域名完整域名模式 BDD: 隧道名即完整域名时只按完整 Host 分流,
// 快捷打开地址使用该完整域名; 关闭该选项时保持原有首标签分流。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { FakeHost, FUNCTION_FALLBACK, startTarget } from './support/fake-host.mjs'
import { applyPlugin, list, storeRows, tempDataDir } from './support/plugin.mjs'

const cleanup = []
test.after(async () => {
  for (const dispose of cleanup.reverse()) {
    await Promise.race([
      Promise.resolve(dispose()).then(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ])
  }
})

function request(host, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: host.port,
      path,
      method: options.method ?? 'GET',
      headers: { host: options.host ?? `127.0.0.1:${host.port}`, ...options.headers },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function scenario(options = {}) {
  const host = new FakeHost({ fallbackShape: FUNCTION_FALLBACK })
  await host.listen()
  host.register({ kind: 'prefix', path: '/api', handler: (req, res) => { res.writeHead(200); res.end('host-api') } })
  host.installFallback('host-fallback')
  const plugin = await applyPlugin(host, options.plugin)
  return { host, plugin }
}

async function create(host, payload, hostHeader = 'entry.example.com') {
  const response = await request(host, '/api/tunnel/tunnels', {
    method: 'POST',
    host: hostHeader,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: response.status, body: JSON.parse(response.body) }
}

async function patch(host, name, payload) {
  const response = await request(host, '/api/tunnel/tunnels/' + encodeURIComponent(name), {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: response.status, body: JSON.parse(response.body) }
}

test('Given 完整域名子域名隧道 When 访问完整 Host Then 转发, 其它 Host 保持宿主回落', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  const created = await create(host, { name: 'app.example.com', targetPort: target.port, entry: 'subdomain', fullDomain: true })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  assert.equal(created.body.url, 'http://app.example.com')
  assert.equal(created.body.host, 'app.example.com')
  assert.equal((await request(host, '/x', { host: 'app.example.com' })).body, 'target')
  assert.equal((await request(host, '/x', { host: 'app.example.com:' + host.port })).body, 'target', 'Host 带端口时仍按域名完整匹配')
  assert.equal((await request(host, '/x', { host: 'app.other.example' })).body, 'host-fallback')
  assert.equal((await request(host, '/x', { host: 'prefix.app.example.com' })).body, 'host-fallback')
  const listed = await list(plugin)
  const row = listed.tunnels.find((item) => item.name === 'app.example.com')
  assert.equal(row.fullDomain, true)
  assert.equal(row.access, 'app.example.com')
  assert.equal(storeRows(plugin.dataDir)[0].address, 'app.example.com')
})

test('Given 用户填写带协议的完整地址 When 创建 Then 快捷打开原样使用且不补端口', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  const raw = 'https://app.example.com:8443/console?x=1'
  const created = await create(host, { name: raw, targetPort: target.port, entry: 'subdomain', fullDomain: true })
  assert.equal(created.status, 200)
  assert.equal(created.body.url, raw)
  assert.equal(created.body.name, 'app.example.com')
  assert.equal(created.body.address, raw)
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target', '按地址里的 Host 精确匹配')
  const row = (await list(plugin)).tunnels.find((item) => item.name === 'app.example.com')
  assert.equal(row.address, raw)
  assert.equal(row.access, raw)
  assert.equal(storeRows(plugin.dataDir)[0].address, raw)
})

test('Given 同一 Host 的另一种完整地址 When 创建 Then 拒绝重复占用', async () => {
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'https://app.example.com', targetPort: 1, entry: 'subdomain', fullDomain: true })).status, 200)
  const duplicate = await create(host, { name: 'http://app.example.com:8080', targetPort: 2, entry: 'subdomain', fullDomain: true })
  assert.equal(duplicate.status, 400)
  assert.match(duplicate.body.error, /占用/)
})

test('Given 完整域名与标签隧道同名首标签 When 访问完整 Host Then 完整域名优先, 其它后缀仍走标签隧道', async () => {
  const labelTarget = await startTarget((req, res) => { res.writeHead(200); res.end('label') })
  const exactTarget = await startTarget((req, res) => { res.writeHead(200); res.end('exact') })
  cleanup.push(() => labelTarget.stop(), () => exactTarget.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'app', targetPort: labelTarget.port, entry: 'subdomain' })).status, 200)
  assert.equal((await create(host, { name: 'app.example.com', targetPort: exactTarget.port, entry: 'subdomain', fullDomain: true })).status, 200)
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'exact')
  assert.equal((await request(host, '/', { host: 'app.other.example' })).body, 'label')
})

test('Given 完整域名开关关闭 When 创建子域名隧道 Then 保持首标签分流与原有地址', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  const created = await create(host, { name: 'app', targetPort: target.port, entry: 'subdomain', fullDomain: false })
  assert.equal(created.status, 200)
  assert.equal(created.body.fullDomain, false)
  assert.equal((await list(plugin)).tunnels.find((item) => item.name === 'app').access, 'app.*')
  assert.equal((await request(host, '/', { host: 'app.any.example' })).body, 'target')
  assert.equal(storeRows(plugin.dataDir)[0].fullDomain, undefined, '关闭态不落新字段')
})

test('Given 设置页当前 Host 与完整域名同名 When 创建 Then 拒绝且不落盘', async () => {
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  const created = await create(host, { name: 'https://app.example.com', targetPort: 1, entry: 'subdomain', fullDomain: true }, 'app.example.com')
  assert.equal(created.status, 400)
  assert.match(created.body.error, /当前访问地址/)
  assert.equal(storeRows(plugin.dataDir).length, 0)
  const other = await create(host, { name: 'https://app.example.com', targetPort: 1, entry: 'subdomain', fullDomain: true }, 'entry.example.com')
  assert.equal(other.status, 200)
})

test('Given 完整域名模式 When 名称非法或缺失 Then 拒绝', async () => {
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  for (const name of ['localhost', '-app.example.com', 'app-.example.com', 'app..example.com', 'a'.repeat(64) + '.example.com', '127.0.0.1', 'https://192.168.1.5', 'ftp://app.example.com', 'https://app.example.com:99999', 'app.example.com:abc']) {
    const created = await create(host, { name, targetPort: 1, entry: 'subdomain', fullDomain: true })
    assert.equal(created.status, 400, name)
    assert.match(created.body.error, /完整域名/)
  }
  const missing = await create(host, { targetPort: 1, entry: 'subdomain', fullDomain: true })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /完整域名/)
  assert.equal(storeRows(plugin.dataDir).length, 0)
})

test('Given 完整域名隧道 When PATCH 改为标签名并关闭开关 Then 旧完整 Host 失效, 新标签恢复首标签分流', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'app.example.com', targetPort: target.port, entry: 'subdomain', fullDomain: true })).status, 200)
  const invalid = await patch(host, 'app.example.com', { fullDomain: false })
  assert.equal(invalid.status, 400, '关闭开关后点分名称不再是合法标签名')
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target', '拒绝的更新不得摘掉既有路由')
  const updated = await patch(host, 'app.example.com', { name: 'app', fullDomain: false })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.name, 'app')
  assert.equal(updated.body.fullDomain, false)
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target', '标签隧道恢复首标签分流')
  assert.equal((await request(host, '/', { host: 'app.other.example' })).body, 'target')
  assert.equal(storeRows(plugin.dataDir)[0].fullDomain, undefined)
})

test('Given 标签隧道 When PATCH 同时改名与开启完整域名 Then 只匹配新的完整 Host', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'app', targetPort: target.port, entry: 'subdomain' })).status, 200)
  const updated = await patch(host, 'app', { name: 'https://app.example.com', fullDomain: true })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.name, 'app.example.com')
  assert.equal(updated.body.fullDomain, true)
  assert.equal(updated.body.address, 'https://app.example.com')
  assert.equal(updated.body.access, 'https://app.example.com')
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target')
  assert.equal((await request(host, '/', { host: 'app.other.example' })).body, 'host-fallback')
  assert.equal((await request(host, '/', { host: 'app' })).body, 'host-fallback')
})

test('Given 完整域名隧道 When PATCH 只改协议 Then 路由保持且快捷地址更新', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'app.example.com', targetPort: target.port, entry: 'subdomain', fullDomain: true })).status, 200)
  const updated = await patch(host, 'app.example.com', { name: 'https://app.example.com/' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.name, 'app.example.com')
  assert.equal(updated.body.address, 'https://app.example.com/')
  assert.equal(updated.body.access, 'https://app.example.com/')
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target')
})

test('Given 完整域名隧道 When PATCH 带协议地址换 Host Then 旧 Host 失效且新 Host 生效', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'app.example.com', targetPort: target.port, entry: 'subdomain', fullDomain: true })).status, 200)
  const updated = await patch(host, 'app.example.com', { name: 'https://new.example.com/path' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.name, 'new.example.com')
  assert.equal(updated.body.address, 'https://new.example.com/path')
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'host-fallback')
  assert.equal((await request(host, '/', { host: 'new.example.com' })).body, 'target')
  assert.equal(storeRows(plugin.dataDir)[0].name, 'new.example.com')
  assert.equal(storeRows(plugin.dataDir)[0].address, 'https://new.example.com/path')
})

test('Given 合法完整域名隧道 When PATCH 非法完整地址 Then 拒绝且路由与磁盘不变', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  assert.equal((await create(host, { name: 'https://app.example.com', targetPort: target.port, entry: 'subdomain', fullDomain: true })).status, 200)
  const before = storeRows(plugin.dataDir)[0]
  const updated = await patch(host, 'app.example.com', { name: 'ftp://app.example.com' })
  assert.equal(updated.status, 400)
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target')
  assert.deepEqual(storeRows(plugin.dataDir)[0], before)
})

test('Given 盘上完整域名隧道 When 重启恢复 Then 仍只精确匹配且标记保留', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const dataDir = tempDataDir()
  writeFileSync(join(dataDir, 'tunnels.json'), JSON.stringify([
    { name: 'app.example.com', entry: 'subdomain', fullDomain: true, targetPort: target.port, createdAt: 't1' },
  ]))
  const { host, plugin } = await scenario({ plugin: { dataDir } })
  cleanup.push(() => plugin.dispose(), () => host.dispose())
  const row = (await list(plugin)).tunnels.find((item) => item.name === 'app.example.com')
  assert.equal(row.active, true)
  assert.equal(row.fullDomain, true)
  assert.equal(row.address, 'app.example.com', '旧盘没有 address 时按隧道名回填')
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target')
  assert.equal((await request(host, '/', { host: 'app.other.example' })).body, 'host-fallback')
})

test('Given 新建完整地址隧道 When 重启恢复 Then 用户地址与路由原样保留', async () => {
  const target = await startTarget((req, res) => { res.writeHead(200); res.end('target') })
  cleanup.push(() => target.stop())
  const { host, plugin } = await scenario()
  cleanup.push(() => host.dispose())
  const raw = 'https://app.example.com:8443/console?x=1'
  assert.equal((await create(host, { name: raw, targetPort: target.port, entry: 'subdomain', fullDomain: true })).status, 200)
  const dataDir = plugin.dataDir
  plugin.dispose()
  const reloaded = await applyPlugin(host, { dataDir })
  cleanup.push(() => reloaded.dispose())
  const row = (await list(reloaded)).tunnels.find((item) => item.name === 'app.example.com')
  assert.equal(row.address, raw)
  assert.equal(row.access, raw)
  assert.equal((await request(host, '/', { host: 'app.example.com' })).body, 'target')
})
