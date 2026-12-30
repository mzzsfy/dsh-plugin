import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeImportFailures } from './compat-judges.mjs'
import { newSessionEval, selectSessionModelEval } from './probe-evals.mjs'

function fakeWindow(sessionId) {
  return {
    localStorage: {
      getItem: (key) => (key === 'dsh.sessions.current' && sessionId !== undefined ? JSON.stringify({ sessionId }) : null),
    },
  }
}

function fakeDocument(rows) {
  const button = {
    textContent: '新会话',
    getAttribute: (name) => (name === 'aria-label' ? '新建会话' : null),
    click: () => setTimeout(() => rows.splice(0), 50),
  }
  return {
    querySelectorAll: (selector) => (selector === 'button' ? [button] : rows),
  }
}

test('行级失败提取_忽略可选行未激活汇总警告', () => {
  assert.deepEqual(
    judgeImportFailures(['dsh: warning: 1 entry did not activate'], []),
    [],
    '可选行启动审计警告不是导入失败',
  )
  assert.deepEqual(
    judgeImportFailures(['dsh: warning: 2 entries did not activate'], []),
    [],
  )
  assert.deepEqual(
    judgeImportFailures(['dsh: startup failed: 1 required plugin did not activate'], []),
    ['dsh: startup failed: 1 required plugin did not activate'],
    'required 启动失败仍必须计入',
  )
  assert.deepEqual(
    judgeImportFailures([
      'dsh: warning: 1 entry did not activate',
      'permission (@deepseek-ai/dsh-permission-presets): pending (waiting for service: shell)',
      'error: failed to import @mzzsfy/dsh-x: boom',
    ], []),
    ['error: failed to import @mzzsfy/dsh-x: boom'],
  )
  assert.deepEqual(
    judgeImportFailures(['@mzzsfy/dsh-x did not activate (expected in legacy mode)'], ['legacy mode']),
    [],
  )
})

test('新会话谓词_等待旧会话流清空后才判定已切换', async () => {
  const rows = [{ kind: 'user' }, { kind: 'assistant-step' }]
  const evaluate = new Function('document', `return ${newSessionEval}`)
  const value = await evaluate(fakeDocument(rows))
  assert.equal(value, 'clicked')
  assert.deepEqual(rows, [], '判定前旧会话消息行必须已清空')
})

test('新会话谓词_未切换返回可区分哨兵', async () => {
  const rows = [{ kind: 'user' }]
  const document = {
    querySelectorAll: (selector) => (selector === 'button' ? [{
      textContent: '新会话',
      getAttribute: (name) => (name === 'aria-label' ? '新建会话' : null),
      click: () => {},
    }] : rows),
  }
  let calls = 0
  const FakeDate = { now: () => (calls++ === 0 ? 0 : 20 * 1000) }
  const evaluate = new Function('document', 'Date', `return ${newSessionEval}`)
  assert.equal(await evaluate(document, FakeDate), 'new-session-not-switched')
})

test('新会话谓词_按钮缺席返回未找到', async () => {
  const document = { querySelectorAll: () => [] }
  const evaluate = new Function('document', `return ${newSessionEval}`)
  assert.equal(await evaluate(document), 'new-session-not-found')
})

test('会话级模型切换_请求形状与成功结果', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ result: { ok: true, value: { selected: { provider: 'echo-anthropic', model: 'echo-a-model' } } } }),
    }
  }
  const evaluate = new Function('window', 'fetch', `return ${selectSessionModelEval('echo-anthropic', 'echo-a-model')}`)
  const result = await evaluate(fakeWindow('session-test'), fetch)
  assert.deepEqual(result, {
    ok: true,
    status: 200,
    attempts: 1,
    sessionId: 'session-test',
    selected: { provider: 'echo-anthropic', model: 'echo-a-model' },
    error: null,
  })
  const request = JSON.parse(calls[0].init.body)
  assert.equal(calls[0].url, '/api/session/selectModel')
  assert.equal(request.type, 'client-request')
  assert.equal(request.method, 'session/selectModel')
  assert.deepEqual(Object.keys(request.payload.args), ['request'])
  assert.deepEqual(request.payload.args.request, {
    sessionId: 'session-test',
    provider: 'echo-anthropic',
    model: 'echo-a-model',
  })
})

test('会话级模型切换_无当前会话不请求', async () => {
  let called = false
  const fetch = async () => {
    called = true
    throw new Error('不应请求')
  }
  const evaluate = new Function('window', 'fetch', `return ${selectSessionModelEval('echo-anthropic', 'echo-a-model')}`)
  const result = await evaluate(fakeWindow(''), fetch)
  assert.equal(called, false)
  assert.deepEqual(result, { ok: false, error: 'no-current-session', attempts: 0 })
})

test('会话级模型切换_业务失败不伪装成功', async () => {
  const error = { code: 'session/model-unavailable', message: '模型不可用' }
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ result: { ok: false, error } }) })
  const evaluate = new Function('window', 'fetch', `return ${selectSessionModelEval('echo-anthropic', 'echo-a-model')}`)
  const result = await evaluate(fakeWindow('session-test'), fetch)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 1)
  assert.deepEqual(result.error, error)
})

test('会话级模型切换_写事务占用时重试', async () => {
  let calls = 0
  const fetch = async () => {
    calls += 1
    return {
      ok: true,
      status: 200,
      json: async () => (calls < 3
        ? { result: { ok: false, error: { code: 'session/writer-held', message: '会话写入中' } } }
        : { result: { ok: true, value: { selected: { provider: 'echo-anthropic', model: 'echo-a-model' } } } }),
    }
  }
  const evaluate = new Function('window', 'fetch', `return ${selectSessionModelEval('echo-anthropic', 'echo-a-model')}`)
  const result = await evaluate(fakeWindow('session-test'), fetch)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 3)
})
