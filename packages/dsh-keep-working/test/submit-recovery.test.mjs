import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.mjs'
import { QUEUED_RESUME_TEXT, RESUME_SOURCE, submitRecovery } from '../src/inbox.mjs'

/** 目标服务:记录每次访问;可注入读取或恢复失败。 */
function goalService({ view = undefined, readError = undefined, resumeError = undefined } = {}) {
  const calls = { get: [], resume: [], create: [], edit: [], clear: [] }
  return {
    calls,
    get(agent) {
      calls.get.push(agent)
      if (readError !== undefined) throw readError
      return view
    },
    resume(agent, ref) {
      calls.resume.push({ agent, ref })
      if (resumeError !== undefined) throw resumeError
    },
    create(...args) { calls.create.push(args) },
    edit(...args) { calls.edit.push(args) },
    clear(...args) { calls.clear.push(args) },
  }
}

function submittedHost({ goals = goalService(), sendError = undefined, onSend = () => {} } = {}) {
  const sent = []
  const warnings = []
  const events = []
  const agent = {
    id: 's1',
    status: 'idle',
    inbox: {
      nextTurn: [{ id: 'person-1', content: [{ type: 'text', text: '真人留在队列的指令' }], source: { kind: 'user' } }],
      nextStep: [{ id: 'old-wake', source: { kind: 'keep-working:wake' } }],
    },
    followup: (message) => {
      events.push('followup')
      sent.push({ via: 'followup', message })
      onSend(agent, goals, events)
      if (sendError !== undefined) throw sendError
    },
    steer: (message) => {
      events.push('steer')
      sent.push({ via: 'steer', message })
      onSend(agent, goals, events)
      if (sendError !== undefined) throw sendError
    },
  }
  const ctx = {
    get: (name) => name === 'goals' ? goals : undefined,
    logger: {
      info() {},
      warn: (message) => { warnings.push(message) },
    },
  }
  return { ctx, agent, goals, sent, warnings, events }
}

const config = (overrides = {}) => resolveConfig({ resumeGoals: true, resumePausedGoals: true, ...overrides })
const message = { id: 'recover-1', content: [{ type: 'text', text: QUEUED_RESUME_TEXT }], source: { kind: RESUME_SOURCE } }
const paused = (extra = {}) => ({ id: 'g1', revision: 3, phase: 'paused', activation: 'disarmed', ...extra })

test('恢复投递:队列已有消息走 steer,空队列走 followup,保留原队列与旧唤醒', () => {
  for (const queued of [true, false]) {
    const h = submittedHost()
    const before = structuredClone(h.agent.inbox)
    assert.equal(submitRecovery(h.ctx, h.agent, message, queued, config()), 'submitted')
    assert.deepEqual(h.sent, [{ via: queued ? 'steer' : 'followup', message }], '同一消息对象只投递一次')
    assert.deepEqual(h.events, [queued ? 'steer' : 'followup'], '宿主投递方法同步调用一次')
    assert.deepEqual(h.agent.inbox, before, '不清理或改写队列里的旧唤醒和真人消息')
    assert.deepEqual(h.goals.calls.get, [h.agent], '发送成功后读取一次目标视图')
    assert.deepEqual(h.goals.calls.resume, [], '发送后目标非 paused 不调用 resume')
  }
})

test('恢复投递:发送成功后才读取最新目标并仅恢复匹配的 paused 目标', () => {
  const h = submittedHost({
    goals: goalService({ view: paused() }),
    onSend: (_agent, goals, events) => {
      assert.equal(events.at(-1), 'steer')
      assert.deepEqual(goals.calls.get, [], '宿主方法返回前不读目标')
    },
  })
  const draft = structuredClone(h.agent.inbox)
  assert.equal(submitRecovery(h.ctx, h.agent, message, true, config()), 'submitted')
  assert.deepEqual(h.goals.calls.get, [h.agent], '读的是实际投递目标')
  assert.deepEqual(h.goals.calls.resume, [{ agent: h.agent, ref: { id: 'g1', revision: 3 } }], '只交 id 和 revision')
  assert.deepEqual(h.goals.calls.create, [])
  assert.deepEqual(h.goals.calls.edit, [])
  assert.deepEqual(h.goals.calls.clear, [])
  assert.deepEqual(h.agent.inbox, draft, '催目标前不改动队列')
  assert.deepEqual(h.warnings, [])
})

test('恢复投递:投递中目标变化,发送后复核最新视图', () => {
  let current = paused({ revision: 4, phase: 'active' })
  const goals = goalService({})
  goals.get = (agent) => {
    goals.calls.get.push(agent)
    return current
  }
  const h = submittedHost({
    goals,
    onSend: (_agent, service) => {
      current = paused({ id: 'g2', revision: 8 })
      service.calls.get.push('changed-before-read')
    },
  })
  assert.equal(submitRecovery(h.ctx, h.agent, message, false, config()), 'submitted')
  assert.deepEqual(goals.calls.get, ['changed-before-read', h.agent])
  assert.deepEqual(goals.calls.resume, [{ agent: h.agent, ref: { id: 'g2', revision: 8 } }])
  assert.deepEqual(h.sent.map((item) => item.via), ['followup'])
})

test('恢复投递:只有恢复开关与暂停开关都允许才恢复 paused 目标', () => {
  for (const [label, options, expected] of [
    ['双开', { resumeGoals: true, resumePausedGoals: true }, 1],
    ['关闭恢复目标', { resumeGoals: false, resumePausedGoals: true }, 0],
    ['关闭恢复暂停目标', { resumeGoals: true, resumePausedGoals: false }, 0],
    ['双关', { resumeGoals: false, resumePausedGoals: false }, 0],
  ]) {
    const h = submittedHost({ goals: goalService({ view: paused() }) })
    assert.equal(submitRecovery(h.ctx, h.agent, message, true, config(options)), 'submitted', label)
    assert.equal(h.sent.length, 1, `${label}: 发送不受开关影响`)
    assert.equal(h.goals.calls.resume.length, expected, label)
  }
})

test('恢复投递:非 paused 或无效目标引用都不写目标', () => {
  for (const [label, view] of [
    ['active', { id: 'g1', revision: 3, phase: 'active', activation: 'disarmed' }],
    ['complete', { id: 'g1', revision: 3, phase: 'complete', objective: '已完成' }],
    ['blocked', { id: 'g1', revision: 3, phase: 'blocked' }],
    ['无目标', undefined],
    ['缺 id', { revision: 3, phase: 'paused' }],
    ['空 id', { id: '', revision: 3, phase: 'paused' }],
    ['非字符串 id', { id: 7, revision: 3, phase: 'paused' }],
    ['缺 revision', { id: 'g1', phase: 'paused' }],
    ['浮点 revision', { id: 'g1', revision: 3.5, phase: 'paused' }],
    ['非正 revision', { id: 'g1', revision: 0, phase: 'paused' }],
    ['非安全整数 revision', { id: 'g1', revision: Number.MAX_SAFE_INTEGER + 1, phase: 'paused' }],
  ]) {
    const h = submittedHost({ goals: goalService({ view }) })
    assert.equal(submitRecovery(h.ctx, h.agent, message, true, config()), 'submitted', label)
    assert.equal(h.goals.calls.get.length, 1, `${label}: 发送后复核一次`)
    assert.deepEqual(h.goals.calls.resume, [], `${label}: 不适用则不恢复`)
    assert.deepEqual(h.goals.calls.create, [])
    assert.deepEqual(h.goals.calls.edit, [])
    assert.deepEqual(h.goals.calls.clear, [])
  }
})

test('恢复投递:发送抛错不读取也不写目标,错误原样传播', () => {
  for (const queued of [true, false]) {
    const failure = new Error('host rejected input')
    const h = submittedHost({ goals: goalService({ view: paused() }), sendError: failure })
    const before = structuredClone(h.agent.inbox)
    assert.throws(() => submitRecovery(h.ctx, h.agent, message, queued, config()), (error) => error === failure)
    assert.equal(h.sent.length, 1, '宿主抛错不自动重发')
    assert.deepEqual(h.goals.calls.get, [], '发送失败不得复核目标')
    assert.deepEqual(h.goals.calls.resume, [])
    assert.deepEqual(h.agent.inbox, before)
    assert.deepEqual(h.warnings, [])
  }
})

test('恢复投递:发送成功后读取目标失败只告警,不传播也不重发', () => {
  for (const queued of [true, false]) {
    const failure = new Error('goal service unavailable')
    const h = submittedHost({ goals: goalService({ readError: failure }), sendError: undefined })
    assert.equal(submitRecovery(h.ctx, h.agent, message, queued, config()), 'submitted')
    assert.equal(h.sent.length, 1)
    assert.equal(h.warnings.length, 1)
    assert.match(h.warnings[0], /goal.*unavailable/i)
    assert.deepEqual(h.goals.calls.resume, [])
  }
})

test('恢复投递:发送成功后恢复目标失败只告警,不传播也不重发', () => {
  for (const queued of [true, false]) {
    const failure = new Error('GOAL_INVALID_TRANSITION')
    const h = submittedHost({ goals: goalService({ view: paused(), resumeError: failure }) })
    assert.equal(submitRecovery(h.ctx, h.agent, message, queued, config()), 'submitted')
    assert.equal(h.sent.length, 1)
    assert.equal(h.goals.calls.resume.length, 1)
    assert.equal(h.warnings.length, 1)
    assert.match(h.warnings[0], /GOAL_INVALID_TRANSITION/)
  }
})

test('恢复投递:告警通道抛错也不改变已成功投递结果', () => {
  const goals = goalService({ view: paused(), readError: new Error('read failed') })
  const sent = []
  const agent = {
    id: 's1',
    followup: (item) => { sent.push(item) },
  }
  const ctx = {
    get: (name) => name === 'goals' ? goals : undefined,
    logger: { warn: () => { throw new Error('logger broken') } },
  }
  assert.equal(submitRecovery(ctx, agent, message, false, config()), 'submitted')
  assert.deepEqual(sent, [message])
  assert.deepEqual(goals.calls.resume, [])
})

test('恢复投递:无 goals 服务时发送仍成功', () => {
  const sent = []
  const agent = { id: 's1', steer: (item) => { sent.push(item) } }
  const ctx = { get: () => undefined, logger: { warn() {} } }
  assert.equal(submitRecovery(ctx, agent, message, true, config()), 'submitted')
  assert.deepEqual(sent, [message])
})
