import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import { resolveConfig } from '../src/config.mjs'
import { createEngine, MAX_SESSION_STATES } from '../src/engine.mjs'

const TURN = 1
const START_TIME = 1_000_000

const event = (seq, type, data) => ({ seq, time: seq, type, data })

const turnStart = (seq, turn, reason) =>
  event(seq, 'turn/start', reason === undefined ? { turn } : { turn, reason })

const turnEnd = (seq, turn, reason) => event(seq, 'turn/end', { turn, reason })

const assistant = (seq, turn, text) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    stream: [],
  })

const reasoningOnly = (seq, turn) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'reasoning', text: '还在想' }] },
    stream: [],
  })

const toolCall = (seq, turn, name, args = '{}') =>
  event(seq, 'tool/call', { turn, step: 1, callId: `c-${seq}`, name, arguments: args })

const presented = (seq, turn, path = 'out.md') =>
  event(seq, 'deliverables/presented', { turn, callId: `c-${seq}`, files: [{ path }] })

const userMessage = (seq, kind = 'user', id = `m-${seq}`) =>
  event(seq, 'user/message', { id, source: { kind }, content: [{ type: 'text', text: 'go' }] })

// 宿主把排队输入写成 agent/inbox/spliced;空队列上 start=0 等价于追加
const queueAppend = (seq, target, text = '然后就修复 直到整个逻辑没有问题为止') =>
  event(seq, 'agent/inbox/spliced', {
    target,
    start: 0,
    inserted: [{ id: `q-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] }],
  })

const contextAppend = (seq) =>
  event(seq, 'agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [
      { id: `c-${seq}`, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '上下文' }] },
    ],
  })

function createFakeTimers(clock) {
  let next = 0
  const pending = new Map()
  return {
    setTimeout(fn, ms) {
      const id = (next += 1)
      pending.set(id, { fn, at: clock() + ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    flush(until = Infinity) {
      const jobs = [...pending.entries()].sort((left, right) => left[1].at - right[1].at)
      for (const [id, job] of jobs) {
        if (job.at > until) break
        if (pending.delete(id)) job.fn()
      }
    },
    nextAt() {
      return [...pending.values()].map((job) => job.at).sort((left, right) => left - right)[0]
    },
    count: () => pending.size,
  }
}

function createHarness({ origin, header, config: overrides, probe, observe, onObserve, goals, archived = [], isAgentAvailable, injectFault, resolveAgent, journal, journalState, childAwaiting, sessionSeq } = {}) {
  let time = START_TIME
  const events = []
  const sent = []
  const steered = []
  const warnings = []
  const queued = { nextTurn: [], nextStep: [] }
  let messages = 0
  const handlers = new Map()
  const timers = createFakeTimers(() => time)
  // 故意不提供 deprecated 的 snapshotEvents:实时判定必须走 sessionQuery 观察面
  const session = { id: 's1', header: header ?? (origin === undefined ? {} : { origin }), events,
    // 观察切面是静态历史时用 sessionSeq 对齐 agent.session.seq,否则复核游标永远失配
    get seq() { return sessionSeq ?? (events.at(-1)?.seq ?? -1) + 1 },
  }
  const makeAgent = () => ({
    id: 's1',
    session,
    status: 'idle',
    inbox: {
      nextTurn: queued.nextTurn,
      nextStep: queued.nextStep,
      splice: (target, start, deleteCount, inserted) => {
        const list = target === 'next-step' ? queued.nextStep : queued.nextTurn
        if (deleteCount === 0 && inserted.length > 0) {
          const existing = [...queued.nextTurn, ...queued.nextStep]
          for (const message of inserted) {
            if (existing.some((item) => item?.id === message?.id)) {
              throw new Error(`message "${message?.id}" is already pending`)
            }
          }
        }
        const removed = list.splice(start, deleteCount, ...inserted)
        events.push(event((events.at(-1)?.seq ?? -1) + 1, 'agent/inbox/spliced', {
          target, start, ...(deleteCount === 0 ? {} : { removedCount: deleteCount }), inserted,
          ...(deleteCount > 0 && inserted.length === 0 ? { outcome: 'canceled' } : {}),
        }))
        return removed
      },
    },
    followup: (message) => {
      injectFault?.('followup', message, events)
      sent.push(message)
      queued.nextTurn.push(message)
    },
    steer: (message) => {
      injectFault?.('steer', message, events)
      steered.push(message)
      queued.nextStep.push(message)
    },
  })
  let liveAgent = makeAgent()
  const agent = liveAgent
  const query = {
    observeSession: async (id, options) => {
      onObserve?.(id, options)
      if (observe !== undefined) return observe(id, options, events)
      return { header: session.header, events: [...events], [Symbol.dispose]() {} }
    },
  }
  const ctx = {
    agents: {
      get: (id) => {
        injectFault?.('agent')
        return id === 's1' && liveAgent !== undefined && (isAgentAvailable?.() ?? true) ? liveAgent : undefined
      },
      list: () => (liveAgent === undefined ? [] : [liveAgent]),
    },
    logger: { info() { injectFault?.('log') }, warn(m) { warnings.push(m) } },
    on: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    get: (name) => {
      if (name === 'sessionQuery') return query
      if (name === 'goals') return goals
      if (name === 'sessionController' && resolveAgent !== undefined) return { resolveAgent: (id) => resolveAgent(id, agent) }
      if (name === 'workspaceRegistry') {
        injectFault?.('archive')
        return { archivedSessionIds: archived }
      }
      return undefined
    },
  }
  const engine = createEngine({
    ctx,
    config: resolveConfig(overrides ?? {}),
    timers,
    now: () => time,
    createUserMessage: (options) => {
      injectFault?.('message')
      return { id: `auto-${++messages}`, ...options }
    },
    probe,
    childAwaiting,
    journal,
    journalState,
  })
  engine.attach()
  const emit = (item) => {
    events.push(item)
    return handlers.get('session/event')?.(session, item)
  }
  // 宿主 agent/status:agent-scoped 派发,payload 带 agent 与 status;Session 无 events 属性
  const emitStatus = (status) => handlers.get('agent/status')?.({ agent: liveAgent, status })
  // 插件 followup 启动的回合,首条 user/message 就是它投递的那条;
  // 夹具按真实事件序复用它,human=true 才模拟真人新回合
  const runTurn = async (seq, turn, text = '没结案', { human = false, flush = true } = {}) => {
    await emit(turnStart(seq, turn))
    const lastId = sent.at(-1)?.id
    await emit(userMessage(seq + 1, 'user', human || lastId === undefined ? `m-${seq + 1}` : lastId))
    await emit(assistant(seq + 2, turn, text))
    await emit(turnEnd(seq + 3, turn, { kind: 'completed' }))
    if (flush) timers.flush()
  }
  return {
    engine,
    emit,
    emitStatus,
    emitAgentDisposed: (target) => handlers.get('agent/disposed')?.({ agent: target }),
    sent,
    steered,
    warnings,
    timers,
    runTurn,
    session,
    agent,
    replaceAgent: () => {
      liveAgent = makeAgent()
      return liveAgent
    },
    getLiveAgent: () => liveAgent,
    query,
    advanceTo: (value) => {
      time = value
    },
    now: () => time,
  }
}

const textOf = (message) => message.content.map((block) => block.text).join('')

const isQueuedResume = (message) => isDeepStrictEqual(message.source, { kind: 'keep-working:resume' }) &&
  isDeepStrictEqual(message.content, [{ type: 'text', text: '[keepWork] 继续' }])

function trackGoals(get, writes = []) {
  const goals = { get }
  for (const action of ['resume', 'create', 'clear', 'update', 'edit']) {
    goals[action] = (agent, ...args) => { writes.push([action, agent.id, ...args]) }
  }
  return { goals, writes }
}

async function drainRecovery(h, limit = 25) {
  for (let index = 0; index < limit && h.timers.count() > 0; index += 1) {
    h.advanceTo(h.timers.nextAt())
    h.timers.flush(h.now())
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const tickRecovery = async (h) => {
  h.advanceTo(h.timers.nextAt())
  h.timers.flush(h.now())
  await new Promise((resolve) => setImmediate(resolve))
}

const unknownFailure = { kind: 'error', error: { code: 'CUSTOM_UNHANDLED', message: 'fixture_unhandled' } }

// Given 回合因宿主释放 agent 被 disposed 且旧 agent 仍在注册表,
// When 宽限期到点,
// Then 不得把续跑消息投给旧 agent;新 agent 上线后才投递一次。
test('宿主释放窗口:不向正在销毁的 agent 补发,新 agent 上线后再补发', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0, '旧 agent 正在释放,消息入队也换不来回合')
  assert.equal(h.steered.length, 0)
  h.replaceAgent()
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

// Given 目标为 active 且 disarmed,回合因宿主释放 agent 被 disposed,
// When 旧 agent 被新 agent 替换,
// Then 不碰 active 目标,异常边界照常补普通恢复文案。
test('宿主释放窗口里的目标会话:active 异常边界零目标写入', async () => {
  let goal = {
    id: 'g1', revision: 3, phase: 'active', activation: 'disarmed',
    roundsStarted: 1, maxGoalRounds: 9, objective: '继续目标',
  }
  const resumed = []
  const goals = {
    get: () => ({ ...goal }),
    resume: (agent, ref) => {
      resumed.push({ agent, ref })
      goal = { ...goal, revision: goal.revision + 1, activation: 'armed' }
    },
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(resumed.length, 0, '旧 agent 正在释放,不得对它重新武装')
  assert.equal(h.sent.length, 0)
  h.replaceAgent()
  await drainRecovery(h)
  assert.equal(resumed.length, 0, 'active 目标恢复不得被插件重新武装')
  assert.equal(h.sent.length, 1, 'active 目标异常边界照常补普通恢复消息')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
})

// Given 宿主释放窗口里续跑消息已入队但没开回合,插件重启后从 journal 接回同一恢复,
// When 复核发现消息仍在队列且 agent 空闲,
// Then 插队继续,不重复补一条文案。
test('已入队但从未开回合:恢复复核插队一次,不重复补文案', async () => {
  const end = turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } })
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    end,
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'parked', source: { kind: 'keep-working:resume' }, content: [{ type: 'text', text: '[keepWork] 继续。上一步结果未知,确认后继续。' }] }],
    }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    sessionSeq: 4,
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  await tickRecovery(h)
  assert.equal(h.sent.length, 0, '不得重复补一条文案')
  assert.equal(h.steered.length, 1, '普通恢复消息已入队未开回合,复核插队一次')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// Given 续跑消息已入队到空闲 agent,尚未开回合,
// When 该 agent 被释放、替换 agent 上线,
// Then 释放事件触发复核,对新 agent 插队一次,不重复补文案。
test('入队后 agent 被释放:释放事件触发复核并插队一次', async () => {
  const h = createHarness({
    injectFault(phase, message, events) {
      if (phase === 'followup') {
        events.push(event(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }))
      }
    },
    journal: { list: () => [], put() {}, remove() {} },
  })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  const old = h.getLiveAgent()
  h.replaceAgent()
  h.emitAgentDisposed(old)
  await tickRecovery(h)
  assert.equal(h.sent.length, 1, '不得重复补文案')
  assert.equal(h.steered.length, 1, '已入队未开回合,释放复核插队一次')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// Given 目标为 active+disarmed,插件重启后 journal 里存着 disposed 边界的待补恢复(尚未入队),
// When 已有一个空闲的新 agent 在跑,
// Then active 目标零写入,异常边界照常补普通恢复文案。
test('journal 恢复 disposed 尾巴:active 异常边界零目标写入', async () => {
  let resumed = 0
  const goal = { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', objective: '继续' }
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }),
    event(3, 'session/end-seed', {}),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    sessionSeq: 4,
    goals: { get: () => ({ ...goal }), resume: () => { resumed += 1 } },
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME }],
      put() {},
      remove() {},
    },
  })
  await drainRecovery(h)
  assert.equal(resumed, 0, 'active 目标不得重新武装')
  assert.equal(h.sent.length, 1, 'active 异常边界照常补普通文案')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
  assert.equal(h.steered.length, 0)
})

for (const phase of ['blocked', 'complete', 'paused', 'active']) {
  for (const [label, queued, completed] of [
    ['宿主释放，保留重启文案', false, false],
    ['宿主释放，有队列插队继续', true, false],
    ['已结案但队列仍在，仅非 active 插队继续', true, true],
  ]) {
    test(`journal 冷恢复重判：${phase} 目标，${label}`, async () => {
      const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase, objective: '长期任务', maxGoalRounds: 5 }))
      const history = [turnStart(0, TURN), userMessage(1)]
      if (completed) history.push(assistant(2, TURN, '已完成\nTASK_DONE'), turnEnd(3, TURN, { kind: 'completed' }))
      else history.push(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }), event(3, 'session/end-seed', {}))
      if (queued) history.push(queueAppend(4, 'next-turn'))
      const h = createHarness({
        observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
        sessionSeq: history.length,
        goals,
        journal: {
          list: () => [{ id: 's1', seq: completed ? 3 : 2, turn: TURN, dueAt: START_TIME, cold: true }],
          put() {}, remove() {},
        },
      })
      await drainRecovery(h)
      assert.deepEqual(h.sent.map(textOf), queued ? [] : ['[keepWork] 继续,dsh已重启'])
      if (!queued) assert.deepEqual(h.sent[0].source, { kind: 'keep-working:resume' })
      assert.deepEqual(h.steered.map(isQueuedResume), queued ? [true] : [])
      assert.deepEqual(writes, phase === 'paused' ? [['resume', 's1', { id: 'g1', revision: 3 }]] : [])
      assert.equal(h.timers.count(), 0)
    })
  }
}

// Given 目标为 active+disarmed,恢复消息已在释放窗口里入队但没开回合,
// When journal 恢复复核到这条消息仍躺着而新 agent 空闲,
// Then active 目标零写入,异常边界照常插队一次。
test('admitted 恢复带目标:active 异常边界零目标写入', async () => {
  let resumed = 0
  const goal = { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', objective: '继续' }
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }),
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'parked', source: { kind: 'keep-working:resume' }, content: [{ type: 'text', text: '[keepWork] 继续。上一步结果未知,确认后继续。' }] }],
    }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    sessionSeq: 4,
    goals: { get: () => ({ ...goal }), resume: () => { resumed += 1 } },
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  await tickRecovery(h)
  await drainRecovery(h)
  assert.equal(resumed, 0, 'active 目标不得重新武装')
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 1)
  assert.equal(isQueuedResume(h.steered[0]), true)
})

function admittedHarness(goals, injectFault, overrides = {}) {
  const parked = {
    id: 'parked',
    role: 'user',
    source: { kind: 'keep-working:resume' },
    content: [{ type: 'text', text: '[keepWork] 继续。上一步结果未知,确认后继续。' }],
  }
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }),
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [parked],
    }),
  ]
  const h = createHarness({
    injectFault,
    goals,
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
    ...overrides,
  })
  h.session.events.push(...history)
  h.agent.inbox.nextTurn.push(parked)
  return h
}

for (const status of ['撤回', '已消费', '未入队']) {
  test(`admitted 重载：原消息仍排队，预登记的复核消息${status}，仅未入队可补投`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
    const h = admittedHarness(goals, undefined, { journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked', verifyMessageId: 'V' }],
      put() {}, remove() {},
    } })
    if (status !== '未入队') {
      const message = { id: 'V', source: { kind: 'keep-working:resume' }, content: [{ type: 'text', text: '[keepWork] 继续' }] }
      h.agent.inbox.splice('next-step', 0, 0, [message])
      if (status === '撤回') h.agent.inbox.splice('next-step', 0, 1, [])
      else {
        h.agent.inbox.nextStep.shift()
        h.session.events.push(event(5, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }),
          event(6, 'user/message', message))
      }
    }
    await drainRecovery(h)
    assert.deepEqual(h.agent.inbox.nextTurn.map(({ id }) => id), ['parked'])
    assert.deepEqual(h.steered.map(isQueuedResume), status === '未入队' ? [true] : [])
    assert.deepEqual(writes, status === '未入队' ? [['resume', 's1', { id: 'g1', revision: 3 }]] : [])
    assert.equal(h.sent.length + h.timers.count(), 0)
  })
}

test('admitted 复核在物化期间撤回原 ID：即使还排着真人 A，也不得沿旧回执插队或恢复目标', async () => {
  let available = false
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const observations = []
  const h = admittedHarness(goals, undefined, {
    isAgentAvailable: () => available,
    onObserve: () => observations.push(h.agent.inbox.nextTurn.map((item) => item.id)),
    resolveAgent: (_id, agent) => {
      agent.inbox.splice('next-turn', 0, 1, [])
      available = true
      return agent
    },
  })
  h.agent.inbox.splice('next-turn', 1, 0, [{ ...userMessage(4, 'user', 'A').data, role: 'user' }])
  await drainRecovery(h)
  assert.deepEqual(observations[0], ['parked', 'A'])
  assert.deepEqual(observations.at(-1), ['A'])
  assert.equal(h.session.seq, 6)
  assert.equal(h.sent.length + h.steered.length, 0)
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

for (const admitted of [true, false]) {
  test(`admitted 复核 steer 抛错：${admitted ? '已入队未开轮不再重发' : '纯拒发退避后重试成功'}`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
    const attempts = []
    const h = admittedHarness(goals, (stage, message) => {
      if (stage !== 'steer') return
      attempts.push(message)
      if (admitted) h.agent.inbox.splice('next-step', h.agent.inbox.nextStep.length, 0, [message])
      if (admitted || attempts.length === 1) throw new Error('steer failed')
    })
    await tickRecovery(h)
    await tickRecovery(h)
    assert.deepEqual(attempts.map(isQueuedResume), [true])
    assert.deepEqual(writes, [], '抛错不恢复')
    if (!admitted) {
      assert.equal(h.timers.nextAt(), h.now() + 2_000)
      h.timers.flush(h.timers.nextAt() - 1)
      assert.equal(attempts.length, 1)
    }
    await drainRecovery(h, 6)
    assert.deepEqual(attempts.map(isQueuedResume), admitted ? [true] : [true, true])
    assert.deepEqual(h.steered.map(isQueuedResume), admitted ? [] : [true])
    assert.equal(h.sent.length, 0)
    assert.deepEqual(h.agent.inbox.nextTurn.map((item) => item.id), ['parked'])
    assert.deepEqual(h.agent.inbox.nextStep.map((item) => item.id), [attempts.at(-1).id])
    assert.deepEqual(writes, admitted ? [] : [['resume', 's1', { id: 'g1', revision: 3 }]])
    assert.equal(h.timers.count(), 0)
  })
}

test('admitted 投递前目标投影不可读：待重试成功后才插队并恢复暂停目标', async () => {
  let ready = false
  const { goals, writes } = trackGoals(() => {
    if (!ready) throw new Error('projection failed')
    return { id: 'g1', revision: 3, phase: 'paused' }
  })
  const h = admittedHarness(goals)
  await drainRecovery(h, 3)
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
  assert.ok(h.timers.count() > 0, '暂不可判定应留在复核重试链上')
  ready = true
  await drainRecovery(h)
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 3 }]])
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
  assert.equal(h.timers.count(), 0)
})

for (const fault of ['get', 'resume']) {
  test(`admitted 发送后 goals.${fault} 抛错：只告警，不重发或重试目标`, async () => {
    const { goals, writes } = trackGoals(() => {
      if (h.steered.length && fault === 'get') throw new Error('projection failed')
      return { id: 'g1', revision: 3, phase: 'paused' }
    })
    goals.resume = (_agent, ref) => {
      writes.push(ref)
      throw new Error('resume failed')
    }
    const h = admittedHarness(goals)
    await drainRecovery(h)
    assert.deepEqual(h.steered.map(isQueuedResume), [true])
    assert.equal(h.sent.length, 0)
    assert.deepEqual(writes, fault === 'get' ? [] : [{ id: 'g1', revision: 3 }])
    assert.equal(h.warnings.length, 1)
    assert.match(h.warnings[0], fault === 'get' ? /projection failed/ : /resume failed/)
    assert.equal(h.timers.count(), 0)
  })
}

// Given 有真人排队输入,旧代补发的空 wake 在释放窗口里留在 durable inbox(未开回合),
// When journal 恢复复核到它躺在 next-turn 且 agent 空闲,
// Then 插队继续,原有消息保持顺序与内容。
test('admitted 的旧 wake 仍停在 inbox:复核插队继续，不清理原队列', async () => {
  const wake = {
    id: 'wake-1',
    role: 'user',
    source: { kind: 'keep-working:wake' },
    content: [{ type: 'text', text: '[keepWork] 唤醒:队列里已有待处理的用户消息,本回合开始即进入下一步并直接按队列里的消息执行,不必回应本条唤醒' }],
  }
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    queueAppend(2, 'next-turn', '真人的指令'),
    turnEnd(3, TURN, { kind: 'error', error: { code: 'SERVER', message: 'boom' } }),
    event(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [wake] }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    sessionSeq: 5,
    journal: {
      list: () => [{ id: 's1', seq: 3, turn: TURN, dueAt: START_TIME, messageId: 'wake-1' }],
      put() {},
      remove() {},
    },
  })
  h.agent.inbox.nextTurn.push(wake, history[2].data.inserted[0])
  const original = structuredClone(h.agent.inbox.nextTurn)
  await tickRecovery(h)
  await tickRecovery(h)
  assert.deepEqual(h.agent.inbox.nextTurn, original)
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 1)
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// Given 复核时 agent 尚不可用(也不可物化),
// When 连续两次复核失败,
// Then 按 2s、10s 退避,不永久 2s 重试。
test('admitted 复核失败按 2s、10s 递增退避', async () => {
  const end = turnEnd(2, TURN, unknownFailure)
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    end,
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'parked', source: { kind: 'user' }, content: [{ type: 'text', text: '[keepWork] 继续' }] }],
    }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    isAgentAvailable: () => false,
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  assert.equal(h.timers.nextAt() - h.now(), 1_000)
  await tickRecovery(h)
  assert.equal(h.timers.nextAt() - h.now(), 2_000)
  await tickRecovery(h)
  assert.equal(h.timers.nextAt() - h.now(), 10_000)
})

for (const phase of ['archive', 'agent', 'message', 'followup', 'steer']) {
  test(`恢复故障注入：${phase} 连续抛未知错误后仍可补发一次`, async () => {
    let failures = 4
    const h = createHarness({ injectFault(stage) {
      if (stage === phase && failures > 0) {
        failures -= 1
        throw new Error(`unexpected ${stage}`)
      }
    } })
    await h.emit(turnStart(0, TURN))
    if (phase === 'steer') await h.emit(queueAppend(1, 'next-turn'))
    await h.emit(turnEnd(2, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(failures, 0)
    const delivered = phase === 'steer' ? h.steered : h.sent
    assert.equal(delivered.length, 1)
    assert.ok(delivered[0].content.every((block) => block.type === 'text'))
    assert.equal(h.timers.count(), 0)
  })
}

test('恢复故障注入：读会话快重试耗尽后仍会低频检查', async () => {
  let failures = 6
  const h = createHarness({ observe(_id, _options, events) {
    if (failures-- > 0) throw new Error('unexpected observation error')
    return { events: [...events] }
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('恢复故障注入：live agent 缺席超过原上限，回来后仍收到继续', async () => {
  let misses = 14
  const h = createHarness({ isAgentAvailable: () => misses-- <= 0 })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('恢复故障注入：启动时 journal 部分不可读、宿主查询未就绪，最终仍接回', async () => {
  let listCalls = 0
  let queries = 0
  const end = turnEnd(0, TURN, unknownFailure)
  const h = createHarness({
    observe() {
      if (++queries === 1) throw Object.assign(new Error('query source not mounted'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      if (queries === 2) return { events: [] }
      return { events: [end] }
    },
    journal: {
      list(onReadError) {
        if (listCalls++ === 0) {
          onReadError(new Error('temporary entry read failure'))
          return []
        }
        return [{ id: 's1', seq: 0, turn: TURN, dueAt: START_TIME }]
      },
      put() {},
      remove() {},
    },
  })
  assert.equal(h.timers.nextAt() - h.now(), 2_000, 'journal 首次读取失败从最短观察退避开始')
  h.session.events.push(end)
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.steered.length, 0)
})

test('恢复故障注入：观察恢复后只补文本，不重新武装目标', async () => {
  let first = true
  let goalWrites = 0
  const h = createHarness({
    observe(_id, _options, events) {
      if (first) {
        first = false
        throw new Error('unexpected observation failure')
      }
      return { events: [...events] }
    },
    goals: {
      get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected' } }),
      resume() { goalWrites += 1 },
    },
  })
  await h.emit(turnEnd(0, TURN, { kind: 'blocked' }))
  await drainRecovery(h)
  assert.equal(goalWrites, 0)
  assert.equal(h.sent.length, 1)
})

test('发送失败后换成暂停的新目标：开关关闭仍重试文本，不恢复目标', async () => {
  let paused = false
  const { goals, writes } = trackGoals(() => paused ? { phase: 'paused', revision: 1, id: 'g2' } : undefined)
  const h = createHarness({
    goals,
    config: { resumePausedGoals: false },
    injectFault(stage) {
      if (stage === 'followup' && !paused) throw new Error('send unavailable')
    },
  })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await tickRecovery(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 1)
  paused = true
  await drainRecovery(h)
  assert.deepEqual(h.sent.map((message) => message.source), [{ kind: 'keep-working:resume' }])
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

test('新回合取代旧补发且删除记录失败，重新启动不补发', async () => {
  const records = new Map()
  let failRemove = true
  const journal = {
    list: () => [...records.values()],
    put: (entry) => records.set(entry.id, { ...entry }),
    remove(id) {
      if (failRemove) throw new Error('unexpected journal delete error')
      records.delete(id)
    },
  }
  const end = turnEnd(0, TURN, unknownFailure)
  const old = createHarness({ journal })
  await old.emit(end)
  await old.emit(turnStart(1, TURN + 1))
  old.engine.dispose()
  const replacement = createHarness({ journal })
  replacement.session.events.push(end)
  failRemove = false
  await drainRecovery(replacement)
  assert.deepEqual(replacement.sent, [])
  assert.equal(records.size, 0)
})

for (const reload of [false, true]) {
  test(`暂停撤销落盘失败${reload ? '后换代' : '且解除暂停后'}，不重投旧消息并重试落盘`, async () => {
    const records = new Map()
    const journalState = { changes: new Map(), cancelUnrestored: false }
    let writable = false
    let attempts = 0
    const journal = {
      list: () => [...records.values()].map((entry) => ({ ...entry })),
      put(entry) {
        if (entry.cancelled && !writable) throw new Error('fixture: cancellation write failed')
        records.set(entry.id, { ...entry })
      },
      remove: (id) => records.delete(id),
    }
    const end = turnEnd(0, TURN, unknownFailure)
    let h = createHarness({ journal, journalState, injectFault(stage) {
      if (stage === 'followup' && ++attempts === 1) throw new Error('fixture: before admission')
    } })
    await h.emit(end)
    h.timers.flush()
    assert.equal(attempts, 1)
    assert.ok(records.get('s1')?.messageId)
    h.engine.updateConfig(resolveConfig({ paused: true }))
    assert.notEqual(records.get('s1')?.cancelled, true)
    if (reload) {
      h.engine.dispose()
      assert.equal(h.timers.count(), 0)
      h = createHarness({ journal, journalState, config: { paused: true } })
      h.session.events.push(end)
    }
    h.engine.updateConfig(resolveConfig({ paused: false }))
    await drainRecovery(h, 4)
    assert.equal(attempts, 1, '未落盘的暂停撤销也不得被旧记录覆盖')
    assert.equal(h.sent.length, 0)
    assert.equal(h.engine.ownsRecovery('s1', [end]), true, '同一旧回合不能由冷扫绕过')
    writable = true
    await drainRecovery(h)
    assert.equal(records.get('s1')?.cancelled, true)
    await h.emit(turnStart(1, TURN + 1))
    await h.emit(turnEnd(2, TURN + 1, unknownFailure))
    await drainRecovery(h)
    assert.equal(h.sent.length, 1, '暂停不能封锁之后的新回合')
  })
}

for (const boundary of ['新回合', '排队输入']) {
  test(`构造补发消息期间出现${boundary}，不按旧裁决投递`, async () => {
    let injected = false
    const h = createHarness({ injectFault(stage) {
      if (stage !== 'message' || injected) return
      injected = true
      h.emit(boundary === '新回合' ? turnStart(1, TURN + 1) : queueAppend(1, 'next-turn'))
    } })
    await h.emit(turnEnd(0, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(injected, true)
    assert.deepEqual(h.sent, [])
    assert.deepEqual(h.steered.map(isQueuedResume), boundary === '排队输入' ? [true] : [])
  })
}

test('当前回合零产出到顶：引擎接管前的历史真人消息不能给冷扫解封', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  const history = h.session.events
  history.push(turnStart(0, 1), userMessage(1, 'user', 'old'), turnEnd(2, 1, { kind: 'completed' }))
  await h.emit(turnStart(3, 2))
  await h.emit(userMessage(4, 'keep-working:resume'))
  await h.emit(turnEnd(5, 2, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length + h.steered.length, 0)
  const owned = h.engine.ownsRecovery('s1', history)
  let submitted = 0
  h.engine.recoverFromScan('s1', history, 'scan-1', () => { submitted += 1 })
  assert.deepEqual({ owned, submitted }, { owned: true, submitted: 0 })
})

test('有别的恢复持有记录时，冷扫请求不会绕开所有权投递', async () => {
  const h = createHarness()
  const end = turnEnd(0, TURN, unknownFailure)
  await h.emit(end)
  let submitted = 0
  assert.notEqual(h.engine.recoverFromScan('s1', [end], 'scan-1', () => { submitted += 1 }), false)
  assert.equal(submitted, 0)
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

for (const unread of [false, true]) {
  test(`启动即暂停时，${unread ? '暂时读不到' : '已落盘'}的旧补发不在解除暂停后复活`, async () => {
    const end = turnEnd(0, TURN, unknownFailure)
    const records = new Map([['s1', { id: 's1', seq: 0, turn: TURN, dueAt: START_TIME }]])
    let readable = !unread
    const h = createHarness({ config: { paused: true, scanOnBoot: false }, journal: {
      list(onReadError) {
        if (!readable) {
          onReadError(new Error('fixture: read failed while pausing'))
          return []
        }
        return [...records.values()].map((entry) => ({ ...entry }))
      },
      put: (entry) => records.set(entry.id, { ...entry }),
      remove: (id) => records.delete(id),
    } })
    h.session.events.push(end)
    h.engine.updateConfig(resolveConfig({ paused: false, scanOnBoot: false }))
    readable = true
    await drainRecovery(h)
    assert.deepEqual(h.sent, [])
    assert.equal(records.get('s1')?.cancelled, true)
  })
}

test('暂停清理遇到旧记录不可读，解除后新回合的补发仍可跨代接回', async () => {
  const journalState = { changes: new Map() }
  const records = new Map([['old', { id: 'old', seq: 0, turn: TURN, dueAt: START_TIME }]])
  let readable = false
  const journal = {
    list(onReadError) {
      if (!readable) onReadError(new Error('fixture: old record unreadable'))
      return [...records.values()].filter((entry) => readable || entry.id !== 'old').map((entry) => ({ ...entry }))
    },
    put: (entry) => records.set(entry.id, { ...entry }),
    remove: (id) => records.delete(id),
  }
  let h = createHarness({ journal, journalState, config: { paused: true } })
  h.engine.updateConfig(resolveConfig({ paused: false }))
  const end = turnEnd(0, TURN, unknownFailure)
  await h.emit(end)
  h.engine.dispose()
  readable = true
  h = createHarness({ journal, journalState })
  h.session.events.push(end)
  await drainRecovery(h, 4)
  assert.equal(records.get('old')?.cancelled, true)
  assert.equal(h.sent.length, 1)
})

test('过期的撤销回执无法删除，仍不挡冷扫提交新回合', async () => {
  let record = { id: 's1', seq: 0, turn: TURN, dueAt: START_TIME, cancelled: true }
  const h = createHarness({ journal: {
    list: () => [record],
    put: (entry) => { record = { ...entry } },
    remove() { throw new Error('fixture: record cannot be removed') },
  } })
  const history = [turnEnd(0, TURN, unknownFailure), turnStart(1, TURN + 1), turnEnd(2, TURN + 1, unknownFailure)]
  h.session.events.push(...history)
  await drainRecovery(h, 1)
  let submitted = 0
  h.engine.recoverFromScan('s1', history, 'new-cold', () => { submitted += 1 })
  await drainRecovery(h)
  assert.equal(submitted, 1)
  assert.equal(record.seq, 2, '迟到的清理不能删除新回合的回执')
})

test('恢复故障注入：诊断日志失败不会中断重排', async () => {
  let first = true
  const h = createHarness({ injectFault(stage) {
    if (stage === 'log') throw new Error('logger not ready')
    if (stage === 'followup' && first) {
      first = false
      throw new Error('unexpected send error')
    }
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('恢复记录超过闲置状态上限时仍有所有权，卸载取消所有定时器', () => {
  const entries = Array.from({ length: MAX_SESSION_STATES + 1 }, (_, i) => ({
    id: `pending-${i}`, seq: 0, turn: TURN, dueAt: START_TIME,
  }))
  const h = createHarness({ journal: { list: () => entries } })
  assert.ok(entries.every(({ id }) => h.engine.ownsRecovery(id)))
  h.engine.dispose()
  assert.equal(h.timers.count(), 0)
})

test('恢复故障注入：原会话物化连续报未知错误，恢复后只补一次文本', async () => {
  let available = false
  let attempts = 0
  const h = createHarness({ isAgentAvailable: () => available, async resolveAgent() {
    if (++attempts <= 5) throw new Error('unexpected materialization error')
    available = true
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.steered.length, 0)
})

test('恢复故障注入：补发记录暂时写不进，恢复后只补一次文本', async () => {
  let failures = 4
  const h = createHarness({ journal: {
    list: () => [],
    put() { if (failures-- > 0) throw new Error('unexpected journal write error') },
    remove() {},
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.timers.count(), 0)
})

test('发送前发现真人输入滞留时改为插队继续', async () => {
  const h = createHarness()
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await h.emit(queueAppend(1, 'next-turn', '真人插话'))
  await drainRecovery(h)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
})

for (const [label, newer] of [
  ['真人回合', turnStart(1, TURN + 1)],
  ['用户停止', turnEnd(1, TURN + 1, { kind: 'aborted', reason: { kind: 'user' } })],
]) {
  test(`发送前补查到漏收的${label}时撤销旧补发`, async () => {
    const h = createHarness()
    await h.emit(turnEnd(0, TURN, unknownFailure))
    h.session.events.push(newer)
    await drainRecovery(h)
    assert.deepEqual(h.sent, [])
    assert.deepEqual(h.steered, [])
  })
}

test('恢复故障注入：宿主已入队后抛错，复核时只插队一次不重复补文案', async () => {
  const accepted = []
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const h = createHarness({ goals, injectFault(phase, message, events) {
    if (phase !== 'followup') return
    accepted.push(message.id)
    events.push(event(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }))
    throw new Error('unexpected error after admission')
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await tickRecovery(h)
  assert.deepEqual(writes, [], '入队后抛错仍不是成功返回')
  await drainRecovery(h)
  assert.equal(accepted.length, 1)
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 3 }]])
  assert.equal(h.timers.count(), 0)
})

for (const channel of ['followup', 'steer']) {
  test(`${channel} 拒发不恢复，重试成功后只恢复同步返回时的新暂停目标`, async () => {
    let goal = { id: 'g1', revision: 1, phase: 'paused' }
    const { goals, writes } = trackGoals(() => ({ ...goal }))
    const h = createHarness({ goals })
    const submit = h.agent[channel]
    let attempts = 0
    h.agent[channel] = (message) => {
      attempts += 1
      if (attempts === 1) throw new Error('rejected')
      submit(message)
      goal = { id: 'g2', revision: 7, phase: 'paused' }
    }
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    if (channel === 'steer') h.emit(queueAppend(2, 'next-turn'))
    await h.emit(turnEnd(3, TURN, unknownFailure))
    await tickRecovery(h)
    assert.equal(attempts, 1)
    assert.deepEqual(writes, [])
    assert.equal(h.sent.length + h.steered.length, 0)
    await drainRecovery(h)
    assert.equal(attempts, 2)
    assert.deepEqual(h.sent.map((message) => message.source.kind), channel === 'followup' ? ['keep-working:resume'] : [])
    assert.deepEqual(h.steered.map(isQueuedResume), channel === 'steer' ? [true] : [])
    assert.deepEqual(writes, [['resume', 's1', { id: 'g2', revision: 7 }]])
    assert.equal(h.timers.count(), 0)
  })
}

test('恢复故障注入：离线探测同步抛错仍可投递', async () => {
  const h = createHarness({ probe() { throw new Error('unexpected sync probe error') } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('S1 有文件写入且末行无标记:登记一次并发送结案提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(assistant(3, TURN, '改好了'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 1)
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /TASK_DONE/)
})

test('S2 末行 TASK_DONE:不发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '结论\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S2c 写入后末行 TASK_DONE:结案,不提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write', JSON.stringify({ file_path: 'C:/tmp/restart-watchdog.ps1' })))
  h.emit(assistant(3, TURN, '完成\nTASK_DONE'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S2d enforceClosure 关闭:正常结束即结案,不补结案提醒', async () => {
  const h = createHarness({ config: { enforceClosure: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '结论如上,没有标记'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S2e enforceClosure 关闭:写文件后没标记也不提醒', async () => {
  const h = createHarness({ config: { enforceClosure: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(assistant(3, TURN, '改好了'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S2e enforceClosure 关闭:末条只剩思考仍按空回合恢复', async () => {
  const h = createHarness({ config: { enforceClosure: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '先说明在查什么'))
  h.emit(reasoningOnly(3, TURN))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '末步没交代就不算完成')
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S2f enforceClosure 关闭:空回合仍由空回合开关决定', async () => {
  const on = createHarness({ config: { enforceClosure: false } })
  on.emit(turnStart(0, TURN))
  on.emit(userMessage(1))
  await on.emit(turnEnd(2, TURN, { kind: 'completed' }))
  on.timers.flush()
  assert.equal(on.sent.length, 1, '静默回合仍按空回合开关恢复')

  const off = createHarness({ config: { enforceClosure: false, resumeSilentTurns: false } })
  off.emit(turnStart(0, TURN))
  off.emit(userMessage(1))
  await off.emit(turnEnd(2, TURN, { kind: 'completed' }))
  assert.equal(off.timers.count(), 0)
})

test('S2g enforceClosure 关闭:present-only 回合仍按空回合处理', async () => {
  const h = createHarness({ config: { enforceClosure: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(presented(2, TURN))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '末条无文本,交不交付都不算交代')
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S3 子会话:不发送', async () => {
  const h = createHarness({ origin: 'subagent' })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '没结案'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
})

test('S3b 旧格式子会话(parentSession + delegationDepth):不发送;普通 fork 照常', async () => {
  for (const header of [
    { parentSession: 'root', delegationDepth: 1 },
    { parentSession: 'root', delegationDepth: 2 },
  ]) {
    const h = createHarness({ header })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    h.emit(assistant(2, TURN, '没结案'))
    await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
    assert.equal(h.timers.count(), 0)
  }
  const fork = createHarness({ header: { parentSession: 'root', delegationDepth: 0 } })
  fork.emit(turnStart(0, TURN))
  fork.emit(userMessage(1))
  fork.emit(assistant(2, TURN, '没结案'))
  await fork.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.ok(fork.timers.count() > 0, 'depth 0 是普通 fork,不得按子会话跳过')
})

test('S4 超过快重试额度后转低频:长任务不会停到真人回来', async () => {
  const h = createHarness({ config: { maxConsecutive: 2, backoffMaxMs: 300_000 } })
  // 回合号必须逐轮递增:turnSlice 按首个匹配回合切片,复用 id 会读到上一轮事件
  await h.runTurn(0, 1)
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 60_000)
  await h.runTurn(10, 2)
  assert.equal(h.sent.length, 2)
  h.advanceTo(h.now() + 60_000)
  await h.runTurn(20, 3, '没结案', { flush: false })
  assert.equal(h.sent.length, 2)
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '可见输出算产出,退避与零产出计数清零')
  h.timers.flush()
  assert.equal(h.sent.length, 3, '低频仍要发送,连续失败不等于放弃任务')
})

test('S4b 正常结案清零连续计数:低频之后回到快重试', async () => {
  const h = createHarness({ config: { maxConsecutive: 2, backoffMaxMs: 300_000 } })
  const run = (seq, turn, text = '没结案', options) => h.runTurn(seq, turn, text, options)
  await run(0, 1)
  h.advanceTo(h.now() + 60_000)
  await run(10, 2)
  assert.equal(h.sent.length, 2)
  h.advanceTo(h.now() + 600_000)
  await run(20, 3)
  assert.equal(h.sent.length, 3, '超过额度后低频发送')
  await run(30, 4, '结论\nTASK_DONE')
  assert.equal(h.sent.length, 3, '结案本身不发送')
  h.advanceTo(h.now() + 600_000)
  await run(40, 5, '没结案', { flush: false })
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '结案已清零计数,下一轮回到宽限期节奏')
  h.timers.flush()
  assert.equal(h.sent.length, 4)
})

test('S4c 封顶后用户重新发起回合:额度恢复', async () => {
  const h = createHarness({ config: { maxConsecutive: 1, backoffMaxMs: 300_000 } })
  await h.runTurn(0, 1)
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 60_000)
  await h.runTurn(10, 2, '没结案', { flush: false })
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '插件 followup 的回合也有可见输出,按产出清零')
  h.timers.flush()
  assert.equal(h.sent.length, 2)
  // 真人接管:回到快重试节奏
  await h.runTurn(20, 3, '没结案', { human: true, flush: false })
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '新人消息首次重置后按宽限与冷却差值安排')
  h.timers.flush()
  assert.equal(h.sent.length, 3)
})

test('S4d 自投递回合未真正开始:用户回合仍恢复额度', async () => {
  const h = createHarness({ config: { maxConsecutive: 1 } })
  await h.runTurn(0, 1)
  assert.equal(h.sent.length, 1)
  // followup 被宿主吞掉、没有新回合:下一轮真人回合不得被当成插件自己的回合
  h.advanceTo(h.now() + 600_000)
  await h.runTurn(10, 2, '没结案', { human: true })
  assert.equal(h.sent.length, 2)
})

test('S5 用户中途插话:回合仍未结案,照常补提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '先看看'))
  h.emit(userMessage(3, 'user'))
  h.emit(assistant(4, TURN, '好的'))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '人的插话不改变回合未结案这一事实')
  assert.match(textOf(h.sent[0]), /TASK_DONE/)
})

test('S5a 插话后末条只剩思考:写入过也按空回合恢复', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'edit'))
  h.emit(userMessage(3, 'user'))
  h.emit(assistant(4, TURN, '按你说的改'))
  h.emit(reasoningOnly(5, TURN))
  await h.emit(turnEnd(6, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S5b 插话且回合无可见输出:按空回合补发', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'read'))
  h.emit(userMessage(3, 'user'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S5c 末条只剩思考:前面交代过也不算回答,写入过照样按空回合恢复', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(assistant(3, TURN, '先说明在改什么'))
  h.emit(reasoningOnly(4, TURN))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S5d 末条只剩思考且没写文件:按空回合补发', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '先说明在查什么'))
  h.emit(reasoningOnly(3, TURN))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S6 可重试错误:发送继续文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S6b 可重试错误但已 present:仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(presented(2, TURN))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, 'present 只是中途交付,不是被打断回合的结案凭据')
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S6b2 错误回合末行 TASK_DONE:视为模型显式结案,不发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '结论\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S6d 网关断流包装成 INVALID_REQUEST:仍发送继续文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(
    turnEnd(2, TURN, {
      kind: 'error',
      error: {
        code: 'INVALID_REQUEST',
        message:
          "litellm.APIConnectionError: Response payload is not completed: <TransferEncodingError: 400>. ConnectionResetError(104, 'Connection reset by peer')",
      },
    }),
  )
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S6c 墙钟回拨:冷却差值不得放大定时器延迟', async () => {
  const h = createHarness({ config: { backoffFactor: 1 } })
  await h.runTurn(0, 1, '没结案')
  h.advanceTo(h.now() + 10_000)
  await h.runTurn(10, 2, '没结案')

  // 回拨 1h:now() - lastAttemptAt 为负,负差值必须按 0 处理
  h.advanceTo(h.now() - 3_600_000)
  h.emit(turnStart(20, 3))
  h.emit(userMessage(21))
  await h.emit(turnEnd(22, 3, { kind: 'max-tokens' }))
  assert.equal(h.timers.nextAt() - h.now(), 20_000, '冷却延迟不得被负时间差放大')
  h.timers.flush()
})

test('S7 请求结构错误也自动恢复:上下文超限仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S7c AUTH 错误仍重试', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'AUTH', message: 'invalid api key' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '鉴权失败可能只是某条上游通道')
})

test('S7b 默认永久错误也恢复:上下文超限也重试', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'the request failed' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '默认全部重试,连续上限负责收敛')
})

test('S8 max-tokens:发送截断文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /输出上限/)
})

test('S8b max-tokens 但已 present:仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(presented(2, TURN))
  await h.emit(turnEnd(3, TURN, { kind: 'max-tokens' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '截断的回合没走完,present 不能代替结案')
  assert.match(textOf(h.sent[0]), /输出上限/)
})

test('S8b2 blocked 但已 present:仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(presented(2, TURN))
  await h.emit(turnEnd(3, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, 'pre-step 拒绝不是模型的结案声明')
})

test('S9 interrupted:发送重启文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'interrupted' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S9b interrupted 即使末行 TASK_DONE:仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '完成\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'interrupted' }))
  assert.equal(h.timers.count(), 1)
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S10 用户取消:不发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
  assert.equal(h.timers.count(), 0)
})

test('S11 宿主重启取消:按 interrupted 恢复', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0, '旧 agent 正在释放')
  h.replaceAgent()
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('S11b 宿主重启取消即使末行 TASK_DONE:仍发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '完成\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }))
  assert.equal(h.timers.count(), 1)
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  h.replaceAgent()
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('S11c 宿主预检拒绝(blocked):按中断补消息', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '做到一半'))
  await h.emit(turnEnd(3, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /结果未知/)
})

test('S11d blocked 但末行已结案:不发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '结论\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'blocked' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

for (const [label, view, config, resume] of [
  ['S11e 预检拒绝', { phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }, {}, false],
  ['S11h 模型自述受阻', { phase: 'blocked', blockedReason: { code: 'model-reported', message: '缺凭据' } }, {}, false],
  ['S11w 长期目标完结', { phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }, {}, false],
  ['S11g 暂停目标', { phase: 'paused', roundsStarted: 5, maxGoalRounds: 5 }, {}, true],
  ['禁用目标恢复', { phase: 'paused' }, { resumeGoals: false }, false],
  ['禁用暂停目标恢复', { phase: 'paused' }, { resumePausedGoals: false }, false],
  ['双开关关闭', { phase: 'paused' }, { resumeGoals: false, resumePausedGoals: false }, false],
]) {
  for (const [kind, queued, expectedText] of [
    ['error', false, '[keepWork] 错误后继续'],
    ['blocked', false, '[keepWork] 中断后继续'],
    ['blocked', true, undefined],
  ]) {
    test(`实时恢复 ${kind}：${label}，${queued ? '插队继续' : '保留模板'}，${resume ? '发送后恢复' : '目标零写入'}`, async () => {
      const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 4, ...view }))
      const h = createHarness({ goals, config: { ...config, continueText: '[keepWork] 错误后继续', continueTextInterrupted: '[keepWork] 中断后继续' } })
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      if (queued) h.emit(queueAppend(2, 'next-turn', '真人排队指令'))
      await h.emit(turnEnd(3, TURN, kind === 'error' ? { kind, error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } } : { kind }))
      assert.deepEqual(writes, [], '尚未发送不得恢复')
      await drainRecovery(h)
      assert.deepEqual(h.steered.map(isQueuedResume), queued ? [true] : [])
      assert.deepEqual(h.sent.map(textOf), queued ? [] : [expectedText])
      if (!queued) assert.deepEqual(h.sent[0].source, { kind: 'keep-working:resume' })
      assert.deepEqual(writes, resume ? [['resume', 's1', { id: 'g1', revision: 4 }]] : [])
      assert.equal(h.timers.count(), 0)
    })
  }
}

test('实时恢复普通对话:active 目标三态异常边界照常投递且零目标写入', async () => {
  for (const activation of ['armed', 'disarmed', undefined]) {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 4, phase: 'active', ...(activation === undefined ? {} : { activation }) }))
    const h = createHarness({ goals })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
    h.timers.flush()
    assert.equal(h.sent.length, 1, `activation=${activation ?? '缺失'} 异常边界照常恢复`)
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0, `activation=${activation ?? '缺失'} 不排任何发送`)
  }
})

async function blockedAgain(phase = 'blocked', config = {}) {
  const goal = { id: 'g1', revision: 3, phase, roundsStarted: 2, maxGoalRounds: 9 }
  const { goals, writes } = trackGoals(() => ({ ...goal }))
  const h = createHarness({ goals, config: { cooldownMs: 20_000, ...config } })
  await h.emit(turnStart(0, 1))
  await h.emit(userMessage(1))
  await h.emit(turnEnd(2, 1, { kind: 'blocked' }))
  await tickRecovery(h)
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 1_000)
  await h.emit(turnStart(10, 2))
  await h.emit(userMessage(11, 'user', h.sent[0].id))
  await h.emit(turnEnd(12, 2, { kind: 'blocked' }))
  return { h, goal, writes }
}

test('S11f 冷却中再次被拒：只在普通恢复到点后补发，blocked 始终零写入', async () => {
  const { h, writes } = await blockedAgain()
  assert.equal(h.timers.count(), 1)
  assert.equal(h.timers.nextAt(), START_TIME + 3_000 + 20_000)
  h.timers.flush(h.timers.nextAt() - 1)
  assert.equal(h.sent.length, 1)
  await drainRecovery(h)
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume', 'keep-working:resume'])
  assert.match(textOf(h.sent[1]), /上一步结果未知/)
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

for (const [label, replacement] of [
  ['同一目标修订', { id: 'g1', revision: 4 }],
  ['替换目标', { id: 'g2', revision: 1 }],
]) {
  test(`${label}：发送同步返回后重读最新暂停目标，不再排独立定时器`, async () => {
    const { h, goal, writes } = await blockedAgain('paused', { graceMs: 30_000, cooldownMs: 0 })
    const followup = h.agent.followup
    h.agent.followup = (message) => {
      followup(message)
      Object.assign(goal, replacement)
    }
    assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 3 }]])
    await drainRecovery(h)
    assert.equal(h.sent.length, 2)
    assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 3 }], ['resume', 's1', replacement]])
    assert.equal(h.timers.count(), 0)
  })
}

test('同一目标冷却中再次 blocked 达到零产出上限：撤销旧定时器，禁止重复投递', async () => {
  const { h, writes } = await blockedAgain('blocked', { graceMs: 30_000 })
  await h.emit(turnStart(20, 3))
  await h.emit(turnEnd(21, 3, { kind: 'blocked' }))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

test('恢复消息受离线探测保护：在线发成功才恢复暂停目标', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const probe = Promise.withResolvers()
  const h = createHarness({ probe: () => probe.promise, goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '离线时挂起')
  assert.deepEqual(writes, [])
  probe.resolve(true)
  await probe.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 3 }]])
})

for (const [label, kind, total] of [['S11q 用户主动取消撤销待补消息', 'user', 1], ['S11r 宿主释放后由新代理补发', 'disposed', 2]]) {
  test(label, async () => {
    const { h, writes } = await blockedAgain('paused')
    assert.equal(h.timers.count(), 1)
    await h.emit(turnStart(30, 3))
    await h.emit(userMessage(31))
    await h.emit(turnEnd(32, 3, { kind: 'aborted', reason: { kind } }))
    await drainRecovery(h, 1)
    assert.equal(h.sent.length, 1)
    assert.equal(writes.length, 1)
    h.replaceAgent()
    await drainRecovery(h)
    assert.equal(h.sent.length, total)
    assert.equal(writes.length, total)
    assert.equal(h.timers.count(), 0)
  })
}

for (const hotUpdate of [false, true]) {
  test(`S11s 运行中不抢方向，空闲后按最新目标补发一次（${hotUpdate ? '热更为零冷却' : '原冷却'}）`, async () => {
    const { h, goal, writes } = await blockedAgain()
    if (hotUpdate) h.engine.updateConfig(resolveConfig({ cooldownMs: 0 }))
    h.agent.status = 'running'
    await tickRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(writes, [])
    assert.ok(h.timers.nextAt() > h.now(), '运行中重试不能空转')
    Object.assign(goal, { id: 'g2', revision: 1, phase: 'paused' })
    h.agent.status = 'idle'
    await drainRecovery(h)
    assert.equal(h.sent.length, 2)
    assert.deepEqual(writes, [['resume', 's1', { id: 'g2', revision: 1 }]])
    assert.equal(h.timers.count(), 0)
  })
}

test('S11n 目标 active 且 armed:异常回合不接管,只补普通消息', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'active', activation: 'armed' }))
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
  assert.deepEqual(writes, [])
})

test('S11o goals 服务缺失:照常补消息', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S11p goals.get 抛错:延迟至可复核后补消息，不修改目标', async () => {
  let ready = false
  const { goals, writes } = trackGoals(() => {
    if (!ready) throw new Error('projection failed')
  })
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  // 重试定时器在异步观察链的微任务里入列,先让链跑完再复核
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0)
  assert.ok(h.timers.count() > 0, '读取异常挂起重试,不投递也不放弃')
  assert.deepEqual(writes, [])
  ready = true
  h.advanceTo(h.now() + 60_000)
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [])
})

for (const phase of ['paused', 'blocked']) {
  for (const [label, options] of [
    ['S11i 全局暂停', { config: { paused: true } }],
    ['S11j 子会话', { origin: 'subagent' }],
    ['S11k 会话已归档', { archived: ['s1'] }],
  ]) {
    test(`${label}：${phase} 目标遇到 blocked 不发消息也不写目标`, async () => {
      const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase }))
      const h = createHarness({ goals, ...options })
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
      await drainRecovery(h)
      assert.deepEqual(writes, [])
      assert.equal(h.sent.length + h.steered.length, 0)
      assert.equal(h.timers.count(), 0)
    })
  }
}

test('S11l 目标已完结:blocked 按普通中断补消息', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 9, phase: 'complete' }))
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [])
})

test('S11x 目标已完结：有输出但失败收尾补普通消息，不重建长期目标', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 9, phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }))
  const h = createHarness({ goals, config: { graceMs: 0, cooldownMs: 0 } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '阶段完成'))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'X', message: 'x' } }))
  await drainRecovery(h)
  assert.deepEqual(writes, [])
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
})

test('S11m 暂停目标恢复报轮次耗尽：只告警，不扩轮或重发', async () => {
  const writes = []
  const goals = {
    ...trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }), writes).goals,
    resume: () => {
      writes.push('resume')
      throw new Error('round budget exhausted')
    },
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  await drainRecovery(h)
  assert.deepEqual(writes, ['resume'])
  assert.equal(h.sent.length, 1)
  assert.match(h.warnings[0], /round budget exhausted/)
  assert.equal(h.timers.count(), 0)
})

for (const failure of [false, true]) {
  test(`暂停使在途观察作废（${failure ? '读取失败' : '读取成功'}）`, async () => {
    const view = Promise.withResolvers()
    let events
    const h = createHarness({ observe: (_id, _options, snapshot) => {
      events = snapshot
      return view.promise
    } })
    await h.emit(turnStart(0, TURN))
    await h.emit(userMessage(1))
    await h.emit(assistant(2, TURN, '没结案'))
    const observing = h.emit(turnEnd(3, TURN, { kind: 'completed' }))
    h.engine.updateConfig(resolveConfig({ paused: true }))
    h.engine.updateConfig(resolveConfig())
    if (failure) view.reject(new Error('读取失败'))
    else view.resolve({ events })
    await observing
    assert.equal(h.timers.count(), 0)
    assert.deepEqual(h.sent, [])
  })
}

test('会话在恢复宽限期内被归档:到点不投递', async () => {
  const archived = []
  const h = createHarness({ archived })
  await h.runTurn(0, TURN, '尚未结案', { flush: false })
  archived.push('s1')
  h.timers.flush()
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.steered, [])
})

test('非暂停配置更新保留已排定的恢复;暂停清除恢复并不在解除后重放', async () => {
  const h = createHarness()
  await h.emit(turnEnd(0, TURN, { kind: 'max-tokens' }))
  h.engine.updateConfig(resolveConfig({ graceMs: 0 }))
  assert.equal(h.engine.ownsRecovery('s1'), true)
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.equal(h.engine.ownsRecovery('s1'), false)

  await h.emit(turnEnd(1, TURN + 1, { kind: 'max-tokens' }))
  h.engine.updateConfig(resolveConfig({ paused: true }))
  assert.equal(h.engine.ownsRecovery('s1'), false)
  h.engine.updateConfig(resolveConfig())
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('只读查询识别在途观察与只剩定时器的读取重试', async () => {
  const first = Promise.withResolvers()
  const retry = Promise.withResolvers()
  let observation = first.promise
  const h = createHarness({ observe: () => observation })
  assert.equal(h.engine.ownsRecovery('other'), false)
  assert.equal(h.engine.stateCount(), 0, '查询不得为冷扫候选分配状态')
  const ending = h.emit(turnEnd(0, TURN, { kind: 'max-tokens' }))
  assert.equal(h.engine.ownsRecovery('s1'), true)
  first.reject(new Error('读取失败'))
  await ending
  assert.equal(h.engine.ownsRecovery('s1'), true)
  observation = retry.promise
  h.timers.flush()
  assert.equal(h.engine.ownsRecovery('s1'), true, '读重试已经点火，但仍持有恢复权')
  retry.resolve(undefined)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.engine.ownsRecovery('s1'), true, '无观察结果不等于已裁决')
})

test('只读查询识别只剩待补消息的会话', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }
  const h = createHarness({
    config: { graceMs: 30_000 },
    goals: { get: () => ({ ...goal }), resume: () => { throw new Error('round budget exhausted') } },
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.equal(h.engine.ownsRecovery('s1'), true, '待补发期间仍然持有恢复权')
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.engine.ownsRecovery('s1'), false)
})

test('S12 维护轮:不发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN, 'message-ops'))
  h.emit(assistant(1, TURN, '压缩完成'))
  await h.emit(turnEnd(2, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
})

test('S13 宽限期内开启新回合:取消待发送', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '没结案'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 1)
  h.emit(turnStart(4, TURN + 1))
  assert.equal(h.timers.count(), 0)
})

test('S14 非用户发起回合:不发送结案提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'goal'))
  h.emit(assistant(2, TURN, '没结案'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
})

test('S15 无可见输出的回合:发送 silent 文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /没有可见输出/)
})

test('S17 交付之后又写文件且末行无标记:仍需提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(presented(3, TURN))
  h.emit(toolCall(4, TURN, 'edit'))
  h.emit(assistant(5, TURN, '又改了'))
  await h.emit(turnEnd(6, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 1)
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S17b 交付之后写补充文档且末行 TASK_DONE:结案,不提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write', '{"file_path":"docs/a.md"}'))
  h.emit(presented(3, TURN))
  h.emit(toolCall(4, TURN, 'edit', '{"file_path":"docs/b.md"}'))
  h.emit(toolCall(5, TURN, 'edit', '{"file_path":".work/plan.md"}'))
  h.emit(assistant(6, TURN, '补充文档已同步,可以复测\nTASK_DONE'))
  await h.emit(turnEnd(7, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S17c 交付之后改到交付文件本身,末行无标记:仍提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write', '{"file_path":"docs/a.md"}'))
  h.emit(presented(3, TURN, 'docs/a.md'))
  h.emit(toolCall(4, TURN, 'edit', '{"file_path":"docs/a.md"}'))
  h.emit(assistant(5, TURN, '又改了说明'))
  await h.emit(turnEnd(6, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 1)
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S16 自己发出的消息不算用户接管', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '没结案'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  const autoId = h.sent[0].id

  h.advanceTo(h.now() + 60_000)
  h.emit(turnStart(4, TURN + 1))
  h.emit(userMessage(5, 'user', autoId))
  h.emit(assistant(6, TURN + 1, '仍然没结案'))
  await h.emit(turnEnd(7, TURN + 1, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 2)
})

test('卸载后不再响应事件', async () => {
  const h = createHarness()
  h.engine.dispose()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  assert.equal(h.timers.count(), 0)
})

test('实时判定走 sessionQuery.observeSession,不读 deprecated 的 snapshotEvents', async () => {
  const seen = []
  const h = createHarness({ onObserve: (id, options) => seen.push({ id, options }) })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  assert.deepEqual(seen, [{ id: 's1', options: { projectionMode: 'none' } }], '每回合只观察一次且不计算投影')
})

test('观察暂时返回空值时保留补发，恢复后恰好发送一次', async () => {
  let available = false
  const h = createHarness({ observe: (_id, _options, events) => available ? { events: [...events] } : undefined })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  assert.equal(h.sent.length, 0)
  available = true
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('会话状态表有界:闲置会话超过上限后回收最旧条目', () => {
  const h = createHarness()
  for (let index = 0; index <= MAX_SESSION_STATES; index += 1) {
    h.engine.onSessionEvent({ id: `session-${index}`, header: {} }, turnStart(index, 1))
  }
  assert.equal(h.engine.stateCount(), MAX_SESSION_STATES, '闲置状态不得无界增长')
})

test('观察在途时开启新回合:旧回合判定作废', async () => {
  let release
  const h = createHarness({
    observe: () => new Promise((resolve) => {
      release = () => resolve({ events: [...h.session.events], [Symbol.dispose]() {} })
    }),
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  const ending = h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  h.emit(turnStart(3, TURN + 1))
  release()
  await ending
  assert.equal(h.timers.count(), 0, '观察期间开了新回合,旧判定不得再排恢复')
})

test('离线时挂起,联网后补发', async () => {
  let online = false
  const h = createHarness({ probe: async () => online })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 1)

  online = true
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
})

test('离线探测抛错时按在线处理', async () => {
  const h = createHarness({
    probe: async () => {
      throw new Error('probe failed')
    },
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
})

test('P2-40 离线探测在途时开启新回合:探测完成后不补发', async () => {
  let resolveProbe
  const h = createHarness({
    probe: () => new Promise((resolve) => {
      resolveProbe = resolve
    }),
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  h.timers.flush()
  assert.equal(typeof resolveProbe, 'function', '宽限期到点后应发起探测')
  assert.equal(h.engine.ownsRecovery('s1'), true, '只剩离线探测的裁决仍持有恢复权')

  // 探测在途,用户已开新回合:取消必须能作废在途结果
  h.emit(turnStart(3, TURN + 1))
  assert.equal(h.engine.ownsRecovery('s1'), false)
  resolveProbe(true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 0)
})

test('S18 插件补发的回合里用户插话:未结案仍补提醒', async () => {
  const h = createHarness({ config: { maxConsecutive: 5 } })
  await h.runTurn(0, 1, '没结案', { human: true })
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 60_000)
  // 第二回合由 auto-1 发起,真人随后插了一条
  const autoId = h.sent.at(-1).id
  h.emit(turnStart(10, 2))
  h.emit(userMessage(11, 'user', autoId))
  h.emit(userMessage(12, 'user', 'm-12'))
  h.emit(assistant(13, 2, '没结案'))
  await h.emit(turnEnd(14, 2, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 2, '插话不是结案凭据,提醒照发')
})

// 正常结案不会单独恢复目标，不区分真人、插件和目标发起。
function closingGoalHarness(phase) {
  const goal = {
    id: 'g1', revision: 4, phase, activation: 'disarmed',
    roundsStarted: 2, maxGoalRounds: 9, objective: '把看板改好',
  }
  const { goals, writes } = trackGoals(() => ({ ...goal }))
  const h = createHarness({ goals, config: { cooldownMs: 0, graceMs: 0 } })
  return { h, writes }
}

for (const phase of ['blocked', 'paused', 'complete']) {
  for (const source of ['user', 'goal']) {
    test(`${source} 发起的回合正常结案：${phase} 目标保持原样`, async () => {
      const { h, writes } = closingGoalHarness(phase)
      await h.emit(turnStart(0, TURN))
      h.emit(userMessage(1, source))
      h.emit(assistant(2, TURN, '做完了\nTASK_DONE'))
      await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
      await drainRecovery(h)
      assert.deepEqual(writes, [])
      assert.equal(h.sent.length + h.steered.length, 0)
      assert.equal(h.timers.count(), 0)
    })
  }
}

test('失败类终态：blocked 目标只补普通消息', async () => {
  const { h, writes } = closingGoalHarness('blocked')
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
})

test('目标已 active:普通结案不干预,异常终态只补普通恢复且不碰目标', async () => {
  const { h, writes } = closingGoalHarness('active')
  await h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'user', 'm-human'))
  h.emit(assistant(2, TURN, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
  h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11))
  await h.emit(turnEnd(12, TURN + 1, { kind: 'blocked' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length, 1, 'active 异常终态照常补普通恢复')
})

test('真人驾驶的回合正常结案:paused 目标不接回', async () => {
  const { h, writes } = closingGoalHarness('paused')
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 4 }]])
  assert.equal(h.sent.length, 1, '前置失败回合已投递一次')
  // 真人自己开的回合:发起消息 id 不在插件 sentIds 里
  h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'user', 'm-human'))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 4 }]])
  assert.equal(h.sent.length, 1, '真人结案不增加投递')
  assert.equal(h.steered.length, 0)
})

test('无目标对话正常结案:不接回也不补消息', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'SERVER', message: 'boom' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  await h.runTurn(10, TURN + 1, '做完了\nTASK_DONE')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1, '无目标结案照旧收口')
  assert.equal(h.steered.length, 0)
  assert.equal(h.timers.count(), 0)
})

test('正常结案但真人中途插话:不接回目标', async () => {
  const { h, writes } = closingGoalHarness('blocked')
  // driver 发起的回合里真人补了一条指令,又以 TASK_DONE 收尾:人已介入,不接回
  await h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'goal'))
  h.emit(assistant(2, TURN, '先看看'))
  h.emit(userMessage(3, 'user', 'm-human'))
  h.emit(assistant(4, TURN, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length, 0, '结案后也不补普通恢复文案')
  assert.equal(h.timers.count(), 0)
})

test('插件自投递的回合正常结案：不重试前一轮失败的目标恢复', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 4, phase: 'paused' }))
  goals.resume = (_agent, ref) => {
    writes.push(ref)
    throw new Error('round budget exhausted')
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [{ id: 'g1', revision: 4 }])
  const autoId = h.sent[0].id
  h.advanceTo(h.now() + 60_000)
  await h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'user', autoId))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [{ id: 'g1', revision: 4 }])
  assert.equal(h.sent.length, 1)
  assert.equal(h.timers.count(), 0)
})

test('正常结案无真人介入:active 目标保持零干预', async () => {
  const { h, writes } = closingGoalHarness('active')
  await h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'goal'))
  h.emit(assistant(2, TURN, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 0)
})

test('正常结案无真人介入:无目标不接回也不补消息', async () => {
  const h = createHarness()
  await h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'goal'))
  h.emit(assistant(2, TURN, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 0)
  assert.equal(h.timers.count(), 0)
})

test('正常结案无真人介入:paused 关闭接回时不接管', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 4, phase: 'paused' }),
    resume: () => { resumes += 1 },
  }
  const h = createHarness({ goals, config: { resumePausedGoals: false } })
  await h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'goal'))
  h.emit(assistant(2, TURN, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(resumes, 0, '关闭接回是人工决定,结案也不接')
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 0)
})

test('正常结案无真人介入：冷却结束不再单独恢复暂停目标', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 4, phase: 'paused' }))
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  await tickRecovery(h)
  assert.deepEqual(writes, [['resume', 's1', { id: 'g1', revision: 4 }]])
  await h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'goal'))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush(h.now())
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes.length, 1)
  assert.equal(h.sent.length, 1, '结案回合不新增投递')
  assert.equal(h.timers.count(), 0)
  h.advanceTo(h.now() + 20_000)
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes.length, 1)
  assert.equal(h.sent.length, 1)
  assert.equal(h.timers.count(), 0)
})

test('S19 空回合开关关闭且写了文件:空回合不补发', async () => {
  const h = createHarness({ config: { resumeSilentTurns: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '改没改文件不影响空回合开关')
})

// 真人输入和运行中的提醒不属于插件恢复投递。
test('暂停目标：真人发消息、运行中提醒和已结案均不触发恢复', async () => {
  const { h, writes } = closingGoalHarness('paused')
  h.agent.status = 'running'
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  const reminder = userMessage(2, 'keep-working:reminder')
  await h.emit(event(2, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [reminder.data] }))
  await h.emit(userMessage(3, 'keep-working:reminder', reminder.data.id))
  await drainRecovery(h)
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
  h.agent.status = 'idle'
  await h.emit(assistant(4, TURN, '已完成\nTASK_DONE'))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  await drainRecovery(h)
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
})

test('completed 排队改为插队继续：空回合累计失败，未结案可见输出清零，连续空回合到顶停手', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const h = createHarness({ goals, config: { maxGoalFailures: 2 } })
  for (const [turn, text, expected] of [[1, '', 1], [2, '正在处理', 2], [3, '', 3], [4, '', 3]]) {
    const seq = turn * 10
    await h.emit(turnStart(seq, turn))
    await h.emit(userMessage(seq + 1, 'user', 'same-input'))
    if (turn === 1) await h.emit(queueAppend(seq + 2, 'next-turn'))
    if (text) await h.emit(assistant(seq + 3, turn, text))
    await h.emit(turnEnd(seq + 4, turn, { kind: 'completed' }))
    await drainRecovery(h)
    assert.equal(h.steered.length, expected, `第 ${turn} 轮累计投递次数`)
    assert.equal(writes.length, expected)
    assert.equal(h.sent.length, 0)
  }
  assert.deepEqual(h.steered.map(isQueuedResume), [true, true, true])
  assert.deepEqual(writes, Array(3).fill(['resume', 's1', { id: 'g1', revision: 3 }]))
  assert.equal(h.timers.count(), 0)
})

for (const [label, phase, text, config] of [
  ['active 空回合', 'active', undefined, {}],
  ['active 空白末条', 'active', '  \n ', {}],
  ['active 无末标', 'active', '处理中', {}],
  ['active 已结案', 'active', '已完成\nTASK_DONE', {}],
  ['paused 关闭空回合恢复', 'paused', undefined, { resumeSilentTurns: false }],
  ['paused 关闭强制结案', 'paused', '处理中', { enforceClosure: false }],
  ['paused 已结案', 'paused', '已完成\nTASK_DONE', {}],
]) {
  test(`实时 completed：${label}，真人队列仅在 active 时唤醒`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase }))
    const h = createHarness({ goals, config })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    h.emit(queueAppend(2, 'next-turn'))
    if (text !== undefined) h.emit(assistant(3, TURN, text))
    await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
    await drainRecovery(h)
    assert.equal(h.sent.length, 0)
    assert.equal(h.steered.length, phase === 'active' ? 1 : 0)
    if (phase === 'active') assert.equal(isQueuedResume(h.steered[0]), true)
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0)
  })
}

test('E-Q1 报错回合有排队输入:插队继续,不发错误文案也不追加指令', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '有排队输入时不得先发错误文案')
  assert.deepEqual(h.steered.map(isQueuedResume), [true], '仅插队继续，不携带其它指令')
})

test('E-Q1b 真人队列插队继续，不恢复 blocked 目标', async () => {
  const resumed = []
  const h = createHarness({ goals: {
    get: () => ({ id: 'g1', phase: 'blocked', revision: 1, blockedReason: { code: 'prompt-rejected' } }),
    resume: (_agent, ref) => resumed.push(ref),
  } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.deepEqual(resumed, [])
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
})

test('E-Q2 连续上限用尽后排队输入仍插队继续', async () => {
  const backoffMaxMs = 5 * 60_000
  const h = createHarness({ config: { maxConsecutive: 1, backoffMaxMs } })
  const failure = { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }
  h.emit(turnStart(0, 1))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, 1, failure))
  await tickRecovery(h)
  assert.equal(h.sent.length, 1, '首次报错按上限内恢复')
  const dueAt = h.now() + backoffMaxMs
  h.emit(turnStart(10, 2))
  h.emit(userMessage(11, 'keep-working:resume', h.sent[0].id))
  h.emit(event(12, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [userMessage(1).data] }))
  await h.emit(turnEnd(13, 2, failure))
  assert.equal(h.timers.nextAt(), dueAt, '原真人 ID 退回不会重开快速重试额度')
  h.advanceTo(dueAt - 1)
  h.timers.flush(h.now())
  assert.equal(h.steered.length, 0)
  await tickRecovery(h)
  assert.equal(h.sent.length, 1, '封顶后不再追加恢复文案')
  assert.equal(h.steered.length, 1, '插队继续同样遵守退避')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

test('E-Q3 next-step 只有运行时上下文:不算排队,仍发错误文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(contextAppend(2))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /^\[keepWork\] 继续。/)
})

test('E-Q3b 报错回合 next-step 里漏着子 agent 回灌:插队继续,不追加指令', async () => {
  // 子 agent 的 completion notice / agent message 是 steer 输入,正常由步骤边界 claim;
  // 回合以 error 结束时驱动已 idle,next-step 不会再被任何步骤 claim。
  for (const sourceKind of ['subagent-settled', 'agent-message']) {
    const h = createHarness()
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    h.emit(event(2, 'agent/inbox/spliced', {
      target: 'next-step',
      start: 0,
      inserted: [{
        id: `relay-${sourceKind}`,
        role: 'user',
        source: { kind: sourceKind },
        content: [{ type: 'text', text: 'Background subagent worker finished' }],
      }],
    }))
    await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }))
    h.timers.flush()
    assert.equal(h.sent.length, 0, `${sourceKind}: 队列里有子 agent 回灌,不再补错误文案`)
    assert.deepEqual(h.steered.map(isQueuedResume), [true], `${sourceKind}: 只插队继续，不掺其它指令`)
  }
})

test('E-Q3c 报错回合 next-step 同时有子 agent 回灌与运行时上下文:插队继续', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(contextAppend(2))
  h.emit(event(3, 'agent/inbox/spliced', {
    target: 'next-step',
    start: 1,
    inserted: [{
      id: 'relay-1',
      role: 'user',
      source: { kind: 'subagent-settled' },
      content: [{ type: 'text', text: 'Background subagent finished' }],
    }],
  }))
  await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 1)
  assert.equal(isQueuedResume(h.steered[0]), true)
  assert.equal(h.sent.length, 0)
})

test('E-Q3d 报错回合 next-step 只有运行时上下文:仍发错误文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(contextAppend(2))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0, '运行时上下文不是子 agent 回灌')
  assert.equal(h.sent.length, 1)
})

test('E-Q3e 报错回合仅有 next-step 子 agent 回灌且末行已结案:仍插队继续', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(assistant(2, TURN, '已完成\nTASK_DONE'))
  h.emit(event(3, 'agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [{
      id: 'relay-2',
      role: 'user',
      source: { kind: 'subagent-settled' },
      content: [{ type: 'text', text: 'Background subagent finished' }],
    }],
  }))
  await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 1, '结案标记不能替代插队继续')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

test('E-Q4 中断回合有排队输入:插队继续而不是中断文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-step'))
  await h.emit(turnEnd(3, TURN, { kind: 'interrupted' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 1)
  assert.equal(isQueuedResume(h.steered[0]), true)
})

test('E-Q5 用户主动取消但队列里还有人的指令:不投递,队列留给用户', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
  assert.equal(h.timers.count(), 0, '中断是人的决定,不排任何发送')
  h.timers.flush()
  assert.equal(h.sent.length, 0, '不得用错误文案覆盖人的指令')
  assert.equal(h.steered.length, 0, '用户取消后队列保持原样,由用户自己决定何时继续')
})

test('E-Q5b 用户主动取消且队列为空:不拉起', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '用户取消是人的决定')
  assert.equal(h.steered.length, 0)
})

test('E-Q5c 宿主级取消且队列有人的指令:插队继续', async () => {
  for (const kind of ['disposed', 'legacy', 'hook']) {
    const h = createHarness()
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    h.emit(queueAppend(2, 'next-turn'))
    await h.emit(turnEnd(3, TURN, { kind: 'aborted', reason: { kind } }))
    h.timers.flush()
    if (kind === 'disposed') {
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(h.steered.length, 0, '旧 agent 正在释放,不得向它插队')
      h.replaceAgent()
      await drainRecovery(h)
    }
    assert.equal(h.sent.length, 0, `${kind} 插队继续,不发原因文案`)
    assert.equal(h.steered.length, 1, `${kind} 取消后队列必须有人 claim`)
    assert.equal(isQueuedResume(h.steered[0]), true)
  }
})

test('E-Q5d aborted 缺嵌套 reason:按宿主中断插队继续', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'aborted' }))
  h.timers.flush()
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
})

test('E-Q6 正常结案 + 排队输入:宿主自己会续跑,不重复投递', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  h.emit(assistant(3, TURN, '已交付\nTASK_DONE'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 0)
})

test('E-Q7 结案标记存在但队列里有真人指令:标记不能让队列躺着', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  h.emit(assistant(3, TURN, '做完了一半\nTASK_DONE'))
  await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 1, '队列里排着人的指令,结案标记也不能替代插队继续')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// 真人排队唤醒的空闲兜底:宿主在 agent 释放窗口吞掉唤醒时,真人 durable inbox 留在 live 队列,
// 引擎在 agent 变 idle 后延迟 graceMs 复读权威事件,闸门全过才插队一次。
// 宿主 Session 无 events 属性,agent/status 的游标只能取 session.seq - 1。
const idleSettle = async (h) => {
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
}

// Given 真人 A 入队后 agent 才空闲, When 宽限期到点, Then 复读权威事件后只插队一次固定文案。
test('空闲兜底:agent 变 idle 且 live inbox 有真人时插队一次', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  h.agent.status = 'running'
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.agent.status = 'idle'
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 1, '真人 A 卡在 live inbox,空闲后补一次唤醒')
  assert.equal(isQueuedResume(h.steered[0]), true)
  assert.equal(h.sent.length, 0, '有真人排队不追加普通恢复文案')
  // 同一 id 不重发:再次 idle 复读时 A 已登记
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 1, '同一真人 id 不重复唤醒')
  assert.equal(h.timers.count(), 0)
})

// Given 宿主已自行开新轮, When 宽限期到点复读, Then 观察到新 turn/start 即放弃。
test('空闲兜底:宽限期内宿主已开新轮则不插队', async () => {
  const h = createHarness({ config: { graceMs: 5_000, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  await h.emit(turnStart(3, TURN + 1))
  await idleSettle(h)
  assert.equal(h.steered.length, 0, '宿主自己开轮后不再插队')
  assert.equal(h.timers.count(), 0)
})

// Given 用户主动停止, When agent 转为空闲, Then 不替人补唤醒。
test('空闲兜底:用户主动停止后空闲不插队', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  await h.emit(turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 0, '用户停止是人的决定,排队也不改变')
  assert.equal(h.sent.length, 0)
  assert.equal(h.timers.count(), 0)
})

// Given 用户主动停止后 agent 空闲, When 真人再次开口入队而宿主仍不开轮, Then 以新输入为准唤醒一次。
test('空闲兜底:用户停止后真人再次入队则按新输入唤醒', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  await h.emit(turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } }))
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 0, '停止之后真人未再开口,不替人补唤醒')
  await h.emit(event(4, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'b', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'b', source: { kind: 'user' }, content: [] })
  await idleSettle(h)
  assert.equal(h.steered.length, 1, '真人再次开口即撤销先前的停止决定')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// Given 归档或子会话, When agent 转为空闲且 live inbox 有真人, Then 不投递。
for (const [label, options] of [
  ['已归档', { archived: ['s1'] }],
  ['子会话', { origin: 'subagent' }],
]) {
  test(`空闲兜底:${label}会话不插队`, async () => {
    const h = createHarness({ ...options, config: { graceMs: 0, cooldownMs: 0 } })
    await h.emit(turnStart(0, TURN))
    await h.emit(userMessage(1))
    await h.emit(event(2, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
    }))
    h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
    h.emitStatus('idle')
    await idleSettle(h)
    assert.equal(h.steered.length, 0, label)
    assert.equal(h.timers.count(), 0)
  })
}

// Given 插件暂停, When agent 转为空闲, Then 不排兜底定时器。
test('空闲兜底:全局暂停不排定也不投递', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0, paused: true } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 0)
  assert.equal(h.timers.count(), 0, '暂停时不排兜底定时器')
})

// Given 兜底已排定, When 宽限期内进入暂停, Then 取消定时器且解除暂停后不补投。
test('空闲兜底:宽限期内进入暂停取消定时器', async () => {
  const h = createHarness({ config: { graceMs: 5_000, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  assert.equal(h.timers.count(), 1, '兜底已排定')
  h.engine.updateConfig(resolveConfig({ graceMs: 5_000, cooldownMs: 0, paused: true }))
  assert.equal(h.timers.count(), 0, '暂停取消兜底定时器')
  h.engine.updateConfig(resolveConfig({ graceMs: 5_000, cooldownMs: 0 }))
  await idleSettle(h)
  assert.equal(h.steered.length, 0, '解除暂停不补投已取消的兜底')
  assert.equal(h.timers.count(), 0)
})

// Given 兜底排定期间新真人 B 入队, When 到点复读, Then A、B 仍全在队才按当前队列唤醒一次。
test('空闲兜底:排定后新真人入队仍只唤醒一次', async () => {
  const h = createHarness({ config: { graceMs: 5_000, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  await h.emit(event(3, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'b', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'b', source: { kind: 'user' }, content: [] })
  await idleSettle(h)
  assert.equal(h.steered.length, 1, '按到点时的权威队列只唤醒一次')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

// Given 同一真人 id 已被唤醒过, When 该 id 消费后退回再入队, Then 不再重复唤醒;
// When 全新真人 C 入队, Then 兜底记录解除,C 可再唤醒一次。
test('空闲兜底:新真人 id 解除已唤醒登记', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 1)
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 1, '同一 id 不重发')
  await h.emit(event(3, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'c', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'c', source: { kind: 'user' }, content: [] })
  await idleSettle(h)
  assert.equal(h.steered.length, 2, '全新真人解除登记后再唤醒一次')
  assert.equal(isQueuedResume(h.steered[1]), true)
  assert.equal(h.timers.count(), 0)
})

// Given 普通回合结束、无排队真人, When agent 转为空闲, Then 不新增 steer。
test('空闲兜底:普通回合不新增 steer', async () => {
  const h = createHarness()
  await h.runTurn(0, TURN, '尚未结案', { flush: false })
  h.emitStatus('idle')
  await drainRecovery(h)
  assert.equal(h.steered.length, 0, '无真人排队不走兜底')
  assert.equal(h.sent.length, 1, '普通恢复照常')
})

// Given live inbox 只有插件自己的恢复消息或回灌, When agent 空闲, Then 不触发兜底。
test('空闲兜底:live inbox 无真人时不排定', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0,
    inserted: [
      { id: 'r', source: { kind: 'keep-working:resume' }, content: [] },
      { id: 'relay', source: { kind: 'agent-message' }, content: [] },
    ],
  }))
  h.agent.inbox.nextTurn.push({ id: 'r', source: { kind: 'keep-working:resume' }, content: [] })
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.steered.length, 0)
  assert.equal(h.timers.count(), 0)
})

const legacyWake = {
  id: 'q-wake', role: 'user', source: { kind: 'keep-working:wake' },
  content: [{ type: 'text', text: '[keepWork] 唤醒:队列里已有待处理的用户消息' }],
}

for (const [label, reason, text, sends] of [
  ['错误', unknownFailure, undefined, true],
  ['无标记', { kind: 'completed' }, '正在处理', true],
  ['空回合', { kind: 'completed' }, undefined, true],
  ['正常结案', { kind: 'completed' }, '完成\nTASK_DONE', false],
]) {
  for (const [target, queued, pending] of [
    ['next-turn', legacyWake, true],
    ['next-step', legacyWake, true],
    ['next-step', { id: 'resume', source: { kind: 'keep-working:resume' }, content: [{ type: 'text', text: '[keepWork] 继续' }] }, true],
    ['next-step', userMessage(2, 'keep-working:reminder').data, false],
    ['next-step', contextAppend(2).data.inserted[0], false],
  ]) {
    test(`E-Q8 ${target} 仅 ${queued.source.kind}：${label}，${!sends ? '不额外触发' : pending ? '插队继续' : '保留普通文案'}且不清理`, async () => {
      const h = createHarness()
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      h.agent.inbox.splice(target, 0, 0, [structuredClone(queued)])
      if (text !== undefined) h.emit(assistant(3, TURN, text))
      await h.emit(turnEnd(4, TURN, reason))
      await drainRecovery(h)
      assert.deepEqual(h.agent.inbox.nextTurn, [...(target === 'next-turn' ? [queued] : []), ...h.sent])
      assert.deepEqual(h.agent.inbox.nextStep, [...(target === 'next-step' ? [queued] : []), ...h.steered])
      assert.deepEqual(h.steered.map(isQueuedResume), sends && pending ? [true] : [])
      assert.deepEqual(h.sent.map((message) => message.source.kind), sends && !pending ? ['keep-working:resume'] : [])
    })
  }
}

test('S14b 系统发起的回合写了文件却没交付:不提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'subagent-settled'))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(assistant(3, TURN, '改完了,等下继续'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '系统发起的回合只追末行标记,不追结案义务')
})

test('S14c 系统发起的回合写了文件并已交付:不提醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'agent-message'))
  h.emit(toolCall(2, TURN, 'write'))
  h.emit(presented(3, TURN))
  h.emit(assistant(4, TURN, '交付了'))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S20b 插件插队的继续在前、真人指令在后:连续计数照样清零', async () => {
  const h = createHarness({ config: { maxConsecutive: 1, backoffMaxMs: 300_000 } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'user', 'm-human-1'))
  h.emit(assistant(2, TURN, '做了一半'))
  await h.emit(turnEnd(3, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '首回合按上限内提醒')
  const autoId = h.sent[0].id

  h.advanceTo(h.now() + 60 * 60_000)
  await h.emit(turnStart(4, TURN + 1))
  h.emit(userMessage(5, 'user', autoId))
  h.emit(userMessage(6, 'user', 'm-human-2'))
  await h.emit(turnEnd(7, TURN + 1, { kind: 'error', error: { code: 'EMPTY_RESPONSE', message: 'no content' } }))
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '真人已介入,封顶必须清零,不能因为插件消息排在最前面就沉默')
  h.timers.flush()
  assert.equal(h.sent.length, 2)
})

test('S23 投递时没有 live agent:稍后重试,不丢弃恢复', async () => {
  let available = false
  const h = createHarness({ isAgentAvailable: () => available })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'SERVER', message: 'boom' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 0, 'agent 已被回收,本次投递失败')
  available = true
  await drainRecovery(h)
  assert.equal(h.sent.length, 1, 'agent 回来后必须补投,不能把恢复抹掉')
})

test('S24 会话事件读取失败:短退避重试,不放弃本回合', async () => {
  let broken = true
  const h = createHarness({
    observe: async (id, options, events) => {
      if (broken) throw new Error('session log busy')
      return { header: {}, events: [...events], [Symbol.dispose]() {} }
    },
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'SERVER', message: 'boom' } }))
  assert.equal(h.timers.count(), 1, '读取失败要安排重试')
  broken = false
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '重试成功后照常恢复')
})

// active 目标由宿主目标路径负责;插件不重新武装、不补目标轮。
function driftedGoalHarness(config = {}) {
  const goal = { id: 'g1', revision: 5, phase: 'active', activation: 'disarmed', roundsStarted: 3, maxGoalRounds: 9, objective: '把看板改好' }
  const calls = { resume: [], edit: [], create: [], clear: [] }
  const goals = {
    get: () => ({ ...goal }),
    resume: (_agent, ref) => { calls.resume.push(ref); throw new Error('active 不得重新武装') },
    edit: (_agent, ref, request) => { calls.edit.push({ ref, request }); throw new Error('active 不得扩轮') },
    create: (_agent, value) => { calls.create.push(value); throw new Error('active 不得重建') },
    clear: (_agent, ref) => { calls.clear.push(ref); throw new Error('active 不得清理') },
  }
  const h = createHarness({ goals, config: { cooldownMs: 0, graceMs: 0, ...config } })
  return { h, goal, calls }
}

test('active 目标即使 disarmed 也不重新武装,异常边界照常补普通恢复', async () => {
  const { h, calls } = driftedGoalHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  h.timers.flush()
  assert.equal(calls.resume.length, 0, 'active 目标不得被插件重新武装')
  assert.equal(calls.edit.length, 0, 'active 目标不得被插件扩轮')
  assert.equal(calls.create.length, 0)
  assert.equal(calls.clear.length, 0)
  assert.equal(h.sent.length, 1, 'active 目标异常边界补普通恢复消息')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume', '不得伪造目标轮')
  assert.equal(h.timers.count(), 0)
})

test('blocked 目标：不尝试非法恢复，普通消息不伪造目标轮', async () => {
  const goal = { id: 'g1', revision: 5, phase: 'blocked', roundsStarted: 3, maxGoalRounds: 9 }
  const calls = []
  const h = createHarness({
    goals: { get: () => ({ ...goal }), resume: () => { calls.push(1); throw new Error('GOAL_INVALID_TRANSITION') } },
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  h.timers.flush()
  assert.deepEqual(calls, [])
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'keep-working:resume', '不得伪造 goal 轮')
})

test('paused 目标恢复失败：只告警一次，不重投或伪造目标轮', async () => {
  const goal = { id: 'g1', revision: 5, phase: 'paused', roundsStarted: 3, maxGoalRounds: 9 }
  const h = createHarness({
    config: { resumePausedGoals: true },
    goals: { get: () => ({ ...goal }), resume: () => { throw new Error('GOAL_INVALID_TRANSITION') } },
  })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  await tickRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
  assert.equal(h.steered.length, 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /GOAL_INVALID_TRANSITION/)
  assert.equal(h.timers.count(), 0)
})

test('目标 active 且 armed 的异常回合:只补普通恢复,不改目标也不伪造目标轮', async () => {
  const { h, calls, goal } = driftedGoalHarness()
  goal.activation = 'armed'
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  h.timers.flush()
  assert.equal(calls.resume.length, 0)
  assert.equal(h.sent.length, 1, '异常回合照常补普通恢复')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume', '不改目标或伪造目标轮')
})

test('目标 blocked 且声明过阻塞：本轮没有末标，普通错误照常投递', async () => {
  const { h, goal, calls } = driftedGoalHarness()
  goal.phase = 'blocked'
  goal.blockedReason = { code: 'model-reported', message: '等子 agent 回报' }
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  await drainRecovery(h)
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
  assert.equal(Object.values(calls).flat().length, 0)
})

for (const reason of [unknownFailure, { kind: 'max-tokens' }, { kind: 'blocked' }, { kind: 'interrupted' }, { kind: 'aborted', reason: { kind: 'shutdown' } }]) {
  for (const phase of ['active', 'paused']) {
    test(`${phase} 遇到 ${reason.kind} 且无队列：按当前目标相位判定末标`, async () => {
      const { h, writes } = closingGoalHarness(phase)
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      h.emit(assistant(2, TURN, '已完成\nTASK_DONE'))
      await h.emit(turnEnd(3, TURN, reason))
      await drainRecovery(h)
      const interrupted = reason.kind === 'interrupted' || reason.kind === 'aborted'
      const sends = phase === 'active' || interrupted
      assert.deepEqual(h.sent.map((message) => message.source.kind), sends ? ['keep-working:resume'] : [])
      assert.equal(h.steered.length, 0)
      assert.deepEqual(writes, phase === 'paused' && interrupted ? [['resume', 's1', { id: 'g1', revision: 4 }]] : [])
    })
  }
}

for (const [label, marker, reason, expected] of [
  ['错误正文 TASK_DONE', 'TASK_DONE', { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }, 1],
  ['错误正文 TASK_BLOCKED', 'TASK_BLOCKED: 等待输入', { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }, 1],
  ['completed 正文无末词', '', { kind: 'completed' }, 0],
  ['completed 无正文', undefined, { kind: 'completed' }, 0],
]) {
  test(`active 目标实时恢复开关:${label}`, async () => {
    const { h, calls } = driftedGoalHarness({ resumeGoals: false, resumePausedGoals: false })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    if (marker !== undefined) h.emit(assistant(2, TURN, marker ? `结论\n${marker}` : '已完成'))
    await h.emit(turnEnd(3, TURN, reason))
    h.timers.flush()
    assert.equal(h.sent.length, expected)
    if (expected > 0) assert.equal(h.sent[0].source.kind, 'keep-working:resume')
    assert.equal(Object.values(calls).flat().length, 0, '目标零写入')
  })
}

const zeroAttempt = (seq, turn) => event(seq, 'assistant/attempt', {
  turn,
  step: 1,
  stream: [
    { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } },
    { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: 'Service unavailable' } } } },
  ],
})

test('T1 active 目标失败回合带真人排队输入:实时判定只插队继续', async () => {
  for (const activation of ['armed', 'disarmed']) {
    const goalView = { id: 'g1', revision: 5, phase: 'active', activation, roundsStarted: 3, maxGoalRounds: 9 }
    const { goals, writes } = trackGoals(() => ({ ...goalView }))
    const h = createHarness({ goals, config: { cooldownMs: 0, graceMs: 0 } })
    await h.emit(turnStart(0, TURN))
    await h.emit(userMessage(1))
    await h.emit(queueAppend(2, 'next-turn', '真人排队指令'))
    await h.emit(zeroAttempt(3, TURN))
    await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }))
    h.timers.flush()
    await drainRecovery(h)
    assert.equal(h.sent.length, 0, `activation=${activation} 有队列不得补普通恢复协作文案`)
    assert.deepEqual(h.steered.map(isQueuedResume), [true])
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0, '不得排任何延迟投递')
  }
})

for (const [label, initial, next, reason, text, expected] of [
  ['异常回合转 active 仍补普通恢复', 'paused', 'active', unknownFailure, undefined, 1],
  ['已标记错误回合转 paused 后不补', 'active', 'paused', unknownFailure, '结论\nTASK_DONE', 0],
  ['未标记 completed 转 active 后不补', 'paused', 'active', { kind: 'completed' }, '没有末标', 0],
  ['空白 completed 转 active 后不补', 'paused', 'active', { kind: 'completed' }, undefined, 0],
]) {
  test(`T2 定时期间 seq 不变：${label}`, async () => {
    let phase = initial
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 5, phase, activation: 'disarmed' }))
    const h = createHarness({ goals, config: { graceMs: 20_000 } })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    if (text !== undefined) h.emit(assistant(2, TURN, text))
    await h.emit(turnEnd(3, TURN, reason))
    assert.equal(h.timers.count(), 1, '已经排定投递，切换发生在临发送前')
    const seq = h.session.seq
    phase = next
    assert.equal(h.session.seq, seq)
    await drainRecovery(h)
    assert.equal(h.sent.length, expected)
    if (expected) assert.deepEqual(h.sent[0].source, { kind: 'keep-working:resume' })
    assert.equal(h.steered.length, 0)
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0)
  })
}

for (const [initial, next] of [['blocked', 'active'], ['paused', 'active'], ['paused', 'paused'], ['paused', 'blocked'], ['paused', 'complete']]) {
  test(`T3 已入队复核：插队同步返回时目标由 ${initial} 切换到新 ${next}，只按最新目标决定是否恢复`, async () => {
    let goal = { id: 'g1', revision: 5, phase: initial }
    const { goals, writes } = trackGoals(() => ({ ...goal }))
    const h = admittedHarness(goals, (stage) => {
      if (stage === 'steer') goal = { id: 'g2', revision: 6, phase: next, activation: 'disarmed' }
    })
    await drainRecovery(h)
    assert.equal(h.sent.length, 0)
    assert.deepEqual(h.steered.map(isQueuedResume), [true])
    assert.deepEqual(writes, next === 'paused' ? [['resume', 's1', { id: 'g2', revision: 6 }]] : [])
    assert.equal(h.timers.count(), 0)
  })
}

// Given 上游持续返回错误(流里只有 usage 与错误收尾,没有有效输出),
// When 连续失败回合达到 maxGoalFailures,
// Then 停手等人工,不再补恢复消息;有真实输出的回合清零计数。
test('零产出失败回合连败到顶:停手等人工,不再低频补发', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  const failedTurn = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    h.emit(event(seq + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'assistant' }, content: [{ type: 'text', text: 'go' }] }))
    h.emit(event(seq + 2, 'assistant/attempt', {
      turn, step: 1,
      stream: [
        { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } },
        { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: 'Service unavailable' } } } },
      ],
    }))
    await h.emit(turnEnd(seq + 3, turn, { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }))
  }
  await failedTurn(0, 1)
  h.timers.flush()
  assert.equal(h.sent.length, 1, '首个零产出失败回合补一次')
  h.advanceTo(h.now() + 60_000)
  await failedTurn(10, 2)
  h.timers.flush()
  h.advanceTo(h.now() + 60_000)
  await failedTurn(20, 3)
  h.timers.flush()
  assert.equal(h.sent.length, 1, '连续零产出到顶后不再补发')
  assert.equal(h.timers.count(), 0, '不再安排任何低频恢复')
})

test('零产出回合后出现有效输出:计数清零,继续恢复', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  const failedTurn = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    h.emit(event(seq + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'assistant' }, content: [{ type: 'text', text: 'go' }] }))
    await h.emit(turnEnd(seq + 2, turn, { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }))
  }
  const producedTurn = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    h.emit(event(seq + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'assistant' }, content: [{ type: 'text', text: 'go' }] }))
    h.emit(event(seq + 2, 'assistant/message', {
      turn, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] },
      stream: [],
    }))
    await h.emit(turnEnd(seq + 3, turn, { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }))
  }
  await failedTurn(0, 1)
  h.timers.flush()
  await producedTurn(10, 2)
  h.timers.flush()
  await failedTurn(20, 3)
  h.timers.flush()
  h.advanceTo(h.now() + 60_000)
  await failedTurn(30, 4)
  h.timers.flush()
  assert.equal(h.sent.length, 3, '有输出清零后仍可继续恢复')
})

// Given 连续零产出已达上限、自动恢复已停手,
// When 队列里出现真人的排队输入并失败回合结束,
// Then 新真人输入重开额度，插队继续一次。
test('零产出停手后新真人排队重开额度，插队继续而不追加恢复文案', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failedTurn = async (seq, turn) => {
    h.emit(turnStart(seq, turn))
    h.emit(userMessage(seq + 1, 'assistant'))
    await h.emit(turnEnd(seq + 2, turn, failure))
    h.timers.flush()
  }
  await failedTurn(0, 1)
  assert.equal(h.sent.length, 1, '首个零产出失败回合补一次')
  await failedTurn(10, 2)
  h.advanceTo(h.now() + 60_000)
  await failedTurn(20, 3)
  assert.equal(h.sent.length, 1, '连续零产出到顶后不再补发')

  h.emit(turnStart(30, 4))
  h.emit(userMessage(31, 'assistant'))
  h.emit(queueAppend(32, 'next-turn', '真人的排队指令'))
  await h.emit(turnEnd(33, 4, failure))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '停手后不得追加恢复文案')
  assert.equal(h.steered.length, 1, '新真人排队后插队继续')
  assert.equal(isQueuedResume(h.steered[0]), true)
})

test('第三次零产出后停手，新真人排队输入可分别重开额度', async () => {
  const h = createHarness({ config: { maxGoalFailures: 3, cooldownMs: 20_000 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failedTurn = async (seq, turn, queue) => {
    await h.emit(turnStart(seq, turn))
    h.emit(userMessage(seq + 1, 'assistant'))
    if (queue !== undefined) h.emit(queueAppend(seq + 2, 'next-turn', queue))
    await h.emit(turnEnd(seq + 3, turn, failure))
    h.timers.flush()
  }
  await failedTurn(0, 1)
  await failedTurn(10, 2)
  h.advanceTo(h.now() + 60_000)
  await failedTurn(20, 3)
  assert.equal(h.steered.length, 0, '没有队列输入时第三次失败到达上限,不再补发')
  assert.equal(h.sent.length, 2, '前两次失败各恢复一次,第三次封顶')
  await failedTurn(30, 4, '真人的排队指令')
  assert.equal(h.steered.length, 1, '封顶后新真人排队重开额度')
  assert.equal(isQueuedResume(h.steered[0]), true)
  await failedTurn(40, 5, '真人的排队指令')
  assert.equal(h.sent.length, 2, '存在排队输入时不再追加普通恢复文案')
  assert.deepEqual(h.steered.map(isQueuedResume), [true, true])
  assert.equal(h.sent[0].source.kind, 'keep-working:resume', '普通恢复来源与真人区分')
})

test('队列 A/B 同ID退回且每轮零产出:第三次停手,时间推进不发,新真人只重置一次', async () => {
  const h = createHarness({
    config: { maxGoalFailures: 3, cooldownMs: 0, graceMs: 0 },
    injectFault(phase, message, events) {
      if (phase !== 'steer') return
      // 真实宿主把 steer 输入落盘为 agent/inbox/spliced，事件投影应包含插队消息。
      events.push(event(events.at(-1)?.seq + 1, 'agent/inbox/spliced', {
        target: 'next-step',
        start: h.agent.inbox.nextStep.length,
        inserted: [message],
      }))
    },
  })
  const inbox = h.agent.inbox
  // 宿主的 splice 会把事件同时落到事件总线;夹具直呼 dispatch,保证实时判定(resetForHuman)看到入队/退回
  const dispatchLastSplice = () => {
    const last = h.session.events.at(-1)
    if (last?.type === 'agent/inbox/spliced') h.emit(h.session.events.pop())
  }
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const enqueueUser = (id, text) => {
    inbox.splice('next-turn', inbox.nextTurn.length, 0, [
      { id, source: { kind: 'user' }, content: [{ type: 'text', text }] },
    ])
    dispatchLastSplice()
  }
  // 宿主开回合时 claim:next-step 全取,next-turn 只取第一条
  const claim = () => {
    const stepTaken = inbox.nextStep.slice()
    if (stepTaken.length > 0) {
      inbox.splice('next-step', 0, stepTaken.length, [])
      dispatchLastSplice()
    }
    const turnTaken = inbox.nextTurn.length > 0 ? [inbox.nextTurn[0]] : []
    if (turnTaken.length > 0) {
      inbox.splice('next-turn', 0, 1, [])
      dispatchLastSplice()
    }
    return [...stepTaken, ...turnTaken]
  }
  // 失败回合不消费输入:宿主在回合结束即按原顺序前插退回,早于引擎的延迟投递
  const giveBack = (taken) => {
    if (taken.length === 0) return
    inbox.splice('next-turn', 0, 0, taken)
    dispatchLastSplice()
  }
  // 宿主 claim/退回的事件与轮内事件共用同一 seq 流,轮内事件按动态序号推进,避免与 splice 事件撞号
  // 轮内 user/message 复用同一真人 id:队列缠绕就是同一个人的输入,不产生新额度
  const round = async (turn) => {
    const seq = h.session.seq
    await h.emit(turnStart(seq, turn))
    await h.emit(event(seq + 1, 'user/message', { id: 'turn-human', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }))
    const taken = claim()
    const attemptSeq = h.session.seq
    await h.emit(zeroAttempt(attemptSeq, turn))
    await h.emit(turnEnd(attemptSeq + 1, turn, failure))
    giveBack(taken)
    h.timers.flush()
    // 零冷却时 settle 定时器 flush 即 fire,投递在其后的异步观察链上,先让微任务落定再 drain
    await new Promise((resolve) => setImmediate(resolve))
    await drainRecovery(h)
  }
  const userOrder = () => [...inbox.nextTurn, ...inbox.nextStep]
    .filter((message) => message?.source?.kind === 'user').map((message) => message.id)
  enqueueUser('A', 'A')
  enqueueUser('B', 'B')
  inbox.splice('next-turn', 2, 0, [structuredClone(legacyWake)])
  dispatchLastSplice()
  for (const [index, count] of [1, 2, 2, 2, 2].entries()) {
    await round(index + 1)
    assert.equal(h.steered.length, count, `第 ${index + 1} 次零产出后累计投递次数`)
    assert.deepEqual(userOrder(), ['A', 'B'])
  }
  for (const delta of [1_000, 60_000, 10 * 60_000, 60 * 60_000]) {
    h.advanceTo(h.now() + delta)
    h.timers.flush(h.now())
    await drainRecovery(h)
    assert.equal(h.steered.length, 2, '时间推进也不得再发')
  }
  // 新真人只入队、尚未产生 user/message:入队事件本身就要重开一次额度
  enqueueUser('C', 'C')
  await round(6)
  assert.equal(h.steered.length, 3, '新真人入队 splice 即重开额度')
  await round(7)
  assert.equal(h.steered.length, 4, '同 id 退回重放不再重置,按一次额度继续推进')
  await round(8)
  assert.equal(h.steered.length, 4, '重开额度用尽后再次封顶停手')
  assert.deepEqual(h.steered.map(isQueuedResume), [true, true, true, true])
  assert.equal(h.sent.length, 0)
  assert.deepEqual(userOrder(), ['A', 'B', 'C'], '退回按原顺序前插,A/B 相对顺序不变')
  assert.deepEqual(inbox.nextStep, [])
  assert.deepEqual(inbox.nextTurn.map((message) => message.id), ['auto-4', 'auto-3', 'auto-2', 'auto-1', 'A', 'B', 'q-wake', 'C'])
  assert.deepEqual(inbox.nextTurn[6], legacyWake)
})

test('真人输入消费前插队继续，消费后补普通消息：blocked 目标全程零写入', async () => {
  const resumed = []
  const goals = {
    get: () => ({ id: 'g1', revision: 4, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: (_agent, ref) => resumed.push(ref),
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn', '真人排队指令'))
  await h.emit(turnEnd(3, TURN, { kind: 'blocked' }))
  assert.deepEqual(resumed, [], '投递前不写目标')
  h.timers.flush()
  assert.equal(h.steered.length, 1, '有真人输入时插队继续')
  assert.equal(isQueuedResume(h.steered[0]), true)
  assert.equal(h.sent.length, 0)

  assert.deepEqual(resumed, [])
  await h.emit(event(9, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  await h.emit(turnStart(10, 2))
  await h.emit(userMessage(11))
  await h.emit(turnEnd(12, 2, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  await drainRecovery(h)
  assert.deepEqual(resumed, [])
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
})

test('新真人消息只重置一次额度:封顶后新 id 才重新恢复', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2, cooldownMs: 0, graceMs: 0 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const turn = async (seq, t, id, source = 'assistant') => {
    await h.emit(turnStart(seq, t))
    h.emit(userMessage(seq + 1, source, id))
    await h.emit(turnEnd(seq + 2, t, failure))
    h.timers.flush()
  }
  await turn(0, 1, 'h-1')
  assert.equal(h.sent.length, 1, '首个零产出失败回合补一次')
  await turn(10, 2, 'h-1', 'user')
  assert.equal(h.sent.length, 2, '真人消息重置计数,失败后照常恢复')
  await turn(20, 3, 'h-1', 'user')
  assert.equal(h.sent.length, 2, '同 id 退回不重置,第二次失败封顶')
  h.advanceTo(h.now() + 60_000)
  await turn(30, 4, 'h-2', 'user')
  assert.equal(h.sent.length, 3, '新 id 重新打开额度,恢复照发')
  await turn(40, 5, 'h-2', 'user')
  assert.equal(h.sent.length, 3, '同 id 再退回不重置,封顶停手')
})

test('仅剩旧 wake 时，零产出的失败回合仍计入上限', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failedTurn = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    h.emit(userMessage(seq + 1, 'assistant'))
    h.emit(event(seq + 2, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{
        id: `wake-${turn}`,
        source: { kind: 'keep-working:wake' },
        content: [{ type: 'text', text: '[keepWork] 唤醒' }],
      }],
    }))
    await h.emit(turnEnd(seq + 3, turn, failure))
    h.timers.flush()
  }

  await failedTurn(0, 1)
  assert.deepEqual(h.steered.map(isQueuedResume), [true])
  await failedTurn(10, 2)
  assert.equal(h.steered.length, 1, '达到上限后不再投递')
  await failedTurn(20, 3)
  assert.equal(h.steered.length, 1, '旧消息不豁免零产出计数')
  assert.equal(h.sent.length, 0)
})

test('观察重试期间同一失败回合只计一次,不提前触发上限', async () => {
  let observeCalls = 0
  const h = createHarness({
    config: { maxGoalFailures: 2 },
    observe(_id, _options, events) {
      observeCalls += 1
      if (observeCalls <= 2) throw new Error('fixture observation failed')
      return { header: h.session.header, events: [...events], [Symbol.dispose]() {} }
    },
  })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  h.emit(turnStart(0, 1))
  h.emit(userMessage(1, 'assistant'))
  await h.emit(turnEnd(2, 1, failure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1, '观察重试成功后才补一轮')
  assert.ok(observeCalls > 2, '观察确有重试')
})

test('插件自身补发消息不算真人介入,连续零产出失败仍到上限停手', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failedTurn = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    const message = h.sent.at(-1) ?? { id: 'seed', source: { kind: 'user' } }
    h.emit(event(seq + 1, 'user/message', { id: message.id, source: { kind: 'user' }, content: [] }))
    await h.emit(turnEnd(seq + 2, turn, failure))
    h.timers.flush()
  }
  await failedTurn(0, 1)
  assert.equal(h.sent.length, 1)
  await failedTurn(10, 2)
  assert.equal(h.sent.length, 1, '第二次失败已到上限,不能再补')
  await failedTurn(20, 3)
  assert.equal(h.sent.length, 1, '插件自投递回合不能把真人清零')
})

test('maxGoalFailures 到顶后不再投递，也不单独恢复暂停目标', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'paused' }
  let resumes = 0
  const h = createHarness({
    config: { maxGoalFailures: 2 },
    goals: { get: () => ({ ...goal }), resume: () => { resumes += 1 } },
  })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failed = async (seq, turn) => {
    await h.emit(turnStart(seq, turn))
    h.emit(userMessage(seq + 1, 'assistant'))
    await h.emit(turnEnd(seq + 2, turn, failure))
    h.timers.flush()
  }
  await failed(0, 1)
  assert.equal(resumes, 1)
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 60_000)
  await failed(10, 2)
  assert.equal(h.sent.length, 1)
  assert.equal(resumes, 1, '目标恢复不能绕过连续零产出上限')
})
