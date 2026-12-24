// 定向运行：node --test test/e2e/network-accept.e2e.test.mjs（包目录）。只连本次 listen(0) 产生的回环端口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { networkFixture, STOCK, PEER } from '../network-accept-fixture.mjs'

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.DSH_REAL_HOME) process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.DSH_REAL_HOME, ...(process.platform === 'win32' ? ['AppData', 'Local'] : ['.cache']), 'ms-playwright')
const { chromium } = await import('playwright')
const { browserEnv } = await import('../browser-env.mjs')
const SECOND = 1000, WAIT = 12 * SECOND, QUIET = 1500
const prefix = '/api/stock-assistant/'
async function until(check, label) {
  const end = Date.now() + WAIT
  while (!check()) { if (Date.now() >= end) assert.fail(`未等到${label}`); await delay(20) }
}
const group = values => Object.fromEntries([...new Set(values)].map(key => [key, values.filter(v => v === key).length]))
async function session(t) {
  const fx = await networkFixture(t), tabs = [], errors = []
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL || 'chrome', headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], env: browserEnv() })
  t.after(() => browser.close())
  const ctx = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' })
  ctx.setDefaultTimeout(WAIT)
  await ctx.route('**/*', route => {
    if (new URL(route.request().url()).origin === fx.origin) return route.continue()
    fx.blocked.push(new URL(route.request().url()).origin); return route.abort()
  })
  const page = async () => {
    const page = await ctx.newPage(), cdp = await ctx.newCDPSession(page)
    const tab = { page, http: [], ws: [], frames: [], closed: [], failed: [] }; tabs.push(tab)
    page.on('pageerror', error => errors.push(error.message))
    cdp.on('Network.requestWillBeSent', ({ requestId, request, timestamp }) => { const u = new URL(request.url); if (u.pathname.startsWith(prefix)) tab.http.push({ id: requestId, path: u.pathname.slice(prefix.length), period: u.searchParams.get('period'), at: timestamp }) })
    cdp.on('Network.loadingFailed', e => tab.failed.push(e))
    cdp.on('Network.webSocketCreated', ({ requestId, url }) => tab.ws.push({ requestId, url }))
    cdp.on('Network.webSocketClosed', ({ requestId }) => tab.closed.push(requestId))
    for (const [method, direction] of [['Network.webSocketFrameReceived', 'in'], ['Network.webSocketFrameSent', 'out']]) cdp.on(method, ({ requestId, response }) => { if (response.opcode === 1) tab.frames.push({ requestId, direction, ...JSON.parse(response.payloadData) }) })
    await cdp.send('Network.enable'); await page.goto(fx.origin); return tab
  }
  const ready = (tab, id = tab.ws.at(-1)?.requestId) => tab.frames.some(f => f.requestId === id && f.direction === 'in' && f.type === 'ready' && [STOCK, PEER].every(p => f.plugins.includes(p)))
  const report = (phase, from = tabs.map(() => 0), upstream = 0) => t.diagnostic(JSON.stringify({ phase, pluginHTTP: tabs.map((tab, i) => group(tab.http.slice(from[i]).map(r => r.path + (r.period ? ':' + r.period : '')))), fakeUpstream: group(fx.upstream.slice(upstream).map(r => r.kind + (r.period ? ':' + r.period : ''))), wsConnections: tabs.map(tab => tab.ws.length) }))
  t.after(() => { report('total'); assert.deepEqual(errors, []) })
  return { fx, tabs, page, ready, report }
}

const demand = (tab, active) => tab.frames.some(f => f.direction === 'out' && f.payload?.type === 'watch-demand' && f.payload.active === active)
const received = tab => tab.frames.filter(f => f.direction === 'in' && f.type === 'message' && f.plugin === STOCK && f.payload.type === 'invalidate').length
const snaps = tab => tab.http.filter(r => r.path === 'snapshot').length
const price = tab => tab.page.locator('.ssb-row').getByText('12.35', { exact: true }).first().waitFor()

test('两活动页各自共用一条 WS，合用一次物理报价；隐藏页不消费 invalidate，重连与恢复都补对账', async t => {
  const { fx, tabs, page, ready, report } = await session(t)
  const release = fx.hold('quotes')
  const [a, b] = await Promise.all([page(), page()])
  await until(() => tabs.every(t => ready(t) && demand(t, true)) && fx.upstream.some(r => r.kind === 'quotes'), '两页真实订阅并产生报价需求')
  release(); await Promise.all(tabs.map(price)); await delay(QUIET)
  assert.deepEqual(tabs.map(tab => tab.ws.map(x => x.url)), tabs.map(() => [fx.origin.replace('http:', 'ws:') + '/api/bus/ws']))
  assert.equal(fx.upstream.filter(r => r.kind === 'quotes').length, 1, '两活跃客户端不能把同一冷报价放大')
  report('two active')
  const clean = tabs.map(t => t.http.length), baseline = fx.upstream.length
  await delay(QUIET); assert.deepEqual(tabs.map(t => t.http.length), clean, '无变更时没有周期快照')
  assert.equal(fx.upstream.length, baseline)
  // headless 多页通常都报告 visible；只驱动 Page Visibility 输入，不模拟 fetch、WS 或计时器。
  const show = state => b.page.evaluate(state => {
    Object.defineProperties(document, { visibilityState: { value: state, configurable: true }, hidden: { value: state === 'hidden', configurable: true } }); document.dispatchEvent(new Event('visibilitychange'))
  }, state)
  const framesBefore = b.frames.length; await show('hidden')
  await until(() => demand({ frames: b.frames.slice(framesBefore) }, false), '隐藏页撤销采集需求')
  const original = tabs.map(snaps), wsBefore = tabs.map(received), burst = 24
  fx.burst(burst)
  await until(() => tabs.every((tab, i) => received(tab) >= wsBefore[i] + burst), '所有 invalidate 抵达两条真实 WS')
  await until(() => snaps(a) > original[tabs.indexOf(a)], '活动页读取快照')
  await delay(QUIET)
  report('invalidate + hidden', clean, baseline)
  assert.ok(snaps(a) - original[tabs.indexOf(a)] <= 2, '突发至多首拉与末尾补拉')
  assert.equal(snaps(b), original[tabs.indexOf(b)], '隐藏页收到帧不能拉快照')
  assert.equal(fx.upstream.length, baseline, '失效通知只重读本地快照')
  const cut = tabs.map(t => t.http.length), pre = tabs.map(snaps)
  fx.drop(); await until(() => tabs.every(tab => tab.closed.includes(tab.ws[0].requestId) && tab.ws.length >= 2 && ready(tab)), '断开后重新 hello / 订阅 ready')
  await until(() => snaps(a) > pre[tabs.indexOf(a)], '重连对账'); await delay(QUIET)
  report('reconnect', cut, baseline)
  assert.deepEqual(tabs.map(t => t.ws.length), [2, 2]); assert.equal(snaps(a) - pre[tabs.indexOf(a)], 1); assert.equal(snaps(b), pre[tabs.indexOf(b)])
  const wake = tabs.map(t => t.http.length)
  await show('visible'); await until(() => snaps(b) > pre[tabs.indexOf(b)], '隐藏页重新可见时补读')
  await delay(QUIET); report('resume', wake, baseline); assert.equal(snaps(b) - pre[tabs.indexOf(b)], 1); assert.equal(fx.upstream.length, baseline)
})

test('切换图表周期与关闭详情沿浏览器、插件 HTTP 和物理行情请求传播取消', async t => {
  const { fx, page, report } = await session(t)
  const tab = await page(); await price(tab)
  const day = fx.hold('101'), week = fx.hold('102')
  try {
    await tab.page.locator('.ssb-row').getByRole('button', { name: /网络验收标的/ }).click()
    await tab.page.getByRole('tab', { name: '日K' }).click()
    await until(() => fx.upstream.some(r => r.period === '101'), '日K物理派发')
    await tab.page.getByRole('tab', { name: '周K' }).click()
    await until(() => fx.upstream.some(r => r.period === '101' && r.aborted), '切周期时已派发日K中止')
    await until(() => fx.upstream.some(r => r.period === '102'), '周K物理派发')
    await tab.page.keyboard.press('Escape')
    await until(() => fx.upstream.some(r => r.period === '102' && r.aborted), '关闭详情时已派发周K中止')
    for (const period of ['1d', '1w']) {
      const calls = tab.http.filter(r => r.path === 'kline' && r.period === period)
      assert.equal(calls.length, 1)
      await until(() => tab.failed.some(r => r.requestId === calls[0].id && r.canceled), `${period}浏览器 HTTP 已取消`)
    }
    report('switch + close'); assert.equal(fx.upstream.filter(r => ['101', '102'].includes(r.period)).length, 2)
  } finally { day(); week() }
})
