// 通知接线路由测试:查询评估入投影 / 凭据脱敏 / 配置校验 / 真实投递结果 / 账号 notify 归一。
// 数据目录经 env 注入临时路径,须在 import src/index.js 之前设置(模块顶层求值)。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { busStub, resetBusStub } from './_mocks.common-tools.mjs'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'usage-notify-route-'))
process.env.DSH_USAGE_PANEL_DATA_DIR = tempDir

const { apply } = await import('../src/index.js')

after(async () => {
  delete process.env.DSH_USAGE_PANEL_DATA_DIR
  await rm(tempDir, { recursive: true, force: true })
})

const NOTIFY_ON = { notify: { enabled: true, quotaThresholdPct: 50 } }

function makeCtx({ settingsValue = {}, dshIm = undefined, beforeSettingsUpdate } = {}) {
  let value = settingsValue
  const routes = new Map()
  resetBusStub()
  const published = busStub.published
  const settingsService = {
    register() {},
    get: () => value,
    update: async (_ns, patch) => {
      if (beforeSettingsUpdate) await beforeSettingsUpdate(patch)
      value = { ...value, ...patch }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'settings') return settingsService
      if (name === 'dshIm') return dshIm
      return undefined
    },
    effect(fn) {
      fn()
    },
    inject(_deps, fn) {
      fn({ settings: settingsService, interval: () => {} })
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  return { ctx, routes, published }
}

function makeReq(method, body, extraHeaders = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = { host: 'localhost:3000', ...extraHeaders }
  if (body !== undefined) {
    if (req.headers['content-type'] === undefined) req.headers['content-type'] = 'application/json'
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    process.nextTick(() => {
      req.emit('data', Buffer.from(text))
      req.emit('end')
    })
  }
  return req
}

async function call(routes, path, req) {
  if (req.url === undefined) req.url = path
  const res = { status: null, payload: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.payload = text ? JSON.parse(text) : null }
  await routes.get(path.split('?')[0])(req, res)
  return res
}

// kimi 形态响应:5 小时窗 utilization 95,7 天窗 75。
const KIMI_BODY = {
  limits: [{ detail: { limit: 100, remaining: 5, resetTime: 'T1' } }],
  usage: { limit: 200, remaining: 50, resetTime: 'T2' },
}

async function saveKimiAccount(routes) {
  return call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    accounts: [{ id: 'acct-1', name: '账号K', type: 'kimi', apiKey: 'sk-test' }],
  }))
}

test('评估接线: 查询成功后越阈窗口产生事件并进入投影', async () => {
  // Given 全局通知启用阈值 50, 已保存 kimi 账号, 平台接口桩返回超阈读数
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/usages')) return { ok: true, text: async () => JSON.stringify(KIMI_BODY) }
    throw new Error('unexpected url: ' + url)
  }
  try {
    await saveKimiAccount(routes)
    // When 手动查询该账号
    const queryRes = await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    // Then 查询成功
    assert.equal(queryRes.status, 200)
    assert.equal(queryRes.payload.ok, true)
    // When 读取通知投影
    const notifyRes = await call(routes, '/api/usage-panel/notifications', makeReq('GET'))
    // Then 两个越阈窗口各产生一条 quota 事件
    assert.equal(notifyRes.status, 200)
    assert.equal(notifyRes.payload.units.length, 2)
    assert.equal(notifyRes.payload.units[0].kind, 'quota')
    assert.match(notifyRes.payload.units[0].text, /账号K/)
  } finally {
    globalThis.fetch = original
  }
})

test('评估接线: 全局通知关闭时查询不产生事件', async () => {
  // Given 通知总开关关闭
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: false, quotaThresholdPct: 50 } } })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(KIMI_BODY) })
  try {
    await saveKimiAccount(routes)
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    const notifyRes = await call(routes, '/api/usage-panel/notifications', makeReq('GET'))
    // Then 投影为空
    assert.equal(notifyRes.payload.units.length, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('评估接线: 斜率阈值经设置生效, 10 分钟升幅超阈进入投影', async () => {
  // Given 通知启用且配置 10 分钟用量斜率阈值, 账号首轮利用率 10%
  const { ctx, routes } = makeCtx({
    settingsValue: { notify: { enabled: true, quotaThresholdPct: 100, quotaSlope10mPct: 10 } },
  })
  apply(ctx)
  const originalFetch = globalThis.fetch
  const originalNow = Date.now
  const base = originalNow()
  let utilization = 10
  globalThis.fetch = async () => ({
    ok: true,
    text: async () => JSON.stringify({
      limits: [{ detail: { limit: 100, remaining: 100 - utilization, resetTime: 'T1' } }],
      usage: { limit: 200, remaining: 150, resetTime: 'T2' },
    }),
  })
  try {
    await saveKimiAccount(routes)
    Date.now = () => base
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    // When 10 分钟后利用率升到 25%
    utilization = 25
    Date.now = () => base + 10 * 60 * 1000
    const queryRes = await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    // Then 查询成功且投影中出现 5 小时窗的斜率事件
    assert.equal(queryRes.status, 200)
    assert.equal(queryRes.payload.ok, true)
    const notifyRes = await call(routes, '/api/usage-panel/notifications', makeReq('GET'))
    assert.equal(notifyRes.payload.units.length, 1)
    const event = notifyRes.payload.units[0]
    assert.equal(event.kind, 'quota-slope')
    assert.equal(event.label, '5小时')
    assert.equal(event.detail.value, 15)
    assert.equal(event.detail.window, '10m')
  } finally {
    globalThis.fetch = originalFetch
    Date.now = originalNow
  }
})

test('评估接线: custom 账号 extract 规则驱动 balance 读数全链路(分发/评估/历史)', async () => {
  // Given 通知启用且余额阈值 50;custom 账号 extract.remaining 指向响应字段,值 30 越阈
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: true, balanceThreshold: 50 } } })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    // URL 负向校验:锁定请求端点确实来自 account.custom.url
    if (String(url) === 'https://gw.example.com/quota') return { ok: true, text: async () => JSON.stringify({ data: { left: 30, budget: 100 } }) }
    throw new Error('unexpected url: ' + url)
  }
  try {
    await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
      accounts: [{
        id: 'acct-c',
        name: '自定义',
        type: 'custom',
        custom: {
          url: 'https://gw.example.com/quota',
          extract: { remaining: 'data.left', maxBudget: 'data.budget', unit: 'CNY' },
        },
      }],
    }))
    // When 手动查询
    const queryRes = await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-c' }))
    // Then 查询成功且读数形态为 balance 联合(extract 真实进入解析器)
    assert.equal(queryRes.status, 200)
    assert.equal(queryRes.payload.ok, true)
    const reading = queryRes.payload.account.last.reading
    assert.equal(reading.kind, 'balance')
    assert.deepEqual(reading.entries, [{ currency: 'CNY', remaining: 30, total: 100, used: null }])
    // And 余额越阈产生 balance 事件(评估链按 kind 判别生效)
    const notifyRes = await call(routes, '/api/usage-panel/notifications', makeReq('GET'))
    assert.equal(notifyRes.payload.units.length, 1)
    assert.equal(notifyRes.payload.units[0].kind, 'balance')
    assert.match(notifyRes.payload.units[0].text, /自定义/)
    // And 历史采样落 balance 序列(采样链按 kind 判别生效)
    const historyRes = await call(routes, '/api/usage-panel/history', makeReq('GET'))
    assert.ok(historyRes.payload.sequences['acct-c:balance:CNY'], 'balance 序列按币种落点')
  } finally {
    globalThis.fetch = original
  }
})

test('notify-config: GET 只回显 webhook 已配置标记,不回传地址', async () => {
  // Given 已配置 webhook 的 settings
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: true, webhookUrl: 'https://hooks.example.com/private' } } })
  apply(ctx)
  // When 读取通知配置
  const res = await call(routes, '/api/usage-panel/notify-config', makeReq('GET'))
  // Then 地址不出现,仅布尔标记
  assert.equal(res.status, 200)
  assert.equal(res.payload.notify.webhookConfigured, true)
  assert.equal('webhookUrl' in res.payload.notify, false)
  assert.equal(JSON.stringify(res.payload).includes('hooks.example.com'), false)
  assert.equal(res.payload.imAvailable, false)
})

test('notify-config: 非法补丁 400, 合法补丁合并生效', async () => {
  // Given 合法 ctx,已配置 webhook
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: true, webhookUrl: 'https://hooks.example.com/keep' } } })
  apply(ctx)
  // When 提交越界阈值
  const bad = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { quotaThresholdPct: 0 }))
  // Then 拒绝
  assert.equal(bad.status, 400)
  // When 提交合法补丁(仅改阈值与余额阈值)
  const good = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { quotaThresholdPct: 80, balanceThreshold: 20 }))
  // Then 生效且未提供的键保持原值(部分补丁不得清掉已存 webhook)
  assert.equal(good.status, 200)
  const view = await call(routes, '/api/usage-panel/notify-config', makeReq('GET'))
  assert.equal(view.payload.notify.quotaThresholdPct, 80)
  assert.equal(view.payload.notify.balanceThreshold, 20)
  assert.equal(view.payload.notify.enabled, true)
  assert.equal(view.payload.notify.webhookConfigured, true, '未提供的键保持原值(已配置 webhook 不被清掉)')
})

test('notify-config: 并发 POST 串行化读改写, 先写不被后写基于旧快照覆盖', async () => {
  // Given 慢写 settings.update(可控闸门队列,落盘真实发生),初始通知关闭
  const gates = []
  const writes = []
  const beforeSettingsUpdate = async (patch) => {
    writes.push(patch)
    await new Promise((resolve) => gates.push(resolve))
  }
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: false, balanceThreshold: 20 } }, beforeSettingsUpdate })
  apply(ctx)
  // When 启用通知(写1)与保存阈值(写2)并发提交
  const waitForGate = () => new Promise((resolve) => {
    const poll = () => { gates.length === 1 ? resolve() : setImmediate(poll) }
    poll()
  })
  const enable = call(routes, '/api/usage-panel/notify-config', makeReq('POST', { enabled: true }))
  await waitForGate()
  const threshold = call(routes, '/api/usage-panel/notify-config', makeReq('POST', { balanceThreshold: 5 }))
  // Then 两写按提交序串行落盘:写2 须在写1 完成后才进入读改写(闸门二次出现),
  // 且基于含 enabled=true 的快照合并
  gates.shift()()
  await waitForGate()
  gates.shift()()
  // 两写均已放闸,完成序颠倒也不影响断言(读快照序已由串行链锁定)
  const [enableRes, thresholdRes] = await Promise.all([enable, threshold])
  assert.equal(enableRes.status, 200)
  assert.equal(thresholdRes.status, 200)
  assert.equal(writes.length, 2)
  assert.equal(writes[0].notify.enabled, true)
  assert.equal(writes[1].notify.enabled, true, '写2 读改写须含写1 的 enabled=true')
  assert.equal(writes[1].notify.balanceThreshold, 5)
})

test('notify-config: 单次写失败不阻塞后续写, 失败响应 400 且错误可见', async () => {
  // Given settings.update 首次失败
  let calls = 0
  const flakyBefore = async () => {
    calls += 1
    if (calls === 1) throw new Error('disk full')
  }
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: false } }, beforeSettingsUpdate: flakyBefore })
  apply(ctx)
  // When 第一次写失败后第二次写
  const first = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { enabled: true }))
  const second = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { enabled: true }))
  // Then 首写 400 携带原因, 次写成功生效
  assert.equal(first.status, 400)
  assert.match(first.payload.error, /disk full/)
  assert.equal(second.status, 200)
  assert.equal(calls, 2)
})

test('test-webhook: 返回真实投递结果而非谎报成功', async () => {
  // Given webhook 已配置, fetch 桩标记调用
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: true, webhookUrl: 'https://hooks.example.com/hook' } } })
  apply(ctx)
  const original = globalThis.fetch
  let captured = null
  globalThis.fetch = async (url, options) => {
    captured = { url: String(url), body: JSON.parse(options.body) }
    return { ok: true, status: 200 }
  }
  try {
    // When 触发测试投递
    const res = await call(routes, '/api/usage-panel/test-webhook', makeReq('POST', {}, { origin: 'http://localhost:3000' }))
    // Then 返回真实结果且 payload 发往配置地址
    assert.equal(res.status, 200)
    assert.equal(res.payload.ok, true)
    assert.match(captured.url, /hooks\.example\.com\/hook/)
    assert.match(captured.body.text, /测试/)
  } finally {
    globalThis.fetch = original
  }
})

test('test-im: dsh-im 缺失如实降级, 在场时逐目标返回结果', async () => {
  // Given dsh-im 未安装
  const off = makeCtx({ settingsValue: NOTIFY_ON })
  apply(off.ctx)
  const offRes = await call(off.routes, '/api/usage-panel/test-im', makeReq('POST', {}, { origin: 'http://localhost:3000' }))
  // Then 返回失败并注明未安装
  assert.equal(offRes.payload.ok, false)
  assert.match(offRes.payload.detail, /未安装/)

  // Given dsh-im 在场且已配置一个投递目标
  const sent = []
  const dshIm = { send: async (botId, targetId, text) => { sent.push({ botId, targetId, text }) } }
  const on = makeCtx({ settingsValue: { notify: { enabled: true, imTargets: [{ botId: 'wx_a', targetId: 'owner' }] } }, dshIm })
  apply(on.ctx)
  // When 触发测试投递
  const onRes = await call(on.routes, '/api/usage-panel/test-im', makeReq('POST', {}, { origin: 'http://localhost:3000' }))
  // Then 真实送达且结果逐目标可见
  assert.equal(onRes.payload.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].botId, 'wx_a')
})

test('账号保存: notify 覆盖字段归一, 非法键剔除', async () => {
  // Given 带混合 notify 字段与非法值的账号
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  // When 保存
  const res = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    accounts: [{ id: 'acct-1', name: '账号K', type: 'kimi', apiKey: 'sk-test', notify: { quotaThresholdPct: 70, junk: 1, resetNotice: 'x' } }],
  }))
  // Then 响应与落盘账号仅保留值域合法的覆盖键
  assert.equal(res.status, 200)
  assert.deepEqual(res.payload.accounts[0].notify, { quotaThresholdPct: 70 })
})

test('账号保存: notify 斜率覆盖字段归一, 非法值剔除', async () => {
  // Given 带合法与非法斜率覆盖字段的账号
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  // When 保存
  const res = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    accounts: [{
      id: 'acct-slope',
      name: '账号S',
      type: 'kimi',
      apiKey: 'sk-test',
      notify: { quotaSlope10mPct: 8, quotaSlope1hPct: 0, balanceSlope10m: null, balanceSlope1h: 'x' },
    }],
  }))
  // Then 仅保留值域合法的斜率覆盖键
  assert.equal(res.status, 200)
  assert.deepEqual(res.payload.accounts[0].notify, { quotaSlope10mPct: 8, balanceSlope10m: null })
})

test('账号顺序: 列表按提交的数组顺序持久化并返回', async () => {
  // Given 新实例,无可继承的账号表
  const { ctx, routes } = makeCtx()
  apply(ctx)
  // When 按 B、A 顺序提交账号表
  const saved = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
    accounts: [
      { id: 'acct-b', name: '备用', type: 'kimi', apiKey: 'sk-b' },
      { id: 'acct-a', name: '主号', type: 'deepseek', apiKey: 'sk-a' },
    ],
  }))
  // Then 响应与再次读取都保持 B、A 顺序
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.payload.accounts.map((account) => account.id), ['acct-b', 'acct-a'])
  const read = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
  assert.deepEqual(read.payload.accounts.map((account) => account.id), ['acct-b', 'acct-a'])
})

test('notify-config: 斜率阈值字段参与 GET/POST 读写与校验', async () => {
  // Given 通知启用、斜率字段未配置
  const { ctx, routes } = makeCtx({ settingsValue: { notify: { enabled: true } } })
  apply(ctx)
  // When 读取通知配置
  const before = await call(routes, '/api/usage-panel/notify-config', makeReq('GET'))
  // Then 四字段默认 null
  assert.equal(before.payload.notify.quotaSlope10mPct, null)
  assert.equal(before.payload.notify.quotaSlope1hPct, null)
  assert.equal(before.payload.notify.balanceSlope10m, null)
  assert.equal(before.payload.notify.balanceSlope1h, null)
  // When 提交越界斜率阈值
  const bad = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { quotaSlope10mPct: 0 }))
  // Then 拒绝
  assert.equal(bad.status, 400)
  // When 提交合法斜率阈值
  const good = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', {
    quotaSlope10mPct: 5,
    quotaSlope1hPct: 20,
    balanceSlope10m: 3,
    balanceSlope1h: 10,
  }))
  assert.equal(good.status, 200)
  const after = await call(routes, '/api/usage-panel/notify-config', makeReq('GET'))
  assert.equal(after.payload.notify.quotaSlope10mPct, 5)
  assert.equal(after.payload.notify.quotaSlope1hPct, 20)
  assert.equal(after.payload.notify.balanceSlope10m, 3)
  assert.equal(after.payload.notify.balanceSlope1h, 10)
  // When 显式写 null 清除
  const cleared = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { quotaSlope1hPct: null }))
  // Then 该字段回到未启用, 其余字段保留
  assert.equal(cleared.status, 200)
  assert.equal(cleared.payload.notify.quotaSlope1hPct, null)
  assert.equal(cleared.payload.notify.balanceSlope1h, 10)
})

test('沿触发状态持久化: 查询后账号携带 notifyState, 再次 GET accounts 可见', async () => {
  // Given 通知启用且已保存账号
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(KIMI_BODY) })
  try {
    await saveKimiAccount(routes)
    // When 查询一次后重新拉取账号
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    const res = await call(routes, '/api/usage-panel/accounts', makeReq('GET'))
    // Then 账号携带沿触发状态(窗口基线), 重启后不重发的锚点
    const account = res.payload.accounts[0]
    assert.ok(account.notifyState && account.notifyState.windows)
    assert.equal(account.notifyState.windows['5小时'].armed, false)
    assert.equal(account.notifyState.windows['5小时'].samples.length, 1, '斜率采样随账号状态持久化')
    assert.deepEqual(account.notifyState.windows['5小时'].slopeArmed, { '10m': true, '1h': true })
  } finally {
    globalThis.fetch = original
  }
})

test('编辑账号保留沿触发状态与读数: 提交对象缺 last/notifyState 时回填旧值', async () => {
  // Given 已查询产生沿触发状态的账号
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(KIMI_BODY) })
  try {
    await saveKimiAccount(routes)
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    // When 仅改名重新保存(客户端提交对象不含 last/notifyState)
    const saveRes = await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
      accounts: [{ id: 'acct-1', name: '改名账号', type: 'kimi', apiKey: '' }],
    }))
    // Then 旧 Key/读数/沿触发状态全部保留
    assert.equal(saveRes.status, 200)
    const account = saveRes.payload.accounts[0]
    assert.equal(account.name, '改名账号')
    assert.equal(account.hasKey, true)
    assert.ok(account.last && account.last.ok === true)
    assert.equal(account.notifyState.windows['5小时'].armed, false)
  } finally {
    globalThis.fetch = original
  }
})

test('toast 开关: 关闭后事件不进投影(出站通道不受影响无直接断言)', async () => {
  // Given 通知启用但页内 toast 关闭
  const settings = { notify: { enabled: true, quotaThresholdPct: 50, toast: false } }
  const { ctx, routes } = makeCtx({ settingsValue: settings })
  apply(ctx)
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(KIMI_BODY) })
  try {
    await saveKimiAccount(routes)
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-1' }))
    const res = await call(routes, '/api/usage-panel/notifications', makeReq('GET'))
    // Then 投影为空
    assert.equal(res.payload.units.length, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('写路由守卫: 跨源 403, 非 JSON 400', async () => {
  // Given 合法 ctx
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  // When 跨源 POST notify-config
  const cross = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', '{}', { origin: 'https://evil.example' }))
  // Then 403
  assert.equal(cross.status, 403)
  // When 同源但 text/plain 简单请求
  const plain = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', '{}', {
    origin: 'http://localhost:3000',
    'content-type': 'text/plain',
  }))
  // Then 400
  assert.equal(plain.status, 400)
  // When 同源 JSON 合法请求
  const ok = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { resetNotice: false }, { origin: 'http://localhost:3000' }))
  // Then 通过
  assert.equal(ok.status, 200)
})

test('im-targets: dsh-im 缺失 503, botId 非法 400, 在场时字段裁剪返回', async () => {
  // Given dsh-im 未安装
  const off = makeCtx({ settingsValue: NOTIFY_ON })
  apply(off.ctx)
  const offRes = await call(off.routes, '/api/usage-panel/im-targets?botId=wx_a', makeReq('GET'))
  assert.equal(offRes.status, 503)

  // Given dsh-im 在场
  const dshIm = {
    listTargets: async () => [{ targetId: 'owner', name: '机主', kind: 'wechat', route: 'native-xyz' }],
  }
  const on = makeCtx({ settingsValue: NOTIFY_ON, dshIm })
  apply(on.ctx)
  // When botId 非法
  const bad = await call(on.routes, '/api/usage-panel/im-targets?botId=', makeReq('GET'))
  // Then 400
  assert.equal(bad.status, 400)
  // When 合法查询
  const good = await call(on.routes, '/api/usage-panel/im-targets?botId=wx_a', makeReq('GET'))
  // Then route 字段不出主机
  assert.equal(good.status, 200)
  assert.deepEqual(good.payload.targets, [{ targetId: 'owner', name: '机主', kind: 'wechat' }])
})

function notifyRequest(query) {
  const res = { status: null, payload: null }
  res.writeHead = (status) => { res.status = status }
  res.end = (text) => { res.payload = text ? JSON.parse(text) : null }
  const req = makeReq('GET')
  req.url = '/api/usage-panel/notifications' + query
  return { req, res }
}

// 查询一次产生越阈事件:复用 kimi 桩形态,事件入投影即递增版本。
// 每次独立账号 id:账号保存对缺省 last/notifyState 回填旧值,复用 id 会继承
// 已解除武装的沿触发状态导致不再越阈
let notifySeq = 0
async function produceNotifyEvent(routes) {
  notifySeq += 1
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(KIMI_BODY) })
  try {
    await call(routes, '/api/usage-panel/accounts', makeReq('POST', {
      accounts: [{ id: 'acct-n-' + notifySeq, name: '账号通知' + notifySeq, type: 'kimi', apiKey: 'sk-test' }],
    }))
    await call(routes, '/api/usage-panel/query', makeReq('POST', { id: 'acct-n-' + notifySeq }))
  } finally {
    globalThis.fetch = original
  }
}

test('快照: 恒立即返回全量投影与当前版本, 无挂起形态', async () => {
  // Given 通知启用且投影为空
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  // When 快照请求
  const { req, res } = notifyRequest('')
  await routes.get('/api/usage-panel/notifications')(req, res)
  // Then 立即返回且携带版本号
  assert.equal(res.status, 200)
  assert.deepEqual(res.payload.units, [])
  assert.equal(res.payload.version, 0)
})

test('变更发布: 事件 push 进入投影即发布总线变更', async () => {
  // Given 通知启用
  const { ctx, routes, published } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  // When 查询产生越阈事件入投影
  await produceNotifyEvent(routes)
  // Then 快照携带事件,总线收到发布;账号/历史持久化各广播一次数据失效(F31)
  const { req, res } = notifyRequest('')
  await routes.get('/api/usage-panel/notifications')(req, res)
  assert.equal(res.status, 200)
  assert.equal(res.payload.units.length, 2)
  assert.ok(res.payload.version > 0)
  assert.equal(published.length >= 2, true, '两条事件入投影各发布一次')
})

test('快照: 投影已有事件时返回全量', async () => {
  // Given 投影已有事件(版本已前进)
  const { ctx, routes } = makeCtx({ settingsValue: NOTIFY_ON })
  apply(ctx)
  await produceNotifyEvent(routes)
  // When 快照请求
  const { req, res } = notifyRequest('')
  await routes.get('/api/usage-panel/notifications')(req, res)
  // Then 立即返回全量
  assert.equal(res.status, 200)
  assert.equal(res.payload.units.length, 2)
  assert.ok(res.payload.version > 0)
})

// --- 0.1.7 settings 面双形适配(maintain a913c2c 同构) ---

test('Config 导出契约:根级 volatile 包装,validate 产整节单 ref,默认值对拍', async () => {
  const mod = await import('../src/index.js')
  assert.ok(mod.Config, 'Config 导出必须在场')
  const resolved = mod.Config['~standard'].validate({})
  assert.equal(resolved.issues, undefined)
  const section = resolved.value.get()
  assert.equal(section.notify.enabled, false)
  assert.equal(section.notify.toast, true)
  assert.equal(section.notify.imTargets.length, 0)
})

// 0.1.7 形态装配:settings 无 register/get(宿主已移除),configRef 为整节单 ref 桩
function makeRc17Ctx({ configStore = {}, configEditorAvailable = true } = {}) {
  const routes = new Map()
  const editCalls = []
  const configureCalls = []
  const disposers = []
  const configRef = { get: () => ({ ...configStore }) }
  const settingsService = { configure: (presentation, owner) => { configureCalls.push({ presentation, owner }); return () => {} } }
  const configEditor = {
    async edit(entry, change) {
      editCalls.push(entry)
      const next = change({ ...configStore }, {})
      for (const key of Object.keys(next)) configStore[key] = next[key]
    },
  }

  const ctx = {
    get(name) {
      if (name === 'settings') return settingsService
      if (name === 'configEditor') return configEditorAvailable ? configEditor : undefined
      return undefined
    },
    fiber: { entry: { options: { id: 'usage-panel', name: '@mzzsfy/dsh-usage-panel' } } },
    effect(fn) { fn() },
    inject(_deps, fn) {
      fn({
        settings: settingsService,
        interval: () => {},
        effect(stubEffect) {
          const disposer = stubEffect()
          if (typeof disposer === 'function') disposers.push(disposer)
        },
      })
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  return { ctx, routes, configRef, configStore, editCalls, configureCalls, disposers }
}

test('0.1.7 形态:notify-config GET 读 configRef 节值,POST 经 configEditor.edit 落 fiber.entry', async () => {
  // Given configRef 携带用户值 + configEditor 桩
  const { ctx, routes, configRef, configStore, editCalls } = makeRc17Ctx({
    configStore: { notify: { enabled: true, quotaThresholdPct: 88 } },
  })
  apply(ctx, configRef)
  // When GET notify-config
  const read = await call(routes, '/api/usage-panel/notify-config', makeReq('GET'))
  // Then 返回 configRef 节值
  assert.equal(read.status, 200)
  assert.equal(read.payload.notify.enabled, true)
  assert.equal(read.payload.notify.quotaThresholdPct, 88)
  // When POST 部分补丁
  const saved = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { enabled: true, balanceThreshold: 12 }))
  // Then 整节合并落本条目
  assert.equal(saved.status, 200)
  assert.equal(saved.payload.ok, true)
  assert.equal(editCalls.length, 1)
  assert.equal(editCalls[0].options.id, 'usage-panel')
  assert.equal(configStore.notify.enabled, true)
  assert.equal(configStore.notify.balanceThreshold, 12)
  assert.equal(configStore.notify.quotaThresholdPct, 88, '未提交字段整节保留')
})

test('0.1.7 形态:configEditor 缺失即 400 拒写,不崩溃', async () => {
  // Given configEditor 服务缺席
  const { ctx, routes, configRef } = makeRc17Ctx({ configEditorAvailable: false })
  apply(ctx, configRef)
  // When POST 写配置
  const denied = await call(routes, '/api/usage-panel/notify-config', makeReq('POST', { enabled: true }))
  // Then 400 错误响应,进程存活(测试走完即证)
  assert.equal(denied.status, 400)
  assert.ok(denied.payload.error)
})

test('0.1.7 形态:settings.configure 在场即关闭原生自动页,register 缺失不抛错', () => {
  // Given settingsForms 带 configure 无 register
  const { ctx, configRef, configureCalls } = makeRc17Ctx()
  // When apply
  apply(ctx, configRef)
  // Then 关闭自动页且 owner 为本插件 fiber
  assert.equal(configureCalls.length, 1)
  assert.deepEqual(configureCalls[0].presentation, { auto: false })
})
