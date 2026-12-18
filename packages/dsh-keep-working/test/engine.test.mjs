import { test } from 'node:test'
import assert from 'node:assert/strict'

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

function createHarness({ origin, header, config: overrides, probe, observe, onObserve, goals, archived = [], isAgentAvailable, injectFault, resolveAgent, journal, journalState, childAwaiting } = {}) {
  let time = START_TIME
  const events = []
  const sent = []
  const steered = []
  let messages = 0
  const handlers = new Map()
  const timers = createFakeTimers(() => time)
  // 故意不提供 deprecated 的 snapshotEvents:实时判定必须走 sessionQuery 观察面
  const session = { id: 's1', header: header ?? (origin === undefined ? {} : { origin }), events,
    get seq() { return (events.at(-1)?.seq ?? -1) + 1 },
  }
  const makeAgent = () => ({
    id: 's1',
    session,
    inbox: { nextTurn: [] },
    followup: (message) => {
      injectFault?.('followup', message, events)
      sent.push(message)
    },
    steer: (message) => {
      injectFault?.('steer', message, events)
      steered.push(message)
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
    logger: { info() { injectFault?.('log') }, warn() {} },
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
    emitAgentDisposed: (target) => handlers.get('agent/disposed')?.({ agent: target }),
    sent,
    steered,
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

// 队列唤醒的文案不承载指令:它只把队列带起来,要做什么由队列里的消息自己说明
const isWake = (message) => /^\[keepWork\] 唤醒/.test(textOf(message)) &&
  message.source.kind.startsWith('keep-working:')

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
// Then 优先重新武装目标交回 driver,不补普通恢复文案。
test('宿主释放窗口里的目标会话:新 agent 上线后重新武装交回 driver', async () => {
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
  const fresh = h.replaceAgent()
  await drainRecovery(h)
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].agent, fresh)
  assert.deepEqual(resumed[0].ref, { id: 'g1', revision: 3 })
  assert.equal(h.sent.length, 0, '目标交回 driver 后不再补普通消息')
})

// Given 宿主释放窗口里续跑消息已入队但没开回合,插件重启后从 journal 接回同一恢复,
// When 复核发现消息仍在队列且 agent 空闲,
// Then 补一次唤醒,不重复补一条文案。
test('已入队但从未开回合:恢复复核补一次唤醒,不重复补文案', async () => {
  const end = turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } })
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    end,
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'parked', source: { kind: 'user' }, content: [{ type: 'text', text: '继续。上一步结果未知,确认后继续。' }] }],
    }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  await tickRecovery(h)
  assert.equal(h.sent.length, 0, '不得重复补一条文案')
  assert.equal(h.steered.length, 1)
  assert.equal(isWake(h.steered[0]), true, '队列里已有消息,只需一次空唤醒')
})

// Given 续跑消息已入队到空闲 agent,尚未开回合,
// When 该 agent 被释放、替换 agent 上线,
// Then 释放事件触发复核,对新 agent 补一次唤醒,不重复补文案。
test('入队后 agent 被释放:释放事件触发复核并补一次唤醒', async () => {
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
  assert.equal(h.steered.length, 1)
  assert.equal(isWake(h.steered[0]), true)
})

// Given 目标为 active+disarmed,插件重启后 journal 里存着 disposed 边界的待补恢复(尚未入队),
// When 已有一个空闲的新 agent 在跑,
// Then 恢复路径也要重新武装目标交回 driver,不补普通恢复文案。
test('journal 恢复 disposed 尾巴:已有新 agent 时仍交回目标 driver', async () => {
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
    goals: { get: () => ({ ...goal }), resume: () => { resumed += 1 } },
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  assert.equal(resumed, 1)
  assert.equal(h.sent.length, 0, '目标已交回 driver,不补普通文案')
  assert.equal(h.steered.length, 0)
})

// Given 目标为 active+disarmed,恢复消息已在释放窗口里入队但没开回合,
// When journal 恢复复核到这条消息仍躺着而新 agent 空闲,
// Then 重新武装目标交回 driver,不重复补文案也不多发唤醒。
test('admitted 恢复带目标:复核先重新武装交回 driver', async () => {
  let resumed = 0
  const goal = { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed', objective: '继续' }
  const history = [
    turnStart(0, TURN),
    userMessage(1),
    turnEnd(2, TURN, { kind: 'aborted', reason: { kind: 'disposed' } }),
    event(3, 'agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'parked', source: { kind: 'user' }, content: [{ type: 'text', text: '继续。上一步结果未知,确认后继续。' }] }],
    }),
  ]
  const h = createHarness({
    observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
    goals: { get: () => ({ ...goal }), resume: () => { resumed += 1 } },
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, messageId: 'parked' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  await tickRecovery(h)
  assert.equal(resumed, 1)
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 0)
})

// Given 有真人排队输入,旧代补发的空 wake 在释放窗口里留在 durable inbox(未开回合),
// When journal 恢复复核到它躺在 next-turn 且 agent 空闲,
// Then 必须实际再发一次 wake 把队列带起来,不能因为已有插件 wake 就停手。
test('admitted 的插件 wake 仍停在 inbox:复核必须实际再唤醒', async () => {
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
    journal: {
      list: () => [{ id: 's1', seq: 3, turn: TURN, dueAt: START_TIME, messageId: 'wake-1' }],
      put() {},
      remove() {},
    },
  })
  await tickRecovery(h)
  await tickRecovery(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 1)
  assert.equal(isWake(h.steered[0]), true)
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
      inserted: [{ id: 'parked', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }],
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

test('发送失败后目标被换成暂停的新目标，不补文本', async () => {
  let paused = false
  const h = createHarness({
    // id 变了等于人换了目标:旧目标的待补消息作废
    goals: { get: () => paused ? { phase: 'paused', revision: 1, id: 'g2', roundsStarted: 0, maxGoalRounds: 9 } : undefined },
    config: { resumePausedGoals: false },
    injectFault(stage) {
      if (stage === 'followup' && !paused) throw new Error('send unavailable')
    },
  })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  h.timers.flush()
  paused = true
  await drainRecovery(h)
  assert.equal(h.sent.length, 0)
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
    assert.deepEqual(h.steered.map(isWake), boundary === '排队输入' ? [true] : [])
  })
}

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

test('发送前发现真人输入滞留时改用 steer 唤醒', async () => {
  const h = createHarness()
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await h.emit(queueAppend(1, 'next-turn', '真人插话'))
  await drainRecovery(h)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.steered.map(isWake), [true])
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

test('恢复故障注入：宿主已入队后抛错，复核时只补一次唤醒不重复补文案', async () => {
  const accepted = []
  const h = createHarness({ injectFault(phase, message, events) {
    if (phase !== 'followup') return
    accepted.push(message.id)
    events.push(event(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }))
    throw new Error('unexpected error after admission')
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(accepted.length, 1)
  assert.equal(h.steered.length, 1, '消息已入队但无回合,补一次唤醒')
  assert.equal(isWake(h.steered[0]), true)
  assert.equal(h.timers.count(), 0)
})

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
  assert.equal(h.timers.nextAt() - h.now(), 300_000 - 60_000, '超出额度后按退避上界安排低频恢复')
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
  assert.equal(h.timers.nextAt() - h.now(), 300_000 - 60_000, '插件自己 followup 的回合不进快重试额度')
  h.timers.flush()
  assert.equal(h.sent.length, 2)
  // 真人接管:回到快重试节奏
  await h.runTurn(20, 3, '没结案', { human: true, flush: false })
  assert.equal(h.timers.nextAt() - h.now(), 3_000, '用户接管后恢复一次快重试额度')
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
  const h = createHarness({ config: { classify: true } })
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

test('S7 开启永久错误不自动恢复:请求结构错误不发送', async () => {
  const h = createHarness({ config: { classify: true } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' } }))
  assert.equal(h.timers.count(), 0)
})

test('S7c 开启永久错误不自动恢复时 AUTH 仍重试', async () => {
  const h = createHarness({ config: { classify: true } })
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

test('S11e blocked 且目标被预检拒绝:交回 driver,不补消息', async () => {
  const resumed = []
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: (agent, ref) => resumed.push(ref),
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.deepEqual(resumed, [{ id: 'g1', revision: 3 }])
  assert.equal(h.timers.count(), 0)
  h.timers.flush()
  assert.equal(h.sent.length, 0)
})

test('S11f 目标接回冷却:冷却期内按目标轮续跑,到点不再重新武装', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' }, roundsStarted: 1, maxGoalRounds: 9 }
  let resumes = 0
  const goals = {
    get: () => ({ ...goal }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  const blockedTurn = async (turn) => {
    await h.emit(turnStart(turn * 10, turn))
    await h.emit(userMessage(turn * 10 + 1))
    await h.emit(turnEnd(turn * 10 + 2, turn, { kind: 'blocked' }))
  }
  await blockedTurn(1)
  assert.equal(resumes, 1)
  assert.equal(h.sent.length, 0, '接回成功时不补消息')
  // 冷却期内再次被拒:不重复武装,按目标轮续跑把这一轮补上,不能停在无人驱动的状态
  h.advanceTo(h.now() + 1_000)
  await blockedTurn(2)
  assert.equal(resumes, 1, '冷却期内不得反复重新武装')
  assert.equal(h.sent.length, 1, '冷却期内的 blocked 必须续跑目标轮')
  assert.equal(h.sent[0].source.kind, 'goal', '续跑走目标轮,不退回普通继续文案')
  assert.equal(h.sent[0].source.round, 2)
})

async function goalWheelHarness(overrides = {}) {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' }, roundsStarted: 2, maxGoalRounds: 9 }
  const resumed = []
  const h = createHarness({
    ...overrides,
    goals: { get: () => ({ ...goal }), resume: (_agent, ref) => resumed.push(ref) },
  })
  await h.emit(turnEnd(0, 1, { kind: 'blocked' }))
  h.advanceTo(h.now() + 1_000)
  await h.emit(turnEnd(1, 2, { kind: 'blocked' }))
  assert.deepEqual(resumed, [{ id: 'g1', revision: 3 }])
  return { ...h, goal, resumed }
}

test('冷却中再次阻塞:补的恢复消息带走原目标引用,替换目标不会被拉起来', async () => {
  const h = await goalWheelHarness()
  h.agent.status = 'running'
  h.advanceTo(START_TIME + 20_000)
  h.timers.flush(h.now())
  h.agent.status = 'idle'
  h.goal.id = 'g2'
  h.goal.revision = 1
  h.timers.flush()
  assert.deepEqual(h.resumed, [{ id: 'g1', revision: 3 }])
})

test('补过恢复消息后不再排接回定时器', async () => {
  const h = await goalWheelHarness({ config: { graceMs: 30_000 } })
  h.goal.revision += 1
  h.timers.flush()
  assert.deepEqual(h.resumed, [{ id: 'g1', revision: 3 }])
  assert.equal(h.sent.length, 1)
})

test('同一目标再次 blocked 只补一条恢复消息', async () => {
  const h = await goalWheelHarness({ config: { graceMs: 30_000 } })
  await h.emit(turnEnd(2, 3, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.resumed.length, 1)
  assert.equal(h.sent.length, 1)
})

test('目标在接回冷却中再次阻塞:只补一条恢复消息', async () => {
  const h = await goalWheelHarness({ config: { graceMs: 30_000 } })
  await h.emit(turnEnd(2, 3, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.resumed.length, 1, '冷却中不重复武装')
  assert.equal(h.sent.length, 1)
})

test('目标接回的恢复消息也走离线探测', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }
  const probe = Promise.withResolvers()
  const h = createHarness({ probe: () => probe.promise, goals: { get: () => ({ ...goal }), resume: () => { throw new Error('round budget exhausted') } } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  // 探针在投递目标轮之前执行:离线时挂起,恢复在线才发
  h.timers.flush()
  assert.equal(h.sent.length, 0, '离线时挂起')
  probe.resolve(true)
  await probe.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'user')
})

test('冷却中再次被拒:补目标轮续跑,不退回普通继续文案', async () => {
  const h = await goalWheelHarness()
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'goal', '目标还在,续跑必须留在目标口径内')
})

test('S11q 用户中断后撤销待补的目标消息', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }
  let resumes = 0
  const goals = {
    get: () => ({ ...goal }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  const blockedTurn = async (turn) => {
    await h.emit(turnStart(turn * 10, turn))
    await h.emit(userMessage(turn * 10 + 1))
    await h.emit(turnEnd(turn * 10 + 2, turn, { kind: 'blocked' }))
  }
  await blockedTurn(1)
  assert.equal(resumes, 1)
  // 冷却期内第二次被拒:排下补消息的定时器
  h.advanceTo(h.now() + 1_000)
  await blockedTurn(2)
  // 人点停止:待补的消息必须作废,不能再把目标拉起来
  await h.emit(turnStart(30, 3))
  await h.emit(userMessage(31))
  await h.emit(turnEnd(32, 3, { kind: 'aborted', reason: { kind: 'user' } }))
  h.timers.flush()
  assert.equal(resumes, 1, '用户中断后不得再交回 driver')
  assert.equal(h.sent.length, 0, '中断后既不补消息也不接回')
})

test('S11r 宿主级取消不撤销目标续跑:重启中断后仍交回 driver', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }
  let resumes = 0
  const goals = {
    get: () => ({ ...goal }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  const blockedTurn = async (turn) => {
    await h.emit(turnStart(turn * 10, turn))
    await h.emit(userMessage(turn * 10 + 1))
    await h.emit(turnEnd(turn * 10 + 2, turn, { kind: 'blocked' }))
  }
  await blockedTurn(1)
  h.advanceTo(h.now() + 1_000)
  await blockedTurn(2)
  // 宿主重启:不是人的决定,必须照样把目标拉回来,不能被撤销
  await h.emit(turnStart(30, 3))
  await h.emit(userMessage(31))
  await h.emit(turnEnd(32, 3, { kind: 'aborted', reason: { kind: 'disposed' } }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  h.replaceAgent()
  await drainRecovery(h)
  assert.equal(resumes, 1, '冷却中那次不武装')
  assert.equal(h.sent.length, 1, '宿主级取消后目标仍要靠这一轮接回来')
})

test('S11s 目标接回时回合在跑:让路,不抢方向', async () => {
  const goal = { id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' }, roundsStarted: 1, maxGoalRounds: 9 }
  let resumes = 0
  const goals = {
    get: () => ({ ...goal }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  const blockedTurn = async (turn) => {
    await h.emit(turnStart(turn * 10, turn))
    await h.emit(userMessage(turn * 10 + 1))
    await h.emit(turnEnd(turn * 10 + 2, turn, { kind: 'blocked' }))
  }
  await blockedTurn(1)
  h.advanceTo(h.now() + 1_000)
  await blockedTurn(2)
  // 到点时有人正在跑回合:不能改目标态,也不能投递
  h.agent.status = 'running'
  h.timers.flush()
  assert.equal(resumes, 1, '回合进行中不得 rearm')
  const sentWhileRunning = h.sent.length
  h.agent.status = 'idle'
  await drainRecovery(h)
  assert.equal(resumes, 1)
  assert.ok(h.sent.length <= sentWhileRunning + 1)
})

test('回合进行中即使热更为零冷却也不会反复重试', async () => {
  const h = await goalWheelHarness()
  h.engine.updateConfig(resolveConfig({ cooldownMs: 0 }))
  h.agent.status = 'running'
  h.advanceTo(START_TIME + 20_000)
  h.timers.flush(h.now())
  assert.equal(h.resumed.length, 1)
  assert.equal(h.sent.length, 1, '回合进行中抢不到方向,只会补一条目标轮')
  h.agent.status = 'idle'
  h.advanceTo(h.timers.nextAt())
  h.timers.flush(h.now())
  assert.equal(h.resumed.length, 1, '待补消息不需要再武装一次目标')
  assert.equal(h.sent.length, 1, '重新武装成功后不再补第二条,交给宿主轮次时机')
  assert.equal(h.sent[0].source.kind, 'goal')
})

test('S11n 目标仍由 driver 驱动:不接管也不补消息', async () => {
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'active', activation: 'armed' }),
    resume: () => assert.fail('driver 已在驱动,不得重复武装'),
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.equal(h.timers.count(), 0)
  assert.equal(h.sent.length, 0)
})

test('S11o goals 服务缺失:回落补消息', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S11p goals.get 抛错:延迟至可复核后补消息，不修改目标', async () => {
  let ready = false
  const goals = {
    get: () => {
      if (!ready) throw new Error('projection failed')
    },
    resume: () => assert.fail('读不到目标时不得武装'),
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0)
  ready = true
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

test('S11g 目标已暂停:默认接回目标驱动', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'paused' }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(resumes, 1, '打断后的默认落点是暂停,没人接回就永远停在那里')
  assert.equal(h.sent.length, 0, '目标已重新武装,不需要补消息')
})

test('S11g 目标已暂停且关闭接回:不接管也不补消息', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'paused' }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals, config: { resumePausedGoals: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(resumes, 0)
  assert.equal(h.sent.length, 0, '关掉接回后暂停按人工决定处理')
})

test('S11h 模型自述受阻的目标:目标还在就接回 driver', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'model-reported', message: '缺凭据' } }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(resumes, 1)
  assert.equal(h.sent.length, 0, '交回 driver 后不再补普通消息')
})

test('S11i 全局暂停:blocked 不接回也不补消息', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals, config: { paused: true } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.equal(resumes, 0)
  assert.equal(h.timers.count(), 0)
  assert.equal(h.sent.length, 0)
})

test('S11j 子会话:blocked 不接回目标', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals, origin: 'subagent' })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.equal(resumes, 0)
  assert.equal(h.timers.count(), 0)
})

test('S11k 会话已归档:blocked 不接回也不补消息', async () => {
  let resumes = 0
  const goals = {
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: () => {
      resumes += 1
    },
  }
  const h = createHarness({ goals, archived: ['s1'] })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  assert.equal(resumes, 0)
  assert.equal(h.timers.count(), 0)
  assert.equal(h.sent.length, 0)
})

test('S11l 目标已完结:blocked 按普通中断补消息', async () => {
  const goals = { get: () => ({ id: 'g1', revision: 9, phase: 'complete' }), resume: () => assert.fail('不得接管') }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1)
})

test('S11m 目标重建失败:回落补消息', async () => {
  const goals = {
    // 缺轮次信息的旧投影:目标轮算不出轮号,只能补普通消息
    get: () => ({ id: 'g1', revision: 3, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: () => {
      throw new Error('round budget exhausted')
    },
  }
  const h = createHarness({ goals })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '接回失败不得留在无人驱动的状态')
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

test('S19 空回合开关关闭且写了文件:空回合不补发', async () => {
  const h = createHarness({ config: { resumeSilentTurns: false } })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(toolCall(2, TURN, 'write'))
  await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '改没改文件不影响空回合开关')
})

// 排队输入面:失败类终态不唤醒 durable inbox,队列里排着的是人的指令,必须插队跑掉

test('E-Q1 报错回合有排队输入:插队唤醒,不发错误文案也不追加指令', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.sent.length, 0, '有排队输入时不得先发错误文案')
  assert.equal(h.steered.length, 1, '排队输入必须插队唤醒,不能追加到队尾')
  assert.equal(isWake(h.steered[0]), true, '唤醒不携带指令,由队列内容承载要做什么')
})

test('E-Q1b blocked 回合的真人队列优先于目标接回', async () => {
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
  assert.deepEqual(h.steered.map(isWake), [true])
})

test('E-Q2 连续上限用尽后排队输入仍插队唤醒', async () => {
  const h = createHarness({ config: { maxConsecutive: 1 } })
  const failure = { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }
  h.emit(turnStart(0, 1))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, 1, failure))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '首次报错按上限内恢复')
  h.advanceTo(h.now() + 60 * 60_000)

  h.emit(turnStart(10, 2))
  h.emit(userMessage(11))
  h.emit(queueAppend(12, 'next-turn'))
  await h.emit(turnEnd(13, 2, failure))
  h.timers.flush()
  assert.equal(h.sent.length, 1, '封顶只封自动恢复')
  assert.equal(h.steered.length, 1, '人的排队指令不能被连续上限锁死在队列里')
  assert.equal(isWake(h.steered[0]), true)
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
  assert.match(textOf(h.sent[0]), /^继续。/)
})

test('E-Q3b 报错回合 next-step 里漏着子 agent 回灌:插队空唤醒,不追加指令', async () => {
  // 子 agent 的 completion notice / agent message 是 steer 输入,正常由步骤边界 claim;
  // 回合以 error 结束时驱动已 idle,next-step 不会再被任何步骤 claim,必须空唤醒带起来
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
    assert.equal(h.steered.length, 1, `${sourceKind}: 必须插队唤醒`)
    assert.equal(isWake(h.steered[0]), true, `${sourceKind}: 唤醒消息只带空唤醒,不掺指令`)
  }
})

test('E-Q3c 报错回合 next-step 同时有子 agent 回灌与运行时上下文:按队列唤醒', async () => {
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
  assert.equal(isWake(h.steered[0]), true)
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

test('E-Q3e 报错回合 only next-step 子 agent 回灌且末行已结案:仍空唤醒', async () => {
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
  assert.equal(h.steered.length, 1, '结案标记不能替代唤醒')
  assert.equal(isWake(h.steered[0]), true)
})

test('E-Q4 中断回合有排队输入:插队唤醒而不是中断文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-step'))
  await h.emit(turnEnd(3, TURN, { kind: 'interrupted' }))
  h.timers.flush()
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 1)
  assert.equal(isWake(h.steered[0]), true)
})

test('E-Q5 用户主动取消但队列里还有人的指令:不唤醒,队列留给用户', async () => {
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

test('E-Q5c 宿主级取消且队列有人的指令:插队唤醒', async () => {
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
    assert.equal(h.sent.length, 0, `${kind} 走排队唤醒,不发原因文案`)
    assert.equal(h.steered.length, 1, `${kind} 取消后队列必须有人 claim`)
    assert.equal(isWake(h.steered[0]), true)
  }
})

test('E-Q5d aborted 缺嵌套 reason:按宿主中断唤醒', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'aborted' }))
  h.timers.flush()
  assert.equal(h.steered.length, 1, '只有 reason.user 算用户主动停,其余一律恢复')
})

test('E-Q6 正常结案 + 排队输入:宿主自己会续跑,不重复唤醒', async () => {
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
  assert.equal(h.steered.length, 1, '队列里排着人的指令,结案标记也不能替代唤醒')
  assert.equal(isWake(h.steered[0]), true)
})

test('E-Q8 队列里只剩本插件挂起的唤醒:不空唤醒,补一条真正的恢复文案', async () => {
  // 重启时没有宿主,冷扫只能先把「继续」落进 durable inbox;下一代接管时应把它换成按尾态的文案
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{
      id: 'q-wake',
      role: 'user',
      source: { kind: 'keep-working:wake' },
      content: [{ type: 'text', text: '[keepWork] 唤醒:队列里已有待处理的用户消息' }],
    }],
  }))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0, '队列里没有别人的内容,再插空唤醒等于自己叫醒自己')
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /^继续。/)
})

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

// 上游报错会让宿主 disarm 目标,driver 此后不再排轮;`resume` 在额度用尽时也会被拒。
// 续跑只能自己补一条带 `source.kind='goal'` 的目标轮,宿主才会记轮次并让 driver 接手。
function driftedGoalHarness(config = {}) {
  // resumeUnavailable 模拟宿主拒绝重新武装(额度用尽、状态竞争)
  const goal = { id: 'g1', revision: 5, phase: 'active', activation: 'disarmed', roundsStarted: 3, maxGoalRounds: 9, objective: '把看板改好' }
  const calls = { resume: [], edit: [] }
  let resumeUnavailable = false
  const goals = {
    get: () => ({ ...goal }),
    resume: () => {
      calls.resume.push(1)
      if (resumeUnavailable) throw new Error('GOAL_INVALID_TRANSITION')
    },
    edit: (_agent, ref, request) => {
      calls.edit.push({ ref, request })
      goal.maxGoalRounds = request.maxGoalRounds
      return { ...goal, revision: goal.revision + 1 }
    },
  }
  const h = createHarness({ goals, config: { cooldownMs: 0, ...config } })
  return { h, goal, calls, refuseResume: () => { resumeUnavailable = true } }
}

test('目标重新武装失败:直接按下一轮目标轮续跑,不补普通恢复消息', async () => {
  const { h, calls, refuseResume } = driftedGoalHarness()
  refuseResume()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  assert.ok(calls.resume.length >= 1, '先试一次重新武装')
  assert.equal(h.sent.length, 1)
  assert.deepEqual(h.sent[0].source, { kind: 'goal', goalId: 'g1', revision: 5, round: 4 })
  assert.match(textOf(h.sent[0]), /把看板改好/, '目标轮带上目标原文')
  assert.doesNotMatch(textOf(h.sent[0]), /结果未知/, '不能退化成普通中断文案')
})

test('目标轮正常跑完:目标仍没人驱动时补下一轮目标轮', async () => {
  const { h, refuseResume } = driftedGoalHarness()
  refuseResume()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  const round = h.sent[0]
  await h.emit(turnStart(3, TURN + 1))
  await h.emit(userMessage(4, 'user', round.id))
  await h.emit(assistant(5, TURN + 1, '继续推进目标'))
  await h.emit(turnEnd(6, TURN + 1, { kind: 'completed' }))
  assert.equal(h.sent.length, 2, '目标轮正常结算后按目标口径补下一轮')
  assert.deepEqual(h.sent[1].source, { kind: 'goal', goalId: 'g1', revision: 5, round: 4 })
  assert.match(textOf(h.sent[1]), /把看板改好/, '目标仍没人驱动时续跑文案保持目标口径')
})

test('目标轮报错:按错误口径重新决定,不吞掉后续恢复', async () => {
  const { h, refuseResume } = driftedGoalHarness({ graceMs: 0 })
  refuseResume()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  const round = h.sent[0]
  // 探针回合报错:链路没通,不能当成目标轮正常结算
  await h.emit(turnStart(3, TURN + 1))
  await h.emit(userMessage(4, 'user', round.id))
  await h.emit(turnEnd(5, TURN + 1, { kind: 'error', error: { code: 'SERVER', message: '503' } }))
  assert.equal(h.sent.length, 2, '探针回合失败仍按错误口径续跑')
  assert.equal(h.sent[1].source.kind, 'goal')
})

test('目标额度用满:先扩一轮再补目标轮', async () => {
  const { h, calls, goal, refuseResume } = driftedGoalHarness()
  refuseResume()
  goal.roundsStarted = goal.maxGoalRounds
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  // 先试武装:额度用满被宿主拒;随后只能补目标轮,顺手扩一轮拿到合法轮号
  assert.deepEqual(calls.edit, [{ ref: { id: 'g1', revision: 5 }, request: { maxGoalRounds: 10 } }])
  assert.equal(h.sent.length, 1)
  assert.match(textOf(h.sent[0]), /轮次: 10\/10/, '额度扩到 10 后才排得出第 10 轮')
})

test('目标 armed 但回合报错:照常交回 driver,不抢一轮', async () => {
  const { h, calls, goal } = driftedGoalHarness()
  goal.activation = 'armed'
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  assert.equal(calls.resume.length, 0)
  assert.equal(h.sent.length, 0, 'driver 自己会排下一轮')
})

test('目标 blocked 且声明过阻塞:人开口前不续跑', async () => {
  const { h, goal } = driftedGoalHarness()
  goal.phase = 'blocked'
  goal.blockedReason = { code: 'model-reported', message: '等子 agent 回报' }
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } }))
  assert.equal(h.sent.length, 0)
})
