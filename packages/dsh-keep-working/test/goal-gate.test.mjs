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
  messagesIn,
  streamProduced,
} from '../src/goal-gate.mjs'
import { resolveConfig } from '../src/config.mjs'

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

const errorStream = [
  { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } },
  { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { message: '503' } } } },
]
const textStream = [
  { type: 'chunk', chunk: { type: 'text', text: '你好' } },
  { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } },
]

test('产出口径:有可见文本或真实流式输出都算产出', () => {
  assert.equal(producedEvidence({ tailText: '做完了', attempts: [] }), true)
  assert.equal(producedEvidence({ tailText: '', attempts: [textStream] }), true)
  assert.equal(producedEvidence({ tailText: '   ', attempts: [] }), false, '空白文本不算产出')
  assert.equal(producedEvidence({ tailText: '', attempts: [errorStream] }), false, '只有 usage 与错误收尾不算产出')
  assert.equal(producedEvidence({ tailText: '', attempts: [] }), false)
  assert.equal(producedEvidence({}), false)
  assert.equal(producedEvidence({ tailText: '', attempts: [], messages: [{ content: [{ type: 'reasoning', text: '想' }] }] }), true, '思考算产出')
  assert.equal(producedEvidence({ tailText: '', attempts: [], messages: [{ content: [{ type: 'tool-call', name: 'read' }] }] }), true, '工具调用算产出')
})

test('流式输出判定:任何模型输出 chunk 算产出,仅 usage/finish 不算', () => {
  assert.equal(streamProduced(textStream), true)
  assert.equal(streamProduced(errorStream), false)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'usage', usage: {} } }]), false)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }]), false, '纯 finish 不算产出')
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'reasoning-delta', text: '想' } }]), true)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'tool-call-delta', name: 'read' } }]), true)
  assert.equal(streamProduced(undefined), false)
})

test('产出口径:只数 assistant/attempt', () => {
  const events = [
    { type: 'assistant/attempt', data: { stream: textStream } },
    { type: 'assistant/chunk' },
    { type: 'assistant/attempt', data: { stream: errorStream } },
  ]
  assert.equal(attemptsIn(events).length, 2)
  assert.equal(attemptsIn(undefined).length, 0)
})

test('产出口径:tool/call 算模型输出,tool/result 不算', () => {
  const toolCall = { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } }
  const toolResult = { type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', output: [] } }
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    toolCall,
    toolResult,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503 } } } },
  ]
  assert.equal(messagesIn(events).length, 1, 'tool/result 不进产出证据')
  assert.equal(producedEvidence({ tailText: '', attempts: [], messages: messagesIn(events) }), true, '纯工具调用回合有模型输出')
  assert.equal(producedEvidence({ tailText: '', attempts: [], messages: messagesIn([toolResult]) }), false, '工具执行结果不是模型输出')
  assert.equal(producedEvidence({ tailText: '', attempts: [errorStream], messages: messagesIn([toolCall]) }), true, 'usage/finish 流被 tool/call 证据覆盖后仍判有产出')
})

test('失败计数默认上限:maxGoalFailures 缺省为 3', () => {
  assert.equal(resolveConfig().maxGoalFailures, 3)
})
