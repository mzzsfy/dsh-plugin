import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { goalResumable, interruptedBoundary, rearmGoal } from '../src/goal.mjs'
import { coldResumeReason, goalViewOf, scanStoredSessions, tailVerdict } from '../src/scan.mjs'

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

test('目标状态:完成不恢复,暂停与其余状态都要恢复', () => {
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'complete' }, config), false)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'paused' }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'paused' }, resolveConfig({ resumePausedGoals: false })), false)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'active' }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked', blockedReason: { code: 'prompt-rejected' } }, config), true)
  // 非预检拒绝的阻塞是模型在本回合末行的结案声明,原样保留等人开口
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked', blockedReason: { code: 'needs-input' } }, config), false)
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

test('冷扫:目标已完成不恢复,已 pause 仍接回', () => {
  const completedGoal = [turnStart(1, TURN), goalChange(2, 'complete'), completed(3)]
  assert.equal(coldResumeReason(completedGoal, 'skip:已结案', goalViewOf(completedGoal), config), undefined)
  const pausedGoal = [turnStart(1, TURN), goalChange(2, 'paused'), completed(3)]
  assert.equal(coldResumeReason(pausedGoal, 'skip:已结案', goalViewOf(pausedGoal), config), 'resume:goal:handoff')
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

test('接回目标:只武装没人驱动的目标,模型声明过阻塞的留给人', () => {
  const resumed = []
  let view = { id: 'g1', revision: 2, phase: 'blocked', blockedReason: { code: 'needs-input' } }
  const ctx = {
    get: (name) => name === 'goals' ? {
      get: () => view,
      resume: (_agent, ref) => resumed.push(ref),
    } : undefined,
  }
  const agent = { id: 's1' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), false)
  view = { id: 'g1', revision: 2, phase: 'blocked', blockedReason: { code: 'prompt-rejected' } }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), true)
  view = { id: 'g1', revision: 2, phase: 'active', activation: 'disarmed' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), true)
  assert.deepEqual(resumed, [{ id: 'g1', revision: 2 }, { id: 'g1', revision: 2 }])
})

test('冷扫:有目标且尾巴被中断 → 先交给目标驱动,不补普通消息', async () => {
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
  assert.deepEqual(order, ['resume:s1:5'], '先武装目标,driver 自己排下一轮')
  assert.equal(h.sent.length, 0)
})

/** 带目标、尾巴是一轮结束的会话:窗口内只要没被人手动打断,目标都该接回。 */
const goalTails = {
  结案: [turnStart(1, TURN), goalChange(2, 'active'), completed(3, '做完一半')],
  有可见回答: [turnStart(1, TURN), goalChange(2, 'active'), completed(3, '正在处理,先说明进度')],
  无可见输出: [
    turnStart(1, TURN), goalChange(2, 'active'), event(3, 'assistant/message', {
      turn: TURN, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '还在想' }] }, stream: [],
    }),
    turnEnd(4, TURN, { kind: 'completed' }, ''),
  ],
  永久错误: [
    turnStart(1, TURN), goalChange(2, 'active'),
    turnEnd(3, TURN, { kind: 'error', error: { message: 'quota exhausted', code: 'QUOTA' } }),
  ],
}

/** 目标服务:一个可重新武装的 active 目标。 */
const activeGoal = {
  get: () => ({ id: 'g1', revision: 5, phase: 'active', activation: 'disarmed' }),
  resume: () => true,
}

for (const [label, events] of Object.entries(goalTails)) {
  test(`冷扫:目标会话窗口内(${label})仍要接回`, async () => {
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals: activeGoal })
    const config = resolveConfig({ classify: true })
    // 静默接近一小时:仍在启动扫描的同一时间窗口内
    const now = () => events.at(-1).time + config.freshMs - 60_000
    await scanStoredSessions({
      ctx: h.ctx, config, createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now, scanDirectory: () => undefined, teams: ['s1'],
    })
    assert.equal(h.sent.length, 0, `${label}:目标交给 driver,不补普通消息`)
  })
}

test('冷扫:目标会话静默超过一小时 → 不恢复', () => {
  const events = goalTails.结案
  const config = resolveConfig()
  const nowTime = events.at(-1).time + config.freshMs + 1
  const verdict = tailVerdict(events, nowTime, config)
  assert.equal(verdict, 'skip:超出时间窗口')
  // 超窗口优先:目标还静默着就不接
  assert.equal(coldResumeReason(events, verdict, goalViewOf(events), config), undefined)
  assert.equal(resolveConfig().freshMs, 60 * 60_000)
})

test('冷扫:目标会话被人手动打断 → 窗口内也不恢复', async () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals: activeGoal })
  const config = resolveConfig()
  await scanStoredSessions({
    ctx: h.ctx, config, createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => events.at(-1).time + 60_000, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.equal(h.sent.length, 0)
})

test('冷扫:窗口的边界是有没有动静,不是有没有目标', () => {
  const events = [turnStart(1, TURN), completed(3, '做完一半')]
  const inside = events.at(-1).time + 50 * 60_000
  assert.notEqual(tailVerdict(events, inside, config), 'skip:超出时间窗口', '一小时内动过就算新鲜')
  assert.equal(tailVerdict(events, inside + 15 * 60_000, config), 'skip:超出时间窗口')
})