import { test } from 'node:test'
import assert from 'node:assert/strict'
import { errorResult, validateLogArgs } from '../src/lib/toolface.mjs'
import { createActionTools } from '../src/tool.mjs'

const noBusiness = () => createActionTools({ call: () => assert.fail('错误输入不得分发') })

test('日志参数：未知字段、必填、行数、代次、行游标、字节游标、组合和编号类型按顺序判定', () => {
  const cases = [
    [{ bogus: 1 }, 'bogus'],
    [{ limitLines: 0 }, 'runId'],
    [{ runId: 42, limitLines: 0, runSeq: 0, beforeLine: 0, afterByte: -1 }, 'limitLines'],
    [{ runId: 42, runSeq: 0, beforeLine: 0, afterByte: -1 }, 'runSeq'],
    [{ runId: null, beforeLine: 0, afterByte: -1 }, 'beforeLine'],
    [{ runId: '', beforeLine: 1, afterByte: -1 }, 'afterByte'],
    [{ runId: null, beforeLine: 1, afterByte: 0 }, 'beforeLine'],
    [{ runId: '' }, 'runId'], [{ runId: null }, 'runId'], [{ runId: 42 }, 'runId'],
  ]
  for (const [args, parameter] of cases) {
    const invalid = validateLogArgs(args)
    assert.equal(invalid.parameter, parameter)
    assert.equal(invalid.code, parameter === 'bogus' ? 'internal' : 'log/invalid-argument')
    assert.ok(invalid.message)
  }
})

test('日志参数：数值字段不隐式转换，超页上限仍由业务层钳制，允许带零字节游标', () => {
  for (const key of ['limitLines', 'beforeLine', 'afterByte', 'runSeq']) {
    for (const value of ['1', 1.5, null, false, -1, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(validateLogArgs({ runId: 'r', [key]: value }).parameter, key)
    }
  }
  for (const limitLines of [1, 100, 3200, 5001, 100000]) {
    assert.equal(validateLogArgs({ runId: 'r', limitLines, afterByte: 0 }), null)
  }
  assert.equal(validateLogArgs({ runId: 'r', beforeLine: 1, runSeq: 1 }), null)
})

test('各动作必填检查：没有编号或负载不进入业务层', async () => {
  const [run, config] = noBusiness()
  for (const [tool, actions, code] of [
    [run, ['start', 'stop', 'restart', 'run.clear', 'run.abandon', 'exec'], 'run/invalid'],
    [run, ['log'], 'log/invalid-argument'],
    [config, ['config.save', 'config.delete', 'config.duplicate', 'config.plan', 'config.reinit'], 'config/invalid'],
  ]) for (const action of actions) {
    const field = ['exec', 'config.save'].includes(action) ? 'data' : 'id'
    const result = await tool.execute({ action })
    assert.deepEqual([result.ok, result.code, result.parameter], [false, code, field], action)
    if (field === 'id') assert.equal((await tool.execute({ action, id: '' })).parameter, 'id')
  }
})

test('动作字段：布尔查询只有 true/false，确认缺省交给业务校验；非法名字先于缺必填', async () => {
  const seen = []
  const [run, config] = createActionTools({ call: async (action, args) => { seen.push([action, args]); return { ok: true } } })
  for (const action of ['run.clear', 'run.abandon', 'stop']) {
    const key = action === 'stop' ? 'force' : 'confirm'
    for (const value of ['1', 'yes', 'TRUE', '']) {
      const result = await run.execute({ action, id: 'r', query: `${key}=${value}` })
      assert.deepEqual([result.code, result.parameter], ['run/invalid', key])
    }
    for (const value of [undefined, false, true]) {
      const query = value === undefined ? '' : `${key}=${value}`
      await run.execute({ action, id: 'r', query })
      assert.deepEqual(seen.pop(), [action, { runId: 'r', ...(value === undefined ? {} : { [key]: value }) }])
    }
  }
  for (const [tool, action] of [[run, 'help'], [run, 'list'], [run, 'start'], [config, 'config.save']]) {
    const result = await tool.execute({ action, bogus: 1 })
    assert.deepEqual([result.code, result.parameter], ['internal', 'bogus'])
  }
  assert.equal(seen.length, 0)
})

test('配置操作：版本必须是非负安全整数，副本名非空', async () => {
  const [, config] = noBusiness()
  for (const action of ['config.save', 'config.delete', 'config.duplicate']) {
    const request = action === 'config.save' ? { action, data: {} } : { action, id: 'c' }
    for (const revision of ['-1', '1.5', '1e3', 'null', '9007199254740992']) {
      const result = await config.execute({ ...request, query: `expectedRevision=${revision}` })
      assert.deepEqual([result.code, result.parameter], ['config/invalid', 'expectedRevision'])
    }
  }
  for (const label of ['', ' ', false, 1]) {
    const cause = await config.execute({ action: 'config.duplicate', id: 'x', data: { label } })
    assert.equal(cause.parameter, 'data.label')
  }
})

test('帮助分别列出本工具字段和示例，所有示例都能通过宿主参数校验', async () => {
  const tools = createActionTools({ call: async action => ({ ok: true, action }) })
  for (const tool of tools) {
    const help = await tool.execute({ action: 'help', query: 'target=all' })
    assert.deepEqual(help.actions.map(row => row.action), tool.parameters.properties.action.enum)
    for (const { action, examples, errors } of help.actions) {
      assert.ok(examples.length > 0, action)
      assert.ok(Array.isArray(errors))
      for (const args of examples) {
        assert.equal(args.action, action)
        assert.equal((await tool.execute(args)).ok, true)
      }
    }
  }
})

test('错误回执只剔除未提供的可选字段，显式空值和零值保留', () => {
  const result = errorResult('run/not-found', { reason: undefined, count: 0, state: null, failed: false })
  assert.deepEqual(result, { ok: false, code: 'run/not-found', count: 0, state: null, failed: false })
})
