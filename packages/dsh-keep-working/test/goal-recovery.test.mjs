import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { goalResumable, interruptedBoundary, rearmGoal } from '../src/goal.mjs'
import { coldResumeReason, goalViewOf, scanStoredSessions } from '../src/scan.mjs'

const TURN = 7
const event = (seq, type, data) => ({ seq, time: seq, type, data })
const turnStart = (seq, turn) => event(seq, 'turn/start', { turn })
const turnEnd = (seq, turn, reason, tail) =>
  event(seq, 'turn/end', { turn, reason, ...(tail === undefined ? {} : { tail }) })
const goalChange = (seq, phase, extra = {}) =>
  event(seq, 'goal/change', { operation: 'create', goal: { id: 'g1', revision: 3, phase, ...extra } })
const completed = (seq, tail = '收尾说明') => turnEnd(seq, TURN, { kind: 'completed' }, tail)

const config = resolveConfig()

/** 最小宿主:持久层查询 + 目标服务 + 可物化的空闲 agent。 */
function stubHost({ records, goals, onSend }) {
  const sent = []
  const agents = new Map()
  const find = (id) => records.find((item) => item.header.id === id)
  const agentsService = {
    get: (id) => agents.get(id),
    resume: async ({ resumeSessionId }) => {
      const agent = {
        id: resumeSessionId,
        session: { seq: find(resumeSessionId).events.at(-1).seq + 1 },
        inbox: { nextTurn: [] },
        status: 'idle',
        followup: (message) => {
          sent.push({ id: resumeSessionId, message })
          onSend?.(resumeSessionId)
        },
      }
      agents.set(resumeSessionId, agent)
      return { agent }
    },
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return {
        listSessions: async () => records,
        observeSession: async (id) => {
          const record = find(id)
          return { header: record.header, events: record.events, cursor: record.events.at(-1)?.seq, [Symbol.dispose]() {} }
        },
      }
      if (name === 'sessionPersistence') return { stat: async (id) => ({ header: find(id)?.header }) }
      if (name === 'goals') return goals
      if (name === 'agents') return agentsService
      if (name === 'workspaceRegistry') return { archivedSessionIds: new Set() }
      return undefined
    },
    agents: agentsService,
    workspaceRegistry: { archivedSessionIds: new Set() },
    logger: { info() {}, warn() {} },
  }
  return { ctx, sent, agents }
}

test('尾巴终态:人点停止、父 agent 释放都不算中断', () => {
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'completed' })), undefined)
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'user' } })), undefined)
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'parent' } })), undefined)
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'disposed' } })), 'disposed')
  assert.equal(interruptedBoundary(turnStart(1, TURN)), 'open-turn')
})

test('尾巴终态:报错、截断、宿主拒绝都算中断', () => {
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'error' })), 'error')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'max-tokens' })), 'max-tokens')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'blocked' })), 'blocked')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'interrupted' })), 'interrupted')
})

test('目标状态:完成与暂停不恢复,其余都要恢复', () => {
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'complete' }, config), false)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'paused' }, config), false)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'active' }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked', blockedReason: { code: 'prompt-rejected' } }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked', blockedReason: { code: 'needs-input' } }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked' }, config, '做不下去\nTASK_BLOCKED: 缺凭据'), false)
})

test('冷扫:有目标且尾巴被中断 → 按中断原因恢复', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'interrupted' })]
  assert.equal(coldResumeReason(events, 'resume:interrupted', goalViewOf(events), config), 'resume:goal:interrupted')
})

test('冷扫:有目标、用户结束回合 → 不恢复', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } })]
  assert.equal(coldResumeReason(events, 'skip:用户取消', goalViewOf(events), config), undefined)
})

test('冷扫:有目标、尾巴已结案但没人交接 → 交回目标驱动', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'completed' }, '做完了\nTASK_DONE')]
  assert.equal(coldResumeReason(events, 'skip:已结案', goalViewOf(events), config), 'resume:goal:handoff')
})

test('冷扫:目标已完成或已 pause → 不恢复', () => {
  for (const phase of ['complete', 'paused']) {
    const events = [turnStart(1, TURN), goalChange(2, phase), completed(3)]
    assert.equal(coldResumeReason(events, 'skip:已结案', goalViewOf(events), config), undefined, phase)
  }
})

test('冷扫:没有目标的会话仍按尾态口径', () => {
  const events = [turnStart(1, TURN), completed(3)]
  assert.equal(coldResumeReason(events, 'resume:interrupted', undefined, config), 'resume:interrupted')
  assert.equal(coldResumeReason(events, 'skip:已结案', undefined, config), undefined)
})

test('目标视图:clear 之后不带目标', () => {
  const events = [
    goalChange(1, 'active'),
    event(2, 'goal/change', { operation: 'clear', cleared: { id: 'g1', revision: 4 } }),
  ]
  assert.equal(goalViewOf(events), undefined)
  assert.equal(goalViewOf([goalChange(1, 'active')]).phase, 'active')
})

test('接回目标:未声明受阻的 blocked 目标可以重新武装,声明过的保持 blocked', () => {
  const resumed = []
  const ctx = {
    get: (name) => name === 'goals' ? {
      get: () => ({ id: 'g1', revision: 2, phase: 'blocked', blockedReason: { code: 'needs-input' } }),
      resume: (_agent, ref) => resumed.push(ref),
    } : undefined,
  }
  const agent = { id: 's1' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true }), undefined, '继续推进'), true)
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true }), undefined, '做不下去\nTASK_BLOCKED: 缺凭据'), false)
  assert.deepEqual(resumed, [{ id: 'g1', revision: 2 }])
})

test('冷扫:有目标且尾巴被中断 → 先补消息,再交回 driver', async () => {
  const order = []
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'active', activation: 'disarmed' }),
    resume: (agent, ref) => order.push(`resume:${agent.id}:${ref.revision}`),
  }
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals, onSend: (id) => order.push(`send:${id}`) })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(order, ['send:s1', 'resume:s1:5'], '消息先落队列,再武装目标')
  assert.equal(h.sent.length, 1)
})