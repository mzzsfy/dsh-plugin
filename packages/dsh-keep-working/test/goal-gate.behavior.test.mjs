import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'

const event = (seq, type, data) => ({ seq, time: seq, type, data })

function harness(maxGoalFailures) {
  const events = []
  const sent = []
  const handlers = new Map()
  const writes = []
  const pending = new Set()
  const goal = {
    id: 'g1', revision: 3, phase: 'blocked',
    blockedReason: { code: 'prompt-rejected', message: 'x' },
    roundsStarted: 1, maxGoalRounds: 9, objective: '整理待办并给出验证报告',
  }
  const session = { id: 's1', header: {}, events, get seq() { return (events.at(-1)?.seq ?? -1) + 1 } }
  const agent = {
    id: 's1', session, inbox: { nextTurn: [], nextStep: [] }, status: 'idle',
    followup: (message) => sent.push(message),
  }
  const services = {
    workspaceRegistry: { archivedSessionIds: [] },
    sessionQuery: { observeSession: async () => ({ header: session.header, events: [...events], [Symbol.dispose]() {} }) },
    goals: {
      get: () => ({ ...goal }),
      ...Object.fromEntries(['resume', 'clear', 'create', 'update'].map((action) => [action, () => writes.push(action)])),
    },
  }
  const ctx = {
    agents: { get: () => agent, list: () => [agent] },
    on: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    get: (name) => services[name],
    logger: { info() {}, warn() {} },
  }
  const engine = createEngine({
    ctx,
    config: resolveConfig({ maxGoalFailures, graceMs: 0, cooldownMs: 0 }),
    timers: {
      setTimeout(fn) { pending.add(fn); return fn },
      clearTimeout(fn) { pending.delete(fn) },
    },
    createUserMessage: (input) => ({ id: `auto-${sent.length + 1}`, ...input }),
  })
  engine.attach()
  const emit = (item) => {
    events.push(item)
    return handlers.get('session/event')(session, item)
  }
  const failedTurn = async (turn, produced) => {
    const seq = turn * 10
    await emit(event(seq, 'turn/start', { turn }))
    await emit(event(seq + 1, 'user/message', { id: `m-${turn}`, source: { kind: 'keep-working:resume' }, content: [] }))
    if (produced) {
      await emit(event(seq + 2, 'assistant/message', {
        turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已完成一批' }] }, stream: [],
      }))
    }
    const reason = { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' } }
    await emit(event(seq + 3, 'turn/end', { turn, reason }))
    for (const fn of [...pending]) if (pending.delete(fn)) fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(pending.size, 0, '不得留下目标重试或投递重试')
  }
  return { failedTurn, sent, writes }
}

for (const [label, limit, producedTurns, expectedCounts] of [
  ['连续零产出达到上限后持续停手', 3, [], [1, 2, 2, 2, 2, 2, 2, 2]],
  ['可见输出恢复额度，之后连续零产出再次停手', 2, [4], [1, 1, 1, 2, 3, 3, 3]],
  ['长任务穿插产出不受失败总量限制', 2, [3, 6], [1, 1, 2, 3, 3, 4]],
]) {
  test(`blocked 目标零写入：${label}`, async () => {
    const h = harness(limit)
    for (const [index, expected] of expectedCounts.entries()) {
      const turn = index + 1
      await h.failedTurn(turn, producedTurns.includes(turn))
      assert.equal(h.sent.length, expected, `第 ${turn} 回合结束后累计投递次数`)
      assert.deepEqual(h.writes, [])
    }
    for (const message of h.sent) assert.deepEqual(message.source, { kind: 'keep-working:resume' })
  })
}
