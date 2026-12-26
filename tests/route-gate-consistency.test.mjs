// 闸门一致性:每份 route-gate.mjs 副本必须逐字节同源(避免各族语义漂移),并且每条路由注册点的
// handler 都必须真的被闸门包装——"文件里出现两次闸门名字"不算接线,注释/空文件不算。
// HTTP 与 upgrade 共用准入契约，独立发包的副本与公共库同步。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scanPackages } from './route-gate-scan.mjs'

const PACKAGES = fileURLToPath(new URL('../packages/', import.meta.url))
const GATE_COPY = fileURLToPath(new URL('../packages/dsh-common-tools/src/route-gate.mjs', import.meta.url))

// 真实仓库的扫描在一份测试里会被多条用例各跑一次,文件树在同一进程内不变,
// 只扫一次即可(全仓遍历十份副本包,单次十几秒,重复三次就是这笔预算的大头)
let scannedReal = null
const realScan = () => {
  if (scannedReal === null) scannedReal = scanPackages(PACKAGES)
  return scannedReal
}

function copies() {
  const found = []
  for (const name of readdirSync(PACKAGES).sort()) {
    for (const dir of ['src', 'lib']) {
      const path = join(PACKAGES, name, dir, 'route-gate.mjs')
      if (!existsSync(path)) continue
      found.push({ name, dir, path, text: readFileSync(path, 'utf8') })
    }
  }
  return found
}

// 逐条注册点的例外:只登记"按设计不该过宿主闸门"的面,必须写明理由且精确命中一条
const REGISTRATION_EXCEPTIONS = [
  {
    pkg: 'dsh-tunnel',
    match: (registration) => /forwardHttp/.test(registration.handler) && /PATH_PREFIX/.test(registration.path),
    reason: '隧道转发面 /p/<name> 服务被转发的外部应用,宿主 cookie 闸门会拦死流量;该面不是插件 API',
  },
]

function audit(root, exceptions = REGISTRATION_EXCEPTIONS, scan = scanPackages(root)) {
  const problems = []
  const matched = new Map(exceptions.map((entry, index) => [index, 0]))
  for (const [pkg, result] of scan) {
    for (const item of result.unrecognized) {
      problems.push(`${pkg} ${relative(root, item.file)}:${item.line} 有 webServer.${item.callee} 调用但未识别出注册对象(变量形态注册),请用对象字面量`)
    }
    if (result.registrations.length === 0) {
      if (result.hasRouteGateCopy) problems.push(`${pkg}: 未找到任何路由注册(只放 route-gate.mjs 不算接线)`)
      continue
    }
    for (const registration of result.registrations) {
      if (registration.gated) continue
      const index = exceptions.findIndex((entry) => entry.pkg === pkg && entry.match(registration))
      const where = `${pkg} ${relative(root, registration.file)}:${registration.line}`
      if (index === -1) {
        problems.push(`${where} 注册点未接闸门(callee=${registration.callee},handler=${registration.handler.replace(/\s+/g, ' ').slice(0, 60)})`)
        continue
      }
      matched.set(index, matched.get(index) + 1)
    }
  }
  for (const [index, entry] of exceptions.entries()) {
    if (matched.get(index) !== 1) problems.push(`例外必须精确命中一条注册点: ${entry.pkg} 命中 ${matched.get(index)} 次`)
  }
  return { scan, problems }
}

test('每个有路由的包都带 route-gate.mjs,且副本逐字节一致', () => {
  const scan = realScan()
  const missing = []
  for (const [name, result] of scan) {
    if (result.registrations.length && !result.hasRouteGateCopy) missing.push(name)
  }
  assert.deepEqual(missing, [], `以下包有路由注册点却没有 route-gate.mjs 副本: ${missing.join(', ')}`)

  // 反向:带副本的包必须真的注册过路由,否则是死副本
  const idle = []
  for (const [name, result] of scan) {
    if (result.hasRouteGateCopy && !result.registrations.length) idle.push(name)
  }
  assert.deepEqual(idle, [], `以下包只有 route-gate.mjs 副本而没有路由注册点: ${idle.join(', ')}`)

  // 副本必须逐字节同源
  const all = copies()
  assert.ok(all.length > 0, '至少应找到一份 route-gate.mjs 副本,否则扫描路径可能失效')
  const source = readFileSync(GATE_COPY, 'utf8')
  for (const item of all) {
    assert.equal(item.text, source, `${item.name}/${item.dir}/route-gate.mjs 与公共库不一致，请运行 node scripts/sync-route-gate.mjs`)
  }
})

// 对每份副本执行真实导出，响应桩拒收非法状态码。
function strictRes() {
  const res = { status: null, body: null, headers: null, ended: 0 }
  res.writeHead = (status, headers) => {
    if (!Number.isInteger(status) || status < 100 || status > 999) throw new RangeError(`Invalid status code: ${status}`)
    res.status = status
    res.headers = headers
  }
  res.end = (body) => {
    res.ended += 1
    res.body = body
  }
  return res
}

const ctxReturning = (admission) => ({
  get: (name) => (name === 'webServer' ? { name: 'webServer' } : undefined),
  bail: () => (typeof admission === 'function' ? admission() : admission),
})

test('有授权能力但未裁决或缺有效身份时，不能进入业务处理器', async () => {
  for (const item of copies()) {
    const { withRouteGate } = await import(pathToFileURL(item.path).href)
    for (const admission of [undefined, { kind: 'allow', peer: null }, { kind: 'allow', peer: {} }]) {
      const res = strictRes()
      await withRouteGate(ctxReturning(admission), () => assert.fail(`${item.name} 未获准却进入业务`))({ headers: {} }, res)
      assert.equal(res.status, 503, item.name)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.ended, 1)
    }
  }
})

test('非法拒绝值与授权异常按 403 结束；整数 4xx-5xx 按码；精简上下文无 bail 放行', async () => {
  const rejected = [
    ['null', () => null, 403],
    ['0', () => 0, 403],
    ['对象带合法 status', () => ({ status: 401 }), 401],
    ['对象无 status', () => ({ foo: 1 }), 403],
    ['Promise', () => Promise.resolve(401), 403],
    ['字符串', () => '401', 403],
    ['布尔', () => true, 403],
    ['NaN', () => Number.NaN, 403],
    ['非整数 401.5', () => 401.5, 403],
    ['越界 399', () => 399, 403],
    ['越界 600', () => 600, 403],
    ['闸门抛错', () => { throw new Error('boom') }, 403],
    ['读取裁决抛错', () => ({ get kind() { throw new Error('boom') } }), 403],
    ['deny 400', () => ({ kind: 'deny', status: 400 }), 400],
    ['deny 401', () => ({ kind: 'deny', status: 401 }), 401],
    ['deny 429', () => ({ kind: 'deny', status: 429 }), 429],
    ['deny 599', () => ({ kind: 'deny', status: 599 }), 599],
    ['deny 无 status', () => ({ kind: 'deny' }), 403],
    ['allow 无 peer', () => ({ kind: 'allow' }), 503],
    ['allow peer 已中止', () => ({ kind: 'allow', peer: { signal: { aborted: true } } }), 401],
  ]
  for (const item of copies()) {
    const gate = await import(pathToFileURL(item.path).href)
    for (const [label, admission, expected] of rejected) {
      const res = strictRes()
      let blocked
      assert.doesNotThrow(() => { blocked = gate.rejectUnadmitted(ctxReturning(admission), { headers: {} }, res) },
        `${item.name} ${label}: 非法拒绝值不得让 writeHead 抛错`)
      assert.equal(blocked, true, `${item.name} ${label}: 非放行必须中断请求`)
      assert.equal(res.status, expected, `${item.name} ${label}: 状态码应为 ${expected}`)
      assert.equal(res.ended, 1, `${item.name} ${label}: 必须 end 一次`)
      const body = expected === 401 ? 'unauthorized' : expected === 503 ? 'service unavailable' : 'forbidden'
      assert.equal(res.body, body, `${item.name} ${label}: 响应体`)
    }
    for (const [label, ctx] of [
      ['服务缺失', { get: () => undefined }],
      ['无 bail', { get: () => ({}) }],
    ]) {
      const res = strictRes()
      assert.equal(gate.rejectUnadmitted(ctx, { headers: {} }, res), false, `${item.name} ${label}: 无 bail 必须放行`)
      assert.equal(res.ended, 0, `${item.name} ${label}: 放行不得写响应`)
    }
  }
})

test('每条路由注册点都必须接闸门:注释、空文件、只放副本一律不得绿', (t) => {
  // 1) 真实仓库:逐条注册点审计(例外只允许 REGISTRATION_EXCEPTIONS 精确命中的面)
  const real = audit(PACKAGES, REGISTRATION_EXCEPTIONS, realScan())
  assert.deepEqual(real.problems, [], real.problems.join('\n'))
  // 扫描包数不写死:它由"带了副本的包 + 直接注册过的包"推导而来,加减包自动适配
  assert.ok(real.scan.size > 0, '扫描器没有扫到任何包,扫描路径可能失效')
  const common = real.scan.get('dsh-common-tools')
  assert.ok(common !== undefined, 'common-tools 的 registerUpgrade 面必须纳入扫描')
  const upgrades = common.registrations.filter((registration) => registration.kind === 'upgrade')
  assert.equal(upgrades.length, 1, 'registerUpgrade 注册点必须被识别')
  assert.equal(upgrades[0].gated, true, 'upgrade handler 必须检查宿主授权并处理拒绝')
  assert.equal(upgrades[0].gatedByHandler, true, 'upgrade 面按 handler 体判定')
  const total = [...real.scan.values()].reduce((sum, result) => sum + result.registrations.length, 0)
  assert.ok(total >= 40, `注册点总数 ${total} 异常偏低,扫描器可能漏识别注册形态`)

  // 2) 负向自测:注释里只出现闸门名字 + 注册点未包装 → 必须报出来
  const tree = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'route-gate-scan-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const [path, text] of Object.entries(files)) {
      const full = join(root, path)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, text)
    }
    return root
  }
  const copyText = readFileSync(GATE_COPY, 'utf8')
  const commentOnly = tree({
    'fake/src/route-gate.mjs': copyText,
    'fake/src/index.js': `// 全部路由都经 withRouteGate / withHostGate / rejectUnadmitted 包装
// rejectNonJson(req, res) 挡跨站表单
export function apply(ctx) {
  ctx.webServer.register({ kind: 'exact', path: '/api/fake/x', handler: async (req, res) => { res.end('x') } })
  ctx.webServer.register({ kind: 'prefix', path: '/api/fake', handler: handleFake })
}
`,
  })
  const commented = audit(commentOnly, [])
  assert.equal(commented.scan.get('fake').registrations.length, 2, '注释里的名字不得吞掉注册点识别')
  assert.equal(commented.problems.filter((problem) => problem.includes('未接闸门')).length, 2, commented.problems.join('\n'))

  // 3) 空文件/只放副本 → 必须报"未找到任何路由注册"
  const empty = tree({
    'empty/src/route-gate.mjs': copyText,
    'empty/src/index.js': '',
  })
  const emptyAudit = audit(empty, [])
  assert.equal(emptyAudit.problems.length, 1)
  assert.match(emptyAudit.problems[0], /未找到任何路由注册/)

  // 4) 变量形态注册(把对象抽到变量再注册)→ 扫描器不得静默放过
  const indirect = tree({
    'indirect/src/route-gate.mjs': copyText,
    'indirect/src/index.js': `export function apply(ctx) {
  const routeConfig = { kind: 'exact', path: '/api/indirect', handler: handleIndirect }
  ctx.webServer.register(routeConfig)
}
`,
  })
  const indirectAudit = audit(indirect, [])
  assert.equal(indirectAudit.problems.filter((problem) => problem.includes('变量形态注册')).length, 1, indirectAudit.problems.join('\n'))

  // 5) 反向对照:真正包装过的注册点必须绿(闸门包装/闸门别名/三元选择三种形态)
  const wired = tree({
    'wired/src/route-gate.mjs': copyText,
    'wired/src/index.js': `import { withHostGate, withRouteGate } from './route-gate.mjs'
const gatedRoute = (method, handler) => withRouteGate(ctx, route(method, handler))
const gatedRegister = (route) => register({ ...route, handler: withRouteGate(ctx, route.handler) })
export function apply(ctx) {
  ctx.webServer.register({ kind: 'exact', path: '/a', handler: withRouteGate(ctx, handleA) })
  ctx.webServer.register({ kind: 'exact', path: '/b', handler: (write ? withRouteGate : withHostGate)(ctx, handleB) })
  ctx.webServer.register({ kind: 'exact', path: '/c', handler: gatedRoute('GET', handleC) })
  gatedRegister({ kind: 'exact', path: '/d', handler: handleD })
}
`,
  })
  const wiredAudit = audit(wired, [])
  assert.deepEqual(wiredAudit.problems, [], wiredAudit.problems.join('\n'))
  // 4 条业务注册 + gatedRegister 包装器内部那条 register({...withRouteGate}) 也算注册点
  assert.equal(wiredAudit.scan.get('wired').registrations.length, 5)

  // 同一文件同时注册已包装与未包装的简写处理器；没有副本也要能发现。
  const shorthand = audit(tree({
    'short/src/routes.mjs': `const server = ctx.get('webServer')
      const path = '/probe', handler = async () => {}
      server.register({ kind: 'exact', path, handler })
      server.register({ kind: 'exact', path, handler: withRouteGate(ctx, handler) })`,
  }), [])
  assert.deepEqual(shorthand.scan.get('short')?.registrations.map(r => r.gated), [false, true])
  assert.equal(shorthand.problems.length, 1)

  const shadowed = audit(tree({
    'shadow/src/routes.mjs': `function first() {
      const handler = withRouteGate(ctx, serveA)
      server.register({ path, handler: withRouteGate(ctx, serveA) })
    }
    function second() {
      const handler = serveB
      server.register({ path, handler })
    }
    function third(handler) {
      server.register({ path, handler })
      server.register({ path, handler: (write ? withRouteGate : raw)(ctx, handler) })
      server.register({ path, handler: withRouteGate(ctx, handler) || raw })
    }`,
  }), [])
  assert.deepEqual(shadowed.scan.get('shadow').registrations.map(r => r.gated), [true, false, false, false, false])

  for (const declaration of ['function', 'function*', 'async function']) {
    const duplicate = audit(tree({
      'duplicate/src/routes.mjs': `function first() {
        const gatedRoute = (method, handler) => withRouteGate(ctx, route(method, handler))
        server.register({ path, handler: gatedRoute(method, raw) })
      }
      function second() {
        ${declaration} gatedRoute(method, handler) { return handler }
        server.register({ path, handler: gatedRoute(method, raw) })
      }`,
    }), [])
    assert.deepEqual(duplicate.scan.get('duplicate').registrations.map(r => r.gated), [false, false], declaration)
  }

  // 旧式任意 catch 返回状态码不等于接了宿主闸门。
  const upgradeTree = (handlerBody) => tree({
    'upbus/src/index.js': `const admit = (req) => { try { return req.status } catch { return 403 } }
export function apply(ctx) {
  ctx.webServer.registerUpgrade({ path: '/bus', handler(req, socket) { ${handlerBody} } })
}
`,
  })
  const upgradeOff = audit(upgradeTree('socket.destroy()'), [])
  assert.equal(upgradeOff.problems.filter((problem) => problem.includes('未接闸门')).length, 1, upgradeOff.problems.join('\n'))
  const unrelated = audit(upgradeTree(`const rejection = admit(req)
    if (rejection !== undefined) { socket.destroy(); return }`), [])
  assert.equal(unrelated.problems.length, 1)
  for (const statement of ["hostRejection(ctx, req, 'http')", "hostRejection(ctx, req, 'upgrade')"]) {
    const ignored = audit(upgradeTree(`${statement}; socket.destroy()`), [])
    assert.equal(ignored.problems.length, 1)
  }
  const wrongTransport = audit(upgradeTree(`const status = hostRejection(ctx, req, 'http')
    if (status !== undefined) { socket.destroy(); return }`), [])
  assert.equal(wrongTransport.problems.length, 1)
  const upgradeWired = audit(upgradeTree(`const status = hostRejection(ctx, req, 'upgrade')
    if (status !== undefined) { socket.destroy(); return }`), [])
  assert.deepEqual(upgradeWired.problems, [], upgradeWired.problems.join('\n'))
})
