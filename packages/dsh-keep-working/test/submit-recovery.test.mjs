import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RESUME_SOURCE, submitRecovery } from '../src/inbox.mjs'

const message = { id: 'recover-1', source: { kind: RESUME_SOURCE }, content: [{ type: 'text', text: '继续' }] }

function host() {
  const inbox = { nextTurn: [], nextStep: [] }
  return { status: 'idle', inbox, followup: item => inbox.nextTurn.push(item) }
}

for (const target of ['nextTurn', 'nextStep']) {
  for (const kind of ['user', 'subagent-settled', 'runtime-context', RESUME_SOURCE, 'keep-working:wake']) {
    test(`最终检查：${target} 有 ${kind} 时不插队`, () => {
      const agent = host()
      agent.inbox[target].push({ id: 'original', source: { kind } })
      const before = structuredClone(agent.inbox)
      assert.equal(submitRecovery(agent, message), 'skipped')
      assert.deepEqual(agent.inbox, before)
    })
  }
}

test('运行中、子会话或队列不可读时不投递', () => {
  for (const override of [{ status: 'running' }, { session: { header: { origin: 'subagent' } } }, { inbox: undefined }, { inbox: { nextTurn: [] } }]) {
    const agent = { ...host(), ...override, followup: () => assert.fail('不应投递') }
    assert.equal(submitRecovery(agent, message), 'skipped')
  }
})

test('只投递原消息，未领取前不重复提交', () => {
  const agent = host()
  assert.equal(submitRecovery(agent, message), 'submitted')
  assert.equal(submitRecovery(agent, { ...message, id: 'again' }), 'skipped')
  assert.deepEqual(agent.inbox, { nextTurn: [message], nextStep: [] })
})

test('发送抛错原样传播，由外层决定是否重新检查', () => {
  const failure = new Error('host rejected input')
  const agent = host()
  let attempts = 0
  agent.followup = () => { attempts++; throw failure }
  assert.throws(() => submitRecovery(agent, message), error => error === failure)
  assert.equal(attempts, 1)
})
