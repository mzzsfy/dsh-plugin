// 列表投影通知节流的契约:高频投影帧照常写入投影 store,列表通知按窗口合并;
// 结构帧/baseline 立即通知;形状不符/关闭时保持宿主原行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEFAULT_CONFIG as SHARED_DEFAULT_CONFIG, LIMITS as SHARED_LIMITS, normalizeConfig as sharedNormalizeConfig } from '../src/config.mjs'
import { Config } from '../src/index.js'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

function loadPlugin() {
  let registered
  const window = { __ModuleLoader__: { load: (entry) => { registered = entry } } }
  new Function('window', source)(window)
  return registered.factory(() => { throw new Error('module not registered') })
}

function fakeClock() {
  let now = 0
  let nextId = 0
  const timeouts = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++nextId; timeouts.set(id, { fn, at: now + ms }); return id },
    clearTimeout: (id) => { timeouts.delete(id) },
    advance(ms) {
      const target = now + ms
      while (true) {
        const due = [...timeouts.values()].map((timer) => timer.at).filter((at) => at <= target)
        if (due.length === 0) break
        now = Math.min(...due)
        for (const [id, timer] of [...timeouts]) {
          if (timer.at <= now) {
            timeouts.delete(id)
            timer.fn()
          }
        }
      }
      now = target
    },
    timeoutCount: () => timeouts.size,
  }
}

const drainMicrotasks = async (rounds = 8) => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

function createFakeSessions() {
  const stores = new Map()
  const readAll = () => Object.fromEntries([...stores].map(([id, store]) => [id, store.values()]))
  const notifier = {
    calls: 0,
    snapshots: [],
    markDirty() {
      notifier.calls += 1
      notifier.snapshots.push(readAll())
    },
  }
  const createStore = () => {
    const rows = new Map()
    const anyListeners = new Set()
    const keyListeners = new Map()
    let anyScheduled = false
    const flushAny = () => {
      anyScheduled = false
      for (const listener of [...anyListeners]) listener()
    }
    const notifyKey = (key) => {
      const listeners = keyListeners.get(key)
      if (listeners === undefined) return
      const value = rows.get(key)
      queueMicrotask(() => {
        for (const listener of [...listeners]) listener(value)
      })
    }
    return {
      apply(key, value) {
        rows.set(key, value)
        if (!anyScheduled) {
          anyScheduled = true
          queueMicrotask(flushAny)
        }
        notifyKey(key)
      },
      clear() {
        for (const key of rows.keys()) {
          rows.delete(key)
          notifyKey(key)
        }
        if (!anyScheduled) {
          anyScheduled = true
          queueMicrotask(flushAny)
        }
      },
      get(key) { return rows.get(key) },
      values() { return Object.fromEntries(rows) },
      subscribeAny(listener) {
        anyListeners.add(listener)
        return () => anyListeners.delete(listener)
      },
      subscribeKey(key, listener) {
        let listeners = keyListeners.get(key)
        if (listeners === undefined) {
          listeners = new Set()
          keyListeners.set(key, listeners)
        }
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  }
  const manager = {
    notifier,
    getStore(sessionId) {
      let store = stores.get(sessionId)
      if (store === undefined) {
        store = createStore()
        store.subscribeAny(() => notifier.markDirty())
        stores.set(sessionId, store)
      }
      return store
    },
    applyListBlock(sessionId, values) {
      const store = manager.getStore(sessionId)
      for (const [key, value] of Object.entries(values)) store.apply(key, value)
    },
    handleConnected() {
      for (const store of stores.values()) store.clear()
      notifier.markDirty()
    },
    handleControlFrame(frame) {
      if (frame.type === 'baseline') {
        for (const [sessionId, block] of Object.entries(frame.value.projections)) {
          const store = manager.getStore(sessionId)
          for (const [key, value] of Object.entries(block.values)) store.apply(key, value)
        }
        notifier.markDirty()
        return
      }
      const store = manager.getStore(frame.sessionId)
      for (const change of frame.changes) store.apply(change.key, change.val)
      notifier.markDirty()
    },
  }
  return { sessions: { manager }, manager, notifier }
}

const quietFrame = (changes, sessionId = 's1') => ({ type: 'projection', sessionId, seq: 1, changes })
const structuralFrame = (key, value, sessionId = 's1') => quietFrame([{ key, val: value }], sessionId)

// Given 高频帧连续到达, When 在窗口内, Then 投影立即更新且列表通知被抑制, 窗口结束补一次
test('列表节流_高频帧_即时更新投影_窗口后补通知', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(installed.installed, true)
  const store = manager.getStore('s1')
  let observed
  store.subscribeKey('sessionStats', (value) => { observed = value })
  manager.handleControlFrame(quietFrame([{ key: 'sessionStats', val: { turns: 1 } }]))
  assert.deepEqual(store.get('sessionStats'), { turns: 1 })
  assert.equal(notifier.calls, 0)
  await drainMicrotasks()
  assert.deepEqual(observed, { turns: 1 }, 'useProjection 侧订阅仍按原微任务时机收到新值')
  assert.equal(notifier.calls, 0, 'store.subscribeAny 触发的 markDirty 也被抑制')
  assert.equal(clock.timeoutCount(), 1)
  clock.advance(999)
  await drainMicrotasks()
  assert.equal(notifier.calls, 0)
  clock.advance(1)
  assert.equal(notifier.calls, 1)
  assert.deepEqual(notifier.snapshots.at(-1).s1.sessionStats, { turns: 1 })
  assert.equal(clock.timeoutCount(), 0)
  installed.dispose()
})

// Given 窗口内有连续高频帧, When 中间帧到达, Then 不重置已有定时器, 最终通知携带最后一帧
test('列表节流_连续帧_不重置定时器_不丢最后一帧', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([
    { key: 'tokenUsage', val: { total: 1 } },
    { key: 'usageDashRecentRequests', val: [{ id: 1 }] },
  ]))
  await drainMicrotasks()
  assert.equal(clock.timeoutCount(), 1)
  clock.advance(600)
  manager.handleControlFrame(quietFrame([
    { key: 'tokenUsage', val: { total: 2 } },
    { key: 'usageDashModelUsage', val: [{ id: 2 }] },
  ]))
  await drainMicrotasks()
  assert.equal(clock.timeoutCount(), 1, '连续帧不新建或重置定时器')
  clock.advance(399)
  await drainMicrotasks()
  assert.equal(notifier.calls, 0, '原窗口未结束前不通知')
  manager.handleControlFrame(quietFrame([{ key: 'tokenUsage', val: { total: 3 } }]))
  await drainMicrotasks()
  clock.advance(1)
  assert.equal(notifier.calls, 1, '窗口到点只补发一次通知')
  assert.deepEqual(notifier.snapshots.at(-1).s1.tokenUsage, { total: 3 }, '合并通知看到最后一帧的值')
  installed.dispose()
})

// Given 结构键或 baseline, When 到达, Then 立即通知并取消待触发的尾随定时器
test('列表节流_结构帧与baseline_立即通知并取消尾随', async () => {
  const plugin = loadPlugin()
  for (const key of plugin.__test.LIST_PROJECTION_STRUCTURAL_KEYS) {
    const clock = fakeClock()
    const { sessions, manager, notifier } = createFakeSessions()
    const installed = plugin.__test.installListProjectionQuiet({
      sessions,
      options: { enabled: true, windowMs: 1000 },
      timers: clock,
    })
    manager.handleControlFrame(structuralFrame(key, { changed: key }))
    assert.equal(notifier.calls, 1, `结构键 ${key} 应同步立即通知`)
    await drainMicrotasks()
    assert.equal(notifier.calls, 1, `结构键 ${key} 的 store 微任务不再重复通知`)
    assert.equal(clock.timeoutCount(), 0)
    installed.dispose()
  }
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([{ key: 'timeline', val: [1] }]))
  await drainMicrotasks()
  assert.equal(notifier.calls, 0)
  assert.equal(clock.timeoutCount(), 1)
  manager.handleControlFrame(structuralFrame('title', '新标题'))
  assert.equal(clock.timeoutCount(), 0, '结构帧取消待触发的定时器')
  assert.equal(notifier.calls, 1)
  await drainMicrotasks()
  const afterStructural = notifier.calls
  clock.advance(5000)
  await drainMicrotasks()
  assert.equal(notifier.calls, afterStructural, '取消后不再补发原高频通知')
  installed.dispose()

  const baselineClock = fakeClock()
  const baseline = createFakeSessions()
  const baselineInstalled = plugin.__test.installListProjectionQuiet({
    sessions: baseline.sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: baselineClock,
  })
  baseline.manager.handleControlFrame(quietFrame([{ key: 'contextPressure', val: 0.5 }]))
  await drainMicrotasks()
  assert.equal(baseline.notifier.calls, 0)
  assert.equal(baselineClock.timeoutCount(), 1)
  baseline.manager.handleControlFrame({ type: 'baseline', value: { projections: { s1: { asOfSeq: 1, values: { title: '基线' } } } } })
  assert.equal(baselineClock.timeoutCount(), 0)
  assert.equal(baseline.notifier.calls, 1)
  assert.equal(baseline.manager.getStore('s1').get('title'), '基线')
  await drainMicrotasks()
  assert.equal(baseline.notifier.calls, 1, 'baseline 的 store 微任务不再重复通知')
  baselineInstalled.dispose()
})

// Given 多会话 baseline, When 播种所有投影 store, Then 所有 subscribeAny 回调合并为一次立即通知
test('列表节流_baseline多会话_只通知一次', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  const projections = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
    `s${index}`,
    { asOfSeq: 1, values: { sessionStats: { turns: index }, title: `标题 ${index}` } },
  ]))
  manager.handleControlFrame({ type: 'baseline', value: { projections } })
  assert.equal(notifier.calls, 1, 'baseline 同步只通知一次')
  await drainMicrotasks()
  assert.equal(notifier.calls, 1, '所有会话 store 的 subscribeAny 微任务不再逐会话刷新')
  for (const index of Array.from({ length: 8 }, (_, value) => value)) {
    assert.deepEqual(manager.getStore(`s${index}`).get('sessionStats'), { turns: index })
    assert.equal(manager.getStore(`s${index}`).get('title'), `标题 ${index}`)
  }
  assert.equal(clock.timeoutCount(), 0)
  installed.dispose()
})

// Given 列表响应批量应用多会话投影, When 同一任务内连续 applyListBlock, Then 微任务回调合并为一次通知
test('列表节流_批量应用列表投影_合并微任务通知', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  for (let index = 0; index < 8; index += 1) {
    manager.applyListBlock(`s${index}`, { sessionStats: { turns: index }, title: `标题 ${index}` })
  }
  assert.equal(notifier.calls, 0, '批量应用期间不逐会话通知')
  await drainMicrotasks()
  assert.equal(notifier.calls, 1, '微任务传播结束后只通知一次')
  assert.deepEqual(notifier.snapshots.at(-1).s7.sessionStats, { turns: 7 })
  installed.dispose()
})

// Given 页面重连会清空所有投影 store, When handleConnected 执行, Then 清除回调合并为一次立即通知并取消尾随
test('列表节流_重连清空投影_合并微任务通知', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  for (let index = 0; index < 8; index += 1) manager.getStore(`s${index}`).apply('sessionStats', { turns: index })
  await drainMicrotasks()
  notifier.calls = 0
  notifier.snapshots.length = 0
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([{ key: 'sessionStats', val: { turns: 99 } }], 's0'))
  await drainMicrotasks()
  assert.equal(notifier.calls, 0)
  assert.equal(clock.timeoutCount(), 1)
  manager.handleConnected()
  assert.equal(notifier.calls, 1, '重连清空同步只通知一次')
  assert.equal(clock.timeoutCount(), 0, '重连取消旧的高频尾随定时器')
  await drainMicrotasks()
  assert.equal(notifier.calls, 1, '各会话 store 的微任务不再重复通知')
  assert.equal(Object.keys(notifier.snapshots.at(-1)).length, 8)
  for (const values of Object.values(notifier.snapshots.at(-1))) assert.deepEqual(values, {}, '清除后的列表快照不再含旧投影')
  installed.dispose()
})

// Given 一帧同时含结构键与高频键, When 应用, Then 整帧按结构帧立即通知
test('列表节流_混合帧_整帧立即通知', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([
    { key: 'sessionStats', val: { turns: 2 } },
    { key: 'inbox', val: [] },
    { key: 'contextBreakdown', val: {} },
  ]))
  assert.equal(notifier.calls, 1)
  assert.equal(clock.timeoutCount(), 0)
  assert.deepEqual(manager.getStore('s1').get('sessionStats'), { turns: 2 })
  await drainMicrotasks()
  assert.equal(notifier.calls, 1, '混合帧的 store 微任务不再重复通知')
  installed.dispose()
})

// Given 未知投影键, When 到达, Then 默认按高频处理而不延迟结构判断
test('列表节流_未知键_默认按高频处理', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([{ key: 'futureProjection', val: 1 }]))
  await drainMicrotasks()
  assert.equal(notifier.calls, 0)
  assert.equal(clock.timeoutCount(), 1)
  clock.advance(1000)
  assert.equal(notifier.calls, 1)
  installed.dispose()
})

// Given 同一 tick 高频帧后紧跟结构帧, When 应用, Then 结构帧不被前帧抑制
test('列表节流_同tick结构帧_不被抑制', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([{ key: 'sessionStats', val: { turns: 1 } }]))
  manager.handleControlFrame(structuralFrame('title', '立即'))
  assert.equal(notifier.calls, 1)
  assert.equal(clock.timeoutCount(), 0)
  await drainMicrotasks()
  assert.equal(notifier.calls, 1, '同 tick 结构帧在微任务后仍只通知一次')
  clock.advance(5000)
  await drainMicrotasks()
  assert.equal(clock.timeoutCount(), 0)
  installed.dispose()
})

// Given 已安装且有在途窗口定时器, When dispose, Then 还原原方法并清定时器, 可再次安装
test('列表节流_卸载_还原并清定时器', async () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const originalHandle = manager.handleControlFrame
  const originalMarkDirty = notifier.markDirty
  const originalApplyListBlock = manager.applyListBlock
  const originalHandleConnected = manager.handleConnected
  const installed = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  manager.handleControlFrame(quietFrame([{ key: 'tokenUsage', val: 1 }]))
  await drainMicrotasks()
  assert.equal(clock.timeoutCount(), 1)
  installed.dispose()
  assert.equal(manager.handleControlFrame, originalHandle)
  assert.equal(notifier.markDirty, originalMarkDirty)
  assert.equal(manager.applyListBlock, originalApplyListBlock)
  assert.equal(manager.handleConnected, originalHandleConnected)
  assert.equal(clock.timeoutCount(), 0)
  assert.equal(manager[Symbol.for('@mzzsfy/dsh-bug-perf/list-projection-quiet')], undefined)
  installed.dispose()
  manager.handleControlFrame(quietFrame([{ key: 'tokenUsage', val: 2 }]))
  assert.ok(notifier.calls >= 1, '卸载后恢复宿主立即通知')
  clock.advance(5000)
  await drainMicrotasks()
  const callsAfterDispose = notifier.calls
  clock.advance(5000)
  await drainMicrotasks()
  assert.equal(notifier.calls, callsAfterDispose)
  const again = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(again.installed, true)
  again.dispose()
})

// Given 同一 manager 已安装, When 重复安装, Then 幂等且不叠加包装
test('列表节流_重复安装_幂等', () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager } = createFakeSessions()
  const first = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(first.installed, true)
  const wrappedHandle = manager.handleControlFrame
  const second = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(second.installed, false)
  assert.equal(second.reason, 'already installed')
  assert.equal(manager.handleControlFrame, wrappedHandle)
  first.dispose()
})

// Given 服务或形状缺失, When 安装, Then 记录原因且不改宿主对象
test('列表节流_形状缺失_fail-open', () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const missing = [
    undefined,
    {},
    { manager: {} },
    { manager: { handleControlFrame() {} } },
    { manager: { handleControlFrame() {}, notifier: {} } },
  ]
  for (const sessions of missing) {
    const result = plugin.__test.installListProjectionQuiet({
      sessions,
      options: { enabled: true, windowMs: 1000 },
      timers: clock,
    })
    assert.equal(result.installed, false)
    assert.equal(typeof result.reason, 'string')
    assert.ok(result.reason.length > 0)
  }
  const noHandle = { manager: { notifier: { markDirty() {} } } }
  const noHandleResult = plugin.__test.installListProjectionQuiet({ sessions: noHandle, options: { enabled: true, windowMs: 1000 }, timers: clock })
  assert.equal(noHandleResult.installed, false)
  assert.equal(noHandle.manager.handleControlFrame, undefined)
  const noNotifier = { manager: { handleControlFrame() {} } }
  const noNotifierResult = plugin.__test.installListProjectionQuiet({ sessions: noNotifier, options: { enabled: true, windowMs: 1000 }, timers: clock })
  assert.equal(noNotifierResult.installed, false)
  assert.equal(noNotifier.manager.notifier, undefined)
  const block = { manager: { handleControlFrame() {}, notifier: Object.freeze({ markDirty() {} }) } }
  const originalBlockHandle = block.manager.handleControlFrame
  const blocked = plugin.__test.installListProjectionQuiet({ sessions: block, options: { enabled: true, windowMs: 1000 }, timers: clock })
  assert.equal(blocked.installed, false)
  assert.equal(blocked.reason, 'manager methods not writable')
  assert.equal(block.manager.handleControlFrame, originalBlockHandle)
  assert.equal(block.manager[Symbol.for('@mzzsfy/dsh-bug-perf/list-projection-quiet')], undefined)
  const core = createFakeSessions()
  delete core.manager.applyListBlock
  delete core.manager.handleConnected
  const coreResult = plugin.__test.installListProjectionQuiet({
    sessions: core.sessions,
    options: { enabled: true, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(coreResult.installed, true, '可选批量入口缺失时仍保留控制帧节流')
  coreResult.dispose()
})

// Given 开关关闭, When 安装, Then 不包装且保持宿主原方法
test('列表节流_关闭_不安装', () => {
  const plugin = loadPlugin()
  const clock = fakeClock()
  const { sessions, manager, notifier } = createFakeSessions()
  const originalHandle = manager.handleControlFrame
  const originalMarkDirty = notifier.markDirty
  const result = plugin.__test.installListProjectionQuiet({
    sessions,
    options: { enabled: false, windowMs: 1000 },
    timers: clock,
  })
  assert.equal(result.installed, false)
  assert.equal(result.reason, 'disabled')
  assert.equal(manager.handleControlFrame, originalHandle)
  assert.equal(notifier.markDirty, originalMarkDirty)
  assert.equal(clock.timeoutCount(), 0)
})

// Given 新增配置节, When 归一化与默认值读取, Then 客户端/共享/schema/README 同步且旧配置缺字段回落默认
test('列表节流_配置默认值与文档同步', () => {
  const plugin = loadPlugin()
  const expected = { enabled: true, windowMs: 1000 }
  assert.deepEqual(plugin.__test.DEFAULT_CONFIG.listProjectionQuiet, expected)
  assert.deepEqual(SHARED_DEFAULT_CONFIG.listProjectionQuiet, expected)
  assert.deepEqual(plugin.__test.normalizeConfig(undefined).listProjectionQuiet, expected)
  assert.deepEqual(sharedNormalizeConfig(undefined).listProjectionQuiet, expected)
  assert.deepEqual(sharedNormalizeConfig({ listProjectionQuiet: { enabled: false } }).listProjectionQuiet, { enabled: false, windowMs: 1000 })
  assert.equal(sharedNormalizeConfig({ listProjectionQuiet: { enabled: 'off' } }).listProjectionQuiet.enabled, true)
  assert.equal(sharedNormalizeConfig({ listProjectionQuiet: { windowMs: 0 } }).listProjectionQuiet.windowMs, expected.windowMs)
  assert.equal(sharedNormalizeConfig({ listProjectionQuiet: { windowMs: 999999 } }).listProjectionQuiet.windowMs, SHARED_LIMITS.listProjectionQuiet.windowMs.max)
  assert.deepEqual(plugin.__test.normalizeConfig({ listProjectionQuiet: { enabled: false, windowMs: 250 } }).listProjectionQuiet, { enabled: false, windowMs: 250 })
  assert.deepEqual(plugin.__test.LIMITS.listProjectionQuiet, SHARED_LIMITS.listProjectionQuiet)
  assert.deepEqual(Config.dict.listProjectionQuiet({}), expected)
  assert.match(readme, /listProjectionQuiet:/)
  assert.match(readme, /`listProjectionQuiet\.enabled`/)
  assert.match(readme, /`listProjectionQuiet\.windowMs`/)
  const section = plugin.__test.UI_SECTIONS.find((item) => item.key === 'listProjectionQuiet')
  assert.ok(section !== undefined)
  assert.equal(section.fields[0].name, 'windowMs')
})
