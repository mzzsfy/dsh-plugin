import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createGoalGate,
  goalGateBlock,
  markGoalFailure,
  markGoalProgress,
  markGoalResume,
  producedEvidence,
  attemptsIn,
} from '../src/goal-gate.mjs'

const config = { maxGoalFailures: 3 }

test('目标闸门:新会话不拦', () => {
  assert.equal(goalGateBlock(createGoalGate(), config), undefined)
})

test('目标闸门:连续零产出到顶才拦', () => {
  const gate = createGoalGate()
  markGoalFailure(gate)
  markGoalFailure(gate)
  assert.equal(goalGateBlock(gate, config), undefined, '未到上限继续重试')
  markGoalFailure(gate)
  assert.equal(goalGateBlock(gate, config), '连续零产出')
})

test('目标闸门:有产出就清零,长任务不会因总量被挡', () => {
  const gate = createGoalGate()
  for (let round = 0; round < 20; round += 1) {
    markGoalFailure(gate)
    markGoalFailure(gate)
    markGoalProgress(gate)
    markGoalFailure(gate)
  }
  assert.equal(goalGateBlock(gate, config), undefined)
})

test('目标闸门:接回时刻用于冷却判定,与失败计数无关', () => {
  const gate = createGoalGate()
  markGoalResume(gate, 1_000)
  assert.equal(gate.lastResumeAt, 1_000)
  assert.equal(gate.failureStreak, 0)
})

test('产出口径:有可见文本或有流式响应都算产出', () => {
  assert.equal(producedEvidence({ tailText: '做完了', attempts: 0 }), true)
  assert.equal(producedEvidence({ tailText: '', attempts: 1 }), true)
  assert.equal(producedEvidence({ tailText: '   ', attempts: 0 }), false, '空白文本不算产出')
  assert.equal(producedEvidence({}), false)
})

test('产出口径:只数 assistant/attempt', () => {
  const events = [
    { type: 'assistant/attempt' },
    { type: 'assistant/chunk' },
    { type: 'assistant/attempt' },
  ]
  assert.equal(attemptsIn(events), 2)
  assert.equal(attemptsIn(undefined), 0)
})
