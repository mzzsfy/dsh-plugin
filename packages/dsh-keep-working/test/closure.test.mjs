import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BLOCKED_PREFIX,
  DONE_MARKER,
  assistantText,
  closureVerdict,
  declaredClosure,
  hasUnconsumedToolResult,
  humanInitiatedTurn,
  isMissingClosure,
  lastAssistantText,
  matchMarker,
  recoveryText,
  tailAssistantText,
  turnInitiator,
  turnSlice,
  turnSnapshot,
} from '../src/closure.mjs'

const TURN = 7

const event = (seq, type, data) => ({ seq, time: seq, type, data })

const turnStart = (seq, turn, reason) =>
  event(seq, 'turn/start', reason === undefined ? { turn } : { turn, reason })

const turnEnd = (seq, turn, reason = { kind: 'completed' }) =>
  event(seq, 'turn/end', { turn, reason })

const assistant = (seq, turn, text) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    stream: [],
  })

const assistantToolOnly = (seq, turn) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }],
    },
    stream: [],
  })

const assistantReasoning = (seq, turn) =>
  event(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'reasoning', text: '还在想' }] },
    stream: [],
  })

const toolCall = (seq, turn, name, args = '{}') =>
  event(seq, 'tool/call', { turn, step: 1, callId: `c-${seq}`, name, arguments: args })

const presented = (seq, turn) =>
  event(seq, 'deliverables/presented', { turn, callId: `c-${seq}`, files: [{ path: 'out.md' }] })

const userMessage = (seq, kind = 'user') =>
  event(seq, 'user/message', { id: `m-${seq}`, source: { kind }, content: [{ type: 'text', text: 'go' }] })

test('marker 只认裸标记独占末行,括号与装饰不算', () => {
  assert.equal(matchMarker('done\nTASK_DONE'), 'done')
  assert.equal(matchMarker('done\n  TASK_DONE  '), 'done')
  assert.equal(matchMarker('TASK_BLOCKED: 缺依赖'), 'blocked')
  assert.equal(matchMarker('TASK_BLOCKED:缺依赖'), 'blocked')
  assert.equal(matchMarker('done\n(TASK_DONE)'), null)
  assert.equal(matchMarker('done\n__TASK_DONE'), null)
  assert.equal(matchMarker('done\n-TASK_DONE'), null)
  assert.equal(matchMarker('done\n`TASK_DONE`'), null)
  assert.equal(matchMarker('done\n**TASK_DONE**'), null)
  assert.equal(matchMarker('TASK_DONE。'), null)
  assert.equal(matchMarker('TASK_DONE 后面还有话'), null)
  assert.equal(matchMarker('TASK_BLOCKED'), null)
  assert.equal(matchMarker('TASK_BLOCKED:'), null)
  assert.equal(matchMarker('TASK_BLOCKED:   '), null)
  assert.equal(matchMarker('提到 TASK_DONE 但不在末行\n结论如上'), null)
  assert.equal(matchMarker(''), null)
  assert.equal(matchMarker(undefined), null)
})

test('isMissingClosure 只认正常完成、有可见回答且缺标记', () => {
  const snapshot = (tailText) => ({ tailText })
  assert.equal(isMissingClosure(snapshot('结论'), { kind: 'completed' }), true)
  assert.equal(isMissingClosure(snapshot(''), { kind: 'completed' }), false)
  assert.equal(isMissingClosure(snapshot('   '), { kind: 'completed' }), false)
  assert.equal(isMissingClosure(snapshot('结论\nTASK_DONE'), { kind: 'completed' }), false)
  assert.equal(isMissingClosure(snapshot('结论'), { kind: 'error' }), false)
  assert.equal(isMissingClosure(snapshot('结论')), false)
  assert.equal(isMissingClosure(undefined, { kind: 'completed' }), false)
})

test('recoveryText 缺结案标记用结案提醒,其余用继续消息', () => {
  const config = { closureText: '结案', continueText: '继续' }
  assert.equal(recoveryText(config, { tailText: '结论' }, { kind: 'completed' }), '结案')
  assert.equal(recoveryText(config, { tailText: '' }, { kind: 'completed' }), '继续')
  assert.equal(recoveryText(config, { tailText: '结论' }, { kind: 'max-tokens' }), '继续')
})

test('assistantText 拼接文本块,忽略工具块', () => {
  assert.equal(assistantText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'ab')
  assert.equal(assistantText({ content: [{ type: 'tool-call' }] }), '')
  assert.equal(assistantText(undefined), '')
})

test('lastAssistantText 跳过无文本的 assistant 消息', () => {
  const events = [turnStart(0, TURN), assistant(1, TURN, '先说明'), assistantToolOnly(2, TURN)]
  assert.equal(lastAssistantText(events, TURN), '先说明')
})

test('turnSlice 缺 turn/start 时不得从 0 吞入上一回合', () => {
  const events = [
    turnStart(0, 1),
    userMessage(1),
    assistant(2, 1, '上一回合'),
    turnEnd(3, 1),
    userMessage(4),
    assistant(5, 2, '本回合'),
    turnEnd(6, 2),
  ]
  const slice = turnSlice(events, 2)
  assert.deepEqual(slice.map((item) => item.seq), [4, 5], '从上一回合 turn/end 之后开始')
  assert.equal(lastAssistantText(events, 2), '本回合')
})

test('turnSlice 无回合号或无 start 边界时返回可用范围而不是整段污染', () => {
  const events = [turnStart(0, 1), assistant(1, 1, '上一回合'), turnEnd(2, 1), assistant(3, 1, '同回合续写')]
  assert.deepEqual(turnSlice(events, undefined), [])
  assert.deepEqual(turnSlice(events, 1).map((item) => item.seq), [0, 1])
})

test('S1 有文件写入且末行无标记:未结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), assistant(3, TURN, '改好了')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S1b 有文件写入且末行 TASK_DONE:结案,改文件不改变口径', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), assistant(3, TURN, '改好了\nTASK_DONE')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S2 无文件写入且末行 DONE:结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, '结论\nTASK_DONE')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S2b 无文件写入且末行旧括号标记:未结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, '结论\n(TASK_DONE)')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S3 交付事件不构成结案凭据', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), presented(3, TURN), assistant(4, TURN, '交付')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S3b 交付之后继续写文件,末行标记仍然结案', () => {
  const events = [
    turnStart(0, TURN),
    userMessage(1),
    toolCall(2, TURN, 'write', '{"file_path":"docs/a.md"}'),
    presented(3, TURN),
    toolCall(4, TURN, 'edit', '{"file_path":"docs/a.md"}'),
    assistant(5, TURN, '再改一下\nTASK_DONE'),
  ]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S3c 交付之后末步只有工具调用:按空回合处理', () => {
  const events = [
    turnStart(0, TURN),
    userMessage(1),
    toolCall(2, TURN, 'write', '{"file_path":"docs/a.md"}'),
    presented(3, TURN),
    toolCall(4, TURN, 'edit', '{"file_path":"docs/b.md"}'),
    assistantToolOnly(5, TURN),
  ]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S4 有文件写入且末行标记:结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), assistant(3, TURN, '交付\nTASK_DONE')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S5 无文件写入且末行 BLOCKED:结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, 'TASK_BLOCKED: 缺 API')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S5b declaredClosure 只认末行标记,交付事件不算声明', () => {
  const marked = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, '结论\nTASK_DONE')]
  assert.equal(declaredClosure(marked, TURN), true)
  const delivered = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), presented(3, TURN)]
  assert.equal(declaredClosure(delivered, TURN), false, '交付不是结案声明')
  const spoken = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, '继续做')]
  assert.equal(declaredClosure(spoken, TURN), false)
})

test('S6 写文件后末行标记不再被推翻', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), assistant(3, TURN, '完成\nTASK_DONE')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S6b 关闭结案强制后判定层口径不变:只有标记结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), toolCall(2, TURN, 'write'), assistant(3, TURN, '改好了')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S7 无本回合写入且末行标记:结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), presented(2, TURN), assistant(3, TURN, '交付\nTASK_DONE')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, true)
  assert.equal(verdict.reason, 'marker')
})

test('S8 无任何信号:未结案', () => {
  const events = [turnStart(0, TURN), userMessage(1), assistant(2, TURN, '我看看')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S9 其它回合的交付事件不参与判定', () => {
  const events = [presented(1, TURN - 1), turnStart(2, TURN), userMessage(3), assistant(4, TURN, '好')]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('S10 turn/end 之后的事件不参与判定', () => {
  const events = [
    turnStart(0, TURN),
    userMessage(1),
    assistant(2, TURN, '半成品'),
    turnEnd(3, TURN),
    assistant(4, TURN, '结论\nTASK_DONE'),
  ]
  const verdict = closureVerdict(events, TURN)
  assert.equal(verdict.closed, false)
  assert.equal(verdict.reason, 'no-signal')
})

test('tailAssistantText 只看末条 assistant 消息', () => {
  assert.equal(tailAssistantText([assistantToolOnly(1, TURN)], TURN), '')
  assert.equal(tailAssistantText([assistant(1, TURN, '有话说')], TURN), '有话说')
  // 前面交代过、末步只剩思考:仍算没交代
  assert.equal(tailAssistantText([assistant(1, TURN, '先说明'), assistantReasoning(2, TURN)], TURN), '')
  assert.equal(tailAssistantText([], TURN), '')
})

test('未消费工具结果只匹配末条 assistant 之后的批次，任一调用均可单独核对', () => {
  const result = (seq, toolCallId) => event(seq, 'tool/result', {
    turn: TURN, message: { role: 'tool', toolCallId, isError: false, content: [] },
  })
  const events = [turnStart(0, TURN), assistantToolOnly(1, TURN), result(2, 'old'),
    assistantToolOnly(3, TURN), result(4, 'first'), result(5, 'last')]
  const snapshot = turnSnapshot(events, TURN)
  assert.equal(hasUnconsumedToolResult(snapshot), true)
  assert.equal(hasUnconsumedToolResult(snapshot, 'first'), true)
  assert.equal(hasUnconsumedToolResult(snapshot, 'last'), true)
  assert.equal(hasUnconsumedToolResult(snapshot, 'old'), false)
  events.push(assistant(6, TURN, '已读取'))
  assert.equal(hasUnconsumedToolResult(turnSnapshot(events, TURN)), false)
})

test('turnInitiator 跳过非真人来源取真人消息', () => {
  const events = [turnStart(1, TURN), userMessage(2, 'goal'), userMessage(3, 'user')]
  assert.equal(turnInitiator(events, TURN), 'user')
  assert.equal(turnInitiator([turnStart(1, TURN)], TURN), undefined)
  assert.equal(turnInitiator([turnStart(1, TURN), userMessage(2, 'goal')], TURN), undefined, '只有 agent 来源不算真人发起')
})

test('导出标记字面量稳定', () => {
  assert.equal(DONE_MARKER, 'TASK_DONE')
  assert.equal(BLOCKED_PREFIX, 'TASK_BLOCKED')
})

// 宿主先注入上下文(agent-instructions 等)再投递真人消息,首条 user/message 不是真人
const injected = (seq, kind = 'agent-instructions') =>
  ({
    seq,
    time: 1_000,
    type: 'user/message',
    data: { id: `inj-${seq}`, source: { kind }, content: [{ type: 'text', text: 'AGENTS.md' }] },
  })

test('注入上下文前置时仍识别真人发起', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    injected(2),
    userMessage(3),
    assistant(4, 1, '做完了'),
  ]
  assert.equal(turnInitiator(events, 1), 'user')
  assert.equal(humanInitiatedTurn(events, 1, new Set()), true)
})

test('只有注入上下文没有真人消息时不判真人发起', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    injected(2),
    assistant(3, 1, '收到'),
  ]
  assert.equal(turnInitiator(events, 1), undefined)
  assert.equal(humanInitiatedTurn(events, 1, new Set()), false)
})

test('写失败后末行标记结案', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    userMessage(2),
    { seq: 3, time: 1_000, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: '{}' } },
    { seq: 4, time: 1_000, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: true, content: [] } } },
    assistant(5, 1, '写不了\nTASK_DONE'),
    { seq: 6, time: 1_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  assert.equal(closureVerdict(events, 1).closed, true)
})

test('编辑器 view 子命令之后末行标记结案', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    userMessage(2),
    {
      seq: 3,
      time: 1_000,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'str_replace_editor', arguments: '{"command":"view","path":"a.ts"}' },
    },
    assistant(4, 1, '看完了\nTASK_DONE'),
    { seq: 5, time: 1_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  assert.equal(closureVerdict(events, 1).closed, true)
})

test('成功写入后末行无标记:未结案', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    userMessage(2),
    { seq: 3, time: 1_000, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: '{}' } },
    { seq: 4, time: 1_000, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: false, content: [] } } },
    assistant(5, 1, '改好了'),
    { seq: 6, time: 1_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  assert.equal(closureVerdict(events, 1).closed, false)
})

test('成功写入后末条声明具体阻塞:停止自动继续', () => {
  const events = [turnStart(0, TURN), userMessage(1),
    { seq: 2, type: 'tool/call', data: { turn: TURN, callId: 'c1', name: 'edit' } },
    assistant(3, TURN, '只完成一部分\nTASK_BLOCKED: 缺凭据'), turnEnd(4, TURN)]
  assert.equal(closureVerdict(events, TURN).closed, true)
})

test('早期步骤的标记不替末条思考消息结案', () => {
  const events = [turnStart(0, TURN), assistant(1, TURN, 'TASK_DONE'), assistantReasoning(2, TURN), turnEnd(3, TURN)]
  assert.equal(closureVerdict(events, TURN).closed, false)
})

for (const [type, name] of [['tool/call', 'apply_patch'], ['tool/ptc-dispatch', 'edit']]) {
  test(`${type} 的成功 ${name} 写入之后末行标记结案`, () => {
    const marked = [turnStart(0, TURN), userMessage(1),
      { seq: 2, type, data: { turn: TURN, callId: 'c1', name, isError: false } },
      assistant(3, TURN, 'TASK_DONE'), turnEnd(4, TURN)]
    assert.equal(closureVerdict(marked, TURN).closed, true)
    const unmarked = [turnStart(0, TURN), userMessage(1),
      { seq: 2, type, data: { turn: TURN, callId: 'c1', name, isError: false } },
      assistant(3, TURN, '改好了'), turnEnd(4, TURN)]
    assert.equal(closureVerdict(unmarked, TURN).closed, false)
  })
}

test('成功的写不因同回合其它工具失败被剔除', () => {
  const events = [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    userMessage(2),
    { seq: 3, time: 1_000, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: '{}' } },
    { seq: 4, time: 1_000, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: false, content: [] } } },
    { seq: 5, time: 1_000, type: 'tool/call', data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: '{}' } },
    { seq: 6, time: 1_000, type: 'tool/result', data: { turn: 1, step: 2, message: { toolCallId: 'c2', isError: true, content: [] } } },
    assistant(7, 1, '改好了\nTASK_DONE'),
    { seq: 8, time: 1_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  assert.equal(closureVerdict(events, 1).closed, true, '工具失败不影响末行标记')
})
