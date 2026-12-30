import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'
import { tailVerdict } from '../src/scan.mjs'

const BASE_TIME = 1_000_000
const TURN = 1
const CLOSURE_TEXT = '请明确任务状态'

const event = (seq, type, data) => ({ seq, time: seq, type, data })
const turnStart = (seq, turn = TURN) => event(seq, 'turn/start', { turn })
const stepStart = (seq, turn = TURN, step = 1) => event(seq, 'step/start', { turn, step })
const stepEnd = (seq, turn = TURN, step = 1) => event(seq, 'step/end', { turn, step })
const assistant = (seq, turn, step, text, finish) => event(seq, 'assistant/message', {
  turn,
  step,
  message: { role: 'assistant', content: text ? [{ type: 'text', text }] : [] },
  stream: [{ type: 'chunk', time: seq, chunk: { type: 'finish', reason: { kind: finish } } }],
})
const userMessage = (seq, source = { kind: 'user' }, id = `m-${seq}`) =>
  event(seq, 'user/message', { id, source, content: [{ type: 'text', text: 'go' }] })

function createHarness({ origin, header, config: overrides, archived = [], goals, onCreate, probe } = {}) {
  const events = []
  const steered = []
  const sent = []
  const queued = { nextTurn: [], nextStep: [] }
  const handlers = new Map()
  const jobs = new Set()
  const timers = { setTimeout: (fn) => { jobs.add(fn); return fn }, clearTimeout: (fn) => jobs.delete(fn) }
  const session = {
    id: 's1',
    header: header ?? (origin === undefined ? {} : { origin }),
    events,
  }
  Object.defineProperty(session, 'seq', { get: () => (events.at(-1)?.seq ?? -1) + 1 })
  const agent = {
    id: 's1',
    session,
    status: 'running',
    inbox: {
      nextTurn: queued.nextTurn,
      nextStep: queued.nextStep,
      splice: (target, start, deleteCount, inserted) => {
        const list = target === 'next-step' ? queued.nextStep : queued.nextTurn
        const removed = list.splice(start, deleteCount, ...inserted)
        emit(event(session.seq, 'agent/inbox/spliced', {
          target,
          start,
          ...(deleteCount === 0 ? {} : { removedCount: deleteCount }),
          inserted,
        }))
        return removed
      },
    },
    followup: (message) => {
      agent.inbox.splice('next-turn', queued.nextTurn.length, 0, [message])
      sent.push(message)
    },
    steer: (message) => {
      agent.inbox.splice('next-step', queued.nextStep.length, 0, [message])
      steered.push(message)
    },
  }
  const query = {
    observeSession: async () => ({ header: session.header, events: [...events], [Symbol.dispose]() {} }),
  }
  const ctx = {
    agents: { get: (id) => (id === 's1' ? agent : undefined), list: () => [agent] },
    logger: { info() {}, warn() {} },
    on: (name, handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
      return () => {
        const list = handlers.get(name) ?? []
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get: (name) => {
      if (name === 'sessionQuery') return query
      if (name === 'goals') return goals
      if (name === 'workspaceRegistry') return { archivedSessionIds: archived }
      return undefined
    },
  }
  let creating = 0
  const config = resolveConfig({ closureText: CLOSURE_TEXT, ...overrides })
  const engine = createEngine({
    ctx,
    config,
    probe,
    timers,
    now: () => BASE_TIME,
    createUserMessage: (options) => {
      const message = { id: `auto-${++creating}`, ...options }
      onCreate?.(message)
      return message
    },
    journal: { list: () => [], put() {}, remove() {} },
  })
  engine.attach()
  const emit = (item) => {
    events.push(item)
    if (item.type === 'turn/start' && queued.nextTurn[0]?.source?.kind === 'keep-working:resume') {
      queued.nextTurn.shift()
    }
    return handlers.get('session/event')?.reduce((result, handler) => {
      const value = handler(session, item)
      return value === undefined ? result : value
    }, undefined)
  }
  const stopping = async (turn = TURN, extra = {}) => {
    for (const handler of handlers.get('agent/turn-stopping') ?? []) {
      await handler({ agent, turn, signal: new AbortController().signal, ...extra })
    }
  }
  const end = async (kind = 'completed', turn = TURN) => {
    const reason = typeof kind === 'string' ? { kind } : kind
    await emit(event(session.seq, 'turn/end', { turn, reason }))
    agent.status = 'idle'
    for (const fn of [...jobs]) { jobs.delete(fn); await fn() }
  }
  const conclude = callId => handlers.get('tools/result')?.forEach(handler => handler({ agent, callId }, { concludesTurn: true }))
  return { engine, emit, events, session, agent, steered, sent, queued, stopping, end, config, query, conclude }
}

const textOf = (message) => message.content.map((block) => block.text).join('')

function answer(h, turn, step, text, finish = 'stop') {
  h.emit(stepStart(h.session.seq, turn, step))
  h.emit(assistant(h.session.seq, turn, step, text, finish))
  h.emit(stepEnd(h.session.seq, turn, step))
}

function openTurn(h, turn = TURN, { text = '工作进展', source = { kind: 'user' }, finish } = {}) {
  h.agent.status = 'running'
  h.emit(turnStart(h.session.seq, turn))
  h.emit(userMessage(h.session.seq, source, `m-${turn}`))
  answer(h, turn, 1, text, finish)
}

function claim(h) {
  const [notice] = h.agent.inbox.splice('next-step', 0, 1, [])
  assert.ok(notice)
  h.emit(event(h.session.seq, 'user/message', notice))
}

test('原生停轮：未结案普通真人可见文本只 steer 一次且附 notice 来源', async () => {
  const h = createHarness()
  openTurn(h)
  await h.stopping(TURN)
  assert.equal(h.steered.length, 1)
  assert.equal(h.steered[0].source.kind, 'keep-working:reminder')
  assert.equal(h.steered[0].source.form, 'notice')
  assert.equal(h.steered[0].source.stopTurn, TURN)
  assert.equal(h.steered[0].source.summary, '补充结案标记')
  assert.equal(textOf(h.steered[0]), h.config.closureText)
  await h.stopping(TURN)
  assert.equal(h.steered.length, 1)
})

test('原生停轮：正常空回答只 steer 一次且不重复', async () => {
  const h = createHarness()
  openTurn(h, TURN, { text: '' })
  await h.stopping(TURN)
  assert.equal(h.steered.length, 1)
  assert.equal(textOf(h.steered[0]), h.config.continueText)
  assert.equal(h.steered[0].source.summary, '继续未回答的步骤')
  await h.stopping(TURN)
  assert.equal(h.steered.length, 1)
})

test('原生停轮：已结案不发，但新回合再停轮可以发', async () => {
  const h = createHarness()
  openTurn(h, TURN, { text: '完成\nTASK_DONE' })
  await h.stopping(TURN)
  assert.equal(h.steered.length, 0)
  await h.end()
  openTurn(h, TURN + 1)
  await h.stopping(TURN + 1)
  assert.equal(h.steered.length, 1)
})

test('原生停轮：active 目标的正常完成由宿主处理', async () => {
  const h = createHarness({ goals: { get: () => ({ id: 'g1', revision: 1, phase: 'active' }) } })
  openTurn(h, TURN, { text: '正常回答' })
  await h.stopping(TURN)
  assert.equal(h.steered.length, 0)
})

test('原生停轮：非真人发起同样补结案提醒', async () => {
  const h = createHarness()
  openTurn(h, TURN, { source: { kind: 'keep-working:resume' } })
  await h.stopping(TURN)
  assert.equal(h.steered.length, 1)
  assert.equal(textOf(h.steered[0]), h.config.closureText)
})

test('原生停轮：任一队列有内容不发', async () => {
  for (const queue of ['nextTurn', 'nextStep']) {
    const h = createHarness()
    openTurn(h)
    h.queued[queue].push({ id: `q-${queue}` })
    await h.stopping(TURN)
    assert.equal(h.steered.length, 0, queue)
  }
})

test('原生停轮：暂停、子会话、归档、取消都不发', async () => {
  const cases = [
    createHarness({ config: { paused: true } }),
    createHarness({ origin: 'subagent' }),
    createHarness({ archived: ['s1'] }),
  ]
  for (const h of cases) {
    openTurn(h)
    await h.stopping(TURN)
    assert.equal(h.steered.length, 0)
  }
  const cancelled = createHarness()
  openTurn(cancelled)
  const controller = new AbortController()
  controller.abort()
  await cancelled.stopping(TURN, { signal: controller.signal })
  assert.equal(cancelled.steered.length, 0)
})

test('原生停轮：构造期队列变化不发', async () => {
  let injected = false
  const h = createHarness({
    onCreate() {
      if (injected) return
      injected = true
      h.queued.nextStep.push({ id: 'late' })
    },
  })
  openTurn(h)
  await h.stopping(TURN)
  assert.equal(injected, true)
  assert.equal(h.steered.length, 0)
})

test('原生停轮：通知被领取，第二步仍未结案，不追加第三步或新回合', async () => {
  const h = createHarness()
  openTurn(h)
  await h.stopping(TURN)
  claim(h)
  answer(h, TURN, 2, '仍未完成')
  await h.stopping(TURN)
  await h.end()
  assert.equal(h.steered.length, 1)
  assert.equal(h.sent.length, 0)
  openTurn(h, TURN + 1)
  await h.stopping(TURN + 1)
  assert.equal(h.steered.length, 2)
})

for (const [finish, expected] of [['stop', 0], ['max-tokens', 1]]) {
  test(`原生停轮：首步截断，续步 ${finish}，按真实末步而非粘性终态兜底`, async () => {
    const h = createHarness({ config: { continueText: '分段输出' } })
    openTurn(h, TURN, { finish: 'max-tokens' })
    await h.stopping()
    assert.equal(h.steered.length, 1)
    assert.equal(textOf(h.steered[0]), '分段输出')
    assert.equal(h.steered[0].source.summary, '继续未回答的步骤')
    claim(h)
    answer(h, TURN, 2, '后续部分', finish)
    await h.stopping()
    await h.end('max-tokens')
    assert.equal(h.steered.length, 1)
    assert.equal(h.sent.length, expected)
    const history = h.events.slice(0, h.events.findLastIndex(e => e.type === 'turn/end') + 1)
    assert.equal(tailVerdict(history, BASE_TIME, h.config, false) === 'resume', expected === 1)
  })
}

test('原生停轮：他人已续过截断，末步正常时不能重放旧截断', async () => {
  const h = createHarness()
  openTurn(h, TURN, { finish: 'max-tokens' })
  h.agent.inbox.splice('next-step', 0, 0, [{ id: 'other', source: { kind: 'other' } }])
  claim(h)
  answer(h, TURN, 2, '正常输出')
  await h.stopping()
  await h.end('max-tokens')
  assert.equal(h.steered.length + h.sent.length, 0)
  assert.ok(tailVerdict(h.events, BASE_TIME, h.config, false).startsWith('skip:'))
})

test('原生停轮：工具主动交还控制权，不再提醒，暂停中结束再启用也不补', async () => {
  const h = createHarness()
  openTurn(h)
  h.emit(event(h.session.seq, 'tool/call', { turn: TURN, step: 1, callId: 'review' }))
  h.conclude('review')
  h.emit(event(h.session.seq, 'tool/result', { turn: TURN, step: 1, message: { toolCallId: 'review' } }))
  await h.stopping()
  assert.equal(h.steered.length, 0)
  h.engine.updateConfig({ ...h.config, paused: true })
  await h.end()
  h.engine.updateConfig(h.config)
  assert.equal(h.engine.ownsRecovery('s1', h.events), true)
})

async function afterTruncatedTool({ other = false, text = '正在读取' } = {}) {
  const h = createHarness({ config: { continueText: '接着处理结果' } })
  openTurn(h, TURN, { finish: 'max-tokens' })
  if (other) h.agent.inbox.splice('next-step', 0, 0, [{ id: 'other', source: { kind: 'other' } }])
  else await h.stopping()
  const [input] = h.agent.inbox.splice('next-step', 0, 1, [])
  assert.ok(input)
  h.emit(stepStart(h.session.seq, TURN, 2))
  h.emit(event(h.session.seq, 'user/message', input))
  const response = assistant(h.session.seq, TURN, 2, text, 'tool-calls')
  response.data.message.content.push({ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' })
  h.emit(response)
  h.emit(event(h.session.seq, 'tool/call', { turn: TURN, step: 2, callId: 'c1', name: 'read', arguments: '{}' }))
  h.emit(event(h.session.seq, 'tool/result', {
    turn: TURN, step: 2, message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '结果' }] },
  }))
  h.emit(stepEnd(h.session.seq, TURN, 2))
  return h
}

for (const other of [false, true]) {
  test(`原生停轮：${other ? '其他来源' : '通知'}续步工具结果未被消费，粘性截断只独立恢复一次`, async () => {
    const h = await afterTruncatedTool({ other, text: other ? '正在读取' : '' })
    await h.stopping()
    await h.end('max-tokens')
    assert.equal(h.steered.length, other ? 0 : 1, '不再追加同轮提醒')
    assert.deepEqual(h.sent.map(m => [m.source.kind, textOf(m)]), [['keep-working:resume', '接着处理结果']])
    const history = h.events.slice(0, h.events.findLastIndex(e => e.type === 'turn/end') + 1)
    assert.equal(tailVerdict(history, BASE_TIME, h.config, false), 'resume')
    assert.equal(tailVerdict(h.events, BASE_TIME, h.config, false), 'skip:等待输入', '入队后不再补投')
  })
}

for (const text of ['结果已消费', '处理完成\nTASK_DONE', 'TASK_BLOCKED: 缺少信息']) {
  test(`原生停轮：截断后的工具结果已被下一步消费，不重提旧截断（${text.split('\n').at(-1)}）`, async () => {
    const h = await afterTruncatedTool()
    answer(h, TURN, 3, text)
    await h.stopping()
    await h.end('max-tokens')
    assert.equal(h.steered.length, 1)
    assert.equal(h.sent.length, 0)
    assert.ok(tailVerdict(h.events, BASE_TIME, h.config, false).startsWith('skip:'))
  })
}

test('原生停轮：续步工具结果未消费也要尊重用户停止', async () => {
  const h = await afterTruncatedTool()
  await h.end({ kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(h.sent.length, 0)
  assert.equal(tailVerdict(h.events, BASE_TIME, h.config, false), 'skip:用户取消')
})

test('原生停轮：续步工具后模型请求失败，仅按最终错误恢复，不重放截断文案', async () => {
  const h = await afterTruncatedTool()
  h.emit(stepStart(h.session.seq, TURN, 3))
  h.emit(stepEnd(h.session.seq, TURN, 3))
  await h.end('error')
  assert.deepEqual(h.sent.map(textOf), [h.config.continueText])
})

test('原生停轮：回合内续步后出现最终错误，不能吞掉新的恢复资格', async () => {
  const h = createHarness()
  openTurn(h)
  await h.stopping()
  claim(h)
  h.emit(stepStart(h.session.seq, TURN, 2))
  h.emit(stepEnd(h.session.seq, TURN, 2))
  await h.end('error')
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, 'keep-working:resume')
})

test('原生停轮：换代引擎读到已消费的续步通知，末步仍沉默也不另投', async () => {
  const old = createHarness()
  openTurn(old, TURN, { text: '' })
  await old.stopping()
  claim(old)
  old.engine.dispose()
  const h = createHarness()
  h.events.push(...old.events)
  answer(h, TURN, 2, '')
  await h.stopping()
  await h.end()
  assert.equal(h.sent.length + h.steered.length, 0)
  assert.ok(tailVerdict(h.events, BASE_TIME, h.config, false).startsWith('skip:'))
})

test('原生停轮：续步后全轮仍零产出，下一非真人轮按连续上限停手', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  openTurn(h, TURN, { text: '' })
  await h.stopping()
  claim(h)
  answer(h, TURN, 2, '')
  await h.end()
  openTurn(h, TURN + 1, { text: '', source: { kind: 'timer' } })
  await h.stopping(TURN + 1)
  await h.end('completed', TURN + 1)
  assert.equal(h.steered.length, 1)
  assert.equal(h.sent.length, 0)
})

test('原生停轮：未入队就抛错不打断宿主，空队列的最终判定仍可独立恢复', async () => {
  const h = createHarness()
  h.agent.steer = () => { throw Error('拒收') }
  openTurn(h)
  await h.stopping()
  await h.end()
  assert.equal(h.sent.length, 1)
  assert.equal(textOf(h.sent[0]), h.config.closureText)
})

test('原生停轮：自投递后被撤回，即使提交时曾抛错也不再追发', async () => {
  const h = createHarness()
  const send = h.agent.steer
  h.agent.steer = m => { send(m); throw Error('回执失败') }
  openTurn(h)
  await h.stopping()
  assert.equal(h.steered.length, 1)
  h.agent.inbox.splice('next-step', 0, 1, [])
  await h.end()
  assert.equal(h.sent.length, 0)
})

for (const text of ['', '未结案的进展']) {
  test(`原生停轮：${text || '空回答'}用完最后一次续步后报错，不再另开回合`, async () => {
    const h = createHarness({ config: { maxGoalFailures: 1 } })
    openTurn(h, TURN, { text })
    await h.stopping()
    claim(h)
    await h.end('error')
    assert.equal(h.steered.length, 1)
    assert.equal(h.sent.length, 0)
  })
}

test('原生停轮：离线、关闭对应开关时不提前发送', async () => {
  for (const options of [{ probe: async () => false }, { config: { paused: true } }]) {
    const h = createHarness(options)
    openTurn(h, TURN, { text: '' })
    await h.stopping()
    assert.equal(h.steered.length, 0)
  }
})

test('原生停轮：异步检查期间用户叫停或插件卸载，旧钩子失效', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    const h = createHarness({ probe: async () => {
      if (cancel) controller.abort()
      else h.engine.dispose()
      return true
    } })
    openTurn(h)
    await h.stopping(TURN, { signal: controller.signal })
    assert.equal(h.steered.length, 0)
  }
})

test('原生停轮：异步观察发生真人入队，拒绝过时切面且保留原输入', async () => {
  const h = createHarness()
  openTurn(h)
  const observe = h.query.observeSession
  const user = { id: 'late-user', source: { kind: 'user' } }
  h.query.observeSession = async () => {
    const view = await observe()
    h.agent.inbox.splice('next-turn', 0, 0, [user])
    return view
  }
  await h.stopping()
  assert.deepEqual(h.queued, { nextTurn: [user], nextStep: [] })
})

test('原生停轮：其他提醒被回放到步骤队列，不能冒领本回合续步机会', async () => {
  for (const extra of [{}, { stopTurn: TURN - 1 }]) {
    const h = createHarness()
    openTurn(h)
    const source = { kind: 'keep-working:reminder', form: 'notice', summary: '未结案提醒', ...extra }
    h.agent.inbox.splice('next-step', 0, 0, [{ id: 'replay', source }])
    claim(h)
    answer(h, TURN, 2, '继续处理')
    await h.stopping()
    assert.equal(h.steered.length, 1)
  }
})

test('原生停轮：观察尚未返回时真人取消，状态和序号未变也不得续步', async () => {
  const h = createHarness()
  openTurn(h)
  const controller = new AbortController()
  const seq = h.session.seq
  const view = await h.query.observeSession()
  const pending = Promise.withResolvers()
  h.query.observeSession = () => pending.promise
  const stopping = h.stopping(TURN, { signal: controller.signal })
  h.agent.cancel = cause => controller.abort(cause)
  h.agent.cancel({ kind: 'user' })
  pending.resolve(view)
  await stopping
  assert.equal(h.session.seq, seq)
  assert.equal(h.agent.status, 'running')
  assert.equal(h.steered.length, 0)
})

test('原生停轮：目标读取失败或联网检查期间转 active，不能续步', async () => {
  for (const fail of [true, false]) {
    let phase = 'paused'
    const goals = { get: () => {
      if (fail) throw Error('目标暂不可读')
      return { phase }
    } }
    const h = createHarness({ goals, probe: async () => { phase = 'active'; return true } })
    openTurn(h)
    await h.stopping()
    assert.equal(h.steered.length, 0)
  }
})

test('原生停轮：整轮仅早先尝试有产出，仍给下一轮保留额度', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  openTurn(h, TURN, { text: '' })
  await h.stopping()
  claim(h)
  h.emit(stepStart(h.session.seq, TURN, 2))
  h.emit(event(h.session.seq, 'assistant/attempt', {
    turn: TURN, step: 2, stream: [{ type: 'text-chunks', texts: ['尝试输出'] }],
  }))
  h.emit(assistant(h.session.seq, TURN, 2, '', 'stop'))
  h.emit(stepEnd(h.session.seq, TURN, 2))
  await h.end()
  openTurn(h, TURN + 1, { text: '', source: { kind: 'timer' } })
  await h.stopping(TURN + 1)
  assert.equal(h.steered.length, 2)
})

test('原生停轮：仅空思考与空尝试不会重置连续零产出次数', async () => {
  const h = createHarness({ config: { maxGoalFailures: 1 } })
  for (const turn of [TURN, TURN + 1]) {
    h.emit(turnStart(h.session.seq, turn))
    h.emit(stepStart(h.session.seq, turn))
    h.emit(event(h.session.seq, 'assistant/attempt', { turn, step: 1, stream: [
      { type: 'chunk', time: 0, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
      { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: [''] },
      { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: 'error', failure: { message: '失败' } } } },
    ] }))
    const empty = assistant(h.session.seq, turn, 1, '', 'stop')
    empty.data.message.content.push({ type: 'reasoning', text: '' })
    h.emit(empty)
    h.emit(stepEnd(h.session.seq, turn))
    await h.stopping(turn)
    if (turn === TURN) claim(h)
    await h.end('completed', turn)
    h.agent.status = 'running'
  }
  assert.equal(h.steered.length, 1)
  assert.equal(h.sent.length, 0)
})
