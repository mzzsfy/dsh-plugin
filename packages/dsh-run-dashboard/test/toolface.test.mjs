import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACTIONS, SPEC, argErrorCodeOf, helpPayload, isGlobalAction, validateArgs } from '../src/lib/toolface.mjs'

// §12 L777 第 0 步的域:运行与工作区类动作 → run/invalid,配置类 → config/invalid,
// 日志读取类 → log/invalid-argument,不认识的动作名与参数名 → internal
const assertRejected = (action, args, code, parameter) => {
  const result = validateArgs(action, args)
  assert.notEqual(result, null, `${action} ${JSON.stringify(args)} 应被第 0 步拒绝`)
  assert.equal(result.code, code, `${action} ${JSON.stringify(args)} 的错误码`)
  if (parameter !== undefined) assert.equal(result.parameter, parameter, `${action} ${JSON.stringify(args)} 的参数名`)
  assert.equal(typeof result.message, 'string')
}

test('动作表:封闭清单与第 12 节动作表的 15 个动作一致', () => {
  assert.deepEqual([...ACTIONS].sort(), [
    'config.delete',
    'config.duplicate',
    'config.save',
    'environments',
    'exec',
    'help',
    'list',
    'log',
    'restart',
    'run.abandon',
    'run.clear',
    'scan',
    'sdks',
    'start',
    'stop',
  ])
})

test('动作类别:全局动作不要求工作区', () => {
  for (const action of ['help', 'list', 'stop', 'log', 'run.clear', 'run.abandon', 'sdks', 'environments']) {
    assert.equal(isGlobalAction(action), true, `${action} 应是全局动作`)
  }
  for (const action of ['start', 'restart', 'scan', 'config.save', 'config.delete']) {
    assert.equal(isGlobalAction(action), false, `${action} 应是工作区动作`)
  }
})

test('参数校验:help 不接受任何参数', () => {
  assert.equal(validateArgs('help', {}), null)
  // 不认识的动作名/参数名是 internal,help 也不例外(§12 L776)
  assertRejected('help', { runId: 'x' }, 'internal', 'runId')
})

test('参数校验:start 必须有 configId(属 run/invalid)', () => {
  assertRejected('start', {}, 'run/invalid', 'configId')
  assertRejected('start', { configId: '' }, 'run/invalid', 'configId')
  assertRejected('start', { configId: 123 }, 'run/invalid', 'configId')
  assert.equal(validateArgs('start', { configId: 'a' }), null)
})

test('参数校验:不认识的参数名被拒(internal)', () => {
  assertRejected('list', { 乱写: 1 }, 'internal', '乱写')
})

test('参数校验:不认识的动作名被拒(internal)', () => {
  assertRejected('nope', {}, 'internal', 'action')
  assertRejected(undefined, {}, 'internal', 'action')
})

test('参数校验:stop 的 force 必须是布尔值', () => {
  assertRejected('stop', { runId: 'r', force: 'true' }, 'run/invalid', 'force')
  assert.equal(validateArgs('stop', { runId: 'r', force: true }), null)
  assert.equal(validateArgs('stop', { runId: 'r' }), null)
})

test('参数校验:run.clear 的 confirm 不在第 0 步,只认布尔 true 是业务判定', () => {
  // §12 L778:没传、传了别的类型或别的值一律是业务校验里的 clear-rejected(confirm-required)
  assert.equal(validateArgs('run.clear', { runId: 'r' }), null, '缺 confirm 放行给业务层')
  assert.equal(validateArgs('run.clear', { runId: 'r', confirm: 'yes' }), null, 'confirm 类型不对也放行给业务层')
  assert.equal(validateArgs('run.clear', { runId: 'r', confirm: false }), null)
  assert.equal(validateArgs('run.clear', { runId: 'r', confirm: true }), null)
  // runId 才是第 0 步的事,且排在 confirm 之前
  assertRejected('run.clear', {}, 'run/invalid', 'runId')
  assertRejected('run.clear', { confirm: true }, 'run/invalid', 'runId')
  assertRejected('run.clear', { runId: '', confirm: true }, 'run/invalid', 'runId')
  assertRejected('run.abandon', { confirm: true }, 'run/invalid', 'runId')
  assert.equal(validateArgs('run.abandon', { runId: 'r' }), null)
})

test('参数校验:log 的行数下限为 1,没有上限(超 3200 由业务层钳)', () => {
  assertRejected('log', { runId: 'r', limitLines: 0 }, 'log/invalid-argument', 'limitLines')
  assert.equal(validateArgs('log', { runId: 'r', limitLines: 3200 }), null)
  // 第 12 节:任意合法整数都收,超过 3200 由 service 钳到 3200,不在参数层拒绝
  assert.equal(validateArgs('log', { runId: 'r', limitLines: 5001 }), null, '5001 是合法整数')
  assert.equal(validateArgs('log', { runId: 'r', limitLines: 100000 }), null, '再大也不在这里拒绝')
  assert.equal(validateArgs('log', { runId: 'r', limitLines: 100 }), null)
})

test('参数校验:log 的字节游标不能为负', () => {
  assertRejected('log', { runId: 'r', afterByte: -1 }, 'log/invalid-argument', 'afterByte')
  assert.equal(validateArgs('log', { runId: 'r', afterByte: 0 }), null)
})

test('参数校验:log 的缺失、空串、类型错误都是 log/invalid-argument', () => {
  assertRejected('log', {}, 'log/invalid-argument', 'runId')
  assertRejected('log', { runId: '' }, 'log/invalid-argument', 'runId')
  assertRejected('log', { runId: 5 }, 'log/invalid-argument', 'runId')
  assertRejected('log', { runId: 'r', beforeLine: '3' }, 'log/invalid-argument', 'beforeLine')
  assertRejected('log', { runId: 'r', beforeLine: 0 }, 'log/invalid-argument', 'beforeLine')
  assertRejected('log', { runId: 'r', runSeq: 0 }, 'log/invalid-argument', 'runSeq')
  assertRejected('log', { runId: 'r', runId2: 1 }, 'internal', 'runId2')
})

test('参数校验:config.save 的 configuration 必须是对象', () => {
  assertRejected('config.save', { configuration: [] }, 'config/invalid', 'configuration')
  assertRejected('config.save', { configuration: null }, 'config/invalid', 'configuration')
  assertRejected('config.save', {}, 'config/invalid', 'configuration')
  assert.equal(validateArgs('config.save', { configuration: {} }), null)
})

test('参数校验:配置类动作的错误码是 config/invalid', () => {
  assertRejected('config.delete', {}, 'config/invalid', 'configId')
  assertRejected('config.duplicate', {}, 'config/invalid', 'configId')
  assertRejected('config.save', { configuration: {}, expectedRevision: 1.5 }, 'config/invalid', 'expectedRevision')
  assertRejected('config.delete', { configId: 'c', 多余: 1 }, 'internal', '多余')
})

test('参数校验:域划分与 §12 L777 一致', () => {
  assert.equal(argErrorCodeOf('log'), 'log/invalid-argument')
  for (const action of ['config.save', 'config.delete', 'config.duplicate']) {
    assert.equal(argErrorCodeOf(action), 'config/invalid', action)
  }
  for (const action of ACTIONS.filter((name) => !name.startsWith('config.') && name !== 'log')) {
    assert.equal(argErrorCodeOf(action), 'run/invalid', action)
  }
})

test('参数校验:每个动作的必填取自第 12 节动作表', () => {
  const requiredOf = (action) => SPEC[action].required.map((item) => item.name)
  assert.deepEqual(requiredOf('start'), ['configId'])
  assert.deepEqual(requiredOf('config.save'), ['configuration'])
  assert.deepEqual(requiredOf('config.delete'), ['configId'])
  assert.deepEqual(requiredOf('config.duplicate'), ['configId'])
  assert.deepEqual(requiredOf('log'), ['runId'])
  assert.deepEqual(requiredOf('stop'), ['runId'])
  assert.deepEqual(requiredOf('restart'), ['runId'])
  assert.deepEqual(requiredOf('run.clear'), ['runId'])
  assert.deepEqual(requiredOf('run.abandon'), ['runId'])
  for (const action of ['help', 'list', 'scan', 'sdks', 'environments']) {
    assert.deepEqual(requiredOf(action), [], action)
  }
})

test('参数校验:一次缺几个按参数书写先后报第一个', () => {
  // runId 写在 confirm 之前,所以先报 runId
  assertRejected('run.clear', { confirm: true }, 'run/invalid', 'runId')
  assert.equal(validateArgs('run.clear', { runId: 'r' }), null, '只剩 confirm 缺时不报 runId')
})

test('help:列出的动作与封闭清单一致', () => {
  const payload = helpPayload()
  assert.deepEqual(
    payload.actions.map((item) => item.name),
    ACTIONS,
  )
  for (const item of payload.actions) {
    assert.equal(typeof item.category, 'string')
    assert.ok(Array.isArray(item.required))
  }
})

test('help:每个动作的必填与可选与参数表同源', () => {
  const payload = helpPayload()
  for (const item of payload.actions) {
    const spec = SPEC[item.name]
    assert.deepEqual(item.required, spec.required.map((entry) => entry.name), item.name)
    // optional 一列是「可传的参数」:第 0 步不判值的 runtime 参数也算可传
    assert.deepEqual(item.optional, [...spec.optional, ...spec.runtime].map((entry) => entry.name), item.name)
    assert.equal(item.category, isGlobalAction(item.name) ? 'global' : 'workspace', item.name)
  }
  const clear = payload.actions.find((item) => item.name === 'run.clear')
  assert.deepEqual(clear.required, ['runId'], 'confirm 不是第 0 步的必填')
  assert.deepEqual(clear.optional, ['confirm'])
})

test('help:带示例', () => {
  const payload = helpPayload()
  assert.ok(payload.examples.length > 0)
  for (const example of payload.examples) {
    assert.ok(ACTIONS.includes(example.action), `${example.action} 必须在动作表里`)
    // 示例本身必须能过第 0 步
    assert.equal(validateArgs(example.action, { action: example.action, ...example.args }), null, JSON.stringify(example))
  }
})
