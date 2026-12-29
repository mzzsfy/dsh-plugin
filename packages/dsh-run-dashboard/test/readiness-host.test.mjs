import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners, once } from 'node:events'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createReadiness } from '../src/lib/readiness.mjs'
import { readRuns, writeRuns } from '../src/lib/runs-store.mjs'

const runId = 'current'
const workspace = 'project'

function fixture(t, overrides = {}) {
  const events = new EventEmitter()
  const lifetime = new AbortController()
  const rows = new Map([[runId, { runId, workspace, runSeq: 1, cleared: true, state: 'running' }]])
  const lookup = id => rows.get(id) ?? null
  const update = (id, patch) => {
    const record = { ...rows.get(id), ...patch }
    rows.set(id, record)
    return record
  }
  const changed = id => events.emit('record-changed', id)
  const manager = createReadiness({
    events, lookup, update, changed, signal: lifetime.signal,
    pendingRestart: () => null, observationLost: () => false,
    ...overrides,
  })
  const record = () => lookup(runId)
  const start = spec => manager.start(record(), spec)
  const output = (byteStart, bytes, extra) => {
    const buffer = Buffer.from(bytes)
    events.emit('output', runId, { main: true, runSeq: record().runSeq, byteStart, byteEnd: byteStart + buffer.length, buffer, ...extra })
  }
  function patch(changes) {
    update(runId, changes)
    changed(runId)
  }
  t.after(() => lifetime.abort())
  const wait = (until, options) => manager.wait({ workspace, runId, until, ...options })
  return { wait, start, record, rows, events, lifetime, patch, output }
}

test('未配置、非法配置和主命令尚未接管时不创建观察', t => {
  const { start, record, patch, events } = fixture(t)
  start(null)
  start({ kind: 'http', url: 'file:///bad' })
  patch({ environmentPending: true })
  start({ kind: 'log', text: 'ok' })
  assert.equal(record().readiness, undefined)
  assert.deepEqual(events.eventNames(), [])
})

test('日志就绪仅认本代主命令，UTF-8 逐字节到达只结算一次且不改变运行状态', t => {
  const { start, record, events, output } = fixture(t)
  const text = '就绪[ok]'
  const published = []
  start({ kind: 'log', text })
  events.on('record-changed', () => published.push(record().readiness.status))
  output(0, text, { main: false })
  output(0, text, { runSeq: 2 })
  events.emit('output', 'different', { runSeq: 1, main: true, buffer: Buffer.from(text), byteStart: 0 })
  output(0, '就绪')
  output(100, '[ok]')
  assert.deepEqual(record().readiness, { kind: 'log', status: 'waiting', runSeq: 1 })
  for (const [i, byte] of Buffer.from(text).entries()) output(200 + i, [byte])
  output(300, text)
  assert.deepEqual(record().readiness, { kind: 'log', status: 'ready', runSeq: 1 })
  assert.equal(record().state, 'running')
  assert.deepEqual(published, ['ready'])
  assert.equal(events.listenerCount('output'), 0)
})

test('换代清掉旧前缀和超时，迟到的旧块不能写入新代', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { start, patch, output, record } = fixture(t)
  start({ kind: 'log', text: 'ready', timeoutMs: 100 })
  output(0, 'rea')
  patch({ runSeq: 2 })
  start({ kind: 'log', text: 'ready' })
  output(3, 'dy')
  output(5, 'ready', { runSeq: 1 })
  t.mock.timers.tick(100)
  assert.deepEqual(record().readiness, { kind: 'log', status: 'waiting', runSeq: 2 })
  output(10, 'ready')
  assert.equal(record().readiness.status, 'ready')
})

test('就绪超时只结束观察，之后命中不能覆盖超时状态', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { start, events, output, record } = fixture(t)
  start({ kind: 'log', text: 'ready' })
  t.mock.timers.tick(29_999)
  assert.equal(record().readiness.status, 'waiting')
  t.mock.timers.tick(1)
  output(0, 'ready')
  assert.equal(record().state, 'running')
  assert.equal(record().readiness.status, 'timeout')
  assert.deepEqual(events.eventNames(), [])
})

test('停止、重启与失联取消本轮观察，迟到输出不改变停止结果', t => {
  for (const state of ['stopping', 'restarting', 'stop-unconfirmed-live', 'exited']) {
    const { start, patch, output, record, events } = fixture(t)
    start({ kind: 'log', text: 'ready' })
    patch({ state })
    output(0, 'ready')
    assert.equal(record().state, state)
    assert.equal(record().readiness.status, 'cancelled')
    assert.deepEqual(events.eventNames(), [])
  }
})

async function serverAt(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

test('TCP 连接成功即就绪，不发送 HTTP 应用数据', { timeout: 5000 }, async t => {
  const port = await serverAt(t, () => assert.fail('TCP 不应发送请求'))
  const { start, record, events } = fixture(t)
  const next = once(events, 'record-changed')
  start({ kind: 'tcp', port })
  await next
  assert.equal(record().readiness.status, 'ready')
})

test('HTTP 只直连回环，不跟随跳转或带认证；收到成功响应头即结束，无需等待响应体', { timeout: 8000 }, async t => {
  const requests = []
  const port = await serverAt(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.host, req.headers.cookie, req.headers.authorization])
    if (requests.length === 1) return res.writeHead(302, { location: '/wrong' }).end()
    res.writeHead(200).flushHeaders()
  })
  const { start, record, events } = fixture(t)
  const next = once(events, 'record-changed')
  start({ kind: 'http', url: `http://localhost:${port}/health` })
  await next
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ['GET', '/health', `localhost:${port}`, undefined, undefined]))
  assert.equal(record().readiness.status, 'ready')
})

for (const action of ['stop', 'remove', 'shutdown', 'timeout']) {
  test(`HTTP 观察中 ${action} 立即释放未返回响应头的连接和事件监听`, { timeout: 5000 }, async t => {
    if (action === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    const incoming = Promise.withResolvers()
    const port = await serverAt(t, req => incoming.resolve(req.socket))
    const { start, record, patch, events, lifetime, rows } = fixture(t)
    const timeoutMs = action === 'timeout' ? 100 : 30_000
    start({ kind: 'http', url: `http://127.0.0.1:${port}/health`, timeoutMs })
    const closed = once(await incoming.promise, 'close')
    if (action === 'stop') patch({ state: 'stopping' })
    if (action === 'shutdown') lifetime.abort()
    if (action === 'timeout') t.mock.timers.tick(timeoutMs)
    if (action === 'remove') {
      rows.delete(runId)
      events.emit('record-removed', runId)
    }
    await closed
    assert.deepEqual(events.eventNames(), [])
    if (action === 'remove') assert.equal(record(), null)
    else if (action === 'timeout') assert.equal(record().readiness.status, 'timeout')
    else assert.equal(record().readiness.status, 'cancelled')
  })
}

test('等待参数严格限定目标、工作区、条件、超时和日志关键字', async t => {
  const { wait, events } = fixture(t)
  for (const [until, options] of [
    ['other'], ['log'], ['log', { q: ' ' }], ['log', { q: 'x'.repeat(1025) }], ['ready', { q: 'x' }],
    ...[0, '10', 60001, null, 1.5, Infinity].map(timeoutMs => ['running', { timeoutMs }]),
  ]) {
    const result = await wait(until, options)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'run/invalid')
  }
  assert.equal((await wait('running', { workspace: 'other' })).code, 'workspace/unavailable')
  assert.equal((await wait('running', { runId: 'deleted' })).code, 'run/not-found')
  assert.deepEqual(events.eventNames(), [])
})

test('进入 running 不等于 ready；主进程未收到回执时不能按运行匹配', async t => {
  const { wait, patch, events } = fixture(t)
  patch({ environmentPending: true })
  const running = wait('running')
  patch({ environmentPending: false, runSeq: 2 })
  assert.deepEqual(await running, { ok: true, runId, runSeq: 2, state: 'running', until: 'running', matched: true, timedOut: false })
  const ready = await wait('ready')
  assert.equal(ready.matched, false)
  assert.equal(ready.reason, 'readiness-not-configured')
  assert.deepEqual(events.eventNames(), [])
})

test('并发等待只在本轮就绪事件时匹配；调用方取消不取消探测和其他等待', async t => {
  const { wait, start, output, events } = fixture(t)
  const controller = new AbortController()
  start({ kind: 'log', text: 'ready' })
  const cancelled = wait('ready', { signal: controller.signal })
  const pending = Array.from({ length: 20 }, () => wait('ready'))
  controller.abort()
  const result = await cancelled
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cancelled')
  output(0, 'ready')
  for (const match of await Promise.all(pending)) {
    assert.equal(match.matched, true)
    assert.equal(match.readiness.status, 'ready')
    assert.equal(match.timedOut, false)
  }
  assert.deepEqual(events.eventNames(), [])
})

test('卸载时探测的取消通知不能抢先把等待返回为正常结束', async t => {
  const { start, wait, events, lifetime } = fixture(t)
  start({ kind: 'log', text: 'ready' })
  const pending = wait('ready')
  lifetime.abort()
  assert.equal((await pending).ok, false)
  assert.equal((await pending).reason, 'cancelled')
  assert.deepEqual(events.eventNames(), [])
})

test('进入主命令后绑定就绪代次，等待中的旧号不能认领下一代结果', async t => {
  const { start, wait, patch } = fixture(t)
  start({ kind: 'log', text: 'ready' })
  const pending = wait('ready')
  patch({ runSeq: 2, readiness: { kind: 'log', status: 'ready', runSeq: 2 } })
  assert.equal((await pending).code, 'run/conflict')
})

test('等待有独立期限：等待超时不结束探测，探测超时则提前结束等待', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { start, wait, record, events } = fixture(t)
  start({ kind: 'log', text: 'ready', timeoutMs: 20_000 })
  const first = wait('ready')
  const second = wait('ready', { timeoutMs: 60_000 })
  t.mock.timers.tick(10_000)
  assert.equal((await first).reason, 'timeout')
  assert.equal((await first).timedOut, true)
  assert.equal(record().readiness.status, 'waiting')
  t.mock.timers.tick(10_000)
  assert.equal((await second).reason, 'readiness-timeout')
  assert.equal((await second).timedOut, false)
  assert.equal(record().state, 'running')
  assert.deepEqual(events.eventNames(), [])
})

test('退出只认已确认主进程终态，未启动、失联或放弃管理不能算匹配', async t => {
  const { patch, wait, events } = fixture(t)
  const pending = wait('exit')
  patch({ state: 'stopping' })
  patch({ state: 'failed-exit', exitCode: 42 })
  assert.equal((await pending).matched, true)
  assert.equal((await pending).exitCode, 42)
  assert.equal((await wait('ready')).reason, 'ended')
  for (const state of ['failed-beforeRun', 'failed-build', 'failed-spawn']) {
    patch({ state })
    assert.equal((await wait('exit')).reason, 'ended')
    assert.equal((await wait('log', { q: 'prepare' })).reason, 'ended')
  }
  for (const state of ['stop-unconfirmed-live', 'stop-unconfirmed-cleanup']) {
    patch({ state })
    assert.equal((await wait('exit')).reason, 'unconfirmed')
  }
  const lost = fixture(t, { observationLost: () => true })
  assert.equal((await lost.wait('running')).reason, 'unconfirmed')
  lost.patch({ state: 'failed-exit' })
  assert.equal((await lost.wait('exit')).reason, 'unconfirmed')
  assert.deepEqual(events.eventNames(), [])
})

test('等待重启新号以新记录为准，不认旧号停止中的状态和输出', async t => {
  const successor = 'successor'
  const { record, rows, events, wait, patch, output } = fixture(t, { pendingRestart: id => id === successor ? record() : null })
  patch({ state: 'stopping', restartTransaction: 'stopping' })
  assert.equal((await wait('running', { runId: successor, workspace: 'other' })).code, 'workspace/unavailable')
  const pending = wait('running', { runId: successor })
  output(0, 'old output')
  rows.set(successor, { ...record(), runId: successor, state: 'restarting' })
  rows.delete(runId)
  events.emit('record-removed', runId)
  rows.set(successor, { ...rows.get(successor), runSeq: 2, state: 'running', restartTransaction: null })
  events.emit('record-changed', successor)
  const result = await pending
  assert.equal(result.runId, successor)
  assert.equal(result.runSeq, 2)
  assert.equal(result.matched, true)
  assert.deepEqual(events.eventNames(), [])
})

test('重启意图取消或编号清理，立即结束等待并释放监听', async t => {
  let old
  const { record, wait, events, patch, rows } = fixture(t, { pendingRestart: () => old })
  patch({ state: 'stopping', restartTransaction: 'stopping' })
  old = record()
  const pending = wait('ready', { runId: 'successor' })
  old = null
  patch({ restartTransaction: null })
  assert.equal((await pending).code, 'run/not-found')
  const exiting = wait('exit')
  rows.delete(runId)
  events.emit('record-removed', runId)
  assert.equal((await exiting).code, 'run/not-found')
  assert.deepEqual(events.eventNames(), [])
})

test('新号尚未接管时等待超时，不返回旧号的代次与就绪状态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { wait, record, events, patch } = fixture(t, { pendingRestart: () => record() })
  patch({ state: 'stopping', restartTransaction: 'stopping', readiness: { kind: 'log', runSeq: 1, status: 'ready' } })
  const pending = wait('ready', { runId: 'successor', timeoutMs: 10 })
  t.mock.timers.tick(10)
  assert.deepEqual(await pending, {
    ok: true, runId: 'successor', state: 'restarting', runSeq: null,
    until: 'ready', timedOut: true, matched: false, reason: 'timeout',
  })
  assert.deepEqual(events.eventNames(), [])
})

async function logFixture(t, bytes, beforeRead, visible = bytes.length) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-wait-'))
  const handle = await open(join(dir, 'current.log'), 'w+')
  t.after(async () => {
    await handle.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  await handle.writeFile(bytes)
  let reads = 0
  const snapshot = async (record, consume) => {
    reads++
    await beforeRead?.()
    return consume({ handle, resolved: { runSeq: record.runSeq, cleared: true, clean: true, total: visible, writtenPos: bytes.length } })
  }
  return { ...fixture(t, { windowOfResolved: snapshot }), reads: () => reads }
}

test('冷开：截断失败的主日志边界和未接管事实不能丢失', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-boundary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const mark of [{ mainStartByte: 6 }, { environmentPending: true }]) {
    const { wait, record, patch } = await logFixture(t, Buffer.from('ready\nstart'))
    const row = { ...record(), configId: 'app', state: 'failed-exit', ...mark }
    assert.ok((await writeRuns(dir, [row])).ok)
    patch((await readRuns(dir)).records[0])
    assert.equal((await wait('log', { q: 'ready' })).reason, 'ended', JSON.stringify(mark))
  }
})

test('展示窗口暂扣半个汉字时，日志等待用已写水位拼接后续字节', async t => {
  const bytes = Buffer.from('就绪')
  const { wait, output, patch } = await logFixture(t, bytes.subarray(0, 5), null, 3)
  const pending = wait('log', { q: '就绪' })
  output(5, bytes.subarray(5))
  patch({ state: 'exited', exitCode: 0 })
  assert.equal((await pending).matched, true)
})

test('日志等待只取主命令尾窗一次，后续逐块匹配，不将前置日志与旧代混入', async t => {
  const { patch, wait, reads, output, events } = await logFixture(t, Buffer.from('old-ready\nmain'))
  patch({ state: 'building' })
  const pending = wait('log', { q: 'ready' })
  output(0, 'ready', { main: false })
  assert.equal(reads(), 0)
  patch({ state: 'running', runSeq: 2, mainStartByte: 10 })
  output(14, 'ready', { runSeq: 1 })
  for (let i = 0; i < 100; i++) output(14 + i, 'x')
  patch({ state: 'exited', exitCode: 0 })
  assert.equal((await pending).reason, 'ended')
  assert.equal(reads(), 1)
  assert.deepEqual(events.eventNames(), [])
})

test('等待日志时快照与并发追加拼成一个 UTF-8 关键字，不漏读边界字节', async t => {
  const gate = Promise.withResolvers()
  const bytes = Buffer.from('服务就绪')
  const { wait, output, events, reads } = await logFixture(t, bytes.subarray(0, 5), () => gate.promise)
  const pending = wait('log', { q: '服务就绪' })
  for (let i = 5; i < bytes.length; i++) output(i, bytes.subarray(i, i + 1))
  gate.resolve()
  assert.equal((await pending).matched, true)
  assert.equal(reads(), 1)
  assert.deepEqual(events.eventNames(), [])
})

test('关键字分布在快照、读取期间和读取完成后三段时仍能命中', async t => {
  const snapshot = Promise.withResolvers()
  const { wait, patch, output } = fixture(t, { windowOfResolved: () => snapshot.promise })
  const pending = wait('log', { q: 'ready' })
  output(2, 'ad')
  snapshot.resolve({ buffer: Buffer.from('re'), end: 2 })
  await new Promise(resolve => setImmediate(resolve))
  output(4, 'y')
  patch({ state: 'exited', exitCode: 0 })
  assert.equal((await pending).matched, true)
})

test('停止前仍在环境准备时不得从准备日志返回命中', async t => {
  const { wait, patch, reads } = await logFixture(t, Buffer.from('ready'))
  patch({ state: 'stopping', environmentPending: true })
  const pending = wait('log', { q: 'ready' })
  patch({ state: 'stopped' })
  assert.equal((await pending).reason, 'ended')
  assert.equal(reads(), 0)
})

test('主命令已退出时仍可匹配本代尾部已有日志，较早的内容不做全文件搜索', async t => {
  const { wait, patch } = await logFixture(t, Buffer.from(`early${'x'.repeat(256 * 1024)}late`))
  patch({ state: 'exited', exitCode: 0 })
  assert.equal((await wait('log', { q: 'early' })).reason, 'ended')
  assert.equal((await wait('log', { q: 'late' })).matched, true)
})

test('日志读取在途可及时取消、超时和卸载；读完后的迟到结果不能复活等待', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers()
  const { wait, record, events, lifetime } = fixture(t, { windowOfResolved: () => gate.promise })
  const controller = new AbortController()
  const options = { q: 'late', signal: controller.signal }
  const timeout = wait('log', { ...options, timeoutMs: 1 })
  const aborted = wait('log', options)
  const shutdown = wait('log', { q: 'late' })
  t.mock.timers.tick(1)
  assert.equal((await timeout).reason, 'timeout')
  controller.abort()
  assert.equal((await aborted).reason, 'cancelled')
  assert.equal((await wait('log', options)).reason, 'cancelled')
  lifetime.abort()
  assert.equal((await shutdown).ok, false)
  gate.resolve(null)
  assert.deepEqual(events.eventNames(), [])
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(record().state, 'running')
})

test('日志读取期间换代，不能用新代日志满足旧请求', async t => {
  const gate = Promise.withResolvers()
  const { wait, patch, output, events } = await logFixture(t, Buffer.from('ready'), () => gate.promise)
  const pending = wait('log', { q: 'ready' })
  patch({ runSeq: 2 })
  output(0, 'ready')
  gate.resolve()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 'run/conflict')
  assert.deepEqual(events.eventNames(), [])
})
