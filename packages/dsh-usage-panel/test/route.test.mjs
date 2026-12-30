// host 路由层最小测试:settings GET 的 pollArmed 形态(定时软依赖两形态)+ 写路由守卫全覆盖
// + accounts 损坏守卫。数据目录经 env 注入临时路径,须在 import src/index.js 之前设置。
// 通知接线路由测试在 notify.route.test.mjs(独立进程独立数据目录)。

import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'usage-route-'))
process.env.DSH_USAGE_PANEL_DATA_DIR = tempDir

const { apply, __test } = await import('../src/index.js')

test.after(async () => {
  delete process.env.DSH_USAGE_PANEL_DATA_DIR
  await rm(tempDir, { recursive: true, force: true })
})

// 宿主卸载即释放实例:effect 登记的 disposer 在用例结束时统一执行。否则旧实例的
// 在途读盘会跨到下个用例,撞上刚被 writeFile 截断的同名 accounts.json,读到空串按
// 损坏把文件备份移走,下一个用例的实例只拿到 ENOENT 的空配置
const created = []
afterEach(() => {
  for (const dispose of created.splice(0).reverse()) dispose()
})

function makeCtx({
  timerAvailable = true,
  timerServices = timerAvailable ? ['std:timer', 'timer'] : [],
  settingsValue = {},
  dshIm = undefined,
} = {}) {
  let value = settingsValue
  const routes = new Map()
  const disposers = []
  // 真实 tick 驱动:timer 桩捕获 interval 回调与周期,供用例手动触发;
  // 旧桩只 void 回调,导致 tick 零覆盖(A1 假绿)
  const intervals = []
  const injectedDeps = []
  const settingsService = {
    register() {},
    get: () => value,
    update: async (_ns, patch) => {
      value = { ...value, ...patch }
    },
  }
  const ctx = {
    // common-tools 安装读 fiber.entry.options.name;夹具显式带包名,不经预载桩也能跑
    fiber: { entry: { id: 'usage-panel', options: { name: '@mzzsfy/dsh-usage-panel' } } },
    get(name) {
      if (name === 'settings') return settingsService
      if (name === 'dshIm') return dshIm
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject(deps, fn) {
      injectedDeps.push([...deps])
      const timerName = deps.length === 1 ? deps[0] : null
      if ((timerName === 'std:timer' || timerName === 'timer') && !timerServices.includes(timerName)) return
      // timer 服务桩:模拟宿主 timer 激活后的 interval(返回 disposer 同官方契约)
      fn({
        settings: settingsService,
        interval: timerAvailable
          ? (intervalFn, ms) => {
              intervals.push({ fn: intervalFn, ms })
              return () => {}
            }
          : undefined,
      })
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  const dispose = () => {
    for (const fn of disposers.splice(0).reverse()) fn()
  }
  created.push(dispose)
  return { ctx, routes, intervals, injectedDeps, dispose }
}

async function waitFor(check, timeoutMs = 3000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('waitFor timeout')
}

// kimi 形态读数:5 小时窗 95% 已用 / 7 天窗 50%
const KIMI_BODY = {
  limits: [{ detail: { limit: 100, remaining: 5, resetTime: 'T1' } }],
  usage: { limit: 200, remaining: 100, resetTime: 'T2' },
}

function stubUpstream() {
  const control = { calls: 0, release: null }
  const original = globalThis.fetch
  control.restore = () => { globalThis.fetch = original }
  globalThis.fetch = () => {
    control.calls += 1
    return new Promise((resolve) => {
      control.release = () => resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(KIMI_BODY),
      })
    })
  }
  return control
}

function makeReq(method, { origin, contentType, body, host } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: host ?? 'localhost:3000' }
  if (origin !== undefined) req.headers.origin = origin
  if (contentType !== undefined) req.headers['content-type'] = contentType
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
      req.emit('end')
    })
  }
  return req
}

async function callHandler(handler, req) {
  const res = { status: null, payload: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.payload = JSON.parse(text) }
  await handler(req, res)
  return res
}

const call = (routes, path, req) => callHandler(routes.get(path), req)

test('settings:timer 服务激活时 pollArmed 为 true', async () => {
  const { ctx, routes } = makeCtx({ timerAvailable: true })
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/settings', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(res.payload.pollArmed, true)
})

test('settings:timer 服务名双代际兼容:同时等待 std:timer 与 timer', async () => {
  const { ctx, routes, injectedDeps, intervals } = makeCtx({ timerAvailable: true })
  apply(ctx)
  assert.ok(
    injectedDeps.some((deps) => deps.length === 1 && deps[0] === 'std:timer'),
    '0.4.0+ 宿主 timer 服务名为 std:timer',
  )
  assert.ok(
    injectedDeps.some((deps) => deps.length === 1 && deps[0] === 'timer'),
    '旧宿主 timer 服务名仍须等待',
  )
  const res = await call(routes, '/api/usage-panel/settings', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(res.payload.pollArmed, true)
  assert.equal(intervals.length, 1, '两代服务同时可用时只允许一个轮询 interval')
})

test('settings:仅新宿主 std:timer 可用时自动轮询照常武装', async () => {
  const { ctx, routes, intervals } = makeCtx({ timerServices: ['std:timer'] })
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/settings', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(res.payload.pollArmed, true)
  assert.equal(intervals.length, 1)
})

test('settings:仅旧宿主 timer 可用时自动轮询照常武装', async () => {
  const { ctx, routes, intervals } = makeCtx({ timerServices: ['timer'] })
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/settings', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(res.payload.pollArmed, true)
  assert.equal(intervals.length, 1)
})

// 启动即预载配置:tick 驱动自动查询的先决条件——懒加载形态下宿主重启后
// 到首个面板请求之间 config 为 null,tick 空转,自动查询静默停摆
test('settings:timer 激活即预载配置(tick 不因 config 空窗停摆)', async () => {
  const { ctx, routes } = makeCtx({ timerAvailable: true })
  apply(ctx)
  // ensureConfig 异步读盘;await 一拍微任务让它完成
  await new Promise((resolve) => setImmediate(resolve))
  const res = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.ok(Array.isArray(res.payload.accounts), '配置已载入内存,轮询具备调度对象')
})

test('A1 tick 真实回调:到点查询命中上游、queriedAt 落盘、history 生成,在途重入被拦', async () => {
  // Given 启动前已有配置(验证 apply 预载路径,而非面板请求后才懒加载)
  await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
    version: 1,
    accounts: [{ id: 'acct-tick', name: '轮询账号', type: 'kimi', apiKey: 'sk-test' }],
  }), 'utf8')
  const { ctx, routes, intervals } = makeCtx({ timerAvailable: true })
  apply(ctx)
  assert.equal(intervals.length, 1, 'timer 激活必须武装一个轮询 interval')
  const fetchControl = stubUpstream()
  try {
    // When 手动触发真实 tick:配置预载完成前空转,完成后必须到点查询
    await waitFor(() => {
      intervals[0].fn()
      return fetchControl.calls > 0
    })
    assert.equal(fetchControl.calls, 1, 'tick 必须真的发起上游查询,而非空转')
    // 首个 tick 仍在途:再次触发必须被 pollInFlight 拦住
    intervals[0].fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fetchControl.calls, 1, '在途重入不得再次打上游')

    fetchControl.release()
    const saved = await waitFor(async () => {
      try {
        const parsed = JSON.parse(await readFile(join(tempDir, 'accounts.json'), 'utf8'))
        return parsed.accounts[0].last?.queriedAt ? parsed : null
      } catch {
        return null
      }
    })
    // Then last.queriedAt 随配置持久化(重启后调度不丢基线)
    assert.equal(typeof saved.accounts[0].last.queriedAt, 'number')
    assert.equal(saved.accounts[0].last.ok, true)
    // Then 成功读数生成历史序列(历史落盘先于配置落盘发生,此处必已存在)
    const historyRes = await call(routes, '/api/usage-panel/history', makeReq('GET'))
    assert.equal(historyRes.status, 200)
    assert.ok(
      Object.keys(historyRes.payload.sequences).some((key) => key.startsWith('acct-tick:')),
      'tick 查询成功必须生成历史序列',
    )
  } finally {
    fetchControl.restore()
  }
})

test('settings:timer 服务缺失时 pollArmed 为 false(降级可见)', async () => {
  const { ctx, routes } = makeCtx({ timerAvailable: false })
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/settings', makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(res.payload.pollArmed, false)
})

test('settings:写方法已收缩,POST 405 不再接受间隔设置', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/settings', makeReq('POST', {
    contentType: 'application/json',
    origin: 'http://localhost:3000',
    body: '{"pollIntervalSec":60}',
  }))
  assert.equal(res.status, 405)
})

// 写路由守卫全覆盖:POST 路由的跨源与 content-type 守卫逐路由验证,
// 防 drive-by 简单请求改写账号配置(含注入攻击者端点账号);POST-only 路由 GET 必须 405
// (GET 无守卫,放行即给跨站 <img src> 驱动测试通道外发的面)。
test('守卫:全部 POST 路由拒绝跨源与非 JSON,POST-only 路由拒绝 GET', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const dualPaths = [
    '/api/usage-panel/accounts',
    '/api/usage-panel/notify-config',
  ]
  const postOnlyPaths = [
    '/api/usage-panel/query',
    '/api/usage-panel/test-webhook',
    '/api/usage-panel/test-im',
  ]
  for (const path of [...dualPaths, ...postOnlyPaths]) {
    const cross = await call(routes, path, makeReq('POST', {
      origin: 'http://evil.example',
      contentType: 'application/json',
      body: '{"accounts":[]}',
    }))
    assert.equal(cross.status, 403, path + ' 跨源未拒')
    const nonJson = await call(routes, path, makeReq('POST', {
      origin: 'http://localhost:3000',
      contentType: 'text/plain',
      body: '{"accounts":[]}',
    }))
    assert.equal(nonJson.status, 400, path + ' 非 JSON 未拒')
    assert.match(nonJson.payload.error, /content-type/, path + ' 400 须出自守卫层而非业务校验')
  }
  for (const path of postOnlyPaths) {
    const get = await call(routes, path, makeReq('GET'))
    assert.equal(get.status, 405, path + ' POST-only 路由放行了 GET')
  }
  const read = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.equal(read.status, 200, 'GET 读路由放行')
})

test('accounts:损坏配置文件拒绝一切写入,放回合法文件后才恢复', async () => {
  await writeFile(join(tempDir, 'accounts.json'), '{broken', 'utf8')
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const first = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json',
    body: '{"accounts":[]}',
  }))
  assert.equal(first.status, 400)
  assert.match(first.payload.error, /损坏/)
  // 坏文件已备份;损坏态保持,不因备份移走(ENOENT)自动解除
  const get = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.equal(get.status, 200)
  assert.deepEqual(get.payload.accounts, [])
  const second = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json',
    body: '{"accounts":[]}',
  }))
  assert.equal(second.status, 400, '损坏态必须拒写一切写入,不只挡一次')
  // 用户放回合法文件:重读成功解除损坏,写入恢复
  await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [] }), 'utf8')
  const save = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json',
    body: '{"accounts":[{"id":"acct-r","type":"custom"}]}',
  }))
  assert.equal(save.status, 200, '合法文件恢复后写入恢复')
})

test('已卸载实例的在途读盘不得备份移走现行配置', async () => {
  await writeFile(join(tempDir, 'accounts.json'), '{broken', 'utf8')
  const { ctx, routes, dispose } = makeCtx()
  apply(ctx)
  const accountsGet = routes.get('/api/usage-panel/accounts')
  // 实例刚装上就卸载(宿主热重载/下一个用例),预载读盘仍在途
  dispose()
  // 同一次读盘经路由 await 落地,不用等时间:GET 的 ensureConfig 共享同一在途 load
  const res = await callHandler(accountsGet, makeReq('GET'))
  assert.equal(res.status, 200)
  assert.equal(await readFile(join(tempDir, 'accounts.json'), 'utf8'), '{broken', '已卸载实例无权把现行配置当损坏备份移走')
  await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [] }), 'utf8')
})

test('守卫:content-type 精确匹配,JSON.parse 错误回固定中文', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  // 子串包含 application/json 但媒体类型不是 JSON:必须拒绝
  const trick = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'text/plain; application/json',
    body: '{"accounts":[]}',
  }))
  assert.equal(trick.status, 400)
  assert.match(trick.payload.error, /content-type/)
  // 合法 JSON 媒体类型但体损坏:固定中文,不回传 JSON.parse 英文原文
  const malformed = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json; charset=utf-8',
    body: '{"accounts": [',
  }))
  assert.equal(malformed.status, 400)
  assert.equal(malformed.payload.error, '请求体必须是合法 JSON')
})

// U5:写路由接入共享 withRouteGate —— 同源比对大小写不敏感(旧本地实现比较原始 host 串)
test('守卫:Host 头部大写仍按同源放行(共享网关大小写不敏感)', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const res = await call(routes, '/api/usage-panel/query', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json',
    body: '{"id":"missing"}',
  }))
  // 业务侧账号不存在 → 400;关键是不被跨源守卫误拒为 403
  assert.equal(res.status, 400)
  const upper = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', {
    origin: 'http://LOCALHOST:3000',
    contentType: 'application/json',
    body: '{}',
    host: 'LOCALHOST:3000',
  }))
  assert.equal(upper.status, 200)
})

// U8:读体超限不 destroy 连接,413 经真实 socket 送回(旧实现 destroy 后连接重置)
test('读体超限:真实 socket 收到 413 而非连接重置', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url, 'http://localhost').pathname)
    if (!handler) {
      res.writeHead(404)
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  try {
    const oversized = 'x'.repeat(300 * 1024)
    const response = await fetch(origin + '/api/usage-panel/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ id: 'acct-body', pad: oversized }),
    })
    assert.equal(response.status, 413)
    assert.match((await response.json()).error, /超过上限/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('读体被客户端中断:以 400 结束,不悬挂', async () => {
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const req = makeReq('POST', { origin: 'http://localhost:3000', contentType: 'application/json' })
  const res = { status: null, payload: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.payload = JSON.parse(text) }
  const settled = routes.get('/api/usage-panel/query')(req, res)
  process.nextTick(() => req.emit('aborted'))
  await settled
  assert.equal(res.status, 400)
  assert.match(res.payload.error, /中断/)
})

test('套餐提供商:OpenCode Go/ZenMux/Ollama/MiMo/OpenKodo 按默认端点查询并解析', async () => {
  const cases = [
    {
      type: 'opencode',
      id: 'acct-provider-opencode',
      url: 'https://opencode.ai/zen/go/v1/usage',
      body: {
        usage: {
          rolling: { percent: 10, resetsAt: '2026-12-24T22:00:00.000Z' },
          weekly: { percent: 20 },
          monthly: { percent: 30 },
        },
      },
      expected: [['5小时', 10], ['7天', 20], ['月度', 30]],
    },
    {
      type: 'zenmux',
      id: 'acct-provider-zenmux',
      url: 'https://zenmux.ai/api/v1/management/subscription/detail',
      body: {
        success: true,
        data: {
          plan: { tier: 'pro' },
          quota_5_hour: { usage_percentage: 0.35 },
          quota_7_day: { usage_percentage: 0.82 },
        },
      },
      expected: [['5小时', 35], ['7天', 82]],
    },
    {
      type: 'ollama',
      id: 'acct-provider-ollama',
      url: 'https://ollama.com/api/balance',
      body: {
        included: {
          balance_usd: 4,
          allowance_usd: 10,
          period: { until: '2027-01-01T00:00:00.000Z' },
        },
      },
      expected: [['月度', 60]],
    },
    {
      type: 'mimo',
      id: 'acct-provider-mimo',
      url: 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan',
      body: {
        quota: { total_credits: 1000, used_credits: 250 },
        period: { end_at: '2027-01-01 00:00:00' },
      },
      expected: [['本期', 25]],
    },
    {
      type: 'openkodo',
      id: 'acct-provider-openkodo',
      url: 'https://api.openkodo.ai/api/plugin/usage',
      body: {
        plan: 'Pro',
        credits_included_micros: 250000000,
        plan_used_pct: 19.3,
        window_5h_used_pct: 94.4,
        window_7d_used_pct: 38.6,
        resets_5h_at: '2026-11-30T16:11:44Z',
        resets_7d_at: '0001-01-01T00:00:00Z',
        period_end: '2026-12-30T10:02:22Z',
      },
      expected: [['5小时', 94.4], ['7天', 38.6], ['月度', 19.3]],
    },
  ]
  const original = globalThis.fetch
  try {
    for (const item of cases) {
      await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
        version: 1,
        accounts: [{ id: item.id, name: '套餐' + item.type, type: item.type, apiKey: 'sk-provider' }],
      }), 'utf8')
      const { ctx, routes } = makeCtx()
      apply(ctx)
      const calls = []
      globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init })
        return { ok: true, status: 200, text: async () => JSON.stringify(item.body) }
      }
      const res = await call(routes, '/api/usage-panel/query', makeReq('POST', {
        origin: 'http://localhost:3000',
        contentType: 'application/json',
        body: JSON.stringify({ id: item.id }),
      }))
      assert.equal(res.status, 200, item.type + ' 查询请求失败: ' + JSON.stringify(res.payload))
      assert.equal(res.payload.ok, true, item.type + ' 查询应成功')
      assert.equal(calls.length, 1, item.type + ' 应请求一次')
      assert.equal(calls[0].url, item.url, item.type + ' 默认端点不符')
      assert.equal(calls[0].init.method, 'GET', item.type + ' 必须使用 GET')
      assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-provider', item.type + ' 必须使用 Bearer Key')
      assert.deepEqual(
        res.payload.account.last.reading.windows.map((win) => [win.label, win.utilization]),
        item.expected,
        item.type + ' 窗口读数不符',
      )
    }
  } finally {
    globalThis.fetch = original
  }
})

test('套餐提供商:Command Code 按控制面四步查询并解析窗口', async () => {
  const original = globalThis.fetch
  try {
    await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
      version: 1,
      accounts: [{
        id: 'acct-provider-commandcode',
        name: 'Command Code',
        type: 'commandcode',
        apiKey: 'sk-command',
      }],
    }), 'utf8')
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const bodies = [
      { success: true, user: { id: 'u-1' }, org: { id: 'org-1' } },
      {
        credits: {
          monthlyCredits: 70,
          purchasedCredits: 0,
          freeCredits: 0,
        },
        windowLimits: {
          limited: true,
          fiveHour: { used: 0, cap: 14, resetAt: 0 },
          weekly: { used: 0, cap: 35, resetAt: 0 },
        },
      },
      {
        success: true,
        data: {
          status: 'active',
          currentPeriodStart: '2026-09-13T01:01:27.000Z',
          currentPeriodEnd: '2026-10-13T01:01:27.000Z',
          planId: 'individual-goat',
        },
      },
      { totalCost: 0, periodBasis: 'billing-period' },
    ]
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      const body = bodies[calls.length - 1]
      if (body === undefined) throw new Error('Unexpected Command Code request')
      return { ok: true, status: 200, text: async () => JSON.stringify(body) }
    }

    const res = await call(routes, '/api/usage-panel/query', makeReq('POST', {
      origin: 'http://localhost:3000',
      contentType: 'application/json',
      body: JSON.stringify({ id: 'acct-provider-commandcode' }),
    }))
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, true)
    assert.deepEqual(calls.map((item) => item.url), [
      'https://api.commandcode.ai/alpha/whoami?limits=1',
      'https://api.commandcode.ai/alpha/billing/credits?orgId=org-1',
      'https://api.commandcode.ai/alpha/billing/subscriptions?orgId=org-1',
      'https://api.commandcode.ai/alpha/usage/summary?since=2026-09-13T01%3A01%3A27.000Z&orgId=org-1',
    ])
    for (const item of calls) {
      assert.equal(item.init.method, 'GET')
      assert.equal(item.init.headers.Authorization, 'Bearer sk-command')
      assert.equal(item.init.headers.Accept, 'application/json')
    }
    assert.deepEqual(
      res.payload.account.last.reading.windows.map((win) => [win.label, win.utilization, win.resetsAt]),
      [
        ['5小时', 0, null],
        ['7天', 0, null],
        ['月度', 0, '2026-10-13T01:01:27.000Z'],
      ],
    )
  } finally {
    globalThis.fetch = original
  }
})

test('套餐提供商:Command Code 推理后缀基础地址归一为控制面根地址', () => {
  assert.equal(
    __test.commandCodeBase({ baseUrl: 'https://api.commandcode.ai/provider' }),
    'https://api.commandcode.ai',
  )
  assert.equal(
    __test.commandCodeBase({ baseUrl: 'https://api.commandcode.ai/provider/v1/' }),
    'https://api.commandcode.ai',
  )
  assert.equal(__test.commandCodeBase({ baseUrl: '' }), 'https://api.commandcode.ai')
  assert.throws(() => __test.commandCodeBase({ baseUrl: 'not a url' }), /基础地址无效/)
})

test('套餐提供商:火山方舟 Coding Plan 用 AK/SK 签名 POST 并解析窗口', async () => {
  const original = globalThis.fetch
  try {
    await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
      version: 1,
      accounts: [{
        id: 'acct-provider-volcengine',
        name: '火山方舟',
        type: 'volcengine',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
        apiKey: 'AKLTtest',
        apiSecret: 'secretkey',
      }],
    }), 'utf8')
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ResponseMetadata: { RequestId: 'req-1' },
          Result: {
            Status: 'Running',
            QuotaUsage: [
              { Level: 'session', Percent: 0, ResetTimestamp: -1 },
              { Level: 'weekly', Percent: 1.672568, ResetTimestamp: 1782057600 },
              { Level: 'monthly', Percent: 0.836284, ResetTimestamp: 1784303999 },
            ],
          },
        }),
      }
    }

    const res = await call(routes, '/api/usage-panel/query', makeReq('POST', {
      origin: 'http://localhost:3000',
      contentType: 'application/json',
      body: JSON.stringify({ id: 'acct-provider-volcengine' }),
    }))
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, true)
    assert.equal(calls.length, 1)
    const requestUrl = new URL(calls[0].url)
    assert.equal(requestUrl.origin + requestUrl.pathname, 'https://open.volcengineapi.com/')
    assert.equal(requestUrl.searchParams.get('Action'), 'GetCodingPlanUsage')
    assert.equal(requestUrl.searchParams.get('Region'), 'cn-beijing')
    assert.equal(requestUrl.searchParams.get('Version'), '2024-01-01')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json; charset=utf-8')
    assert.equal(
      calls[0].init.headers['X-Content-Sha256'],
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    assert.match(calls[0].init.headers['X-Date'], /^\d{8}T\d{6}Z$/)
    assert.match(
      calls[0].init.headers.Authorization,
      /^HMAC-SHA256 Credential=AKLTtest\/\d{8}\/cn-beijing\/ark\/request, SignedHeaders=host;x-date;x-content-sha256;content-type, Signature=[0-9a-f]{64}$/,
    )
    assert.equal(calls[0].init.body, undefined)
    assert.deepEqual(
      res.payload.account.last.reading.windows.map((win) => [win.label, win.utilization]),
      [['5小时', 0], ['7天', 1.6726], ['月度', 0.8363]],
    )
  } finally {
    globalThis.fetch = original
  }
})

test('套餐提供商:火山方舟错误信封可读、脱敏,空错误信封不误报', async () => {
  const original = globalThis.fetch
  try {
    await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
      version: 1,
      accounts: [{
        id: 'acct-provider-volc-error',
        name: '火山方舟错误',
        type: 'volcengine',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
        apiKey: 'AKLTtest',
        apiSecret: 'secretkey',
      }],
    }), 'utf8')
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const query = () => call(routes, '/api/usage-panel/query', makeReq('POST', {
      origin: 'http://localhost:3000',
      contentType: 'application/json',
      body: JSON.stringify({ id: 'acct-provider-volc-error' }),
    }))

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ResponseMetadata: { Error: { Code: 'InvalidAuthorization', Message: 'bad signature AKLTtest secretkey' } },
      }),
    })
    const errored = await query()
    assert.equal(errored.status, 200)
    assert.equal(errored.payload.ok, false)
    assert.match(errored.payload.account.last.error, /火山方舟接口返回错误/)
    assert.match(errored.payload.account.last.error, /InvalidAuthorization/)
    assert.doesNotMatch(JSON.stringify(errored.payload), /AKLTtest|secretkey/)

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ Error: { Code: 'AccessDenied', Message: 'denied' } }),
    })
    const topError = await query()
    assert.equal(topError.payload.ok, false)
    assert.match(topError.payload.account.last.error, /AccessDenied/)

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ResponseMetadata: { Error: {} },
        Result: { QuotaUsage: [{ Level: 'session', Percent: 12.5, ResetTimestamp: 0 }] },
      }),
    })
    const emptyError = await query()
    assert.equal(emptyError.payload.ok, true)
    assert.deepEqual(
      emptyError.payload.account.last.reading.windows,
      [{ label: '5小时', utilization: 12.5, resetsAt: null }],
    )
  } finally {
    globalThis.fetch = original
  }
})

test('套餐提供商:Command Code 顶层错误响应中止后续请求', async () => {
  const original = globalThis.fetch
  try {
    await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
      version: 1,
      accounts: [{
        id: 'acct-provider-commandcode-error',
        name: 'Command Code 错误',
        type: 'commandcode',
        apiKey: 'sk-command',
      }],
    }), 'utf8')
    const { ctx, routes } = makeCtx()
    apply(ctx)
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ error: { message: 'denied' } }),
      }
    }
    const res = await call(routes, '/api/usage-panel/query', makeReq('POST', {
      origin: 'http://localhost:3000',
      contentType: 'application/json',
      body: JSON.stringify({ id: 'acct-provider-commandcode-error' }),
    }))
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, false)
    assert.match(res.payload.account.last.error, /denied/)
    assert.equal(calls.length, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('账号保存换凭据或切平台后旧 last.error 不泄漏旧凭据', async () => {
  const oldSame = 'legacy-same-type-credential-0001'
  const oldCross = 'legacy-cross-type-credential-0002'
  await writeFile(join(tempDir, 'accounts.json'), JSON.stringify({
    version: 1,
    accounts: [
      {
        id: 'acct-last-same', name: '同平台换 Key', type: 'kimi', apiKey: oldSame,
        last: { ok: false, error: '上游拒绝 ' + oldSame, queriedAt: 1 },
      },
      {
        id: 'acct-last-cross', name: '跨平台换 Key', type: 'kimi', apiKey: oldCross,
        last: { ok: false, error: '上游拒绝 ' + oldCross, queriedAt: 1 },
      },
    ],
  }), 'utf8')
  const { ctx, routes } = makeCtx()
  apply(ctx)
  const before = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.equal(before.status, 200)
  assert.equal(before.payload.accounts.length, 2)
  const payload = {
    accounts: before.payload.accounts.map((account) => account.id === 'acct-last-same'
      ? { ...account, apiKey: 'fresh-same-type-credential' }
      : { ...account, type: 'deepseek', apiKey: 'fresh-cross-type-credential' }),
    revision: before.payload.revision,
  }
  const saved = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    origin: 'http://localhost:3000',
    contentType: 'application/json',
    body: payload,
  }))
  assert.equal(saved.status, 200, JSON.stringify(saved.payload))
  assert.equal(JSON.stringify(saved.payload).includes(oldSame), false)
  assert.equal(JSON.stringify(saved.payload).includes(oldCross), false)
  const after = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.equal(after.status, 200)
  assert.equal(JSON.stringify(after.payload).includes(oldSame), false)
  assert.equal(JSON.stringify(after.payload).includes(oldCross), false)
  const disk = JSON.parse(await readFile(join(tempDir, 'accounts.json'), 'utf8'))
  assert.equal(JSON.stringify(disk).includes(oldSame), false)
  assert.equal(JSON.stringify(disk).includes(oldCross), false)
})
