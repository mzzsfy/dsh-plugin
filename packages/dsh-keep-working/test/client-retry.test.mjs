import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const session = {
  sessionId: 'fork +&/1', subagent: null, openState: 'open', removed: false,
  blank: false, running: false, lastAgentError: null,
}
const waiting = (seq, remainingMs, attempt = 1, limit = 4) => ({ ok: true, retry: { seq, remainingMs, attempt, limit } })
const idle = { ok: true, retry: null }

// 通过真实注册入口挂载插槽；只有宿主、网络和时钟用替身。
function dock(t, ...replies) {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const area = document.querySelector('main')
  const root = createRoot(area)
  const cleanup = []
  t.after(async () => {
    await act(async () => root.unmount())
    for (const dispose of cleanup) dispose()
    window.close()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
    delete globalThis.document
    delete globalThis.window
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const calls = []
  const fetch = async (url, options) => {
    calls.push({ url, ...options })
    const reply = await replies.shift()
    if (reply instanceof Error) throw reply
    return reply instanceof Response ? reply : Response.json(reply)
  }
  let plugin
  window.__ModuleLoader__ = { load: ({ factory }) => { plugin = factory(name => name === 'react' ? React : null) } }
  new Function('window', 'fetch', source)(window, fetch)
  const slots = new Map()
  plugin.apply({
    effect: start => cleanup.push(start()),
    slots: {
      inject: (name, register) => register(),
      register: (spec, component) => slots.set(spec.name, { spec, component }),
    },
  })
  const entry = slots.get('conversation.input.dock')
  assert.ok(entry?.spec.id, '未向输入框上方的列表插槽注册重试入口')
  // 宿主按 order 升序排列，任务列表与排队消息都排在目标之后。
  assert.ok(entry.spec.order > 20, '重试条必须排在 Todo、Goal 和任务列表下方')
  assert.equal(slots.get('plugins.bundle.config')?.spec.key, '@mzzsfy/dsh-keep-working')
  return {
    area, calls,
    button: () => area.querySelector('button'),
    click: () => act(async () => area.querySelector('button').click()),
    tick: ms => act(async () => t.mock.timers.tick(ms)),
    render: (patch = {}) => act(async () => root.render(React.createElement(entry.component, {
      session: { ...session, ...patch }, input: {},
    }))),
  }
}

test('只查询已打开的空闲主会话，回合结束即使没有错误字段也能显示倒计时', async t => {
  const view = dock(t, idle, waiting(0, 7900))
  for (const patch of [
    { subagent: { address: 'child' } }, { subagent: undefined }, { blank: true },
    { removed: true }, { openState: 'loading' }, { running: true },
  ]) await view.render(patch)
  assert.equal(view.calls.length, 0)
  await view.render()
  await view.render({ hasMore: true })
  await view.tick(60_000)
  assert.equal(view.calls.length, 1)
  assert.equal(view.area.textContent, '')
  await view.render({ running: true })
  await view.render()
  assert.equal(view.calls[1].url, 'api/keep-working/retry?sessionId=fork%20%2B%26%2F1')
  assert.equal(view.button().textContent, '不继续')
  assert.equal(view.button().type, 'button')
  assert.match(view.area.querySelector('[role=status]').textContent, /下一次恢复 1\/4/)
  assert.equal(view.area.querySelector('[role=timer]').textContent, '8s')
  await view.tick(1000)
  assert.equal(view.area.querySelector('[role=timer]').textContent, '7s')
  assert.equal(view.calls.length, 2, '倒计时只使用本地时间')
  await view.render({ running: true })
  await view.tick(60_000)
  assert.equal(view.calls.length, 2)
  assert.equal(view.area.textContent, '')
})

test('左侧单列等待重试次数，右侧只有倒计时和不继续，点倒计时不停止', async t => {
  const view = dock(t, waiting(8, 55_600, 4, 4))
  await view.render({ lastAgentError: '无回合归属的错误详情' })
  const timer = view.area.querySelector('[role=timer]')
  const status = view.area.querySelector('[role=status]')
  assert.match(status.textContent, /下一次恢复 4\/4/)
  assert.doesNotMatch(status.textContent, /56s/)
  assert.equal(timer.textContent, '56s')
  assert.equal(timer.getAttribute('aria-label'), '距离自动继续还有 56 秒')
  assert.doesNotMatch(timer.parentElement.textContent, /下一次恢复|4\/4/)
  assert.equal(timer.nextElementSibling, view.button())
  assert.equal(view.button().textContent, '不继续')
  assert.match(view.area.querySelector('[role=status]').textContent, /自动继续/)
  assert.doesNotMatch(view.area.textContent, /无回合归属/)
  await act(async () => timer.click())
  await view.tick(1000)
  assert.equal(timer.textContent, '55s')
  assert.match(status.textContent, /下一次恢复 4\/4/)
  assert.equal(view.calls.length, 1)
})

test('复查后按后端的当前次数、上限和剩余时间显示，不在前端推算', async t => {
  const view = dock(t, waiting(16, 180_000, 6, 7), waiting(16, 163_300, 6, 11))
  await view.render()
  assert.match(view.area.querySelector('[role=status]').textContent, /下一次恢复 6\/7/)
  assert.equal(view.area.querySelector('[role=timer]').textContent, '180s')
  await view.tick(5000)
  assert.match(view.area.querySelector('[role=status]').textContent, /下一次恢复 6\/11/)
  assert.equal(view.area.querySelector('[role=timer]').textContent, '164s')
})

test('不继续按原会话和序号提交，双击只发送一次，服务端确认后撤掉按钮', async t => {
  const stop = Promise.withResolvers()
  const view = dock(t, waiting(0, 8000), stop.promise)
  await view.render()
  await act(async () => {
    view.button().click()
    view.button().click()
  })
  assert.equal(view.button().disabled, true)
  assert.equal(view.calls.length, 2)
  const post = view.calls[1]
  assert.equal(post.url, 'api/keep-working/retry')
  assert.equal(post.method, 'POST')
  assert.equal(new Headers(post.headers).get('content-type'), 'application/json')
  assert.deepEqual(JSON.parse(post.body), { sessionId: session.sessionId, seq: 0 })
  assert.doesNotMatch(view.area.textContent, /已停止/)
  await act(async () => stop.resolve({ ok: true, stopped: true }))
  assert.equal(view.button(), null)
  assert.match(view.area.querySelector('[role=status]').textContent, /已停止/)
  await view.tick(60_000)
  assert.equal(view.area.textContent, '')
  assert.equal(view.calls.length, 2)
})

test('旧等待已过期时明确提示，不自动停止后来的失败，新序号可单独取消', async t => {
  const view = dock(t, waiting(12, 1000), { ok: true, stopped: false }, waiting(13, 8000), { ok: true, stopped: true })
  await view.render()
  await view.click()
  assert.match(view.area.textContent, /已结束|已过期/)
  assert.match(view.area.querySelector('[role=status]').textContent, /自动继续/)
  assert.doesNotMatch(view.area.textContent, /已停止/)
  assert.equal(view.calls.length, 3)
  assert.equal(view.button().textContent, '不继续')
  await view.click()
  assert.deepEqual(view.calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body).seq), [12, 13])
  assert.match(view.area.textContent, /已停止/)
})

test('请求失败或返回不确定的停止结果不假报成功，原按钮可再试', async t => {
  const view = dock(t, waiting(9, 8000), new Error('断网'), { ok: true, stopped: 'false' }, { ok: true, stopped: true })
  await view.render()
  for (let attempt = 0; attempt < 2; attempt++) {
    await view.click()
    assert.match(view.area.querySelector('[role=alert]')?.textContent ?? '', /重试|再试/)
    assert.doesNotMatch(view.area.textContent, /已停止/)
    assert.equal(view.button().disabled, false)
  }
  await view.click()
  assert.match(view.area.textContent, /已停止/)
})

test('有报错提示但首次未登记时只补查一次；始终没有任务则不轮询', async t => {
  const view = dock(t, idle, idle, idle, waiting(5, 500))
  const error = { lastAgentError: '请求异常' }
  await view.render(error)
  await view.tick(1000)
  assert.equal(view.calls.length, 2)
  await view.tick(60_000)
  assert.equal(view.calls.length, 2)
  await view.render({ lastAgentError: '请求再次异常' })
  await view.tick(1000)
  assert.equal(view.calls.length, 4)
  assert.equal(view.button().textContent, '不继续')
})

test('等待到期后复核；零剩余仍待处理时可取消，不显示负数或高频查询', async t => {
  const view = dock(t, waiting(25, 1000), waiting(25, 0), idle)
  await view.render()
  await view.tick(1000)
  assert.equal(view.calls.length, 2)
  assert.equal(view.button().textContent, '不继续')
  assert.doesNotMatch(view.area.textContent, /\d+s/)
  assert.match(view.area.textContent, /下一次恢复 1\/4/)
  assert.equal(view.area.querySelector('[role=timer]'), null)
  await view.tick(1000)
  assert.equal(view.calls.length, 2)
  await view.tick(30_000)
  assert.equal(view.calls.length, 3)
  assert.equal(view.area.textContent, '')
  await view.tick(60_000)
  assert.equal(view.calls.length, 3)
})

test('切换会话时作废查询和停止请求，不把迟到的响应贴到新会话', async t => {
  const first = Promise.withResolvers()
  const cancel = Promise.withResolvers()
  const view = dock(t, first.promise, waiting(1, 1000), cancel.promise, waiting(2, 8000))
  await view.render()
  await view.render({ sessionId: 'second' })
  assert.ok(view.calls[0].signal.aborted)
  await act(async () => first.resolve(waiting(0, 64_000)))
  assert.match(view.area.textContent, /1s/)
  await view.click()
  await view.render({ sessionId: 'third' })
  assert.ok(view.calls[2].signal.aborted)
  await act(async () => cancel.resolve({ ok: true, stopped: true }))
  assert.match(view.area.textContent, /8s/)
  assert.doesNotMatch(view.area.textContent, /已停止/)
  await view.tick(1000)
  assert.equal(view.calls.length, 4)
})

test('等待时切到后台暂停复查，返回时以服务端最新状态为准', async t => {
  const view = dock(t, waiting(45, 8000), idle)
  await view.render()
  const hide = hidden => act(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  await hide(true)
  await view.tick(60_000)
  assert.equal(view.calls.length, 1)
  await hide(false)
  assert.equal(view.calls.length, 2)
  assert.equal(view.area.textContent, '')
  await hide(true)
  await hide(false)
  assert.equal(view.calls.length, 2)
})

test('读取失败或重试状态无效时仅供重新查询，不向错误序号发停止请求', async t => {
  const view = dock(t, new Response('拒绝', { status: 403 }), waiting(-1, 10), waiting(1, -1),
    waiting(Number.MAX_SAFE_INTEGER + 1, 1000), waiting(1, 10, 0), waiting(1, 10, 3, 2),
    waiting(1, 10, 1.5), waiting(1, 10, 1, '4'), waiting(2, 0), { ok: true, stopped: true })
  await view.render()
  for (let index = 0; index < 8; index++) {
    assert.ok(view.area.querySelector('[role=alert]'))
    assert.equal(view.button().textContent, '重新查询')
    await view.click()
  }
  assert.equal(view.button().textContent, '不继续')
  await view.click()
  assert.deepEqual(view.calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body).seq), [2])
})
