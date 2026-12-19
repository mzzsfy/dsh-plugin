import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'

const START = 1_000_000
const TURN = 1
const event = (seq, type, data) => ({ seq, time: seq, type, data })

function harness({ maxGoalFailures = 3 } = {}) {
  const events = []
  const sent = []
  const handlers = new Map()
  const resumed = []
  const goal = {
    id: 'g1',
    revision: 3,
    phase: 'blocked',
    blockedReason: { code: 'prompt-rejected', message: 'x' },
    roundsStarted: 1,
    maxGoalRounds: 9,
    objective: '把仓库里所有 TODO 清掉并给出验证报告',
  }
  const session = { id: 's1', header: {}, events, get seq() { return (events.at(-1)?.seq ?? -1) + 1 } }
  const agent = {
    id: 's1',
    session,
    inbox: { nextTurn: [] },
    status: 'idle',
    followup: (message) => sent.push(message),
  }
  const ctx = {
    agents: { get: () => agent, list: () => [agent] },
    on: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    get: (name) => {
      if (name === 'sessionQuery') {
        return { observeSession: async () => ({ header: session.header, events: [...events], [Symbol.dispose]() {} }) }
      }
      if (name === 'goals') {
        return {
          get: () => ({ ...goal }),
          resume: (_agent, ref) => resumed.push(ref),
          clear: () => {},
          create: () => undefined,
        }
      }
      return undefined
    },
    logger: { info() {}, warn() {} },
  }
  const engine = createEngine({
    ctx,
    config: resolveConfig({ maxGoalFailures, graceMs: 0, cooldownMs: 0 }),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
    createUserMessage: (input) => ({ id: `auto-${sent.length + 1}`, ...input }),
  })
  engine.attach()
  const emit = (item) => {
    events.push(item)
    return handlers.get('session/event')?.(session, item)
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
  // 空回合报错:网关在流式之前就拒了,既没有文本也没有流式响应
  const failedTurn = async (turn, reason = { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' } }) => {
    await emit(event(turn * 10, 'turn/start', { turn }))
    await emit(event(turn * 10 + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'keep-working:recovery' }, content: [] }))
    await emit(event(turn * 10 + 2, 'turn/end', { turn, reason }))
    await settle()
  }
  return { engine, emit, settle, failedTurn, sent, resumed, agent, goal, logs: [] }
}

test('目标连续零产出到顶:停手等人工,不再一轮接一轮', async () => {
  const h = harness({ maxGoalFailures: 3 })
  let turn = 1
  for (; turn <= 3; turn += 1) await h.failedTurn(turn)
  const before = h.sent.length
  for (; turn <= 8; turn += 1) await h.failedTurn(turn)
  assert.equal(h.sent.length, before, '零产出到顶后不得再投递目标轮')
})

test('失败回合有可见输出:maxGoalFailures 计数清零并连续补发两轮目标轮', async () => {
  const h = harness({ maxGoalFailures: 2 })
  await h.failedTurn(1)
  await h.failedTurn(2)
  const atLimit = h.resumed.length
  await h.failedTurn(3)
  assert.equal(h.resumed.length, atLimit, '连续两次零产出后已达到上限')
  await h.emit(event(40, 'turn/start', { turn: 4 }))
  await h.emit(event(41, 'user/message', { id: 'm-4', source: { kind: 'keep-working:recovery' }, content: [{ type: 'text', text: '做一半' }] }))
  await h.emit(event(42, 'assistant/message', {
    turn: 4,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '已生成有效输出' }] },
    stream: [],
  }))
  await h.emit(event(43, 'turn/end', { turn: 4, reason: { kind: 'error', error: { code: 'X', message: 'x' } } }))
  await h.settle()
  assert.equal(h.resumed.length, atLimit + 1, '输出回合结束即重新武装，但不额外投递')
  const afterOutput = h.resumed.length
  await h.failedTurn(5)
  assert.equal(h.resumed.length, afterOutput + 1, '有输出后首次零产出在额度内恢复')
  const afterFirstRecovery = h.resumed.length
  await h.failedTurn(6)
  assert.equal(h.resumed.length, afterFirstRecovery, '第二轮连续零产出达到上限后不再恢复')
  await h.failedTurn(7)
  assert.equal(h.resumed.length, afterFirstRecovery, '达到上限后持续停手')
})

test('目标有产出的回合清零失败计数:长任务不会被总量挡住', async () => {
  const h = harness({ maxGoalFailures: 2 })
  for (let turn = 1; turn <= 6; turn += 1) {
    if (turn % 3 === 0) {
      await h.emit(event(turn * 10, 'turn/start', { turn }))
      await h.emit(event(turn * 10 + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'keep-working:recovery' }, content: [] }))
      await h.emit(event(turn * 10 + 2, 'assistant/message', {
        turn,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '完成一批,继续' }] },
        stream: [],
      }))
      await h.emit(event(turn * 10 + 3, 'turn/end', { turn, reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'x' } } }))
      await h.settle()
      continue
    }
    await h.failedTurn(turn)
  }
  console.log('SENT', h.sent.map((m) => m.source.kind + ':' + (m.source.round ?? '-')))
  assert.ok(h.resumed.length >= 4, '穿插产出后仍然继续推进')
})
