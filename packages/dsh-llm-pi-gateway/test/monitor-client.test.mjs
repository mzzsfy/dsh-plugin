import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { disableAct, enableAct, installDom, loadReact, loadReactDom } from './helpers/real-dom.mjs'

const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const common = readFileSync(new URL('../../dsh-common-tools/src/client.js', import.meta.url), 'utf8')
const PATH = '/api/dsh-llm-pi-gateway/fingerprint'
const target = { provider: 'echo', model: 'org/alpha' }
const SECONDS_PER_DAY = 24 * 60 * 60
const MIN_INTERVAL_SECONDS = 10
const MAX_INTERVAL_SECONDS = SECONDS_PER_DAY
const DEFAULT_INTERVAL_SECONDS = 60
const first = { id: 'a', name: 'Alpha', probability: null }
const second = { id: 'b', name: 'Beta', probability: 0.86 }
const stamp = new Date(2026, 9, 1, 12, 34, 56).getTime()
const changed = { ...target, type: 'change', title: '模型指纹变化', body: 'echo/org/alpha：Alpha → Beta', at: stamp }
const providers = [
  { provider: 'other', models: [{ id: 'org/alpha' }, { id: 'gamma' }] },
  { provider: 'empty', models: [] },
  { provider: 'echo', models: [{ id: 'org/alpha' }, { id: 'beta' }] },
]
const enabled = {
  ...target, enabled: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off', count: 3, lastAt: stamp,
  error: null, match: second, changes: [{ at: stamp - 60 * 1000, from: first, to: second }],
}

const button = (scope, text) => [...scope.querySelectorAll('button')].find(node => text.test(node.textContent))
const act = async fn => loadReact().act(async () => { fn() })
const click = node => act(() => { assert.ok(node, '缺少操作入口'); node.click() })
const change = (node, value) => act(() => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
  node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})

// 只替换宿主插槽、总线传输与 HTTP；限频单飞走实际的公共库，两个槽位由同一 React 树渲染。
async function mount(t, monitors = [], permission = 'default', connect = true) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const { window, document } = dom
  document.body.innerHTML = ''
  const calls = [], subscriptions = new Set(), slots = new Map(), cleanups = []
  const root = loadReactDom().createRoot(document.body.appendChild(document.createElement('div')))
  const fixture = {
    monitors, calls, subscriptions, toasts: [], desktop: [], prompts: 0, providers, history: {}, verified: ['echo/org/alpha'],
    float: () => document.querySelector('aside[aria-label="指纹巡检"]'),
    open: () => click(button(document, /^指纹检测$/)),
    dialog: () => document.querySelector('[role="dialog"]'),
    row: (model = target.model) => [...document.querySelectorAll('tbody tr')].find(row => row.cells[1].textContent === model),
    posts: () => calls.filter(call => call.method === 'POST').map(call => call.body),
    reset: () => act(() => { for (const s of subscriptions) s.onReset() }),
    send: payload => act(() => { for (const s of subscriptions) s.listener(payload) }),
    tick: ms => act(() => t.mock.timers.tick(ms)),
    dispose: () => { while (cleanups.length) cleanups.pop()() },
  }
  window.Notification = class {
    static permission = permission
    static async requestPermission() {
      fixture.prompts++
      return this.permission = fixture.decision ?? 'granted'
    }
    constructor(title, options) { fixture.desktop.push([title, options.body]) }
  }
  t.after(async () => {
    await act(() => { root.unmount(); fixture.dispose() })
    dom.restore()
    disableAct()
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: stamp })
  const fetch = async (url, options) => {
    if (url === PATH) return fixture.directory ?? Response.json({ providers: fixture.providers, history: fixture.history })
    calls.push({ url, method: options?.method ?? 'GET', body: options?.body && JSON.parse(options.body), signal: options?.signal })
    return fixture.respond?.(calls.at(-1)) ?? Response.json({ monitors: fixture.monitors, verified: fixture.verified, identifying: fixture.identifying })
  }
  let definition
  window.__ModuleLoader__ = { load(entry) { definition = entry } }
  const sandbox = vm.createContext({ window, document, fetch, MutationObserver: window.MutationObserver,
    console, AbortController, AbortSignal, TextEncoder, TextDecoder, Blob, URL: window.URL, Date, setTimeout, clearTimeout, setInterval, clearInterval })
  vm.runInContext(common, sandbox)
  const tools = definition.factory(name => name === 'react' ? React : {})
  tools.toast.show = text => fixture.toasts.push(text)
  tools.setupCommonTools = () => ({
    subscribe(listener, { onReset }) {
      const sub = { listener, onReset }
      subscriptions.add(sub)
      return () => subscriptions.delete(sub)
    },
  })
  vm.runInContext(client, sandbox)
  const create = () => definition.factory(name => ({ react: React, '@mzzsfy/dsh-common-tools/client': tools })[name])
  const plugin = create()
  fixture.apply = (entry = plugin) => {
    const effects = []
    entry.apply({
      slots: { inject: (_, register) => register(), register: ({ name }, component) => slots.set(name, component) },
      effect(fn) { effects.push(fn()) },
    })
    const stop = () => { while (effects.length) effects.pop()() }
    cleanups.push(stop)
    return stop
  }
  fixture.reload = () => fixture.apply(create())
  fixture.stop = fixture.apply()
  const card = (provider, configured) => React.createElement('li', { key: provider },
    React.createElement('div', { className: 'host_rowHead' },
      React.createElement('span', null, provider),
      React.createElement('span', { className: 'host_rowActions' },
        React.createElement('button', { className: 'host_secondaryButton' }, '编辑'),
        React.createElement('button', null, '删除'))),
    React.createElement(slots.get('settings.models.provider-card'), { configured, provider: { provider } }))
  await act(() => {
    root.render(React.createElement(React.Fragment, null,
      React.createElement('ul', null, card('draft', false), card('echo', true)),
      slots.has('shell.overlay') && React.createElement(slots.get('shell.overlay'))))
  })
  if (connect) await fixture.reset()
  return fixture
}

const dock = f => f.float()?.querySelector('button[aria-expanded]')

test('检测入口只在已保存供应商的编辑左侧，关闭回到原按钮，不占第二行', async t => {
  const f = await mount(t)
  const [draft, saved] = [...document.querySelectorAll('.host_rowActions')]
  assert.deepEqual([...draft.children].map(b => b.textContent), ['编辑', '删除'])
  assert.deepEqual([...saved.children].map(b => b.textContent), ['指纹检测', '编辑', '删除'])
  assert.doesNotMatch(saved.closest('li').textContent, /识别、对比模型或设置定时巡检/)
  await click(saved.firstElementChild)
  assert.match(f.dialog().textContent, /模型指纹检测 · echo/)
  await click(button(f.dialog(), /^关闭$/))
  assert.ok(document.activeElement === saved.firstElementChild)
  assert.deepEqual(f.posts(), [])
})

test('收起只显示状态点和运行数，展开才显示时间和变更；失效合并，重连后停用即隐藏', async t => {
  const f = await mount(t, [enabled, { ...enabled, model: 'beta', enabled: false }])
  assert.deepEqual(f.calls.map(({ url, method }) => [url, method]), [[`${PATH}/monitor`, 'GET']])
  assert.equal(f.float().textContent, '1')
  assert.equal(dock(f).childElementCount, 1)
  assert.equal(dock(f).firstElementChild.style.borderRadius, '50%')
  assert.match(dock(f).getAttribute('aria-label'), /展开指纹巡检 1/)
  await click(dock(f))
  assert.match(f.float().textContent, /巡检.*1.*12:34:56.*12:33:56/)
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 1, '无变更不轮询')
  const pending = Promise.withResolvers()
  f.respond = () => pending.promise
  await f.send({ type: 'refresh' })
  await f.send({ type: 'refresh' })
  await f.send({ type: 'refresh' })
  assert.equal(f.calls.length, 2, '同一时刻只有一条读取')
  f.respond = null
  f.monitors = [enabled, { ...enabled, model: 'beta', lastAt: stamp + 1000 }]
  await act(() => pending.resolve(Response.json({ monitors: [enabled] })))
  await f.tick(999)
  assert.equal(f.calls.length, 2)
  await f.tick(1)
  assert.equal(f.calls.length, 3)
  assert.match(f.float().textContent, /巡检.*2.*12:34:57/)
  await click(dock(f))
  assert.equal(f.float().textContent, '2')
  f.monitors = [{ ...enabled, enabled: false }]
  await f.reset()
  await f.tick(1000)
  assert.equal(f.float(), null)
  assert.equal(f.calls.length, 4)
})

const setupMonitor = async f => {
  await click(button(f.row(), /设置巡检/))
  return f.dialog().querySelector('[aria-label="设置巡检 echo/org/alpha"][role="group"]')
}

test('首次使用只需识别，失败给重试，完整验证后先看费用再确认，取消不计费', async t => {
  const f = await mount(t)
  f.verified = []
  await f.tick(1000); await f.reset()
  assert.equal([...document.querySelectorAll('button')].filter(n => n.textContent === '指纹检测').length, 1)
  await f.open()
  assert.ok(document.activeElement === button(f.dialog(), /^关闭$/))
  assert.deepEqual([...f.dialog().querySelectorAll('nav button')].map(n => n.textContent), ['模型检测', '巡检管理'])
  assert.doesNotMatch(f.dialog().textContent, /先点模型右侧/)
  assert.ok(!button(f.dialog(), /识别所选|对比所选/))
  assert.match(f.dialog().textContent, /3 个测试问题.*计费/)
  assert.deepEqual(f.posts(), [])
  assert.equal(f.dialog().querySelector('input[type="number"]'), null)
  assert.equal(button(f.dialog(), /允许本机通知/), undefined)
  const settings = f.dialog().querySelector('[aria-label="检测设置"]')
  assert.ok(settings?.querySelector('select[aria-label="思考等级"]'))
  assert.match(settings.textContent, /刷新路由.*参考库.*更新参考库/)
  assert.equal(settings.closest('details').open, false)
  await click(settings.closest('details').querySelector('summary'))
  assert.equal(settings.closest('details').open, true)
  let pass = false
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) {
      const result = pass ? { decision: 'scored', prediction: 'a', predictionName: 'Alpha', usedOutputs: 3, verified: true }
        : { decision: 'partial', prediction: 'a', predictionName: 'Alpha', usedOutputs: 1, verified: false }
      return new Response(`event: result\ndata: ${JSON.stringify(result)}\n\n`)
    }
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await click(button(f.row(), /^识别$/))
  assert.match(f.row().textContent, /样本不足/)
  assert.equal(button(f.row(), /设置巡检/), undefined)
  pass = true
  await click(button(f.row(), /重新识别/))
  assert.equal(f.dialog().querySelector('[aria-label="模型识别结果"]').closest('details').open, false)
  await click(button(f.row(), /查看详情/))
  assert.equal(f.dialog().querySelector('[aria-label="模型识别结果"]').closest('details').open, true)
  assert.ok(document.activeElement === f.dialog().querySelector('[aria-label="模型识别结果"]'))
  await click(button(f.dialog(), /返回列表/))
  assert.ok(f.row().contains(document.activeElement))
  assert.match(f.row().textContent, /Alpha/)
  const panel = await setupMonitor(f)
  assert.match(panel.textContent, /1,?440/)
  await change(panel.querySelector('input'), '10')
  assert.match(panel.textContent, /8,640 条/)
  await click(button(panel, /取消/))
  assert.equal(f.dialog().querySelector('input[type="number"]'), null)
  assert.equal(f.prompts, 0)
  assert.equal(f.calls.filter(call => call.url.endsWith('/monitor') && call.method === 'POST').length, 0)
})

const score = { decision: 'scored', prediction: 'b', predictionName: 'Beta', probability: 0.86, usedOutputs: 3,
  samples: Array.from({ length: 3 }, () => ({ complete: true, stopReason: 'stop', textChars: 1000 })) }

async function identifyOnce(f, result) {
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify(result)}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await click(button(f.row(), /^识别$/))
  const card = f.dialog().querySelector('[aria-label="模型识别结果"]')
  card.closest('details').open = true
  return card
}

test('本轮评分与巡检联动：详情可直接设置，启停后模型行与详情同时刷新', async t => {
  const f = await mount(t)
  f.verified = []
  await f.tick(1000); await f.reset()
  f.verified = ['echo/org/alpha']
  const card = await identifyOnce(f, { ...score, verified: true, builtAt: '2026-11-20T12:00:00Z' })
  assert.match(f.dialog().querySelector('[aria-label="检测设置"]').textContent, /2026-11-20/)
  for (const area of [f.row(), card]) {
    assert.match(area.textContent, /已评分/)
    assert.match(area.textContent, /Beta.*86%/)
    assert.ok(button(area, /设置巡检/))
    assert.doesNotMatch(area.textContent, /未通过|上次识别/)
  }
  await click(button(card, /设置巡检/))
  assert.equal(f.prompts, 0)
  assert.match(card.textContent, /持续计费/)
  assert.equal(f.dialog().querySelectorAll('input[type="number"]').length, 1, '两处共用一次确认')
  await change(card.querySelector('input'), '30')
  await click(button(f.row(), /继续设置/))
  assert.equal(f.row().querySelector('input[type="number"]').value, '30')
  await click(button(f.row(), /取消/))
  assert.ok(button(card, /设置巡检/))
  assert.equal(f.calls.filter(c => c.url.endsWith('/monitor') && c.method === 'POST').length, 0)
  await click(button(card, /设置巡检/))
  f.monitors = [enabled]
  await click(button(card, /确认开启/))
  assert.match(f.row().textContent, /巡检中/)
  assert.match(card.textContent, /巡检中/)
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(f.row(), /停止巡检/))
  await click(button(f.row(), /确认停止/))
  assert.ok(button(card, /恢复巡检/))
  assert.equal(f.calls.filter(c => c.url.endsWith('/identify')).length, 1)
  assert.deepEqual(f.posts().filter(c => 'enabled' in c).map(c => c.enabled), [true, false])
})

test('已取得本次评分但巡检首次快照尚未返回时，用读取提示代替不可用的设置按钮', async t => {
  const f = await mount(t, [], 'default', false)
  const pending = Promise.withResolvers()
  f.respond = () => pending.promise
  await f.reset()
  const card = await identifyOnce(f, { ...score, verified: true })
  for (const area of [card, f.row()]) {
    assert.match(area.textContent, /正在读取巡检状态/)
    assert.ok(!button(area, /设置巡检/))
  }
  await act(() => pending.resolve(Response.json({ monitors: [], verified: [] })))
  await f.tick(1000)
  assert.ok(button(card, /设置巡检/))
  assert.ok(button(f.row(), /设置巡检/))
})

test('宿主未提供验证字段时保留评分和已运行任务；刷新路由可重新同步，不要求再付费识别', async t => {
  const f = await mount(t, [{ ...enabled, model: 'beta' }])
  f.verified = undefined
  await f.tick(1000); await f.reset()
  const card = await identifyOnce(f, score)
  await f.tick(1000)
  for (const area of [f.row(), card]) {
    assert.match(area.textContent, /已评分/)
    assert.match(area.textContent, /检测设置.*刷新路由/)
    assert.doesNotMatch(area.textContent, /未通过|需重新识别/)
    assert.ok(!button(area, /设置巡检/))
  }
  assert.match(f.row('beta').textContent, /巡检中/)
  assert.doesNotMatch(f.row('beta').textContent, /未通过|未识别/)
  f.verified = ['echo/org/alpha']
  await click(button(f.dialog(), /^刷新路由$/))
  await f.tick(1000)
  assert.ok(button(f.row(), /设置巡检/))
  assert.ok(button(card, /设置巡检/))
  assert.equal(f.calls.filter(c => c.url.endsWith('/identify')).length, 1)
})

test('完整评分但资格未保存时，两处均告知原因，不把结果当成失败或允许启动', async t => {
  const f = await mount(t)
  f.verified = []
  await f.tick(1000); await f.reset()
  const card = await identifyOnce(f, { ...score, verified: false, verificationError: '巡检资格未保存，请检查宿主存储' })
  for (const area of [card, f.row()]) {
    assert.match(area.textContent, /已评分/)
    assert.match(area.textContent, /巡检资格未保存/)
    assert.doesNotMatch(area.textContent, /未通过验证/)
    assert.ok(!button(area, /设置巡检/))
  }
  f.monitors = [enabled]
  await f.tick(1000); await f.reset(); await f.tick(1000)
  for (const area of [card, f.row()]) {
    assert.match(area.textContent, /巡检中/)
    assert.match(area.textContent, /巡检资格未保存/)
  }
  assert.ok(button(f.row(), /停止巡检/))
  f.verified = ['echo/org/alpha']
  await f.tick(1000); await f.reset()
  assert.doesNotMatch(f.dialog().textContent, /巡检资格未保存/)
})

test('已在运行的巡检不因缺少验证字段误报失败，详情和列表均以运行状态为准', async t => {
  const f = await mount(t, [enabled])
  f.verified = undefined
  await f.tick(1000); await f.reset()
  const card = await identifyOnce(f, score)
  for (const area of [f.row(), card]) {
    assert.match(area.textContent, /巡检中/)
    assert.doesNotMatch(area.textContent, /未通过|需重新识别|重启.*宿主/)
    assert.ok(!button(area, /设置巡检/))
  }
  assert.ok(button(f.row(), /停止巡检/))
})

test('另一行启停的迟到响应不能重新解锁刚复测失败的模型', async t => {
  const f = await mount(t, [{ ...enabled, model: 'beta' }])
  const pending = Promise.withResolvers()
  f.respond = ({ url, method }) => {
    if (url.endsWith('/monitor')) return method === 'POST' ? pending.promise : new Promise(() => {})
    if (url.endsWith('/identify')) return new Response('event: result\ndata: {"verified":false,"error":"请求失败"}\n\n')
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  assert.ok(button(f.row(), /设置巡检/))
  await click(button(f.row('beta'), /停止巡检/))
  await click(button(f.row('beta'), /确认停止/))
  await click(button(f.row(), /^识别$/))
  await act(() => pending.resolve(Response.json({ monitors: [], verified: ['echo/org/alpha'] })))
  assert.equal(button(f.row(), /设置巡检/), undefined)
  assert.equal(f.prompts, 0)
})

test('另一窗口刚验证成功时，把过往失败与当前的巡检资格分开呈现', async t => {
  const f = await mount(t)
  f.history.echo = { 'echo/org/alpha': { key: 'echo/org/alpha', at: stamp, failed: true, verdict: '失败：旧记录' } }
  await f.open()
  assert.doesNotMatch(f.row().textContent, /已通过验证/)
  assert.doesNotMatch(f.row().textContent, /识别未通过/)
  assert.ok(button(f.row(), /设置巡检/))
})

test('巡检只认宿主验证，不认历史排名；同名另一站通过不解锁，验证变化及时反映', async t => {
  const f = await mount(t)
  f.history.echo = { 'echo/org/alpha': { key: 'echo/org/alpha', at: stamp, failed: false, match: first, verdict: 'Alpha' } }
  f.verified = ['other/org/alpha']
  await f.tick(1000); await f.reset()
  await f.open()
  const start = () => button(f.row(), /设置巡检/)
  assert.equal(start(), undefined)
  assert.match(f.row().textContent, /重新识别/)
  assert.deepEqual(f.posts(), [])
  assert.equal(f.prompts, 0)
  f.verified = ['echo/org/alpha']
  await f.tick(1000); await f.send({ type: 'refresh' })
  assert.equal(start().disabled, false)
  assert.equal(button(f.row('beta'), /设置巡检/), undefined)
  await setupMonitor(f)
  f.verified = []
  await f.tick(1000); await f.send({ type: 'refresh' })
  assert.equal(start(), undefined)
  assert.equal(f.dialog().querySelector('input[type="number"]'), null)
  f.monitors = [enabled]
  await f.tick(1000); await f.send({ type: 'refresh' })
  assert.equal(button(f.row(), /停止巡检/).disabled, false)
})

test('巡检管理空状态引导回到模型检测，不为未计费模型提示授权', async t => {
  const f = await mount(t, [], 'denied')
  f.verified = []
  await f.tick(1000); await f.reset()
  await f.open()
  assert.doesNotMatch(f.dialog().textContent, /本机通知/)
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /去识别模型/))
  assert.ok(button(f.row(), /^识别$/))
  assert.deepEqual(f.posts(), [])
})

test('巡检管理等待目录，失败后可重读；验证信息缺失时不引导再次识别', async t => {
  const f = await mount(t)
  const pending = Promise.withResolvers()
  f.directory = pending.promise
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  assert.match(f.dialog().textContent, /正在读取模型目录/)
  await act(() => pending.resolve(Response.json({ error: '目录断开' }, { status: 503 })))
  assert.ok(!button(f.dialog(), /去识别模型/))
  f.directory = null
  f.verified = undefined
  await f.tick(1000)
  await click(button(f.dialog(), /刷新路由/))
  await f.tick(1000)
  assert.match(f.dialog().textContent, /未收到巡检验证信息/)
  assert.doesNotMatch(f.dialog().textContent, /先识别|去识别模型/)
  assert.deepEqual(f.posts(), [])
})

test('有资格但从未开启时，从巡检管理直接设置已有模型，无需再付费识别', async t => {
  const f = await mount(t)
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  assert.match(f.dialog().textContent, /echo\/org\/alpha/)
  assert.doesNotMatch(f.dialog().textContent, /先识别一个模型/)
  await click(button(f.dialog(), /^设置巡检$/))
  assert.match(f.dialog().textContent, /预计每天.*请求/)
  await click(button(f.dialog(), /^取消$/))
  assert.deepEqual(f.posts(), [])
  assert.equal(f.prompts, 0)
})

test('搜索直接展开命中渠道，筛选外已选数量可见；检测完可直接查看本批对比', async t => {
  const f = await mount(t)
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify(score)}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await click(f.row('beta').querySelector('input'))
  const search = f.dialog().querySelector('input[type="search"]')
  await change(search, 'gamma')
  assert.ok(f.row('gamma'))
  await click(f.row('gamma').querySelector('input'))
  assert.match(f.dialog().textContent, /6 条挑战.*1 项不在当前搜索结果/)
  await click(button(f.dialog(), /识别所选/))
  assert.ok(!button(f.dialog(), /识别所选/))
  await click(button(f.dialog(), /查看对比/))
  assert.deepEqual([...f.dialog().querySelectorAll('article')].map(n => n.getAttribute('aria-label')), ['echo/beta', 'other/gamma'])
  await click(button(f.dialog(), /^返回列表$/))
  assert.equal(f.dialog().querySelector('input[type=search]').value, 'gamma')
  assert.ok(f.row('gamma').querySelector('input').checked)
  assert.match(f.dialog().textContent, /1 项不在当前搜索结果/)
  assert.equal(f.calls.filter(c => c.url.endsWith('/identify')).length, 2)
})

test('手动启停：仅所选行发送命令，使用默认间隔，旧读取不能复活已停的任务', async t => {
  const f = await mount(t)
  await f.open()
  assert.equal(f.float(), null)
  assert.equal(f.calls.length, 1, '打开弹窗复用全局快照')
  const setup = await setupMonitor(f)
  assert.match(setup.textContent, /持续计费/)
  assert.equal(setup.querySelector('input[type="number"]').value, String(DEFAULT_INTERVAL_SECONDS))
  f.monitors = [{ ...enabled, count: 1, match: null, changes: [] }]
  await click(button(setup, /确认开启/))
  assert.deepEqual(f.posts(), [{ ...target, enabled: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off' }])
  assert.match(f.row().textContent, /1\/3/)
  assert.equal(button(f.row('beta'), /设置巡检/), undefined)
  assert.ok(!f.float(), '检测弹窗内不叠加巡检入口')
  const stale = Promise.withResolvers()
  f.respond = () => stale.promise
  await f.tick(1000)
  await f.send({ type: 'refresh' })
  f.respond = null
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(f.row(), /停止巡检/))
  await click(button(f.row(), /确认停止/))
  assert.deepEqual(f.posts()[1], { ...target, enabled: false })
  await act(() => stale.resolve(Response.json({ monitors: [enabled] })))
  assert.equal(f.float(), null)
  assert.ok(button(f.row(), /恢复巡检/))
})

test('间隔必须是范围内的整数秒，开启采用指定间隔和思考等级；保存失败可重试', async t => {
  const f = await mount(t)
  await f.open()
  const setup = await setupMonitor(f)
  const minutes = setup.querySelector('input[type="number"]')
  assert.ok(minutes)
  for (const value of ['', '0', '1.5', String(MIN_INTERVAL_SECONDS - 1), String(MAX_INTERVAL_SECONDS + 1)]) {
    await change(minutes, value)
    assert.equal(button(setup, /确认开启/).disabled, true)
    assert.match(setup.textContent, new RegExp(`${MIN_INTERVAL_SECONDS}.*${MAX_INTERVAL_SECONDS}`))
  }
  assert.deepEqual(f.posts(), [])
  await change(minutes, String(MAX_INTERVAL_SECONDS))
  await change(f.dialog().querySelector('select'), 'low')
  f.respond = () => Response.json({ error: '无法写入' }, { status: 502 })
  await click(button(setup, /确认开启/))
  assert.deepEqual(f.posts(), [{ ...target, enabled: true, intervalSeconds: MAX_INTERVAL_SECONDS, reasoningEffort: 'low' }])
  assert.match(f.dialog().textContent, /无法写入/)
  assert.equal(f.float(), null)
  assert.equal(button(setup, /确认开启/).disabled, false)
})

test('离开弹窗仍可看各路由状态和变更；收起不停止，停止最后一个才移除悬浮窗', async t => {
  const f = await mount(t, [{ ...enabled, error: '路由不可用' }, { ...enabled, provider: 'other', enabled: false }])
  await f.open()
  await click(button(f.dialog(), /^关闭$/))
  assert.equal(f.dialog(), null)
  const disclosure = () => f.float().querySelector('button[aria-expanded]')
  assert.ok(disclosure())
  assert.equal(disclosure().textContent, '1')
  assert.match(disclosure().getAttribute('aria-label'), /1 异常/)
  assert.equal(disclosure().getAttribute('aria-expanded'), 'false')
  await click(disclosure())
  assert.match(f.float().textContent, /echo\/org\/alpha/)
  assert.doesNotMatch(f.float().textContent, /other/)
  assert.match(f.float().textContent, /路由不可用/)
  await click(button(f.float(), /变更日志/))
  assert.match(f.float().textContent, /12:33:56.*Alpha.*→.*Beta.*86%/)
  await click(disclosure())
  assert.equal(button(f.float(), /停止巡检/), undefined)
  assert.deepEqual(f.posts(), [])
  await click(disclosure())
  await click(button(f.float(), /停止巡检/))
  assert.deepEqual(f.posts(), [])
  assert.match(f.float().querySelector('[role="alertdialog"]').textContent, /echo\/org\/alpha/)
  await click(button(f.float(), /取消/))
  assert.ok(document.activeElement === disclosure())
  await act(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.equal(disclosure().getAttribute('aria-expanded'), 'false')
  await click(disclosure())
  assert.deepEqual(f.posts(), [])
  await click(button(f.float(), /停止巡检/))
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(f.float(), /确认停止/))
  assert.deepEqual(f.posts(), [{ ...target, enabled: false }])
  assert.equal(f.float(), null)
})

test('重新打开后停用项保留变更日志，显示年月日、前后候选及可用概率，不串同名其他路由', async t => {
  const older = { at: stamp - 2 * 60 * 1000, from: { id: 'c', name: 'Gamma', probability: 0 }, to: first }
  const f = await mount(t, [
    { ...enabled, enabled: false, changes: [...enabled.changes, older] },
    { ...enabled, provider: 'other', changes: [{ ...older, from: { id: 'd', name: 'Delta', probability: 1 } }] },
  ])
  await f.open()
  assert.ok(button(f.row(), /恢复巡检/))
  await click(button(f.row(), /变更日志/))
  const log = f.row().querySelector('ol')
  assert.equal(log.children.length, 2)
  assert.match(log.children[0].textContent, /2026-10-01 12:33:56.*Alpha.*→.*Beta.*86%/)
  assert.doesNotMatch(log.children[0].textContent, /0%|null/)
  assert.match(log.children[1].textContent, /12:32:56.*Gamma.*0%.*→.*Alpha/)
  assert.doesNotMatch(f.dialog().textContent, /Delta/)
  assert.deepEqual(f.posts(), [])
})

test('独立授权：恢复和刷新不请求权限、不重放历史；仅真实变化同时发页内与本机通知', async t => {
  const f = await mount(t, [enabled])
  await f.open()
  await f.send({ type: 'refresh' })
  await f.tick(1000)
  assert.equal(f.prompts, 0)
  assert.deepEqual(f.toasts, [])
  assert.deepEqual(f.desktop, [])
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /允许本机通知/))
  assert.equal(f.prompts, 1)
  assert.deepEqual(f.posts(), [])
  await click(button(f.dialog(), /^关闭$/))
  await f.send(changed)
  assert.deepEqual(f.desktop, [[changed.title, changed.body]])
  assert.equal(f.toasts.length, 1)
  assert.ok(f.toasts[0].includes(changed.title) && f.toasts[0].includes(changed.body))
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 2, 'change 与 refresh 分离，不重复读取')
})

test('开启时拒绝浏览器通知不阻止保存、日志和页内提示，推送不能自行再次申请', async t => {
  const f = await mount(t)
  await f.open()
  f.decision = 'denied'
  f.monitors = [enabled]
  await click(button(await setupMonitor(f), /确认开启/))
  assert.equal(f.prompts, 1)
  assert.match(f.dialog().textContent, /本机通知.*(拒绝|阻止)/)
  assert.deepEqual(f.posts(), [{ ...target, enabled: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off' }])
  await f.send(changed)
  assert.ok(button(f.row(), /变更日志/))
  assert.equal(f.toasts.length, 1)
  assert.deepEqual(f.desktop, [])
  assert.equal(f.prompts, 1)
})

test('多个实例只通知一次，存活实例接管，换代和末实例卸载中止迟到读取并取消补拉', async t => {
  const f = await mount(t, [enabled], 'granted')
  await act(() => f.apply())
  await f.send(changed)
  assert.equal(f.desktop.length, 1)
  await act(f.stop)
  await f.send({ ...changed, at: stamp + 1 })
  assert.equal(f.desktop.length, 2)
  const stale = Promise.withResolvers()
  f.respond = () => stale.promise
  await f.tick(1000)
  await f.send({ type: 'refresh' })
  await f.send({ type: 'refresh' })
  await act(f.reload)
  assert.equal(f.calls[1].signal.aborted, true)
  await f.reset()
  await f.send({ ...changed, at: stamp + 2 })
  assert.equal(f.toasts.length, 3)
  assert.equal(f.calls.length, 3)
  await f.send({ type: 'refresh' })
  await act(f.dispose)
  assert.equal(f.calls[2].signal.aborted, true)
  assert.equal(f.subscriptions.size, 0)
  await act(() => stale.resolve(Response.json({ monitors: [enabled] })))
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 3)
  assert.equal(f.float(), null)
})

test('巡检状态读取失败保留旧项，不循环重试；重试成功清除错误', async t => {
  const f = await mount(t, [enabled])
  f.respond = () => Response.json({ error: '暂不可用' }, { status: 503 })
  await f.tick(1000)
  await f.send({ type: 'refresh' })
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 2)
  assert.equal(dock(f).textContent, '1', '读取失败仍显示上次已知运行数量')
  await click(dock(f))
  assert.match(f.float().textContent, /暂不可用/)
  assert.ok(!button(f.float(), /本页隐藏/))
  assert.ok(button(f.float(), /停止巡检/))
  f.respond = null
  await click(button(f.float(), /重试/))
  assert.doesNotMatch(f.float().textContent, /暂不可用/)
  assert.equal(f.calls.length, 3)
})

test('返回非快照时不能把已计费的巡检当作停用', async t => {
  const f = await mount(t, [enabled])
  f.respond = () => new Response('<html>上游错误</html>')
  await f.tick(1000)
  await f.send({ type: 'refresh' })
  assert.ok(f.float())
  await click(dock(f))
  assert.ok(button(f.float(), /重试/))
  assert.ok(button(f.float(), /停止巡检/))
})

test('浮窗方向键换边，Esc 与外部点击收起，取消未提交的停止意图', async t => {
  const f = await mount(t, [enabled])
  const key = (node, key) => act(() => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
  await key(dock(f), 'ArrowLeft')
  assert.ok(f.float().style.left)
  await click(dock(f))
  await click(button(f.float(), /停止巡检/))
  await key(button(f.float(), /取消/), 'Escape')
  assert.equal(document.activeElement, dock(f))
  assert.equal(button(f.float(), /停止巡检/), undefined)
  await click(dock(f))
  assert.equal(button(f.float(), /确认停止/), undefined)
  await act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  assert.equal(dock(f).getAttribute('aria-expanded'), 'false')
  assert.deepEqual(f.posts(), [])
})

test('浮窗拖动吸边、取消复位、点击区分，越界和同一标签重新挂载仍可操作', async t => {
  const f = await mount(t, [enabled])
  dock(f).getBoundingClientRect = () => ({ left: 930, right: 1010 })
  const pointer = (name, x, y) => act(() => dock(f).dispatchEvent(Object.assign(new Event(`pointer${name}`, { bubbles: true }), {
    pointerId: 2, button: 0, isPrimary: true, clientX: x, clientY: y,
  })))
  await pointer('down', 970, 250)
  await pointer('move', 50, 550)
  assert.match(dock(f).style.transform, /-920px/, '拖动中跟随指针，不提前跳边')
  await pointer('cancel', 50, 550)
  assert.ok(f.float().style.right)
  assert.doesNotMatch(dock(f).style.transform, /-920px/)
  await pointer('down', 970, 250)
  await pointer('move', -30, 1500)
  await pointer('up', -30, 1500)
  await act(() => dock(f).dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })))
  assert.equal(dock(f).getAttribute('aria-expanded'), 'false')
  assert.ok(f.float().style.left)
  assert.equal(dock(f).style.top, '100%')
  await f.open()
  await click(button(f.dialog(), /^关闭$/))
  assert.ok(f.float().style.left)
  assert.equal(dock(f).style.top, '100%')
  await pointer('down', 35, 700)
  await pointer('up', 36, 700)
  await click(dock(f))
  assert.equal(dock(f).getAttribute('aria-expanded'), 'true')
  assert.equal(f.calls.length, 1)
})

test('浮窗紧凑显示任务，立即识别只测该渠道、沿用思考等级，收起重开不会重发', async t => {
  const route = { ...enabled, provider: 'other', reasoningEffort: 'low', match: null, count: 0, changes: [], error: '上游要求低等级' }
  const f = await mount(t, [enabled, route])
  const pending = Promise.withResolvers()
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return pending.promise
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await click(dock(f))
  const row = () => f.float().querySelectorAll('section')[1]
  assert.doesNotMatch(f.float().textContent, /拖动入口|最近变更|最近检测|暂无|指纹巡检/)
  assert.match(row().textContent, /other\/org\/alpha.*上游要求低等级/)
  assert.match(row().textContent, /3.*计费/)
  const identify = button(row(), /^立即识别$/)
  assert.ok(identify && identify.nextElementSibling === button(row(), /^停止巡检$/))
  assert.deepEqual(f.posts(), [])
  await act(() => { identify.click(); identify.click() })
  assert.ok(button(row(), /识别中/).disabled)
  assert.ok(!button(f.float().querySelector('section'), /立即识别/).disabled)
  await click(dock(f)); await click(dock(f))
  assert.ok(button(row(), /识别中/).disabled)
  assert.deepEqual(f.posts(), [{ provider: 'other', model: 'org/alpha', stream: true, reasoningEffort: 'low' }])
  await act(() => pending.resolve(new Response(`event: result\ndata: ${JSON.stringify({ ...score, verified: true })}\n\n`)))
  assert.match(row().textContent, /手动.*Beta.*86%/)
  assert.ok(button(row(), /^立即识别$/))
  assert.equal(f.posts()[1].summaries[0].key, 'other/org/alpha')
  assert.equal(f.posts().length, 2)
  assert.equal(f.prompts, 0)
  assert.equal(f.dialog(), null)
  await click(dock(f)); await click(dock(f))
  assert.match(row().textContent, /手动.*Beta/)
})

test('浮窗立即识别失败就地显示原因并可再试，不停巡检，不改变样本', async t => {
  const f = await mount(t, [{ ...enabled, match: null, count: 1, changes: [], lastAt: stamp + 60 * 1000 }])
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return Response.json({ error: '该模型正在识别' }, { status: 409 })
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await click(dock(f))
  await click(button(f.float(), /^立即识别$/))
  assert.doesNotMatch(f.float().textContent, /重启后|停止或重启/)
  await f.tick(1000); await f.send({ type: 'refresh' })
  assert.match(f.float().textContent, /1\/3.*该模型正在识别/)
  assert.ok(!button(f.float(), /^立即识别$/).disabled)
  assert.ok(button(f.float(), /^停止巡检$/))
  assert.equal(f.calls.filter(c => c.url.endsWith('/monitor') && c.method === 'POST').length, 0)
})

test('浮窗部分排名不冒充已验证结果，保留巡检匹配并标明未更新样本', async t => {
  const f = await mount(t, [enabled])
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify({
      decision: 'partial', predictionName: 'Alpha', prediction: 'a', verified: false, finishedAt: stamp,
    })}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await click(dock(f))
  await click(button(f.float(), /^立即识别$/))
  assert.match(f.float().textContent, /Beta.*86%.*部分排名.*Alpha.*样本未更新/)
})

test('浮窗可直达管理；本页隐藏保留巡检和通知，可从管理重新显示', async t => {
  const f = await mount(t, [enabled])
  await click(dock(f))
  await click(button(f.float(), /巡检管理/))
  assert.equal(f.float(), null)
  assert.equal(button(f.dialog(), /^巡检管理$/).getAttribute('aria-pressed'), 'true')
  assert.match(f.dialog().textContent, /全站运行中 1/)
  await click(button(f.dialog(), /^关闭$/))
  assert.ok(document.activeElement === dock(f), '从管理返回时焦点回入口')
  await click(dock(f))
  await click(button(f.float(), /本页隐藏/))
  await f.send({ type: 'refresh' }); await f.tick(1000)
  assert.equal(f.float(), null)
  await f.send(changed)
  assert.ok(f.toasts.some(text => text.includes(changed.title)))
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /显示悬浮窗/))
  await click(button(f.dialog(), /^关闭$/))
  assert.equal(dock(f).getAttribute('aria-expanded'), 'false')
  assert.equal(f.prompts, 0)
  assert.deepEqual(f.posts(), [])
})

test('隐藏只针对当前这批巡检，全部结束后新任务会再次显示入口', async t => {
  const f = await mount(t, [enabled])
  await click(dock(f))
  await click(button(f.float(), /本页隐藏/))
  f.monitors = []
  await f.tick(1000); await f.send({ type: 'refresh' })
  f.monitors = [{ ...enabled, model: 'beta' }]
  await f.tick(1000); await f.send({ type: 'refresh' })
  assert.equal(dock(f).getAttribute('aria-expanded'), 'false')
  assert.deepEqual(f.posts(), [])
})

test('窄屏模型行垂直排布，保留模型名、识别与巡检操作；切回宽屏恢复表格', async t => {
  const f = await mount(t, [enabled])
  window.innerWidth = 375
  await f.open()
  assert.match(f.row().textContent, /后台巡检/)
  assert.ok(button(f.row(), /^识别$/))
  assert.ok(button(f.row(), /停止巡检/))
  window.innerWidth = 1024
  await act(() => window.dispatchEvent(new Event('resize')))
  assert.doesNotMatch(f.row().textContent, /后台巡检/)
  assert.match(f.dialog().querySelector('thead').textContent, /后台巡检/)
  assert.ok(button(f.row(), /停止巡检/))
})

test('模型检测按供应商折叠：当前排首，仅展开当前；跨站搜索和多选按完整路由识别，空目录不展示', async t => {
  const f = await mount(t)
  f.history.other = { 'other/org/alpha': { key: 'other/org/alpha', failed: false, verdict: '旧匹配', at: stamp } }
  await f.open()
  const groups = [...f.dialog().querySelectorAll('button[aria-expanded]')]
  assert.equal(groups.length, 2)
  assert.match(groups[0].textContent, /echo/)
  assert.match(groups[1].textContent, /other/)
  assert.deepEqual(groups.map(g => g.getAttribute('aria-expanded')), ['true', 'false'])
  assert.doesNotMatch(f.dialog().textContent, /旧匹配|empty/)
  await click(groups[1])
  assert.match(f.dialog().textContent, /旧匹配/)
  await change(f.dialog().querySelector('input[type="search"]'), 'alpha')
  assert.equal(f.dialog().querySelectorAll('tbody tr').length, 2)
  for (const box of f.dialog().querySelectorAll('input[aria-label^="全选 "]')) await click(box)
  const start = button(f.dialog(), /识别所选/)
  assert.match(start.textContent, /2/)
  assert.match(f.dialog().textContent, /6 条挑战/)
  f.respond = () => new Response('event: done\ndata: {}\n\n')
  await click(start)
  assert.deepEqual(f.calls.filter(call => call.url === `${PATH}/identify`).map(call => call.body), [
    { ...target, stream: true, reasoningEffort: 'off' },
    { ...target, provider: 'other', stream: true, reasoningEffort: 'off' },
  ])
})

test('渠道全选独立于折叠按钮，支持半选、补全与取消，不影响其他渠道的同名模型', async t => {
  const f = await mount(t)
  await f.open()
  const group = provider => f.dialog().querySelector(`section[aria-label="${provider}"]`)
  const all = provider => group(provider).querySelector('input[aria-label^="全选 "]')
  const other = group('other').querySelector('button[aria-expanded]')
  const selected = () => button(f.dialog(), /识别所选/).textContent
  assert.ok(all('other'), '折叠时也能全选此渠道')
  assert.equal(all('other').closest('button'), null)
  await click(all('other'))
  assert.equal(other.getAttribute('aria-expanded'), 'false')
  assert.equal(selected(), '识别所选（2）')
  assert.equal(all('echo').checked, false)
  await click(f.row().querySelector('input[type="checkbox"]'))
  assert.equal(all('echo').indeterminate, true)
  assert.match(group('echo').textContent, /已选 1\/2/)
  await click(all('echo'))
  assert.equal(all('echo').indeterminate, false)
  assert.equal(all('echo').checked, true)
  assert.equal(selected(), '识别所选（4）')
  await click(all('echo'))
  assert.equal(selected(), '识别所选（2）')
  await click(other)
  assert.deepEqual([...group('other').querySelectorAll('tbody input[type="checkbox"]')].map(box => box.checked), [true, true])
  assert.deepEqual(f.posts(), [])
})

test('总线未就绪只补读一次，首个读取超时后显示状态未知，可手动恢复；从空状态刷新失败亦可见', async t => {
  const f = await mount(t, [], 'default', false)
  f.respond = () => new Promise(() => {})
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 1)
  await f.tick(60 * 1000)
  assert.equal(f.calls[0].signal.aborted, true)
  assert.equal(dock(f).textContent, '')
  assert.equal(dock(f).childElementCount, 1)
  assert.match(dock(f).getAttribute('aria-label'), /巡检状态未知/)
  f.respond = null
  await click(dock(f))
  assert.ok(!button(f.float(), /本页隐藏/))
  await click(button(document, /重试/))
  assert.equal(f.float(), null)
  assert.doesNotMatch(document.body.textContent, /巡检状态未知/)
  f.respond = () => Response.json({ error: '暂时断开' }, { status: 503 })
  await f.send({ type: 'refresh' })
  await f.tick(1000)
  assert.equal(dock(f).textContent, '')
  assert.match(dock(f).getAttribute('aria-label'), /巡检状态未知/)
  await f.tick(60 * 1000)
  assert.equal(f.calls.length, 3)
})

test('写结果丢失：超时解锁后按启停意图对账，实际已成功则清除错误，不重发计费命令', async t => {
  const f = await mount(t)
  await f.open()
  f.respond = call => call.method === 'POST' ? new Promise(() => {}) : null
  f.monitors = [enabled]
  await click(button(await setupMonitor(f), /确认开启/))
  assert.ok(button(f.dialog(), /保存中/))
  await f.tick(60 * 1000)
  assert.equal(f.calls[1].signal.aborted, true)
  assert.ok(button(f.row(), /停止巡检/))
  assert.doesNotMatch(f.dialog().textContent, /超时|失败|未知状态/)
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(f.row(), /停止巡检/))
  await click(button(f.row(), /确认停止/))
  await f.tick(60 * 1000)
  assert.equal(f.float(), null)
  assert.ok(button(f.row(), /恢复巡检/))
  assert.doesNotMatch(f.dialog().textContent, /超时|失败|未知状态/)
  assert.equal(f.posts().length, 2)
})

test('已授权但本机无法创建通知时，页内提示正常，权限区提示失败', async t => {
  const f = await mount(t, [enabled], 'granted')
  window.Notification = class { static permission = 'granted'; constructor() { throw Error('不支持通知') } }
  await f.open()
  await f.send(changed)
  assert.equal(f.toasts.length, 1)
  assert.match(f.dialog().textContent, /本机通知.*失败/)
})

test('模型行操作可按完整路由区分，输入错误关联到对应间隔，保留原生多选语义', async t => {
  const f = await mount(t)
  await f.open()
  assert.match(button(f.row(), /设置巡检/).getAttribute('aria-label') ?? '', /echo\/org\/alpha/)
  const box = f.row().querySelector('input[type="checkbox"]')
  assert.equal(box.closest('.lpg-switch'), null, '选择模型不用滑动开关')
  await click(box)
  assert.ok(box.checked)
  const minutes = (await setupMonitor(f)).querySelector('input[type="number"]')
  await change(minutes, '0')
  assert.match(document.getElementById(minutes.getAttribute('aria-describedby')).textContent, /整数/)
})

test('目录响应迟到时不把正在计费的路由误报为已移除', async t => {
  const f = await mount(t, [enabled])
  const pending = Promise.withResolvers()
  f.directory = pending.promise
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  assert.doesNotMatch(f.dialog().textContent, /已移除|未列出/)
  await act(() => pending.resolve(Response.json({ providers: [] })))
  assert.match(f.dialog().textContent, /当前目录未列出/)
})

test('另一窗口正在手测，不能把临时撤销当异常或重复请求；终态才按资格表判断', async t => {
  const f = await mount(t, [enabled])
  f.verified = []
  f.identifying = ['echo/org/alpha']
  await f.tick(1000); await f.reset()
  await click(dock(f))
  assert.doesNotMatch(f.float().textContent, /异常|仍在计费/)
  assert.ok(button(f.float(), /识别中/).disabled)
  await click(button(f.float(), /巡检管理/))
  assert.match(f.dialog().textContent, /异常 0/)
  await click(button(f.dialog(), /^模型检测$/))
  assert.ok(button(f.row(), /识别中/).disabled)
  assert.doesNotMatch(f.row().textContent, /已完成 0|仍在计费/)
  f.identifying = []
  await f.tick(1000); await f.reset()
  assert.match(f.row().textContent, /仍在计费/)
  assert.deepEqual(f.posts(), [])
})

test('仅本次手测结果不能为其他模型伪造完整资格表', async t => {
  const f = await mount(t, [{ ...enabled, model: 'beta' }])
  f.verified = undefined
  await f.tick(1000); await f.reset()
  await identifyOnce(f, { ...score, verified: true })
  assert.doesNotMatch(f.row('beta').textContent, /仍在计费|停止或重启/)
})

test('按异常筛选时，重测进度与成功结果不随异常解除消失', async t => {
  const f = await mount(t, [enabled])
  f.verified = []
  await f.tick(1000); await f.reset()
  const pending = Promise.withResolvers()
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return pending.promise
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  await change(f.dialog().querySelector('select[aria-label="巡检状态"]'), 'error')
  await click(button(f.dialog(), /立即识别/))
  assert.match(f.dialog().textContent, /org\/alpha.*识别中/)
  f.verified = ['echo/org/alpha']
  await act(() => pending.resolve(new Response(`event: result\ndata: ${JSON.stringify({ ...score, verified: true })}\n\n`)))
  assert.match(f.dialog().textContent, /org\/alpha.*Beta/)
  assert.ok(button(f.dialog(), /停止筛选结果（0）/).disabled)
})

test('管理行原位改间隔、确认停用、按原思考等级恢复，全程不另行识别', async t => {
  const item = { ...enabled, reasoningEffort: 'low' }
  const f = await mount(t, [item])
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  const row = () => f.dialog().querySelector('section[aria-label="echo"]')
  await click(button(row(), /修改间隔/))
  await change(row().querySelector('input[type=number]'), '0')
  assert.ok(button(row(), /保存间隔/).disabled)
  await change(row().querySelector('input[type=number]'), String(30))
  assert.match(row().textContent, /预计每天 2,880 条/)
  f.monitors = [{ ...item, intervalSeconds: 30 }]
  await click(button(row(), /保存间隔/))
  assert.deepEqual(f.posts(), [{ ...target, action: 'interval', intervalSeconds: 30 }])
  assert.equal(f.prompts, 0)
  assert.match(row().textContent, /每 30 秒.*3\/3.*Beta/)
  await click(button(row(), /停止巡检/))
  await click(button(row(), /取消/))
  assert.equal(f.posts().length, 1)
  await click(button(row(), /停止巡检/))
  f.monitors = [{ ...f.monitors[0], enabled: false }]
  await click(button(row(), /确认停止/))
  await click(button(row(), /恢复巡检/))
  assert.equal(row().querySelector('input[type=number]').value, '30')
  assert.match(row().textContent, /思考等级：低/)
  assert.match(row().textContent, /持续计费/)
  assert.equal(f.posts().length, 2)
  f.monitors = [{ ...item, intervalSeconds: 30 }]
  await click(button(row(), /确认恢复/))
  assert.deepEqual(f.posts().slice(1), [{ ...target, enabled: false }, { ...target, enabled: true, intervalSeconds: 30, reasoningEffort: 'low' }])
})

test('复测失去资格后，运行项各入口持续提示计费与重启后果，停用后可直接重新识别', async t => {
  const f = await mount(t, [enabled])
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) {
      f.verified = []
      return new Response('event: result\ndata: {"verified":false,"error":"数字不足"}\n\n')
    }
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await click(dock(f))
  await click(button(f.float(), /立即识别/))
  const warning = /仍在计费.*停止或重启.*重新识别/
  assert.match(f.float().textContent, warning)
  assert.match(dock(f).textContent, /1 异常/)
  await click(button(f.float(), /巡检管理/))
  assert.match(f.dialog().textContent, /异常 1/)
  await change(f.dialog().querySelector('select[aria-label="巡检状态"]'), 'error')
  assert.match(f.dialog().textContent, warning)
  assert.ok(!button(f.dialog(), /修改间隔/))
  await click(button(f.dialog(), /^模型检测$/))
  assert.match(f.row().textContent, warning)
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /停止巡检/))
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(f.dialog(), /确认停止/))
  assert.ok(!button(f.dialog(), /恢复巡检/))
  await click(button(f.dialog(), /重新识别.*3/))
  assert.equal(f.calls.filter(c => c.url.endsWith('/identify')).length, 2)
})

test('复测报错后停止，重新识别通过后可恢复巡检', async t => {
  const f = await mount(t, [enabled])
  let identifies = 0
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) {
      identifies += 1
      if (identifies === 1) {
        f.verified = []
        return new Response('event: result\ndata: {"verified":false,"error":"上游超时"}\n\n')
      }
      f.verified = ['echo/org/alpha']
      return new Response(`event: result\ndata: ${JSON.stringify({ ...score, verified: true })}\n\n`)
    }
    if (url.endsWith('/history')) return Response.json({ history: {} })
    return Response.json({ monitors: f.monitors, verified: f.verified, identifying: f.identifying })
  }
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  const row = () => f.dialog().querySelector('section[aria-label="echo"]')
  await click(button(row(), /立即识别/))
  assert.match(row().textContent, /仍在计费/)
  await click(button(row(), /停止巡检/))
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(row(), /确认停止/))
  assert.ok(!button(row(), /恢复巡检/))
  await click(button(row(), /重新识别 · 3 题计费/))
  assert.ok(button(row(), /恢复巡检/))
})

test('模型检测行：复测报错并停止后，重新识别通过即可恢复巡检', async t => {
  const f = await mount(t, [enabled])
  let identifies = 0
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) {
      identifies += 1
      if (identifies === 1) {
        f.verified = []
        return new Response('event: result\ndata: {"verified":false,"error":"上游超时"}\n\n')
      }
      f.verified = ['echo/org/alpha']
      return new Response(`event: result\ndata: ${JSON.stringify({ ...score, verified: true })}\n\n`)
    }
    if (url.endsWith('/history')) return Response.json({ history: {} })
    return Response.json({ monitors: f.monitors, verified: f.verified, identifying: f.identifying })
  }
  await f.open()
  const row = () => f.row()
  await click(button(row(), /^识别$/))
  assert.match(row().textContent, /仍在计费/)
  await click(button(row(), /停止巡检/))
  f.monitors = [{ ...enabled, enabled: false }]
  await click(button(row(), /确认停止/))
  assert.ok(!button(row(), /恢复巡检/))
  await click(button(row(), /^重新识别$/))
  assert.ok(button(row(), /恢复巡检/))
})

test('巡检管理：目录未列出的已停用任务仍可恢复，失去资格时仍可重新识别', async t => {
  const removed = { ...enabled, model: 'removed', enabled: false }
  const f = await mount(t, [removed])
  f.verified = []
  await f.tick(1000); await f.reset()
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  const row = () => f.dialog().querySelector('section[aria-label="echo"]')
  assert.match(row().textContent, /当前目录未列出 · 已停用/)
  assert.ok(button(row(), /重新识别 · 3 题计费/))
  f.verified = ['echo/removed']
  await f.send({ type: 'refresh' })
  await f.tick(1000)
  assert.ok(button(row(), /恢复巡检/))
  await click(button(row(), /恢复巡检/))
  assert.match(row().textContent, /持续计费/)
  f.monitors = [{ ...removed, enabled: true }]
  await click(button(row(), /确认恢复/))
  assert.deepEqual(f.posts().at(-1), { provider: 'echo', model: 'removed', enabled: true, intervalSeconds: DEFAULT_INTERVAL_SECONDS, reasoningEffort: 'off' })
})

test('巡检管理：按站和状态看计费量，确认跨折叠组的筛选结果，排除停用项，保留移除路由日志', async t => {
  const other = { ...enabled, provider: 'other', intervalSeconds: 2 * 60, error: '出错' }
  const removed = { ...enabled, model: 'removed', intervalSeconds: 4 * 60, error: '模型路由不可用' }
  const f = await mount(t, [other, enabled, removed, { ...enabled, model: 'old', enabled: false }])
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  assert.match(f.dialog().textContent, /运行中 3.*异常 2.*2,?520/)
  const actions = f.dialog().querySelector('[aria-label="巡检操作 echo/org/alpha"]')
  assert.ok(actions && button(actions, /^停止巡检$/))
  assert.doesNotMatch(actions.textContent, /巡检中|秒|样本/)
  assert.match(actions.previousElementSibling.textContent, /巡检中.*样本/)
  assert.match(f.dialog().textContent, /当前目录未列出/)
  assert.doesNotMatch(f.dialog().textContent, /开启巡检/)
  assert.equal(f.dialog().querySelector('section[aria-label="other"] button').getAttribute('aria-expanded'), 'false')
  const status = f.dialog().querySelector('select[aria-label="巡检状态"]')
  await change(status, 'error')
  await click(button(f.dialog(), /停止筛选结果/))
  assert.deepEqual(f.posts(), [])
  const confirm = f.dialog().querySelector('[role="alertdialog"]')
  assert.match(confirm.textContent, /echo\/removed/)
  assert.match(confirm.textContent, /other\/org\/alpha/)
  assert.doesNotMatch(confirm.textContent, /echo\/old|echo\/org\/alpha/)
  await click(button(confirm, /取消/))
  assert.deepEqual(f.posts(), [])
  await click(button(f.dialog(), /停止筛选结果/))
  f.monitors = [enabled, { ...removed, enabled: false }, { ...other, enabled: false }]
  await click(button(f.dialog(), /确认停止/))
  assert.deepEqual(f.posts(), [{ stop: [{ provider: 'echo', model: 'removed' }, { provider: 'other', model: 'org/alpha' }] }])
  await change(status, 'stopped')
  assert.match(f.dialog().textContent, /removed/)
  assert.ok(button(f.dialog(), /变更日志（/))
  assert.doesNotMatch(f.dialog().textContent, /开启巡检/)
})

test('批量停用只提交确认时的范围，筛选变动取消确认，部分失败对账后只保留仍启用项', async t => {
  const f = await mount(t, [enabled, { ...enabled, model: 'beta' }])
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /停止筛选结果/))
  const search = f.dialog().querySelector('input[type="search"]')
  await change(search, 'beta')
  assert.equal(button(f.dialog(), /确认停止/), undefined)
  await change(search, '')
  await click(button(f.dialog(), /停止筛选结果/))
  f.respond = call => call.method === 'POST' ? Response.json({ error: '部分失败' }, { status: 503 }) : null
  f.monitors = [enabled, { ...enabled, enabled: false, model: 'beta' }]
  await click(button(f.dialog(), /确认停止/))
  await f.tick(1000)
  assert.match(f.dialog().textContent, /部分失败/)
  assert.match(f.dialog().textContent, /运行中 1/)
  assert.equal(f.calls.length, 3)
})

test('全站变更日志包含已移除、已停用记录，按时间倒序，导出仅包含筛选结果和前后候选', async t => {
  const history = { ...enabled, provider: 'removed', enabled: false, changes: [{ at: stamp, from: second, to: first }] }
  const f = await mount(t, [enabled, history])
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  await click(button(f.dialog(), /^变更日志$/))
  const log = () => f.dialog().querySelector('ol')
  assert.equal(log().children.length, 2)
  assert.match(log().firstChild.textContent, /removed\/org\/alpha/)
  assert.match(log().lastChild.textContent, /echo\/org\/alpha/)
  await change(f.dialog().querySelector('input[type="search"]'), 'removed')
  assert.equal(log().children.length, 1)
  let blob, filename, revoked
  window.URL.createObjectURL = data => { blob = data; return 'blob:export' }
  window.URL.revokeObjectURL = value => { revoked = value }
  window.HTMLAnchorElement.prototype.click = function () { filename = this.download }
  await click(button(f.dialog(), /导出.*JSON/))
  assert.match(filename, /\.json$/)
  assert.deepEqual(JSON.parse(await blob.text()), [{ provider: 'removed', model: 'org/alpha', at: stamp, from: second, to: first }])
  await f.tick(1000)
  assert.equal(revoked, 'blob:export')
  assert.deepEqual(f.posts(), [])
})

test('模型对比允许同渠道不同模型和跨渠道不同名，只复测当前显示的组合', async t => {
  const f = await mount(t)
  f.providers = [{ provider: 'echo', models: [{ id: 'org/alpha' }, { id: 'beta' }] },
    { provider: 'other', models: [{ id: 'gamma' }] }]
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify(score)}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await click(f.row().querySelector('input'))
  await click(f.row('beta').querySelector('input'))
  await click(button(f.dialog(), /对比所选/))
  const cards = () => [...f.dialog().querySelectorAll('article')].map(n => n.getAttribute('aria-label'))
  assert.deepEqual(cards(), ['echo/org/alpha', 'echo/beta'])
  assert.match(f.dialog().querySelector('article').textContent, /org\/alpha/)
  const add = () => f.dialog().querySelector('select[aria-label="添加对比模型"]')
  assert.ok([...add().options].find(o => o.value === 'echo/beta').disabled)
  await change(add(), 'other/gamma')
  await click(f.dialog().querySelector('[aria-label="移除 echo/beta"]'))
  assert.deepEqual(cards(), ['echo/org/alpha', 'other/gamma'])
  await click(button(f.dialog(), /^模型检测$/))
  assert.equal(f.row('beta').querySelector('input').checked, false)
  assert.match(f.dialog().textContent, /已选 2 项/)
  await click(button(f.dialog(), /对比所选/))
  assert.deepEqual(cards(), ['echo/org/alpha', 'other/gamma'])
  assert.deepEqual(f.posts(), [])
  await click(button(f.dialog(), /识别全部.*2 项.*6 个问题/))
  assert.deepEqual(f.calls.filter(c => c.url.endsWith('/identify')).map(c => `${c.body.provider}/${c.body.model}`), cards())
  await click(button(f.dialog(), /清空对比/))
  assert.deepEqual(cards(), [])
  assert.ok(!button(f.dialog(), /复测全部/) || button(f.dialog(), /复测全部/).disabled)
  await change(add(), 'echo/beta')
  await change(add(), 'other/gamma')
  assert.deepEqual(cards(), ['echo/beta', 'other/gamma'])
})

async function compareSameName(f) {
  await click(f.row().querySelector('input'))
  await click(button(f.dialog(), /对比所选|查看对比/))
  assert.equal(f.dialog().querySelectorAll('article').length, 1)
  await change(f.dialog().querySelector('[aria-label="同名快捷对比"]'), target.model)
}

test('对比中手测在途时返回，仍能直接看到已选的跨站模型', async t => {
  const f = await mount(t)
  const pending = Promise.withResolvers()
  f.respond = ({ url }) => url.endsWith('/identify') ? pending.promise : undefined
  await f.open()
  await compareSameName(f)
  await click(button(f.dialog(), /识别全部/))
  await click(button(f.dialog(), /^返回列表$/))
  const selection = f.dialog().querySelector('section[aria-label="other"] tbody input')
  assert.ok(selection?.checked && selection.disabled)
  await act(() => pending.resolve(new Response(null, { status: 409 })))
})

test('最新巡检与本轮手动不同时，卡片不把旧手测当成当前详情，原始回答可用键盘展开', async t => {
  const f = await mount(t)
  const detail = await identifyOnce(f, { ...score, verified: true, finishedAt: stamp })
  await click(f.row().querySelector('input'))
  await click(button(f.dialog(), /对比所选|查看对比/))
  const card = f.dialog().querySelector('article')
  assert.ok(button(card, /查看详情/))
  await click(button(card, /查看详情/))
  await click(button(detail, /返回对比/))
  assert.ok(card.contains(document.activeElement))
  f.monitors = [{ ...enabled, match: first, matchedAt: stamp + 1000 }]
  await f.tick(1000); await f.reset()
  assert.match(card.textContent, /巡检.*Alpha/)
  assert.ok(!button(card, /查看详情/))
  assert.match(detail.textContent, /手动识别.*12:34:56/)
  const step = button(detail, /挑战 #1/)
  assert.equal(step?.getAttribute('aria-expanded'), 'false')
  await click(step)
  assert.equal(step.getAttribute('aria-expanded'), 'true')
})

test('列表改选后只补测当前所选中无结果的模型', async t => {
  const f = await mount(t, [enabled])
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify(score)}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await compareSameName(f)
  await click(button(f.dialog(), /返回列表/))
  const other = f.dialog().querySelector('section[aria-label="other"]')
  assert.ok(other.querySelector('tbody input')?.checked, '返回后直接可见对比中选中的其他供应商')
  await click(other.querySelector('tbody input'))
  await click(f.row('beta').querySelector('input'))
  await click(button(f.dialog(), /补测.*1.*3/))
  assert.deepEqual(f.calls.filter(c => c.url.endsWith('/identify')).map(c => c.body.model), ['beta'])
  await click(button(f.dialog(), /查看对比/))
  assert.deepEqual([...f.dialog().querySelectorAll('article')].map(e => e.getAttribute('aria-label')), ['echo/org/alpha','echo/beta'])
})

test('巡检匹配未读完或读取失败，不把未知当成缺少结果引导付费', async t => {
  const f = await mount(t, [], 'default', false)
  f.history.echo = { 'echo/org/alpha': { key: 'echo/org/alpha', at: stamp, match: first, verdict: 'Alpha', failed: false } }
  const pending = Promise.withResolvers()
  f.respond = () => pending.promise
  await f.reset()
  await f.open()
  await compareSameName(f)
  assert.ok(!button(f.dialog(), /只识别缺少/))
  assert.match(f.dialog().textContent, /正在读取巡检结果/)
  await act(() => pending.resolve(Response.json({ error: '暂时断开' }, { status: 503 })))
  assert.ok(!button(f.dialog(), /只识别缺少/))
  assert.doesNotMatch(f.dialog().textContent, /还没有结果/)
  f.respond = null
  f.monitors = [{ ...enabled, provider: 'other' }]
  await f.tick(1000); await f.reset()
  assert.match(f.dialog().textContent, /最像：Beta/)
  assert.ok(!button(f.dialog(), /只识别缺少/))
  assert.deepEqual(f.posts(), [])
})

test('对比可只检测缺少结果的项，已有匹配不重复计费', async t => {
  const f = await mount(t, [enabled])
  f.respond = ({ url }) => {
    if (url.endsWith('/identify')) return new Response(`event: result\ndata: ${JSON.stringify(score)}\n\n`)
    if (url.endsWith('/history')) return Response.json({ history: {} })
  }
  await f.open()
  await compareSameName(f)
  assert.deepEqual(f.posts(), [])
  await click(button(f.dialog(), /只识别缺少结果的 1 项.*3 个问题/))
  assert.deepEqual(f.calls.filter(c => c.url.endsWith('/identify')).map(c => c.body.provider), ['other'])
  assert.ok(!button(f.dialog(), /只识别缺少/))
  assert.ok(button(f.dialog(), /复测全部.*6 个问题/))
})

test('模型对比保留同名快捷选择，按完整路由隔离，优先较新匹配，缺失指标不冒充零', async t => {
  const f = await mount(t, [
    { ...enabled, matchedAt: stamp - 1000, ttftMs: 200, speed: 21 },
    { ...enabled, provider: 'other', matchedAt: stamp - 3000, ttftMs: 300, speed: 31 },
  ])
  f.history = Object.fromEntries(['echo', 'other'].map(provider => [provider, {
    [`${provider}/org/alpha`]: { key: `${provider}/org/alpha`, at: stamp - 2000, match: first, ttftMs: 0, speed: null, verdict: 'Alpha', failed: false },
  }]))
  await f.open()
  await compareSameName(f)
  const select = f.dialog().querySelector('select[aria-label="同名快捷对比"]')
  assert.equal(select.value, 'org/alpha')
  await click(button(f.dialog(), /清空对比/))
  assert.equal(f.dialog().querySelectorAll('article').length, 0)
  await change(select, 'org/alpha')
  const cards = [...f.dialog().querySelectorAll('article')]
  assert.equal(cards.length, 2)
  assert.match(cards[0].textContent, /echo.*巡检.*12:34:55.*Beta.*86%.*200ms.*21 tok\/s/)
  assert.match(cards[1].textContent, /other.*手动.*12:34:54.*Alpha.*置信度.*—.*0ms.*吞吐.*—/)
  assert.doesNotMatch(cards[1].textContent, /Beta|31 tok/)
  assert.deepEqual(f.posts(), [])
})

test('手动复测失败不覆盖上次有效时间与指标，重开后仍能与较早巡检比较', async t => {
  const f = await mount(t, [{ ...enabled, matchedAt: stamp - 3000 }])
  const key = 'echo/org/alpha'
  f.history.echo = { [key]: { key, failed: false, verdict: 'Alpha', at: stamp - 2000, match: first, ttftMs: 40, speed: 42 } }
  f.respond = ({ url, body }) => {
    if (url.endsWith('/identify')) return Response.json({ error: '冲突' }, { status: 409 })
    if (url.endsWith('/history')) {
      f.history.echo[key] = body.summaries[0]
      return Response.json({ history: f.history })
    }
  }
  await f.open()
  await compareSameName(f)
  await click(button(f.dialog().querySelector('article'), /复测/))
  assert.match(f.dialog().textContent, /冲突/)
  assert.equal(f.history.echo[key].failed, true)
  assert.match(f.dialog().querySelector('article').textContent, /12:34:54.*Alpha.*40ms.*42 tok/)
  await click(button(f.dialog(), /^关闭$/))
  await f.open()
  await compareSameName(f)
  assert.match(f.dialog().querySelector('article').textContent, /12:34:54.*Alpha.*40ms.*42 tok/)
})

test('同一次失败的回写与刷新有另一页更新的匹配时，以新有效时间为准', async t => {
  const f = await mount(t)
  const key = 'echo/org/alpha'
  f.history.echo = { [key]: { key, failed: false, at: stamp - 3000, match: first, verdict: 'Alpha' } }
  f.respond = ({ url, body }) => {
    if (url.endsWith('/identify')) return Response.json({ error: '冲突' }, { status: 409 })
    if (url.endsWith('/history')) {
      f.history.echo[key] = { ...body.summaries[0], match: second, matchedAt: stamp - 2000 }
      return Response.json({ history: f.history })
    }
  }
  await f.open()
  await compareSameName(f)
  await click(button(f.dialog().querySelector('article'), /复测/))
  assert.match(f.dialog().querySelector('article').textContent, /12:34:54.*Beta/)
  f.history.echo[key] = { ...f.history.echo[key], match: first, matchedAt: stamp - 1000 }
  await click(button(f.dialog(), /^模型检测$/))
  await click(button(f.dialog(), /^刷新路由$/))
  await click(button(f.dialog(), /对比所选|查看对比/))
  assert.match(f.dialog().querySelector('article').textContent, /12:34:55.*Alpha/)
})

test('单站及同名多站按需复测：显示挑战数和潜在重试，回显各站 SSE，持久化匹配与指标，部分结果无概率', async t => {
  const f = await mount(t)
  f.verified = []
  await f.tick(1000); await f.reset()
  const writes = []
  f.respond = ({ url, body }) => {
    if (url === `${PATH}/identify`) {
      const partial = body.provider === 'other'
      if (!partial) f.verified = ['echo/org/alpha']
      const result = {
        verified: !partial, finishedAt: stamp,
        key: `${body.provider}/${body.model}`, decision: partial ? 'partial' : 'scored', prediction: partial ? 'a' : 'b',
        predictionName: partial ? 'Alpha' : 'Beta', probability: 0.86, ttftMs: 100, speed: 12.34, samples: [], top: [],
      }
      return new Response(`event: result\ndata: ${JSON.stringify(result)}\n\nevent: done\ndata: {}\n\n`)
    }
    if (url === `${PATH}/history`) {
      const summary = body.summaries[0]
      writes.push(summary)
      f.history[summary.key.split('/')[0]] = { [summary.key]: summary }
      return Response.json({ history: f.history })
    }
  }
  await f.open()
  await compareSameName(f)
  assert.match(f.dialog().textContent, /重试/)
  await click(button(f.dialog().querySelector('article'), /识别.*3 个问题/))
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0], { key: 'echo/org/alpha', failed: false, verdict: 'Beta (86%)', at: stamp, match: second, ttftMs: 100, speed: 12.34 })
  await click(button(f.dialog(), /复测全部.*2 项.*6 个问题/))
  assert.equal(f.dialog().querySelectorAll('[aria-label="模型识别结果"]').length, 2)
  assert.equal(writes.length, 3)
  assert.deepEqual(writes.find(item => item.key === 'other/org/alpha'), {
    key: 'other/org/alpha', failed: false, verdict: 'Alpha', at: stamp, match: first, ttftMs: 100, speed: 12.34,
  })
  await click(button(f.dialog(), /^模型检测$/))
  assert.ok(button(f.row(), /设置巡检/))
  await click(button(f.dialog(), /^关闭$/))
  await f.open()
  await compareSameName(f)
  assert.match(f.dialog().querySelectorAll('article')[1].textContent, /Alpha.*100ms.*12.34 tok\/s/)
})

test('巡检管理外部推送：webhook 不回显原文，可保存/测试/清除；IM 目录勾选与移除即保存', async t => {
  const f = await mount(t, [enabled])
  const path = `${PATH}/notify`
  let config = { webhookConfigured: false, imTargets: [] }
  const catalog = [{ targetId: 'owner', name: '我', kind: 'user' }, { targetId: 'g1', name: '群', kind: 'group' }]
  const flush = async () => {
    for (let index = 0; index < 4; index += 1) await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
  }
  f.respond = ({ url, method, body }) => {
    if (url === path) {
      if (method === 'POST') {
        if ('webhookUrl' in body) config = { ...config, webhookConfigured: body.webhookUrl.length > 0 }
        if ('imTargets' in body) config = { ...config, imTargets: body.imTargets }
      }
      return Response.json({ notify: config, imAvailable: true })
    }
    if (url === `${path}/im-targets?botId=wx_aaa`) return Response.json({ targets: catalog })
    if (url === `${path}/test-webhook`) return Response.json({ ok: true, detail: 'HTTP 204' })
    if (url === `${path}/test-im`) {
      return Response.json({ ok: true, results: config.imTargets.map(item => ({ ...item, ok: true, detail: 'sent' })) })
    }
    return Response.json({ monitors: f.monitors, verified: f.verified, identifying: f.identifying })
  }
  await f.open()
  await click(button(f.dialog(), /^巡检管理$/))
  const details = [...f.dialog().querySelectorAll('details')]
    .find(node => node.querySelector('summary')?.textContent.includes('外部推送'))
  assert.ok(details, '巡检管理提供外部推送设置入口')
  assert.equal(f.calls.filter(call => call.url === path).length, 0, '折叠时不读取通知配置')
  await click(details.querySelector('summary'))
  await f.tick(0)
  await flush()
  assert.equal(details.open, true)
  assert.equal(f.calls.filter(call => call.url === path && call.method === 'GET').length, 1)
  assert.equal(f.calls.filter(call => call.url === path).length, 1, '空闲期不重复读取通知配置')
  assert.match(details.textContent, /webhook 未配置/)
  assert.match(details.textContent, /尚未选择接收对象/)
  assert.ok(button(details, /^测试推送$/).disabled)
  await change(details.querySelector('input[aria-label="webhook 地址"]'), 'https://hook.example/notify')
  await click(button(details, /^保存地址$/))
  assert.deepEqual(f.posts().at(-1), { webhookUrl: 'https://hook.example/notify' })
  assert.match(details.textContent, /webhook 已配置/)
  assert.match(details.textContent, /地址已保存，可以测试推送/)
  assert.doesNotMatch(details.textContent, /hook\.example/, '面板不回显已保存地址')
  await click(button(details, /^测试推送$/))
  assert.deepEqual(f.posts().at(-1), {})
  assert.match(details.textContent, /测试推送已受理（HTTP 204）/)

  const imPanel = () => details.querySelector('[role="group"][aria-label="聊天推送（IM）设置"]')
  await change(imPanel().querySelector('input[aria-label="Bot ID"]'), 'wx_aaa')
  await click(button(imPanel(), /^获取接收对象$/))
  assert.ok(f.calls.some(call => call.url === `${path}/im-targets?botId=wx_aaa` && call.method === 'GET'))
  await flush()
  assert.match(imPanel().textContent, /owner \(我\)/)
  const toggle = [...imPanel().querySelectorAll('label')].find(label => label.textContent.includes('owner'))
  assert.ok(toggle, '目录目标以开关行展示')
  await act(() => { toggle.querySelector('input[type="checkbox"]').click() })
  await flush()
  assert.deepEqual(f.posts().at(-1), { imTargets: [{ botId: 'wx_aaa', targetId: 'owner' }] })
  assert.match(details.textContent, /owner · wx_aaa/)
  await click(button(imPanel(), /^测试聊天推送$/))
  assert.deepEqual(f.posts().at(-1), {})
  assert.match(details.textContent, /聊天测试消息已发送/)

  await click(button(details, /^清除$/))
  assert.deepEqual(f.posts().at(-1), { webhookUrl: '' })
  assert.match(details.textContent, /webhook 未配置/)
  await click(imPanel().querySelector('button[aria-label="移除接收对象 owner"]'))
  await flush()
  assert.deepEqual(f.posts().at(-1), { imTargets: [] })
  assert.match(details.textContent, /尚未选择接收对象/)
})
