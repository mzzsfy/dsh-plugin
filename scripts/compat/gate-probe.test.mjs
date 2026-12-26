// 闸门探针自身:目标表覆盖全部有路由的包,且判定口径是"无 cookie 401/403 + 带 cookie 放行"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

import { GATE_TARGETS, probeHostGate } from './gate-probe.mjs'
import { expectedBundles } from './compat-criteria.mjs'
import { selectBundles } from './profile.mjs'
import { scanPackages } from '../../tests/route-gate-scan.mjs'

const PACKAGES = fileURLToPath(new URL('../../packages', import.meta.url))

function routeGatePackages() {
  return [...scanPackages(PACKAGES)]
    .filter(([, pkg]) => pkg.registrations.some(route => route.kind === 'route'))
    .map(([name]) => name)
}

function serve(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

test('目标表每条都是 /api/ 下的绝对路径,包名唯一且覆盖全部有路由闸门的包', () => {
  const names = new Set()
  for (const [name, path] of GATE_TARGETS) {
    assert.match(path, /^\/api\/[a-z0-9-]+(\/|$)/)
    assert.equal(names.has(name), false, `重复包名 ${name}`)
    names.add(name)
  }
  assert.deepEqual([...names].sort(), routeGatePackages(), 'GATE_TARGETS 必须与注册 HTTP 路由的包集合一致')
})

test('与装载检查共用平台和范围，支持完整包名、附加网关和显式空集', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(!req.headers.cookie ? 401 : req.url.includes('/shell-select/') ? 404 : 200)
    res.end()
  })
  try {
    const options = { base, cookie: 'session=good' }
    const bundles = GATE_TARGETS.map(([name]) => `@mzzsfy/${name}`)
    const linux = await probeHostGate({ ...options, packages: expectedBundles(bundles, 'linux') })
    assert.equal(linux.ok, true)
    assert.equal(linux.rows.length, GATE_TARGETS.length - 1)
    const only = ['@mzzsfy/dsh-shell-select']
    const windows = await probeHostGate({ ...options, packages: expectedBundles(only, 'win32') })
    assert.equal(windows.rows.length, 1)
    assert.equal(windows.ok, false)
    const empty = await probeHostGate({ ...options, packages: expectedBundles(only, 'linux') })
    assert.deepEqual(empty.rows, [])
    const seeded = selectBundles({ bundles, only, seedGateway: true })
    const gateway = await probeHostGate({ ...options, packages: expectedBundles(seeded, 'linux') })
    assert.deepEqual(gateway.rows.map(row => row.name), ['dsh-llm-pi-gateway'])
  } finally {
    server.close()
  }
})

test('无 cookie 401 且带 cookie 200 判通过', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(req.headers.cookie === 'session=good' ? 200 : 401)
    res.end()
  })
  try {
    const result = await probeHostGate({ base, cookie: 'session=good', packages: ['dsh-bug-perf'] })
    assert.equal(result.ok, true)
    assert.deepEqual(result.rows.map((row) => [row.path, row.anon, row.auth]), [['/api/dsh-bug-perf/config', 401, 200]])
  } finally {
    server.close()
  }
})

test('所有只读探针都要求授权后正常响应，网络失败、重定向、路由缺失和服务异常不得误报成功', async () => {
  let status = 200
  const { server, base } = await serve((req, res) => {
    if (req.headers.cookie && status === 0) return req.socket.destroy()
    res.writeHead(!req.headers.cookie ? 401 : status)
    res.end()
  })
  try {
    for (const code of [200, 0, 302, 400, 404, 405, 500, 503]) {
      status = code
      const result = await probeHostGate({ base, cookie: 'session=good', packages: ['dsh-bug-perf'] })
      assert.equal(result.rows[0].auth, code)
      assert.equal(result.ok, code === 200, `响应 ${code}`)
    }
  } finally {
    server.close()
  }
})

test('探测不要求会话参数、写方法或模型调用的实际 GET 路由', async () => {
  const paths = new Set(['/api/context/clone-enabled', '/api/usage-dash/features', '/api/dsh-run-dashboard/health', '/api/dsh-llm-pi-gateway/fingerprint'])
  const { server, base } = await serve((req, res) => {
    res.writeHead(req.method !== 'GET' || !paths.has(req.url) ? 404 : req.headers.cookie ? 200 : 401)
    res.end()
  })
  try {
    const packages = ['dsh-context-manager', 'dsh-usage-dash', 'dsh-run-dashboard', 'dsh-llm-pi-gateway']
    const result = await probeHostGate({ base, cookie: 'session=good', packages })
    assert.deepEqual(new Set(result.rows.map(row => row.path)), paths)
    assert.equal(result.ok, true)
  } finally {
    server.close()
  }
})

test('无 cookie 漏成 200 判失败', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(200)
    res.end()
  })
  try {
    const result = await probeHostGate({ base, cookie: 'session=good', packages: ['dsh-bug-perf'] })
    assert.equal(result.ok, false)
    assert.equal(result.rows[0].anon, 200)
  } finally {
    server.close()
  }
})

test('带 cookie 也被拒同样判失败(闸门打死业务)', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(401)
    res.end()
  })
  try {
    const result = await probeHostGate({ base, cookie: 'session=good', packages: ['dsh-bug-perf'] })
    assert.equal(result.ok, false)
    assert.equal(result.rows[0].auth, 401)
  } finally {
    server.close()
  }
})

test('按包过滤只对选中的代表路由发请求', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(req.headers.cookie === 'session=good' ? 200 : 401)
    res.end()
  })
  try {
    const result = await probeHostGate({ base, cookie: 'session=good', packages: ['dsh-cron-board'] })
    assert.equal(result.ok, true)
    assert.deepEqual(result.rows.map((row) => row.path), ['/api/cron-board/jobs'])
  } finally {
    server.close()
  }
})

test('期望装载的包路由 404 判失败，不因未实际启用而漏报', async () => {
  const { server, base } = await serve((req, res) => {
    res.writeHead(404)
    res.end()
  })
  try {
    const result = await probeHostGate({
      base,
      cookie: 'session=good',
      packages: ['dsh-tunnel'],
    })
    assert.equal(result.ok, false)
    assert.equal(result.rows[0].anon, 404)
    assert.equal(result.rows[0].ok, false)
  } finally {
    server.close()
  }
})
