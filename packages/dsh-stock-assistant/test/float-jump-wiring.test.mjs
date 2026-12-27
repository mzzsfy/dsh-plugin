import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { snapshotFixture } from './client-snapshot-fixture.mjs'

// 悬浮盯盘暴涨暴跌通知的接线:
//   Given 开关默认关
//   When 行情里出现一次 5% 的急拉
//   Then 一条通知都不发(默认不打扰)
//   Given 打开开关后行情平稳
//   When 连续多次取回报价
//   Then 一拍都不通知
//   Given 打开开关后某只票在两分钟内拉 5%
//   When 报价一拍拍喂进去
//   Then 只通知一次, 标题带"暴涨", 正文给出幅度与区间
//   Given 收市状态下的报价出现大幅跳空
//   Then 不通知(缺口不是异动)
const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const alpha = { id: 'XSHG:equity:1810', code: '1810', exchange: 'XSHG', officialName: '小米集团', alias: '', priceScale: 2 }
const beta = { id: 'XSHG:equity:600519', code: '600519', exchange: 'XSHG', officialName: '贵州茅台', alias: '', priceScale: 2 }
const btc = { id: 'BINANCE:crypto:BTCUSDT', code: 'BTCUSDT', exchange: 'BINANCE', officialName: 'BTC/USDT', alias: '', priceScale: 2 }
const T0 = Date.parse('2026-12-14T02:00:00Z')
const quote = (last, extra = {}) => ({ last: String(last), previousClose: 10, timestampKind: 'trade', sessionState: 'trading', quoteAt: new Date(T0).toISOString(), receivedAt: T0, ...extra })

function mount({ jumpOn = false, mark, ids, picked: chosen, refreshResponse, priceOf = () => 10, sessionState = 'trading', jumpSensitivity = 0, sample = () => ({}) } = {}) {
  const picked = chosen ?? [mark ? { ...alpha, marks: [mark] } : alpha, beta]
  // 快照节拍必须立即执行: 默认夹具用微任务合并连发, 这里每个节拍只触发一次刷新, 合并会把"这一拍"吞掉
  const tools = { ...snapshotFixture(), createSnapshotRefresh(read) { return { refresh() { read() }, dispose() {} } } }
  let plugin, now = T0
  const effects = [], refs = [], states = [], intervals = [], prefs = new Map(), notifications = [], requests = []
  let refIndex = 0, stateIndex = 0
  class Clock extends Date { static now() { return now } }
  const window = new EventTarget()
  window.__dshNotify = { version: 1, notify: input => { notifications.push(input); return { delivered: ['toast'] } } }
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  // 装载器按调用约定取模块: 判定器用真实实现, react 换成能按渲染期记录的桩
  const fakeReact = {
    ...React,
    useEffect: fn => effects.push(fn),
    useRef: current => { const index = refIndex++; return refs[index] ??= { current } },
    useState: given => {
      const index = stateIndex++
      if (!(index in states)) states[index] = typeof given === 'function' ? given() : given
      return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useSyncExternalStore: (_, read) => read(),
    // 回调本身没有 this 语义: 直接返回原函数, 让它就在渲染期被读成字段
    useCallback: fn => fn,
  }
  window.__ModuleLoader__ = { load: entry => { plugin = entry.factory(name => name === 'react' ? fakeReact : {}) } }
  // 偏好按 key 存 JSON: 悬浮窗自己那一份额外带上展开与刷新档位
  if (jumpOn) prefs.set('ssb-float-jump', { on: true })
  if (mark) prefs.set('ssb-float-alert', { on: true })
  const localStorage = {
    getItem: key => key === 'ssb-floating' ? JSON.stringify({ open: true, live: true, mode: 'list', ids: ids ?? picked.map(s => s.id) }) : prefs.has(key) ? JSON.stringify(prefs.get(key)) : null,
    setItem: (key, value) => prefs.set(key, JSON.parse(value)),
  }
  let beat = 0

  const fetch = async url => {
    requests.push(url)
    if (url.endsWith('/refresh')) {
      if (refreshResponse) return refreshResponse(beat, now)
      const last = priceOf(beat, picked)
      const { health = 'ok', ...fields } = sample(beat, now)
      const data = { serverEpoch: 'test', routingRevision: 1, quotes: Object.fromEntries(picked.map(s => [s.id, {
        health, quote: quote(last[s.id], { sessionState, receivedAt: now, quoteAt: new Date(now).toISOString(), ...fields }),
      }])) }
      return { ok: true, json: async () => ({ ok: true, data }) }
    }
    const control = { revision: 1, watchlist: { order: picked.map(s => s.id), items: Object.fromEntries(picked.map(s => [s.id, s])) }, preferences: { floatRefreshSeconds: 3, jumpSensitivity, colorMode: 'red-up' }, routes: [] }
    return { ok: true, json: async () => ({ ok: true, data: { serverEpoch: 'test', snapshotSeq: 1, routingRevision: 1, control, quotes: Object.fromEntries(picked.map(s => [s.id, { health: 'ok', quote: quote(10) }])) } }) }
  }
  const setInterval = (fn, delay) => { intervals.push({ fn, delay }); return fn }
  vm.runInNewContext(source, { window, document, localStorage, console, fetch, AbortController, URLSearchParams, Date: Clock, Event, setTimeout, clearTimeout, setInterval, clearInterval: fn => { const at = intervals.findIndex(item => item.fn === fn); if (at >= 0) intervals.splice(at, 1) }, crypto: globalThis.crypto })
  const runtime = plugin.__testing.createPageRuntime({
    layout: { panelInfo: { getSnapshot: () => ({}), subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0 } },
    bus: { subscribe: () => () => {}, publish() {} },
    tools, document, fetch,
  })
  runtime.applySnapshot({ serverEpoch: 'test', snapshotSeq: 1, routingRevision: 1, control: { revision: 1, watchlist: { order: picked.map(s => s.id), items: Object.fromEntries(picked.map(s => [s.id, s])) }, preferences: { floatRefreshSeconds: 3, jumpSensitivity } }, quotes: {} })
  const render = () => {
    refIndex = 0; stateIndex = 0
    const tree = plugin.__testing.FloatingTicker({ runtime })
    renderedTree = tree
  }
  let renderedTree = null
  render()
  let cleanups = effects.splice(0).map(run => run())
  tools.ready()
  const page = {
    notifications, intervals, requests, prefs, tools,
    setPanel(entry, price) {
      const { data } = runtime.getSnapshot()
      const { control } = data, { watchlist } = control
      const changed = { ...alpha, marks: [{ id: 'sell', kind: 'target', price }] }
      runtime.applySnapshot({ ...data, snapshotSeq: data.snapshotSeq + 1, quotes: { [alpha.id]: entry }, control: {
        ...control, revision: control.revision + 1, watchlist: { ...watchlist, items: { ...watchlist.items, [alpha.id]: changed } },
      } })
      page.rerun()
    },
    setLevel(level) {
      const { data } = runtime.getSnapshot()
      jumpSensitivity = level
      runtime.applySnapshot({ ...data, snapshotSeq: data.snapshotSeq + 1, control: {
        ...data.control, revision: data.control.revision + 1, preferences: { ...data.control.preferences, jumpSensitivity },
      } })
      page.rerun()
    },
    // 底栏开关的真实点击回调: 从本轮渲染树里取 FloatFoot 的 onJump, 不绕开组件接线
    clickJump() {
      const children = renderedTree?.props?.children
      const list = Array.isArray(children) ? children.flat(Infinity) : [children]
      const foot = list.find(child => child?.type?.name === 'FloatFoot')
      foot?.props?.onJump?.()
    },
    // 开关按钮元素: 调一次 FloatFoot 拿到它真正渲染出的按钮, 断言 aria 与图标形态
    jumpButton() {
      const children = renderedTree?.props?.children
      const list = Array.isArray(children) ? children.flat(Infinity) : [children]
      const foot = list.find(child => child?.type?.name === 'FloatFoot')
      const tree = foot.type(foot.props)
      const kids = Array.isArray(tree.props.children) ? tree.props.children.flat(Infinity) : [tree.props.children]
      return kids.find(child => child?.type === 'button' && /ssb-float-jump/.test(child.props?.className))
    },
    // 一次报价节拍: 时钟前进一个轮询间隔, 再触发定时器让真实轮询把这一拍喂进去
    get debug() { return { beat } },
    async tick(step = 3 * 1000) {
      // 顺序是"先取回后计时": refresh 里用的是当前时刻, 时钟必须在触发之后才前进。
      // 每拍先重渲染, 拿这一轮 effect 里的定时器——它是未丢弃的那一支, 不会重复触发
      page.rerun()
      await flush()
      const fired = intervals.length
      for (const { fn } of [...intervals]) fn()
      await flush()
      now += step
      beat += 1
      for (const { fn } of [...intervals]) fn()
      await flush()
    },
    // 触发轮询用的定时器只在 effect 首轮建立, 重渲染后要重新收一遍
    rerun() { cleanups.forEach(fn => fn?.()); render(); cleanups = effects.splice(0).map(run => run()) },
    stop() { cleanups.forEach(fn => fn?.()); runtime.dispose() },
  }
  return page
}
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)) }

for (const enabled of [true, false]) {
  test(`STOCK-05 ${enabled ? '开启' : '关闭'}时调高灵敏度，下一段按新档提醒`, async t => {
    const page = mount({
      jumpOn: enabled, jumpSensitivity: 0.1,
      priceOf: beat => ({ [alpha.id]: 10 + 0.3 * Math.min(1, Math.max(0, (beat - 15) / 40)), [beta.id]: 10 }),
    })
    t.after(() => page.stop())
    for (let i = 0; i < 10; i++) await page.tick()
    page.setLevel(1)
    if (!enabled) page.clickJump()
    for (let i = 0; i < 50; i++) await page.tick()
    assert.equal(page.notifications.length, 1, '涨幅未到旧档门槛但超过新档门槛')
  })
}

test('STOCK-05 换档保留已触发的冷却，到期后使用新档', async t => {
  const page = mount({
    jumpOn: true, jumpSensitivity: 0.1,
    priceOf: beat => ({ [alpha.id]: 10 + (beat < 60 ? 0.8 : 0.3) * Math.min(1, Math.max(0, (beat % 60 - 5) / 40)), [beta.id]: 10 }),
  })
  t.after(() => page.stop())
  for (let i = 0; i < 59; i++) await page.tick()
  assert.equal(page.notifications.length, 1)
  page.setLevel(1)
  await page.tick(10 * 60 * 1000)
  for (let i = 0; i < 59; i++) await page.tick()
  assert.equal(page.notifications.length, 1, '旧档冷却不能被新档缩短')
  await page.tick(12 * 60 * 1000)
  for (let i = 0; i < 59; i++) await page.tick()
  assert.equal(page.notifications.length, 2, '旧档冷却结束后按新档重新提醒')
})

test('STOCK-08 全量响应中未勾选的急涨不报，勾选标的仍报', async t => {
  const ramp = beat => 10 + 0.8 * Math.min(1, Math.max(0, beat - 10) / 40)
  const page = mount({
    ids: [alpha.id], jumpOn: true, jumpSensitivity: 0.5,
    priceOf: beat => ({ [alpha.id]: ramp(beat - 60), [beta.id]: ramp(beat) }),
  })
  t.after(() => page.stop())
  for (let i = 0; i < 60; i++) await page.tick()
  assert.deepEqual(page.notifications, [])
  for (let i = 0; i < 60; i++) await page.tick()
  assert.deepEqual(page.notifications.map(note => note.title), ['暴涨提醒 · 小米集团'])
})

const sell = { id: 'sell', kind: 'target', price: 11 }
const retained = (health, offset) => ({ health, lastAttemptAt: T0 + offset, quote: quote(10), lastError: health === 'ok' ? null : { code: 'NETWORK', message: '刷新失败' } })
function refreshReply(entry, { failed = false, serverEpoch = 'test', routingRevision = 1, snapshotSeq = 1 } = {}) {
  const data = { serverEpoch, routingRevision, snapshotSeq, quotes: { [alpha.id]: entry } }
  return { ok: !failed, status: failed ? 502 : 200, json: async () => failed
    ? { ok: false, error: entry.lastError, snapshot: data }
    : { ok: true, data } }
}

for (const health of ['error', 'limited', 'no-data']) {
  test(`STOCK-09 面板 ${health} 保价晚于浮窗成功，恢复前改低卖价不误报`, async t => {
    const page = mount({ mark: sell, refreshResponse: () => refreshReply(retained('ok', 0)) })
    t.after(() => page.stop())
    await flush()
    page.setPanel(retained(health, 1), 9)
    assert.deepEqual(page.notifications, [])
    page.setPanel(retained('ok', 2), 9)
    assert.deepEqual(page.notifications.map(note => note.key), [`stock:${alpha.id}|sell`])
  })
}

test('STOCK-09 同毫秒失败与恢复按快照序号取完整状态', async t => {
  const page = mount({ mark: sell, refreshResponse: () => refreshReply(retained('ok', 0)) })
  t.after(() => page.stop())
  await flush()
  page.setPanel(retained('error', 0), 9)
  assert.deepEqual(page.notifications, [])
  page.setPanel(retained('ok', 0), 9)
  assert.equal(page.notifications.length, 1)
})

test('STOCK-09 浮窗迟到的成功快照不能绕过更新的面板失败状态喂入异动', async t => {
  const page = mount({
    jumpOn: true, jumpSensitivity: 0.5, ids: [alpha.id],
    refreshResponse: (beat, now) => refreshReply({
      health: 'ok', lastAttemptAt: T0, quote: quote(10 + 0.8 * Math.min(1, beat / 40), { quoteAt: now }),
    }),
  })
  t.after(() => page.stop())
  await flush()
  page.setPanel(retained('error', 1), 11)
  for (let i = 0; i < 60; i++) await page.tick()
  assert.deepEqual(page.notifications, [])
})

test('STOCK-09 浮窗异常响应携带的失败保价优先，下一次成功才提醒', async t => {
  let reply = refreshReply(retained('ok', 0))
  const page = mount({ mark: sell, refreshResponse: () => reply })
  t.after(() => page.stop())
  await flush()
  reply = refreshReply(retained('error', 2), { failed: true, snapshotSeq: 3 })
  page.rerun()
  await flush()
  page.setPanel(retained('ok', 1), 9)
  assert.deepEqual(page.notifications, [])
  reply = refreshReply(retained('ok', 3), { snapshotSeq: 4 })
  page.rerun()
  await flush()
  page.rerun()
  assert.deepEqual(page.notifications.map(note => note.key), [`stock:${alpha.id}|sell`])
})

for (const foreign of [{ serverEpoch: 'old' }, { routingRevision: 0 }]) {
  test(`STOCK-09 错误快照 ${JSON.stringify(foreign)} 不能压过本代次成功`, async t => {
    const page = mount({ mark: sell, refreshResponse: () => refreshReply(retained('error', 2), { failed: true, ...foreign }) })
    t.after(() => page.stop())
    await flush()
    page.setPanel(retained('ok', 1), 9)
    assert.equal(page.notifications.length, 1)
  })
}

const invalidTimes = [
  ['过期', now => new Date(now - 2 * 60 * 1000 - 1).toISOString()],
  ['缺失', () => null],
  ['非法', () => 'bad-date'],
  ['未来', now => now + 1000],
]

for (const [label, invalid] of invalidTimes) {
  test(`STOCK-01 刚收到的${label}报价不占用标记提醒，边界新价只报一次`, async t => {
    const page = mount({
      mark: { id: 'target', kind: 'target', price: 11 },
      priceOf: () => ({ [alpha.id]: 12, [beta.id]: 10 }),
      sample: (beat, now) => ({ quoteAt: beat === 0 ? invalid(now) : now - 2 * 60 * 1000 }),
    })
    t.after(() => page.stop())
    await flush()
    await page.tick()
    assert.deepEqual(page.notifications, [], '首次报价不能进入通知桥')
    await page.tick()
    await page.tick()
    assert.deepEqual(page.notifications.map(note => note.key), [`stock:${alpha.id}|target`])
  })

  test(`STOCK-02 ${label}的急拉不报，随后新鲜急拉仍能触发`, async t => {
    const page = mount({
      jumpOn: true, jumpSensitivity: 0.5,
      priceOf: beat => ({ [alpha.id]: 10 + 0.8 * Math.min(1, Math.max(0, beat % 100 - 10) / 40), [beta.id]: 10 }),
      sample: (beat, now) => ({ quoteAt: beat < 100 ? invalid(now) : now / 1000 }),
    })
    t.after(() => page.stop())
    for (let i = 0; i < 100; i++) await page.tick()
    assert.deepEqual(page.notifications, [])
    for (let i = 0; i < 100; i++) await page.tick()
    assert.deepEqual(page.notifications.map(note => note.title), ['暴涨提醒 · 小米集团'])
  })
}

test('STOCK-01 非交易、延迟及失败缓存不占用标记，实时恢复才提醒', async t => {
  const unavailable = [
    { sessionState: 'closed' }, { sessionState: 'break' }, { sessionState: 'preopen' },
    { delayKind: 'closed' }, { delayKind: 'delayed' }, { health: 'error' },
  ]
  const page = mount({
    mark: { id: 'target', kind: 'target', price: 11 },
    priceOf: () => ({ [alpha.id]: 12, [beta.id]: 10 }),
    sample: beat => unavailable[beat] || { timestampKind: 'snapshot', delayKind: 'realtime' },
  })
  t.after(() => page.stop())
  await flush()
  for (const status of unavailable) {
    await page.tick()
    assert.deepEqual(page.notifications, [], JSON.stringify(status))
  }
  await page.tick()
  assert.equal(page.notifications.length, 1)
})

test('STOCK-01 新鲜报价缺现价不按零价触发成本提醒', async t => {
  const page = mount({
    mark: { id: 'cost', kind: 'cost', price: 11 },
    priceOf: () => ({ [alpha.id]: 10, [beta.id]: 10 }),
    sample: beat => beat === 0 ? { last: null } : {},
  })
  t.after(() => page.stop())
  await flush()
  await page.tick()
  assert.deepEqual(page.notifications, [])
  await page.tick()
  assert.equal(page.notifications.length, 1)
})

test('STOCK-01 过期的安全价不能重新武装已触发的成本标记', async t => {
  const page = mount({
    mark: { id: 'cost', kind: 'cost', price: 11 },
    priceOf: beat => ({ [alpha.id]: beat % 2 ? 12 : 10, [beta.id]: 10 }),
    sample: (beat, now) => ({ quoteAt: beat === 1 ? T0 : now }),
  })
  t.after(() => page.stop())
  await flush()
  await page.tick(6 * 60 * 1000)
  await page.tick()
  await page.tick()
  assert.equal(page.notifications.length, 1, '插入旧安全价后不重复提醒')
  await page.tick()
  await page.tick()
  assert.equal(page.notifications.length, 2, '新鲜安全价仍能重新武装')
})

test('开关默认关: 行情急拉也不发通知', async t => {
  // 前 20 拍平稳, 之后两分钟拉 5%
  const page = mount({ jumpOn: false, priceOf: beat => ({ [alpha.id]: beat < 20 ? 10 : 10 * (1 + 0.05 * Math.min(1, (beat - 20) / 40) * 0.04 + 0.05 * Math.min(1, (beat - 20) / 40) * 0.96), [beta.id]: 10 }) })
  t.after(() => page.stop())
  for (let i = 0; i < 70; i++) await page.tick()
  assert.equal(page.notifications.length, 0, '默认关就一条都不发')
})

test('打开开关后平稳行情不打扰', async t => {
  const page = mount({ jumpOn: true, priceOf: (beat, list) => ({ [list[0].id]: 10 + Math.sin(beat) * 0.002, [list[1].id]: 10 + Math.cos(beat) * 0.002 }) })
  t.after(() => page.stop())
  for (let i = 0; i < 80; i++) await page.tick()
  assert.equal(page.notifications.length, 0, '来回抖一两分钱不是异动')
})

test('打开开关后两分钟拉 5%: 只通知一次, 文案带幅度与区间', async t => {
  // 脉冲端到端一旦成立就压在阈值附近反复越线: 这条用例只守"该叫的时候叫、叫一次、文案可用"
  const page = mount({ jumpOn: true, jumpSensitivity: 0.5, priceOf: (beat, list) => ({ [list[0].id]: beat < 10 ? 10 : 10 * (1 + 0.08 * Math.min(1, (beat - 10) / 40)), [list[1].id]: 10 }) })
  t.after(() => page.stop())
  for (let i = 0; i < 100; i++) await page.tick()
  assert.equal(page.notifications.length, 1, '同一段涨势只叫人一次')
  const [note] = page.notifications
  assert.match(note.title, /^暴涨提醒 · 小米集团$/)
  // 时钟是半角括号, 中文括号只包住幅度
  assert.match(note.body, /^\d+\.\d{2}，\+\d+\.\d{2}%（10\.\d{2} \(\d{2}:\d{2}:\d{2}\) → 10\.\d{2}，\d+ 秒）$/)
  assert.match(note.key, /^stock:jump:XSHG:equity:1810:up:/, '键带标的与方向, 不与标记价共用')
})

test('滚动 24h 成交量是窗口总量: 量能未放大也按价格提醒', async t => {
  // 虚拟币报价的 volume 是滚动 24h 窗口总量, 相邻两拍之差不是这一拍成交量;
  // 小幅线性增长时旧实现把它当累计量做差, 得到固定小增量被 1.5 倍量能比拦下
  const page = mount({
    jumpOn: true, jumpSensitivity: 0.5, picked: [btc],
    priceOf: beat => ({ [btc.id]: beat < 10 ? 10 : 10 * (1 + 0.08 * Math.min(1, (beat - 10) / 40)) }),
    sample: beat => ({ previousCloseKind: 'rolling24h', volume: 1_000_000 + beat * 100 }),
  })
  t.after(() => page.stop())
  for (let i = 0; i < 100; i++) await page.tick()
  assert.equal(page.notifications.length, 1, '滚动 24h 成交量不作为本拍量能, 不能因此拦截')
  assert.match(page.notifications[0].title, /^暴涨提醒 · BTC\/USDT$/)
})

test('累计成交量口径量能未放大仍拦住急拉', async t => {
  // 非滚动报价的 volume 是当日累计量, 相邻做差仍是本拍成交量, 量能确认不能一起放开
  const page = mount({
    jumpOn: true, jumpSensitivity: 0.5,
    priceOf: (beat, list) => ({ [list[0].id]: beat < 10 ? 10 : 10 * (1 + 0.08 * Math.min(1, (beat - 10) / 40)), [list[1].id]: 10 }),
    sample: beat => ({ volume: 1_000_000 + beat * 100 }),
  })
  t.after(() => page.stop())
  for (let i = 0; i < 100; i++) await page.tick()
  assert.deepEqual(page.notifications, [], '累计量小幅增长仍应被量能确认拦住')
})

test('收市后的跳空不算异动', async t => {
  const page = mount({ jumpOn: true, sessionState: 'closed', priceOf: beat => ({ [alpha.id]: beat < 20 ? 10 : 10 + beat * 0.05, [beta.id]: 10 }) })
  t.after(() => page.stop())
  for (let i = 0; i < 60; i++) await page.tick()
  assert.equal(page.notifications.length, 0, '收市不产生新的走势')
})

test('开关点击靠图标形态反馈: 开启是方底折线, 关闭是空心轮廓', async t => {
  const page = mount({ jumpOn: false })
  t.after(() => page.stop())
  page.clickJump()
  assert.equal(page.prefs.get('ssb-float-jump')?.on, true, '偏好已落盘')
  page.rerun()
  // 渲染出的开关按钮: 开启态带 on 类且换图形; 关闭态是空心描边
  const onBtn = page.jumpButton()
  assert.equal(onBtn.props['aria-pressed'], true)
  assert.match(onBtn.props.className, /ssb-float-jump on/)
  assert.equal(onBtn.props.children.props.fill, 'currentColor', '开启态图标以实心为主')
  assert.equal(onBtn.props.children.props.children.length, 2, '开启态是方底 + 镂空折线两个 path')
  page.clickJump()
  assert.equal(page.prefs.get('ssb-float-jump')?.on, false)
  page.rerun()
  const offBtn = page.jumpButton()
  assert.equal(offBtn.props['aria-pressed'], false)
  assert.ok(!/ on\b/.test(offBtn.props.className), '关闭态不带 on 类')
  assert.equal(offBtn.props.children.props.fill, 'none', '关闭态图标只留描边')
})

test('同一份缓存报价不重复喂判定器', async t => {
  // 缓存命中时服务端返回整份相同的报价: 连续多拍价格与时刻都不变, 判定器只能吃到一次新样本
  const page = mount({ jumpOn: true, sample: () => ({ quoteAt: T0, receivedAt: T0 }), priceOf: () => ({ [alpha.id]: 10, [beta.id]: 10 }) })
  t.after(() => page.stop())
  for (let i = 0; i < 5; i++) await page.tick()
  assert.equal(page.notifications.length, 0, '重复样本不产生异动')
})

test('底栏有独立的暴涨暴跌开关, 默认关', async () => {
  const { readFile: read } = await import('node:fs/promises')
  const page = await read(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(page, /const floatSampleSpacing = floatSeconds => floatIntervalOf\(floatSeconds\) \* 1000/, '采样间隔按轮询档位给兜底')
  assert.match(page, /JUMP_PREF_DEFAULT = \{ on: false \}/, '默认关')
  assert.match(page, /ssb-float-jump/, '底栏开关有独立类名')
})
