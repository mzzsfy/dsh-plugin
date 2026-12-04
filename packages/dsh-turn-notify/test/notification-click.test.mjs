// 通知点击直达与身份高亮 BDD:
// 点击行为按通知携带的 sessionId 身份导航(uiWorkspace.openSession),不再按侧边栏 DOM
// 标题模拟点击;macOS 桌面壳经 focus-desktop 端点唤起;导航服务按实例登记、存活实例接管。
// 客户端片段按源码标记切片后在桩环境求值,宿主路由片段同样按标记切片求值;
// 高亮/提醒/代际套件走完整源码与真实 factory/apply/poll 链路。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildUnit, buildWebhookPayload } from '../src/core.mjs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const host = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
const REMIND_MS = 10 * 60 * 1000
const navigation = source.slice(source.indexOf('const sessionNavigators = new Map()'), source.indexOf('// ---- 审批/提问超时二次提醒'))
const system = source.slice(source.indexOf('function notifySystem('), source.indexOf('// ---- 投影快照与认领'))

// 切片求值只含导航与系统通知段,身份判定与已读收尾以同名实现注入,
// 保证被测片段的调用形态与完整源码一致
function clickFixture({ protocol = 'dsh-app:', platform = 'darwin', focusThrows = false, openThrows = false, wakeFails = false, byId } = {}) {
  const opened = [], requests = [], messages = [], notifications = []
  let focuses = 0
  const window = { location: { protocol }, focus() { focuses++; if (focusThrows) throw new Error('focus') } }
  const document = { documentElement: { dataset: { platform } } }
  const api = async (...args) => { requests.push(args); if (wakeFails) throw new Error('wake'); return { ok: true } }
  const toast = (message) => messages.push(message)
  class Notification { constructor(title, options) { Object.assign(this, { title, options, closed: false }); notifications.push(this) } close() { this.closed = true } }
  const owner = byId === undefined
    ? ''
    : 'const activeNotificationOwner = { sessions: { list: { getSnapshot: () => ({ byId: ' + JSON.stringify(byId) + ' }) } } };\n'
  const runtime = new Function('window', 'document', 'api', 'toast', 'Notification', 'TOAST_MS', 'hasSessionId', 'markSessionHandled', 'notificationController', owner + navigation + system + '\nreturn { activateSessionFromUnit, notifySystem, bind(value) { sessionNavigators.clear(); if (value) sessionNavigators.set(Symbol(), value) } }')(window, document, api, toast, Notification, 6000, (unit) => typeof unit.sessionId === 'string' && unit.sessionId.length > 0, () => {}, null)
  runtime.bind({ openSession(id) { if (openThrows) throw new Error('open'); opened.push(id) } })
  return { ...runtime, opened, requests, messages, notifications, focuses: () => focuses }
}

test('投影携带唯一会话ID，标题仍作展示，webhook 结构化同步且向后兼容', () => {
  const unit = buildUnit({ id: 'n', sessionId: 'session-42', sessionTitle: '同名标题', category: 'completed' })
  assert.equal(unit.sessionId, 'session-42')
  assert.equal(unit.session, '同名标题')
  assert.equal(buildUnit({}).sessionId, null)
  assert.equal(buildUnit({ sessionId: '' }).sessionId, null, '空串按缺省归 null')
  assert.equal(buildWebhookPayload(unit).sessionId, 'session-42', 'webhook 结构化字段同步会话 ID')
  assert.equal(buildWebhookPayload(buildUnit({})).sessionId, null, 'null 显式随行,消费方自行判空')
  assert.match(host, /status: reasonKind \?\? category,\s*sessionId,/)
})

test('真实系统通知点击回调按ID导航并关闭通知，通知创建不唤起App', async () => {
  const f = clickFixture()
  f.notifySystem({ id: 'n', text: '标题', summary: '摘要', sessionId: 's-target', session: '同名标题' })
  assert.equal(f.requests.length, 0, '通知创建不触发唤醒请求')
  assert.deepEqual(f.notifications[0].options, { tag: 'n', body: '摘要' })
  f.notifications[0].onclick()
  await Promise.resolve()
  assert.deepEqual(f.opened, ['s-target'])
  assert.equal(f.notifications[0].closed, true)
  assert.deepEqual(f.requests, [['/api/turn-notify/focus-desktop', { method: 'POST' }]])
})

test('重名、改名、空标题、跨工作区和折叠列表均按ID，不访问DOM', () => {
  const f = clickFixture({ protocol: 'http:' })
  for (const unit of [
    { sessionId: 'a', session: '相同标题', workspace: '/a' },
    { sessionId: 'b', session: '相同标题', workspace: '/b' },
    { sessionId: 'a', session: '旧标题' },
    { sessionId: 'c', session: null },
  ]) f.activateSessionFromUnit(unit)()
  assert.deepEqual(f.opened, ['a', 'b', 'a', 'c'])
  assert.equal(f.requests.length, 0)
})

test('子会话通知点击归结根会话，孤儿/环只唤醒不跳转', () => {
  const f = clickFixture({
    protocol: 'http:',
    byId: {
      root: { displayTitle: '根', origin: null },
      child: { displayTitle: '子', origin: 'subagent', parentId: 'root' },
      grandchild: { displayTitle: '孙', origin: 'subagent', parentId: 'child' },
      orphan: { displayTitle: '孤', origin: 'subagent', parentId: 'missing' },
      loopA: { displayTitle: 'A', origin: 'subagent', parentId: 'loopB' },
      loopB: { displayTitle: 'B', origin: 'subagent', parentId: 'loopA' },
    },
  })
  for (const unit of [{ sessionId: 'child' }, { sessionId: 'grandchild' }, { sessionId: 'orphan' }, { sessionId: 'loopA' }]) f.activateSessionFromUnit(unit)()
  assert.deepEqual(f.opened, ['root', 'root'], '多级归结根，孤儿与环不跳转')
})

test('旧通知或测试通知无ID时只聚焦，不按标题误跳', () => {
  const f = clickFixture({ protocol: 'http:' })
  for (const sessionId of [undefined, null, '', 42]) f.activateSessionFromUnit({ session: '存在同名行', sessionId })()
  assert.deepEqual(f.opened, [])
  assert.equal(f.focuses(), 4)
})

test('window.focus抛错不阻断ID导航；唤醒失败不产生未处理拒绝', async () => {
  const f = clickFixture({ focusThrows: true, wakeFails: true })
  f.notifySystem({ id: 'n', sessionId: 's' })
  assert.doesNotThrow(() => f.notifications[0].onclick())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.opened, ['s'])
  assert.equal(f.notifications[0].closed, true)
  assert.equal(f.messages.length, 1)
})

test('导航服务缺席或调用失败时提示，不按标题走第二条路径', () => {
  const missing = clickFixture({ protocol: 'http:' })
  missing.bind(null)
  missing.activateSessionFromUnit({ sessionId: 's' })()
  assert.match(missing.messages[0], /尚未就绪/)
  const failed = clickFixture({ protocol: 'http:', openThrows: true })
  failed.notifySystem({ sessionId: 's' })
  failed.notifications[0].onclick()
  assert.match(failed.messages[0], /无法打开/)
  assert.equal(failed.notifications[0].closed, true)
})

test('普通浏览器和Windows桌面不请求macOS唤醒端点', () => {
  for (const config of [{ protocol: 'https:' }, { platform: 'win32' }]) {
    const f = clickFixture(config)
    f.activateSessionFromUnit({ sessionId: 's' })()
    assert.equal(f.requests.length, 0)
    assert.deepEqual(f.opened, ['s'])
  }
})

test('导航服务经注入生命周期绑定并卸载，不影响其他通知服务', () => {
  const start = source.indexOf("ctx.inject(['uiWorkspace']")
  const end = source.indexOf('// 样式挂载宿主文档级', start)
  let release
  const navigator = { openSession() {} }
  const ctx = { inject(names, fn) { assert.deepEqual(names, ['uiWorkspace']); fn({ get: () => navigator, effect(fn) { release = fn() } }) } }
  const run = new Function('ctx', 'const sessionNavigators = new Map();\n' + source.slice(start, end) + '\nreturn () => [...sessionNavigators.values()].at(-1) ?? null')
  const current = run(ctx)
  assert.equal(current(), navigator)
  release()
  assert.equal(current(), null)
})

test('宿主唤醒业务固定指向DSH，非macOS不执行且失败如实返回', async () => {
  const start = host.indexOf('  // 只唤起本机 macOS 桌面 App')
  const end = host.indexOf('  // 宿主通知测试点火互斥', start)
  const fragment = host.slice(start, end)
  for (const platform of ['darwin', 'linux']) {
    let registered, fail = false
    const calls = []
    const ctx = { effect(fn) { fn() }, webServer: { register(value) { registered = value } } }
    const route = (method, fn) => { assert.equal(method, 'POST'); return fn }
    // 片段经 gatedRoute 包装,宿主闸门在 eval 环境里按透传处理
    const gatedRoute = (method, fn) => route(method, fn)
    const spawn = { impl(...args) { calls.push(args.slice(0, 3)); args[3](fail ? new Error('failure') : null) } }
    new Function('ctx', 'route', 'gatedRoute', 'sendJson', '__hostSpawn', 'process', 'HOST_FOCUS_TIMEOUT_MS', fragment)(ctx, route, gatedRoute, (res, status, body) => Object.assign(res, { status, body }), spawn, { platform }, 5000)
    const res = {}
    await registered.handler({ body: { command: 'untrusted', url: 'https://example.org' } }, res)
    if (platform !== 'darwin') { assert.equal(res.status, 409); assert.equal(calls.length, 0); continue }
    assert.deepEqual(calls[0], ['/usr/bin/open', ['-b', 'com.deepseek.dsh', 'dsh://open'], { timeout: 5000 }])
    assert.deepEqual(res.body, { ok: true })
    fail = true
    await registered.handler({}, res)
    assert.equal(res.body.ok, false)
  }
})

// ---- 以下为身份高亮/提醒/代际套件:完整源码 + 真实 factory/apply/poll ----

// 仅替换浏览器/宿主边界；执行真实 factory、apply、poll 与回调。
function fixture({ rows = [], current = null, focus = false, highlight = true, sessionsById = null } = {}) {
  const definitions = [], shown = [], native = [], timers = new Map(), events = new Map(), storage = new Map()
  let payload = { version: 0, units: [] }, nextTimer = 0
  if (!highlight) storage.set('turn-notify:session-hl', '0')
  const rowEls = rows.map(({ id, title = '同名', running = false }) => {
    const classes = new Set()
    const row = {
      key: id === null ? null : 'session:' + id,
      textContent: (running ? '进行中' : '') + title,
      getAttribute: name => name === 'data-row-key' ? row.key : null,
      classList: { contains: c => classes.has(c), add: (...cs) => cs.forEach(c => classes.add(c)), remove: (...cs) => cs.forEach(c => classes.delete(c)) },
      querySelector: () => ({ textContent: title }), querySelectorAll: () => [{ textContent: title }],
      children: [], click() { throw new Error('导航不可点击DOM') },
    }
    Object.defineProperty(row, 'className', { get: () => [...classes].join(' '), set: value => { classes.clear(); value.split(' ').filter(Boolean).forEach(c => classes.add(c)) } })
    return row
  })
  const listen = (type, fn) => { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(fn) }
  const unlisten = (type, fn) => events.get(type)?.delete(fn)
  const document = {
    hidden: !focus, title: '同名 — DeepSeek Harness', hasFocus: () => focus,
    body: {}, documentElement: { dataset: { platform: 'darwin' } },
    createElement: () => ({ setAttribute() {}, remove() {} }), head: { appendChild() {} },
    addEventListener: listen, removeEventListener: unlisten,
    querySelectorAll: selector => selector === '[data-row-key]' ? rowEls : selector === '.tn-sess-hl' ? rowEls.filter(row => row.classList.contains('tn-sess-hl')) : [],
  }
  const window = {
    __ModuleLoader__: { load: definition => definitions.push(definition) },
    location: { protocol: 'dsh-app:' }, focus() {},
    addEventListener: listen, removeEventListener: unlisten,
    localStorage: { get length() { return storage.size }, key: i => [...storage.keys()][i] ?? null,
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  }
  const tools = { setupCommonTools: () => ({ subscribe: () => () => {} }), createSnapshotRefresh: refresh => ({ refresh, dispose() {} }),
    toast: { show: (text, opts) => shown.push({ text, opts }) } }
  class Notification {
    static permission = 'granted'
    constructor(text, options) { this.text = text; this.options = options; native.push(this) }
    close() { this.closed = true }
  }
  const setTimer = (fn, delay) => { timers.set(++nextTimer, { fn, delay }); return nextTimer }
  // 观察器回调可触发:观察器补挂路径不能只靠 poll 冒充
  const observers = []
  const MutationObserverStub = class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() {}
    static fire() { for (const observer of observers) observer.callback() }
  }
  new Function('window', 'document', 'fetch', 'Notification', 'MutationObserver', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', source)(
    window, document, async path => ({ ok: true, json: async () => path.endsWith('/sounds') ? { sounds: [] } : payload }), Notification,
    MutationObserverStub, setTimer, id => timers.delete(id), setTimer, id => timers.delete(id), setTimer, id => timers.delete(id),
  )
  const factory = () => definitions[0].factory(name => name === 'react' ? {} : tools)
  const mod = factory()
  // 菜单收集面:上下文菜单 contribution 与 keyed 图标注册都落在这里
  const menuContributions = [], menuIcons = []
  const slots = {
    inject(name, factory) { if (name === 'contextMenu.icon') factory() },
    register(entry) { menuIcons.push(entry); return () => {} },
  }
  function owner(module = mod, { fail = false } = {}) {
    const opened = [], cleanups = [], subscriptions = new Set()
    let live = true, ownerCurrent = current
    const services = {
      uiWorkspace: { openSession(id) { assert.ok(live, '旧owner服务被调用'); if (fail) throw new Error('failed'); opened.push(id) } },
      sessions: { list: { getSnapshot() { assert.ok(live, '旧owner快照被读取'); return { byId: sessionsById ?? (ownerCurrent ? { [ownerCurrent]: { id: ownerCurrent, retainedBy: { mainView: 1 } } } : {}) } }, subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn) } } }, workspaces: {},
      contextMenus: { register(contribution) { menuContributions.push(contribution); return () => { const index = menuContributions.indexOf(contribution); if (index >= 0) menuContributions.splice(index, 1) } } },
    }
    module.apply({ get: key => services[key], effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off) },
      inject(names, callback) {
        // 会话导航与待处理菜单软依赖:服务缺席时对应能力不激活
        if (names[0] === 'uiWorkspace') {
          callback({ get: () => services.uiWorkspace, effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off) } })
          return
        }
        if (names[0] === 'contextMenus') {
          callback({ get: () => services.contextMenus, effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off) } })
        }
      }, slots })
    return { opened, setCurrent(id) { ownerCurrent = id; for (const fn of subscriptions) fn() }, off() { while (cleanups.length) cleanups.pop()(); live = false } }
  }
  const emit = (type, event) => { for (const fn of [...(events.get(type) || [])]) fn(event) }
  const resolveMenu = (sessionId, kind = 'session') => {
    const contribution = menuContributions.find(item => item.target === kind)
    assert.ok(contribution, '未注册 ' + kind + ' 目标菜单')
    return contribution.resolve({ sessionId, displayTitle: '同名' })
  }
  return { mod, factory, owner, shown, native, rows: rowEls, window, timers, emit,
    // 观察器回调 + 立即执行 rAF 帧(帧实现即无延迟定时器),模拟同帧补挂
    async mutate() {
      MutationObserverStub.fire()
      for (const [id, timer] of [...timers]) if (timer.delay === undefined) { timers.delete(id); timer.fn() }
      await new Promise(resolve => setTimeout(resolve, 5))
    },
    menus: () => menuContributions.slice(), icons: () => menuIcons.slice(), resolveMenu,
    async notify(units, module = mod) { payload = { version: payload.version + 1, units }; assert.equal(await module.__test.poll(), true) },
    clickRow(index) { emit('click', { target: { closest: () => rowEls[index] } }) },
    remind() { for (const [id, timer] of [...timers]) if (timer.delay === REMIND_MS) { timers.delete(id); timer.fn() } },
    focus() { focus = true; document.hidden = false; emit('focus') },
  }
}
const unit = (id = 'B', category = 'ask') => ({ id: 'event-' + id, sessionId: id, session: '同名', category, text: '通知' + id })
const highlighted = row => row.classList.contains('tn-sess-hl')

test('N1 core保留身份且展示标题不变', () => {
  const result = buildUnit({ id: 'n', sessionId: 'B', sessionTitle: '同名', category: 'ask' })
  assert.equal(result.sessionId, 'B')
  assert.equal(result.session, '同名')
})

for (const rows of [[{ id: 'A' }, { id: 'B' }], [{ id: 'B' }], [], [{ id: 'B', title: '已改名' }]]) {
  test('N1 同名/单行/折叠/改名均按身份导航 ' + JSON.stringify(rows), async () => {
    const f = fixture({ rows }), a = f.owner()
    try {
      await f.notify([unit()])
      f.shown[0].opts.onClick(); f.native[0].onclick()
      assert.deepEqual(a.opened, ['B', 'B'])
      assert.equal(f.native[0].closed, true)
    } finally { a.off() }
  })
}

test('N1 无展示标题仍按身份导航；无身份仅聚焦', async () => {
  const f = fixture(), a = f.owner()
  try {
    await f.notify([{ ...unit(), session: null }, { id: 'bare', session: '同名', category: 'ask', text: '测试' }])
    f.shown[0].opts.onClick(); f.shown[1].opts.onClick()
    assert.deepEqual(a.opened, ['B'])
  } finally { a.off() }
})

test('N2 同名当前A不吞B高亮/提醒，点击A只清A', async () => {
  const f = fixture({ rows: [{ id: 'A' }, { id: 'B' }], current: 'A', focus: true }), a = f.owner()
  try {
    await f.notify([unit('A'), unit('B')])
    assert.deepEqual(f.rows.map(highlighted), [false, true])
    f.clickRow(0); f.remind()
    assert.ok(f.shown.some(item => item.text === '[再次提醒] 通知B'))
    assert.equal(f.shown.some(item => item.text === '[再次提醒] 通知A'), false)
  } finally { a.off() }
})

test('N2 同名双行点击身份A不清B；当前快照切B即已读', async () => {
  const f = fixture({ rows: [{ id: 'A' }, { id: 'B' }] }), a = f.owner()
  try {
    await f.notify([unit('A'), unit('B')])
    assert.deepEqual(f.rows.map(highlighted), [true, true])
    f.clickRow(0)
    assert.deepEqual(f.rows.map(highlighted), [false, true])
    a.setCurrent('B'); f.focus()
    assert.deepEqual(f.rows.map(highlighted), [false, false])
    const count = f.shown.length; f.remind(); assert.equal(f.shown.length, count)
  } finally { a.off() }
})

test('N2 缺失/重复DOM身份不误标；特殊字符按属性严格比较', async () => {
  const id = 'B"]#\\'
  const f = fixture({ rows: [{ id: 'B' }, { id: 'B' }, { id: null }, { id }] }), a = f.owner()
  try {
    await f.notify([unit('B'), unit(id)])
    assert.deepEqual(f.rows.map(highlighted), [false, false, false, true])
  } finally { a.off() }
})

test('P3 子代理通知的高亮/已读/提醒全部落根会话', async () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.equal(highlighted(f.rows[0]), true, '高亮必须落在根会话行')
    f.clickRow(0)
    assert.equal(highlighted(f.rows[0]), false)
    assert.ok(f.window.localStorage.getItem('turn-notify:session-handled:root'), '已处理信号以根会话 id 落键')
    f.remind()
    assert.equal(f.shown.some(item => item.text.indexOf('[再次提醒]') === 0), false, '根会话已读撤销子会话提醒')
  } finally { a.off() }
})

test('P3 当前查看根会话 When 子会话提问提醒到期 Then 按已处理不补发', async () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], current: 'root', focus: true, sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '根会话正在查看即子会话通知已处理')
  } finally { a.off() }
})

test('P2-47 他窗已处理 storage 事件撤销本窗子会话提醒', async () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.equal(f.mod.__test.pendingReminders.size, 1)
    f.emit('storage', { key: 'turn-notify:session-handled:root', newValue: String(Date.now()) })
    assert.equal(f.mod.__test.pendingReminders.size, 0, '子会话提醒随根会话已处理事实撤销')
  } finally { a.off() }
})

test('T2 他窗已处理 storage 事件同步清本窗高亮集合与行类', async () => {
  const f = fixture({ rows: [{ id: 'B' }] }), a = f.owner()
  try {
    await f.notify([{ id: 'event-B', sessionId: 'B', session: '同名', category: 'completed', text: '通知B' }])
    assert.equal(highlighted(f.rows[0]), true, '冷启动静默对齐先挂上未读高亮')
    f.emit('storage', { key: 'turn-notify:session-handled:B', newValue: String(Date.now()) })
    assert.equal(highlighted(f.rows[0]), false, '他窗已处理必须同步移除本窗行高亮')
    a.setCurrent('other')
    assert.equal(highlighted(f.rows[0]), false, '集合条目同时删除,高亮重应用不得复活')
  } finally { a.off() }
})

test('T3 登记时快照未就绪,快照就绪后根会话已处理撤销子会话提醒且到期不补发', async () => {
  const sessionsById = {}
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.equal(f.mod.__test.pendingReminders.size, 1)
    Object.assign(sessionsById, {
      root: { id: 'root', retainedBy: { mainView: 1 } },
      child: { id: 'child', origin: 'subagent', parentId: 'root' },
    })
    f.emit('storage', { key: 'turn-notify:session-handled:root', newValue: String(Date.now()) })
    assert.equal(f.mod.__test.pendingReminders.size, 0, '清除时按最新快照重新解析根 id')
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '已处理撤销后提醒到期不得补发')
  } finally { a.off() }
})

test('D1 冷启动快照未就绪 When 快照补全 Then 子代理高亮键迁移到根键并去重', async () => {
  const sessionsById = {}
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([
      { id: 'event-child-1', sessionId: 'child-1', session: '同名', category: 'ask', text: '通知子代理1' },
      { id: 'event-child-2', sessionId: 'child-2', session: '同名', category: 'ask', text: '通知子代理2' },
    ])
    assert.equal(highlighted(f.rows[0]), false, '快照未就绪时子会话 id 没有对应行')
    assert.equal(f.mod.__test.sessionHighlights.size, 2, '登记时暂以子会话 id 落键')
    Object.assign(sessionsById, {
      root: { id: 'root', retainedBy: { mainView: 1 } },
      'child-1': { id: 'child-1', origin: 'subagent', parentId: 'root' },
      'child-2': { id: 'child-2', origin: 'subagent', parentId: 'root' },
    })
    a.setCurrent('root')
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], '迁移后只保留一个根键')
    assert.equal(highlighted(f.rows[0]), true, '高亮必须落到根会话行')
  } finally { a.off() }
})

test('D1 unit 携带 rootSessionId When 快照为空 Then 高亮直接落根键', async () => {
  const f = fixture({ rows: [{ id: 'root' }], sessionsById: {} }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', rootSessionId: 'root', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], 'host 下发的根 id 优先于本地快照解析')
    assert.equal(highlighted(f.rows[0]), true)
  } finally { a.off() }
})

test('F2 旧投影缺 rootSessionId When 子行后置移除 Then 已解析根不降级且点击根行撤销', async () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], '注册时按快照解析出根键')
    assert.equal(f.mod.__test.sessionHighlights.get('root').rootSessionId, 'root', '解析出的根必须写回 entry')
    delete sessionsById.child
    a.setCurrent('other')
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], '子行从快照消失后不得把已解析根降级为子 id')
    assert.equal(highlighted(f.rows[0]), true, '根高亮保持')
    assert.equal(f.mod.__test.pendingReminders.size, 1)
    f.clickRow(0)
    assert.equal(highlighted(f.rows[0]), false)
    assert.equal(f.mod.__test.pendingReminders.size, 0, '点击根行仍按注册时解析的根 id 撤销提醒')
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '撤销后不得补发')
  } finally { a.off() }
})

test('D2 byId 仅有 root When 点击根行 Then 未保留子代理的提醒撤销且到期不补发', async () => {
  const sessionsById = { root: { id: 'root', retainedBy: { mainView: 1 } } }
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child', sessionId: 'child', rootSessionId: 'root', session: '同名', category: 'ask', text: '通知子代理' }])
    assert.equal(f.mod.__test.pendingReminders.size, 1)
    f.clickRow(0)
    assert.equal(f.mod.__test.pendingReminders.size, 0, '点击根行必须按 unit.rootSessionId 撤销子代理提醒')
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '撤销后 10 分钟提醒不得补发')
  } finally { a.off() }
})

test('D2 深层子代理未保留 When 根会话正在查看 Then 到期提醒按已处理跳过', async () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], current: 'root', focus: true, sessionsById }), a = f.owner()
  try {
    await f.notify([{ id: 'event-grandchild', sessionId: 'grandchild', rootSessionId: 'root', session: '同名', category: 'ask', text: '通知孙代理' }])
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '根会话正在查看时深层子代理提醒必须按根 id 判定已处理')
  } finally { a.off() }
})

test('T3 登记时快照未就绪,快照就绪后根会话正在查看则到期提醒按已处理跳过', async () => {
  const sessionsById = {}
  const f = fixture({ rows: [{ id: 'root' }], sessionsById, focus: true }), a = f.owner()
  try {
    await f.notify([{ id: 'event-child-view', sessionId: 'child', session: '同名', category: 'ask', text: '通知子代理' }])
    Object.assign(sessionsById, {
      root: { id: 'root', retainedBy: { mainView: 1 } },
      child: { id: 'child', origin: 'subagent', parentId: 'root' },
    })
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '触发时重新解析根 id,正在查看的根会话即已处理')
  } finally { a.off() }
})

test('N2 DOM复用和容量淘汰清旧类，分类更新不残留', async () => {
  const f = fixture({ rows: [{ id: 'B' }] }), a = f.owner()
  try {
    await f.notify([unit()]); assert.equal(highlighted(f.rows[0]), true)
    f.rows[0].key = 'session:other'
    await f.notify([unit()]); assert.equal(highlighted(f.rows[0]), false)
    f.rows[0].key = 'session:B'
    await f.notify([{ ...unit(), id: 'updated', category: 'error' }])
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--error'), true)
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--ask'), false)
    await f.notify(Array.from({ length: 20 }, (_, i) => unit('new-' + i)))
    assert.equal(highlighted(f.rows[0]), false)
  } finally { a.off() }
})

for (const options of [{ highlight: false }, { rows: [{ id: 'B', running: true }] }, { rows: [{ id: 'B' }] }]) {
  test('N3 高亮关闭/运行/容量淘汰均不等于处理 ' + JSON.stringify(options), async () => {
    const f = fixture(options), a = f.owner()
    try {
      await f.notify([unit()])
      if (options.rows?.[0]?.running === false || options.rows?.[0]?.running === undefined && options.rows) await f.notify([unit(), ...Array.from({ length: 20 }, (_, i) => unit('n-' + i))])
      f.remind()
      assert.ok(f.shown.some(item => item.text === '[再次提醒] 通知B'))
    } finally { a.off() }
  })
}

test('N3 关闭高亮时身份行点击仍处理；同会话后续新通知可再提醒', async () => {
  const f = fixture({ rows: [{ id: 'B' }], highlight: false }), a = f.owner()
  try {
    await f.notify([unit()]); f.clickRow(0); f.remind()
    assert.equal(f.shown.length, 1)
    await f.notify([{ ...unit(), id: 'new-B' }]); f.remind()
    assert.equal(f.shown.at(-1).text, '[再次提醒] 通知B')
  } finally { a.off() }
})

for (const first of [0, 1]) test('N4 任一owner先卸载均用存活服务 ' + first, async () => {
  const f = fixture(), owners = [f.owner(), f.owner()]
  try {
    await f.notify([unit()]); owners[first].off(); f.shown[0].opts.onClick()
    assert.deepEqual(owners[1 - first].opened, ['B']); assert.deepEqual(owners[first].opened, [])
  } finally { owners.forEach(owner => owner.off()) }
})

test('N4 最后卸载/同factory重启/HMR后旧动作不复活，旧cleanup不伤新代', async () => {
  const f = fixture(), a = f.owner()
  // 唤醒端点的失败提示异步落栈且不带 onClick,取卡片时按直达回调过滤
  const cards = () => f.shown.filter(item => typeof item.opts?.onClick === 'function')
  await f.notify([unit()]); const oldClick = f.shown[0].opts.onClick, oldNative = f.native[0]
  a.off(); oldClick(); oldNative.onclick(); assert.deepEqual(a.opened, [])
  const b = f.owner(); oldClick(); assert.deepEqual(b.opened, ['B'], '迟到闭包点击现读注册表,由同factory存活实例接管')
  await f.notify([{ ...unit(), id: 'B2' }])
  await new Promise(resolve => setImmediate(resolve))
  const bClick = cards().at(-1).opts.onClick
  const fresh = f.factory(), c = f.owner(fresh)
  bClick(); b.off(); a.off(); assert.deepEqual(b.opened, ['B', 'B'], 'B2 卡片点击由同 factory 存活的 b 接管')
  await f.notify([{ ...unit(), id: 'B3' }], fresh)
  await new Promise(resolve => setImmediate(resolve))
  cards().at(-1).opts.onClick()
  assert.deepEqual(c.opened, ['B']); c.off()
})

test('R1 关闭高亮时宿主导航查看B再离开仍撤销已读提醒', async () => {
  const f = fixture({ highlight: false, focus: true }), a = f.owner()
  try {
    await f.notify([unit('B')])
    a.setCurrent('B'); a.setCurrent('A')
    const count = f.shown.length
    f.remind()
    assert.equal(f.shown.length, count, '已查看B后离开也不再催')
  } finally { a.off() }
})

test('N5 导航抛错不误记处理且系统通知仍关闭', async () => {
  const f = fixture(), a = f.owner(f.mod, { fail: true })
  try {
    await f.notify([unit()]); assert.doesNotThrow(() => f.native[0].onclick())
    assert.equal(f.native[0].closed, true); f.remind()
    assert.equal(f.shown.at(-1).text, '[再次提醒] 通知B')
  } finally { a.off() }
})

// ---- 主动标记待处理:菜单入口 + 未读式黄色脉冲(纯内存,打开即清) ----

test('S1 菜单标记待处理 Then 黄色脉冲且标签翻转,再点取消即撤销', () => {
  const f = fixture({ rows: [{ id: 'A' }] }), a = f.owner()
  try {
    assert.deepEqual(f.menus().map(item => item.target).sort(), ['session', 'sessionHeader'], '行菜单与会话头部菜单都注入')
    assert.deepEqual(f.icons().map(entry => entry.key), ['turn-notify.pending'], '菜单图标自注册 keyed slot')
    const [mark] = f.resolveMenu('A')
    assert.equal(mark.label, '标记为待处理')
    assert.equal(mark.icon.key, 'turn-notify.pending')
    mark.run()
    assert.equal(highlighted(f.rows[0]), true, '标记后会话行闪烁')
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--approval'), true, '复用等待审批黄色')
    const [cancel] = f.resolveMenu('A')
    assert.equal(cancel.label, '取消待处理标记')
    cancel.run()
    assert.equal(highlighted(f.rows[0]), false, '取消标记立即撤类')
    assert.equal(f.resolveMenu('A')[0].label, '标记为待处理')
  } finally { a.off() }
})

test('S2 标记当前正在看的会话 Then 聚焦与快照刷新都不清,切走再回来才清', () => {
  const f = fixture({ rows: [{ id: 'A' }], current: 'A', focus: true }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    assert.equal(highlighted(f.rows[0]), true, '标记当前会话立即闪烁')
    f.focus()
    assert.equal(highlighted(f.rows[0]), true, '返回即已读通道不得清除主动标记')
    a.setCurrent('A')
    assert.equal(highlighted(f.rows[0]), true, '宿主快照刷新不得清除主动标记')
    a.setCurrent('B')
    assert.equal(highlighted(f.rows[0]), true, '切走时保留待处理标记')
    a.setCurrent('A')
    assert.equal(highlighted(f.rows[0]), false, '重新打开该会话即视为已处理')
  } finally { a.off() }
})

test('S3 打开其他会话不清标记,行内点击(含菜单触发)不直接清,已读只由当前会话切换驱动', () => {
  const f = fixture({ rows: [{ id: 'A' }, { id: 'B' }], current: 'B', focus: true }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    assert.deepEqual(f.rows.map(highlighted), [true, false])
    f.clickRow(0)
    assert.equal(highlighted(f.rows[0]), true, '行点击不直接清主动标记')
    a.setCurrent('A')
    assert.deepEqual(f.rows.map(highlighted), [false, false], '打开 A 后清除')
  } finally { a.off() }
})

test('S4 通知高亮开关关闭时主动标记仍闪;标记后到达的通知不覆盖黄色', async () => {
  const off = fixture({ rows: [{ id: 'A' }], highlight: false }), a = off.owner()
  try {
    off.resolveMenu('A')[0].run()
    assert.equal(highlighted(off.rows[0]), true, '显式标记不受通知闪烁开关约束')
    await off.notify([{ id: 'n-off', sessionId: 'A', session: '同名', category: 'completed', text: '通知A' }])
    assert.equal(highlighted(off.rows[0]), true)
  } finally { a.off() }
  const on = fixture({ rows: [{ id: 'A' }] }), b = on.owner()
  try {
    on.resolveMenu('A')[0].run()
    await on.notify([{ id: 'n-on', sessionId: 'A', session: '同名', category: 'completed', text: '通知A' }])
    assert.equal(on.rows[0].classList.contains('tn-sess-hl--approval'), true, '通知不得把主动标记降级成完成绿')
    assert.equal(on.rows[0].classList.contains('tn-sess-hl--completed'), false)
  } finally { b.off() }
})

test('S5 运行中的会话标记让位原生状态点但保留标记,运行结束后补挂', async () => {
  const f = fixture({ rows: [{ id: 'A', running: true }] }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    assert.equal(highlighted(f.rows[0]), false, '运行中不叠加脉冲')
    assert.equal(f.mod.__test.sessionHighlights.get('A').manual, true, '标记本身保留')
    f.rows[0].textContent = '同名'
    await f.mutate()
    assert.equal(highlighted(f.rows[0]), true, '运行结束后由观察器补挂')
  } finally { a.off() }
})

test('S6 头部菜单标记子代理身份 When 归结根会话 Then 高亮落在根行', () => {
  const sessionsById = {
    root: { id: 'root', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'root' },
  }
  const f = fixture({ rows: [{ id: 'root' }], sessionsById }), a = f.owner()
  try {
    const [action] = f.resolveMenu('child', 'sessionHeader')
    assert.equal(action.label, '标记为待处理')
    action.run()
    assert.equal(highlighted(f.rows[0]), true)
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], '归属落根会话')
  } finally { a.off() }
})

test('S7 行未渲染 When 标记 Then 不抛错且渲染后由观察器补挂', async () => {
  const f = fixture({ rows: [] }), a = f.owner()
  try {
    assert.doesNotThrow(() => f.resolveMenu('A')[0].run())
    assert.equal(f.mod.__test.sessionHighlights.get('A').manual, true)
    // 行后置渲染:宿主重建 DOM 后的同一行身份,由重应用补齐类
    const late = { key: 'session:A', textContent: '同名', getAttribute: name => name === 'data-row-key' ? 'session:A' : null, classList: { set: new Set(), contains(c) { return this.set.has(c) }, add(...cs) { cs.forEach(c => this.set.add(c)) }, remove(...cs) { cs.forEach(c => this.set.delete(c)) } } }
    Object.defineProperty(late, 'className', { get: () => [...late.classList.set].join(' '), set: value => { late.classList.set.clear(); value.split(' ').filter(Boolean).forEach(c => late.classList.set.add(c)) } })
    f.rows.push(late)
    await f.mutate()
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--approval'), true, '后渲染的行由观察器补挂')
  } finally { a.off() }
})

test('S8 无当前会话(落地页)标记后打开该会话 Then 打开即清', () => {
  const f = fixture({ rows: [{ id: 'A' }], current: null, focus: true }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    assert.equal(highlighted(f.rows[0]), true)
    a.setCurrent('A')
    assert.equal(highlighted(f.rows[0]), false, '无会话状态下的标记在进入该会话时清除')
  } finally { a.off() }
})

test('S9 失焦期间打开被标记的会话 Then 同样打开即清,不依赖聚焦帧', () => {
  const f = fixture({ rows: [{ id: 'A' }, { id: 'B' }], current: 'A' }), a = f.owner()
  try {
    f.resolveMenu('B')[0].run()
    assert.equal(highlighted(f.rows[1]), true)
    a.setCurrent('B')
    assert.equal(highlighted(f.rows[1]), false, '失焦期间切换也算打开')
    assert.equal(highlighted(f.rows[0]), false)
  } finally { a.off() }
})

test('S10 子会话通知在快照补全后并入主动标记 Then 保持审批黄不降级', async () => {
  const sessionsById = {}
  const f = fixture({ rows: [{ id: 'root' }], current: 'other', focus: true, sessionsById }), a = f.owner()
  try {
    f.resolveMenu('root')[0].run()
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--approval'), true)
    await f.notify([{ id: 'n-child', sessionId: 'child', session: '同名', category: 'completed', text: '通知子代理' }])
    Object.assign(sessionsById, {
      other: { id: 'other', retainedBy: { mainView: 1 } },
      root: { id: 'root' },
      child: { id: 'child', origin: 'subagent', parentId: 'root' },
    })
    a.setCurrent('other')
    assert.deepEqual([...f.mod.__test.sessionHighlights.keys()], ['root'], '子会话键归并到根键')
    assert.equal(f.mod.__test.sessionHighlights.get('root').manual, true)
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--approval'), true, '手动标记的分类色优先')
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--completed'), false, '不得被完成通知染色')
  } finally { a.off() }
})

test('S11 通知闪烁开关关闭时宿主重渲染抹类 Then 观察器仍为主动标记补挂', async () => {
  const f = fixture({ rows: [{ id: 'A' }], highlight: false }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    assert.equal(highlighted(f.rows[0]), true)
    f.rows[0].className = 'YDXeBa_sessionRow'
    await f.mutate()
    assert.equal(f.rows[0].classList.contains('tn-sess-hl--approval'), true, '开关关闭不得停掉标记的补挂')
  } finally { a.off() }
})

test('S12 卸载 Then 主动标记条目与行类一并清除', () => {
  const f = fixture({ rows: [{ id: 'A' }] }), a = f.owner()
  f.resolveMenu('A')[0].run()
  assert.equal(highlighted(f.rows[0]), true)
  a.off()
  assert.equal(highlighted(f.rows[0]), false, '卸载后不得残留黄闪')
  assert.equal(f.mod.__test.sessionHighlights.size, 0)
})

test('S13 他窗已处理信号 Then 不清主动标记', () => {
  const f = fixture({ rows: [{ id: 'A' }] }), a = f.owner()
  try {
    f.resolveMenu('A')[0].run()
    f.emit('storage', { key: 'turn-notify:session-handled:A', newValue: String(Date.now()) })
    assert.equal(highlighted(f.rows[0]), true, '通知已读通道不撤销显式标记')
  } finally { a.off() }
})
