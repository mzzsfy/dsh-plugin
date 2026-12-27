// 输入区常驻全局用量摘要只在配置过成本口径时出现:定价与预算都没有时整行不渲染,
// 否则用户会看到一行既无金额也无剩余的空噪音。整源求值取 HudDockLine,
// useState 桩直接注入快照,免去真实订阅。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { CLIENT_SOURCE, CLIENT_BODY, DECLARATION_NAMES } from './client-eval.mjs'
const COMMON_SOURCE = readFileSync(new URL('../../dsh-common-tools/src/client.js', import.meta.url), 'utf8')

const core = new Function(`${CLIENT_BODY}\nreturn { ${DECLARATION_NAMES.join(', ')} }`)()
const t = core.createTranslator(core.MESSAGES_ZH)
const INJECT_HOOK = "      inject: ['slots', 'locale', 'configForms'],"
const textOf = (node) => (typeof node === 'string' ? node : (node?.children ?? []).map(textOf).join(''))

function hudFixture(snapshot, features) {
  let factory
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
    memo: fn => fn, useState: initial => [typeof initial === 'function' ? initial() : initial ?? null, () => {}],
    useRef: () => ({ current: null }),
    useEffect() {}, useMemo: fn => fn(), useCallback: fn => fn(), useId: () => 'tip',
  }
  const window = { __ModuleLoader__: { load: entry => { factory = entry.factory } } }
  const source = CLIENT_SOURCE.replace(INJECT_HOOK, `      __test: { HudDockLine, applyFeatures, statsLineState, hudSparkGeometry, hudDockTooltipOf, setSnapshot: next => { hudSnapshot = next } },
${INJECT_HOOK}`)
  new Function('window', 'localStorage', 'document', 'fetch', source)(window, { getItem: () => null, setItem() {} }, {}, () => Promise.reject())
  const api = factory(name => (name === 'react' ? React : {})).__test
  api.setSnapshot(snapshot ?? null)
  return api
}

function renderDock(snapshot, features = { dock: true, guard: true }, live = null) {
  const { applyFeatures, statsLineState, hudDockTooltipOf } = hudFixture(snapshot, features)
  applyFeatures({ guard: features.guard === true })
  statsLineState.set({ dock: features.dock === true })
  const reader = live ? { read: () => live.counts } : null
  return hudDockTooltipOf(snapshot?.summary ?? null, snapshot?.budget?.status ?? null, t, features.guard, reader)
}

test('费用趋势在未定价小时断开，在免费小时连续', () => {
  const { hudSparkGeometry } = hudFixture()
  const draw = (costs) => hudSparkGeometry(costs.map(cost => ({ cost })))
  assert.equal(draw([3, null, 2]).line.match(/M/g).length, 2)
  assert.equal(draw([3, null, 2]).area.match(/Z/g).length, 2)
  assert.equal(draw([3, 0, 2]).line.match(/M/g).length, 1)
})

const summaryWith = (currency) => ({ currency, today: { cost: 0, tokens: 0, requests: 0 }, cycle: { cost: 0, tokens: 0, requests: 0 }, ratePerHour: 0, spark: [] })
const budgetWith = (limit, enabled = true, spent = 0) => ({
  status: {
    enabled,
    action: 'none',
    currency: limit > 0 ? '¥' : null,
    budgets: limit > 0 ? [{ scope: 'daily', limit, spent, remaining: Math.max(0, limit - spent), ratio: spent / limit, state: 'ok', action: 'none' }] : [],
    eta: null,
  },
})

test('COST-12b 输入区状态点按实际读数区分超限和预警，关闭或无读数不冒充正常', () => {
  const { HudDockLine, applyFeatures, setSnapshot } = hudFixture()
  const toneOf = (state, guard = true) => {
    const budget = budgetWith(state ? 50 : 0)
    if (state) budget.status.budgets[0].state = state
    budget.status.action = state === 'exceeded' || state === 'warn' ? 'warn' : 'none'
    setSnapshot({ summary: summaryWith('¥'), budget })
    applyFeatures({ guard })
    const tree = HudDockLine({ t })
    assert.match(textOf(tree), /今日/)
    return JSON.stringify(tree).match(/ud-hud-dock-dot--(\w+)/)?.[1]
  }
  assert.equal(toneOf('exceeded'), 'danger')
  assert.equal(toneOf('warn'), 'warn')
  assert.equal(toneOf('ok'), 'ok')
  assert.equal(toneOf(null), undefined)
  assert.equal(toneOf('exceeded', false), undefined)
})

test('既无定价也无预算时乘积为 null,整行不渲染', () => {
  const { HudDockLine, applyFeatures } = hudFixture({ summary: summaryWith(null), budget: budgetWith(0) }, { dock: true, guard: true })
  applyFeatures({ guard: true })
  assert.equal(HudDockLine({ t, hook: () => ({ counts: null }) }), null)
})

test('快照未就绪时同样不渲染,避免先占位再消失', () => {
  assert.equal(renderDock(null), null)
  assert.equal(renderDock({ summary: null, budget: null }), null)
})

test('只有预算时给出纯数字的已用/限额', () => {
  const node = renderDock({ summary: summaryWith(null), budget: budgetWith(50) }, { dock: true, guard: true })
  assert.match(node.sections.find(row => row.key === 'budget').rows.find(row => row.key === 'limit').value, /0 \/ 50/)
})

test('只有定价时只报今日花费,速率进 tooltip 不占主文本', () => {
  const node = renderDock({ summary: summaryWith('¥'), budget: null }, { dock: true, guard: true })
  const cost = node.sections.find(row => row.key === 'cost').rows
  assert.match(cost.find(row => row.key === 'today').value, /¥0/)
  assert.match(cost.find(row => row.key === 'rate').value, /\/h/)
  assert.equal(node.sections.some(row => row.key === 'budget'), false)
})

test('用量摘要：当前并发在近期速率下方，有预算但无定价也能显示，不挤占常驻读数', () => {
  for (const currency of ['¥', null]) {
    assert.equal(typeof currency === 'string' || currency === null, true)
    const dock = renderDock({ summary: summaryWith(currency), budget: budgetWith(50) }, { dock: true, guard: true })
    const rows = dock.sections[0].rows
    assert.equal(rows.at(-1).key, 'concurrency')
    if (currency) assert.equal(rows.at(-2).key, 'rate')
    const counted = renderDock({ summary: summaryWith(currency), budget: budgetWith(50) }, { dock: true, guard: true }, { counts: { current: 1, rpm: 1 } })
    const value = counted.sections[0].rows.at(-1).value
    assert.equal(value.type(value.props), '1 req · 1 RPM')
  }
})

test('用量摘要：同一行显示当前并发与 RPM，空闲与加载占位区分，中英文一致', () => {
  for (const [dict, expectedLabel, count, expected] of [
    [core.MESSAGES_ZH, '当前请求并发', { current: 11, rpm: 180 }, '11 req · 180 RPM'],
    [core.MESSAGES_ZH, '当前请求并发', { current: 0, rpm: 0 }, '0 req · 0 RPM'], [core.MESSAGES_ZH, '当前请求并发', null, '—'],
    [core.MESSAGES_EN, 'Current request concurrency', { current: 0, rpm: 13 }, '0 req · 13 RPM'],
  ]) {
    const snapshot = { summary: { ...summaryWith('¥'), today: { cost: 1, tokens: 10 }, cycle: { cost: 1, tokens: 10 } }, budget: budgetWith(30) }
    const row = renderDock(snapshot, { dock: true }, { counts: count }).sections[0].rows.at(-1)
    assert.equal(dict.hudTipConcurrency, expectedLabel)
    assert.equal(row.value.type(row.value.props), expected)
  }
})

async function newLiveFixture({ initial = null, summaryReads = 0, maxSummaryReads = 0 } = {}) {
  let factory, cleanup = [], bus = null, reads = 0, refreshers = 0
  const origin = Date.now()
  const restoreDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const restoreWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const readsLog = []
  const { JSDOM } = await import("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" })
  const { window: browser } = dom.window
  const document = browser.document
  globalThis.window = browser
  globalThis.document = document
  const { createRequire } = await import('node:module')
  const load = createRequire(import.meta.url)
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const React = load('react')
  const { createPortal } = load('react-dom')
  const { createRoot } = load('react-dom/client')
  const ReactDom = load('react-dom')
  const host = document.createElement("div")
  document.body.appendChild(host)
  const act = React.act
  assert.equal(typeof act, 'function')
  let commonFactory
  const busWindow = { __ModuleLoader__: { load: entry => { commonFactory = entry.factory } } }
  new Function('window', 'WebSocket', 'document', 'console', COMMON_SOURCE)(busWindow, browser.WebSocket, {}, { warn() {} })
  const common = commonFactory(name => name === 'react' ? React : {})
  const tools = {
    subscribe(fn, options) {
      refreshers++
      const entry = { fn, reset: options.onReset, active: true }
      bus = entry
      const enter = () => { if (entry.active) options.onReset() }
      enter()
      return () => {
        if (!entry.active) return
        entry.active = false
        if (bus === entry) bus = null
      }
    },
    createSnapshotRefresh: common.createSnapshotRefresh,
    setupCommonTools() {
      return { subscribe: (fn, options) => tools.subscribe(fn, options) }
    },
  }
  assert.equal(typeof tools.subscribe, "function")
  const fetch = async (url, { signal } = {}) => {
    const path = url.split(/[?#]/)[0].split("/").at(-1)
    readsLog.push(path)
    if (path === 'features') return { ok: true, json: async () => ({ ok: true, value: { features: { guard: true } } }) }
    if (path === "concurrency") reads++
    if (path === "summary") {
      if (summaryReads > 0) await new Promise(resolve => setTimeout(resolve, 100))
      summaryReads++
      return { ok: true, json: async () => ({ ok: true, value: { ...summaryWith(initial ? "¥" : null), today: { cost: 1, tokens: 10 }, cycle: { cost: 1, tokens: 10 } } }) }
    }
    if (path === "budget") return { ok: true, json: async () => ({ ok: true, value: null }) }
    return { ok: true, json: async () => ({ ok: true, value: { current: reads, rpm: reads * 2 } }) }
  }
  const interval = browser.setInterval
  const timers = browser.setInterval(() => {}, 60_000)
  browser.setInterval = () => 0
  browser.__ModuleLoader__ = { load: entry => { factory = entry.factory } }
  new Function('window', CLIENT_SOURCE)(browser)
  assert.equal(typeof factory, 'function')
  const declarative = CLIENT_SOURCE.replace("  function factory(require) {", "  function factory(require) { const __test = { get HudSummarySection() { return HudSummarySection }, get HudDockLine() { return HudDockLine }, get defaultT() { return defaultT }, applyFeatures: next => applyFeatures(next), hudDockTooltipOf: (...args) => hudDockTooltipOf(...args), get HintText() { return HintText }, get ConcurrencyValue() { return ConcurrencyValue } };").replace(/  return \{\n      inject: \[\x27slots\x27, \x27locale\x27, \x27configForms\x27\],/, "  return {\n      __test,\n      inject: [\x27slots\x27, \x27locale\x27, \x27configForms\x27],")
  browser.requestAnimationFrame = cb => setTimeout(cb, 0)
  browser.cancelAnimationFrame = id => clearTimeout(id)
  const globals = { window: browser, localStorage: browser.localStorage, HTMLElement: browser.HTMLElement, MouseEvent: browser.MouseEvent, ResizeObserver: class { observe() {} disconnect() {} }, getComputedStyle: browser.getComputedStyle, requestAnimationFrame: browser.requestAnimationFrame, cancelAnimationFrame: browser.cancelAnimationFrame, cancelIdleCallback() {}, requestIdleCallback: cb => setTimeout(() => cb({ timeRemaining: () => 10 }), 0), reportError: browser.reportError }
  globals.Node = browser.Node
  globals.SVGElement = browser.SVGElement
  globals.Text = browser.Text
  globals.HTMLSpanElement = browser.HTMLSpanElement
  const names = Object.keys(globals), values = Object.values(globals)
  const prev = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  Object.assign(globalThis, globals)
  globalThis.fetch = fetch
  const fetchEntry = (...args) => globalThis.fetch(...args)
  new Function("fetch", declarative)(fetchEntry)
  const inFactory = factory
  const mod = inFactory(name => name === "react" ? React : name === "react-dom" ? ReactDom : name.endsWith("/client") ? tools : {})
  assert.equal(typeof mod.__test.applyFeatures, "function")
  const dispose = mod.apply({ effect: fn => () => { const off = fn(); if (typeof off === "function") cleanup.push(off) }, slots: { inject() {} }, locale: { register() {}, bind: () => t }, configForms: { get: () => null } })
  mod.__test.applyFeatures({ guard: true, ...(initial ? {} : {}) })
  const summary = React.createElement(mod.__test.HudSummarySection, { t: mod.__test.defaultT })
  const hud = React.createElement(mod.__test.HudDockLine, { t: mod.__test.defaultT })
  const root = createRoot(host)
  let rootValue = React.createElement('main', null, summary, hud)
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const value = { mod, document, browser, readsLog, act, React, root, hud, get clock() { return Date.now() - origin }, get html() { return host.innerHTML }, get reads() { return reads }, get refreshers() { return refreshers }, get bus() { return bus }, get maxSummaryReads() { return Math.max(maxSummaryReads, summaryReads) }, get tip() {
    return [...document.querySelectorAll('.ud-tip')].map(el => el.textContent).join(' ')
  }, get tools() { return tools },
    async enter() { const target = host.querySelector(".ud-hud-dock"); assert.ok(target, host.innerHTML); await act(async () => { target.dispatchEvent(new browser.MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })); await new Promise(resolve => setImmediate(resolve)) }) },
    async leave() { await act(async () => { const y=host.querySelector('.ud-hud-dock').getBoundingClientRect(); host.querySelector('.ud-hud-dock').dispatchEvent(new browser.MouseEvent('mouseout', {bubbles:true,clientX:y.left,clientY:y.top,relatedTarget:document.body})); await new Promise(resolve => setImmediate(resolve)) }) },
    async close() { if (host.isConnected) { await act(async () => root?.unmount()); host.remove() } },
    async mountDock() { await act(async () => { root.render(rootValue) }); rootValue = React.createElement('main', null, summary, hud); await act(async () => { for (let i = 0; i < 40 && !host.querySelector('.ud-hud-dock'); i++) await new Promise(resolve => setTimeout(resolve, 10)) }) },
    async waitReads(count) { for (let i = 0; i < 40 && reads < count; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) }) },
    async waitForTip(pattern) { await act(async () => { for (let i = 0; i < 75 && !pattern.test(value.tip); i++) await new Promise(resolve => setTimeout(resolve, 20)) }) },
    get fetch() { return globalThis.fetch }, set fetch(next) { globalThis.fetch = next },
    dispose() { try { cleanup.forEach(f => f()) } finally { clearInterval(timers); browser.setInterval = interval; if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch); else delete globalThis.fetch; for (const [name, d] of prev) { if (d) Object.defineProperty(globalThis, name, d); else delete globalThis[name] } globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct; dom.window.close() } },
  }
  return value
}
test('只有未定价用量时读数和悬停保留 token，不把未知金额显示成免费', () => {
  const unknown = { cost: null, tokens: 125, requests: 1 }
  const node = renderDock({ summary: { ...summaryWith('¥'), today: unknown, cycle: unknown }, budget: budgetWith(0) })
  const row = node.sections[0].rows.find(row => row.key === 'today')
  assert.equal(row.value, '125 · —')
})

test('首次悬停立即请求，共享缓存供后续进出使用', async () => {
  const h = await newLiveFixture({ initial: true })
  try {
    await h.mountDock()
    await h.enter()
    assert.equal(h.reads, 1, `在途窗口内保持唯一一次并发请求（已过 ${h.clock}ms）`)
    await h.waitForTip(/当前请求并发/)
    assert.match(h.tip, /1 req · 2 RPM/)
    await h.leave()
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    assert.doesNotMatch(h.tip, /1 req · 2 RPM/)
    await h.enter()
    await h.waitForTip(/1 req · 2 RPM/)
    assert.equal(h.reads, 1)
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
    assert.match(h.tip, /1 req · 2 RPM/)
    assert.equal(h.reads, 1)
  } finally { await h.close(); h.dispose() }
})

test('首个读数完成后，同一次悬停更新摘要正文而不要求离开再进', async () => {
  const h = await newLiveFixture({ initial: true })
  Object.defineProperty(h.browser.document, 'visibilityState', { configurable: true, value: 'visible' })
  let release
  const pending = new Promise(resolve => { release = resolve })
  try {
    await h.mountDock()
    const original = globalThis.fetch
    const delayFirst = async (url, options) => {
      const response = await original(url, options)
      if (!String(url).endsWith('/concurrency')) return response
      if (h.reads === 1) await pending
      return response
    }
    h.fetch = delayFirst
    await h.enter()
    assert.doesNotMatch(h.html, /1 req · 2 RPM/)
    await h.act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.match(h.tip, /1 req · 2 RPM/)
    assert.equal(h.reads, 1)
  } finally { await h.close(); h.dispose() }
})

test('慢首读不会阻断指示器，取消后重开复用尚在途的请求', async () => {
  const h = await newLiveFixture({ initial: true })
  let release
  const pending = new Promise(resolve => { release = resolve })
  try {
    await h.mountDock()
    const original = globalThis.fetch
    const delayFirst = async (url, options) => {
      const response = await original(url, options)
      if (!String(url).endsWith('/concurrency')) return response
      if (h.reads === 1) await pending
      return response
    }
    h.fetch = delayFirst
    await h.enter()
    assert.equal(h.reads, 1)
    assert.equal(globalThis.fetch, delayFirst)
    await h.waitForTip(/当前请求并发/)
    assert.doesNotMatch(h.tip, /1 req/)
    await h.leave()
    await h.enter()
    await h.waitForTip(/当前请求并发/)
    assert.doesNotMatch(h.tip, /1 req/)
    assert.equal(h.reads, 1)
    await h.act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 1)) })
    await h.waitForTip(/1 req · 2 RPM/)
    assert.equal(h.reads, 1)
  } finally { await h.close(); h.dispose() }
})

test('插件卸载后的有效响应不刷新已移除的 HUD', async () => {
  const h = await newLiveFixture({ initial: true })
  let release
  const gate = new Promise(resolve => { release = resolve })
  try {
    await h.mountDock()
    const original = globalThis.fetch
    h.fetch = async (url, options) => {
      if (!String(url).endsWith('/concurrency')) return original(url, options)
      const response = await original(url, options)
      await gate
      return response
    }
    await h.enter()
    assert.equal(h.reads, 1)
    await h.leave()
    await h.close()
    h.dispose()
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(h.html.includes('req ·'), false)
    assert.equal(h.reads, 1)
    assert.equal(h.readsLog.filter(path => path === 'concurrency').length, 1)
  } finally { release(); await h.close(); h.dispose() }
})

test('真实悬停移动到浮窗后保持刷新，离开浮窗才停止', async () => {
  const h = await newLiveFixture({ initial: true })
  try {
    await h.mountDock()
    await h.enter()
    const tip = h.document.querySelector('.ud-tip-body')
    assert.ok(tip, '真实浮窗已出现')
    const dock = h.document.querySelector('.ud-hud-dock')
    await h.act(async () => {
      dock.dispatchEvent(new h.browser.MouseEvent('mouseout', { bubbles: true, relatedTarget: tip }))
      tip.dispatchEvent(new h.browser.MouseEvent('mouseover', { bubbles: true, relatedTarget: dock }))
    })
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
    assert.equal(h.reads, 2, '指针在浮窗内跨过刷新窗口仍持续取快照')
    await h.act(async () => {
      tip.dispatchEvent(new h.browser.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.document.body }))
      h.browser.document.body.dispatchEvent(new h.browser.MouseEvent('mouseover', { bubbles: true, relatedTarget: tip }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 1150)) })
    assert.equal(h.reads, 2, '完全离开浮窗后停止轮询')
  } finally { await h.close(); h.dispose() }
})

test('真实点击后读数：窗口适配后按窗口刷新，鼠标移开停止读取', async () => {
  const h = await newLiveFixture({ initial: true, summaryReads: 10 })
  try {
    await h.act(async () => { h.root.render(h.React.createElement('main', null, h.hud)) })
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
    await h.enter()
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    const dock = h.document.querySelector('.ud-hud-dock-button')
    assert.equal(h.reads, 1, '一次进入只触发一次 GET')
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
    assert.equal(h.reads, 2, '持续悬停只在下个刷新窗口读取新值')
    await h.act(async () => { dock.dispatchEvent(new h.browser.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.document.body })); await new Promise(resolve => setTimeout(resolve, 0)) })
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
    assert.equal(h.reads, 2, '离开后的悬停回调不再读取')
  } finally { await h.close(); h.dispose() }
})

test('Given 输入区常驻全局用量摘要已启用但摘要未读过 When 普通输入区挂载 Then 主动取得摘要以显示读数', async () => {
  const h = await newLiveFixture({ initial: true })
  try {
    await h.act(async () => { h.root.render(h.React.createElement('main', null, h.hud)) })
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
    assert.ok(h.html.includes('¥1'))
    assert.equal(h.readsLog.filter(path => path === 'summary').length, 1)
    assert.equal(h.reads, 0)
    assert.equal(h.document.querySelector('.ud-hud'), null, '只挂输入区，不挂设置页摘要正文')
  } finally { await h.close(); h.dispose() }
})

test('Given 摘要晚于 HUD 悬停 When 读完摘要并重开 Then 重组后按窗口请求', async () => {
  const h = await newLiveFixture({ initial: true })
  let release
  const gate = new Promise(resolve => { release = resolve })
  try {
    await h.mountDock()
    await h.enter()
    assert.equal(h.reads, 1)
    await h.waitForTip(/1 req · 2 RPM/)
    assert.ok(h.readsLog.includes('summary'))
    await h.act(async () => { for (let i = 0; i < 25 && !h.html.includes('¥1'); i++) await new Promise(resolve => setTimeout(resolve, 20)) })
    assert.ok(h.html.includes('¥1'), '摘要成功后应更新输入区标记')
    await h.leave()
    const original = globalThis.fetch
    h.fetch = async (url, options) => {
      if (!String(url).endsWith('/concurrency')) return original(url, options)
      await gate
      return await original(url, options)
    }
    for (let i = 0; i < 20; i++) {
      await h.enter(); await h.leave()
      assert.equal(h.reads, 1)
    }
    assert.equal(h.reads, 1, '摘要返回导致渲染同轮刷新仍复用窗口，不增发 GET')
    assert.equal(h.maxSummaryReads, 1, '摘要与读数都已获取，后续重开不补发请求')
    await h.act(async () => {
      release()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.equal(h.readsLog.at(-1), 'concurrency')
    await h.enter()
    await h.waitForTip(/1 req · 2 RPM/)
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    assert.equal(h.reads, 1)
  } finally { release(); await h.close(); h.dispose() }
})

test('护栏关闭时不显示额度,只报花费', () => {
  // 额度只在护栏启用时才是约束,关闭后显示「已用 / 总额度」会让人以为还在被限制
  const node = renderDock({ summary: summaryWith('¥'), budget: budgetWith(50, false) }, { dock: true, guard: false })
  const cost = node.sections.find(row => row.key === 'cost').rows
  const label = cost.find(row => row.key === 'today').value
  assert.match(label, /¥0/)
  assert.doesNotMatch(label, /\//)
})

test('护栏关闭且无额度时只剩今日花费', () => {
  const node = renderDock({ summary: summaryWith('¥'), budget: budgetWith(0, false) }, { dock: true, guard: false })
  const cost = node.sections.find(row => row.key === 'cost').rows
  const label = cost.find(row => row.key === 'today').value
  assert.match(label, /¥0/)
  assert.doesNotMatch(label, /\//)
})

test('定价与预算齐备时给出已用 / 总额度两个数,不做剩余换算', () => {
  const node = renderDock({ summary: summaryWith('¥'), budget: budgetWith(50) }, { dock: true, guard: true })
  const limit = node.sections.find(row => row.key === 'budget').rows.find(row => row.key === 'limit')
  const label = limit.value
  assert.match(label, /¥0 \/ ¥50/)
  assert.doesNotMatch(label, /剩余/)
  assert.doesNotMatch(label, /·/)
})

test('金额去掉尾随零:有小数保留,整数不补 .00', () => {
  for (const [amount, expected] of [[0.35, /¥0\.35 \/ ¥50/], [12.5, /¥12\.5 \/ ¥12\.5/]]) {
    const budget = budgetWith(amount === 12.5 ? 12.5 : 50, true, amount)
    const node = renderDock({ summary: summaryWith('¥'), budget }, { dock: true, guard: true })
    const row = node.sections.find(row => row.key === 'budget').rows.find(row => row.key === 'limit')
  assert.match(row.value, expected)
  }
})

test('开关关闭时整行不渲染', () => {
  const { HudDockLine, applyFeatures, statsLineState } = hudFixture({ summary: summaryWith('¥'), budget: budgetWith(50) }, { dock: false, guard: true })
  applyFeatures({ guard: true })
  statsLineState.set({ dock: false })
  assert.equal(HudDockLine({ t, hook: () => ({ counts: null }) }), null)
})

test('读数注册在输入区工具行,不再挂输入框上方', () => {
  assert.ok(CLIENT_SOURCE.includes("ctx.slots.inject('conversation.input.right'"))
  assert.ok(!CLIENT_SOURCE.includes("ctx.slots.inject('conversation.input.dock'"))
})

test('只配周期限额时标签跟档位走,不把周期数据写成今日', () => {
  const monthly = {
    status: {
      enabled: true, action: 'none', currency: '¥', eta: null,
      budgets: [{ scope: 'monthly', limit: 800, spent: 540, remaining: 260, ratio: 0.675, state: 'ok', action: 'none' }],
    },
  }
  const node = renderDock({ summary: summaryWith('¥'), budget: monthly }, { dock: true, guard: true })
  const section = node.sections.find(row => row.key === 'budget')
  const label = textOf(section.rows.find(row => row.key === 'limit').value)
  assert.match(label, /¥540 \/ ¥800/)
  assert.match(section.label, /本周期/)
})

test('读数不可点击:渲染为 span 且不带 onClick', () => {
  assert.match(CLIENT_SOURCE, /return h\('span', \{ onMouseEnter: live\.enter, onMouseLeave: live\.stop, onFocus: live\.enter, onBlur: live\.stop \},/)
})

test('额度行的 tooltip 说口径,不复述正文数字', () => {
  // 按函数边界取整段,固定窗口会截掉尾部
  const start = CLIENT_SOURCE.indexOf('function hudBudgetRow')
  const end = CLIENT_SOURCE.indexOf('function HudSummaryBody')
  assert.ok(start > 0 && end > start)
  const row = CLIENT_SOURCE.slice(start, end)
  assert.match(row, /hudTipLimitScope/)
  // tooltip 的 text 实参不能直接复用正文那串表达式,否则提示零信息量
  assert.doesNotMatch(row, /text: valueText/)
})

test('无币种时剩余值不挂 tooltip', () => {
  const row = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('function hudBudgetRow'), CLIENT_SOURCE.indexOf('function HudSummaryBody'))
  assert.ok(row.includes('currency === null'), '应有 currency === null 分支')
  // 只取到 span 那一行行尾,别把 else 分支的 HintText 也算进来
  const start = row.indexOf('currency === null')
  const branch = row.slice(start, row.indexOf('\n', row.indexOf("h('span'", start)))
  assert.match(branch, /h\('span'/, '无币种分支要用纯 span')
  assert.doesNotMatch(branch, /HintText/, '无币种分支不能挂 HintText')
})

test('HUD 的定时器都判页面可见性', () => {
  const hud = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('function hudRefresh'))
  // 读数、折叠行、展开正文各一处:少一处就会在后台空转
  assert.equal([...hud.matchAll(/visibilityState !== 'hidden'/g)].length, 2)
})

test('护栏关闭时 tooltip 不含额度段', () => {
  const node = renderDock({ summary: summaryWith('¥'), budget: budgetWith(50, false) }, { dock: true, guard: false })
  const sections = node.sections
  assert.ok(!sections.some((section) => section.key === 'budget'), '关闭护栏后提示里不该出现额度段')
  const cost = sections.find((section) => section.key === 'cost')
  assert.ok(!cost.rows.some((row) => row.key === 'month'), '关闭护栏后提示里不该出现本周期行')
})

test('tooltip 的费用行先给 tokens 再给金额', () => {
  const snapshot = {
    summary: { currency: '¥', today: { cost: 24.28, tokens: 425_000_000 }, cycle: { from: '2026-10-16', to: '2026-11-15', cost: 711.48, tokens: 20_824_000_000 }, ratePerHour: 5.74, tokensPerHour: 586_000_000, spark: [] },
    budget: budgetWith(0),
  }
  const node = renderDock(snapshot)
  const cost = node?.sections?.find((section) => section.key === 'cost')
  assert.ok(cost, '缺少费用段')
  const today = cost.rows.find((row) => row.key === 'today')
  assert.match(today.value, /^425\.00M · ¥24\.28$/)
  const month = cost.rows.find((row) => row.key === 'month')
  assert.match(month.value, /^20\.82B · ¥711\.48$/)
  // 速率行同样要给用量,只有金额看不出量级
  const rate = cost.rows.find((row) => row.key === 'rate')
  assert.match(rate.value, /^586\.00M\/h · ¥5\.74\/h$/)
})
