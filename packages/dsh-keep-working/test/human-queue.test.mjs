import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'
import { hasPendingHuman, pendingHumanIds, QUEUED_RESUME_TEXT, RESUME_SOURCE } from '../src/inbox.mjs'

const event = (seq, type, data) => ({ seq, time: seq, type, data })
const user = (id) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })
const splice = (seq, target, inserted, removedCount = 0) => event(seq, 'agent/inbox/spliced', {
  target, start: 0, removedCount, inserted,
})

// Given durable inbox 里有真人消息, When 折叠事件队列, Then 仍待处理真人可被识别。
test('hasPendingHuman 只识别 durable inbox 中的真人消息', () => {
  const human = user('human-1')
  assert.equal(hasPendingHuman([splice(1, 'next-turn', [human])]), true)
  assert.equal(hasPendingHuman([splice(1, 'next-step', [human])]), true)
})

// Given durable inbox 只有插件唤醒、回灌和运行时上下文, When 查询真人输入, Then 不误判。
test('hasPendingHuman 排除插件唤醒、回灌和运行时上下文', () => {
  const messages = [
    { id: 'wake', source: { kind: 'keep-working:wake' } },
    { id: 'resume', source: { kind: 'keep-working:resume' } },
    { id: 'relay', source: { kind: 'agent-message' } },
    { id: 'context', source: { kind: 'runtime-context' } },
  ]
  assert.equal(hasPendingHuman([splice(1, 'next-turn', messages)]), false)
  for (const kind of ['keep-working:reminder', 'subagent-settled']) {
    assert.equal(hasPendingHuman([splice(1, 'next-step', [{ id: kind, source: { kind } }])]), false, kind)
  }
})

// Given 队列里混有真人与非真人, When 取待处理真人 ID, Then 只返回真人,且空 ID 被丢弃。
test('pendingHumanIds 只返回真人 ID,混合队列不混入插件来源', () => {
  const ids = pendingHumanIds([
    splice(1, 'next-turn', [user('x'), { id: 'w', source: { kind: 'keep-working:wake' } }]),
    splice(2, 'next-step', [user('y'), { id: '', source: { kind: 'user' } }]),
  ])
  assert.deepEqual([...ids].sort(), ['x', 'y'])
})

// Given 真人消息随后被宿主 claim 或撤回, When 折叠插入与删除事件, Then 已消费消息不再算 pending。
test('hasPendingHuman 不把已 claim 的真人消息算作待处理', () => {
  const human = user('human-1')
  assert.equal(hasPendingHuman([
    splice(1, 'next-turn', [human]),
    splice(2, 'next-turn', [], 1),
  ]), false)
  // 撤回:removedCount > 0 且 inserted 为空
  assert.equal(hasPendingHuman([
    splice(1, 'next-step', [human]),
    splice(2, 'next-step', [], 1),
  ]), false)
  // 原位替换:旧真人被新真人顶替,只算新 ID
  assert.deepEqual([...pendingHumanIds([
    splice(1, 'next-turn', [user('old')]),
    splice(2, 'next-turn', [user('new')], 1),
  ])], ['new'])
})

// Given 无回合边界的事件流, When 冷扫把候选交给引擎受控提交, Then 不伪造 journal 边界,仅校验当前空闲 agent。
test('无合法 boundary/turn/seq 的候选不写 journal', async () => {
  const puts = []
  const submitted = []
  const events = [splice(0, 'next-turn', [user('a')])]
  const session = { id: 's1', get seq() { return events.length } }
  const agent = {
    id: 's1', status: 'idle', session,
    inbox: { nextTurn: [user('a')], nextStep: [] },
    followup: (message) => submitted.push(['followup', message]),
    steer: (message) => submitted.push(['steer', message]),
  }
  const ctx = {
    agents: { get: () => agent },
    get(name) {
      if (name === 'sessionQuery') return { observeSession: async () => ({ header: {}, events: [...events], [Symbol.dispose]() {} }) }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: () => () => {},
    logger: { info() {}, warn() {} },
  }
  const engine = createEngine({
    ctx,
    config: resolveConfig({ graceMs: 0, cooldownMs: 0 }),
    timers: { setTimeout: () => () => {}, clearTimeout() {} },
    createUserMessage: (options) => ({ id: 'auto', ...options }),
    journal: { list: () => [], put: (entry) => puts.push(entry), remove() {} },
  })
  try {
    const result = engine.recoverFromScan('s1', events, undefined, () => { submitted.push('submit'); return true })
    assert.equal(result, 'submitted', '无边界仍可受控提交一次')
    assert.equal(puts.length, 0, '无合法 boundary/turn/seq 不得写 journal')
    assert.equal(engine.ownsRecovery('s1'), false, '不留下引擎持有的恢复记录')
    // agent 运行中时不插队:受控提交只对空闲 agent 放行
    agent.status = 'running'
    assert.equal(engine.recoverFromScan('s1', events, undefined, () => { submitted.push('submit2'); return true }), false)
    assert.equal(submitted.length, 1, '运行中不得再次提交')
  } finally {
    engine.dispose()
  }
})

function createHarness() {
  const events = []
  const sent = []
  const pending = []
  const handlers = new Map()
  let now = 1_000
  const session = { id: 's1', get seq() { return (events.at(-1)?.seq ?? -1) + 1 } }
  const agent = {
    id: 's1', status: 'idle', session,
    followup: (message) => { sent.push(['followup', message]) },
    steer: (message) => { sent.push(['steer', message]) },
  }
  const timers = {
    setTimeout(fn, ms) {
      const item = { fn, at: now + ms }
      pending.push(item)
      return item
    },
    clearTimeout(item) {
      const index = pending.indexOf(item)
      if (index >= 0) pending.splice(index, 1)
    },
    flush() {
      while (pending.length > 0) {
        const item = pending.shift()
        now = Math.max(now, item.at)
        item.fn()
      }
    },
  }
  const goals = { get: () => ({ id: 'g1', revision: 1, phase: 'active', activation: 'disarmed' }) }
  const ctx = {
    agents: { get: () => agent },
    get(name) {
      if (name === 'sessionQuery') return {
        observeSession: async () => ({ header: {}, events: [...events], [Symbol.dispose]() {} }),
      }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      if (name === 'goals') return goals
      return undefined
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    logger: { info() {}, warn() {} },
  }
  const engine = createEngine({
    ctx,
    config: resolveConfig({ graceMs: 0, cooldownMs: 0 }),
    timers,
    now: () => now,
    createUserMessage: (options) => ({ id: `auto-${sent.length + 1}`, ...options }),
  })
  engine.attach()
  return {
    events, sent, timers, engine,
    async emit(item) {
      events.push(item)
      return handlers.get('session/event')?.(session, item)
    },
  }
}

// Given active 目标正常 completed 且 durable inbox 留有真人输入, When 实时引擎观察尾态, Then idle agent 只插队固定 queued 文案。
test('active completed 有待处理真人时唤醒 idle agent', async () => {
  const h = createHarness()
  await h.emit(event(0, 'turn/start', { turn: 1 }))
  await h.emit(event(1, 'user/message', user('turn-human')))
  await h.emit(splice(2, 'next-turn', [user('queued-human')]))
  await h.emit(event(3, 'assistant/message', {
    turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成\nTASK_DONE' }] }, stream: [],
  }))
  await h.emit(event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0][0], 'steer')
  assert.deepEqual(h.sent[0][1].source, RESUME_SOURCE && { kind: RESUME_SOURCE })
  assert.deepEqual(h.sent[0][1].content, [{ type: 'text', text: QUEUED_RESUME_TEXT }])
  h.engine.dispose()
})
