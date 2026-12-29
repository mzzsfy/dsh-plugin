import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import { RUN_COUNTS_INTERVAL_MS } from '../src/shared/run-counts.js'
import { publishRunCounts } from '../src/lib/run-counts.mjs'
import { config, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A, WS_B } from './helpers/panel-harness.mjs'

const local = { runId: 'web-a', runSeq: 1, configId: 'web', workspace: WS_A.path, state: 'running' }
const remote = { ...local, runId: 'web-b', workspace: WS_B.path }
const pending = { ...remote, configId: 'db', runId: 'db-b', state: 'stop-unconfirmed-live' }
const snapshot = (...runs) => ({ ok: true, runs: runs.map(({ runId, runSeq, state }) => ({ runId, runSeq, state })) })

test('公共通知：有订阅才推送，按周期校准、在场变化补发，卸载停止', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  let reads = 0
  let state = { ok: true, runs: [local, pending, { ...remote, environmentPending: true },
    { ...remote, runId: 'closing', state: 'stopping' }, { ...remote, runId: 'done', state: 'exited' }] }
  const events = new EventEmitter()
  const messages = []
  const listen = (event, fn) => {
    events.on(event, fn)
    return () => events.off(event, fn)
  }
  const bus = { onPresence: fn => listen('presence', fn), publish: data => messages.push(data) }
  const store = { on: listen, runsState() { reads++; return state } }
  const stop = publishRunCounts(bus, store)
  const beat = () => t.mock.timers.tick(RUN_COUNTS_INTERVAL_MS)
  events.emit('presence', 0)
  events.emit('record', null, local)
  beat()
  assert.equal(reads, 0)
  events.emit('presence', 1)
  const expected = { type: 'run-counts', ...snapshot(local, pending) }
  assert.deepEqual(messages, [expected])
  beat()
  assert.deepEqual(messages, [expected, expected], '相同快照仍按周期发送，漏一条也能校正')
  events.emit('presence', 2)
  t.mock.timers.tick(1000)
  assert.equal(messages.length, 3)
  const preparing = state.runs[2]
  state.runs[2] = remote
  events.emit('record', preparing, remote)
  t.mock.timers.tick(1000)
  assert.deepEqual(messages.at(-1), { type: 'run-counts', ...snapshot(local, pending, remote) })
  events.emit('record', remote, { ...remote, history: 'ignored' })
  t.mock.timers.tick(1000)
  assert.equal(messages.length, 4)
  state = { ok: false, reason: 'store/corrupted', detail: 'private' }
  beat()
  assert.deepEqual(messages.at(-1), { type: 'run-counts', ok: false })
  state = { ok: true, runs: [] }
  events.emit('removed', local.runId, 'cleared', local)
  t.mock.timers.tick(1000)
  assert.deepEqual(messages.at(-1), { type: 'run-counts', ...snapshot() })
  events.emit('record', null, remote)
  events.emit('presence', 0)
  const before = reads
  beat()
  assert.equal(reads, before)
  events.emit('presence', 1)
  assert.equal(reads, before + 1)
  stop()
  beat()
  assert.equal(reads, before + 1)
  assert.deepEqual(events.eventNames(), [])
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
    push: data => p.emitBus({ type: 'run-counts', ...data }),
    badge: () => q('.rd-ball-badge')?.textContent ?? null,
    other: () => q('[data-role="other-header"]')?.textContent ?? null,
    runs: () => p.calls.filter(call => call.path === '/runs').length,
  }
}

test('悬浮球首读失败按零不显示徽章，由公共通知恢复，归零不轮询，收起不订阅 SSE', async t => {
  const { p, push, badge } = await mount(t, () => { throw new Error('offline') })
  assert.equal(badge(), null)
  assert.equal(p.busListenerCount(), 1)
  assert.equal(p.sources.length, 0)
  const before = p.calls.length
  await push(snapshot(local, pending))
  assert.equal(badge(), '1')
  await push(snapshot(local, remote))
  await push(snapshot({ ...remote, runId: 'ai-once:x' }))
  assert.equal(badge(), '2')
  await push(snapshot(remote))
  assert.equal(badge(), '1')
  await p.emitBus({ type: 'ai-task-run' })
  await push({ ok: true, runs: [null] })
  assert.equal(badge(), '1')
  await push({ ok: false })
  assert.equal(badge(), null, '读取失败按零个运行中，不显示徽章')
  await push(snapshot(remote))
  assert.equal(badge(), '1')
  await push(snapshot())
  await push(snapshot())
  assert.equal(badge(), null)
  assert.equal(p.calls.length, before)
  assert.equal(p.sources.length, 0)
  const { busListenerCount } = p
  await p.dispose()
  assert.equal(busListenerCount(), 0)
})

test('收起后迟到的旧快照不能撤销新通知，切换面板复用总线订阅且关闭状态流', async t => {
  const { p, q, badge, push } = await mount(t, () => ({ ok: true, runs: [] }))
  await p.click(q('.rd-ball'))
  assert.equal(p.busListenerCount(), 1)
  assert.equal(p.sources.length, 1)
  const release = p.hold('/runs')
  await p.click(q('.rd-float-close'))
  await push(snapshot(remote))
  await push(snapshot(remote, local))
  release()
  await p.refresh()
  assert.equal(badge(), '2')
  assert.equal(p.sources[0].readyState, 2)
  assert.equal(p.busListenerCount(), 1)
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
  await p.deliverRaw(p.sources.at(-1), 'message', { data: JSON.stringify({ kind: 'state', ...local, state: 'stopped' }) })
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

for (const late of [false, true]) {
  test(`收起${late ? '后' : '前'}启动回执抵达，旧面板的行回读不得撤销球收到的公共通知`, async t => {
    const gate = Promise.withResolvers()
    const { p, q, push, badge } = await mount(t, method => method === 'POST' ? gate.promise : { ok: true, runs: [] })
    await p.click(q('.rd-ball'))
    await p.contextMenu(q('[data-config-id="web"]'))
    await p.click(q('[data-menu-item="run"]'))
    if (late) await p.click(q('.rd-float-close'))
    const scans = () => p.calls.filter(call => call.path === '/scan').length
    const before = scans()
    const pending = p.holdEach('/scan')
    gate.resolve({ ok: true, ...local, state: 'queued' })
    await p.refresh()
    if (late) assert.equal(scans(), before, '收起后不再发起新的行回读')
    else {
      await pending.waitFor(1)
      await p.click(q('.rd-float-close'))
    }
    await push(snapshot(remote))
    assert.equal(badge(), '1')
    if (!late) pending.release(0)
    pending.stop()
    await p.refresh()
    const releaseFailed = p.hold('/runs')
    await p.click(q('.rd-ball'))
    await p.click(q('.rd-float-close'))
    assert.equal(badge(), '1')
    releaseFailed()
    await p.refresh()
  })
}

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

test('面板首读失败：重复通知只补一次，保留在途实时变化，不重读配置', async t => {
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

test('校准期间又收到更新的通知：按最后一条核对，不让迟到的列表撤销归零', async t => {
  let response = { ok: true, runs: [] }
  const { p, q, push, other, runs } = await mount(t, () => response)
  await p.click(q('.rd-ball'))
  const before = runs()
  const gate = Promise.withResolvers()
  response = gate.promise
  await push(snapshot(remote))
  await push(snapshot(local))
  await push(snapshot())
  assert.equal(runs(), before + 1)
  response = { ok: false, code: 'network' }
  gate.resolve({ ok: true, runs: [remote] })
  await p.refresh()
  assert.equal(other(), null)
  assert.ok(runs() <= before + 2)
})

for (const phase of ['首次读取', '断线重放', '操作回读']) {
  test(`${phase}收到更新的计数后，迟到的运行行在后续补读结束前也不能显示`, async t => {
    let response = { ok: true, runs: [] }
    const { p, q, stream, push, other, runs } = await mount(t, method => method === 'POST'
      ? { ok: true, ...local, state: 'queued' } : response)
    if (phase !== '首次读取') await p.click(q('.rd-ball'))
    const before = runs()
    const old = Promise.withResolvers(), fresh = Promise.withResolvers()
    response = old.promise
    if (phase === '首次读取') await p.click(q('.rd-ball'))
    else if (phase === '断线重放') {
      await p.deliverRaw(stream(), 'error')
      await p.deliverRaw(stream(), 'open')
    } else {
      await p.contextMenu(q('[data-config-id="web"]'))
      await p.click(q('[data-menu-item="run"]'))
    }
    assert.ok(runs() > before)
    await push(snapshot())
    response = fresh.promise
    old.resolve({ ok: true, runs: [remote] })
    await p.refresh()
    assert.equal(other(), null)
    assert.equal(p.pageSession.replayPending, false)
    assert.ok(q('[data-config-id="web"]'))
    fresh.resolve({ ok: false, code: 'network' })
    await p.refresh()
    assert.equal(other(), null)
  })
}

test('重放尚未落地时公共通知已归零：丢弃冲突的暂存状态，保留通知之后的新帧及选中日志', async t => {
  let response = { ok: true, runs: [local] }
  const { p, q, stream, push, other } = await mount(t, () => response)
  await p.click(q('.rd-ball'))
  await p.click(q('[data-run-id="web-a"]'))
  const old = Promise.withResolvers(), fresh = Promise.withResolvers()
  response = old.promise
  await p.deliverRaw(stream(), 'error')
  await p.deliverRaw(stream(), 'open')
  await p.emitFrame({ kind: 'state', ...remote })
  await push(snapshot())
  await p.emitFrame({ kind: 'state', ...local, runSeq: 2 })
  response = fresh.promise
  old.resolve({ ok: true, runs: [remote] })
  await p.refresh()
  assert.equal(other(), null)
  assert.equal(p.pageSession.state.runs.find(row => row.runId === local.runId)?.runSeq, 2)
  assert.equal(p.pageSession.replayPending, false)
  assert.equal(p.selectedSources().filter(s => s.readyState !== 2).length, 1)
  fresh.resolve({ ok: false, code: 'network' })
  await p.refresh()
  assert.equal(other(), null)
})

test('面板补读仍失败：等后续通知退避重试，恢复一致后不再读', async t => {
  let response = { ok: false, code: 'network' }
  const { p, q, push, other, runs } = await mount(t, () => response)
  await p.click(q('.rd-ball'))
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const before = runs()
  await push(snapshot(remote))
  now += RUN_COUNTS_INTERVAL_MS
  await push(snapshot(remote))
  await push(snapshot(remote))
  assert.equal(runs(), before + 1)
  assert.ok(q('[data-role="retry-runs"]'))
  response = { ok: true, runs: [remote] }
  now += RUN_COUNTS_INTERVAL_MS
  await push(snapshot(remote))
  assert.match(other(), /其他工作区\(1\)/)
  now += RUN_COUNTS_INTERVAL_MS * 10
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

test('校准请求悬挂后续通知仍能恢复，超时的旧响应不会抹掉新记录', async t => {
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
    now += 2 * RUN_COUNTS_INTERVAL_MS
    for (const [id, { delay, fn }] of timers) {
      if (delay > 2 * RUN_COUNTS_INTERVAL_MS) continue
      timers.delete(id)
      fn()
    }
  })
  rows = [remote]
  now += 2 * RUN_COUNTS_INTERVAL_MS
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

test('仅面板状态流被永久关闭，重建后恢复选中日志，收起不再重建', async t => {
  const { p, q, stream, push } = await mount(t, () => ({ ok: true, runs: [local] }))
  await p.click(q('.rd-ball'))
  await p.click(q('[data-run-id="web-a"]'))
  const old = stream()
  const timers = delayedTimers(t)
  const fail = async source => {
    source.readyState = 2
    await p.React.act(async () => { for (const fn of source.listeners.get('error')) fn({}) })
  }
  await fail(old)
  await push(snapshot(local))
  assert.equal(p.selectedSources()[0].readyState, 2)
  assert.equal(timers.size, 1)
  const [[id, { fn }]] = timers
  timers.delete(id)
  fn()
  assert.notEqual(stream(), old)
  await p.deliverRaw(stream(), 'open')
  assert.equal(p.pageSession.replayPending, false)
  assert.equal(p.selectedSources().filter(s => s.readyState !== 2).length, 1)
  await fail(old)
  assert.equal(p.pageSession.replayPending, false, '不再接收旧连接的事件')
  await fail(stream())
  assert.equal(timers.size, 1)
  await p.click(q('.rd-float-close'))
  assert.equal(timers.size, 0)
})

test('展开时原状态流断开也不阻塞公共通知校准，选中日志仍等状态流恢复', async t => {
  let rows = []
  const { p, q, stream, push, other } = await mount(t, () => ({ ok: true, runs: rows }))
  await p.click(q('.rd-ball'))
  await p.deliverRaw(stream(), 'error')
  rows = [remote]
  await push(snapshot(remote))
  assert.match(other() ?? '', /其他工作区\(1\)/)
  assert.equal(p.pageSession.replayPending, true)
  await p.deliverRaw(stream(), 'open')
  assert.equal(p.pageSession.replayPending, false)
  assert.equal(p.sources.length, 1)
})
