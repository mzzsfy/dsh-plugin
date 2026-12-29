import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { chromium } from 'playwright'
import { firstRun } from './behavior/first-run.mjs'
import { launch, passwordBrowser } from './e2e/password.mjs'

function fixture(t) {
  const controller = new AbortController()
  const { signal } = controller
  const base = 'http://fixture.invalid'
  const station = { base, owns: () => true, deadline: Infinity, signal }
  const effects = []
  const page = {
    goto() {}, url: () => `${base}/login`, evaluate: () => true,
    locator: () => ({ waitFor() {}, fill() {}, click() { effects.push('submit') } }),
    setViewportSize() {}, waitForURL() {},
  }
  const context = {
    setDefaultTimeout() {}, newPage: () => page,
    route(_, handle) { this.http = handle },
    routeWebSocket(match) { this.blockSocket = match },
  }
  const browser = {
    newContext() { effects.push('context'); return context },
    async close() { effects.push('close') },
  }
  const deps = {
    runStation: (_, run) => run(station),
    launch() { effects.push('launch'); return browser },
    checkSettings() { effects.push('settings'); return { verified: true } },
  }
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ initialized: false }))
  t.after(() => assert.equal(getEventListeners(signal, 'abort').length, 0))
  return { abort: () => controller.abort(), station, effects, page, context, browser, deps, request }
}

test('首启正常完成设置验证，关闭浏览器后报告成功', async t => {
  const { deps, effects } = fixture(t)
  const result = await firstRun(deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.settings, { verified: true })
  assert.deepEqual(effects, ['launch', 'context', 'submit', 'settings', 'close'])
})

test('工位已取消时不发起首启探测', async t => {
  const { abort, deps, request } = fixture(t)
  abort()
  assert.equal((await firstRun(deps)).ok, false)
  assert.equal(request.mock.callCount(), 0)
})

test('工位取消中止在途探测，即使迟到的响应就绪也不启动浏览器', async t => {
  const { abort, deps, request, effects } = fixture(t)
  const pending = firstRun(deps)
  const [, { signal }] = request.mock.calls[0].arguments
  abort()
  const result = await pending
  assert.equal(signal.aborted, true)
  assert.equal(result.ok, false)
  assert.deepEqual(effects, [])
})

test('就绪响应解析完毕时已过启动截止时间，不得继续初始化', async t => {
  const { station, request, deps, effects } = fixture(t)
  const clock = t.mock.method(Date, 'now', () => 1000)
  station.deadline = 1100
  request.mock.mockImplementationOnce(async () => ({ status: 200, json() {
    clock.mock.mockImplementation(() => station.deadline)
    return { initialized: false }
  } }))
  const result = await firstRun(deps)
  assert.equal(result.ok, false)
  assert.deepEqual(effects, [])
})

test('探测重试间隔内取消，立即结束且不再请求', async t => {
  const { abort, deps, request } = fixture(t)
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
  const pending = firstRun(deps)
  await setImmediate()
  abort()
  const outcome = await Promise.race([pending, setImmediate('still waiting')])
  await pending
  assert.equal(outcome.ok, false)
  assert.equal(request.mock.callCount(), 1)
})

test('工位已取消时不尝试任何浏览器通道', async t => {
  const { abort, station, browser } = fixture(t)
  const start = t.mock.method(chromium, 'launch', async () => browser)
  abort()
  await assert.rejects(launch(station.env, station.signal), { name: 'AbortError' })
  assert.equal(start.mock.callCount(), 0)
})

test('首启在首通道启动中取消，通道随后失败时不再尝试其他通道', async t => {
  const { abort, deps, effects } = fixture(t)
  t.mock.method(chromium, 'launch', async ({ channel }) => {
    effects.push(channel)
    abort()
    throw new Error('unavailable')
  })
  const result = await firstRun({ ...deps, launch })
  assert.equal(result.ok, false)
  assert.deepEqual(effects, [undefined])
  assert.equal(result.failure, 'browser')
})

test('未取消时浏览器按顺序尝试可用通道，成功后继续首启', async t => {
  const { deps, effects, browser } = fixture(t)
  t.mock.method(chromium, 'launch', async ({ channel }) => {
    effects.push(channel)
    if (channel !== 'msedge') throw new Error('unavailable')
    return browser
  })
  assert.equal((await firstRun({ ...deps, launch })).ok, true)
  assert.deepEqual(effects, [undefined, 'chrome', 'msedge', 'context', 'submit', 'settings', 'close'])
})

test('密码登录在最后通道取消，启动失败不能覆盖取消原因', async t => {
  const { abort, station, effects } = fixture(t)
  t.mock.method(chromium, 'launch', async ({ channel }) => {
    effects.push(channel)
    if (channel === 'msedge') abort()
    throw new Error('unavailable')
  })
  await assert.rejects(passwordBrowser(station, {}, { stage() {} }), { name: 'AbortError' })
  assert.deepEqual(effects, [undefined, 'chrome', 'msedge'])
})

test('未取消时所有通道均启动失败，仍报告浏览器不可用', async t => {
  const { station } = fixture(t)
  t.mock.method(chromium, 'launch', async () => { throw new Error('unavailable') })
  await assert.rejects(launch(station.env, station.signal), { fixture: 'browser-unavailable' })
})

test('启动通道在取消后返回浏览器，等待关闭一次且不交给调用方', async t => {
  const { abort, station, browser, effects } = fixture(t)
  browser.close = async () => { await setImmediate(); effects.push('close') }
  t.mock.method(chromium, 'launch', async () => { abort(); return browser })
  await assert.rejects(launch(station.env, station.signal), { name: 'AbortError' })
  assert.deepEqual(effects, ['close'])
})

test('启动浏览器期间取消，关闭迟到的浏览器而不建上下文', async t => {
  const { abort, deps, effects, browser } = fixture(t)
  deps.launch = () => { abort(); return browser }
  assert.equal((await firstRun(deps)).ok, false)
  assert.deepEqual(effects, ['close'])
})

test('填写完成后取消，不提交初始化表单', async t => {
  const { abort, deps, effects, page } = fixture(t)
  page.setViewportSize = abort
  assert.equal((await firstRun(deps)).ok, false)
  assert.deepEqual(effects, ['launch', 'context', 'close'])
})

test('导航期间取消，同源路由立即禁用，未等导航结束就关闭且不进入设置', async t => {
  const { abort, deps, effects, page, context, station } = fixture(t)
  const route = { request: () => ({ url: () => station.base }), continue: () => 'pass', abort: () => 'block' }
  const socket = new URL('ws://fixture.invalid')
  page.waitForURL = () => {
    effects.push(context.http(route), context.blockSocket(socket))
    abort()
    effects.push(context.http(route), context.blockSocket(socket))
  }
  assert.equal((await firstRun(deps)).ok, false)
  assert.deepEqual(effects, ['launch', 'context', 'submit', 'pass', false, 'close', 'block', true])
})

test('设置验证完成时取消，不能返回成功', async t => {
  const { abort, deps } = fixture(t)
  deps.checkSettings = () => { abort(); return { verified: true } }
  const result = await firstRun(deps)
  assert.equal(result.ok, false)
  assert.equal(result.settings, undefined)
})

test('关闭浏览器前已阻断路由，关闭期间取消也不能向工位返回成功', async t => {
  const { abort, deps, browser, context, station, effects } = fixture(t)
  browser.close = async () => {
    effects.push(context.blockSocket(new URL('ws://fixture.invalid')))
    abort()
  }
  deps.runStation = async (_, run) => {
    const value = await run(station)
    effects.push('returned')
    return value
  }
  assert.equal((await firstRun(deps)).ok, false)
  assert.deepEqual(effects, ['launch', 'context', 'submit', 'settings', true])
})

test('工位清理期间取消，不能返回成功', async t => {
  const { abort, deps, station } = fixture(t)
  deps.runStation = async (_, run) => {
    const value = await run(station)
    abort()
    return value
  }
  assert.equal((await firstRun(deps)).ok, false)
})
