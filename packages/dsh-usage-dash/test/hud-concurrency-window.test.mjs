import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { CLIENT_SOURCE } from './client-eval.mjs'

const COMMON = readFileSync(new URL('../../dsh-common-tools/src/client.js', import.meta.url), 'utf8')

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let create
  const timers = { ids: 0, pending: new Map() }
  const setTimeout = (fn, delay) => { const id = ++timers.ids; timers.pending.set(id, { fn, delay, at: Date.now() + delay }); return id }
  const clearTimeout = id => { timers.pending.delete(id) }
  const tick = (ms) => {
    const at = Date.now() + ms
    while (true) {
      const waiting = [...timers.pending].filter(([, value]) => value.at <= at).sort(([, a], [, b]) => a.at - b.at)
      if (!waiting.length) break
      for (const [id, value] of waiting) {
        const target = Math.min(value.at, at)
        t.mock.timers.tick(Math.max(0, target - Date.now()))
        timers.pending.delete(id)
        value.fn()
      }
    }
    t.mock.timers.tick(Math.max(0, at - Date.now()))
  }
  const React = { createElement: () => ({}), memo: fn => fn, useId: () => '', useEffect() {}, useState: () => {}, useRef: () => ({ current: null }) }
  class Socket {
    static OPEN = 1
    constructor() { this.readyState = 0; this.bufferedAmount = 0; this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null; this.sent = [] }
    send() { throw new Error('test socket send must be overridden') }
    close() { this.readyState = 3; this.onclose?.() }
    open() { this.readyState = 1; this.onopen?.() }
  }
  const sockets = []
  const socket = class extends Socket {
    constructor(url) { super(url); sockets.push(this) }
    frame(value) { this.onmessage?.({ data: JSON.stringify(value) }) }
    ready() {
      const frame = this.sent.at(-1)
      if (!Array.isArray(frame?.plugins)) return
      if (frame.revision === this.ackedRevision) return
      this.ackedRevision = frame.revision
      this.onmessage({ data: JSON.stringify({ type: 'ready', plugins: frame.plugins, revision: frame.revision }) })
    }
    acknowledgeSubscription() {
      if (this.readyState !== Socket.OPEN) return
      if (this.sent.at(-1)?.type === 'subscribe') this.ready()
    }
    send(json) {
      this.sent.push(JSON.parse(json))
      this.acknowledgeSubscription()
    }
  }
  const browser = { location: { href: 'https://isolated.test/' }, __ModuleLoader__: { load: entry => { create = entry.factory } } }
  new Function('window', 'WebSocket', 'document', 'console', COMMON)(browser, socket, {}, { warn() {} })
  const common = create(name => name === 'react' ? React : {})
  const context = {
    fiber: { entry: { options: { name: '@mzzsfy/dsh-usage-dash' } } },
    effects: [],
    effect(fn) {
      const cleanup = fn(this)
      if (typeof cleanup === 'function') this.effects.push(cleanup)
    },
  }
  const source = CLIENT_SOURCE.replace("  function factory(require) {", "  function factory(require) { const __test = { setupConcurrency };" ).replace("      inject: ['slots', 'locale', 'configForms'],", "      inject: ['slots', 'locale', 'configForms'],\n      __test,")
  let makeFetch
  let plugin
  new Function('window', 'document', 'localStorage', 'fetch', 'AbortSignal', 'setTimeout', 'clearTimeout', source)(browser, {}, {}, (...args) => makeFetch(...args), AbortSignal, setTimeout, clearTimeout)
  plugin = create(name => name.endsWith('/client') ? common : React)
  const setup = plugin.__test.setupConcurrency(context)
  const replies = []
  const gates = []
  const reads = []
  const counts = (current, rpm) => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, value: { current, rpm } }) })
  const gate = () => { const { promise, resolve } = Promise.withResolvers(); gates.push(resolve); return promise }
  const finish = (next = null) => { const done = gates.shift(); assert.ok(done, '尚未发出受控响应'); done(next ?? counts(4, 5)) }
  const settle = async (count = 8) => { for (let turn = 0; turn < count; turn++) await Promise.resolve() }
  makeFetch = url => {
    if (!String(url).endsWith('/concurrency')) return Promise.reject(new Error(String(url)))
    assert.ok(replies.length, 'unexpected request')
    reads.push({ at: Date.now() })
    return replies.shift()
  }
  context.bus = common.setupCommonTools(context)
  const dispose = () => { while (context.effects.length) context.effects.pop()() }
  let disposed = false
  const stop = () => { if (!disposed) { disposed = true; dispose() } }
  return { setup, reads, timers, tick, counts, gate, finish, settle, context, plugin, replies, sockets, dispose: stop }
}

test('Given 悬停发起的读取 When 离开后响应成功且下一次进入仍在窗口 Then 不清空保留值且不额外请求', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    const saved = { value: null }
    const arrivals = []
    h.replies.push(h.gate())
    const leave = h.setup(counts => arrivals.push(counts), saved)
    const ws = h.sockets[0]
    h.sockets[0].open(); h.sockets[0].ready()
    assert.equal(h.reads.length, 1)
    leave()
    assert.equal(saved.value, null)
    h.finish(h.counts(3, 4))
    await h.settle()
    assert.equal(arrivals.length, 0, '离开的读取器不被通知重绘')
    h.replies.push(h.gate())
    const reopen = h.setup(counts => arrivals.push(counts), saved)
    for (let turn = 0; turn < 4; turn++) await Promise.resolve()
    assert.equal(h.reads.length, 1, '同一节流窗内重开不立即补发 GET')
    assert.deepEqual(saved.value, { current: 3, rpm: 4 })
    assert.deepEqual(arrivals, [{ current: 3, rpm: 4 }])
    reopen(); h.dispose()
  } finally { h.dispose() }
})

test('Given 上一读取器离开后响应成功 When 新页面读取器重开 Then 读到同一插件的最近有效值', async t => {
  const h = await fixture(t)
  try {
    const gone = []
    h.replies.push(h.gate())
    const leave = h.setup(counts => gone.push(counts))
    const ws = h.sockets[0]
    h.sockets[0].open(); h.sockets[0].ready()
    assert.equal(h.reads.length, 1)
    leave()
    h.finish(h.counts(7, 9))
    for (let turn = 0; turn < 8; turn++) await Promise.resolve()
    assert.equal(gone.length, 0)
    h.replies.push(h.gate())
    const received = []
    const reopen = h.setup(counts => received.push(counts))
    for (let turn = 0; turn < 4; turn++) await Promise.resolve()
    assert.equal(h.reads.length, 1)
    assert.deepEqual(received.at(-1), { current: 7, rpm: 9 })
    reopen(); h.dispose()
  } finally { h.dispose() }
})

test('Given 同一窗口重入 When 首读尚在途 Then 共享在途请求而不叠发', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    const arrivals = []
    h.replies.push(h.gate())
    const leave = h.setup(() => {})
    const ws = h.sockets.at(-1)
    ws.open()
    await h.settle()
    assert.equal(h.reads.length, 1)
    assert.equal(h.timers.pending.size, 0, '仅冷启动在途，尚无下一次刷新')
    const reopen = h.setup(() => {})
    h.sockets.at(-1).open(); h.sockets.at(-1).ready()
    await h.settle()
    assert.equal(h.reads.length, 1, '在途的读取与晚读者共享同一请求')
    h.finish(h.counts(5, 7))
    await h.settle()
    assert.equal(h.reads.length, 1, '共享响应不另发查询')
    reopen(); leave(); h.dispose()
  } finally { h.dispose() }
})

test('Given 在途首读 When 同窗重入和离开 Then 不增发且离开不留下计时器', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    h.replies.push(h.gate())
    const leave = h.setup(() => {})
    const ws = h.sockets[0]
    ws.open()
    tick(200)
    const extra = [h.context.bus.subscribe(() => {}, { onReset() {} }), h.context.bus.subscribe(() => {}, { onReset() {} })]
    const beforeIdle = h.reads.length
    assert.equal(beforeIdle, 1, '公共消息订阅共享已读或待读的请求')
    const reopen = h.setup(() => {})
    reopen()
    extra.forEach(stop => stop())
    leave()
    h.finish(h.counts(3, 4))
    await h.settle()
    assert.equal(h.timers.pending.size, 0, '离开后慢响应完成不留下刷新计时器')
    tick(1500)
    assert.equal(h.reads.length, beforeIdle, '公共消息与旧响应不能唤醒已离开的读者')
    h.dispose()
  } finally { h.dispose() }
})

test('Given 首读慢于一轮 When 仍在途且另一读者进入 Then 不叠发', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    h.replies.push(h.gate())
    const leave = h.setup()
    tick(1100)
    assert.equal(h.timers.pending.size, 0, '尚在途时没有下轮回执')
    leave()
    const reopen = h.setup()
    assert.equal(h.reads.length, 1, '同窗重入共享在途请求')
    reopen()
    leave()
    h.finish(h.counts(6, 8))
    await h.settle()
    assert.equal(h.timers.pending.size, 0, '离开后响应成功也不自动再取')
    tick(1200)
    assert.equal(h.reads.length, 1)
    h.dispose()
  } finally { h.dispose() }
})

test('Given 慢首读 When 同窗离开后重新进入 Then 结果共享且离开停止剧新', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    h.replies.push(h.gate())
    const leave = h.setup()
    tick(400)
    leave()
    const arrivals = []
    const reopen = h.setup(counts => arrivals.push(counts))
    assert.equal(h.reads.length, 1)
    h.finish(h.counts(7, 9))
    await h.settle()
    assert.deepEqual(arrivals, [{ current: 7, rpm: 9 }], '读者重入后收到仍在途的成功响应')
    reopen()
    assert.equal(h.timers.pending.size, 0)
    tick(1000)
    assert.equal(h.reads.length, 1, '离开不新增请求')
    assert.equal(h.timers.pending.size, 0)
  } finally { h.dispose() }
})

test('Given 首读成功并进入下次窗口 When 另有读者且离开 Then 后续正常读取，清零后不再轮询', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    h.replies.push(h.counts(2, 3), h.counts(4, 5))
    const leave = h.setup(() => {})
    h.sockets[0].open(); h.sockets[0].ready()
    await h.settle()
    tick(500)
    const third = h.setup(() => {})
    leave(); third(); await h.settle()
    assert.equal(h.timers.pending.size, 0, '最后一个读者离开清理旧窗口')
    tick(1500)
    assert.equal(h.reads.length, 1)
    const fourth = h.setup(() => {})
    tick(1000); await h.settle()
    assert.equal(h.reads.length, 2)
    fourth(); await h.settle()
    assert.equal(h.timers.pending.size, 0)
    tick(1500)
    assert.equal(h.reads.length, 2, '离开后没有隐藏的轮询')
  } finally { h.dispose() }
})

test('Given 第二读者共享成功 When 同一悬停结束 Then 继续的成功读取不使刷新加速', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    const arrivals = []
    h.replies.push(h.counts(2, 3), h.gate(), h.counts(8, 9))
    const leave = h.setup(counts => arrivals.push(counts))
    h.sockets[0].open(); h.sockets[0].ready()
    await h.settle()
    assert.deepEqual(arrivals, [{ current: 2, rpm: 3 }])
    h.replies.push(h.gate())
    assert.equal(h.timers.pending.size, 1)
    tick(999)
    assert.equal(h.reads.length, 1, '刷新间隔低于一秒不补读')
    tick(1)
    assert.equal(h.reads.length, 2)
    h.finish(h.counts(4, 5))
    await h.settle()
    assert.deepEqual(arrivals.at(-1), { current: 4, rpm: 5 })
    tick(1000)
    assert.equal(h.reads.length, 3)
    leave()
    assert.equal(h.timers.pending.size, 0)
  } finally { h.dispose() }
})

test('Given 翻下一页且有公共消息 When 首个补读未结束 Then 保留预约而不叠发', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    const arrivals = []
    h.replies.push(h.counts(2, 3), h.gate(), h.gate(), h.counts(8, 9))
    const leave = h.setup(counts => arrivals.push(counts))
    const ws = h.sockets[0]
    h.sockets[0].open(); h.sockets[0].ready()
    await h.settle()
    tick(1000)
    assert.equal(h.reads.length, 2)
    tick(300)
    ws.frame({ type: 'message', plugin: '@mzzsfy/dsh-usage-dash', payload: null })
    await h.settle()
    assert.equal(h.reads.length, 2, '公共消息不叠发另一路读取')
    tick(700)
    h.finish(h.counts(4, 5))
    await h.settle()
    assert.deepEqual(arrivals.at(-1), { current: 4, rpm: 5 })
    assert.equal(h.timers.pending.size, 1)
    tick(900)
    h.replies.push(h.gate())
    tick(100)
    assert.equal(h.reads.length, 3, '慢响应结束后重新起窗口')
    assert.equal(h.timers.pending.size, 0)
    h.finish(h.counts(6, 7))
    await h.settle()
    assert.deepEqual(arrivals.at(-1), { current: 6, rpm: 7 })
    leave()
    assert.equal(h.timers.pending.size, 0)
  } finally { h.dispose() }
})

test('Given 两轮之间离场 When 同窗重入 Then 到期刷新且离开清理下一轮', async t => {
  const h = await fixture(t)
  const tick = h.tick
  try {
    const arrivals = []
    h.replies.push(h.counts(2, 3), h.gate(), h.counts(7, 8))
    const leave = h.setup(counts => arrivals.push(counts))
    const ws = h.sockets[0]
    h.sockets[0].open(); h.sockets[0].ready()
    await h.settle()
    tick(500)
    leave()
    assert.equal(h.timers.pending.size, 0)
    const again = h.setup(counts => arrivals.push(counts))
    assert.equal(h.reads.length, 1)
    tick(499)
    assert.equal(h.reads.length, 1)
    tick(1)
    assert.equal(h.reads.length, 2)
    h.finish(h.counts(4, 5))
    await h.settle()
    assert.deepEqual(arrivals.at(-1), { current: 4, rpm: 5 })
    tick(999)
    assert.equal(h.reads.length, 2)
    tick(1)
    assert.equal(h.reads.length, 3)
    again()
    assert.equal(h.timers.pending.size, 0)
  } finally { h.dispose() }
})
