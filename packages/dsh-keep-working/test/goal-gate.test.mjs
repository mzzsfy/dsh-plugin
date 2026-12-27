import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createGoalGate,
  goalGateBlock,
  markRecovery,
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

test('目标闸门:用完恢复次数才拦下一次', () => {
  const gate = createGoalGate()
  for (let i = 0; i < 3; i++) {
    assert.equal(goalGateBlock(gate, config), undefined, '未到上限继续重试')
    markRecovery(gate)
  }
  assert.equal(goalGateBlock(gate, config), '连续零产出')
})

test('目标闸门:接回待发项时只剩未用的恢复次数', () => {
  const gate = createGoalGate(2)
  assert.equal(goalGateBlock(gate, config), undefined)
  markRecovery(gate)
  assert.equal(goalGateBlock(gate, config), '连续零产出')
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

test('流式输出判定:文字、思考和工具参数算产出,仅 usage/finish 不算', () => {
  assert.equal(streamProduced(textStream), true)
  assert.equal(streamProduced(errorStream), false)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'usage', usage: {} } }]), false)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }]), false, '纯 finish 不算产出')
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'reasoning-delta', text: '想' } }]), true)
  assert.equal(streamProduced([{ type: 'chunk', chunk: { type: 'tool-call-delta', name: 'read' } }]), true)
  assert.equal(streamProduced(undefined), false)
})

const raw = chunk => ({ type: 'chunk', time: 0, chunk: { index: 0, ...chunk } })
const run = { time0: 0, index: 0, dt: [1] }

for (const [label, record] of [
  ['只有开块', raw({ type: 'block-start', blockType: 'text' })],
  ['空收块', raw({ type: 'block-end', block: { type: 'reasoning', text: ' ' } })],
  ['空工具收块', raw({ type: 'block-end', block: { type: 'tool-call', id: 'c1', name: '', arguments: '' } })],
  ['空文字增量', raw({ type: 'text-delta', text: '' })],
  ['空白思考增量', raw({ type: 'reasoning-delta', text: ' \n' })],
  ['仅工具 ID', raw({ type: 'tool-call-delta', id: 'c1', argumentsDelta: '' })],
  ['压缩空文字', { ...run, type: 'text-chunks', texts: ['', '\t'] }],
  ['压缩空思考', { ...run, type: 'reasoning-chunks', texts: [' ', ''] }],
  ['压缩空参数', { ...run, type: 'tool-call-chunks', id: 'c1', args: ['', ' '] }],
]) {
  test(`失败尝试：${label}，不能视为产出`, () => {
    assert.equal(streamProduced([record, ...errorStream]), false)
  })
}

test('失败尝试的非空收块、工具参数增量及压缩片段仍算产出', () => {
  for (const record of [
    raw({ type: 'block-end', block: { type: 'text', text: '收到' } }),
    raw({ type: 'block-end', block: { type: 'reasoning', text: '考虑' } }),
    raw({ type: 'block-end', block: { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' } }),
    raw({ type: 'text-delta', text: '回答' }),
    raw({ type: 'tool-call-delta', id: 'c1', argumentsDelta: '{' }),
    { ...run, type: 'text-chunks', texts: ['', '字'] },
    { ...run, type: 'reasoning-chunks', texts: [' ', '想'] },
    { ...run, type: 'tool-call-chunks', id: 'c1', args: ['', '{'] },
    { ...run, type: 'tool-call-chunks', id: 'c1', name: 'read', args: ['', ''] },
  ]) assert.equal(streamProduced([record, ...errorStream]), true, JSON.stringify(record))
})

test('组装后的空思考、空工具块不算产出，非空思考仍算', () => {
  const produced = content => producedEvidence({ messages: [{ role: 'assistant', content }] })
  for (const type of ['reasoning', 'thinking']) {
    assert.equal(produced([{ type, text: '  ' }]), false)
    assert.equal(produced([{ type, text: '想' }]), true)
  }
  assert.equal(produced([{ type: 'tool-call', id: 'call-0', name: '', arguments: '' }]), false)
})

test('产出口径:读取尝试与已提交消息保留的流，不读过程广播', () => {
  const events = [
    { type: 'assistant/attempt', data: { stream: textStream } },
    { type: 'assistant/chunk' },
    { type: 'assistant/attempt', data: { stream: errorStream } },
    { type: 'assistant/message', data: { stream: textStream } },
  ]
  assert.deepEqual(attemptsIn(events), [textStream, errorStream, textStream])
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

test('默认恢复四次，第五次才被拦截', () => {
  const settings = resolveConfig()
  const gate = createGoalGate(3)
  assert.equal(goalGateBlock(gate, settings), undefined)
  markRecovery(gate)
  assert.equal(goalGateBlock(gate, settings), '连续零产出')
})
