import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../src/engine.mjs'
import { resolveConfig } from '../src/config.mjs'

function harness({ config, header = {} } = {}) {
  const hooks = new Map()
  const writes = []
  const warnings = []
  const session = { id: 's1', header }
  const agent = { id: session.id, status: 'running', session }
  const goal = { id: 'g1', revision: 2, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 5 }
  const goals = {
    get: () => goal,
    resume: (owner, ref) => { writes.push([owner, ref]); goal.activation = 'armed'; goal.phase = 'active' },
  }
  const registry = { archivedSessionIds: [] }
  const ctx = {
    agents: { get: id => id === agent.id ? agent : undefined },
    get: key => ({ goals, workspaceRegistry: registry })[key],
    on(name, fn) { hooks.set(name, fn); return () => hooks.delete(name) },
    logger: { warn: message => warnings.push(message) },
  }
  const engine = createEngine({ ctx, config: resolveConfig(config) })
  engine.attach()
  const abort = new AbortController()
  const payload = { agent, turn: 9, step: 1, signal: abort.signal, messages: [{ id: 'm1', source: { kind: 'tool-jobs' } }] }
  const decision = { kind: 'enter', messages: payload.messages }
  const enter = (next = async () => decision) => hooks.get('agent/pre-step')(payload, next)
  return { engine, ctx, hooks, goal, goals, registry, payload, decision, enter, writes, warnings, abort }
}

for (const kind of ['retry', 'runtime-context', 'subagent-settled', 'agent-message', 'tool-jobs', 'user-question-reply', 'keep-working:resume', 'goal', 'custom']) {
  test(`独立首步：${kind} 不依赖历史、投递或补发额度`, async () => {
    const h = harness({ config: { maxGoalFailures: 1 } })
    h.payload.messages[0].source.kind = kind
    const decision = await h.enter(async () => {
      assert.deepEqual(h.writes, [])
      return h.decision
    })
    assert.equal(decision, h.decision)
    assert.deepEqual(h.writes, [[h.payload.agent, { id: 'g1', revision: 2 }]])
    assert.deepEqual(h.warnings, [])
    assert.equal(h.engine.stateCount(), 0)
  })
}

for (const [name, messages] of [
  ['仅用户消息', [{ id: 'm1', source: { kind: 'user' } }]],
  ['用户消息与其他来源合并', [{ id: 'm1', source: { kind: 'tool-jobs' } }, { id: 'm2', source: { kind: 'user' } }]],
]) {
  test(`独立首步：${name}时不恢复目标`, async () => {
    const h = harness()
    h.decision.messages = messages
    assert.equal(await h.enter(async () => h.decision), h.decision)
    assert.deepEqual(h.writes, [])
    assert.deepEqual(h.warnings, [])
  })
}

test('独立首步：以准入时最新的暂停目标为准，后续步骤不重复恢复', async () => {
  const h = harness()
  await h.enter(async () => {
    Object.assign(h.goal, { id: 'new', revision: 8, phase: 'paused' })
    return h.decision
  })
  h.goal.phase = 'paused'
  h.payload.step++
  await h.enter()
  assert.deepEqual(h.writes, [[h.payload.agent, { id: 'new', revision: 8 }]])
})

for (const [name, mutate] of [
  ['已启用', h => { h.goal.activation = 'armed' }],
  ['完成', h => { h.goal.phase = 'complete' }], ['阻塞', h => { h.goal.phase = 'blocked' }],
  ['轮次已满', h => { h.goal.roundsStarted = h.goal.maxGoalRounds }],
  ['无激活信息', h => { delete h.goal.activation }], ['无目标', h => { h.goals.get = () => undefined }],
  ['空引用', h => { h.goal.id = '' }], ['非法修订', h => { h.goal.revision = 0 }],
  ['无服务', h => { delete h.goals.get }], ['步骤被拒', h => { h.decision.kind = 'reject' }],
  ['未准入任何消息', h => { h.decision.messages = [] }], ['取消', h => h.abort.abort()],
  ['主开关关闭', h => h.engine.updateConfig(resolveConfig({ paused: true }))],
  ['禁用目标', h => h.engine.updateConfig(resolveConfig({ resumeGoals: false }))],
  ['禁用暂停恢复', h => h.engine.updateConfig(resolveConfig({ resumePausedGoals: false }))],
  ['代理换代', h => { h.ctx.agents.get = () => ({ ...h.payload.agent }) }],
  ['归档', h => h.registry.archivedSessionIds.push('s1')], ['子会话', h => { h.payload.agent.session.header.origin = 'subagent' }],
  ['插件卸载', h => h.engine.dispose()],
]) {
  test(`独立首步：${name} 时不写目标，保留原决定`, async () => {
    const h = harness()
    assert.equal(await h.enter(async () => { mutate(h); return h.decision }), h.decision)
    assert.deepEqual(h.writes, [])
  })
}

for (const op of ['get', 'resume']) {
  test(`独立首步：目标 ${op} 失败只告警，不重发或打断步骤`, async () => {
    const h = harness()
    h.goals[op] = () => { throw new Error('目标故障') }
    assert.equal(await h.enter(), h.decision)
    assert.equal(h.warnings.length, 1)
  })
}

test('独立首步：下游错误原样传播，卸载解除监听', async () => {
  const h = harness()
  const failure = new Error('downstream')
  await assert.rejects(h.enter(async () => { throw failure }), error => error === failure)
  assert.deepEqual(h.writes, [])
  h.engine.dispose()
  assert.equal(h.hooks.has('agent/pre-step'), false)
})
