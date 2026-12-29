// 路由测试:webServer 用内存假件捕获 exact 注册,直接调 handler(req,res)。
// Given/When/Then 场景嵌于各用例,覆盖守卫、信封、校验与数据管线。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { MAX_HOUR_SLOTS, MAX_HOUR_SPAN_DAYS, MAX_MINUTE_SPAN_DAYS, MAX_RANGE_SPAN_DAYS, registerUsageRoutes } from '../src/routes.js'
import { DEFAULT_MINUTE_RETENTION_DAYS, HOUR_RETENTION_DAYS, SUBAGENT_INDEX_VERSION, hourKey, minuteKey } from '../src/store.js'
import { syntheticWorkspaceId } from '../src/workspace-id.js'
import { PricingStore } from '../src/pricing-store.js'
import { CLIENT_BODY } from './client-eval.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const MS_PER_HOUR = 60 * MINUTE_MS
const HOURS_PER_DAY = 24
// 客户端纯函数区(同源求值):端到端用例直接使用浏览器半区的范围解析
const clientCore = new Function(`${CLIENT_BODY}\nreturn { resolveHourRange }`)()
// 桶串按分量差计槽,与路由同口径;不受运行环境夏令时绝对时长影响
const countHourSlots = (from, to) => {
  const parts = (key) => {
    const [year, month, day, hour] = key.split(/[-T]/).map(Number)
    return [year, month - 1, day, hour]
  }
  return (Date.UTC(...parts(to)) - Date.UTC(...parts(from))) / MS_PER_HOUR + 1
}
const ROUTE_PREFIX = '/api/usage-dash'
const PATH_RANGE = `${ROUTE_PREFIX}/range`
const PATH_HOURS = `${ROUTE_PREFIX}/hours`
const PATH_MINUTES = `${ROUTE_PREFIX}/minutes`
const PATH_WORKSPACES = `${ROUTE_PREFIX}/workspaces`
const PATH_STATUS = `${ROUTE_PREFIX}/status`
const PATH_RESCAN = `${ROUTE_PREFIX}/rescan`
const PATH_RESET = `${ROUTE_PREFIX}/reset`
const PATH_RESTORE = `${ROUTE_PREFIX}/restore`
const PATH_PRICING = `${ROUTE_PREFIX}/pricing`
const PATH_UNKNOWN = `${ROUTE_PREFIX}/unknown`
const PATH_SESSION_RECENT = `${ROUTE_PREFIX}/session-recent`
const PATH_SESSION_MODELS = `${ROUTE_PREFIX}/session-models`
const LOCAL_HOST = '127.0.0.1:3080'
// 固定"当前时刻",分钟保留窗口断言以此换算,消除真实时钟不确定性
const FIXED_NOW = Date.UTC(2026, 1, 10, 12, 0, 0)
const JSON_HEADERS = { 'content-type': 'application/json' }

const makeRow = (overrides = {}) => ({
  bucket: '2026-02-01',
  provider: 'default',
  model: 'deepseek-chat',
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 0,
  turns: 0,
  lastSeen: 0,
  ...overrides,
})

function makeCtx() {
  return {
    webServer: undefined,
    logger: {
      warnings: [],
      warn(message) {
        this.warnings.push(message)
      },
    },
    effect(setup) {
      const disposer = setup()
      return typeof disposer === 'function' ? disposer : () => {}
    },
  }
}

function makeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

function makeStore({ rows = [], sessionRows = [], fail, failSessionRows, backupAvailable = false, legacyRows = 0, subagentIndexVersion = 0, orphanResetPending = false } = {}) {
  const calls = { rangeRows: 0, sessionRangeRows: [] }
  return {
    calls,
    orphanResetPending,
    subagentIndexVersion() {
      return subagentIndexVersion
    },
    dataStatus() {
      return { legacyRows }
    },
    backupInfo() {
      return { available: backupAvailable }
    },
    async restoreFromBackup() {
      calls.restoreFromBackup = (calls.restoreFromBackup ?? 0) + 1
      return { takenAt: 0, rows: 0 }
    },
    async rangeRows(g, from, to, workspaceId) {
      calls.rangeRows += 1
      if (fail) throw fail
      return rows.filter((row) => row.bucket >= from && row.bucket <= to && (!workspaceId || row.workspaceId === workspaceId))
    },
    async sessionRangeRows(g, from, to, workspaceId) {
      calls.sessionRangeRows.push(workspaceId ? [g, from, to, workspaceId] : [g, from, to])
      if (failSessionRows) throw failSessionRows
      return sessionRows.filter((row) => row.bucket >= from && row.bucket <= to && (!workspaceId || row.workspaceId === workspaceId))
    },
  }
}

function makeCollector({ stateOverrides = {}, rebuilding = false } = {}) {
  const state = {
    running: false,
    total: 0,
    done: 0,
    scannedSessions: 0,
    lastSessionId: undefined,
    error: undefined,
    recordFailures: 0,
    ...stateOverrides,
  }
  const calls = { rescan: 0, resetAndRescan: 0 }
  return {
    calls,
    get running() {
      return state.running
    },
    get rebuilding() {
      return rebuilding
    },
    status() {
      return { ...state }
    },
    async rescan() {
      calls.rescan += 1
    },
    async resetAndRescan() {
      calls.resetAndRescan += 1
    },
  }
}

function makePricing({ active = true, rules = [] } = {}) {
  const table = { get: () => ({ rules, revision: 0 }), put: async () => {} }
  const store = new PricingStore({ open: async () => ({ table: () => table }) })
  const calls = { replace: 0 }
  return {
    active,
    calls,
    ready: () => store.readyPromise(),
    rules: () => store.rules(),
    revision: () => store.revision(),
    async replace(next) {
      calls.replace += 1
      return store.replace(next)
    },
  }
}

function mount({ store, collector, retentionDays, now, pricing, workspaces, projectionDetail, sessionHeaderOf, timeZone } = {}) {
  const ctx = makeCtx()
  ctx.webServer = makeWebServer()
  const dispose = registerUsageRoutes(ctx, {
    store: store ?? makeStore(),
    collector: collector ?? makeCollector(),
    retentionDays: retentionDays ?? (() => DEFAULT_MINUTE_RETENTION_DAYS),
    now: now ?? (() => FIXED_NOW),
    pricing,
    workspaces,
    projectionDetail,
    sessionHeaderOf,
    timeZone,
  })
  return { routes: ctx.webServer.routes, dispose, ctx }
}

function makeReq({ url, method = 'POST', headers = {}, body } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = headers
  if (body !== undefined) req.push(body)
  req.push(null)
  return req
}

function makeRes() {
  return {
    statusCode: 0,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(payload) {
      this.body = payload
    },
  }
}

async function invoke(routes, path, reqOptions = {}) {
  const route = routes.get(path)
  assert.ok(route, `route ${path} 未注册`)
  const res = makeRes()
  await route.handler(makeReq({ url: path, ...reqOptions }), res)
  return res
}

const invokeJson = (routes, path, { headers, payload, ...rest } = {}) =>
  invoke(routes, path, {
    headers: { ...JSON_HEADERS, ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    ...rest,
  })

// 值经 JSON 线协议传输,undefined 键不出现,按线形态对比
const wireOf = (value) => JSON.parse(JSON.stringify(value))

const header = (id, extra = {}) => ({ id, ...extra })
const subagentHeaders = new Map([
  ['A', header('A')],
  ['B', header('B', { origin: 'subagent', parentSession: 'A', delegationDepth: 1 })],
  ['C', header('C', { origin: 'subagent', parentSession: 'B', delegationDepth: 2 })],
  ['F', header('F', { parentSession: 'A', delegationDepth: 0 })],
  ['LOOP1', header('LOOP1', { origin: 'subagent', parentSession: 'LOOP2' })],
  ['LOOP2', header('LOOP2', { origin: 'subagent', parentSession: 'LOOP1' })],
])
const headersOf = (id) => subagentHeaders.get(id)
const sessionDetailMount = (options = {}) => mount({
  sessionHeaderOf: options.sessionHeaderOf ?? (async (id) => headersOf(id)),
  projectionDetail: options.projectionDetail ?? (async (key, sessionId) => {
    if (key === 'usageDashRecentRequests') {
      return {
        route: 'p/m',
        open: null,
        rows: [{ turn: 1, step: 1, model: 'p/m', completedAt: 5000, ttftMs: 1000 }],
        sessionId,
      }
    }
    return {
      hours: {
        [String(new Date(2026, 1, 10, 10).getTime())]: { 'p/m': { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } },
      },
      last: null,
      route: 'p/m',
    }
  }),
  ...options,
})

test('平均 RPM：只按所选工作区逐桶计算，含空闲、当前小时只算到现在', async () => {
  const hour = '2026-02-10T10'
  const rows = [
    makeRow({ bucket: hour, workspaceId: 'a', requests: 50, ttftSteps: 50, ttftMs: MS_PER_HOUR / 2, durationMs: MS_PER_HOUR }),
    makeRow({ bucket: hour, workspaceId: 'a', model: 'other', requests: 70 }),
    makeRow({ bucket: hour, workspaceId: 'b', requests: 100 }),
    makeRow({ bucket: '2026-02-10T12', workspaceId: 'a', requests: 30 }),
  ]
  const { routes } = mount({ store: makeStore({ rows }), now: () => new Date(2026, 1, 10, 12, 30).getTime() })
  const payload = { from: hour, to: '2026-02-10T12', workspaceId: 'a' }
  const { value } = JSON.parse((await invokeJson(routes, PATH_HOURS, { payload })).body)
  assert.equal('avgRpm' in value, false)
  assert.deepEqual(value.daily.map(slot => slot.avgRpm), [2, 0, 1])
  assert.equal(value.requests, 150)
  assert.equal('avgConcurrency' in value, false)
})

test('平均 RPM：小时自定义范围不把已清理的时段当作空闲', async () => {
  const first = FIXED_NOW - HOUR_RETENTION_DAYS * DAY_MS
  const rows = [makeRow({ bucket: hourKey(first), requests: 60 })]
  const { routes } = mount({ store: makeStore({ rows }) })
  const payload = { from: hourKey(first - DAY_MS), to: hourKey(first) }
  const { value } = JSON.parse((await invokeJson(routes, PATH_HOURS, { payload })).body)
  assert.equal(value.daily.at(-1).avgRpm, 1)
  assert.equal(value.daily[0].avgRpm, undefined)
})

test('平均 RPM：分钟视图只计算保留范围，不能用过期的空桶稀释均值', async () => {
  const bucket = '2026-02-10T12:00'
  const rows = [makeRow({ bucket, requests: 15 })]
  const { routes } = mount({ store: makeStore({ rows }), retentionDays: () => 1, now: () => new Date(2026, 1, 11, 12, 5).getTime() })
  const payload = { from: '2026-02-10T10:00', to: '2026-02-10T12:18' }
  const { value } = JSON.parse((await invokeJson(routes, PATH_MINUTES, { payload })).body)
  assert.deepEqual(value.daily.filter(slot => slot.avgRpm !== undefined).map(slot => slot.avgRpm), [1.5, 0])
  assert.equal(value.daily.find(slot => slot.day === bucket).avgRpm, 1.5)
})

test('平均 RPM：跳时前后各保留半个分钟桶，允许单选后半桶但拒绝完全不存在的桶', async () => {
  const prior = process.env.TZ
  process.env.TZ = 'Pacific/Chatham'
  try {
    const before = '2026-09-27T02:40', after = '2026-09-27T03:40'
    const rows = [before, after].map(bucket => makeRow({ bucket, requests: 5 }))
    const { routes } = mount({ store: makeStore({ rows }), retentionDays: () => 1, now: () => new Date(2026, 8, 27, 12).getTime() })
    const query = (from, to) => invokeJson(routes, PATH_MINUTES, { payload: { from, to } })
    const single = await query(after, after)
    assert.equal(single.statusCode, 200)
    assert.equal(JSON.parse(single.body).value.daily[0].avgRpm, 1)
    const { value } = JSON.parse((await query(before, after)).body)
    assert.deepEqual(value.daily.map(slot => slot.day), [before, after])
    assert.deepEqual(value.daily.map(slot => slot.avgRpm), [1, 1])
    assert.equal((await query('2026-09-27T03:30', after)).statusCode, 400)
  } finally {
    if (prior === undefined) delete process.env.TZ
    else process.env.TZ = prior
  }
})

test('平均 RPM：旧请求无计时能计算，纯计时不增加请求数，未来不伪造零', async () => {
  const from = '2026-02-01', to = '2026-02-02'
  const rows = [makeRow({ bucket: from, requests: 24 * 60 }), makeRow({ bucket: to, durationMs: DAY_MS / 2 })]
  const { routes } = mount({ store: makeStore({ rows }) })
  const query = async (from, to) => JSON.parse((await invokeJson(routes, PATH_RANGE, { payload: { from, to } })).body).value
  const value = await query(from, to)
  assert.deepEqual(value.daily.map(slot => slot.avgRpm), [1, 0])
  assert.equal('avgRpm' in value, false)
  assert.equal((await query('2026-03-01', '2026-03-01')).daily[0].avgRpm, undefined)
})

test('跨源 POST 拒绝 403', async () => {
  const { routes } = mount()
  const res = await invoke(routes, PATH_STATUS, {
    headers: { origin: 'http://evil.example', host: LOCAL_HOST },
  })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 403)
  // 共享网关信封:{error};守卫文案不外泄内部细节
  assert.deepEqual(parsed, { error: '跨源请求被拒绝' })
})

// U5 回归:同源比对大小写不敏感(旧本地实现直接比较 host 字符串,大写 Host 被误拒)
test('Origin 与 Host 大小写不同仍判同源', async () => {
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_STATUS, { headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' } })
  assert.equal(res.statusCode, 200)
  const upper = await invokeJson(routes, PATH_STATUS, { headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080'.toUpperCase() } })
  assert.equal(upper.statusCode, 200, 'Host 大写不得误判跨源')
})

test('无 Origin 的 POST 放行', async () => {
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_STATUS, { headers: { host: LOCAL_HOST } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
})

test('content-type 非 JSON 拒绝 400', async () => {
  const { routes } = mount()
  const res = await invoke(routes, PATH_STATUS, { headers: { 'content-type': 'text/plain' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.deepEqual(parsed, { error: 'content-type 须为 application/json' })
})

// U5 回归:媒体类型按 essence 精确比较,旧本地 includes 子串判定会放行混杂类型
test('content-type 含 application/json 子串但媒体类型非 JSON 仍拒绝', async () => {
  const { routes } = mount()
  for (const contentType of ['text/plain; application/json', 'application/jsonp']) {
    const res = await invoke(routes, PATH_STATUS, { headers: { 'content-type': contentType } })
    assert.equal(res.statusCode, 400, contentType)
  }
  const ok = await invoke(routes, PATH_STATUS, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } })
  assert.equal(ok.statusCode, 200, '大小写与参数的合法 JSON 媒体类型放行')
})

test('非 POST 方法拒绝 405', async () => {
  const { routes } = mount()
  const res = await invoke(routes, PATH_STATUS, { method: 'GET' })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 405)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'usage_api_error')
})

test('未知路径 404 not_found', async () => {
  const { routes } = mount()
  // exact 注册下未知路径不会进 handler;此处直接以未匹配 URL 驱动同一 dispatch 验证兜底
  const res = await invokeJson(routes, PATH_STATUS, { url: PATH_UNKNOWN })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 404)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'not_found')
  assert.ok(parsed.error.message.includes(PATH_UNKNOWN))
})

test('回扫进行中 reset 冲突 409 且不触发重建', async () => {
  const collector = makeCollector({ stateOverrides: { running: true, total: 9 } })
  const { routes } = mount({ collector })
  const res = await invokeJson(routes, PATH_RESET)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 409)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'usage_api_error')
  assert.equal(parsed.error.message, 'usage stats: backfill already running')
  assert.equal(collector.calls.resetAndRescan, 0)
})

test('reset 引发的重建中放行并回状态快照', async () => {
  const collector = makeCollector({ stateOverrides: { running: true, total: 9, done: 2 }, rebuilding: true })
  const { routes } = mount({ collector })
  const res = await invokeJson(routes, PATH_RESET)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.value, wireOf(collector.status()))
  assert.equal(collector.calls.resetAndRescan, 1)
})

test('回扫进行中 restore 与 reset 同谓词冲突 409 且不调用回退', async () => {
  const store = makeStore()
  const collector = makeCollector({ stateOverrides: { running: true }, rebuilding: false })
  const { routes } = mount({ store, collector })
  const res = await invokeJson(routes, PATH_RESTORE)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 409)
  assert.equal(parsed.ok, false)
  assert.equal(store.calls.restoreFromBackup, undefined)
})

test('重建中 restore 经 rebuilding 放行(与 reset 复用同一冲突谓词)', async () => {
  const store = makeStore({ backupAvailable: true })
  const collector = makeCollector({ stateOverrides: { running: true }, rebuilding: true })
  const { routes } = mount({ store, collector })
  const res = await invokeJson(routes, PATH_RESTORE)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(store.calls.restoreFromBackup, 1)
})

test('无备份快照时 restore 409 且不触发破坏性回退', async () => {
  // Given 备份域无快照(available=false)且无扫描冲突
  const store = makeStore({ backupAvailable: false })
  const { routes } = mount({ store })
  // When 请求回退
  const res = await invokeJson(routes, PATH_RESTORE)
  const parsed = JSON.parse(res.body)
  // Then 409 与明确原因,且未调用回退(避免静默清空全量与游标)
  assert.equal(res.statusCode, 409)
  assert.equal(parsed.ok, false)
  assert.match(parsed.error.message, /backup snapshot unavailable/)
  assert.equal(store.calls.restoreFromBackup, undefined)
})

test('hours 桶串分量回滚拒绝 400', async () => {
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_HOURS, { payload: { from: '2026-02-01T24', to: '2026-02-02T00' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'usage_api_error')
  assert.ok(parsed.error.message.startsWith('usage stats: '))
})

test('hours to 先于 from 拒绝 400', async () => {
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_HOURS, { payload: { from: '2026-02-02T00', to: '2026-02-01T00' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
})

test('range 跨度超上限拒绝 400', async () => {
  const { routes } = mount()
  const from = '2025-01-01'
  const to = new Date(Date.UTC(2025, 0, 1) + (MAX_RANGE_SPAN_DAYS + 1) * DAY_MS).toISOString().slice(0, 10)
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from, to } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'usage_api_error')
})

test('hours 千年跨度在聚合前拒绝 400,不物化桶(防 OOM 回归)', async () => {
  const store = makeStore()
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_HOURS, { payload: { from: '1000-01-01T00', to: '9999-12-31T23' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
  assert.match(parsed.error.message, new RegExp(`span exceeds ${MAX_HOUR_SPAN_DAYS} days`))
  assert.equal(store.calls.rangeRows, 0, '不得进入聚合')
  assert.equal(store.calls.sessionRangeRows.length, 0, '不得读取会话行')
})

// 本地墙钟小时桶:按分量构造,测试期望不依赖运行环境时区(跨夏令时也按墙钟推进)
const hourBucketAt = (offsetHours) => hourKey(
  new Date(2026, 0, 1 + Math.floor(offsetHours / HOURS_PER_DAY), offsetHours % HOURS_PER_DAY).getTime(),
)

test('hours 跨度上限为闭区间槽数(保留期 + 端点):恰好放行,多一槽拒绝', () => {
  assert.equal(MAX_HOUR_SPAN_DAYS, HOUR_RETENTION_DAYS)
  assert.equal(MAX_HOUR_SLOTS, MAX_HOUR_SPAN_DAYS * HOURS_PER_DAY + 1)
})

test('hours 恰好上限槽数放行,多一槽拒绝', async () => {
  const { routes } = mount()
  const from = hourBucketAt(0)
  const ok = await invokeJson(routes, PATH_HOURS, { payload: { from, to: hourBucketAt(MAX_HOUR_SLOTS - 1) } })
  assert.equal(ok.statusCode, 200, `闭区间 ${MAX_HOUR_SLOTS} 槽必须放行`)
  const tooLong = await invokeJson(routes, PATH_HOURS, { payload: { from, to: hourBucketAt(MAX_HOUR_SLOTS) } })
  const parsed = JSON.parse(tooLong.body)
  assert.equal(tooLong.statusCode, 400)
  assert.match(parsed.error.message, new RegExp(`span exceeds ${MAX_HOUR_SPAN_DAYS} days`))
})

// U1 端到端:客户端最长预设必须被真实路由接受,与保留期上限同源
test('客户端最长小时预设请求端到端放行且槽数为上限', async () => {
  const now = new Date(2026, 0, 15, 12, 0)
  const request = clientCore.resolveHourRange('30d', now)
  assert.ok(request, '30d 预设可解析')
  assert.equal(countHourSlots(request.from, request.to), MAX_HOUR_SLOTS)
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_HOURS, { payload: request })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual([parsed.value.from, parsed.value.to], [request.from, request.to])
})

test('minutes 十年跨度在聚合前拒绝 400,不物化桶(防 OOM 回归)', async () => {
  const store = makeStore()
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from: '1000-01-01T00:00', to: '9999-12-31T23:50' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
  assert.match(parsed.error.message, new RegExp(`span exceeds ${MAX_MINUTE_SPAN_DAYS} days`))
  assert.equal(store.calls.rangeRows, 0, '不得进入聚合')
  assert.equal(store.calls.sessionRangeRows.length, 0, '不得读取会话行')
})

test('minutes 跨度上限按 MAX_SLOTS 可枚举天数:恰好上限放行,多十分钟拒绝', async () => {
  const { routes } = mount()
  const lastDay = String(MAX_MINUTE_SPAN_DAYS).padStart(2, '0')
  const nextDay = String(MAX_MINUTE_SPAN_DAYS + 1).padStart(2, '0')
  const ok = await invokeJson(routes, PATH_MINUTES, { payload: { from: '2026-01-01T00:00', to: `2026-01-${lastDay}T23:50` } })
  assert.equal(ok.statusCode, 200)
  const tooLong = await invokeJson(routes, PATH_MINUTES, { payload: { from: '2026-01-01T00:00', to: `2026-01-${nextDay}T00:00` } })
  assert.equal(tooLong.statusCode, 400)
})

test('range 合法请求回 UsageStatsRange 信封', async () => {
  const store = makeStore({
    rows: [
      makeRow({ bucket: '2026-02-01', inputTokens: 1, outputTokens: 2, requests: 1 }),
      makeRow({ bucket: '2026-02-02', outputTokens: 5 }),
    ],
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-02' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(parsed.ok, true)
  assert.deepEqual(
    { from: parsed.value.from, to: parsed.value.to, tokens: parsed.value.tokens, daily: parsed.value.daily.map((slot) => slot.day) },
    { from: '2026-02-01', to: '2026-02-02', tokens: 8, daily: ['2026-02-01', '2026-02-02'] },
  )
  assert.deepEqual(parsed.value.byWorkspace, [{
    workspaceId: '(workspace-unknown)',
    tokens: 8,
    requests: 1,
    turns: 0,
    activeDays: 2,
    models: [{ model: 'deepseek-chat', tokens: 8, requests: 1, turns: 0, activeDays: 2 }],
  }])
  assert.equal(store.calls.rangeRows, 1)
})

test('range 带 workspaceId 时只取该工作区的用量与会话行', async () => {
  const store = makeStore({
    rows: [
      makeRow({ bucket: '2026-02-01', workspaceId: 'ws-a', inputTokens: 1 }),
      makeRow({ bucket: '2026-02-01', workspaceId: 'ws-b', inputTokens: 9 }),
    ],
    sessionRows: [
      { bucket: '2026-02-01', workspaceId: 'ws-a', sessions: ['s1'] },
      { bucket: '2026-02-01', workspaceId: 'ws-b', sessions: ['s2', 's3'] },
    ],
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, {
    payload: { from: '2026-02-01', to: '2026-02-01', workspaceId: 'ws-a' },
  })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.tokens, 1)
  assert.equal(parsed.value.sessions, 1)
  assert.deepEqual(store.calls.sessionRangeRows, [['D', '2026-02-01', '2026-02-01', 'ws-a']])
})

test('workspaces 返回宿主工作区列表', async () => {
  const workspaces = [{ id: 'ws-a', title: 'Alpha', path: '/tmp/alpha', sessionCount: 2 }]
  const { routes } = mount({ workspaces: () => workspaces })
  const res = await invoke(routes, PATH_WORKSPACES, { method: 'GET' })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(parsed.value.workspaces, workspaces)
})

test('workspaces 追加主会话过门槛的合成目录与已删除工作区', async () => {
  const synthetic = syntheticWorkspaceId('/work/repo')
  const small = syntheticWorkspaceId('/work/small')
  const store = {
    async sessionWorkspaceCounts() {
      return new Map([[synthetic, 4], [small, 3], ['ws-deleted', 1]])
    },
    async workspaceIds() {
      return [synthetic, small, 'ws-deleted', 'ws-a', '(workspace-unknown)']
    },
  }
  const { routes } = mount({
    store,
    workspaces: () => [{ id: 'ws-a', title: 'Alpha', path: '/a', sessionCount: 1 }],
  })
  const res = await invoke(routes, PATH_WORKSPACES, { method: 'GET' })
  const list = JSON.parse(res.body).value.workspaces
  assert.deepEqual(list.map((item) => [item.id, item.synthetic === true, item.deleted === true]), [
    ['ws-a', false, false],
    [synthetic, true, false],
    ['ws-deleted', false, true],
  ])
  assert.equal(list[1].title, 'repo')
})

test('status 回采集快照并附带回退点元信息与宿主时区', async () => {
  const collector = makeCollector({
    stateOverrides: { running: true, total: 5, done: 2, scannedSessions: 7, lastSessionId: 's1', error: 'boom', recordFailures: 1 },
  })
  const { routes } = mount({ collector, timeZone: 'UTC' })
  const res = await invokeJson(routes, PATH_STATUS)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  // 面板用该 IANA 时区生成日/时/分范围,与宿主桶键日历对齐
  assert.deepEqual(parsed.value, {
    ...collector.status(), backup: { available: false }, legacyRows: 0, needsRebuild: false, needsFullRescan: false, timeZone: 'UTC',
  })
})

test('status 发现旧版行键时提示重建', async () => {
  const { routes } = mount({ store: makeStore({ legacyRows: 3 }) })
  const res = await invokeJson(routes, PATH_STATUS)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.legacyRows, 3)
  assert.equal(parsed.value.needsRebuild, true)
})

test('status 发现游标空且已有行时要求强制全量重扫', async () => {
  const { routes } = mount({ store: makeStore({ orphanResetPending: true }) })
  const res = await invokeJson(routes, PATH_STATUS)
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.needsFullRescan, true)
})

test('手动增量回扫只调用 rescan 并回状态快照', async () => {
  const collector = makeCollector()
  const { routes } = mount({ collector })
  const res = await invokeJson(routes, PATH_RESCAN)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(collector.calls.rescan, 1)
  assert.deepEqual(parsed.value, wireOf(collector.status()))
})

test('回扫进行中手动增量回扫冲突 409', async () => {
  const collector = makeCollector({ stateOverrides: { running: true } })
  const { routes } = mount({ collector })
  const res = await invokeJson(routes, PATH_RESCAN)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 409)
  assert.equal(parsed.ok, false)
  assert.equal(collector.calls.rescan, 0)
})

test('游标空且已有行时手动增量回扫 409,不重复计数', async () => {
  const store = makeStore({ orphanResetPending: true })
  const collector = makeCollector()
  const { routes } = mount({ store, collector })
  const res = await invokeJson(routes, PATH_RESCAN)
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 409)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.message, 'usage stats: full rescan required')
  assert.equal(collector.calls.rescan, 0)
})

test('minutes 超出保留窗口标注 coveredFrom/coveredTo', async () => {
  const { routes } = mount({ retentionDays: () => DEFAULT_MINUTE_RETENTION_DAYS })
  const from = minuteKey(FIXED_NOW - (DEFAULT_MINUTE_RETENTION_DAYS + 1) * DAY_MS)
  const to = minuteKey(FIXED_NOW)
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from, to } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.coveredFrom, minuteKey(FIXED_NOW - DEFAULT_MINUTE_RETENTION_DAYS * DAY_MS))
  assert.equal(parsed.value.coveredTo, to)
})

test('minutes 禁用保留时标注空 covered', async () => {
  const { routes } = mount({ retentionDays: () => 0 })
  const from = minuteKey(FIXED_NOW - 2 * MINUTE_MS)
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from, to: minuteKey(FIXED_NOW) } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.coveredFrom, '')
  assert.equal(parsed.value.coveredTo, '')
})

test('minutes from 未对齐 10 分钟桶边界拒绝 400', async () => {
  const { routes } = mount()
  // from 由 hourKey 本地渲染保证与 to 同一时区基准,前一小时的 :07 早于 to 且未对齐;
  // 前提是 FIXED_NOW 不落入 DST 回拨小时(当前 2 月常量全球无转变日)
  const unaligned = `${hourKey(FIXED_NOW - 60 * MINUTE_MS)}:07`
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from: unaligned, to: minuteKey(FIXED_NOW) } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
  assert.match(parsed.error.message, /align to 10 minutes/)
})

test('minutes 保留值超上限时 covered 窗口按 clamp 计算', async () => {
  const { routes } = mount({ retentionDays: () => 30 })
  const from = minuteKey(FIXED_NOW - 8 * DAY_MS)
  const to = minuteKey(FIXED_NOW)
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from, to } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.coveredFrom, minuteKey(FIXED_NOW - 7 * DAY_MS))
  assert.equal(parsed.value.coveredTo, to)
})

test('请求体缺失 from/to 拒绝 400', async () => {
  const { routes } = mount()
  const res = await invoke(routes, PATH_RANGE, { headers: { ...JSON_HEADERS } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.equal(parsed.ok, false)
})

test('内部错误 500 不回显内部文本', async () => {
  const store = makeStore({ fail: new Error('secret db path leaked') })
  const { routes, ctx } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-02' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 500)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'usage_api_error')
  assert.equal(parsed.error.message, 'internal error')
  assert.ok(!res.body.includes('secret'))
  assert.equal(ctx.logger.warnings.length, 1)
})

// ---- S13 pricing 端点与 cost 集成 ----

const PRICING_RULE = {
  model: 'deepseek/deepseek-chat',
  currency: '¥',
  price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  conditions: [{ kind: 'dailyWindow', from: '09:00', to: '18:00' }],
}

const ruleWithInputPrice = (input) => ({
  model: 'default/deepseek-chat',
  currency: '¥',
  price: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
  conditions: [],
})
const FALLBACK_RULE = { ...ruleWithInputPrice(5), model: '*/*' }
const ZERO_FALLBACK = { ...ruleWithInputPrice(0), model: '*/*' }

test('pricing GET 区分不可用与零价默认层，不要求 content-type', async () => {
  const unavailable = await invoke(mount().routes, PATH_PRICING, { method: 'GET' })
  assert.equal(unavailable.statusCode, 503)
  assert.match(JSON.parse(unavailable.body).error.message, /pricing unavailable/)
  const empty = await invoke(mount({ pricing: makePricing() }).routes, PATH_PRICING, { method: 'GET' })
  assert.equal(empty.statusCode, 200)
  assert.deepEqual(JSON.parse(empty.body), { ok: true, value: { revision: 0, rules: [ZERO_FALLBACK] } })
})

test('pricing GET 回读能力当前规则', async () => {
  const pricing = makePricing({ rules: [PRICING_RULE] })
  const { routes } = mount({ pricing })
  const res = await invoke(routes, PATH_PRICING, { method: 'GET' })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(parsed, { ok: true, value: { revision: 0, rules: [PRICING_RULE, ZERO_FALLBACK] } })
})

test('pricing POST 合法规则写入并回读自增 revision', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const rules = [PRICING_RULE, FALLBACK_RULE]
  const res = await invokeJson(routes, PATH_PRICING, { payload: { rules } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(parsed, { ok: true, value: { revision: 1, rules } })
  assert.equal(pricing.calls.replace, 1)
  assert.deepEqual(pricing.rules(), rules)
})

test('pricing POST 保留同一规则的拓展表达式数组,缺字段的旧规则原样回读', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const withExtras = { ...PRICING_RULE, model: 'openai/*', extraModels: ['anthropic/*', '*/gpt-*'] }
  const rules = [withExtras, PRICING_RULE, FALLBACK_RULE]
  const res = await invokeJson(routes, PATH_PRICING, { payload: { rules } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body).value.rules, rules)
  const read = await invoke(routes, PATH_PRICING, { method: 'GET' })
  assert.deepEqual(JSON.parse(read.body).value.rules, rules)
})

test('pricing POST 允许同一表达式组的多层,拒绝不同规则共享表达式', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const layers = [
    { ...ruleWithInputPrice(1), model: 'p/*', extraModels: ['q/x'] },
    { ...ruleWithInputPrice(2), model: 'p/*', extraModels: ['q/x'], conditions: [{ kind: 'weekdays', days: [1] }] },
    FALLBACK_RULE,
  ]
  const saved = await invokeJson(routes, PATH_PRICING, { payload: { rules: layers } })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(JSON.parse(saved.body).value.rules, layers)
  for (const rules of [
    [
      { ...ruleWithInputPrice(1), model: 'p/*', extraModels: ['q/x'] },
      { ...ruleWithInputPrice(2), model: 'q/x' },
    ],
    [
      { ...ruleWithInputPrice(1), model: 'p/*', extraModels: ['q/x'] },
      { ...ruleWithInputPrice(2), model: 'r/*', extraModels: ['q/x'] },
    ],
  ]) {
    const res = await invokeJson(routes, PATH_PRICING, { payload: { rules } })
    assert.equal(res.statusCode, 400)
    assert.equal(JSON.parse(res.body).error.message, 'usage stats: invalid pricing rules')
  }
})

for (const [label, rules] of [
  ['单个精确模型', [ruleWithInputPrice(2)]],
  ['只有条件价的模型', [PRICING_RULE]],
  ['只有条件价的全局通配', [{ ...PRICING_RULE, model: '*/*' }]],
  ['清空规则', []],
]) {
  test(`COST-01 pricing POST ${label}自动补零价默认层，GET 与写入一致`, async () => {
    const { routes } = mount({ pricing: makePricing({ rules: [FALLBACK_RULE] }) })
    const saved = await invokeJson(routes, PATH_PRICING, { payload: { rules } })
    assert.equal(saved.statusCode, 200)
    const read = await invoke(routes, PATH_PRICING, { method: 'GET' })
    assert.deepEqual(JSON.parse(saved.body).value, { revision: 1, rules: [...rules, ZERO_FALLBACK] })
    assert.deepEqual(JSON.parse(read.body).value, JSON.parse(saved.body).value)
  })
}

// U5 回归:pricing 只放宽方法策略,写请求仍须过共享网关注入的 JSON content-type 门
test('pricing POST 缺 content-type 拒绝 400', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const res = await invoke(routes, PATH_PRICING, { body: JSON.stringify({ rules: [] }) })
  assert.equal(res.statusCode, 400)
  assert.deepEqual(JSON.parse(res.body), { error: 'content-type 须为 application/json' })
  assert.equal(pricing.calls.replace, 0)
})

test('pricing POST 非法规则拒绝 400 且不写入', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const invalidPayloads = [
    { rules: 'x' },
    {},
    { rules: [{ model: 1, currency: '¥', price: PRICING_RULE.price, conditions: [] }] },
    { rules: [{ ...PRICING_RULE, model: 'deepseek-chat' }] },
    { rules: [{ ...PRICING_RULE, model: '*' }] },
    { rules: [{ ...PRICING_RULE, model: '/deepseek-chat' }] },
    { rules: [{ ...PRICING_RULE, price: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } }] },
    { rules: [{ ...PRICING_RULE, conditions: [{ kind: 'unknown' }] }] },
    { rules: [{ ...PRICING_RULE, conditions: [{ kind: 'weekdays', days: [7] }] }] },
    { rules: [{ ...PRICING_RULE, conditions: [{ kind: 'dailyWindow', from: '25:00', to: '03:00' }] }] },
    { rules: [{ ...PRICING_RULE, conditions: [{ kind: 'monthDays', from: 0, to: 3 }] }] },
    { rules: [{ ...PRICING_RULE, conditions: [{ kind: 'dateRange', from: '2026-02-30', to: '2026-03-01' }] }] },
    // conditions 缺失或 null 即拒:编辑器恒提交数组,写入空值会让匹配器语义不确定
    { rules: [{ model: 'openai/default', currency: '¥', price: PRICING_RULE.price }] },
    { rules: [{ ...PRICING_RULE, conditions: null }] },
    { rules: [{ ...PRICING_RULE, currency: '€' }] },
    // 拓展表达式:必须是两段式数组、不重复、不含全局兜底、不与主表达式重复、主表达式为兜底时不得携带
    { rules: [{ ...PRICING_RULE, extraModels: 'openai/*' }] },
    { rules: [{ ...PRICING_RULE, extraModels: ['openai-chat'] }] },
    { rules: [{ ...PRICING_RULE, extraModels: ['*/*'] }] },
    { rules: [{ ...PRICING_RULE, extraModels: ['openai/a', 'openai/a'] }] },
    { rules: [{ ...PRICING_RULE, extraModels: [PRICING_RULE.model] }] },
    { rules: [{ ...PRICING_RULE, model: '*/*', extraModels: ['openai/*'] }] },
    // F15 表级单币:非空币种混用整表拒绝;null 与单币并存合法
    { rules: [{ ...PRICING_RULE, currency: '¥' }, { ...PRICING_RULE, model: 'openai/gpt-x', currency: '$' }] },
  ]
  for (const payload of invalidPayloads) {
    const res = await invokeJson(routes, PATH_PRICING, { payload })
    const parsed = JSON.parse(res.body)
    assert.equal(res.statusCode, 400)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.message, 'usage stats: invalid pricing rules')
  }
  assert.equal(pricing.calls.replace, 0)
})

test('pricing POST 接受 currency 为 null 的非空表并原样回读', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const rules = [{ ...PRICING_RULE, currency: null }, { ...FALLBACK_RULE, currency: null }]
  const res = await invokeJson(routes, PATH_PRICING, { payload: { rules } })
  assert.equal(res.statusCode, 200)
  const read = await invoke(routes, PATH_PRICING, { method: 'GET' })
  assert.deepEqual(JSON.parse(read.body).value.rules.map((rule) => rule.currency), [null, null])
})

test('pricing POST 跨 Origin 拒绝 403', async () => {
  const pricing = makePricing()
  const { routes } = mount({ pricing })
  const res = await invokeJson(routes, PATH_PRICING, {
    payload: { rules: [] },
    headers: { origin: 'http://evil.example', host: LOCAL_HOST },
  })
  assert.equal(res.statusCode, 403)
  assert.deepEqual(JSON.parse(res.body), { error: '跨源请求被拒绝' })
  assert.equal(pricing.calls.replace, 0)
})

test('pricing 非 GET/POST 方法拒绝 405', async () => {
  const { routes } = mount({ pricing: makePricing() })
  const res = await invoke(routes, PATH_PRICING, { method: 'PUT', headers: { ...JSON_HEADERS } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 405)
  assert.equal(parsed.error.code, 'usage_api_error')
})

test('定价能力缺席时 pricing POST 拒绝 503', async () => {
  const { routes } = mount()
  const res = await invokeJson(routes, PATH_PRICING, { payload: { rules: [] } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 503)
  assert.equal(parsed.error.code, 'usage_api_error')
  assert.equal(parsed.error.message, 'usage stats: pricing unavailable')
})

test('写入规则后 range 响应携带 cost 与 unpriced', async () => {
  const store = makeStore({
    rows: [
      makeRow({ bucket: '2026-02-01', model: 'deepseek-chat', inputTokens: 1000000 }),
      makeRow({ bucket: '2026-02-01', model: 'other-model', inputTokens: 500000 }),
      makeRow({ bucket: '2026-02-01T05', model: 'deepseek-chat', inputTokens: 1000000 }),
      makeRow({ bucket: '2026-02-01T06', model: 'other-model', inputTokens: 500000 }),
    ],
  })
  const pricing = makePricing({ rules: [ruleWithInputPrice(2)] })
  const { routes } = mount({ store, pricing })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.cost, 2)
  assert.equal(parsed.value.unpriced, 0)
  assert.equal(parsed.value.daily[0].cost, 2)
  const priced = parsed.value.models.find((entry) => entry.model === 'deepseek-chat')
  const fallback = parsed.value.models.find((entry) => entry.model === 'other-model')
  assert.equal(priced.cost, 2)
  assert.equal(fallback.cost, 0, '未单独定价的型号按零价默认层估算')
})

test('改规则重查 range cost 随之变化', async () => {
  const store = makeStore({ rows: [makeRow({ bucket: '2026-02-01T05', model: 'deepseek-chat', inputTokens: 1000000 })] })
  const pricing = makePricing()
  const { routes } = mount({ store, pricing })
  const rangeCost = async () => {
    const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
    return JSON.parse(res.body).value.cost
  }
  assert.equal(await rangeCost(), 0)
  await invokeJson(routes, PATH_PRICING, { payload: { rules: [ruleWithInputPrice(1), FALLBACK_RULE] } })
  assert.equal(await rangeCost(), 1)
  await invokeJson(routes, PATH_PRICING, { payload: { rules: [ruleWithInputPrice(3), FALLBACK_RULE] } })
  assert.equal(await rangeCost(), 3)
})

test('range 末日 H 行计入 cost(上界补足当日末小时)', async () => {
  const store = makeStore({ rows: [makeRow({ bucket: '2026-02-01T23', model: 'deepseek-chat', inputTokens: 1000000 })] })
  const pricing = makePricing({ rules: [ruleWithInputPrice(1)] })
  const { routes } = mount({ store, pricing })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.cost, 1)
  assert.equal(parsed.value.unpriced, 0)
})

test('hours 端点同窗口行直接计价', async () => {
  const store = makeStore({ rows: [makeRow({ bucket: '2026-02-01T05', model: 'deepseek-chat', inputTokens: 1000000 })] })
  const pricing = makePricing({ rules: [ruleWithInputPrice(4)] })
  const { routes } = mount({ store, pricing })
  const res = await invokeJson(routes, PATH_HOURS, { payload: { from: '2026-02-01T05', to: '2026-02-01T05' } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.cost, 4)
  assert.equal(parsed.value.daily[0].cost, 4)
})

test('minutes 端点按父 H 价格计价', async () => {
  const to = minuteKey(FIXED_NOW)
  const store = makeStore({ rows: [makeRow({ bucket: to, model: 'deepseek-chat', inputTokens: 1000000 })] })
  const pricing = makePricing({ rules: [ruleWithInputPrice(2)] })
  const { routes } = mount({ store, pricing })
  const from = minuteKey(FIXED_NOW - 10 * MINUTE_MS)
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from, to } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.cost, 2)
  assert.equal(parsed.value.unpriced, 0)
})

test('定价能力缺席时 range 响应与现状形状一致(无 cost/unpriced)', async () => {
  const store = makeStore({ rows: [makeRow({ bucket: '2026-02-01', inputTokens: 10, requests: 1 })] })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal('cost' in parsed.value, false)
  assert.equal('unpriced' in parsed.value, false)
  assert.equal('cost' in parsed.value.daily[0], false)
  assert.equal('cost' in parsed.value.models[0], false)
})

// ── 会话数量:三端点接会话索引行,分钟视图取覆盖小时行 ───────────────────────
const makeSessionRow = (bucket, sessions) => ({ bucket, sessions })

test('range 响应携带窗口内真实会话去重数', async () => {
  const store = makeStore({
    rows: [makeRow({ bucket: '2026-02-01', inputTokens: 1 })],
    sessionRows: [makeSessionRow('2026-02-01', ['a', 'b']), makeSessionRow('2026-02-02', ['b', 'c'])],
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-02' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.sessions, 3)
  assert.deepEqual(store.calls.sessionRangeRows, [['D', '2026-02-01', '2026-02-02']])
})

test('range 响应子代理计数取子列,索引就绪时附就绪标志', async () => {
  const store = makeStore({
    rows: [makeRow({ bucket: '2026-02-01', inputTokens: 1 })],
    sessionRows: [
      { bucket: '2026-02-01', sessions: ['a'], subagents: ['x', 'y'] },
      { bucket: '2026-02-02', sessions: ['b'], subagents: ['y', 'z'] },
    ],
    subagentIndexVersion: SUBAGENT_INDEX_VERSION,
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-02' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.value.sessions, 2, '主会话计数不含子代理会话')
  assert.equal(parsed.value.subagentSessions, 3)
  assert.equal(parsed.value.subagentIndexed, true)
})

test('range 响应子会话索引未补建时标志为 false,不冒充 0', async () => {
  const store = makeStore({
    rows: [makeRow({ bucket: '2026-02-01', inputTokens: 1 })],
    sessionRows: [{ bucket: '2026-02-01', sessions: ['a'] }],
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.subagentIndexed, false)
})

test('hours 响应取窗口内小时会话行', async () => {  const store = makeStore({
    rows: [makeRow({ bucket: '2026-02-01T05' })],
    sessionRows: [makeSessionRow('2026-02-01T05', ['a']), makeSessionRow('2026-02-01T06', ['a'])],
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_HOURS, { payload: { from: '2026-02-01T05', to: '2026-02-01T06' } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.sessions, 1)
  assert.deepEqual(store.calls.sessionRangeRows, [['H', '2026-02-01T05', '2026-02-01T06']])
})

test('minutes 响应把分钟窗口截到覆盖小时行并集', async () => {
  const store = makeStore({
    rows: [makeRow({ bucket: '2026-02-01T05:30' })],
    sessionRows: [makeSessionRow('2026-02-01T05', ['a']), makeSessionRow('2026-02-01T06', ['b'])],
    subagentIndexVersion: SUBAGENT_INDEX_VERSION,
  })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_MINUTES, { payload: { from: '2026-02-01T05:30', to: '2026-02-01T06:20' } })
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.value.sessions, 2)
  assert.equal(parsed.value.subagentIndexed, true, '分钟视图与 range/hours 同源下发子索引就绪标志')
  assert.deepEqual(store.calls.sessionRangeRows, [['H', '2026-02-01T05', '2026-02-01T06']])
})

test('会话索引读取失败时 500 不回显内部文本', async () => {
  const store = makeStore({ rows: [makeRow({ bucket: '2026-02-01' })], failSessionRows: new Error('secret path') })
  const { routes } = mount({ store })
  const res = await invokeJson(routes, PATH_RANGE, { payload: { from: '2026-02-01', to: '2026-02-01' } })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 500)
  assert.equal(parsed.ok, false)
  assert.doesNotMatch(res.body, /secret path/)
})

// —— 按需会话明细路由:鉴权经共享闸门,会话归属按 origin/parentSession 校验 ——

test('session-recent:GET 返回完整最近请求,常驻 wire 不带的行在这里按需取', async () => {
  const { routes } = sessionDetailMount()
  const res = await invoke(routes, PATH_SESSION_RECENT, {
    method: 'GET',
    url: `${PATH_SESSION_RECENT}?sessionId=A`,
  })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.open, null)
  assert.equal(parsed.value.rows.length, 1)
  assert.equal(parsed.value.rows[0].model, 'p/m')
  assert.equal(Object.hasOwn(parsed.value, 'route'), false)
})

test('session-models:GET 返回完整小时桶,并要求 rootSessionId', async () => {
  const { routes } = sessionDetailMount()
  const missing = await invoke(routes, PATH_SESSION_MODELS, {
    method: 'GET',
    url: `${PATH_SESSION_MODELS}?sessionId=A`,
  })
  assert.equal(missing.statusCode, 400)
  assert.equal(JSON.parse(missing.body).error.code, 'usage_session_required')
  const res = await invoke(routes, PATH_SESSION_MODELS, {
    method: 'GET',
    url: `${PATH_SESSION_MODELS}?sessionId=A&rootSessionId=A`,
  })
  const parsed = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.hours.length, 1)
  assert.equal(parsed.value.hours[0].model, 'p/m')
  assert.equal(Object.hasOwn(parsed.value, 'models'), false)
})

test('session 明细:非 GET 方法拒绝 405', async () => {
  const { routes } = sessionDetailMount()
  const res = await invoke(routes, PATH_SESSION_RECENT, {
    method: 'POST',
    headers: JSON_HEADERS,
    url: `${PATH_SESSION_RECENT}?sessionId=A`,
  })
  assert.equal(res.statusCode, 405)
  assert.equal(JSON.parse(res.body).error.code, 'usage_api_error')
})

test('session 明细:缺少或非法 sessionId 拒绝 400', async () => {
  const { routes } = sessionDetailMount()
  const missing = await invoke(routes, PATH_SESSION_RECENT, { method: 'GET', url: PATH_SESSION_RECENT })
  assert.equal(missing.statusCode, 400)
  assert.equal(JSON.parse(missing.body).error.code, 'usage_session_required')
  const blank = await invoke(routes, PATH_SESSION_RECENT, { method: 'GET', url: `${PATH_SESSION_RECENT}?sessionId=%20` })
  assert.equal(blank.statusCode, 400)
})

test('session 明细:未知会话返回 404', async () => {
  const { routes } = sessionDetailMount()
  const res = await invoke(routes, PATH_SESSION_RECENT, { method: 'GET', url: `${PATH_SESSION_RECENT}?sessionId=UNKNOWN` })
  assert.equal(res.statusCode, 404)
  assert.equal(JSON.parse(res.body).error.code, 'usage_session_not_found')
})

test('session 明细:子代理后代可跨会话读取,普通 fork 与孤儿/环拒绝 403', async () => {
  const { routes } = sessionDetailMount()
  const read = async (id, root) => {
    const res = await invoke(routes, PATH_SESSION_MODELS, {
      method: 'GET',
      url: `${PATH_SESSION_MODELS}?sessionId=${id}&rootSessionId=${root}`,
    })
    return res.statusCode
  }
  assert.equal(await read('B', 'A'), 200)
  assert.equal(await read('C', 'A'), 200)
  assert.equal(await read('C', 'B'), 200)
  assert.equal(await read('F', 'A'), 403)
  assert.equal(await read('LOOP1', 'A'), 403)
  assert.equal(await read('B', 'UNKNOWN'), 404)
  assert.equal(await read('UNKNOWN', 'A'), 404)
})

test('session 明细:投影不可用返回 503,读取错误不回显内部文本', async () => {
  const disabled = sessionDetailMount({
    projectionDetail: async () => {
      const error = new Error('projection disabled')
      error.code = 'usage_projection_disabled'
      throw error
    },
  })
  const unavailable = await invoke(disabled.routes, PATH_SESSION_RECENT, { method: 'GET', url: `${PATH_SESSION_RECENT}?sessionId=A` })
  assert.equal(unavailable.statusCode, 503)
  assert.equal(JSON.parse(unavailable.body).error.code, 'usage_detail_unavailable')
  const broken = sessionDetailMount({ projectionDetail: async () => { throw new Error('secret stack') } })
  const failed = await invoke(broken.routes, PATH_SESSION_RECENT, { method: 'GET', url: `${PATH_SESSION_RECENT}?sessionId=A` })
  assert.equal(failed.statusCode, 500)
  assert.equal(JSON.parse(failed.body).error.message, 'internal error')
})

test('session 明细:经宿主闸门拒绝的请求不进业务读取', async () => {
  let reads = 0
  const { routes, ctx } = sessionDetailMount({
    projectionDetail: async () => { reads += 1; return { open: null, rows: [] } },
  })
  ctx.get = (name) => (name === 'webServer' ? {} : undefined)
  ctx.bail = () => ({ kind: 'deny', status: 401 })
  const res = await invoke(routes, PATH_SESSION_RECENT, { method: 'GET', url: `${PATH_SESSION_RECENT}?sessionId=A` })
  assert.equal(res.statusCode, 401)
  assert.equal(reads, 0)
})
