import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'
import { hasPendingInput, RESUME_SOURCE } from '../src/inbox.mjs'

const event = (seq, type, data) => ({ seq, time: seq, type, data })
const message = (id, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text: id }] })
const splice = (seq, target, inserted, removedCount = 0) => event(seq, 'agent/inbox/spliced', {
  target, start: 0, removedCount, inserted,
})
const failure = (seq, turn) => event(seq, 'turn/end', { turn, reason: { kind: 'error', error: { code: 'SERVER' } } })

for (const target of ['next-turn', 'next-step']) {
  test(`${target} 重放插入、编辑、领取，不按消息来源过滤`, () => {
    const events = [splice(0, target, [message('a'), message('b', 'new-producer')])]
    events.push(splice(1, target, [message('c', 'runtime-context')], 1))
    events.push(splice(2, target, [], 1))
    assert.equal(hasPendingInput(events), true)
    events.push(splice(3, target, [], 1))
    assert.equal(hasPendingInput(events), false)
  })

  test(`${target} 在错误后入队又撤回：旧边界作废，下一轮不受影响`, () => {
    const events = [failure(0, 1), splice(1, target, [message('a')]), splice(2, target, [], 1)]
    assert.equal(hasPendingInput(events), true)
    events.push(event(3, 'turn/start', { turn: 2 }), failure(4, 2))
    assert.equal(hasPendingInput(events), false)
  })

  test(`${target} 收尾时已排队，之后只撤回也不恢复旧边界`, () => {
    const events = [splice(0, target, [message('a')]), failure(1, 1), splice(2, target, [], 1)]
    assert.equal(hasPendingInput(events), true)
  })
}

test('两条队列分别领取：步骤队列清空不代表回合队列也空', () => {
  const events = [splice(0, 'next-turn', [message('a')]), splice(1, 'next-step', [message('s')]),
    splice(2, 'next-step', [], 1), failure(3, 1)]
  assert.equal(hasPendingInput(events), true)
  events.push(event(4, 'turn/start', { turn: 2 }), splice(5, 'next-turn', [], 1))
  assert.equal(hasPendingInput(events), false)
})

test('无回合边界或已有输入时，扫描不能由引擎绕道提交', () => {
  const engine = createEngine({ ctx: {}, config: resolveConfig({}) })
  for (const events of [[], [splice(0, 'next-turn', [message('a')])], [failure(0, 1), splice(1, 'next-step', [message('a')])]]) {
    assert.equal(engine.recoverFromScan('s1', events, 'auto', () => assert.fail('不得投递')), false)
    assert.equal(engine.ownsRecovery('s1'), false)
  }
  engine.dispose()
})

test('A、B 排队遇错：不产生额外回合；B 被领取后新失败才产生一次独立恢复', async () => {
  const events = []
  const jobs = new Set()
  const inputs = []
  const session = { id: 's1', header: {}, get seq() { return events.length } }
  const inbox = { nextTurn: [], nextStep: [] }
  const emit = (item) => {
    events.push(item)
    return engine.onSessionEvent(session, item)
  }
  const enqueue = (item) => {
    const change = splice(events.length, 'next-turn', [item])
    change.data.start = inbox.nextTurn.length
    inbox.nextTurn.push(item)
    emit(change)
  }
  const agent = { id: session.id, session, inbox, status: 'idle', followup: enqueue }
  const query = { observeSession: async () => ({ events: [...events], header: session.header }) }
  const services = { sessionQuery: query, workspaceRegistry: { archivedSessionIds: [] } }
  const ctx = { agents: { get: () => agent }, get: (name) => services[name], logger: { info() {}, warn() {} } }
  const engine = createEngine({
    ctx, config: resolveConfig({ pauseWhenOffline: false }),
    timers: { setTimeout(fn) { jobs.add(fn); return fn }, clearTimeout(fn) { jobs.delete(fn) } },
    createUserMessage: (options) => ({ id: 'auto', ...options }),
  })
  const processNext = async (turn) => {
    emit(event(events.length, 'turn/start', { turn }))
    const claimed = inbox.nextTurn.shift()
    inputs.push(claimed.id)
    emit(splice(events.length, 'next-turn', [], 1))
    emit(event(events.length, 'user/message', claimed))
    await emit(failure(events.length, turn))
  }
  emit(event(0, 'turn/start', { turn: 1 }))
  enqueue(message('A'))
  enqueue(message('B'))
  await emit(failure(events.length, 1))
  assert.equal(jobs.size, 0)
  await processNext(2)
  assert.equal(jobs.size, 0)
  assert.deepEqual(inbox.nextTurn.map(({ id }) => id), ['B'])
  await processNext(3)
  assert.deepEqual(inputs, ['A', 'B'])
  assert.equal(jobs.size, 1)
  for (const job of [...jobs]) { jobs.delete(job); job() }
  assert.deepEqual(inbox.nextTurn.map(({ source }) => source), [{ kind: RESUME_SOURCE }])
  assert.equal(jobs.size, 0)
  assert.equal(engine.ownsRecovery('s1'), false)
  engine.dispose()
})
