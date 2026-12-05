// 增量提醒:按表面计量增量触发,表面被改写(剪枝/压缩)导致计量下降时重锚基线。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { advanceReminder, attachReminder, createReminderState } from '../src/reminder.mjs'

const THRESHOLD = 30_000

test('首次观测只取基准,不触发', () => {
  const { state, fire } = advanceReminder(createReminderState(), 12_000, THRESHOLD)
  assert.equal(fire, false)
  assert.equal(state.baseline, 12_000)
})

test('增量不足阈值不触发', () => {
  let state = advanceReminder(createReminderState(), 1_000, THRESHOLD).state
  const next = advanceReminder(state, 1_000 + THRESHOLD - 1, THRESHOLD)
  assert.equal(next.fire, false)
  assert.equal(next.state.baseline, 1_000)
})

test('增量达到阈值触发一次,基线前移', () => {
  let state = advanceReminder(createReminderState(), 1_000, THRESHOLD).state
  const hit = advanceReminder(state, 1_000 + THRESHOLD, THRESHOLD)
  assert.equal(hit.fire, true)
  assert.equal(hit.state.baseline, 1_000 + THRESHOLD)
  assert.equal(hit.state.fired, 1)
})

test('一步跨过两倍阈值只触发一次', () => {
  let state = advanceReminder(createReminderState(), 0, THRESHOLD).state
  const hit = advanceReminder(state, THRESHOLD * 2, THRESHOLD)
  assert.equal(hit.fire, true)
  assert.equal(hit.state.fired, 1)
  // 基线落在当前计量,下一观测重新累计
  const again = advanceReminder(hit.state, THRESHOLD * 2 + 1, THRESHOLD)
  assert.equal(again.fire, false)
})

test('计量下降时重锚基线,不触发且后续从新基线起算', () => {
  let state = advanceReminder(createReminderState(), 10_000, THRESHOLD).state
  const fired = advanceReminder(state, 10_000 + THRESHOLD, THRESHOLD)
  assert.equal(fired.fire, true)
  // 剪枝/压缩把表面改写小了
  const shrunk = advanceReminder(fired.state, 20_000, THRESHOLD)
  assert.equal(shrunk.fire, false)
  assert.equal(shrunk.state.baseline, 20_000)
  const next = advanceReminder(shrunk.state, 20_000 + THRESHOLD, THRESHOLD)
  assert.equal(next.fire, true)
})

test('阈值非正数时关闭,状态不变', () => {
  for (const threshold of [0, -1]) {
    const before = createReminderState()
    const result = advanceReminder(before, 500_000, threshold)
    assert.equal(result.fire, false)
    assert.deepEqual(result.state, before)
  }
})

test('计量不可用时既不触发也不改状态', () => {
  const before = createReminderState()
  for (const value of [undefined, null, Number.NaN]) {
    const result = advanceReminder(before, value, THRESHOLD)
    assert.equal(result.fire, false)
    assert.deepEqual(result.state, before)
  }
})

function makeHarness({ config = {}, header = { id: 'session-1' }, tokens = [0] } = {}) {
  const created = []
  const injected = []
  const agent = {
    session: { id: 'session-1', header },
    inject: (message) => injected.push(message),
  }
  const agentCtx = {
    effect: (factory) => factory(),
    on: (name, handler) => {
      agent.listeners ??= new Map()
      agent.listeners.set(name, handler)
      return () => agent.listeners.delete(name)
    },
  }
  agent.ctx = agentCtx
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (name, handler) => {
      created.push({ name, handler })
      return () => {}
    },
    get: (name) => (name === 'tokenMeter' ? { measure: () => ({ totalTokens: tokens[0] }) } : undefined),
  }
  const resolved = {
    closureReminderTokens: THRESHOLD,
    closureText: '[keepWork] 必须结案方式三选一',
    enforceClosure: true,
    paused: false,
    ...config,
  }
  attachReminder({ ctx, createUserMessage: (payload) => payload, readConfig: () => resolved })
  const createdEvent = created.find((entry) => entry.name === 'agent/created')
  assert.ok(createdEvent, '必须监听 agent/created')
  createdEvent.handler({ agent })
  const preStep = agent.listeners?.get('agent/pre-step')
  assert.ok(preStep, '必须在 agent.ctx 上注册 agent/pre-step')
  const tick = async (totalTokens) => {
    tokens[0] = totalTokens
    return preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  }
  return { agent, injected, tick, tokens }
}

test('接线:增量达到阈值才注入,并透传 next() 的决定', async () => {
  const h = makeHarness()
  assert.deepEqual(await h.tick(0), { kind: 'enter', messages: [] })
  assert.equal(h.injected.length, 0, '首次观测只取基准')
  await h.tick(20_000)
  assert.equal(h.injected.length, 0, '未达阈值不注入')
  await h.tick(THRESHOLD)
  assert.equal(h.injected.length, 1, '达到阈值注入一条')
  assert.equal(h.injected[0].source.kind, 'keep-working:reminder')
  assert.deepEqual(h.injected[0].content, [{ type: 'text', text: '[keepWork] 必须结案方式三选一' }])
  await h.tick(THRESHOLD + 1_000)
  assert.equal(h.injected.length, 1, '基线已前移,不重复注入')
})

test('接线:被拒绝的步骤不消耗提醒额度', async () => {
  const h = makeHarness()
  await h.tick(0)
  h.tokens[0] = THRESHOLD
  const preStep = h.agent.listeners.get('agent/pre-step')
  const rejected = await preStep({ agent: h.agent }, async () => ({ kind: 'reject', reason: 'blocked' }))
  assert.deepEqual(rejected, { kind: 'reject', reason: 'blocked' })
  assert.equal(h.injected.length, 0, '被拒回合不注入')
  // 额度未消耗:下一次获准的步骤在同一计量下仍会注入
  await preStep({ agent: h.agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(h.injected.length, 1)
})

test('接线:阈值、开关与子会话三类拦截', async () => {
  const sub = makeHarness({ header: { id: 's', origin: 'subagent' } })
  await sub.tick(0)
  await sub.tick(999_999)
  assert.equal(sub.injected.length, 0, '子会话不注入')

  const derived = makeHarness({ header: { id: 's', parentSession: 'root', delegationDepth: 1 } })
  await derived.tick(0)
  await derived.tick(999_999)
  assert.equal(derived.injected.length, 0, '旧记录按 parentSession + delegationDepth 判子会话')

  const off = makeHarness({ config: { enforceClosure: false } })
  await off.tick(0)
  await off.tick(999_999)
  assert.equal(off.injected.length, 0, '关闭结案强制不注入')

  const paused = makeHarness({ config: { paused: true } })
  await paused.tick(0)
  await paused.tick(999_999)
  assert.equal(paused.injected.length, 0, '全局暂停不注入')

  const zero = makeHarness({ config: { closureReminderTokens: 0 } })
  await zero.tick(0)
  await zero.tick(999_999)
  assert.equal(zero.injected.length, 0, '阈值为 0 关闭')
})