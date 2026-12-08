// 请求日志环形缓冲 BDD: 滚动保留最近 N 条、容量可关、按隧道/状态/耗时/时间窗过滤、
// 摘要聚合、单条详情、清空、头部白名单与字段截断。
// 规格: docs/设计-隧道请求日志.md。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createRequestLog,
  DEFAULT_REQUEST_LOG_LIMIT,
  REQUEST_LOG_LIMIT_MAX,
  REQUEST_LOG_PATH_MAX,
  REQUEST_LOG_ERROR_MAX,
  REQUEST_LOG_HEADER_MAX,
  REQUEST_LOG_HEADERS_MAX,
  pickRequestHeaders,
  pickResponseHeaders,
  summarize,
} from '../src/request-log.mjs'

const entryOf = (index, patch = {}) => ({
  at: `2026-11-23T10:00:0${index}.000Z`,
  tunnel: 'app',
  targetHost: '',
  targetPort: 8080,
  kind: 'http',
  method: 'GET',
  path: `/request-${index}`,
  status: 200,
  ms: index,
  durationMs: index,
  bytes: index,
  client: '127.0.0.1',
  ...patch,
})

test('Given 空日志 When 查询 Then 返回空数组与空摘要', () => {
  const log = createRequestLog(() => 3)
  assert.deepEqual(log.list(), [])
  assert.equal(summarize(log.list()).total, 0)
})

test('Given 三次请求 When 容量 3 Then 新请求在前且字段完整', () => {
  const log = createRequestLog(() => 3)
  for (let index = 1; index <= 3; index += 1) log.record(entryOf(index))
  const items = log.list()
  assert.deepEqual(items.map((item) => item.path), ['/request-3', '/request-2', '/request-1'])
  const { id, ...entry } = items[0]
  assert.deepEqual(entry, entryOf(3))
  assert.ok(Number.isInteger(id) && id > 0, '条目带稳定序号供列表 key 与单条详情')
})

test('Given 容量 2 When 第三次请求 Then 最旧一条被淘汰', () => {
  const log = createRequestLog(() => 2)
  for (let index = 1; index <= 3; index += 1) log.record(entryOf(index))
  assert.deepEqual(log.list().map((item) => item.path), ['/request-3', '/request-2'])
})

test('Given 容量 0 When 记录请求 Then 日志保持为空且不抛错', () => {
  const log = createRequestLog(() => 0)
  log.record(entryOf(1))
  assert.deepEqual(log.list(), [])
})

test('Given 容量被调小 When 再次记录 Then 缓冲按新容量裁剪', () => {
  let limit = 3
  const log = createRequestLog(() => limit)
  for (let index = 1; index <= 3; index += 1) log.record(entryOf(index))
  limit = 1
  log.record(entryOf(4))
  assert.deepEqual(log.list().map((item) => item.path), ['/request-4'])
})

test('Given 已有 5 条 When trim 到 2 Then 物理裁剪, 调回 5 不复现; trim 到 0 则清空', () => {
  let limit = 5
  const log = createRequestLog(() => limit)
  for (let index = 1; index <= 5; index += 1) log.record(entryOf(index))
  limit = 2
  log.trim()
  assert.equal(log.list().length, 2)
  limit = 5
  log.trim()
  assert.equal(log.list().length, 2, '调高容量不得恢复已裁剪条目')
  limit = 0
  log.trim()
  assert.deepEqual(log.list(), [])
  limit = 5
  assert.deepEqual(log.list(), [], '关闭后重开不得恢复旧条目')
})

test('Given 非法容量 When 记录 Then 回退默认容量', () => {
  for (const limit of [Number.NaN, -1, REQUEST_LOG_LIMIT_MAX + 1]) {
    const log = createRequestLog(() => limit)
    for (let index = 0; index <= DEFAULT_REQUEST_LOG_LIMIT; index += 1) log.record(entryOf(index % 10, { path: `/p-${index}` }))
    assert.equal(log.list().length, DEFAULT_REQUEST_LOG_LIMIT, `容量 ${limit} 应回退默认值`)
  }
})

test('Given 多隧道日志 When 按名字过滤 Then 只返回命中隧道, 且支持 limit', () => {
  const log = createRequestLog(() => 10)
  log.record(entryOf(1, { tunnel: 'app' }))
  log.record(entryOf(2, { tunnel: 'web' }))
  log.record(entryOf(3, { tunnel: 'app' }))
  assert.deepEqual(log.list({ name: 'app' }).map((item) => item.path), ['/request-3', '/request-1'])
  assert.deepEqual(log.list({ name: 'app', limit: 1 }).map((item) => item.path), ['/request-3'])
  assert.equal(log.list({ name: 'missing' }).length, 0)
})

test('Given 混合状态 When 按状态档位过滤 Then 错误/服务端/客户端/中断各取对应条目', () => {
  const log = createRequestLog(() => 10)
  log.record(entryOf(1, { status: 200 }))
  log.record(entryOf(2, { status: 404 }))
  log.record(entryOf(3, { status: 503 }))
  log.record(entryOf(4, { status: 0, error: '客户端断开' }))
  const paths = (args) => log.list(args).map((item) => item.path)
  assert.deepEqual(paths({ status: 'errors' }), ['/request-4', '/request-3', '/request-2'])
  assert.deepEqual(paths({ status: 'server' }), ['/request-3'])
  assert.deepEqual(paths({ status: 'client' }), ['/request-2'])
  assert.deepEqual(paths({ status: 'aborted' }), ['/request-4'])
  assert.equal(paths({ status: 'all' }).length, 4)
  assert.equal(paths({ status: 'bogus' }).length, 4, '未知档位按 all 处理')
})

test('Given 总耗时差异 When 按 minMs 与时间窗过滤 Then 只留慢请求与窗口内条目', () => {
  const log = createRequestLog(() => 10)
  const now = Date.now()
  log.record(entryOf(1, { durationMs: 5, at: new Date(now - 3600 * 1000).toISOString() }))
  log.record(entryOf(2, { durationMs: 900, at: new Date(now - 60 * 1000).toISOString() }))
  log.record(entryOf(3, { durationMs: 1500, at: new Date(now).toISOString() }))
  assert.deepEqual(log.list({ minMs: 1000 }).map((item) => item.path), ['/request-3'])
  assert.deepEqual(log.list({ sinceMs: 120 * 1000 }).map((item) => item.path), ['/request-3', '/request-2'])
})

test('Given 条目头部 When 列表与单条查询 Then 列表默认不带头, 单条详情带头', () => {
  const log = createRequestLog(() => 2)
  log.record(entryOf(1, { reqHeaders: { host: 'entry.example' }, resHeaders: { 'content-type': 'text/html' } }))
  const [summary] = log.list()
  assert.equal('reqHeaders' in summary, false)
  assert.equal('resHeaders' in summary, false)
  const id = summary.id
  const detail = log.get(id, { detail: true })
  assert.deepEqual(detail.reqHeaders, { host: 'entry.example' })
  assert.deepEqual(detail.resHeaders, { 'content-type': 'text/html' })
  assert.deepEqual(log.list({ detail: true })[0].reqHeaders, { host: 'entry.example' })
  assert.equal(log.get(9999), undefined)
})

test('Given 转发结束 When finish 补丁 Then 更新总耗时/字节/错误且不抹掉已有字段', () => {
  const log = createRequestLog(() => 2)
  const handle = log.record(entryOf(1, { status: 200, durationMs: 3, reqHeaders: { host: 'x' } }))
  const updated = handle.finish({ durationMs: 42, bytes: 1024 })
  assert.equal(updated.durationMs, 42)
  assert.equal(updated.bytes, 1024)
  assert.deepEqual(updated.reqHeaders, { host: 'x' })
  assert.equal(log.list()[0].durationMs, 42)
  // 被挤出缓冲后仍返回最终条目, 供输出端落一条; 但不能复活缓冲
  log.record(entryOf(2))
  log.record(entryOf(3))
  const evicted = handle.finish({ durationMs: 1, bytes: 7 })
  assert.equal(evicted.durationMs, 1)
  assert.equal(evicted.bytes, 7)
  assert.equal(log.size(), 2)
  assert.equal(log.list().some((item) => item.id === 1), false)
})

test('Given 头部白名单 When 记录 Then cookie/authorization 不进入, 值按上限截断', () => {
  const picked = pickRequestHeaders({
    host: 'entry.example',
    cookie: 'secret=1',
    authorization: 'Bearer secret',
    'user-agent': 'ua',
    'x-forwarded-for': 'x'.repeat(REQUEST_LOG_HEADER_MAX * 2),
  })
  assert.equal(picked.host, 'entry.example')
  assert.equal(picked['user-agent'], 'ua')
  assert.equal('cookie' in picked, false)
  assert.equal('authorization' in picked, false)
  assert.equal(picked['x-forwarded-for'].length, REQUEST_LOG_HEADER_MAX)
  const response = pickResponseHeaders({ 'content-type': 'text/html', 'set-cookie': 'a=1', location: '/x' })
  assert.deepEqual(response, { 'content-type': 'text/html', location: '/x' })
})

test('Given 头部超量 When 记录 Then 只保留白名单前 N 项', () => {
  const headers = {}
  const names = ['host', 'user-agent', 'referer', 'origin', 'accept', 'content-type', 'content-length', 'sec-websocket-protocol', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']
  for (const name of names) headers[name] = 'v'
  assert.equal(Object.keys(pickRequestHeaders(headers)).length, Math.min(names.length, REQUEST_LOG_HEADERS_MAX))
})

test('Given 聚合摘要 When 计算 Then 含按隧道/状态分布/高频错误/平均与最大耗时', () => {
  const log = createRequestLog(() => 10)
  log.record(entryOf(1, { tunnel: 'app', status: 200, durationMs: 10, bytes: 100 }))
  log.record(entryOf(2, { tunnel: 'app', status: 502, durationMs: 30, bytes: 0, error: 'ECONNREFUSED' }))
  log.record(entryOf(3, { tunnel: 'web', status: 502, durationMs: 50, bytes: 0, error: 'ECONNREFUSED' }))
  log.record(entryOf(4, { tunnel: 'web', status: 0, durationMs: 5, bytes: 0, error: '客户端断开' }))
  const summary = summarize(log.list())
  assert.equal(summary.total, 4)
  assert.equal(summary.errors, 3)
  assert.equal(summary.aborted, 1)
  assert.equal(summary.avgMs, 24)
  assert.equal(summary.maxMs, 50)
  assert.equal(summary.totalBytes, 100)
  assert.equal(summary.statuses['502'], 2)
  assert.deepEqual(summary.byTunnel.map((row) => row.name).sort(), ['app', 'web'])
  assert.equal(summary.topErrors[0].error, 'ECONNREFUSED')
  assert.equal(summary.topErrors[0].count, 2)
  assert.ok(summary.firstAt < summary.lastAt)
})

test('Given 已有条目 When clear Then 返回清空条数且缓冲归零, id 不复用', () => {
  const log = createRequestLog(() => 5)
  log.record(entryOf(1))
  log.record(entryOf(2))
  assert.equal(log.clear(), 2)
  assert.deepEqual(log.list(), [])
  const handle = log.record(entryOf(3))
  assert.ok(handle.id > 2, '清空后序号继续单调递增')
})

test('Given 超长路径与错误 When 记录 Then 按上限截断, 未知字段不进入缓冲', () => {
  const log = createRequestLog(() => 2)
  log.record(entryOf(1, { path: '/x'.repeat(REQUEST_LOG_PATH_MAX), error: 'e'.repeat(REQUEST_LOG_ERROR_MAX * 2), secret: 'drop-me' }))
  const [item] = log.list()
  assert.equal(item.path.length, REQUEST_LOG_PATH_MAX)
  assert.equal(item.error.length, REQUEST_LOG_ERROR_MAX)
  assert.equal('secret' in item, false)
})

test('Given 返回副本 When 修改结果 Then 不污染缓冲', () => {
  const log = createRequestLog(() => 2)
  log.record(entryOf(1))
  log.list()[0].path = '/tampered'
  assert.equal(log.list()[0].path, '/request-1')
})
