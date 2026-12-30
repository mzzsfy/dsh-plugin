import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { judgeImportFailures } from './compat-judges.mjs'
import { newSessionEval } from './probe-evals.mjs'

const runSource = readFileSync(new URL('./run.mjs', import.meta.url), 'utf8')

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

test('LLM 第二轮：改全局默认模型 + 新建会话，而非仅按会话切模型', () => {
  assert.match(
    runSource,
    /name: 'switch-default-anthropic'[\s\S]*?path: '\/api\/settings\/update'/,
    '第二轮必须先经 settings/update 改全局默认模型',
  )
  assert.match(
    runSource,
    /ns: 'agent-default-model'[\s\S]*?provider: 'echo-anthropic', model: 'echo-a-model'/,
    '默认模型必须切到 anthropic 目标 provider/model',
  )
  assert.match(
    runSource,
    /name: 'new-session-anthropic',\s*eval: newSessionEval/,
    '第二轮必须点新建会话，新会话生命周期必须纳入 LLM 判据',
  )
  assert.match(
    runSource,
    /stepByName\['switch-default-anthropic'\]\?\.ok === true\s*&& stepByName\['new-session-anthropic'\]\?\.value === 'clicked'/,
    'anthropicDriven 必须同时依赖默认模型切换成功与新会话切换成功',
  )
  assert.doesNotMatch(runSource, /select-session-model-anthropic/, '不得用按会话切模型替代全局默认+新会话')
})
