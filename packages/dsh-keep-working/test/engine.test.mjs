import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { createEngine, MAX_SESSION_STATES } from '../src/engine.mjs'
import { bootBacklog } from '../src/inbox.mjs'
import { tailVerdict } from '../src/scan.mjs'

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
  const delivered = []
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
      delivered.push(['followup', message])
      queued.nextTurn.push(message)
    },
    steer: (message) => {
      injectFault?.('steer', message, events)
      steered.push(message)
      delivered.push(['steer', message])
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
  const engineOptions = {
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
    journalState: journalState ?? { changes: new Map() },
  }
  const engine = createEngine(engineOptions)
  engine.attach()
  const emit = (item) => {
    // 开轮后宿主领取一条排队的恢复请求，不能让模拟宿主永久保留已消费消息。
    if (item.type === 'turn/start' && queued.nextTurn[0]?.source?.kind === 'keep-working:resume') queued.nextTurn.shift()
    events.push(item)
    return handlers.get('session/event')?.(session, item)
  }
  // 宿主 agent/status:agent-scoped 派发,payload 带 agent 与 status;Session 无 events 属性
  const emitStatus = (status) => handlers.get('agent/status')?.({ agent: liveAgent, status })
  // 插件 followup 启动的回合,首条 user/message 就是它投递的那条;
  // 夹具按真实事件序复用它,human=true 才模拟真人新回合
  const runTurn = async (seq, turn, text = '没结案', { human = false, flush = true } = {}) => {
    await emit(turnStart(seq, turn))
    const lastId = delivered.at(-1)?.[1]?.id
    await emit(userMessage(seq + 1, 'user', human || lastId === undefined ? `m-${seq + 1}` : lastId))
    await emit(assistant(seq + 2, turn, text))
    await emit(turnEnd(seq + 3, turn, { kind: 'completed' }))
    if (flush) timers.flush()
  }
  return {
    engine,
    reload(between) {
      engine.dispose(true)
      between?.()
      const next = createEngine(engineOptions)
      next.attach()
      return next
    },
    emit,
    emitStatus,
    preStep: (payload, next) => handlers.get('agent/pre-step')?.({ agent: liveAgent, ...payload }, next) ?? next(),
    emitAgentDisposed: (target) => handlers.get('agent/disposed')?.({ agent: target }),
    conclude: (callId) => handlers.get('tools/result')?.({ agent, callId }, { concludesTurn: true }),
    sent,
    steered,
    delivered,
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

for (const reason of ['error', 'silent', 'closure']) {
  test(`恢复边界：${reason} 等待期间热调资格，探测返回也不能用旧决定`, async () => {
    let release
    const { goals, writes } = trackGoals(() => ({ id: 'goal', revision: 1, phase: 'paused' }))
    const config = { enforceClosure: true, resumeSilentTurns: true, pauseWhenOffline: true }
    const h = createHarness({ goals, config, probe: () => reason === 'error' && !h.sent.length ? true : new Promise(resolve => { release = resolve }) })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    if (reason === 'closure') h.emit(assistant(2, TURN, '在做'))
    await h.emit(turnEnd(3, TURN, reason === 'error' ? unknownFailure : { kind: 'completed' }))
    await tickRecovery(h)
    if (reason === 'error') {
      assert.equal(h.sent.length, 1)
      h.emit(turnStart(4, TURN + 1))
      await h.emit(turnEnd(5, TURN + 1, unknownFailure))
      await tickRecovery(h)
    }
    const change = { error: { maxGoalFailures: 1 }, silent: { resumeSilentTurns: false }, closure: { enforceClosure: false } }
    h.engine.updateConfig(resolveConfig({ ...config, ...change[reason] }))
    release(true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.sent.length, reason === 'error' ? 1 : 0)
    assert.deepEqual(writes, [])
    assert.equal(h.engine.ownsRecovery('s1'), reason === 'error', '到顶时仍需阻止冷扫绕过')
    h.engine.updateConfig(resolveConfig(config))
    assert.equal(h.engine.ownsRecovery('s1'), false, '放宽限制不复活旧决定')
  })
}

for (const argumentsDelta of ['{', '']) test(`恢复边界：截断后仅持久流保留工具${argumentsDelta ? '参数' : 'ID'}`, async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  h.emit(turnStart(0, TURN))
  await h.emit(turnEnd(1, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  h.emit(turnStart(2, TURN + 1))
  const cut = assistant(3, TURN + 1, '')
  cut.data.message.content = []
  cut.data.stream.push({ chunk: { type: 'tool-call-delta', id: 'c1', argumentsDelta } },
    { chunk: { type: 'finish', reason: { kind: 'max-tokens' } } })
  h.emit(cut)
  await h.emit(turnEnd(4, TURN + 1, { kind: 'max-tokens' }))
  await drainRecovery(h)
  assert.equal(h.sent.length, argumentsDelta ? 2 : 1)
})

test('恢复边界：截断续步末批工具主动交还控制权，不再补发', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  const cut = assistant(1, TURN, '没写完')
  cut.data.stream.push({ chunk: { type: 'finish', reason: { kind: 'max-tokens' } } })
  h.emit(cut)
  h.emit(assistant(2, TURN, ''))
  h.emit(toolCall(3, TURN, 'review'))
  h.conclude('c-3')
  h.emit(event(4, 'tool/result', { turn: TURN, step: 2, message: { toolCallId: 'c-3' } }))
  const end = turnEnd(5, TURN, { kind: 'max-tokens' })
  await h.emit(end)
  await drainRecovery(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.ownsRecovery('s1', [end]), true)
  h.emit(turnStart(6, TURN + 1))
  await h.emit(turnEnd(7, TURN + 1, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
})

for (const kind of ['completed', 'max-tokens']) {
  test(`恢复边界：工具主动交还后立刻换代，${kind} 不能重投`, async () => {
    const records = new Map()
    const journal = { list: () => [...records.values()], put(entry) { records.set(entry.id, entry) }, remove(id) { records.delete(id) } }
    const old = createHarness({ journal })
    old.emit(turnStart(0, TURN))
    old.emit(toolCall(1, TURN, 'review'))
    old.conclude('c-1')
    old.emit(event(2, 'tool/result', { turn: TURN, step: 1, message: { toolCallId: 'c-1' } }))
    const ended = old.emit(turnEnd(3, TURN, { kind }))
    old.engine.dispose(true)
    const h = createHarness({ journal })
    h.session.events.push(...old.session.events)
    await ended
    await drainRecovery(h)
    assert.deepEqual(h.delivered, [])
    assert.equal(h.engine.ownsRecovery('s1', h.session.events), true)
  })
}

test('恢复边界：新真人任务不继承上个决定的离线放行次数', async () => {
  const h = createHarness({ config: { pauseWhenOffline: true }, probe: () => false })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h, 19)
  assert.equal(h.sent.length, 0)
  h.emit(turnStart(1, TURN + 1))
  h.emit(userMessage(2))
  await h.emit(turnEnd(3, TURN + 1, unknownFailure))
  await tickRecovery(h)
  assert.equal(h.sent.length, 0)
  await drainRecovery(h, 19)
  assert.equal(h.sent.length, 1)
})

test('恢复边界：宿主不等待 turn/end 异步监听，紧接的新回合不能吞掉中间成功', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  h.emit(turnStart(0, 1))
  await h.emit(turnEnd(1, 1, unknownFailure))
  await drainRecovery(h)
  h.emit(turnStart(2, 2))
  h.emit(assistant(3, 2, '完成\nTASK_DONE'))
  const old = h.emit(turnEnd(4, 2, { kind: 'completed' }))
  h.emit(turnStart(5, 3))
  await h.emit(turnEnd(6, 3, unknownFailure))
  await old
  await drainRecovery(h)
  assert.equal(h.sent.length, 2)
})

test('恢复边界：回执列表不完整，单项复读只占有原边界', () => {
  let unavailable = true
  const journal = {
    list(onError) { onError(Error('不可枚举')); return [] }, has: () => true,
    get(id) { if (unavailable) throw Error('路径忙'); return { id, turn: TURN, seq: 0, dueAt: START_TIME } },
  }
  const h = createHarness({ journal })
  const first = turnEnd(0, TURN, unknownFailure)
  const history = [first, turnStart(1, TURN + 1), turnEnd(2, TURN + 1, unknownFailure)]
  assert.equal(h.engine.ownsRecovery('s1', history), 'retry')
  unavailable = false
  assert.equal(h.engine.ownsRecovery('s1', [first]), true)
  assert.equal(h.engine.ownsRecovery('s1', history), false)
  h.engine.dispose()
})

test('恢复边界：冷扫首次提交抛错，重查成功后只消耗一次恢复额度', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  const history = h.session.events
  history.push(turnStart(0, 1), turnEnd(1, 1, unknownFailure))
  assert.equal(h.engine.recoverFromScan('s1', history, 'cold', () => { throw Error('未提交') }), 'pending')
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.engine.ownsRecovery('s1'), true)
  h.emit(turnStart(2, 2))
  await h.emit(turnEnd(3, 2, unknownFailure))
  assert.equal(h.timers.count(), 0)
})

test('恢复边界：回执和重试时间都写失败，换代后仍接回原决定', async () => {
  const journalState = { changes: new Map() }
  let fail = true
  const journal = { list: () => [], put() { if (fail) throw Error('写失败') }, remove() {} }
  const end = turnEnd(1, 1, unknownFailure)
  const old = createHarness({ journal, journalState })
  await old.emit(end)
  old.engine.dispose()
  fail = false
  const h = createHarness({ journal, journalState })
  h.session.events.push(end)
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(journalState.changes.size, 0)
})

test('恢复边界：已撤销回执对账后可回收状态，冷扫仍认同一边界', async () => {
  const entries = Array.from({ length: MAX_SESSION_STATES + 5 }, (_, i) => ({
    id: `session-${i}`, cancelled: true, seq: 0, turn: TURN, dueAt: START_TIME,
  }))
  const end = turnEnd(0, TURN, unknownFailure)
  const h = createHarness({ journal: { list: () => entries }, observe: id => ({ header: { id }, events: [end] }) })
  await drainRecovery(h)
  assert.ok(h.engine.stateCount() <= MAX_SESSION_STATES)
  for (const { id } of entries) {
    assert.equal(h.engine.ownsRecovery(id, [end]), true)
    assert.equal(h.engine.ownsRecovery(id, [end, turnStart(1, TURN + 1)]), false)
  }
})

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
// Then 清账，不补投。
test('已入队但从未开回合:回执清账不重复投递', async () => {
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
  assert.equal(h.sent.length, 0, '不得重复补一条文案')
  assert.equal(h.steered.length, 0)
  assert.equal(h.timers.count(), 0)
  assert.equal(h.engine.ownsRecovery('s1'), false)
})

// Given 续跑消息已入队到空闲 agent,尚未开回合,
// When 该 agent 被释放、替换 agent 上线,
// Then 不跟随新 agent 补投。
test('入队后 agent 被释放:不再追加恢复请求', async () => {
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
  await drainRecovery(h)
  assert.equal(h.sent.length, 1, '不得重复补文案')
  assert.equal(h.steered.length, 0)
  assert.deepEqual(h.getLiveAgent().inbox.nextTurn, h.sent)
})

// Given 目标为 active+disarmed,插件重启后 journal 里存着 disposed 边界的待补恢复(尚未入队),
// When 已有一个空闲的新 agent 在跑,
// Then 只提交一次消息，不在提交时写目标。
test('journal 接回上个进程的 disposed 回合，入队时不写目标', async () => {
  const resumed = []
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
    goals: { get: () => ({ ...goal }), resume: (agent, ref) => resumed.push([agent.id, ref, h.sent.length]) },
    journal: {
      list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME }],
      put() {},
      remove() {},
    },
  })
  await drainRecovery(h)
  assert.deepEqual(resumed, [])
  assert.equal(h.sent.length, 1, 'active 异常边界照常补普通文案')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
  assert.equal(h.steered.length, 0)
})

for (const phase of ['active', 'paused']) {
  test(`journal 接回上个进程的报错，旧停用标记不触发目标写入：${phase}`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase, activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 5 }))
    const history = [turnStart(0, TURN), userMessage(1), turnEnd(2, TURN, unknownFailure), event(3, 'session/end-seed', {})]
    const h = createHarness({
      observe: () => ({ header: {}, events: [...history], [Symbol.dispose]() {} }),
      sessionSeq: history.length, goals,
      journal: {
        list: () => [{ id: 's1', seq: 2, turn: TURN, dueAt: START_TIME, goalDisarmed: true }],
        put() {}, remove() {},
      },
    })
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(writes, [])
  })
}

for (const phase of ['blocked', 'complete', 'paused', 'active']) {
  for (const [label, queued, completed] of [
    ['宿主释放，保留重启文案', false, false],
    ['宿主释放，有输入不补发', true, false],
    ['已结案且队列仍在，不补发', true, true],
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
      assert.deepEqual(h.steered, [])
      assert.deepEqual(writes, [])
      assert.equal(h.timers.count(), 0)
    })
  }
}

// Given 目标为 active+disarmed,恢复消息已在释放窗口里入队但没开回合,
// When journal 恢复复核到这条消息仍躺着而新 agent 空闲,
// Then active 目标零写入，不补发。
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
  await drainRecovery(h)
  assert.equal(resumed, 0, 'active 目标不得重新武装')
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 0)
})

function admittedHarness(goals, overrides = {}) {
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
  test(`admitted 重载：原消息仍排队，历史复核消息${status}均不补投`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
    const h = admittedHarness(goals, { journal: {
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
    assert.deepEqual(h.steered, [])
    assert.deepEqual(writes, [])
    assert.equal(h.sent.length + h.timers.count(), 0)
  })
}

test('admitted 与真人 A 共存：无需物化，不插队或恢复目标', async () => {
  let available = false
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const observations = []
  const h = admittedHarness(goals, {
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
  assert.equal(available, false)
  assert.equal(h.session.seq, 5)
  assert.equal(h.sent.length + h.steered.length, 0)
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

test('admitted 即使目标投影不可读也无需重试', async () => {
  let reads = 0
  const { goals, writes } = trackGoals(() => {
    reads += 1
    throw new Error('projection failed')
  })
  const h = admittedHarness(goals)
  await drainRecovery(h, 3)
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
  assert.equal(reads, 0)
  assert.equal(h.timers.count(), 0)
})

test('空队列发送后不再访问目标服务', async () => {
  const after = []
  const { goals, writes } = trackGoals(() => {
    if (h.sent.length) after.push('get')
    return { id: 'g1', revision: 3, phase: 'paused' }
  })
  const h = createHarness({ goals })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual([after, writes, h.warnings], [[], [], []])
  assert.equal(h.timers.count(), 0)
})

// Given 有真人排队输入,旧代补发的空 wake 在释放窗口里留在 durable inbox(未开回合),
// When journal 恢复复核到它躺在 next-turn 且 agent 空闲,
// Then 原有消息保持顺序与内容。
test('admitted 的旧 wake 仍停在 inbox:不补发，不清理原队列', async () => {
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
  await drainRecovery(h)
  assert.deepEqual(h.agent.inbox.nextTurn, original)
  assert.equal(h.sent.length, 0)
  assert.equal(h.steered.length, 0)
})

// Given 复核时 agent 尚不可用(也不可物化),
// When 已有消息在队，Then 不需要等 agent 上线。
test('admitted 不为唤醒而反复物化 agent', async () => {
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
  assert.equal(h.timers.count(), 0)
  assert.deepEqual(h.delivered, [])
})

for (const phase of ['archive', 'agent', 'message', 'followup']) {
  test(`恢复故障注入：${phase} 连续抛未知错误后仍可补发一次`, async () => {
    let failures = 4
    const h = createHarness({ injectFault(stage) {
      if (stage === phase && failures > 0) {
        failures -= 1
        throw new Error(`unexpected ${stage}`)
      }
    } })
    await h.emit(turnStart(0, TURN))
    await h.emit(turnEnd(2, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(failures, 0)
    const delivered = h.sent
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
    assert.deepEqual(h.delivered, [])
    assert.equal(h.timers.count(), 0)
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
  assert.equal(h.sent.length, 1)
  await h.emit(turnStart(6, 3))
  await h.emit(turnEnd(7, 3, unknownFailure))
  assert.equal(h.timers.count(), 0)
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

test('宽限期有真人入队立即放弃旧补发，撤回也不复活', async () => {
  const h = createHarness()
  await h.emit(turnEnd(0, TURN, unknownFailure))
  assert.equal(h.timers.count(), 1)
  await h.emit(queueAppend(1, 'next-turn', '真人插话'))
  assert.equal(h.timers.count(), 0)
  await h.emit(event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' }))
  await drainRecovery(h)
  assert.deepEqual(h.delivered, [])
})

test('构造消息期间只在 live 队列出现新输入：不发送、不恢复目标、不重试', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', phase: 'paused', revision: 1 }))
  const h = createHarness({ goals, injectFault(stage) {
    if (stage === 'message') h.agent.inbox.nextStep.push(userMessage(2).data)
  } })
  await h.emit(turnEnd(0, TURN, unknownFailure))
  await drainRecovery(h)
  assert.deepEqual(h.agent.inbox.nextStep, [userMessage(2).data])
  assert.deepEqual(h.delivered, [])
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
  assert.equal(h.engine.ownsRecovery('s1'), false)
})

test('原步错误重试在回合内完成：尝试和重试事件都不触发独立恢复', async () => {
  const h = createHarness()
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(zeroAttempt(2, TURN))
  await h.emit(event(3, 'llm/retry-started', { turn: TURN, step: 1, retry: 1 }))
  assert.equal(h.timers.count(), 0)
  await h.emit(assistant(4, TURN, '已完成\nTASK_DONE'))
  await h.emit(turnEnd(5, TURN, { kind: 'completed' }))
  await drainRecovery(h)
  assert.deepEqual(h.delivered, [])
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

test('恢复故障注入：宿主已入队后抛错，对账后不重发或恢复目标', async () => {
  const accepted = []
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const h = createHarness({ goals, config: { maxGoalFailures: 1 }, injectFault(phase, message, events) {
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
  assert.equal(h.engine.ownsRecovery('s1'), true, '对账证实已经受理，占用恢复额度')
  assert.deepEqual(h.delivered, [])
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

test('followup 拒发和重试成功均不写暂停目标', async () => {
  let goal = { id: 'g1', revision: 1, phase: 'paused' }
  const { goals, writes } = trackGoals(() => ({ ...goal }))
  const h = createHarness({ goals })
  const submit = h.agent.followup
  let attempts = 0
  h.agent.followup = (message) => {
    attempts += 1
    if (attempts === 1) throw new Error('rejected')
    submit(message)
    goal = { id: 'g2', revision: 7, phase: 'paused' }
  }
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(3, TURN, unknownFailure))
  await tickRecovery(h)
  assert.equal(attempts, 1)
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length + h.steered.length, 0)
  await drainRecovery(h)
  assert.equal(attempts, 2)
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
  assert.deepEqual(h.steered, [])
  assert.deepEqual(writes, [])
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

const authFailure = { kind: 'error', error: { code: 'AUTH', status: 403, message: 'invalid api key' } }

test('不继续：只停止当前会话的本次报错，不影响较新的失败或普通未结案', async () => {
  const h = createHarness()
  const { engine } = h
  h.emit(turnStart(0, TURN))
  await h.emit(turnEnd(1, TURN, authFailure))
  h.advanceTo(h.now() + 250)
  assert.deepEqual(engine.pendingRetry('s1'), { seq: 1, remainingMs: 750, attempt: 1, limit: 4 })
  assert.equal(engine.pendingRetry('s2'), null)
  assert.equal(engine.stopRetry('s2', 1), false)
  assert.equal(engine.stopRetry('s1', 1), true)
  assert.equal(engine.stopRetry('s1', 1), false)
  assert.equal(engine.pendingRetry('s1'), null)
  assert.equal(h.timers.count(), 0)
  assert.equal(engine.ownsRecovery('s1', h.session.events), true)
  assert.equal(engine.recoverFromScan('s1', h.session.events, 'cold', () => assert.fail('重投')), 'pending')
  h.emit(turnStart(2, TURN + 1))
  h.emit(userMessage(3))
  await h.emit(turnEnd(4, TURN + 1, authFailure))
  assert.equal(engine.stopRetry('s1', 1), false)
  assert.deepEqual(engine.pendingRetry('s1'), { seq: 4, remainingMs: 1_000, attempt: 1, limit: 4 })
  await tickRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.equal(engine.stopRetry('s1', 4), false, '投递后不假称已撤销')
  await h.runTurn(5, TURN + 2, '未结案', { flush: false })
  assert.equal(engine.pendingRetry('s1'), null)
  assert.equal(engine.stopRetry('s1', 8), false)
  await drainRecovery(h)
  assert.equal(h.sent.length, 2)
})

for (const stage of ['观察', '离线探测']) {
  test(`不继续：在途${stage}返回时不复活补发`, async () => {
    const gate = Promise.withResolvers()
    const h = createHarness(stage === '观察'
      ? { observe: async (id, options, events) => { await gate.promise; return { events } } }
      : { probe: () => gate.promise })
    h.emit(turnStart(0, TURN))
    const work = h.emit(turnEnd(1, TURN, authFailure))
    if (stage === '离线探测') { await work; await tickRecovery(h) }
    assert.deepEqual(h.engine.pendingRetry('s1'), { seq: 1, remainingMs: stage === '观察' ? 1_000 : 0, attempt: 1, limit: 4 })
    assert.equal(h.engine.stopRetry('s1', 1), true)
    gate.resolve(true)
    await work
    await new Promise(resolve => setImmediate(resolve))
    await drainRecovery(h)
    assert.deepEqual(h.sent, [])
    assert.equal(h.engine.pendingRetry('s1'), null)
  })
}

for (const backlog of [true, false]) {
  test(`不继续：${backlog ? '原队列唤醒' : '补发'}换代后仍能取消，重启不能重新接回`, async () => {
    const records = new Map()
    const journal = { list: () => [...records.values()], put: entry => records.set(entry.id, entry), remove: id => records.delete(id) }
    const h = parkedQueue({ journal })
    h.step()
    if (backlog) h.enqueue('report', 'subagent-settled')
    await h.end(authFailure)
    const seq = h.session.seq - 1
    assert.deepEqual(h.engine.pendingRetry('s1'), { seq, remainingMs: 1_000, attempt: 1, limit: 4 })
    h.advanceTo(h.now() + 400)
    const next = h.reload()
    assert.deepEqual(next.pendingRetry('s1'), { seq, remainingMs: 600, attempt: 1, limit: 4 })
    assert.equal(next.stopRetry('s1', seq), true)
    await drainRecovery(h)
    assert.deepEqual(h.agent.inbox.nextStep.map(item => item.id), backlog ? ['report'] : [])
    assert.deepEqual(h.batches, [])
    assert.deepEqual(h.sent, [])
    next.dispose()
    const current = createHarness({ journal })
    current.session.events.push(...h.session.events)
    await drainRecovery(current)
    assert.equal(current.engine.pendingRetry('s1'), null)
    assert.equal(current.engine.ownsRecovery('s1', current.session.events), true)
    assert.equal(current.engine.isRetryStopped('s1', current.session.events), true)
    current.emit(turnStart(seq + 1, TURN + 1))
    assert.equal(current.engine.isRetryStopped('s1', current.session.events), false)
    assert.equal(records.size, 0)
  })
}

test('不继续：实时停队取消后继续保留原输入，不借维护窗口开轮', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  await h.end(authFailure)
  assert.equal(h.engine.stopRetry('s1', h.engine.pendingRetry('s1').seq), true)
  await drainRecovery(h)
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.agent.inbox.nextStep.map(item => item.id), ['report'])
})

test('不继续：新增真人输入只有仍在当前队列时才解除停止，撤回不复活', () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  return h.end(authFailure).then(() => {
    const seq = h.session.seq - 1
    assert.equal(h.engine.stopRetry('s1', seq), true)
    const message = { id: 'H', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '新输入' }] }
    const splice = (removedCount, inserted) => h.emit(event(h.session.seq, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, removedCount, inserted,
    }))
    splice(0, [message])
    assert.equal(h.engine.isRetryStopped('s1', h.session.events), false, '仍在队列的新真人输入允许正常处理')
    splice(1, [])
    assert.equal(h.engine.isRetryStopped('s1', h.session.events), true, '撤回的新输入不能解除停止')
    splice(0, [message])
    assert.equal(h.engine.isRetryStopped('s1', h.session.events), false, '后续重新加入仍需按当前队列判断')
  })
})

test('不继续：子会话、已归档、已暂停不提供重试', async () => {
  for (const options of [{ origin: 'subagent' }, { archived: ['s1'] }, { config: { paused: true } }]) {
    const h = createHarness(options)
    h.emit(turnStart(0, TURN))
    await h.emit(turnEnd(1, TURN, authFailure))
    assert.equal(h.engine.pendingRetry('s1'), null)
    assert.equal(h.engine.stopRetry('s1', 1), false)
  }
})

for (const [limit, waits] of [
  [1, [1_000]],
  [3, [1_000, 4_000, 16_000]],
  [undefined, [1_000, 4_000, 16_000, 64_000]],
  [6, [1_000, 4_000, 16_000, 64_000, 180_000, 180_000]],
]) {
  test(`恢复额度 ${limit ?? '默认'}：首次请求不计，最后一次仍可取消，用完不再倒计时，真人重新开始`, async () => {
    const h = createHarness({ config: { maxGoalFailures: limit } })
    for (const [index, wait] of [...waits, undefined, 1_000].entries()) {
      h.emit(turnStart(h.session.seq, index + 1))
      h.emit(userMessage(h.session.seq, index === 0 || index > waits.length ? 'user' : 'keep-working:resume'))
      h.advanceTo(h.now() + 60_000)
      const end = turnEnd(h.session.seq, index + 1, authFailure)
      await h.emit(end)
      if (wait === undefined) {
        assert.equal(h.timers.count(), 0)
        assert.equal(h.engine.pendingRetry('s1'), null)
        assert.equal(h.engine.stopRetry('s1', end.seq), false)
        assert.equal(h.sent.length, waits.length)
      } else {
        assert.deepEqual(h.engine.pendingRetry('s1'), {
          seq: end.seq, remainingMs: wait, attempt: index < waits.length ? index + 1 : 1, limit: waits.length,
        })
        assert.equal(h.timers.nextAt(), h.now() + wait)
        await tickRecovery(h)
      }
    }
    assert.equal(h.sent.length, waits.length + 1)
  })
}

test('恢复额度：等待中取消或工具抢先开轮都不消耗次数，也不增加等待', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  for (const turn of [1, 2, 3, 4]) {
    h.emit(turnStart(h.session.seq, turn))
    h.emit(userMessage(h.session.seq, 'tool-jobs'))
    const end = turnEnd(h.session.seq, turn, authFailure)
    await h.emit(end)
    if (turn === 1) assert.equal(h.engine.stopRetry('s1', end.seq), true)
    if (turn === 2) assert.equal(h.timers.nextAt(), h.now() + 1_000)
    if (turn === 3) {
      assert.equal(h.timers.nextAt(), h.now() + 1_000)
      await drainRecovery(h)
    }
  }
  assert.equal(h.sent.length, 1)
  assert.equal(h.timers.count(), 0)
})

test('恢复额度：最后一次补发等待中换代，不重置已用次数', async () => {
  const records = new Map()
  const h = createHarness({ config: { maxGoalFailures: 2 }, journal: {
    put: entry => records.set(entry.id, structuredClone(entry)), list: () => [...records.values()], remove: id => records.delete(id),
  } })
  for (const turn of [1, 2, 3]) {
    h.emit(turnStart(h.session.seq, turn))
    await h.emit(turnEnd(h.session.seq, turn, authFailure))
    if (turn === 2) h.reload()
    await drainRecovery(h)
    assert.equal(h.sent.length, Math.min(turn, 2))
  }
})

test('恢复额度：换代接回同轮续步后的报错，原轮真人消息不能抵消已受理的续步', async () => {
  const notice = { id: 'stop', source: { kind: 'keep-working:reminder', form: 'notice', stopTurn: TURN } }
  const h = createHarness({ config: { maxGoalFailures: 2 }, journal: {
    list: () => [{ id: 's1', seq: 5, turn: TURN, dueAt: START_TIME + 4000, failedAt: START_TIME, recoveries: 1 }],
    put() {}, remove() {},
  } })
  h.session.events.push(turnStart(0, TURN), userMessage(1),
    event(2, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [notice] }),
    event(3, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }),
    event(4, 'user/message', notice), turnEnd(5, TURN, authFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  h.emit(turnStart(h.session.seq, TURN + 1))
  await h.emit(turnEnd(h.session.seq, TURN + 1, authFailure))
  assert.equal(h.engine.pendingRetry('s1'), null)
})

test('指数退避：实发恢复后才递增，普通冷却和快速次数不影响报错，成功后清零', async () => {
  const h = createHarness({ config: { graceMs: 90_000, cooldownMs: 100, backoffFactor: 3, backoffMaxMs: 800, maxConsecutive: 1, maxGoalFailures: 5 } })
  for (const [index, wait] of [1_000, 4_000, 16_000, 64_000, 180_000].entries()) {
    h.emit(turnStart(h.session.seq, index + 1))
    h.emit(userMessage(h.session.seq, 'tool-jobs'))
    await h.emit(turnEnd(h.session.seq, index + 1, authFailure))
    assert.equal(h.timers.nextAt(), h.now() + wait)
    await tickRecovery(h)
  }
  assert.equal(h.sent.length, 5)
  await h.runTurn(h.session.seq, 6, '完成\nTASK_DONE')
  await h.emit(turnStart(h.session.seq, 7))
  await h.emit(turnEnd(h.session.seq, 7, authFailure))
  assert.equal(h.timers.nextAt(), h.now() + 1_000)
})

for (const [label, output] of [
  ['文字', (seq, turn) => assistant(seq, turn, '有新进展')],
  ['非空思考', reasoningOnly],
  ['工具调用', (seq, turn) => toolCall(seq, turn, 'shell')],
  ['失败尝试中的流式输出', (seq, turn) => event(seq, 'assistant/attempt', {
    turn, step: 1, stream: [{ chunk: { type: 'text-delta', text: '已完成一部分' } }],
  })],
]) {
  test(`指数退避：恢复后出现${label}再报错，等待与额度都从头计算`, async () => {
    const h = createHarness({ config: { maxGoalFailures: 2 } })
    for (const [i, wait] of [1_000, 4_000, 1_000, 4_000, undefined].entries()) {
      const turn = i + 1
      h.emit(turnStart(h.session.seq, turn))
      h.emit(userMessage(h.session.seq, i ? 'keep-working:resume' : 'user'))
      if (turn === 3) h.emit(output(h.session.seq, turn))
      const end = turnEnd(h.session.seq, turn, authFailure)
      const pending = h.emit(end)
      if (turn === 3) assert.equal(h.engine.pendingRetry('s1')?.remainingMs, 1_000, '刚失败时就应按首错展示')
      await pending
      assert.equal(h.engine.pendingRetry('s1')?.remainingMs, wait)
      assert.equal(h.timers.nextAt(), wait === undefined ? undefined : h.now() + wait)
      await drainRecovery(h)
    }
    assert.equal(h.sent.length, 4)
  })
}

test('指数退避：无产出的普通补发也共用恢复次数，不因更换失败类型重算', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2 } })
  for (const turn of [1, 2, 3]) {
    h.emit(turnStart(h.session.seq, turn))
    await h.emit(turnEnd(h.session.seq, turn, turn === 1 ? { kind: 'blocked' } : authFailure))
    if (turn === 2) assert.equal(h.engine.pendingRetry('s1').remainingMs, 4_000)
    if (turn === 3) assert.equal(h.timers.count(), 0)
    await drainRecovery(h)
  }
  assert.equal(h.sent.length, 2)
})

test('指数退避：观察才发现产出，按原失败时刻缩短倒计时，下一轮仍算第二错', async () => {
  const h = createHarness()
  for (const turn of [1, 2, 3, 4]) {
    h.emit(turnStart(h.session.seq, turn))
    if (turn === 3) h.session.events.push(toolCall(h.session.seq, turn, 'read'))
    const failedAt = h.now()
    const pending = h.emit(turnEnd(h.session.seq, turn, authFailure))
    h.advanceTo(h.now() + 400)
    await pending
    assert.equal(h.timers.nextAt(), failedAt + (turn % 2 ? 1_000 : 4_000))
    await drainRecovery(h)
  }
})

test('指数退避：首错等待中换代，原回合的真人输入不能重置下一次等待', async () => {
  const records = new Map()
  const journal = {
    put: entry => records.set(entry.id, structuredClone(entry)),
    list: () => structuredClone([...records.values()]),
    remove: id => records.delete(id),
  }
  const h = createHarness({ journal })
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1, 'user', 'original'))
  await h.emit(turnEnd(2, TURN, authFailure))
  const dueAt = h.timers.nextAt()
  h.advanceTo(h.now() + 250)
  h.reload()
  assert.equal(h.timers.nextAt(), dueAt)
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  h.emit(turnStart(3, TURN + 1))
  h.emit(userMessage(4, 'keep-working:resume', h.sent[0].id))
  await h.emit(turnEnd(5, TURN + 1, authFailure))
  assert.equal(h.timers.nextAt(), h.now() + 4_000)
})

for (const [label, source, previous, expected] of [
  ['工具抢先开轮', 'tool-jobs', { turn: TURN }, 4_000],
  ['真人抢先开轮', 'user', { turn: TURN }, 1_000],
  ['更早回合的记录', 'tool-jobs', { turn: TURN - 1 }, 1_000],
  ['已撤销的记录', 'tool-jobs', { turn: TURN, cancelled: true }, 1_000],
]) {
  test(`指数退避：换代后未到登记期限，${label}`, async () => {
    const entry = { id: 's1', seq: 2, dueAt: START_TIME + 20_000, recoveries: 1, ...previous }
    const h = createHarness({ journal: { list: () => [entry], put() {}, remove() {} } })
    h.session.events.push(turnStart(0, TURN), userMessage(1), turnEnd(2, TURN, authFailure))
    const input = toolTurn(h, [source])
    await input.enter()
    h.emit(event(h.session.seq, 'user/message', input.decision.messages[0]))
    await h.emit(turnEnd(h.session.seq, TURN + 1, authFailure))
    assert.equal(h.timers.nextAt(), h.now() + expected)
    assert.deepEqual(h.sent, [])
  })
}

for (const [source, produced, expected] of [['user', false, 1_000], ['tool-jobs', false, 4_000], ['tool-jobs', true, 1_000]]) {
  test(`指数退避：回执读取重试晚于 ${source} 开轮，${produced ? '有' : '无'}新产出`, async () => {
    let reads = 0
    const h = createHarness({ journal: {
      list() {
        if (++reads === 1) throw new Error('暂不可读')
        return [{ id: 's1', turn: TURN, seq: 2, dueAt: START_TIME + 20_000, recoveries: 1 }]
      },
      put() {}, remove() {},
    } })
    h.session.events.push(turnStart(0, TURN), userMessage(1), turnEnd(2, TURN, authFailure))
    const input = toolTurn(h, [source])
    await input.enter()
    h.emit(event(h.session.seq, 'user/message', input.decision.messages[0]))
    if (produced) h.emit(toolCall(h.session.seq, TURN + 1, 'read'))
    await tickRecovery(h)
    assert.equal(reads, 2)
    await h.emit(turnEnd(h.session.seq, TURN + 1, authFailure))
    assert.equal(h.timers.nextAt(), h.now() + expected)
  })
}

test('指数退避：换代接回缺少计数的报错唤醒，从实际唤醒开始计数', async () => {
  const journalState = { changes: new Map() }
  const h = parkedQueue({ journalState })
  h.step()
  h.enqueue('report', 'subagent-settled')
  await h.end(authFailure)
  h.reload(() => { delete journalState.wakes.get('s1').recoveries })
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['report']])
  h.emit(userMessage(h.session.seq, 'subagent-settled', 'report'))
  await h.emit(turnEnd(h.session.seq, TURN + 1, authFailure))
  assert.equal(h.timers.nextAt(), h.now() + 4_000)
})

test('指数退避：原队列唤醒和下一次补文案共用连续报错间隔', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  await h.end(authFailure)
  assert.equal(h.timers.nextAt(), h.now() + 1_000)
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['report']])
  h.emit(userMessage(h.session.seq, 'subagent-settled', 'report'))
  await h.emit(turnEnd(h.session.seq, TURN + 1, authFailure))
  assert.equal(h.timers.nextAt(), h.now() + 4_000)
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

for (const [label, view, config] of [
  ['S11e 预检拒绝', { phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }, {}],
  ['S11h 模型自述受阻', { phase: 'blocked', blockedReason: { code: 'model-reported', message: '缺凭据' } }, {}],
  ['S11w 长期目标完结', { phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }, {}],
  ['S11g 暂停目标', { phase: 'paused', roundsStarted: 5, maxGoalRounds: 5 }, {}],
  ['禁用目标恢复', { phase: 'paused' }, { resumeGoals: false }],
  ['禁用暂停目标恢复', { phase: 'paused' }, { resumePausedGoals: false }],
  ['双开关关闭', { phase: 'paused' }, { resumeGoals: false, resumePausedGoals: false }],
]) {
  for (const [kind, queued, expectedText] of [
    ['error', false, '[keepWork] 错误后继续'],
    ['blocked', false, '[keepWork] 中断后继续'],
    ['blocked', true, undefined],
  ]) {
    test(`实时恢复 ${kind}：${label}，${queued ? '队列让行' : '保留模板'}，目标零写入`, async () => {
      const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 4, ...view }))
      const h = createHarness({ goals, config: { ...config, continueText: '[keepWork] 错误后继续', continueTextInterrupted: '[keepWork] 中断后继续' } })
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      if (queued) h.emit(queueAppend(2, 'next-turn', '真人排队指令'))
      await h.emit(turnEnd(3, TURN, kind === 'error' ? { kind, error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } } : { kind }))
      assert.deepEqual(writes, [], '尚未发送不得恢复')
      await drainRecovery(h)
      assert.deepEqual(h.steered, [])
      assert.deepEqual(h.sent.map(textOf), queued ? [] : [expectedText])
      if (!queued) assert.deepEqual(h.sent[0].source, { kind: 'keep-working:resume' })
      assert.deepEqual(writes, [])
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
  test(`${label}：发送同步返回后不写目标，不排独立定时器`, async () => {
    const { h, goal, writes } = await blockedAgain('paused', { graceMs: 30_000, cooldownMs: 0 })
    const followup = h.agent.followup
    h.agent.followup = (message) => {
      followup(message)
      Object.assign(goal, replacement)
    }
    assert.deepEqual(writes, [])
    await drainRecovery(h)
    assert.equal(h.sent.length, 2)
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0)
  })
}

test('同一目标冷却中再次 blocked：被抢先开轮取消的定时器不占恢复额度', async () => {
  const { h, writes } = await blockedAgain('blocked', { graceMs: 30_000, maxGoalFailures: 2 })
  await h.emit(turnStart(20, 3))
  await h.emit(turnEnd(21, 3, { kind: 'blocked' }))
  await drainRecovery(h)
  assert.equal(h.sent.length, 2)
  await h.emit(turnStart(22, 4))
  await h.emit(turnEnd(23, 4, { kind: 'blocked' }))
  assert.deepEqual(writes, [])
  assert.equal(h.timers.count(), 0)
})

test('恢复消息受离线探测保护：恢复在线后只发消息', async () => {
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
  assert.deepEqual(writes, [])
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
    assert.deepEqual(writes, [])
    h.replaceAgent()
    await drainRecovery(h)
    assert.equal(h.sent.length, total)
    assert.deepEqual(writes, [])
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
    assert.deepEqual(writes, [])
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

test('真人驾驶的回合正常结案:收尾不写 paused 目标', async () => {
  const { h, writes } = closingGoalHarness('paused')
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  await h.emit(turnEnd(2, TURN, { kind: 'blocked' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length, 1, '前置失败回合已投递一次')
  // 真人自己开的回合:发起消息 id 不在插件 sentIds 里
  h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'user', 'm-human'))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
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

test('插件自投递的回合正常结案：投递和收尾都不恢复目标', async () => {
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
  assert.deepEqual(writes, [])
  const autoId = h.sent[0].id
  h.advanceTo(h.now() + 60_000)
  await h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'user', autoId))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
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
  assert.deepEqual(writes, [])
  await h.emit(turnStart(10, TURN + 1))
  h.emit(userMessage(11, 'goal'))
  h.emit(assistant(12, TURN + 1, '做完了\nTASK_DONE'))
  await h.emit(turnEnd(13, TURN + 1, { kind: 'completed' }))
  h.timers.flush(h.now())
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
  assert.equal(h.sent.length, 1, '结案回合不新增投递')
  assert.equal(h.timers.count(), 0)
  h.advanceTo(h.now() + 20_000)
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(writes, [])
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
test('暂停目标：写入消息历史、运行中提醒和结案均不是首步钩子', async () => {
  const { h, writes } = closingGoalHarness('paused')
  h.agent.status = 'running'
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(userMessage(2, 'keep-working:reminder'))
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

test('completed：空回合补发计次，可见输出清零后从未结案提醒重新计次', async () => {
  const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase: 'paused' }))
  const h = createHarness({ goals, config: { maxGoalFailures: 2 } })
  for (const [turn, text, expected] of [[1, '', 1], [2, '', 2], [3, '正在处理', 3], [4, '', 4], [5, '', 4]]) {
    const seq = turn * 10
    await h.emit(turnStart(seq, turn))
    await h.emit(userMessage(seq + 1, 'user', 'same-input'))
    if (text) await h.emit(assistant(seq + 3, turn, text))
    await h.emit(turnEnd(seq + 4, turn, { kind: 'completed' }))
    await drainRecovery(h)
    assert.equal(h.steered.length, 0, '纯真人等待项不插队进消息队列')
    assert.equal(h.sent.length, expected, `第 ${turn} 轮累计投递次数`)
    assert.deepEqual(writes, [])
  }
  assert.deepEqual(h.sent.map((message) => message.source.kind), Array(4).fill('keep-working:resume'))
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
  test(`实时 completed：${label}，有真人排队则让行`, async () => {
    const { goals, writes } = trackGoals(() => ({ id: 'g1', revision: 3, phase }))
    const h = createHarness({ goals, config })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    h.emit(queueAppend(2, 'next-turn'))
    if (text !== undefined) h.emit(assistant(3, TURN, text))
    await h.emit(turnEnd(4, TURN, { kind: 'completed' }))
    await drainRecovery(h)
    assert.equal(h.sent.length, 0)
    assert.equal(h.steered.length, 0)
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0)
  })
}

test('E-Q1 报错回合有真人排队输入:不投递', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0, '纯真人等待项不插队进消息队列')
  assert.deepEqual(h.sent, [])
})

test('E-Q1b 真人队列不追加继续，不恢复 blocked 目标', async () => {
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
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.sent, [])
})

test('E-Q2 连续上限用尽后原输入退回：不排低频唤醒', async () => {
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
  assert.equal(h.timers.count(), 0)
  h.advanceTo(dueAt)
  h.timers.flush(h.now())
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 1)
})

test('E-Q3 next-step 只有运行时上下文:也不发错误文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(contextAppend(2))
  await h.emit(turnEnd(3, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 0)
})

// 维护期只锁存唤醒；宿主退出维护后，才会取走原队列并开轮。
function parkedQueue(options = {}) {
  const { goals, writes } = trackGoals(() => ({ phase: 'paused', id: 'g1', revision: 1 }))
  const h = createHarness({ goals, ...options })
  const { agent, session, emit } = h
  const { inbox } = agent
  const batches = []
  let turn = TURN
  const splice = (target, start, removedCount, inserted) => {
    const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
    queue.splice(start, removedCount, ...inserted)
    emit(event(session.seq, 'agent/inbox/spliced', { target, start, removedCount, inserted }))
  }
  const enqueue = (id, kind, target = 'next-step') => {
    const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
    splice(target, queue.length, 0, [{ id, role: 'user', source: { kind, form: 'notice' }, content: [] }])
  }
  let wake = false
  agent.steer = message => {
    h.steered.push(message)
    splice('next-step', inbox.nextStep.length, 0, [message])
    wake = true
  }
  inbox.remove = id => {
    const i = inbox.nextStep.findIndex(item => item.id === id)
    if (i < 0) return false
    splice('next-step', i, 1, [])
    return true
  }
  agent.runMaintenance = async task => {
    const result = await task(new AbortController().signal)
    if (wake && (inbox.nextStep.length || inbox.nextTurn.length)) {
      emit(turnStart(session.seq, ++turn))
      const batch = [...inbox.nextStep, ...inbox.nextTurn.slice(0, 1)]
      if (inbox.nextStep.length) splice('next-step', 0, inbox.nextStep.length, [])
      if (inbox.nextTurn.length) splice('next-turn', 0, 1, [])
      batches.push(batch.map(item => item.id))
    }
    wake = false
    return result
  }
  agent.status = 'running'
  emit(turnStart(0, TURN))
  const step = () => emit(event(session.seq, 'step/start', { turn, step: 1 }))
  const end = async (reason = { kind: 'error', error: { code: 'PI_AI_ERROR' } }) => {
    await emit(turnEnd(session.seq, turn, reason))
    agent.status = 'idle'
  }
  const replace = () => {
    const replacement = h.replaceAgent()
    replacement.runMaintenance = agent.runMaintenance
    replacement.inbox.remove = inbox.remove
    replacement.steer = agent.steer
  }
  return { ...h, step, enqueue, end, batches, writes, replace }
}

test('E-Q3f 步内收到子代理完成回报后请求失败，报错倒计时后只领取原回报，不等外部输入', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  h.emit(event(h.session.seq, 'assistant/attempt', { turn: TURN, step: 1, stream: [] }))
  h.emit(event(h.session.seq, 'step/end', { turn: TURN, step: 1 }))
  await h.end()
  h.emit(event(h.session.seq, 'workspace/changes', {}))
  h.timers.flush(h.now() + 1_000 - 1)
  assert.deepEqual(h.steered, [])
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['report']])
  assert.equal(h.steered.length, 1)
  assert.equal(h.steered[0].source.kind, 'keep-working:error-wake')
  assert.deepEqual(h.steered[0].content, [])
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.writes, [])
  assert.equal(h.engine.ownsRecovery(h.session.id), false)
})

for (const source of ['schedule', 'runtime-context', 'tool-jobs']) {
  test(`恢复边界：宽限期新到 ${source} 被动通知不打断原回报`, async () => {
    const h = parkedQueue()
    h.step()
    h.enqueue('report', 'subagent-settled')
    await h.end()
    h.enqueue('notice', source)
    await drainRecovery(h)
    assert.deepEqual(h.batches, [['report', 'notice']])
    assert.deepEqual(h.sent, [])
  })
}

test('恢复边界：运行中的后台任务完成通知，报错停队时实时和重启都可接回', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('job', 'tool-jobs')
  await h.end()
  assert.deepEqual(bootBacklog(h.session.events, 0), { nextTurn: [], nextStep: ['job'] })
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['job']])
  assert.deepEqual(h.sent, [])
})

test('恢复边界：宿主已领取 A 尚在组装步骤，此时注入的后台通知仍可接回', async () => {
  const h = parkedQueue()
  h.enqueue('A', 'user', 'next-turn')
  const a = h.agent.inbox.nextTurn.shift()
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  h.enqueue('job', 'tool-jobs')
  h.step()
  h.emit(event(h.session.seq, 'user/message', a))
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['job']])
})

async function wakeReport(h, id) {
  h.step()
  h.enqueue(id, 'subagent-settled')
  await h.end()
  await drainRecovery(h)
  if (h.batches.at(-1)?.includes(id)) h.emit(userMessage(h.session.seq, 'subagent-settled', id))
}

test('恢复额度：报错唤醒和普通补发共用额度', async () => {
  const h = parkedQueue({ config: { maxGoalFailures: 1 } })
  await wakeReport(h, 'first')
  assert.deepEqual(h.batches, [['first']])
  await h.end()
  assert.equal(h.timers.count(), 0)
  assert.deepEqual(h.sent, [])
})

for (const [target, reload] of [['next-step', true], ['next-turn', true], ['next-turn', false]]) {
  test(`恢复额度：${reload ? '换代后' : '同代'}领取 ${target} 原真人输入不重复清零，新输入仍可恢复`, async () => {
    const h = parkedQueue({ config: { maxGoalFailures: 1 } })
    h.step()
    h.enqueue('A', 'user', target)
    await h.end()
    const next = reload ? h.reload() : h.engine
    await drainRecovery(h)
    assert.deepEqual(h.batches, [['A']])
    h.emit(userMessage(h.session.seq, 'user', 'A'))
    await h.end()
    assert.equal(next.pendingRetry('s1'), null)
    await drainRecovery(h)
    assert.deepEqual(h.sent, [])
    h.emit(turnStart(h.session.seq, TURN + 2))
    h.emit(userMessage(h.session.seq, 'user', 'B'))
    await h.emit(turnEnd(h.session.seq, TURN + 2, authFailure))
    assert.equal(next.pendingRetry('s1')?.attempt, 1)
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
  })
}

test('恢复额度：报错停队只唤醒三次，换代保留剩余额度，最后一条原样排队', async () => {
  const h = parkedQueue({ config: { maxGoalFailures: 3 } })
  await wakeReport(h, 'first')
  await wakeReport(h, 'second')
  h.step()
  h.enqueue('third', 'subagent-settled')
  await h.end()
  h.reload()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['first'], ['second'], ['third']])
  h.emit(userMessage(h.session.seq, 'subagent-settled', 'third'))
  await wakeReport(h, 'fourth')
  assert.equal(h.batches.length, 3)
  assert.deepEqual(h.agent.inbox.nextStep.map(message => message.id), ['fourth'])
  assert.deepEqual(h.sent, [])
})

test('恢复边界：已被收紧的额度否决的唤醒，放宽后换代不能复活', async () => {
  const journalState = { changes: new Map() }
  const h = parkedQueue({ journalState })
  await wakeReport(h, 'first')
  h.step()
  h.enqueue('job', 'subagent-settled')
  await h.end()
  h.engine.updateConfig(resolveConfig({ maxGoalFailures: 1 }))
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['first']])
  h.engine.updateConfig(resolveConfig())
  h.engine.dispose(true)
  assert.equal(journalState.wakes?.size ?? 0, 0)
})

test('恢复边界：空闲时被动注入的后台通知不能借旧错误独立点火', async () => {
  const h = parkedQueue()
  h.step()
  await h.end()
  h.enqueue('passive', 'tool-jobs')
  await drainRecovery(h)
  assert.deepEqual(h.delivered, [])
  assert.equal(bootBacklog(h.session.events, 0), undefined)
})

for (const withB of [false, true]) {
  test(`恢复边界：准备请求失败未写入 A，不能${withB ? '跳过 A 单独叫醒 B' : '只发继续'}`, async () => {
    const h = parkedQueue()
    h.enqueue('A', 'user', 'next-turn')
    h.agent.inbox.nextTurn.shift()
    h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    h.step()
    if (withB) h.enqueue('B', 'user', 'next-turn')
    await h.end()
    await drainRecovery(h)
    assert.deepEqual(h.delivered, [])
    assert.equal(h.batches.length, 0)
    assert.equal(h.warnings.length, 1)
    assert.equal(tailVerdict(h.session.events, START_TIME, resolveConfig(), false), 'skip:原输入未入历史')
    assert.equal(bootBacklog(h.session.events, 0), undefined)
  })
}

for (const kind of ['blocked', 'completed']) {
  test(`恢复边界：领取真人输入后未开步直接 ${kind}，不能发送孤立的继续`, async () => {
    const h = parkedQueue()
    h.enqueue('A', 'user', 'next-turn')
    h.agent.inbox.nextTurn.shift()
    h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    await h.end({ kind })
    await drainRecovery(h)
    assert.deepEqual(h.delivered, [])
    assert.equal(tailVerdict(h.session.events, START_TIME, resolveConfig(), false), 'skip:原输入未入历史')
  })
}

test('恢复边界：已写入 A，模型流失败时按原队列叫醒 B', async () => {
  const h = parkedQueue()
  h.enqueue('A', 'user', 'next-turn')
  const a = h.agent.inbox.nextTurn.shift()
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  h.step()
  h.emit(event(h.session.seq, 'user/message', a))
  h.enqueue('B', 'user', 'next-turn')
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['B']])
})

test('E-Q3g 报错时两条队列都非空，宿主按原顺序领取，剩余输入不改写', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('A', 'user', 'next-turn')
  h.enqueue('B', 'user', 'next-turn')
  h.enqueue('relay', 'agent-message')
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['relay', 'A']])
  assert.deepEqual(h.agent.inbox.nextTurn.map(item => item.id), ['B'])
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.writes, [])
})

for (const [label, options, change] of [
  ['已开新轮', {}, h => h.emit(turnStart(h.session.seq, TURN + 1))],
  ['新输入出现后又撤回', {}, h => { h.enqueue('new', 'user'); h.agent.inbox.remove('new') }],
  ['原回报被撤回', {}, h => h.agent.inbox.remove('report')],
  ['暂停', {}, h => h.engine.updateConfig(resolveConfig({ paused: true }))],
  ['卸载', {}, h => h.engine.dispose()],
  ['归档', { archived: ['s1'] }],
  ['子会话', { origin: 'subagent' }],
  ['目标 agent 已更换', {}, h => h.replace()],
]) {
  test(`E-Q3h 报错后${label}：不唤醒、不补发`, async () => {
    const h = parkedQueue(options)
    h.step()
    h.enqueue('report', 'subagent-settled')
    await h.end()
    change?.(h)
    await drainRecovery(h)
    assert.deepEqual(h.steered, [])
    assert.deepEqual(h.sent, [])
    assert.equal(h.timers.count(), 0)
  })
}

for (const [label, reason, kind, opened] of [
  ['主动停止', { kind: 'aborted', reason: { kind: 'user' } }, 'subagent-settled', true],
  ['正常结束', { kind: 'completed' }, 'subagent-settled', true],
  ['未开步退回', { kind: 'error' }, 'user', false],
  ['仅被动上下文', { kind: 'error' }, 'runtime-context', true],
]) {
  test(`E-Q3i ${label}保留队列，不唤醒`, async () => {
    const h = parkedQueue()
    if (opened) h.step()
    h.enqueue('pending', kind, opened ? 'next-step' : 'next-turn')
    await h.end(reason)
    await drainRecovery(h)
    assert.deepEqual(h.steered, [])
    assert.deepEqual(h.sent, [])
    assert.equal(h.agent.inbox[opened ? 'nextStep' : 'nextTurn'][0].id, 'pending')
  })
}

test('E-Q3h 观察期间同一会话上的 agent 被替换，原回合不唤醒新对象', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  const observing = h.end()
  h.replace()
  await observing
  await drainRecovery(h)
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.batches, [])
})

test('E-Q3j 同轮先有成功步骤、后续领取未能开步又退回，不反复拉起', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  h.emit(event(h.session.seq, 'step/end', { turn: TURN, step: 1 }))
  const claimed = h.agent.inbox.nextStep.shift()
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }))
  h.agent.inbox.nextTurn.push(claimed)
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [claimed] }))
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.agent.inbox.nextTurn, [claimed])
})

test('E-Q3k 临时唤醒信号即使退回回合队列，也不能单独唤醒', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('old', 'keep-working:error-wake', 'next-turn')
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.steered, [])
  assert.deepEqual(h.sent, [])
})

test('E-Q3l 唤醒遇到维护竞争，释放后仍只领取一次原输入', async () => {
  const h = parkedQueue()
  const run = h.agent.runMaintenance
  h.agent.runMaintenance = () => { h.agent.runMaintenance = run; throw Error('维护占用') }
  h.step()
  h.enqueue('A', 'user', 'next-turn')
  await h.end()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['A']])
  assert.deepEqual(h.sent, [])
})

test('E-Q3b 报错回合 next-step 里仍有子 agent 回灌:不插队', async () => {
  // 子任务回灌由宿主领取，即使异常停队也不能靠追加消息唤醒。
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
    assert.deepEqual(h.steered, [])
  }
})

test('E-Q3c 报错回合 next-step 同时有子 agent 回灌与运行时上下文:不插队', async () => {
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
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 0)
})

test('E-Q3d 报错回合 next-step 的运行时上下文已被领取:仍发错误文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(contextAppend(2))
  h.emit(event(3, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }))
  await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0, '运行时上下文不是子 agent 回灌')
  assert.equal(h.sent.length, 1)
})

test('E-Q3e 报错回合仅有 next-step 子 agent 回灌且末行已结案:不补发', async () => {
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
  assert.deepEqual(h.delivered, [])
})

test('E-Q4 中断回合有真人排队输入:不发继续或中断文案', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-step'))
  await h.emit(turnEnd(3, TURN, { kind: 'interrupted' }))
  h.timers.flush()
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 0)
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

test('E-Q5c 宿主级取消且队列有人的指令:不追加继续', async () => {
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
    assert.equal(h.steered.length, 0, `${kind} 纯真人等待项不插队`)
    assert.equal(h.sent.length, 0)
  }
})

test('E-Q5d aborted 缺嵌套 reason:非空仍让行', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  await h.emit(turnEnd(3, TURN, { kind: 'aborted' }))
  h.timers.flush()
  assert.deepEqual(h.delivered, [])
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

test('E-Q7 结案标记存在且队列里有真人指令:不追加继续', async () => {
  const h = createHarness()
  h.emit(turnStart(0, TURN))
  h.emit(userMessage(1))
  h.emit(queueAppend(2, 'next-turn'))
  h.emit(assistant(3, TURN, '做完了一半\nTASK_DONE'))
  await h.emit(turnEnd(4, TURN, { kind: 'error', error: { code: 'UNKNOWN', message: 'socket hang up' } }))
  h.timers.flush()
  assert.equal(h.steered.length, 0, '纯真人等待项不插队')
  assert.equal(h.sent.length, 0)
})

// 空闲不是恢复请求，状态通知和消息入队都不能单独触发唤醒。
const idleSettle = async (h) => {
  h.timers.flush()
  await new Promise((resolve) => setImmediate(resolve))
}

test('agent 变 idle 且 live inbox 有真人时不代发', async () => {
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
  assert.deepEqual(h.delivered, [])
  h.emitStatus('idle')
  await idleSettle(h)
  assert.deepEqual(h.delivered, [])
  assert.equal(h.timers.count(), 0)
})

// Given 宿主已自行开新轮, When 宽限期到点复读, Then 观察到新 turn/start 即放弃。
test('空闲通知:宽限期内宿主已开新轮则不插队', async () => {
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
  assert.equal(h.steered.length, 0, '宿主自己开轮后不再补发')
  assert.equal(h.sent.length, 0, '正常收尾有可见回答不补发')
  assert.equal(h.timers.count(), 0)
})

// Given 用户主动停止, When agent 转为空闲, Then 不替人补唤醒。
test('空闲通知:用户主动停止后空闲不插队', async () => {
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

test('用户停止后真人再次入队也不自动追加', async () => {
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
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 0)
})

// Given 归档或子会话, When agent 转为空闲且 live inbox 有真人, Then 不投递。
for (const [label, options] of [
  ['已归档', { archived: ['s1'] }],
  ['子会话', { origin: 'subagent' }],
]) {
  test(`空闲通知:${label}会话不插队`, async () => {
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
test('空闲通知:全局暂停不排定也不投递', async () => {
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

test('队列非空，切换暂停前后都不安排唤醒', async () => {
  const h = createHarness({ config: { graceMs: 5_000, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  assert.equal(h.timers.count(), 0)
  h.engine.updateConfig(resolveConfig({ graceMs: 5_000, cooldownMs: 0, paused: true }))
  assert.equal(h.timers.count(), 0, '暂停取消兜底定时器')
  h.engine.updateConfig(resolveConfig({ graceMs: 5_000, cooldownMs: 0 }))
  await idleSettle(h)
  assert.equal(h.steered.length, 0, '解除暂停不补投已取消的兜底')
  assert.equal(h.timers.count(), 0)
})

test('空闲后新真人入队不追加第三轮', async () => {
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
  assert.equal(h.steered.length, 0)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.agent.inbox.nextTurn.map(({ id }) => id), ['a', 'b'])
})

test('反复进入空闲及后续真人入队都不触发恢复', async () => {
  const h = createHarness({ config: { graceMs: 0, cooldownMs: 0 } })
  await h.emit(turnStart(0, TURN))
  await h.emit(userMessage(1))
  await h.emit(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'a', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'a', source: { kind: 'user' }, content: [] })
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.sent.length, 0)
  h.emitStatus('idle')
  await idleSettle(h)
  assert.equal(h.sent.length, 0)
  await h.emit(event(3, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'c', source: { kind: 'user' }, content: [] }],
  }))
  h.agent.inbox.nextTurn.push({ id: 'c', source: { kind: 'user' }, content: [] })
  await idleSettle(h)
  assert.deepEqual(h.delivered, [])
  assert.equal(h.timers.count(), 0)
})

// Given 普通回合结束、无排队真人, When agent 转为空闲, Then 不新增 steer。
test('空闲通知:普通回合不新增 steer', async () => {
  const h = createHarness()
  await h.runTurn(0, TURN, '尚未结案', { flush: false })
  h.emitStatus('idle')
  await drainRecovery(h)
  assert.equal(h.steered.length, 0, '无真人排队不走兜底')
  assert.equal(h.sent.length, 1, '普通恢复照常')
})

// Given live inbox 只有插件自己的恢复消息或回灌, When agent 空闲, Then 不触发兜底。
test('空闲通知:live inbox 无真人时不排定', async () => {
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

for (const [label, reason, text] of [
  ['错误', unknownFailure],
  ['截断', { kind: 'max-tokens' }],
  ['无标记', { kind: 'completed' }, '正在处理'],
  ['空回合', { kind: 'completed' }],
  ['正常结案', { kind: 'completed' }, '完成\nTASK_DONE'],
]) {
  for (const [target, queued] of [
    ['next-turn', legacyWake],
    ['next-step', legacyWake],
    ['next-turn', userMessage(2).data],
    ['next-step', userMessage(2).data],
    ['next-step', userMessage(2, 'keep-working:resume').data],
    ['next-step', userMessage(2, 'keep-working:reminder').data],
    ['next-step', contextAppend(2).data.inserted[0]],
    ['next-step', userMessage(2, 'unknown-source').data],
  ]) {
    test(`E-Q8 ${target} 仅 ${queued.source.kind}：${label}，不触发且不清理`, async () => {
      const h = createHarness()
      h.emit(turnStart(0, TURN))
      h.emit(userMessage(1))
      h.agent.inbox.splice(target, 0, 0, [structuredClone(queued)])
      if (text !== undefined) h.emit(assistant(3, TURN, text))
      await h.emit(turnEnd(4, TURN, reason))
      await drainRecovery(h)
      assert.deepEqual(h.agent.inbox.nextTurn, target === 'next-turn' ? [queued] : [])
      assert.deepEqual(h.agent.inbox.nextStep, target === 'next-step' ? [queued] : [])
      assert.deepEqual(h.delivered, [])
      assert.equal(h.timers.count(), 0)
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

test('S20b 历史恢复消息在前、真人指令在后:连续计数照样清零', async () => {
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
  assert.equal(h.timers.nextAt() - h.now(), 1_000, '真人已介入，按首次报错间隔等待，不走封顶低频')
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

// 补发和目标恢复相互独立；只有首步钩子可以恢复目标。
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

test('待继续的 active 目标：异常边界只投普通消息', async () => {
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

function liveGoalFailure() {
  const goal = { id: 'g1', revision: 5, phase: 'active', activation: 'armed', roundsStarted: 3, maxGoalRounds: 9 }
  const resumes = []
  const goals = {
    get: () => ({ ...goal }),
    resume(agent, ref) {
      resumes.push([agent.id, ref, h.sent.length])
      goal.revision++
      goal.activation = 'armed'
      return { ...goal }
    },
  }
  const h = createHarness({ goals })
  async function fail(turn, kind = 'error') {
    h.agent.status = 'running'
    h.emit(turnStart(h.session.seq, turn))
    h.emit(userMessage(h.session.seq, 'goal'))
    goal.activation = 'disarmed'
    const reason = kind === 'error' ? { kind, error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } } : { kind }
    await h.emit(turnEnd(h.session.seq, turn, reason))
    h.agent.status = 'idle'
  }
  return { h, goal, resumes, fail }
}

// 模拟宿主自行开轮，在首步钩子先传入实际领取批次，下游再决定哪些消息进入请求。
function toolTurn(h, kinds = ['subagent-settled'], turn = TURN + 1) {
  const messages = kinds.map((kind, i) => userMessage(h.session.seq, kind, `input-${turn}-${i}`).data)
  const target = 'next-step'
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target, start: 0, inserted: messages }))
  h.getLiveAgent().status = 'running'
  h.emit(turnStart(h.session.seq, turn))
  h.emit(event(h.session.seq, 'agent/inbox/spliced', { target, start: 0, inserted: [], removedCount: messages.length }))
  const abort = new AbortController()
  const decision = { kind: 'enter', messages: [...messages, userMessage(h.session.seq, 'runtime-context').data] }
  const enter = (next = async () => decision, step = 1) => h.preStep({ turn, step, messages, signal: abort.signal }, next)
  return { abort, decision, enter }
}

for (const [reason, kind] of [
  ['error', 'subagent-settled'], ['error', 'agent-message'], ['error', 'tool-jobs'],
  ['error', 'custom-tool-result'], ['max-tokens', 'subagent-settled'],
]) {
  test(`工具接续：${reason} 后 ${kind} 自行开轮，首步获准才恢复原目标，不投消息`, async () => {
    const { h, fail, resumes } = liveGoalFailure()
    await fail(TURN, reason)
    const { enter, decision } = toolTurn(h, [kind])
    assert.deepEqual(resumes, [])
    assert.equal(await enter(async () => {
      assert.deepEqual(resumes, [])
      return decision
    }), decision)
    await enter(undefined, 2)
    await drainRecovery(h)
    assert.deepEqual(resumes, [['s1', { id: 'g1', revision: 5 }, 0]])
    assert.deepEqual([h.sent, h.steered], [[], []])
  })
}

for (const maxGoalFailures of [1, 2]) {
  test(`工具接续：首轮观察未返回时开轮，恢复目标不依赖零产出上限 ${maxGoalFailures}`, async () => {
    const { h, resumes, fail } = liveGoalFailure()
    h.engine.updateConfig(resolveConfig({ maxGoalFailures }))
    const pending = fail(TURN)
    const { enter } = toolTurn(h)
    await enter()
    await pending
    await drainRecovery(h)
    assert.equal(resumes.length, 1)
    assert.deepEqual(h.sent, [])
  })
}

test('截断观察中换代只补发消息，首步前不写目标', async () => {
  const records = new Map()
  const journal = {
    put: entry => records.set(entry.id, structuredClone(entry)),
    list: () => structuredClone([...records.values()]),
    remove: id => records.delete(id),
  }
  const { promise, resolve } = Promise.withResolvers()
  const old = createHarness({ journal, observe: () => promise })
  old.agent.status = 'running'
  old.emit(turnStart(0, TURN))
  old.emit(userMessage(1, 'goal'))
  const pending = old.emit(turnEnd(2, TURN, { kind: 'max-tokens' }))
  assert.equal(records.get('s1').seq, 2)
  old.engine.dispose(true)
  const paused = { id: 'g1', revision: 2, phase: 'paused', activation: 'disarmed' }
  const { goals, writes } = trackGoals(() => paused)
  const h = createHarness({ journal, goals })
  h.session.events.push(...old.session.events, event(3, 'session/end-seed', {}), event(4, 'goal/change', { operation: 'pause', goal: paused }))
  resolve()
  await pending
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [])
})

test('换代间隙未收到开轮事件，新的失败只补一次消息', async () => {
  const { h, resumes, fail } = liveGoalFailure()
  await fail(TURN)
  h.reload(() => h.emit(turnStart(h.session.seq, TURN + 1)))
  await h.emit(turnEnd(h.session.seq, TURN + 1, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(resumes, [])
})

test('热重载接管原报错队列，唤醒本身不恢复目标', async () => {
  const h = parkedQueue()
  h.step()
  h.enqueue('report', 'subagent-settled')
  await h.end()
  h.reload()
  await drainRecovery(h)
  assert.deepEqual(h.batches, [['report']])
  assert.deepEqual(h.writes, [])
})

for (const id of ['g1', 'g2']) {
  test(`新代理重新打开会话，旧补发不写已暂停的 ${id}`, async () => {
    const { h, goal, resumes, fail } = liveGoalFailure()
    await fail(TURN)
    const replacement = h.replaceAgent()
    replacement.session = Object.create(h.session)
    h.emit(event(h.session.seq, 'session/end-seed', {}))
    Object.assign(goal, { id, revision: id === 'g1' ? 6 : 2, phase: 'paused' })
    h.emit(event(h.session.seq, 'goal/change', { operation: 'pause', goal: { ...goal } }))
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(resumes, [])
  })
}

for (const [label, change, config] of [
  ['目标替换', { id: 'g2' }], ['目标编辑', { revision: 6 }], ['已由宿主启用', { activation: 'armed' }],
  ['用户暂停', { phase: 'paused', revision: 6 }], ['目标已完成', { phase: 'complete', revision: 6 }],
  ['轮次已满', { roundsStarted: 9 }], ['关闭开关', {}, { resumePausedGoals: false }],
]) {
  test(`实时目标恢复：等待期间${label}，仍补发但不重新启用`, async () => {
    const { h, goal, resumes, fail } = liveGoalFailure()
    await fail(TURN)
    if (config) h.engine.updateConfig(resolveConfig(config))
    Object.assign(goal, change)
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(resumes, [])
  })
}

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

test('paused 目标：补发不调用恢复接口，不重投或伪造目标轮', async () => {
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
  assert.deepEqual(h.warnings, [])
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

for (const kind of ['user', undefined, 'legacy', 'shutdown']) {
  test(`KEEP-02 ${kind} 取消：实时不补发也不恢复暂停目标`, async () => {
    const { h, writes } = closingGoalHarness('paused')
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    await h.emit(turnEnd(2, TURN, { kind: 'aborted', ...(kind && { reason: { kind } }) }))
    await drainRecovery(h)
    assert.deepEqual([h.delivered, writes], [[], []])
  })
}

test('KEEP-05 已见停止后，不能再让旧快照或已取消的回合提交，独立新回合仍可恢复', async () => {
  const { h, writes } = closingGoalHarness('paused')
  const old = [turnStart(0, TURN), turnEnd(1, TURN, unknownFailure)]
  const stop = turnEnd(3, TURN + 1, { kind: 'aborted', reason: { kind: 'user' } })
  h.emit(turnStart(2, TURN + 1))
  await h.emit(stop)
  const sent = []
  for (const events of [old, [stop]]) h.engine.recoverFromScan('s1', events, 'stale', () => sent.push('old'))
  assert.deepEqual(sent, [])
  h.emit(turnStart(4, TURN + 2))
  h.emit(userMessage(5))
  await h.emit(turnEnd(6, TURN + 2, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  assert.deepEqual(writes, [])
})

test('KEEP-05 旧回执物化前是合成中断，物化后同序号用户已停止', async () => {
  const h = createHarness({
    journal: { list: () => [{ id: 's1', seq: 1, turn: TURN, dueAt: START_TIME, cold: true }], put() {}, remove() {} },
    sessionSeq: 2, isAgentAvailable: () => live,
    observe: async () => ({ header: {}, source: live ? 'live' : 'prepared', events: [turnStart(0, TURN),
      turnEnd(1, TURN, live ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'interrupted' })] }),
    resolveAgent: (_, agent) => { live = true; return { agent } },
  })
  let live = false
  await drainRecovery(h)
  assert.equal(live, true)
  assert.deepEqual(h.delivered, [])
})

test('KEEP-05 同序号的实时旧失败不能越过观察里的停止', async () => {
  const h = createHarness({ observe: async () => ({ header: {}, events: [turnStart(0, TURN),
    turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'user' } })] }) })
  h.emit(turnStart(0, TURN))
  await h.emit(turnEnd(1, TURN, unknownFailure))
  await drainRecovery(h)
  assert.deepEqual(h.delivered, [])
})

test('KEEP-03 实时：显式普通来源不被旧委派深度覆盖，旧子会话不补发', async () => {
  for (const [header, count] of [
    [{ origin: 'side', parentSession: 'root', delegationDepth: 2 }, 1],
    [{ origin: 'rewind', parentSession: 'root', delegationDepth: 1 }, 1],
    [{ parentSession: 'root', delegationDepth: 1 }, 0],
    [{ parentSession: null, delegationDepth: 2 }, 1],
    [{ origin: 'subagent', parentSession: 's1' }, 0],
  ]) {
    const h = createHarness({ header, config: { graceMs: 0 } })
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    await h.emit(turnEnd(2, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(h.sent.length, count, JSON.stringify(header))
  }
})

for (const stopped of [true, false]) {
  test(`KEEP-05 补发同步开轮后${stopped ? '已停止' : '未到首步'}，不写目标`, async () => {
    const { h, writes } = closingGoalHarness('paused')
    const send = h.agent.followup
    h.agent.followup = message => {
      send(message)
      h.emit(turnStart(3, TURN + 1))
      if (stopped) h.emit(turnEnd(4, TURN + 1, { kind: 'aborted', reason: { kind: 'user' } }))
    }
    h.emit(turnStart(0, TURN))
    h.emit(userMessage(1))
    await h.emit(turnEnd(2, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(writes, [])
  })
}

for (const reason of [unknownFailure, { kind: 'max-tokens' }, { kind: 'blocked' }, { kind: 'interrupted' }, { kind: 'aborted', reason: { kind: 'hook', reason: 'lost login' } }]) {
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
      assert.deepEqual(writes, [])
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

test('T1 active 目标失败回合带真人排队输入:实时判定不投递', async () => {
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
    assert.equal(h.steered.length, 0, `activation=${activation} 纯真人排队项不插队进消息队列`)
    assert.deepEqual(h.sent, [])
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
  test(`T3 空队列恢复：同步返回时目标由 ${initial} 切换到新 ${next}，不写入任一目标`, async () => {
    let goal = { id: 'g1', revision: 5, phase: initial }
    const { goals, writes } = trackGoals(() => ({ ...goal }))
    const h = createHarness({ goals, injectFault(stage) {
      if (stage === 'followup') goal = { id: 'g2', revision: 6, phase: next, activation: 'disarmed' }
    } })
    await h.emit(turnEnd(0, TURN, unknownFailure))
    await drainRecovery(h)
    assert.equal(h.sent.length, 1)
    assert.deepEqual(h.steered, [])
    assert.deepEqual(writes, [])
    assert.equal(h.timers.count(), 0)
  })
}

// Given 上游持续返回错误(流里只有 usage 与错误收尾,没有有效输出),
// When 自动恢复次数达到 maxGoalFailures,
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
  assert.equal(h.sent.length, 2, '最后一次恢复仍发出')
  h.advanceTo(h.now() + 60_000)
  await failedTurn(20, 3)
  h.timers.flush()
  assert.equal(h.sent.length, 2, '连续零产出到顶后不再补发')
  assert.equal(h.timers.count(), 0, '不再安排任何低频恢复')
})

test('非真人队列让行也保留本轮产出：清零后下一轮可再恢复', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  await h.emit(turnStart(0, 1))
  await h.emit(turnEnd(1, 1, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 1)
  await h.emit(turnStart(2, 2))
  await h.emit(assistant(3, 2, '已完成第一步'))
  await h.emit(contextAppend(4))
  await h.emit(turnEnd(5, 2, unknownFailure))
  assert.equal(h.timers.count(), 0)
  await h.emit(turnStart(6, 3))
  await h.emit(event(7, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }))
  await h.emit(turnEnd(8, 3, unknownFailure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 2)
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
// Then 新真人输入重开额度，只在领取后的新边界才能恢复。
test('零产出停手后新真人排队重开额度，未消费前不追加', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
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
  assert.equal(h.steered.length, 0, '纯真人排队项不插队进消息队列')
  assert.equal(h.sent.length, 1)
  await h.emit(turnStart(40, 5))
  await h.emit(event(41, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  await h.emit(userMessage(42, 'user', 'q-32'))
  await h.emit(turnEnd(43, 5, failure))
  await drainRecovery(h)
  assert.equal(h.sent.length, 2, '领取后新一轮可按失败原因恢复')
})

test('两次自动恢复后停手，新真人排队输入可分别重开额度', async () => {
  const h = createHarness({ config: { maxGoalFailures: 2, cooldownMs: 20_000 } })
  const failure = { kind: 'error', error: { code: 'SERVER', status: 503, message: '503 Service unavailable' } }
  const failedTurn = async (seq, turn, queue) => {
    await h.emit(turnStart(seq, turn))
    h.emit(userMessage(seq + 1, 'assistant'))
    if (queue !== undefined) h.emit(queueAppend(seq + 2, 'next-turn', queue))
    await h.emit(turnEnd(seq + 3, turn, failure))
    h.timers.flush()
    await new Promise((resolve) => setImmediate(resolve))
  }
  await failedTurn(0, 1)
  await failedTurn(10, 2)
  h.advanceTo(h.now() + 60_000)
  await failedTurn(20, 3)
  assert.equal(h.sent.length, 2, '前两次失败各恢复一次,第三次封顶')
  await failedTurn(30, 4, '真人的排队指令')
  assert.equal(h.steered.length, 0, '纯真人排队项不插队')
  assert.equal(h.sent.length, 2, '新真人排队不会引发额外投递')
  // 同一真人 ID 退回，再次入队时不新增请求。
  h.emit(event(45, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  h.emit(event(47, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [{ id: 'q-32', source: { kind: 'user' }, content: [{ type: 'text', text: '真人的排队指令' }] }],
  }))
  await failedTurn(50, 5)
  assert.equal(h.steered.length, 0, '纯真人等待项不插队')
  assert.equal(h.sent.length, 2)
  await failedTurn(60, 6)
  assert.equal(h.steered.length, 0, '纯真人等待项不插队')
  assert.equal(h.sent.length, 2, '输入未处理时不重投')
  assert.equal(h.sent[0].source.kind, 'keep-working:resume', '普通恢复来源与真人区分')
})
test('队列 A/B 多次退回：经过退避和新真人入队后仍不写入任何消息', async () => {
  const h = createHarness({
    config: { maxGoalFailures: 3, cooldownMs: 0, graceMs: 0 },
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
  const round = async (turn) => {
    const seq = h.session.seq
    await h.emit(turnStart(seq, turn))
    const taken = claim()
    giveBack(taken)
    await h.emit(turnEnd(h.session.seq, turn, failure))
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
  for (let turn = 1; turn <= 5; turn++) {
    await round(turn)
    assert.deepEqual(h.delivered, [])
    assert.deepEqual(userOrder(), ['A', 'B'])
  }
  for (const delta of [1_000, 60_000, 10 * 60_000, 60 * 60_000]) {
    h.advanceTo(h.now() + delta)
    h.timers.flush(h.now())
    await drainRecovery(h)
    assert.deepEqual(h.delivered, [], '时间推进也不得再发')
  }
  enqueueUser('C', 'C')
  await round(6)
  await round(7)
  await round(8)
  assert.deepEqual(h.delivered, [])
  assert.deepEqual(userOrder(), ['A', 'B', 'C'], '退回按原顺序前插,A/B 相对顺序不变')
  assert.deepEqual(inbox.nextStep, [])
  assert.deepEqual(inbox.nextTurn.map((message) => message.id), ['A', 'B', 'q-wake', 'C'])
  assert.deepEqual(inbox.nextTurn[2], legacyWake)
})

test('真人输入消费前不追加继续，消费后补普通消息：blocked 目标全程零写入', async () => {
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
  assert.equal(h.steered.length, 0, '纯真人排队项不插队')
  assert.equal(h.sent.length, 0)

  assert.deepEqual(resumed, [])
  await h.emit(event(9, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
  await h.emit(turnStart(10, 2))
  await h.emit(userMessage(11))
  await h.emit(turnEnd(12, 2, { kind: 'error', error: { code: 'UPSTREAM', message: 'bad gateway', status: 502 } }))
  await drainRecovery(h)
  assert.deepEqual(resumed, [])
  assert.equal(h.steered.length, 0)
  assert.deepEqual(h.sent.map((message) => message.source.kind), ['keep-working:resume'])
  assert.notEqual(h.sent[0].content[0].text, '[keepWork] 继续', '真被消费后按普通恢复文案补发')
})

test('新真人消息只重置一次额度:封顶后新 id 才重新恢复', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1, cooldownMs: 0, graceMs: 0 } })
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

test('仅剩旧 wake 时，零产出的失败回合也不触发恢复', async () => {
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
  assert.deepEqual(h.delivered, [])
  await failedTurn(10, 2)
  assert.deepEqual(h.delivered, [])
  await failedTurn(20, 3)
  assert.deepEqual(h.delivered, [])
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
  const h = createHarness({ config: { maxGoalFailures: 1 } })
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
    config: { maxGoalFailures: 1 },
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
  assert.equal(resumes, 0)
  assert.equal(h.sent.length, 1)
  h.advanceTo(h.now() + 60_000)
  await failed(10, 2)
  assert.equal(h.sent.length, 1)
  assert.equal(resumes, 0, '未开新轮不写目标')
})
