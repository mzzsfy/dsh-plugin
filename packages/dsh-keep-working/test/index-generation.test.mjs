// 真实 apply 探针:设置重建打断在途扫描时,新代必须能重新接管旧代登记/物化的会话。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import { Context } from '@deepseek-ai/cordis'

import { apply, __test, PROMPT_TEXT } from '../src/index.js'
import { recoveryJournal } from '../src/recovery-journal.mjs'

const FIBER_ACTIVE = 2
const FIBER_UNLOADING = 5
const FIBER_UID = 1

function createClock(start = 1_000_000) {
  let now = start
  let nextId = 0
  const timers = new Map()
  return {
    timers,
    now: () => now,
    setTimeout(fn, ms) {
      const id = (nextId += 1)
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    async runNext() {
      const [id, timer] = timers.entries().next().value
      timers.delete(id)
      now += timer.ms
      await timer.fn()
      return timer.ms
    },
    advance(ms) {
      now += ms
    },
  }
}

const events = [
  { seq: 1, time: 1_000_000, type: 'turn/start', data: { turn: 1 } },
  {
    seq: 2,
    time: 1_000_000,
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '还没结案' }] }, stream: [] },
  },
]

const observation = () => ({ header: { id: 's1' }, events, [Symbol.dispose]() {} })

function createHarness(hooks = {}, shared = {}) {
  const home = shared.home ?? mkdtempSync(join(tmpdir(), 'keep-working-generation-'))
  const clock = shared.clock ?? createClock()
  const effects = []
  const listeners = new Map()
  const warnings = []
  const sections = new Map()
  const routes = new Map()
  const agents = shared.agents ?? new Map()
  let volatileGraceMs = 1_000
  const followups = shared.followups ?? []
  const state = shared.state ?? { observeCalls: 0, resumeCalls: 0, listCalls: 0, statCalls: 0 }

  const makeAgent = () => ({
    status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    followup(message) {
      if (hooks.followup !== undefined) return hooks.followup(message, state)
      followups.push(message)
    },
    steer(message) {
      if (hooks.followup !== undefined) return hooks.followup(message, state)
      followups.push(message)
    },
  })
  const persistence = typeof hooks.sessionPersistence === 'function'
    ? hooks.sessionPersistence({ state })
    : hooks.sessionPersistence
  const pushEffect = (factory) => {
    const dispose = factory()
    if (typeof dispose === 'function') effects.push(dispose)
    return dispose
  }
  const systemPrompt = hooks.systemPrompt ?? {
    section(section) {
      sections.set(section.name, section.text)
      return () => { sections.delete(section.name) }
    },
    getSectionOrder: () => 0,
  }
  const sessionQuery = {
    listSessions: async () => {
      state.listCalls += 1
      if (hooks.listSessions !== undefined) return hooks.listSessions({ state })
      return [{ header: { id: 's1' }, events }]
    },
    ...(hooks.withoutObserve ? {} : {
      observeSession: async (sessionId) => {
        state.observeCalls += 1
        if (hooks.observe !== undefined) return hooks.observe({ state, sessionId })
        return observation()
      },
    }),
  }
  const ctx = {
    logger: { info() {}, warn(message) { warnings.push(message) }, error() {} },
    agents: {
      get: (sessionId) => agents.get(sessionId),
      resume: async (args) => {
        state.resumeCalls += 1
        if (hooks.resume !== undefined) return hooks.resume(args, { agents, makeAgent, state })
        agents.set(args.resumeSessionId, makeAgent())
        return undefined
      },
      list: () => [...agents.keys()],
    },
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => { if (listeners.get(event) === handler) listeners.delete(event) }
    },
    effect: pushEffect,
    fiber: { state: FIBER_ACTIVE, uid: FIBER_UID },
    get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'sessionPersistence') return persistence
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      if (name === 'systemPrompt') return systemPrompt
      if (name === 'settings') return hooks.settings
      return undefined
    },
    inject: (names, callback) => {
      callback({
        effect: pushEffect,
        on: () => () => {},
        settings: undefined,
        tools: { register: () => () => {} },
        webServer: {
          register(route) {
            routes.set(route.path, route)
            return () => { routes.delete(route.path) }
          },
        },
      })
    },
  }

  function disposeEffects() {
    for (const dispose of effects.splice(0).reverse()) dispose()
  }

  return {
    agents,
    state,
    followups,
    clock,
    listeners,
    warnings,
    sections,
    routes,
    home,
    ctx,
    async start(config = {}, startPlugin = apply) {
      ctx.fiber.state = FIBER_ACTIVE
      ctx.fiber.uid ??= FIBER_UID
      await startPlugin(ctx, { scanOnBoot: true, freshMs: 120_000, graceMs: { get: () => volatileGraceMs }, ...config })
    },
    changeGrace() {
      volatileGraceMs += 1
      listeners.get('loader/volatile-update')()
    },
    restart() {
      ctx.fiber.state = FIBER_UNLOADING
      disposeEffects()
    },
    dispose() {
      ctx.fiber.uid = null
      ctx.fiber.state = FIBER_UNLOADING
      disposeEffects()
    },
  }
}

async function withGlobals(harness, fn) {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = harness.home
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realNow = Date.now
  globalThis.setTimeout = harness.clock.setTimeout
  globalThis.clearTimeout = harness.clock.clearTimeout
  Date.now = harness.clock.now
  try {
    return await fn()
  } finally {
    harness.dispose()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    Date.now = realNow
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
}

test('真实 Cordis 在重启和终卸的效果清理中均为 UNLOADING，仅终卸清空 uid', async () => {
  const root = new Context()
  const disposals = []
  const fiber = root.plugin((ctx) => {
    ctx.effect(() => () => { disposals.push([ctx.fiber.state, ctx.fiber.uid]) })
  }).ctx.fiber
  await fiber.await()
  const uid = fiber.uid
  assert.equal(typeof uid, 'number')
  await fiber.restart()
  await fiber.dispose()
  assert.deepEqual(disposals, [[FIBER_UNLOADING, uid], [FIBER_UNLOADING, null]])
})

for (const replace of [true, false]) test(`真实 Cordis：${replace ? '先删除模块再重装' : '普通终卸后重装'}的待唤醒交接`, async () => {
  const history = []
  const h = createHarness({ observe: () => ({ ...observation(), events: [...history] }) })
  const root = new Context()
  root.provide('agents', h.ctx.agents)
  for (const service of ['systemPrompt', 'sessionQuery', 'workspaceRegistry']) root.provide(service, h.ctx.get(service))
  const config = { scanOnBoot: false, pauseWhenOffline: false }
  const plugin = ctx => apply(ctx, config)
  const session = { id: 's1', header: { id: 's1' }, get seq() { return history.length } }
  const job = { id: 'job', source: { kind: 'tool-jobs', form: 'notice' } }
  const inbox = { nextStep: [job], nextTurn: [], remove(id) { assert.equal(inbox.nextStep.pop().id, id) } }
  const agent = { session, status: 'idle', inbox, runMaintenance: task => task(new AbortController().signal),
    steer(message) { h.followups.push(message); inbox.nextStep.push(message) } }
  h.agents.set('s1', agent)
  await withGlobals(h, async () => {
    const old = root.plugin(plugin).ctx.fiber
    await old.await()
    const emit = (type, data) => {
      const event = { seq: history.length, time: h.clock.now(), type, data }
      history.push(event)
      root.emit('session/event', session, event)
    }
    emit('turn/start', { turn: 1 })
    emit('step/start', { turn: 1, step: 1 })
    emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [job] })
    emit('turn/end', { turn: 1, reason: { kind: 'error' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.clock.timers.size, 1)
    if (replace) { root.registry.delete(plugin); await old.await() }
    else await old.dispose()
    assert.equal(h.clock.timers.size, 0)
    const fresh = root.plugin(ctx => apply(ctx, config)).ctx.fiber
    try {
      await fresh.await()
      for (let i = 0; i < 5 && h.clock.timers.size; i++) await h.clock.runNext()
      assert.deepEqual(h.followups.map(m => m.source.kind), replace ? ['keep-working:error-wake'] : [])
    } finally {
      await fresh.dispose()
    }
  })
})

test('真实 Cordis 终卸撤销旧代拥有的 resume，新实例重新物化', async () => {
  const root = new Context()
  // AgentRegistry.resume 的事务和 live handle 都由调用侧 Cordis context 持有。
  const harness = createHarness({
    resume: (args, { agents, makeAgent, state }) => {
      if (state.resumeCalls === 1) {
        return new Promise((_resolve, reject) => {
          owner.effect(() => () => { reject(new Error('resume owner 已卸载')) })
          resumeStarted()
        })
      }
      const agent = makeAgent()
      agents.set(args.resumeSessionId, agent)
      owner.effect(() => () => { agents.delete(args.resumeSessionId) })
    },
  })
  let owner
  let resumeStarted
  const started = new Promise((resolve) => { resumeStarted = resolve })
  root.provide('agents', harness.ctx.agents)
  for (const name of ['systemPrompt', 'sessionQuery', 'workspaceRegistry']) {
    root.provide(name, harness.ctx.get(name))
  }
  const mount = () => root.plugin((ctx) => {
    owner = ctx
    return apply(ctx, { scanOnBoot: true, freshMs: 120_000 })
  }).ctx.fiber

  await withGlobals(harness, async () => {
    const oldFiber = mount()
    await oldFiber.await()
    const oldScan = harness.clock.runNext()
    await started
    await oldFiber.dispose()
    await oldScan
    assert.equal(__test.streams(harness.home), undefined)
    assert.equal(harness.followups.length, 0)

    const newFiber = mount()
    try {
      await newFiber.await()
      await harness.clock.runNext()
      assert.equal(harness.state.resumeCalls, 2)
      assert.equal(harness.followups.length, 1)
    } finally {
      await newFiber.dispose()
    }
  })
})

async function assertDisabled(harness, warning, startPlugin) {
  await withGlobals(harness, async () => {
    await harness.start({}, startPlugin)
    assert.equal(harness.sections.size, 0)
    assert.equal(harness.routes.size, 0)
    assert.equal(harness.listeners.size, 0)
    assert.equal(harness.clock.timers.size, 0)
    assert.equal(__test.streams(harness.home), undefined)
    assert.equal(harness.warnings.length, 1)
    assert.match(harness.warnings[0], warning)
  })
}

test('宿主没有 observeSession 时，即使提供会话列表也干净停用', async () => {
  await assertDisabled(createHarness({ withoutObserve: true }), /observeSession.*停用/)
})

test('LLM 模块成功加载但消息构造器不可调用时干净停用', async () => {
  register(`data:text/javascript,${encodeURIComponent(`
    export function resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-llm' && context.parentURL?.endsWith('?bad-message-constructor')) {
        return { url: 'data:text/javascript,export const createUserMessage = 0', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    }
  `)}`)
  const { apply: applyWithInvalidConstructor } = await import('../src/index.js?bad-message-constructor')
  await assertDisabled(createHarness(), /消息构造器不可用,插件停用$/, applyWithInvalidConstructor)
})

test('插件启动时向宿主注册完整的结案提示', async () => {
  const harness = createHarness()
  await withGlobals(harness, async () => {
    await harness.start({ scanOnBoot: false })
    assert.equal(harness.sections.get('keep-working:closure'), PROMPT_TEXT)
  })
})

test('设置重建启动扫描时，已排实时恢复仍投递且后续回合使用新设置', async () => {
  let value = { continueTextInterrupted: '旧设置', graceMs: 10, cooldownMs: 0 }
  const harness = createHarness({ settings: { describe: () => [{ ns: 'keep-working', value }] } })
  const session = { id: 's1', header: { id: 's1' } }
  const turnEnd = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'interrupted' } } })
  await withGlobals(harness, async () => {
    harness.agents.set(session.id, { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => harness.followups.push(message) })
    await harness.start({ scanOnBoot: false, pauseWhenOffline: false })
    await harness.listeners.get('session/event')(session, turnEnd(1))
    assert.equal(harness.clock.timers.size, 1, '第一轮已经安排实时恢复')

    value = { ...value, continueTextInterrupted: '新设置' }
    harness.listeners.get('loader/volatile-update')()
    await Promise.resolve()
    assert.equal(harness.clock.timers.size, 1, '设置更新不得丢掉已排恢复')
    assert.equal(await harness.clock.runNext(), 10)

    await harness.listeners.get('session/event')(session, turnEnd(2))
    await harness.clock.runNext()
    assert.deepEqual(harness.followups.map((message) => message.content[0].text), ['旧设置', '新设置'])
  })
})

test('未结案的实时补发在插件代码重新加载后仍发送一次', async () => {
  const end = { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'CUSTOM_UNHANDLED', message: 'reload fixture' } } } }
  const harness = createHarness({ observe: () => ({ ...observation(), events: [...events, end] }) })
  const session = { id: 's1', header: { id: 's1' }, seq: 4 }
  const config = { scanOnBoot: false, pauseWhenOffline: false, graceMs: 10, cooldownMs: 0, continueText: '[keepWork] 继续' }
  await withGlobals(harness, async () => {
    harness.agents.set(session.id, { session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: (message) => harness.followups.push(message) })
    await harness.start(config)
    await harness.listeners.get('session/event')(session, end)
    harness.restart()
    const replacement = await import('../src/index.js?pending-real-reload')
    await harness.start(config, replacement.apply)
    while (harness.clock.timers.size) await harness.clock.runNext()
    assert.deepEqual(harness.followups.map((message) => message.content[0].text), ['[keepWork] 继续'])
  })
})

test('重叠热更先接管未确认回执，不发送第二条补发', async () => {
  const end = { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } }
  const history = [...events, end]
  const session = { id: 's1', header: { id: 's1' }, get seq() { return history.at(-1).seq + 1 } }
  const hooks = { observe: () => ({ header: session.header, events: [...history] }) }
  const oldGen = createHarness(hooks)
  const newGen = createHarness(hooks, oldGen)
  const config = { scanOnBoot: false, pauseWhenOffline: false, graceMs: 10, cooldownMs: 0 }
  await withGlobals(oldGen, async () => {
    oldGen.agents.set(session.id, { session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup(message) {
      oldGen.followups.push(message)
      history.push({ seq: session.seq, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } })
      throw new Error('admitted; wake unknown')
    } })
    await oldGen.start(config)
    await oldGen.listeners.get('session/event')(session, end)
    await oldGen.clock.runNext()
    try {
      await newGen.start(config)
      for (let i = 0; i < 5 && newGen.clock.timers.size; i += 1) await newGen.clock.runNext()
      assert.equal(oldGen.followups.length, 1)
      assert.equal(newGen.clock.timers.size, 0)
    } finally {
      newGen.dispose()
    }
  })
})

test('冷扫首投已被宿主收录但未开回合，重新加载不重复唤醒', async () => {
  const end = { seq: 3, time: 1_000_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } }
  const history = [...events, end]
  let value = {}
  const harness = createHarness({
    observe: () => ({ ...observation(), events: [...history] }),
    settings: { describe: () => [{ ns: 'keep-working', value }] },
  })
  await withGlobals(harness, async () => {
    harness.agents.set('s1', { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup(message) {
      harness.followups.push(message)
      history.push({ seq: 4, time: harness.clock.now(), type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, inserted: [message] } })
    }, steer(message) { harness.followups.push(message) } })
    const config = { pauseWhenOffline: false }
    await harness.start(config)
    await harness.clock.runNext()
    assert.equal(harness.followups.length, 1)
    value = { paused: true }
    harness.listeners.get('loader/volatile-update')()
    await Promise.resolve()
    assert.equal(harness.clock.timers.size, 0)
    harness.restart()
    await harness.start(config)
    value = { paused: false }
    harness.listeners.get('loader/volatile-update')()
    await Promise.resolve()
    for (let i = 0; i < 8 && harness.clock.timers.size; i += 1) await harness.clock.runNext()
    assert.equal(harness.followups.length, 1)
    assert.equal(harness.clock.timers.size, 0)
  })
})

for (const cancelled of [true, false]) test(`恢复边界：旧${cancelled ? '暂停' : '普通'}回执不遮住冷扫发现的新失败回合`, async () => {
  const end = { seq: 4, time: 1_000_000, type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } }
  const history = [...events, { seq: 3, time: 1_000_000, type: 'turn/start', data: { turn: 2 } }, end]
  const h = createHarness({ observe: () => ({ ...observation(), events: history }) })
  await withGlobals(h, async () => {
    recoveryJournal(h.home, () => {}).put({ id: 's1', seq: 1, turn: 1, open: true, cancelled, dueAt: h.clock.now() + 300_000 })
    await h.start({ pauseWhenOffline: false })
    // 模拟宿主恢复记录的观察迟到，先让冷扫拿到新尾态。
    const [receipt] = h.clock.timers
    const [receiptId, timer] = receipt
    h.clock.timers.delete(receiptId)
    h.clock.timers.set(receiptId, timer)
    await h.clock.runNext()
    assert.equal(h.followups.length, 1)
    assert.equal(h.clock.timers.size, 0, '新尾态认领后取消旧回执的到期回调')
  })
})

for (const change of ['重载', '观察中换代', '暂停', '原消息撤回', '旧代理被替换', '终卸']) {
  test(`恢复边界：报错唤醒等待期间${change}，只在原代理和原队列接管`, async () => {
    const history = []
    const h = createHarness({ observe: () => ({ ...observation(), events: [...history] }) })
    const session = { id: 's1', header: { id: 's1' }, get seq() { return history.length } }
    const report = { id: 'job', source: { kind: 'subagent-settled', form: 'notice' } }
    const inbox = { nextStep: [report], nextTurn: [], remove(id) { assert.equal(inbox.nextStep.pop().id, id) } }
    const agent = { session, status: 'idle', inbox, runMaintenance: task => task(new AbortController().signal),
      steer(message) { h.followups.push(message); inbox.nextStep.push(message) } }
    h.agents.set(session.id, agent)
    const emit = (type, data) => {
      const event = { seq: history.length, time: h.clock.now(), type, data }
      history.push(event)
      return h.listeners.get('session/event')?.(session, event)
    }
    await withGlobals(h, async () => {
      const config = { scanOnBoot: false, pauseWhenOffline: false }
      await h.start(config)
      emit('turn/start', { turn: 1 })
      emit('step/start', { turn: 1, step: 1 })
      emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [report] })
      const ended = emit('turn/end', { turn: 1, reason: { kind: 'error' } })
      if (change !== '观察中换代') await ended
      if (change === '终卸') h.dispose()
      else h.restart()
      if (change === '旧代理被替换') h.agents.set(session.id, { ...agent })
      if (change === '原消息撤回') {
        inbox.nextStep.pop()
        emit('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
      }
      await h.start({ ...config, paused: change === '暂停' })
      await ended
      for (let i = 0; i < 6 && h.clock.timers.size; i++) await h.clock.runNext()
      assert.deepEqual(h.followups.map(m => m.source.kind), ['重载', '观察中换代'].includes(change) ? ['keep-working:error-wake'] : [])
      assert.equal(h.clock.timers.size, 0)
    })
  })
}

test('普通设置更新不会重开已经收工的冷启动扫描', async () => {
  let value = {}
  const harness = createHarness({ settings: { describe: () => [{ ns: 'keep-working', value }] } })
  await withGlobals(harness, async () => {
    mkdirSync(join(harness.home, 'sessions'))
    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.clock.timers.size, 0, '权威空目录已经扫完')

    value = { graceMs: 15_000 }
    harness.listeners.get('loader/volatile-update')()
    await Promise.resolve()
    assert.equal(harness.clock.timers.size, 0, '普通设置更新不得重开已经结束的扫描')
  })
})

for (const initial of [{ scanOnBoot: false }, { paused: true }]) {
  test(`设置恢复扫描开关时重新排冷启动扫描: ${JSON.stringify(initial)}`, async () => {
    let value = initial
    const harness = createHarness({ settings: { describe: () => [{ ns: 'keep-working', value }] } })
    await withGlobals(harness, async () => {
      await harness.start()
      assert.equal(harness.clock.timers.size, 0)

      value = { scanOnBoot: true, paused: false }
      harness.listeners.get('loader/volatile-update')()
      await Promise.resolve()
      await harness.clock.runNext()
      assert.equal(harness.followups.length, 1)
    })
  })
}

test('冷启动扫描给已安排宽限期的实时恢复让路', async () => {
  const session = { id: 's1', header: { id: 's1' } }
  const harness = createHarness()
  await withGlobals(harness, async () => {
    harness.agents.set(session.id, {
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      followup: (message) => harness.followups.push(message),
    })
    await harness.start({ graceMs: 15_000, pauseWhenOffline: false, continueTextInterrupted: '依实时宽限期恢复' })
    await harness.listeners.get('session/event')(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } })

    assert.equal(await harness.clock.runNext(), 5_000, '冷扫描先于实时宽限期到点')
    assert.equal(harness.followups.length, 0, '冷扫描不能提前投递')
    assert.equal(await harness.clock.runNext(), 15_000)
    assert.deepEqual(harness.followups.map((message) => message.content[0].text), ['依实时宽限期恢复'])
  })
})

test('设置重建打断观察在途: 新代重新扫描并恢复同一会话', async () => {
  let resolveObserve
  let observeStarted
  const observeStartedPromise = new Promise((resolve) => { observeStarted = resolve })
  const pendingObservation = new Promise((resolve) => { resolveObserve = resolve })
  const harness = createHarness({
    observe: () => {
      observeStarted()
      return pendingObservation
    },
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await observeStartedPromise
    harness.changeGrace()
    await Promise.resolve()
    resolveObserve(observation())
    await firstScan

    assert.equal(harness.clock.timers.size > 0, true, '新代必须重新排启动扫描')
    await harness.clock.runNext()
    assert.equal(harness.state.observeCalls, 2, '新代不得沿用旧代 seen 短路')
    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.followups.length, 1)
  })
})

test('设置重建打断 resume 在途: 已物化 agent 由新代补投恢复消息', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.changeGrace()
    await Promise.resolve()
    resolveResume()
    await firstScan
    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.followups.length, 0, '旧代不得越过换代继续投递')

    await harness.clock.runNext()
    assert.equal(harness.followups.length, 1, '新代必须补投已物化 agent 的恢复消息')
  })
})

test('新代扫到空目录时仍等待旧代在途 resume', async () => {
  let finishResume
  let resumeStarted
  const started = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    sessionPersistence: { stat: async (id) => ({ header: { id }, eventCount: 1 }) },
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      finishResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
      resumeStarted()
    }),
  })
  await withGlobals(harness, async () => {
    const sessionDir = join(harness.home, 'sessions', 'ws', 's1')
    mkdirSync(sessionDir, { recursive: true })
    const artifact = join(sessionDir, 'session.jsonl')
    writeFileSync(artifact, '')
    await harness.start()
    const firstScan = harness.clock.runNext()
    await started
    utimesSync(artifact, 0, 0)
    harness.changeGrace()
    await Promise.resolve()
    await harness.clock.runNext()
    assert.equal(harness.followups.length, 0)

    finishResume()
    await firstScan
    assert.equal(harness.clock.timers.size > 0, true, '在途 resume 未落地时必须续批等待')
    await harness.clock.runNext()
    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.followups.length, 1, '已物化 agent 的恢复消息不得丢')
    assert.equal(harness.clock.timers.size, 0, '接管后无需重启或重扫目录')
  })
})

test('同一 fiber 重启: 旧代 resume 已物化 agent 由新代补投', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.restart()
    assert.equal(__test.streams(harness.home)?.inFlight, 1, '同一 fiber 重启必须保留在途物化')
    resolveResume()
    await firstScan
    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.followups.length, 0, 'dispose 后旧代不得自行投递')

    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.followups.length, 1, '新 apply 必须消费旧代留下的待接管 agent')
  })
})

test('跨 apply 在途 resume 单飞: 旧代未收敛时新代不得重复 resume 同会话', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    // 旧代 resume 仍在途时直接换代
    harness.restart()
    await harness.start()
    const secondScan = harness.clock.runNext()
    await secondScan
    assert.equal(harness.state.resumeCalls, 1, '新代必须等旧代在途 resume,不得重复提交')

    resolveResume()
    await firstScan
    harness.restart()
    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.state.resumeCalls, 1, '旧代收敛后仍只允许一次 resume')
    assert.equal(harness.followups.length, 1, '旧代物化的 agent 必须由新代补投')
  })
})

test('旧代物化拒绝后新代自动接回原候选，不轮询、不重列', async () => {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const h = createHarness({
    resume(args, { state, agents, makeAgent }) {
      if (state.resumeCalls === 1) {
        started.resolve()
        return resume.promise
      }
      agents.set(args.resumeSessionId, makeAgent())
    },
  })
  await withGlobals(h, async () => {
    await h.start()
    const first = h.clock.runNext()
    await started.promise
    h.changeGrace()
    await Promise.resolve()
    await h.clock.runNext()
    assert.equal(h.clock.timers.size, 0, '物化在途时不能轮询')
    resume.reject(new Error('暂不可用'))
    await first
    await h.clock.runNext()
    assert.equal(h.state.resumeCalls, 2)
    assert.equal(h.state.listCalls, 2, '每代只发现一次')
    assert.equal(h.followups.length, 1)
    assert.equal(h.clock.timers.size, 0)
  })
})

test('最终 dispose 清空跨代待接管: 迟到的 resume 结果不得泄漏给下一实例', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.dispose()
    assert.equal(__test.streams(harness.home), undefined, '最终卸载后 refs 归零且共享表清空')
    resolveResume()
    await firstScan
    assert.equal(harness.followups.length, 0, '最终卸载后旧代不得再投递')

    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.state.resumeCalls, 1, '最终 dispose 后不得等待旧在途 resume')
    // 共享表已清空(上面已断言):新实例只靠扫描发现空闲 live agent 补一条;
    // 若待接管表泄漏,这里会是 2 条
    assert.equal(harness.followups.length, 1, '迟到物化出的空闲 agent 只由新代扫描补投一次')
  })
})

test('HMR 两代重叠: 旧代最终 dispose 不得清空新代仍在等待的 in-flight resume', async () => {
  let resolveOld
  let oldStarted
  const oldStartedPromise = new Promise((resolve) => { oldStarted = resolve })
  const shared = {
    home: mkdtempSync(join(tmpdir(), 'keep-working-generation-')),
    clock: createClock(),
    agents: new Map(),
    followups: [],
    state: { observeCalls: 0, resumeCalls: 0, listCalls: 0, statCalls: 0 },
  }
  const hooks = {
    resume: (args, { agents, makeAgent, state }) => {
      if (state.resumeCalls === 1) {
        return new Promise((resolve) => {
          oldStarted()
          resolveOld = () => {
            agents.set(args.resumeSessionId, makeAgent())
            resolve()
          }
        })
      }
      agents.set(args.resumeSessionId, makeAgent())
      return undefined
    },
  }
  const oldGen = createHarness(hooks, shared)
  const newGen = createHarness(hooks, shared)
  await withGlobals(oldGen, async () => {
    try {
      await oldGen.start()
      const oldScan = oldGen.clock.runNext()
      await oldStartedPromise
      await newGen.start()
      await newGen.clock.runNext()
      assert.equal(shared.state.resumeCalls, 1, '新代必须等待旧代在途 resume')
      oldGen.ctx.fiber.state = 5
      oldGen.dispose()
      assert.equal(__test.streams(shared.home)?.inFlight, 1, '旧代最终 dispose 不得清空新代仍在等待的 in-flight resume')
      resolveOld()
      await oldScan
      // 旧代物化落地后由新代下一轮扫描补投
      await newGen.start()
      await newGen.clock.runNext()
      assert.equal(shared.followups.length, 1, '旧代物化的 agent 必须由新代补投')
    } finally {
      newGen.dispose()
    }
  })
})

test('HMR 两代重叠: 旧代最终 dispose 不得清空新代已写入的待接管', async () => {
  const shared = {
    home: mkdtempSync(join(tmpdir(), 'keep-working-generation-')),
    clock: createClock(),
    agents: new Map(),
    followups: [],
    state: { observeCalls: 0, resumeCalls: 0, listCalls: 0, statCalls: 0 },
  }
  let followupCalls = 0
  const hooks = {
    listSessions: async () => [{ header: { id: 's2' }, events }],
    observe: () => ({ header: { id: 's2' }, events, [Symbol.dispose]() {} }),
    followup: (message) => {
      followupCalls += 1
      if (followupCalls === 1) throw new Error('首投失败')
      shared.followups.push(message)
    },
  }
  const oldGen = createHarness(hooks, shared)
  const newGen = createHarness(hooks, shared)
  await withGlobals(oldGen, async () => {
    try {
      await oldGen.start({ scanOnBoot: false })
      await newGen.start()
      await newGen.clock.runNext()
      assert.equal(shared.followups.length, 0, '首投失败后应保留待接管')
      oldGen.ctx.fiber.state = 5
      oldGen.dispose()
      for (let i = 0; i < 5 && shared.followups.length === 0; i += 1) await newGen.clock.runNext()
      assert.equal(shared.followups.length, 1, '旧代最终 dispose 不得清掉新代已写入的待接管')
    } finally {
      newGen.dispose()
    }
  })
})

test('apply 启动抛错: acquire 的 refs 必须归还且无主共享表清空', async () => {
  const bad = createHarness({
    systemPrompt: {
      section() { throw new Error('section 失败') },
      getSectionOrder: () => 0,
    },
  })
  await withGlobals(bad, async () => {
    await assert.rejects(bad.start(), /section 失败/)
    assert.equal(__test.streams(bad.home), undefined, '失败 apply 不得留下 refs/共享表')
  })
})

test('失败 apply 不占用 refs: 旧代最终 dispose 不得误判有后继代', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const shared = {
    home: mkdtempSync(join(tmpdir(), 'keep-working-generation-')),
    clock: createClock(),
    agents: new Map(),
    followups: [],
    state: { observeCalls: 0, resumeCalls: 0, listCalls: 0, statCalls: 0 },
  }
  const oldGen = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  }, shared)
  await withGlobals(oldGen, async () => {
    let next
    try {
      await oldGen.start()
      const oldScan = oldGen.clock.runNext()
      await resumeStartedPromise
      const bad = createHarness({
        systemPrompt: {
          section() { throw new Error('section 失败') },
          getSectionOrder: () => 0,
        },
      }, shared)
      await assert.rejects(bad.start(), /section 失败/)
      assert.equal(__test.streams(shared.home)?.refs, 1, '失败 apply 不得占用 refs')

      oldGen.ctx.fiber.state = 5
      oldGen.dispose()
      assert.equal(__test.streams(shared.home), undefined, '旧代最终 dispose 必须清空无主共享表')
      resolveResume()
      await oldScan

      next = createHarness({}, shared)
      await next.start()
      await next.clock.runNext()
      // 无后继代时旧代的迟到结果只能靠新代扫描发现空闲 live agent 补投一次;
      // 若旧代的待接管泄漏,这里会是 2 条
      assert.equal(shared.followups.length, 1, '旧代不得自行补投,新代扫描只补一次')
    } finally {
      if (next !== undefined) {
        next.ctx.fiber.state = 5
        next.dispose()
      }
    }
  })
})

test('待接管按 DSH_HOME 隔离: 其他 home 的扫描不得消费或丢弃本 home 交接项', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const first = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(first, async () => {
    await first.start()
    const firstScan = first.clock.runNext()
    await resumeStartedPromise
    first.restart()
    resolveResume()
    await firstScan
    assert.equal(first.followups.length, 0)
  })

  // 另一个 home 扫描同一 sessionId: 其全局待接管表为空,不得误删本 home 的交接项
  const other = createHarness({ listSessions: async () => [] })
  await withGlobals(other, async () => {
    await other.start()
    await other.clock.runNext()
    assert.equal(other.followups.length, 0)
  })

  await withGlobals(first, async () => {
    await first.start()
    await first.clock.runNext()
    assert.equal(first.followups.length, 1, '本 home 的待接管必须保留到自己的新代消费')
  })
})

test('冷扫已确认的会话物化跨过发现截止时间: 仍投递一次', async () => {
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => {
      harness.clock.advance(120_001)
      agents.set(args.resumeSessionId, makeAgent())
    },
  })
  await withGlobals(harness, async () => {
    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.followups.length, 1)
    assert.equal(harness.clock.timers.size, 0)
    assert.equal(__test.streams(harness.home).pending, 0)
  })
})

test('待接管超过 freshMs 后弃用: 新代不得补投过期交接项', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.restart()
    resolveResume()
    await firstScan
    assert.equal(harness.followups.length, 0)

    harness.clock.advance(120_001)
    await harness.start()
    await harness.clock.runNext()
    assert.equal(harness.followups.length, 0, '超过 freshMs 的交接项必须被 TTL 清掉')
  })
})

test('已发现的冷扫补发越过 freshMs 仍按低频恢复，不重扫目录', async () => {
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
    followup: (_message, state) => {
      state.followupFailures = (state.followupFailures ?? 0) + 1
      if (state.followupFailures <= 7) throw new Error('投递失败')
      harness.followups.push({})
    },
  })
  await withGlobals(harness, async () => {
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.restart()
    resolveResume()
    await firstScan
    assert.equal(harness.state.resumeCalls, 1)

    // 新代先消费旧代留下的待接管项,投递持续失败
    await harness.start()
    const delays = []
    // 上限防止旧实现的 0ms 自旋把测试挂死: 超过预期序列即由下面的断言报错
    while (harness.clock.timers.size > 0 && delays.length < 12) delays.push(await harness.clock.runNext())
    assert.ok(delays.includes(300_000), '快重试耗尽后进入低频')
    assert.ok(delays.reduce((total, ms) => total + ms, 0) > 120_000)
    assert.equal(harness.followups.length, 1, '不能受 freshMs 截断')
    assert.equal(harness.state.listCalls, 2, '只重查已知会话，不持续扫描全量')
  })
})

test('设置重建打断 resume 在途: 新代 stat 等待期间旧代收敛,新代仍须消费待接管 agent', async () => {
  const sessionId = 'session-s1'
  let resolveResume
  let resumeStarted
  const resumeStartedPromise = new Promise((resolve) => { resumeStarted = resolve })
  let resolveStat
  let statStarted
  const statStartedPromise = new Promise((resolve) => { statStarted = resolve })
  const secondStat = new Promise((resolve) => { resolveStat = resolve })
  const harness = createHarness({
    resume: (args, { agents, makeAgent }) => new Promise((resolve) => {
      resumeStarted()
      resolveResume = () => {
        agents.set(args.resumeSessionId, makeAgent())
        resolve()
      }
    }),
    sessionPersistence: ({ state }) => ({
      stat: async (id) => {
        state.statCalls += 1
        if (state.statCalls < 2) return { header: { id }, eventCount: 1 }
        statStarted()
        return secondStat
      },
    }),
  })
  await withGlobals(harness, async () => {
    const sessionDir = join(harness.home, 'sessions', 'ws', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'session.jsonl'), '')
    await harness.start()
    const firstScan = harness.clock.runNext()
    await resumeStartedPromise
    harness.changeGrace()
    await Promise.resolve()

    // 新代扫描先于旧代 resume 收敛,卡在 persistence.stat
    const secondScan = harness.clock.runNext()
    await statStartedPromise
    resolveResume()
    await firstScan
    resolveStat({ header: { id: sessionId }, eventCount: 1 })
    await secondScan

    assert.equal(harness.state.resumeCalls, 1)
    assert.equal(harness.state.statCalls, 2, '新代确实在第二次 stat 等待期间被旧代追平')
    assert.equal(harness.followups.length, 1, 'stat 等待期间收敛的旧代 agent 必须被新代消费')
  })
})
