import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import WebSocket from 'ws'
import { sessionMux } from './behavior/session-mux.mjs'
import { verifySettingsWrite } from './behavior/sessions.mjs'
import { browserLogout } from './e2e/password.mjs'

function fixture(mode = 'C') {
  const abort = new AbortController()
  const station = { mode, signal: abort.signal, base: 'http://fixture.invalid' }
  const results = []
  let phase
  const tools = {
    MUX: '/api/remote.mux', IO_MS: 1000,
    requireHost: () => station.signal.throwIfAborted(),
    stage(name) { phase = name },
    record(data, pass) {
      results.push({ phase, data, pass })
      if (pass === false) throw new Error(phase)
    },
  }
  return { station, tools, results, abort }
}

function muxFixture(t) {
  const { station, tools, abort, results } = fixture()
  const sockets = []
  const mux = sessionMux(station, tools, () => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.CONNECTING,
      streams: [],
      send(text) {
        const { streamId } = JSON.parse(text)
        this.streams.push(streamId)
        this.reply(streamId)
      },
      reply(streamId) {
        this.emit('message', JSON.stringify({ type: 'item', streamId, value: { type: 'ready', clientId: 'test' } }))
      },
      terminate() {
        if (this.readyState === WebSocket.CLOSED) return
        this.readyState = WebSocket.CLOSED
        this.emit('close')
      },
    })
    sockets.push(socket)
    queueMicrotask(() => {
      if (socket.readyState !== WebSocket.CONNECTING) return
      socket.readyState = WebSocket.OPEN
      socket.emit('open')
    })
    return socket
  })
  t.after(async () => {
    await mux.dispose()
    assert.equal(getEventListeners(station.signal, 'abort').length, 0)
    for (const socket of sockets) {
      assert.equal(socket.readyState, WebSocket.CLOSED)
      assert.deepEqual(socket.eventNames(), [])
    }
  })
  return { mux, sockets, abort, results }
}

for (const [name, indices] of [['空列表', []], ['缺一条', [0]], ['重复', [0, 0]], ['多一条', [0, 1, 2]]]) {
  test(`AUTH-06 操作前连接${name}，不能证明两条不同连接均存活`, async t => {
    const { mux, sockets } = muxFixture(t)
    for (const index of new Set(indices)) await mux.open(`socket-${index}`, 'fixture')
    assert.throws(() => mux.before('rotate', ...indices.map(i => sockets[i])), /:before/)
  })
}

for (const [action, name, indices] of [
  ['revoke', '无目标', []], ['revoke', '重复目标', [0, 0]], ['revoke', '多传目标', [0, 1]],
  ['rotate', '无目标', []], ['rotate', '缺一条', [0]], ['rotate', '重复目标', [0, 0]],
]) {
  test(`AUTH-06 ${action} 关闭证据${name}，即使传入连接均已关闭也不能通过`, async t => {
    const { mux, sockets, results } = muxFixture(t)
    for (const index of new Set(indices)) (await mux.open(`socket-${index}`, 'fixture')).terminate()
    await assert.rejects(mux.closed(action, ...indices.map(i => sockets[i])), /:closed/)
    assert.equal(results.at(-1).data.closed, sockets.length)
  })
}

test('AUTH-06 定向撤销时已在关闭中的连接不能作为撤销证据', async t => {
  const { mux } = muxFixture(t)
  const first = await mux.open('first', 'first')
  const second = await mux.open('second', 'second')
  first.readyState = WebSocket.CLOSING
  assert.throws(() => mux.before('revoke', first, second), /revoke/)
})

test('AUTH-06 定向撤销后原连接另开事件流，改密须观察两条连接各自关闭', async t => {
  const { mux, sockets, results } = muxFixture(t)
  const first = await mux.open('first', 'first')
  const second = await mux.open('second', 'second')
  mux.before('revoke', first, second)
  first.terminate()
  await mux.closed('revoke', first)
  await mux.ready('retained', second)
  assert.equal(sockets.length, 2)
  assert.equal(new Set(second.streams).size, 2)
  const third = await mux.open('third', 'third')
  mux.before('rotate', second, third)
  second.terminate()
  const closed = mux.closed('rotate', second, third)
  queueMicrotask(() => third.terminate())
  await closed
  assert.equal(results.length, 8)
  assert.deepEqual(results.filter(row => row.phase.endsWith(':closed')), [
    { phase: 'AUTH-06:first-revoked:closed', data: { closed: 1 }, pass: true },
    { phase: 'AUTH-06:rotated:closed', data: { closed: 2 }, pass: true },
  ])
})

test('AUTH-06 改密后只有一条原连接关闭，观察到期必须判失败', async t => {
  const { mux } = muxFixture(t)
  const first = await mux.open('first', 'first')
  const second = await mux.open('second', 'second')
  mux.before('rotate', first, second)
  first.terminate()
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const pending = mux.closed('rotate', first, second)
  timeout.abort()
  await assert.rejects(pending, /rotated:closed/)
  assert.equal(second.readyState, WebSocket.OPEN)
})

test('AUTH-06 保留连接仅收到先前流的就绪帧后断开，不算可交互', async t => {
  const { mux } = muxFixture(t)
  const second = await mux.open('second', 'second')
  second.send = () => {
    second.reply(second.streams[0])
    setImmediate(() => second.terminate())
  }
  await assert.rejects(mux.ready('retained', second), /retained/)
})

test('AUTH-06 等待新流时取消，立即回收全部连接，不能记为服务端断开', async t => {
  const { mux, abort } = muxFixture(t)
  const first = await mux.open('first', 'first')
  const second = await mux.open('second', 'second')
  second.send = () => abort.abort()
  await assert.rejects(mux.ready('retained', second), { name: 'AbortError' })
  assert.equal(first.readyState, WebSocket.CLOSED)
  assert.equal(second.readyState, WebSocket.CLOSED)
  await assert.rejects(mux.closed('revoke', first), { name: 'AbortError' })
})

test('AUTH-06 刷新后已就绪的浏览器连接提前断开，不得记为退出成功', async () => {
  const { station, tools } = fixture()
  let sent = false
  const post = async () => {
    sent = true
    return { status: () => 200, json: async () => ({ ok: true }) }
  }
  await assert.rejects(browserLogout(station, { ready: true, closed: true }, post, tools), /before-logout/)
  assert.equal(sent, false)
})

for (const mode of ['C', 'A']) {
  test(`AUTH-06 ${mode} 记录原连接在退出请求期间关闭，原版仅观察`, async () => {
    const { station, tools, results } = fixture(mode)
    const active = { ready: true, closed: false }
    await browserLogout(station, active, async () => {
      assert.deepEqual(results.map(row => row.data), [{ live: true }])
      active.closed = true
      return { status: () => 200, json: async () => ({ ok: true }) }
    }, tools)
    assert.deepEqual(results.at(-1), {
      phase: 'AUTH-06:logout-ws', data: { closed: true }, pass: mode === 'A' ? undefined : true,
    })
  })
}

function settingsFixture({ changeOnDeny = false, failReadback = false, leakOnDeny = false } = {}) {
  const { station, tools, results } = fixture()
  const settings = { currentId: 'current', sessionDays: 30, autoTrust: false, maxHosts: 1 }
  const writes = []
  tools.http = async (_station, _path, { cookie, data }) => {
    if (!cookie && !data) return { status: 401, json: leakOnDeny ? { ...settings } : undefined }
    if (!data) return { status: failReadback && writes.length === 2 ? 503 : 200, json: { ...settings } }
    writes.push({ signedIn: Boolean(cookie), limit: data.maxHosts, fields: Object.keys(data).sort() })
    if (cookie || changeOnDeny) settings.maxHosts = data.maxHosts
    return cookie ? { status: 200, json: { ok: true } } : { status: 401 }
  }
  const run = () => verifySettingsWrite(station, 'current', { password: 'fixture' }, tools)
  return { run, settings, results, writes }
}

test('AUTH-05 同一设置先拒绝再保存，回读后恢复原值', async () => {
  const { run, settings, results, writes } = settingsFixture()
  await run()
  const fields = ['currentPassword', 'maxHosts']
  assert.deepEqual(writes, [
    { signedIn: false, limit: 2, fields }, { signedIn: true, limit: 2, fields }, { signedIn: true, limit: 1, fields },
  ])
  assert.equal(settings.maxHosts, 1)
  assert.doesNotMatch(JSON.stringify(results), /fixture|currentPassword/)
})

test('AUTH-05 未登录读取拒绝时不得返回设置内容', async () => {
  const { run, writes } = settingsFixture({ leakOnDeny: true })
  await assert.rejects(run(), /anonymous-read/)
  assert.equal(writes.length, 0)
})

test('AUTH-05 拒绝响应不能掩盖设置改变，也不能让后续保存覆盖证据', async () => {
  const { run, settings } = settingsFixture({ changeOnDeny: true })
  await assert.rejects(run(), /unchanged/)
  assert.equal(settings.maxHosts, 1)
})

test('AUTH-05 登录保存后回读失败，仍恢复原设置并保留首个失败', async () => {
  const { run, settings } = settingsFixture({ failReadback: true })
  await assert.rejects(run(), /saved/)
  assert.equal(settings.maxHosts, 1)
})
