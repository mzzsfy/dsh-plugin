import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  configSearchTextOf,
  listSearchMatches,
  listSearchTokens,
  recordSearchTextOf,
  stateSearchTextOf,
} from '../src/model/list-search.js'

const config = {
  configId: 'api-dev',
  label: 'API 服务',
  name: 'API 服务',
  command: 'npm',
  args: ['run', 'dev'],
  options: { cwd: 'C:\\repo\\apps\\api', env: { API_SECRET: 'top-secret-value' } },
  group: '后端服务',
  hooks: [
    { kind: 'build', command: 'npm', args: ['run', 'bundle'], cwd: 'web/dist' },
    { kind: 'script', command: 'node scripts/check.js' },
    { kind: 'script', command: 'node scripts/hook.js' },
    { kind: 'script', file: 'scripts/prep.sh', interpreter: 'bash', interpreterArgs: ['-e'], args: ['--check'] },
    { kind: 'reference', configId: 'setup-config' },
  ],
}

test('搜索词:空白分词、大小写不敏感、反斜杠路径按正斜杠匹配', () => {
  assert.deepEqual(listSearchTokens('  NPM   Api\\Dev  '), ['npm', 'api/dev'])
  assert.deepEqual(listSearchTokens(null), [])
  assert.equal(listSearchMatches('C:/repo/apps/api', 'apps\\api'), true)
  assert.equal(listSearchMatches('C:/repo/apps/api', 'repo api'), true)
})

test('配置搜索:名称、ID、命令、参数、目录、分组与准备命令都能命中', () => {
  const text = configSearchTextOf(config)
  for (const query of [
    'API 服务', 'api-dev', 'npm run dev', 'apps/api', '后端服务',
    'npm run bundle web/dist', 'scripts/check.js', 'scripts/hook.js', 'bash -e prep.sh --check', 'setup-config',
  ]) {
    assert.equal(listSearchMatches(text, query), true, `应命中: ${query}`)
  }
  assert.equal(listSearchMatches(text, 'api 不存在'), false, '多个关键词必须全部命中')
  assert.equal(listSearchMatches(text, 'top-secret-value'), false, '环境变量值不进入搜索索引')
  assert.equal(configSearchTextOf({ build: { command: 'old' }, beforeRun: ['obsolete'] }), '')
})

test('记录搜索:状态词、失败阶段、失败原因与退出码都能命中', () => {
  assert.match(stateSearchTextOf('running'), /运行中/)
  assert.match(stateSearchTextOf('failed-exit'), /失败/)
  assert.match(stateSearchTextOf('stop-unconfirmed-live'), /停止未确认/)
  assert.match(stateSearchTextOf(undefined), /未运行/)
  const record = {
    runId: 'run-1',
    configId: 'api-dev',
    configLabel: 'API 服务',
    state: 'failed-exit',
    failureStage: '退出',
    failureDetail: '进程已退出，退出码不可得',
    exitCode: 7,
  }
  const text = recordSearchTextOf(record)
  for (const query of ['失败', '退出', '不可得', '退出码 7', 'run-1', 'API 服务', 'failed-exit']) {
    assert.equal(listSearchMatches(text, query), true, `应命中: ${query}`)
  }
  assert.equal(listSearchMatches(text, '运行中'), false)
  const unknown = recordSearchTextOf({ runId: 'run-unknown', configId: 'api-dev', state: 'failed-exit', exitCode: null })
  assert.equal(listSearchMatches(unknown, '退出码 -1'), true, '已确认终态未知退出码统一为 -1')
})
