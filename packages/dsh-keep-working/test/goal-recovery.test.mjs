import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { goalOwnsRecovery, goalResumable, interruptedBoundary, rearmGoal } from '../src/goal.mjs'
import { coldResumeReason, goalViewOf, resumeText, scanStoredSessions, tailVerdict } from '../src/scan.mjs'

const TURN = 7
const event = (seq, type, data) => ({ seq, time: seq, type, data })
const turnStart = (seq, turn) => event(seq, 'turn/start', { turn })
const turnEnd = (seq, turn, reason, tail) =>
  event(seq, 'turn/end', { turn, reason, ...(tail === undefined ? {} : { tail }) })
const goalChange = (seq, phase, extra = {}) =>
  event(seq, 'goal/change', { operation: 'create', goal: { id: 'g1', revision: 3, phase, ...extra } })
const completed = (seq, tail = '收尾说明') => turnEnd(seq, TURN, { kind: 'completed' }, tail)
const inboxSpliced = (seq, target, inserted, start = 0, removedCount = 0) =>
  event(seq, 'agent/inbox/spliced', { target, start, removedCount, inserted })
const queuedMessage = (seq, text = '排队消息') => ({
  id: `q-${seq}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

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
          sent.push({ id: resumeSessionId, message, via: 'followup' })
          onSend?.(resumeSessionId)
        },
        steer: (message) => {
          sent.push({ id: resumeSessionId, message, via: 'steer' })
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

test('尾巴终态:只有人点停止不算中断', () => {
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'completed' })), undefined)
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'user' } })), undefined)
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'parent' } })), 'parent')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted', reason: { kind: 'disposed' } })), 'disposed')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'aborted' })), 'aborted')
  assert.equal(interruptedBoundary(turnStart(1, TURN)), 'open-turn')
})

test('尾巴终态:报错、截断、宿主拒绝都算中断', () => {
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'error' })), 'error')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'max-tokens' })), 'max-tokens')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'blocked' })), 'blocked')
  assert.equal(interruptedBoundary(turnEnd(1, TURN, { kind: 'interrupted' })), 'interrupted')
})

test('目标状态:恢复只面向非 active 目标,active 一律不干预', () => {
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'complete' }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'paused' }, config), true)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'paused' }, resolveConfig({ resumePausedGoals: false })), false)
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'active' }, config), false, 'active 不归插件恢复')
  assert.equal(goalResumable({ id: 'g', revision: 1, phase: 'blocked', blockedReason: { code: 'needs-input' } }, config), true)
})

test('目标归属:所有 active 目标都归目标路径,插件不得插手', () => {
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'active', activation: 'armed' }), true)
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'active', activation: 'disarmed' }), true)
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'active' }), true, 'activation 缺失同样不干预')
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'paused' }), false)
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'blocked' }), false)
  assert.equal(goalOwnsRecovery({ id: 'g', revision: 1, phase: 'complete' }), false)
  assert.equal(goalOwnsRecovery(undefined), false)
})

test('冷扫:非 active 目标尾巴被中断 → 按中断原因恢复', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'blocked'), turnEnd(3, TURN, { kind: 'interrupted' })]
  assert.equal(coldResumeReason(events, 'resume:interrupted', goalViewOf(events), config), 'resume:goal:interrupted')
  const pausedEvents = [turnStart(1, TURN), goalChange(2, 'paused'), turnEnd(3, TURN, { kind: 'interrupted' })]
  assert.equal(coldResumeReason(pausedEvents, 'resume:interrupted', goalViewOf(pausedEvents), config), 'resume:goal:interrupted')
})

test('冷扫:目标 active 一律不恢复', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'interrupted' })]
  assert.equal(coldResumeReason(events, 'resume:interrupted', goalViewOf(events), config), undefined, 'active 不干预:宿主 driver 与人工负责')
})

test('冷扫:恢复对话后 paused 目标按配置重新武装', async () => {
  const resumed = []
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'paused' }),
    resume: (_agent, ref) => resumed.push(ref),
  }
  const events = [turnStart(1, TURN), goalChange(2, 'paused'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(resumed, [{ id: 'g1', revision: 5 }], '恢复对话后 paused 目标重新武装交回 driver')
  assert.equal(h.sent.length, 0)
})

test('冷扫:恢复对话后 complete 目标用 create 重建接回', async () => {
  const created = []
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'complete', objective: '继续', maxGoalRounds: 4 }),
    create: (_agent, value) => {
      created.push(value)
      return { id: 'g2', revision: 1, phase: 'active', activation: 'armed' }
    },
  }
  const events = [turnStart(1, TURN), goalChange(2, 'complete'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(created, [{ objective: '继续', maxGoalRounds: 4 }], '恢复对话后 complete 目标原子重建')
  assert.equal(h.sent.length, 0, '重建成功不补普通消息')
})

test('冷扫:恢复对话后 active 三态一律不 rearm 也不投递', async () => {
  for (const activation of ['armed', 'disarmed', undefined]) {
    const resumed = []
    const goals = {
      get: () => ({ id: 'g1', revision: 5, phase: 'active', ...(activation === undefined ? {} : { activation }) }),
      resume: () => { resumed.push('resume') },
      create: () => { resumed.push('create') },
    }
    const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'interrupted' })]
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
    await scanStoredSessions({
      ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
    })
    assert.deepEqual(resumed, [], `activation=${activation ?? '缺失'} 不 rearm`)
    assert.equal(h.sent.length, 0, `activation=${activation ?? '缺失'} 不投递`)
  }
})

test('冷扫:有目标、用户结束回合 → 不恢复', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'active'), turnEnd(3, TURN, { kind: 'aborted', reason: { kind: 'user' } })]
  assert.equal(coldResumeReason(events, 'skip:用户取消', goalViewOf(events), config), undefined)
})

test('冷扫:非 active 目标尾巴已结案但没人交接 → 交回目标驱动', () => {
  const events = [turnStart(1, TURN), goalChange(2, 'blocked'), turnEnd(3, TURN, { kind: 'completed' }, '做完了\nTASK_DONE')]
  assert.equal(coldResumeReason(events, 'skip:已结案', goalViewOf(events), config), 'resume:goal:handoff')
})

test('冷扫:目标已完成仍接回,已 pause 不接', () => {
  const completedGoal = [turnStart(1, TURN), goalChange(2, 'complete'), completed(3)]
  assert.equal(coldResumeReason(completedGoal, 'skip:已结案', goalViewOf(completedGoal), config), 'resume:goal:handoff')
  const pausedGoal = [turnStart(1, TURN), goalChange(2, 'paused'), completed(3)]
  assert.equal(coldResumeReason(pausedGoal, 'skip:已结案', goalViewOf(pausedGoal), resolveConfig({ resumePausedGoals: false })), undefined)
})

test('冷扫:目标已完成但正常收尾未结案仍接回', () => {
  const events = [
    turnStart(1, TURN), goalChange(2, 'complete'),
    event(3, 'assistant/message', { turn: TURN, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '进度说明' }] }, stream: [] }),
    completed(4),
  ]
  const verdict = tailVerdict(events, events.at(-1).time + 1_000, config)
  assert.equal(verdict, 'skip:有可见回答')
  assert.equal(coldResumeReason(events, verdict, goalViewOf(events), config), 'resume:goal:handoff')
})

test('冷扫:出现可见回答且非 active 目标仍在时仍接回', () => {
  const events = [
    turnStart(1, TURN), goalChange(2, 'blocked', { blockedReason: { code: 'needs-input', message: '等回复' } }),
    event(3, 'assistant/message', { turn: TURN, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '正在处理,先说明进度\nTASK_DONE' }] }, stream: [] }),
    completed(4),
  ]
  const verdict = tailVerdict(events, events.at(-1).time + 1_000, config)
  assert.equal(verdict, 'skip:已结案')
  assert.equal(coldResumeReason(events, verdict, goalViewOf(events), config), 'resume:goal:handoff')
})

test('冷扫:目标被阻塞但正常收尾未结案仍接回', () => {
  const events = [
    turnStart(1, TURN),
    goalChange(2, 'blocked', { blockedReason: { code: 'needs-input', message: '等回复' } }),
    event(3, 'assistant/message', { turn: TURN, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '等回复' }] }, stream: [] }),
    completed(4),
  ]
  const verdict = tailVerdict(events, events.at(-1).time + 1_000, config)
  assert.equal(verdict, 'skip:有可见回答')
  assert.equal(coldResumeReason(events, verdict, goalViewOf(events), config), 'resume:goal:handoff')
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

test('接回目标:complete 用 create 原子重建,失败时旧目标保留', () => {
  let cleared
  let created
  let view = { id: 'g1', revision: 2, phase: 'complete', objective: '继续', maxGoalRounds: 4 }
  const completeCtx = {
    get: (name) => name === 'goals' ? {
      get: () => view,
      create: (_agent, value) => { created = value; return { id: 'g1', revision: 3, phase: 'active' } },
    } : undefined,
  }
  const agent = { id: 's1' }
  assert.equal(rearmGoal(completeCtx, agent, resolveConfig({ resumeGoals: true })), true)
  assert.equal(cleared, undefined, '不再先 clear:失败时不能丢目标')
  assert.deepEqual(created, { objective: '继续', maxGoalRounds: 4 })

  // create 抛错(如 TOCTOU 竞态下当前目标已变):旧目标原样保留,返回 false 等下次重试
  let createCalls = 0
  const failingCtx = {
    get: (name) => name === 'goals' ? {
      get: () => view,
      create: () => { createCalls += 1; throw new Error('GOAL_ALREADY_EXISTS') },
    } : undefined,
  }
  assert.equal(rearmGoal(failingCtx, agent, resolveConfig({ resumeGoals: true })), false)
  assert.equal(createCalls, 1)
  assert.equal(view.phase, 'complete', '旧目标没有被 clear,状态原样保留')
})

/**
 * 宿主同契约夹具(install-a @deepseek-ai/dsh-goal 0.3.0-rc.4):
 * GoalService.create 的守卫(index.ts create 方法)只在当前目标存在且非 complete 时
 * 抛 GOAL_ALREADY_EXISTS,注释明写"A completed goal may be replaced";
 * 严格 fold(fold.ts create 分支)要求 revision 1、phase active、roundsStarted 0、
 * 旧目标 complete 或不存在、id 全新。两处共同证明 create-over-complete 是宿主合法路径。
 */
test('宿主契约:create 可替换 complete 目标,重建事件通过严格 fold', () => {
  const guardThrow = (current) => {
    if (current !== undefined && current.phase !== 'complete') {
      throw Object.assign(new Error(`goal "${current.id}" already exists`), { code: 'GOAL_ALREADY_EXISTS' })
    }
  }
  const foldAcceptsCreate = (prior, change) =>
    change.goal.revision === 1 && change.goal.phase === 'active' && change.roundsStarted === 0 &&
    (prior === undefined || prior.phase === 'complete') && prior?.id !== change.goal.id

  const current = { id: 'g1', revision: 9, phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }
  assert.equal(guardThrow(current), undefined, 'complete 当前目标不拒绝 create')
  assert.throws(() => guardThrow({ ...current, phase: 'active' }), /already exists/, '非 complete 才拒绝')
  const change = {
    operation: 'create',
    goal: { id: 'g2', revision: 1, phase: 'active', objective: current.objective, maxGoalRounds: current.maxGoalRounds },
    roundsStarted: 0,
  }
  assert.ok(foldAcceptsCreate(current, change), 'create-over-complete 事件通过宿主严格 fold')
})

test('接回目标:complete 在宿主 create 守卫下重建成功,竞态失败回落普通恢复', () => {
  let current = { id: 'g1', revision: 9, phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }
  let raced = false
  const ctx = {
    get: (name) => name === 'goals' ? {
      get: () => current,
      // 守卫与宿主一致:仅非 complete 的当前目标拒绝 create;get 与 create 之间可被打断(竞态)
      create: (_agent, request) => {
        if (raced || (current !== undefined && current.phase !== 'complete')) {
          throw Object.assign(new Error('already exists'), { code: 'GOAL_ALREADY_EXISTS' })
        }
        current = { id: 'g2', revision: 1, phase: 'active', objective: request.objective, maxGoalRounds: request.maxGoalRounds }
        return current
      },
    } : undefined,
  }
  const agent = { id: 's1' }
  const cfg = resolveConfig({ resumeGoals: true })
  assert.equal(rearmGoal(ctx, agent, cfg, current), true)
  assert.equal(current.id, 'g2', '宿主守卫下重建成功:新目标 active 且已武装')
  assert.equal(current.phase, 'active')

  // 竞态:get 读到 complete 后 create 提交前目标被人接走 → 守卫拒绝 → false,不算恢复成功
  raced = true
  current = { id: 'g1', revision: 9, phase: 'complete', objective: '长期任务', maxGoalRounds: 5 }
  assert.equal(rearmGoal(ctx, agent, cfg, current), false, '竞态拒绝不算恢复成功,由调用方按普通恢复补消息')
  assert.equal(current.phase, 'complete', '旧目标原样保留')
})

test('接回目标:blocked 与 paused 按配置重新武装,active 不干预', () => {
  const resumed = []
  let view = { id: 'g1', revision: 2, phase: 'blocked', blockedReason: { code: 'needs-input' } }
  const ctx = {
    get: (name) => name === 'goals' ? {
      get: () => view,
      resume: (_agent, ref) => resumed.push(ref),
    } : undefined,
  }
  const agent = { id: 's1' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), true)
  view = { id: 'g1', revision: 2, phase: 'paused' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), true)
  view = { id: 'g1', revision: 2, phase: 'active', activation: 'disarmed' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), false, 'disarmed 的 active 也不重新武装')
  view = { id: 'g1', revision: 2, phase: 'active', activation: 'armed' }
  assert.equal(rearmGoal(ctx, agent, resolveConfig({ resumeGoals: true })), false)
  assert.deepEqual(resumed, [{ id: 'g1', revision: 2 }, { id: 'g1', revision: 2 }], '只有 blocked 与 paused 被武装')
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
  assert.deepEqual(order, [], 'active 目标不干预:不武装也不补消息')
  assert.equal(h.sent.length, 0)
})

test('冷扫:blocked 目标重新武装交回 driver,不补普通消息', async () => {
  const resumed = []
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'blocked', blockedReason: { code: 'needs-input', message: '等回复' } }),
    resume: (_agent, ref) => resumed.push(ref),
  }
  const events = [turnStart(1, TURN), goalChange(2, 'blocked'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(resumed, [{ id: 'g1', revision: 5 }])
  assert.equal(h.sent.length, 0)
})

test('冷扫:complete 目标用 create 重建,失败回落普通恢复消息', async () => {
  const created = []
  let failCreate = true
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'complete', objective: '继续', maxGoalRounds: 4 }),
    create: (_agent, value) => {
      created.push(value)
      if (failCreate) throw new Error('GOAL_ALREADY_EXISTS')
      return { id: 'g2', revision: 1, phase: 'active' }
    },
  }
  const events = [turnStart(1, TURN), goalChange(2, 'complete'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(created, [{ objective: '继续', maxGoalRounds: 4 }], '先尝试 create 原子重建')
  assert.equal(h.sent.length, 1, '重建失败回落普通恢复消息,不丢恢复也不丢目标')
  assert.match(h.sent[0].message.content[0].text, /\[keepWork\]/, '回落消息带来源前缀')
})

test('冷扫:complete 重建失败回落的文案按尾态语义,不落重启文案', async () => {
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'complete', objective: '继续', maxGoalRounds: 4 }),
    create: () => { throw new Error('GOAL_ALREADY_EXISTS') },
  }
  const events = [turnStart(1, TURN), goalChange(2, 'complete'), turnEnd(3, TURN, { kind: 'interrupted' })]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].message.content[0].text, /上一步结果未知/, '中断尾态回落中断文案,不是重启文案')
  assert.doesNotMatch(h.sent[0].message.content[0].text, /dsh已重启/)
})

test('冷扫:handoff 回落普通文案取结案提醒文案', () => {
  assert.match(resumeText(config, 'resume:goal:handoff'), /TASK_DONE/, '正常收尾没人交接回落结案提醒文案')
  assert.doesNotMatch(resumeText(config, 'resume:goal:handoff'), /dsh已重启/)
})

/** 带目标、尾巴是一轮结束的会话:窗口内按目标相位决定是否接回。 */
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

/** 目标服务:blocked 目标可重新武装。 */
const blockedGoal = {
  get: () => ({ id: 'g1', revision: 5, phase: 'blocked', blockedReason: { code: 'needs-input', message: '等回复' } }),
  resume: () => true,
}

for (const [label, events] of Object.entries(goalTails)) {
  test(`冷扫:目标会话窗口内(${label})按相位决定`, async () => {
    let resumed = 0
    const goals = { ...blockedGoal, resume: () => { resumed += 1; return true } }
    const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
    const config = resolveConfig()
    // 静默接近一小时:仍在启动扫描的同一时间窗口内
    const now = () => events.at(-1).time + config.freshMs - 60_000
    await scanStoredSessions({
      ctx: h.ctx, config, createUserMessage: (options) => ({ id: 'auto-1', ...options }),
      now, scanDirectory: () => undefined, teams: ['s1'],
    })
    assert.equal(resumed, 1, `${label}:blocked 目标必须重新武装`)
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
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals: blockedGoal })
  const config = resolveConfig()
  await scanStoredSessions({
    ctx: h.ctx, config, createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => events.at(-1).time + 60_000, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.equal(h.sent.length, 0)
})

test('冷扫:队列真人输入优先,消费后 non-active 目标仍接回', async () => {
  const resumed = []
  const goals = {
    get: () => ({ id: 'g1', revision: 5, phase: 'blocked', blockedReason: { code: 'prompt-rejected', message: 'x' } }),
    resume: (_agent, ref) => resumed.push(ref),
  }
  const events = [
    turnStart(1, TURN),
    goalChange(2, 'blocked'),
    turnEnd(3, TURN, { kind: 'interrupted' }),
    inboxSpliced(4, 'next-turn', [queuedMessage(4, '真人的排队指令')]),
  ]
  const h = stubHost({ records: [{ header: { id: 's1' }, events }], goals })
  await scanStoredSessions({
    ctx: h.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-1', ...options }),
    now: () => 100, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(resumed, [], '队列优先:冷扫不越过真人排队输入做目标接回')
  assert.equal(h.sent.length, 1, '改为补空唤醒带起队列')
  assert.equal(h.sent[0].via, 'steer', '唤醒必须插队')
  assert.match(h.sent[0].message.content[0].text, /\[keepWork\] 唤醒/, '唤醒不携带指令')

  // 下一代:上一代唤醒已被宿主消费,尾态仍是宿主级取消,此刻才按相位接回。
  resumed.length = 0
  const consumedEvents = [
    turnStart(1, TURN),
    goalChange(2, 'blocked'),
    turnEnd(3, TURN, { kind: 'interrupted' }),
    inboxSpliced(4, 'next-turn', [queuedMessage(4, '真人的排队指令')], 0, 1),
    inboxSpliced(5, 'next-turn', [], 0, 1),
    turnStart(6, TURN + 1),
    event(7, 'user/message', { id: 'q-4', source: { kind: 'user' }, content: [{ type: 'text', text: '真人的排队指令' }] }),
    event(8, 'assistant/message', {
      turn: TURN + 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '按队列指令做完' }] },
      stream: [],
    }),
    turnEnd(9, TURN + 1, { kind: 'completed' }),
  ]
  const h2 = stubHost({ records: [{ header: { id: 's1' }, events: consumedEvents }], goals })
  await scanStoredSessions({
    ctx: h2.ctx, config: resolveConfig({ resumeGoals: true }), createUserMessage: (options) => ({ id: 'auto-2', ...options }),
    now: () => 200, scanDirectory: () => undefined, teams: ['s1'],
  })
  assert.deepEqual(resumed, [{ id: 'g1', revision: 5 }], '队列消费后按相位接回 driver')
  assert.equal(h2.sent.length, 0)
})

test('冷扫:窗口的边界是有没有动静,不是有没有目标', () => {
  const events = [turnStart(1, TURN), completed(3, '做完一半')]
  const inside = events.at(-1).time + 50 * 60_000
  assert.notEqual(tailVerdict(events, inside, config), 'skip:超出时间窗口', '一小时内动过就算新鲜')
  assert.equal(tailVerdict(events, inside + 15 * 60_000, config), 'skip:超出时间窗口')
})
