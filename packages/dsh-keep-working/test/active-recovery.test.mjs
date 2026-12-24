import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const previousHome = process.env.DSH_HOME
const isolatedHome = mkdtempSync(join(tmpdir(), 'keep-working-active-recovery-'))
process.env.DSH_HOME = isolatedHome

after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(isolatedHome, { recursive: true, force: true })
})

import { resolveConfig } from '../src/config.mjs'
import { createEngine } from '../src/engine.mjs'
import { recoveryJournal } from '../src/recovery-journal.mjs'
import { scanStoredSessions } from '../src/scan.mjs'

const id = 'active-recovery'
const now = Date.now
const header = { id }
const goal = { id: 'g1', revision: 1, phase: 'active', activation: 'armed', objective: '恢复任务' }
const events = [
  { seq: 0, time: now(), type: 'turn/start', data: { turn: 1 } },
  { seq: 1, time: now(), type: 'goal/change', data: { operation: 'create', goal } },
  { seq: 2, time: now(), type: 'assistant/message', data: { turn: 1, step: 1, message: {
    role: 'assistant', content: [{ type: 'text', text: '处理中\nTASK_DONE' }],
  } } },
  { seq: 3, time: now(), type: 'turn/end', data: {
    turn: 1, reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Invalid prompt' } },
  } },
]

const config = resolveConfig({ pauseWhenOffline: false })
const journal = recoveryJournal(process.env.DSH_HOME)

function scanHost(agent, goals, history) {
  const listSessions = async () => [{ header }]
  const observeSession = async () => ({
    header, events: structuredClone(history), cursor: history.length - 1, [Symbol.dispose]() {},
  })
  const agents = { get: () => agent }
  const services = { agents, sessionQuery: { listSessions, observeSession }, workspaceRegistry: { archivedSessionIds: [] }, goals }
  return {
    agents,
    get: (key) => services[key],
    on: () => () => {},
    logger: { info() {}, warn() {} },
  }
}

test('active 目标错误后扫描接管重判只提交一次恢复且开启 turn 2', async () => {
  let attempts = 0
  let goalChanges = 0
  let engine
  const sent = []
  const jobs = new Set()
  const createUserMessage = (options) => ({ id: `recovery-${attempts}`, ...options })
  const agent = {
    id, session: { id, header, get seq() { return events.length } }, status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) {
      if (++attempts === 1) throw new Error('transient followup failure')
      assert.equal(agent.status, 'idle')
      sent.push(message.source.kind)
      agent.status = 'running'
      const start = { type: 'turn/start', seq: events.length, data: { turn: 2 }, time: now() }
      events.push(start)
      engine.onSessionEvent(agent.session, start)
    },
    steer() { assert.fail('必须走 followup,不得 steer') },
  }
  const goals = {
    get: () => structuredClone(goal),
    resume() { goalChanges += 1; throw new Error('active 不得重新武装') },
    create() { goalChanges += 1; throw new Error('active 不得重建') },
    edit() { goalChanges += 1; throw new Error('active 不得变更') },
    clear() { goalChanges += 1; throw new Error('active 不得清理') },
  }
  const ctx = scanHost(agent, goals, events)
  engine = createEngine({
    ctx, config, createUserMessage, now, journal,
    timers: { setTimeout(fn) { jobs.add(fn); return fn }, clearTimeout(fn) { jobs.delete(fn) } },
  })
  try {
    engine.attach()
    // Given: 根会话 active goal 的 TASK_DONE 后 Invalid prompt 报错; When: 冷扫首次 followup 抛异常
    await scanStoredSessions({
      ctx, config, createUserMessage, now, scanDirectory: () => undefined,
      isRealtimeRecovering: engine.ownsRecovery, recoverFromScan: engine.recoverFromScan,
    })
    assert.equal(attempts, 1, '冷扫首次提交抛出瞬时异常')
    // Then: 等引擎接管重判, 只成功提交一次恢复并开启 turn 2
    for (let i = 0; i < 4 && jobs.size > 0; i += 1) {
      const [fn] = jobs
      jobs.delete(fn)
      await fn()
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(attempts, 2, '引擎第二次提交由空闲 agent 接受')
    assert.deepEqual(sent, ['keep-working:resume'])
    assert.equal(goalChanges, 0, '目标变更次数为零')
    assert.equal(events.filter((event) => event.type === 'goal/change').length, 1)
    assert.equal(events.find((event) => event.type === 'goal/change').data.goal.phase, 'active')
    assert.equal(events.findLast((event) => event.type === 'turn/start').data.turn, 2)
    assert.equal(jobs.size, 0)
    assert.deepEqual(journal.list(), [])
    assert.equal(engine.ownsRecovery(id), false)
  } finally {
    engine.dispose()
  }
})

function recoveryHost(phase, maxGoalFailures, history = [], journal) {
  const sent = []
  const writes = []
  const jobs = new Set()
  let clock = now()
  const session = { id, header, get seq() { return history.length } }
  const agent = {
    id, session, status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message) => sent.push(['followup', message.source.kind]),
    steer: (message) => sent.push(['steer', message.source.kind, message.content[0].text]),
  }
  const goals = { get: () => ({ ...goal, phase }) }
  for (const action of ['resume', 'create', 'edit', 'clear']) {
    goals[action] = (_agent, ref) => { writes.push([action, ref]) }
  }
  const options = {
    ctx: scanHost(agent, goals, history),
    config: resolveConfig({ maxGoalFailures, graceMs: 0, cooldownMs: 0, pauseWhenOffline: false }),
    now: () => clock,
    createUserMessage: (input) => ({ id: `auto-${sent.length}`, ...input }),
  }
  const engine = createEngine({ ...options, journal, timers: {
    setTimeout(fn) { jobs.add(fn); return fn }, clearTimeout(fn) { jobs.delete(fn) },
  } })
  engine.attach()
  const emit = (type, data) => {
    const event = { seq: history.length, time: clock, type, data }
    history.push(event)
    return engine.onSessionEvent(session, event)
  }
  const flush = async () => {
    for (const fn of [...jobs]) if (jobs.delete(fn)) await fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(jobs.size, 0)
  }
  const scan = async (takeover, expected) => {
    const pendingTakeovers = takeover ? new Map([[id, { sessionId: id, agent, at: clock }]]) : undefined
    const result = await scanStoredSessions({
      ...options, pendingTakeovers, scanDirectory: () => undefined,
      isRealtimeRecovering: engine.ownsRecovery, recoverFromScan: engine.recoverFromScan,
    })
    await flush()
    assert.equal(result.listed, 1, '候选非空且归档集合已就绪')
    if (takeover) assert.equal(pendingTakeovers.size, 0)
    assert.equal(result.resumed, expected)
  }
  return { engine, sent, writes, emit, flush, scan, advance: () => { clock += 5 * 60_000 } }
}

for (const [phase, limit, queued] of [
  ['active', 1, false], ['active', 3, true], ['paused', 1, true], ['paused', 3, false],
]) {
  for (const takeover of [false, true]) {
    test(`${takeover ? 'pendingTakeovers' : '冷扫'} 不绕过队列与零产出闸门：${phase}，上限 ${limit}，${queued ? '原 ID 退回' : '无队列'}`, async (t) => {
      const h = recoveryHost(phase, limit)
      t.after(() => h.engine.dispose())
      const input = { id: 'A', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续处理' }] }
      const splice = (removedCount, ...inserted) => h.emit('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount, inserted })
      const fail = async (turn, produced = false) => {
        await h.emit('turn/start', { turn })
        if (queued) await splice(1)
        else await h.emit('user/message', input)
        if (produced) await h.emit('assistant/message', {
          turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已处理一批' }] }, stream: [],
        })
        if (queued) await splice(0, input)
        await h.emit('turn/end', { turn, reason: { kind: 'error', error: { code: 'SERVER', message: 'unavailable' } } })
        await h.flush()
      }
      const check = (count) => {
        const delivery = ['followup', 'keep-working:resume']
        assert.deepEqual(h.sent, Array(count).fill(delivery))
        assert.deepEqual(h.writes, phase === 'paused' ? Array(count).fill(['resume', { id: 'g1', revision: 1 }]) : [])
      }
      if (queued) await splice(0, input)
      for (let turn = 1; turn <= limit; turn++) await fail(turn)
      check(queued ? 0 : limit - 1)
      await h.scan(takeover, 0)
      h.advance()
      await fail(limit + 1)
      await h.scan(takeover, 0)
      check(queued ? 0 : limit - 1)
      if (queued) {
        await splice(0, { ...input, id: 'B' })
        await h.scan(takeover, 0)
      } else {
        await fail(limit + 2, true)
      }
      check(queued ? 0 : limit)
    })
  }
}

for (const state of ['V 仍排队', 'V 已撤回', 'V 已消费', 'O 已撤回且 A 仍排队']) {
  for (const takeover of [false, true]) {
    test(`${takeover ? '接管' : '冷扫'}：${state}，回执清账后同一错误边界不重投`, async (t) => {
      const history = []
      const append = (type, data) => history.push({ seq: history.length, time: now(), type, data })
      const failure = { kind: 'error', error: { code: 'SERVER', message: 'unavailable' } }
      const message = (id, kind = 'keep-working:resume') => ({
        id, role: 'user', source: { kind }, content: [{ type: 'text', text: kind === 'user' ? `处理 ${id}` : '[keepWork] 继续' }],
      })
      const splice = (target, removedCount, ...inserted) => append('agent/inbox/spliced', { target, start: 0, removedCount, inserted })
      append('turn/start', { turn: 1 })
      append('turn/end', { turn: 1, reason: failure })
      if (state === 'O 已撤回且 A 仍排队') {
        splice('next-turn', 0, message('O'), message('A', 'user'))
        splice('next-turn', 1)
      } else {
        splice('next-turn', 0, message('O'))
        splice('next-step', 0, message('V'))
        if (state !== 'V 仍排队') splice('next-step', 1)
        if (state === 'V 已消费') append('user/message', message('V'))
      }
      journal.put({ id, seq: 1, turn: 1, dueAt: now(), messageId: 'O', verifyMessageId: 'V' })
      const h = recoveryHost('paused', 3, history, journal)
      t.after(() => { h.engine.dispose(); journal.remove(id) })
      await h.flush()
      assert.deepEqual(journal.list(), [], '先完成真实回执对账')
      await h.scan(takeover, 0)
      assert.deepEqual(h.sent, [])
      assert.deepEqual(h.writes, [])

      // 即使新真人加入也不代发；宿主逐条领取后才允许恢复新回合。
      await h.emit('agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [message('B', 'user')] })
      await h.scan(takeover, 0)
      assert.deepEqual(h.sent, [])
      append('turn/start', { turn: 2 })
      if (state === 'V 仍排队') splice('next-step', 1)
      splice('next-turn', 1)
      append('step/start', { turn: 2, step: 1 })
      if (state === 'V 仍排队') append('user/message', message('V'))
      append('user/message', state === 'O 已撤回且 A 仍排队' ? message('A', 'user') : message('O'))
      append('turn/end', { turn: 2, reason: failure })
      await h.scan(takeover, 0)
      append('turn/start', { turn: 3 })
      splice('next-turn', 1)
      append('step/start', { turn: 3, step: 1 })
      append('user/message', message('B', 'user'))
      append('turn/end', { turn: 3, reason: failure })
      await h.scan(takeover, 1)
      assert.deepEqual(h.sent, [['followup', 'keep-working:resume']])
      assert.deepEqual(h.writes, [['resume', { id: 'g1', revision: 1 }]])
    })
  }
}
