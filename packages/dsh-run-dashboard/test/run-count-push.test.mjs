import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import { subscribeRunCounts } from '../src/client-run-counts.js'
import { createFrameHub, createFrameSource, HEARTBEAT_INTERVAL_MS } from '../src/lib/frames.mjs'
import { config, eventSourceStub, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A, WS_B } from './helpers/panel-harness.mjs'

const local = { runId: 'web-a', runSeq: 1, configId: 'web', workspace: WS_A.path, state: 'running' }
const remote = { ...local, runId: 'web-b', workspace: WS_B.path }
const pending = { ...remote, configId: 'db', runId: 'db-b', state: 'stop-unconfirmed-live' }
const snapshot = (...runs) => ({ ok: true, runs: runs.map(({ runId, runSeq, state }) => ({ runId, runSeq, state })) })

test('全局心跳按拍共享计数快照，慢连接跳过，日志连接只保活，无订阅时不读库', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let reads = 0
  let state = { ok: true, runs: [local, pending, { ...remote, environmentPending: true },
    { ...remote, runId: 'closing', state: 'stopping' }, { ...remote, runId: 'done', state: 'exited' }] }
  const hub = createFrameHub({ recordOf: () => null, runsState: () => { reads++; return state } }).attach(createFrameSource())
  t.after(() => {
    clearInterval(hub.heartbeat)
    for (const stream of hub.connections) hub.closeConnection(stream)
  })
  const connect = async (clientId, query = '') => {
    const chunks = []
    const res = Object.assign(new EventEmitter(), { writeHead() {}, write(chunk) { chunks.push(chunk); return true }, end() {} })
    await hub.subscribe({ res, url: new URL(`http://host/events?clientId=${clientId}${query}`) })
    return { res, chunks }
  }
  const beat = () => t.mock.timers.tick(HEARTBEAT_INTERVAL_MS)
  const log = await connect('a', '&runId=web-a')
  beat()
  assert.equal(reads, 0)
  const a = await connect('a')
  const b = await connect('b')
  const events = stream => [...stream.chunks.join('').matchAll(/^event: run-counts\ndata: (.+)$/gm)].map(match => JSON.parse(match[1]))
  beat()
  assert.deepEqual(events(a), [snapshot(local, pending)])
  assert.deepEqual(events(b), events(a))
  assert.equal(reads, 1)
  state.runs[2].environmentPending = false
  beat()
  assert.deepEqual(events(a).at(-1), snapshot(local, pending, remote))
  state = { ok: false, reason: 'store/corrupted', detail: 'private' }
  b.res.write = chunk => { b.chunks.push(chunk); return false }
  beat()
  assert.deepEqual(events(a).at(-1), { ok: false })
  state = { ok: true, runs: [] }
  beat()
  assert.deepEqual(events(a).at(-1), snapshot())
  assert.equal(events(b).length, 3)
  b.res.emit('drain')
  beat()
  assert.deepEqual(events(b).at(-1), snapshot())
  assert.equal(events(a).length, 5, '相同快照仍按拍发送，漏一帧也能校正')
  assert.deepEqual(events(log), [])
  assert.match(log.chunks.join(''), /: ping/)
  a.res.emit('close')
  b.res.emit('close')
  beat()
  assert.equal(reads, 5)
})

async function mount(t, getRuns) {
  const p = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes({ path, method }) {
      if (path === '/runs') return getRuns(method)
      if (path === '/scan') return scanOf(WS_A.path, [config('web', 1)], [], [])
      if (path.endsWith('/log')) return { ok: true, lines: [], runSeq: 1, atEnd: true, nextByte: 0 }
      return { ok: true }
    },
  })
  t.after(() => p.dispose())
  const q = selector => p.document.querySelector(selector)
  const stream = () => p.sources.findLast(source => !source.url.includes('runId='))
  return {
    p, q, stream,
    push: data => p.deliverRaw(stream(), 'run-counts', { data: JSON.stringify(data) }),
    badge: () => q('.rd-ball-badge')?.textContent ?? null,
    other: () => q('[data-role="other-header"]')?.textContent ?? null,
    runs: () => p.calls.filter(call => call.path === '/runs').length,
  }
}

test('悬浮球首读失败后由全局心跳恢复，增量即时更新，损坏不算零，归零不轮询', async t => {
  const { p, stream, push, badge } = await mount(t, () => { throw new Error('offline') })
  assert.equal(badge(), '未知')
  assert.ok(stream(), '收起时也应有全局订阅')
  const before = p.calls.length
  await push(snapshot(local, pending))
  assert.equal(badge(), '1')
  await p.emitFrame({ kind: 'state', ...remote })
  await p.emitFrame({ kind: 'state', ...remote })
  await p.emitFrame({ kind: 'state', ...remote, runId: 'ai-once:x', ephemeral: true })
  assert.equal(badge(), '2')
  await p.emitFrame({ kind: 'end', runId: local.runId, runSeq: 1, reason: 'cleared' })
  assert.equal(badge(), '1')
  await p.deliverRaw(stream(), 'error')
  assert.equal(badge(), '1', '网络中断不应抹掉已知数')
  await p.deliverRaw(stream(), 'open')
  await push({ ok: true, runs: [null] })
  assert.equal(badge(), '1')
  await push({ ok: false })
  assert.equal(badge(), '未知')
  await push(snapshot(remote))
  await push(snapshot())
  await push(snapshot())
  assert.equal(badge(), null)
  assert.equal(p.calls.length, before)
  assert.equal(p.sources.length, 1)
})

test('收起后迟到的旧快照不能撤销新心跳和实时帧，切换面板只用一条全局流', async t => {
  const { p, q, badge, push } = await mount(t, () => ({ ok: true, runs: [] }))
  await p.click(q('.rd-ball'))
  const release = p.hold('/runs')
  await p.click(q('.rd-float-close'))
  await push(snapshot(remote))
  await p.emitFrame({ kind: 'state', ...local })
  release()
  await p.refresh()
  assert.equal(badge(), '2')
  assert.equal(p.sources.length, 1)
})

test('面板重新展开读取失败，无关增量不能把上次面板的旧数字写回球', async t => {
  let data = { ok: true, runs: [] }
  const { p, q, push, badge } = await mount(t, () => data)
  await p.click(q('.rd-ball'))
  await p.click(q('.rd-float-close'))
  await push(snapshot(remote))
  assert.equal(badge(), '1')
  data = { ok: false, code: 'network' }
  await p.click(q('.rd-ball'))
  await p.emitFrame({ kind: 'state', ...local, state: 'stopped' })
  await p.click(q('.rd-float-close'))
  assert.equal(badge(), '1')
  await p.click(q('.rd-ball'))
  await push(snapshot())
  await p.click(q('.rd-float-close'))
  assert.equal(badge(), null)
})

test('启动受理悬挂不拦截其他工作区的计数恢复，不重复提交', async t => {
  let rows = []
  const gate = Promise.withResolvers()
  const { p, q, push, other } = await mount(t, method => method === 'POST' ? gate.promise : { ok: true, runs: rows })
  await p.click(q('.rd-ball'))
  await p.contextMenu(q('[data-config-id="web"]'))
  await p.click(q('[data-menu-item="run"]'))
  rows = [remote]
  await push(snapshot(remote))
  assert.match(other() ?? '', /其他工作区\(1\)/)
  gate.resolve({ ok: false, code: 'run/conflict' })
  await p.refresh()
  assert.equal(p.calls.filter(call => call.path === '/runs' && call.method === 'POST').length, 1)
})

test('收起后启动回执才抵达，旧面板的行回读不得撤销球收到的心跳', async t => {
  const gate = Promise.withResolvers()
  const { p, q, push, badge } = await mount(t, method => method === 'POST' ? gate.promise : { ok: true, runs: [] })
  await p.click(q('.rd-ball'))
  await p.contextMenu(q('[data-config-id="web"]'))
  await p.click(q('[data-menu-item="run"]'))
  await p.click(q('.rd-float-close'))
  const pending = p.holdEach('/scan')
  gate.resolve({ ok: true, ...local, state: 'queued' })
  await p.refresh()
  await pending.waitFor(1)
  await push(snapshot(remote))
  assert.equal(badge(), '1')
  pending.release(0)
  pending.stop()
  await p.refresh()
  await p.emitFrame({ kind: 'state', ...local, state: 'stopped' })
  assert.equal(badge(), '1')
})

test('重放与收起读取连续失败，沿用面板最新已知计数，不退回展开前的值', async t => {
  let data = { ok: true, runs: [] }
  const { p, q, stream, badge } = await mount(t, () => data)
  data = { ok: true, runs: [local] }
  await p.click(q('.rd-ball'))
  data = { ok: false, code: 'network' }
  await p.deliverRaw(stream(), 'error')
  await p.deliverRaw(stream(), 'open')
  await p.click(q('.rd-float-close'))
  assert.equal(badge(), '1')
})

test('面板漏帧且总数相同：按身份补读外区行和待确认数；归零不影响选中日志', async t => {
  let rows = [local]
  const { p, q, push, other, runs } = await mount(t, () => ({ ok: true, runs: rows }))
  await p.click(q('.rd-ball'))
  await p.click(q('[data-run-id="web-a"]'))
  const before = runs()
  rows = [{ ...local, state: 'stopped' }, remote]
  await push(snapshot(remote))
  assert.match(other() ?? '', /其他工作区\(1\)/)
  assert.equal(q('[data-run-id="web-a"]').dataset.state, 'stopped')
  rows = [...rows, pending]
  await push(snapshot(remote, pending))
  assert.match(other(), /1 个待确认/)
  await push(snapshot(pending, remote))
  assert.equal(runs(), before + 2)
  rows = [rows[0]]
  await push(snapshot())
  assert.equal(other(), null)
  const calls = p.calls.length
  await push(snapshot())
  await push(snapshot())
  assert.equal(p.calls.length, calls)
  assert.equal(p.selectedSources().length, 1, '列表校准不重建选中流')
})

test('面板首读失败：重复心跳只补一次，保留在途实时变化，不重读配置', async t => {
  let response = { ok: false, code: 'network' }
  const { p, q, push, other, runs } = await mount(t, () => response)
  await p.click(q('.rd-ball'))
  assert.ok(q('[data-role="retry-runs"]'))
  const before = runs()
  const release = p.hold('/runs')
  response = { ok: true, runs: [] }
  await push(snapshot())
  await push(snapshot())
  assert.equal(runs(), before + 1)
  await p.emitFrame({ kind: 'state', ...remote })
  release()
  await p.refresh()
  assert.equal(q('[data-role="retry-runs"]'), null)
  assert.match(other(), /其他工作区\(1\)/)
  await push(snapshot(remote))
  assert.equal(runs(), before + 1)
  assert.equal(p.calls.filter(call => call.path === '/scan').length, 1)
})

test('面板补读仍失败：等后续心跳退避重试，恢复一致后不再读', async t => {
  let response = { ok: false, code: 'network' }
  const { p, q, push, other, runs } = await mount(t, () => response)
  await p.click(q('.rd-ball'))
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const before = runs()
  await push(snapshot(remote))
  now += HEARTBEAT_INTERVAL_MS
  await push(snapshot(remote))
  await push(snapshot(remote))
  assert.equal(runs(), before + 1)
  assert.ok(q('[data-role="retry-runs"]'))
  response = { ok: true, runs: [remote] }
  now += HEARTBEAT_INTERVAL_MS
  await push(snapshot(remote))
  assert.match(other(), /其他工作区\(1\)/)
  now += HEARTBEAT_INTERVAL_MS * 10
  await push(snapshot(remote))
  assert.equal(runs(), before + 2)
})

function delayedTimers(t) {
  const { setTimeout, clearTimeout } = globalThis
  const timers = new Map()
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (!delay) return setTimeout(fn, delay, ...args)
    const id = Symbol()
    timers.set(id, { fn, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => { if (!timers.delete(id)) clearTimeout(id) })
  return timers
}

test('校准请求悬挂后续心跳仍能恢复，超时的旧响应不会抹掉新记录', async t => {
  let rows = []
  const { p, q, push, other, runs } = await mount(t, () => ({ ok: true, runs: rows }))
  await p.click(q('.rd-ball'))
  const timers = delayedTimers(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const gate = p.holdEach('/runs')
  const before = runs()
  await push(snapshot(remote))
  await gate.waitFor(1)
  gate.stop()
  await p.React.act(async () => {
    now += 2 * HEARTBEAT_INTERVAL_MS
    for (const [id, { delay, fn }] of timers) {
      if (delay > 2 * HEARTBEAT_INTERVAL_MS) continue
      timers.delete(id)
      fn()
    }
  })
  rows = [remote]
  now += 2 * HEARTBEAT_INTERVAL_MS
  await push(snapshot(remote))
  assert.equal(runs(), before + 2)
  assert.match(other() ?? '', /其他工作区\(1\)/)
  rows = []
  gate.release(0)
  await p.refresh()
  assert.match(other(), /其他工作区\(1\)/)
})

test('校准跨断线时释放悬挂读取，重连后可继续校准，旧响应不会撤销新快照', async t => {
  let rows = []
  const { p, q, push, stream, other } = await mount(t, () => ({ ok: true, runs: rows }))
  await p.click(q('.rd-ball'))
  const gate = p.holdEach('/runs')
  await push(snapshot(remote))
  await gate.waitFor(1)
  gate.stop()
  await p.deliverRaw(stream(), 'error')
  await p.deliverRaw(stream(), 'open')
  rows = [remote]
  await push(snapshot(remote))
  assert.match(other() ?? '', /其他工作区\(1\)/)
  rows = []
  gate.release(0)
  await p.refresh()
  assert.match(other(), /其他工作区\(1\)/)
})

test('全局连接永久关闭后退避重建，旧连接回调无效，卸载取消重试', async t => {
  const { p, q, stream, badge } = await mount(t, () => ({ ok: true, runs: [local] }))
  await p.click(q('.rd-ball'))
  const old = stream()
  const timers = delayedTimers(t)
  const fail = async source => {
    source.readyState = 2
    await p.React.act(async () => {
      for (const fn of source.listeners.get('error')) fn({})
    })
    assert.equal(timers.size, 1)
    return [...timers.values()][0].delay
  }
  const delay = await fail(old)
  assert.ok(delay >= 1000)
  const [[id, { fn }]] = timers
  timers.delete(id)
  fn()
  assert.notEqual(stream(), old)
  await p.click(q('.rd-float-close'))
  await p.React.act(async () => {
    for (const listener of old.listeners.get('run-counts')) listener({ data: JSON.stringify(snapshot()) })
  })
  assert.equal(badge(), '1')
  assert.ok(await fail(stream()) > delay)
  await p.dispose()
  assert.equal(timers.size, 0)
})

test('全局流心跳不断时不重连；静默断流后仅重建一次，恢复收帧后再次等待', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  const sources = []
  globalThis.EventSource = eventSourceStub([], sources)
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else delete globalThis.EventSource
  })
  const snapshots = []
  const close = subscribeRunCounts('/events', { current: { counts: snapshot => snapshots.push(snapshot) } })
  const heartbeat = () => sources.at(-1).deliver('run-counts', { data: JSON.stringify(snapshot()) })
  const tick = () => t.mock.timers.tick(HEARTBEAT_INTERVAL_MS)
  for (let i = 0; i < 5; i++) {
    tick()
    heartbeat()
  }
  assert.equal(sources.length, 1)
  for (let i = 0; i < 4; i++) tick()
  assert.equal(sources[0].readyState, 2)
  assert.equal(sources.length, 2)
  heartbeat()
  assert.equal(snapshots.length, 6)
  close()
  for (let i = 0; i < 4; i++) tick()
  assert.equal(sources[1].readyState, 2)
  assert.equal(sources.length, 2)
})
