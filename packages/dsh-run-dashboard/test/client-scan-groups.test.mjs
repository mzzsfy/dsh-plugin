// 自动识别项目:按目录与按语言分组的纯逻辑。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  DEFAULT_SCAN_GROUP_MODE,
  SCAN_GROUP_BY_DIRECTORY,
  SCAN_GROUP_BY_LANGUAGE,
  SCAN_GROUP_MODES,
  SCAN_GROUP_MODE_LABELS,
  SCAN_KIND_LABELS,
  scanFilterGroups,
  scanGroups,
  scanLocationLabel,
  scanVisibleSelectableKeys,
} from '../src/model/scan-view.js'

const suggestion = (key, patch = {}) => ({
  key,
  label: key,
  command: 'run',
  args: [],
  options: { cwd: null },
  kind: 'node',
  ...patch,
})

const keysOf = groups => groups.flatMap(group => group.suggestions.map(item => item.key))

test('分组模式:默认按语言,可选按语言与按目录,标签明确', () => {
  assert.equal(DEFAULT_SCAN_GROUP_MODE, SCAN_GROUP_BY_LANGUAGE)
  assert.deepEqual(SCAN_GROUP_MODES, [SCAN_GROUP_BY_LANGUAGE, SCAN_GROUP_BY_DIRECTORY])
  assert.deepEqual(SCAN_GROUP_MODE_LABELS, {
    [SCAN_GROUP_BY_LANGUAGE]: '按语言',
    [SCAN_GROUP_BY_DIRECTORY]: '按目录',
  })
})

test('语言分组:已知类型固定顺序,未登记类型保留原名,缺失或非法类型归入其他', () => {
  const known = Object.keys(SCAN_KIND_LABELS)
  const result = {
    suggestions: [
      suggestion('zig-1', { kind: 'zig' }),
      suggestion('no-kind', { kind: undefined }),
      suggestion('empty-kind', { kind: ' ' }),
      suggestion('number-kind', { kind: 42 }),
      suggestion('literal-unknown', { kind: 'unknown' }),
      suggestion('cobol-1', { kind: 'cobol' }),
      suggestion('zig-2', { kind: 'zig' }),
      ...known.map(kind => suggestion(`known-${kind}`, { kind })),
    ],
  }
  const groups = scanGroups(result)
  assert.deepEqual(groups.map(group => group.kind), [...known, 'zig', 'cobol', 'unknown'])
  assert.deepEqual(groups.map(group => group.label), [
    ...Object.values(SCAN_KIND_LABELS),
    'zig',
    'cobol',
    '其他',
  ])
  assert.deepEqual(groups.find(group => group.kind === 'zig').suggestions.map(item => item.key), ['zig-1', 'zig-2'])
  assert.deepEqual(groups.find(group => group.kind === 'unknown').suggestions.map(item => item.key), [
    'no-kind', 'empty-kind', 'number-kind', 'literal-unknown',
  ])
  assert.equal(new Set(groups.map(group => group.key)).size, groups.length)
  assert.equal(scanGroups({ suggestions: [suggestion('odd', { kind: 'toString' })] })[0].label, 'toString')
  const collisions = scanGroups({
    suggestions: [
      suggestion('known-node', { kind: 'node' }),
      suggestion('label-node', { kind: 'Node.js' }),
      suggestion('label-other', { kind: '其他' }),
      suggestion('missing-kind', { kind: undefined }),
    ],
  })
  assert.deepEqual(collisions.map(group => group.label), ['Node.js', 'Node.js（Node.js）', '其他', '其他（未识别）'])
  assert.equal(new Set(collisions.map(group => group.label)).size, collisions.length)
})

test('语言分组:分组总数与每条结果一致,空结果安全', () => {
  const suggestions = [
    suggestion('a', { kind: 'python' }),
    suggestion('b', { kind: 'node' }),
    suggestion('c', { kind: 'python' }),
  ]
  const groups = scanGroups({ suggestions })
  assert.deepEqual(keysOf(groups).sort(), ['a', 'b', 'c'])
  assert.equal(groups.reduce((total, group) => total + group.suggestions.length, 0), suggestions.length)
  assert.deepEqual(scanGroups(null), [])
  assert.deepEqual(scanGroups({ suggestions: [] }), [])
  assert.deepEqual(scanGroups({ suggestions: [null, 'x'] }), [])
  assert.deepEqual(scanGroups({ suggestions: [] }, SCAN_GROUP_BY_DIRECTORY), [])
})

test('目录分组:根目录、子目录、外部目录与其他兜底按固定顺序归并', () => {
  const workspace = '/work/repo'
  const result = {
    workspace,
    suggestions: [
      suggestion('root-null', { options: { cwd: null } }),
      suggestion('sub-web', { options: { cwd: '/work/repo/apps/web' } }),
      suggestion('external-posix', { options: { cwd: '/other/app' } }),
      suggestion('other-number', { options: { cwd: 42 } }),
      suggestion('root-workspace', { options: { cwd: workspace } }),
      suggestion('sub-api', { options: { cwd: '/work/repo/apps/api' } }),
      suggestion('sub-template', { options: { cwd: '${workspaceFolder}/apps/web' } }),
      suggestion('sub-relative', { options: { cwd: 'apps/web' } }),
      suggestion('sub-win-separator', { options: { cwd: 'apps\\web\\admin' } }),
      suggestion('sub-dot', { options: { cwd: './tools' } }),
      suggestion('other-object', { options: { cwd: { path: 'apps' } } }),
      suggestion('root-empty', { options: { cwd: '   ' } }),
      suggestion('external-windows', { options: { cwd: 'C:\\other\\app' } }),
      suggestion('root-folder', { options: { cwd: '${workspaceFolder}' } }),
    ],
  }
  const groups = scanGroups(result, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), [
    '项目根目录',
    '子目录 apps/api',
    '子目录 apps/web',
    '子目录 apps/web/admin',
    '子目录 tools',
    '外部目录 /other/app',
    '外部目录 C:/other/app',
    '其他',
  ])
  assert.deepEqual(groups[0].suggestions.map(item => item.key), ['root-null', 'root-workspace', 'root-empty', 'root-folder'])
  assert.deepEqual(groups.find(group => group.label === '子目录 apps/web').suggestions.map(item => item.key), [
    'sub-web', 'sub-template', 'sub-relative',
  ])
  assert.deepEqual(groups.find(group => group.label === '其他').suggestions.map(item => item.key), [
    'other-number', 'other-object',
  ])
  assert.equal(groups.reduce((total, group) => total + group.suggestions.length, 0), result.suggestions.length)
  assert.deepEqual(keysOf(groups).sort(), result.suggestions.map(item => item.key).sort())
  assert.equal(new Set(groups.map(group => group.key)).size, groups.length)
})

test('目录分组:Windows 工作区路径、根目录与工作区内绝对路径', () => {
  const workspace = 'C:\\work\\repo'
  const groups = scanGroups({
    workspace,
    suggestions: [
      suggestion('root-folder', { options: { cwd: '${workspaceFolder}' } }),
      suggestion('sub-folder', { options: { cwd: '${workspaceFolder}\\app' } }),
      suggestion('sub-abs', { options: { cwd: 'C:\\work\\repo\\app' } }),
      suggestion('sub-mixed-separator', { options: { cwd: 'C:/work/repo/app' } }),
      suggestion('sub-lower-drive', { options: { cwd: 'c:\\work\\repo\\app' } }),
      suggestion('root-trailing', { options: { cwd: 'C:\\work\\repo\\' } }),
    ],
  }, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), ['项目根目录', '子目录 app'])
  assert.deepEqual(groups[0].suggestions.map(item => item.key), ['root-folder', 'root-trailing'])
  assert.deepEqual(groups[1].suggestions.map(item => item.key), [
    'sub-folder', 'sub-abs', 'sub-mixed-separator', 'sub-lower-drive',
  ])
})

test('目录分组:折叠点段、重复分隔符与根目录边界', () => {
  const groups = scanGroups({
    workspace: '/work/repo',
    suggestions: [
      suggestion('sub-nested', { options: { cwd: '/work/repo/apps/api' } }),
      suggestion('sub-dotdot', { options: { cwd: '/work/repo/apps/../apps/api' } }),
      suggestion('sub-repeat', { options: { cwd: '/work/repo//apps///api/' } }),
      suggestion('escaping-relative', { options: { cwd: '../outside' } }),
      suggestion('escaping-folder', { options: { cwd: '${workspaceFolder}/../outside' } }),
      suggestion('outside-absolute', { options: { cwd: '/work/repo/../outside' } }),
      suggestion('external-trailing', { options: { cwd: '/other/app/' } }),
      suggestion('external-dot', { options: { cwd: '/other/./app' } }),
      suggestion('external-nested', { options: { cwd: '/other/x/../app' } }),
    ],
  }, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), [
    '子目录 apps/api',
    '外部目录 /other/app',
    '外部目录 /work/outside',
    '其他',
  ])
  assert.deepEqual(groups[0].suggestions.map(item => item.key), ['sub-nested', 'sub-dotdot', 'sub-repeat'])
  assert.deepEqual(groups[1].suggestions.map(item => item.key), ['external-trailing', 'external-dot', 'external-nested'])
  assert.deepEqual(groups[2].suggestions.map(item => item.key), ['outside-absolute'])
  assert.deepEqual(groups[3].suggestions.map(item => item.key), ['escaping-relative', 'escaping-folder'])
  assert.equal(scanLocationLabel('/work/repo', '../outside'), '未分类')
})

test('目录分组:工作区标记后的重复分隔符正确归组', () => {
  const groups = scanGroups({
    workspace: '/work/repo',
    suggestions: [
      suggestion('root', { options: { cwd: '${workspaceFolder}//' } }),
      suggestion('sub', { options: { cwd: '${workspaceFolder}//apps//web' } }),
    ],
  }, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), ['项目根目录', '子目录 apps/web'])
  assert.deepEqual(groups.map(group => group.suggestions[0].key), ['root', 'sub'])
})

test('目录分组:外部目录标题与位置一致,原始路径可搜索', () => {
  const result = {
    workspace: '/work/repo',
    suggestions: [suggestion('ext', { options: { cwd: '/other/app/' } })],
  }
  assert.equal(scanGroups(result, SCAN_GROUP_BY_DIRECTORY)[0].label, '外部目录 /other/app')
  assert.equal(scanLocationLabel('/work/repo', '/other/app/'), '/other/app')
  assert.deepEqual(keysOf(scanFilterGroups(result, '/other/app', SCAN_GROUP_BY_DIRECTORY)), ['ext'])

  const windows = {
    workspace: 'C:\\work\\repo',
    suggestions: [suggestion('win', { options: { cwd: 'C:\\other\\app' } })],
  }
  assert.equal(scanGroups(windows, SCAN_GROUP_BY_DIRECTORY)[0].label, '外部目录 C:/other/app')
  assert.deepEqual(keysOf(scanFilterGroups(windows, 'C:\\other\\app', SCAN_GROUP_BY_DIRECTORY)), ['win'])
})

test('目录分组:工作区根为 / 时绝对路径按根内目录归组', () => {
  const groups = scanGroups({
    workspace: '/',
    suggestions: [
      suggestion('root', { options: { cwd: '/' } }),
      suggestion('app', { options: { cwd: '/app' } }),
      suggestion('deep', { options: { cwd: '/srv/app' } }),
    ],
  }, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), ['项目根目录', '子目录 app', '子目录 srv/app'])
  assert.deepEqual(groups[0].suggestions.map(item => item.key), ['root'])
})

test('目录分组:空串与 null 沿用根目录约定,缺失或非法 cwd 进入其他', () => {
  const groups = scanGroups({
    workspace: '/work/repo',
    suggestions: [
      suggestion('no-options', { options: undefined }),
      suggestion('no-cwd', { options: {} }),
      suggestion('null-cwd', { options: { cwd: null } }),
      suggestion('boolean-cwd', { options: { cwd: false } }),
    ],
  }, SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(groups.map(group => group.label), ['项目根目录', '其他'])
  assert.deepEqual(groups[0].suggestions.map(item => item.key), ['null-cwd'])
  assert.deepEqual(groups[1].suggestions.map(item => item.key), ['no-options', 'no-cwd', 'boolean-cwd'])
  assert.equal(scanLocationLabel('/work/repo', undefined), '未分类')
  assert.equal(scanLocationLabel('/work/repo', false), '未分类')
  assert.equal(scanLocationLabel('/work/repo', null), '项目根目录')
})

test('筛选分组:筛选先于分组,两种维度都不丢结果且空查询保持原分组', () => {
  const result = {
    workspace: '/work/repo',
    suggestions: [
      suggestion('node-web', { kind: 'node', label: 'web dev', options: { cwd: '/work/repo/apps/web' } }),
      suggestion('python-api', { kind: 'python', label: 'api dev', options: { cwd: '/work/repo/apps/api' } }),
      suggestion('node-api', { kind: 'node', label: 'api build', options: { cwd: '/work/repo/apps/api' } }),
      suggestion('unknown-root', { kind: '', label: 'root task', options: { cwd: '' } }),
    ],
  }
  assert.deepEqual(scanFilterGroups(result, '', SCAN_GROUP_BY_DIRECTORY).map(group => group.label), [
    '项目根目录', '子目录 apps/api', '子目录 apps/web',
  ])
  const filteredDirectory = scanFilterGroups(result, 'API', SCAN_GROUP_BY_DIRECTORY)
  assert.deepEqual(filteredDirectory.map(group => group.label), ['子目录 apps/api'])
  assert.deepEqual(filteredDirectory.flatMap(group => group.suggestions).map(item => item.key), ['python-api', 'node-api'])
  assert.deepEqual(scanFilterGroups(result, 'api', SCAN_GROUP_BY_LANGUAGE).flatMap(group => group.suggestions).map(item => item.key),
    ['node-api', 'python-api'])
  assert.deepEqual(scanFilterGroups(result, '子目录 apps/web', SCAN_GROUP_BY_LANGUAGE).flatMap(group => group.suggestions).map(item => item.key),
    ['node-web'])
  assert.deepEqual(scanFilterGroups(result, '项目根目录', SCAN_GROUP_BY_DIRECTORY).flatMap(group => group.suggestions).map(item => item.key),
    ['unknown-root'])
  assert.deepEqual(scanFilterGroups(result, 'no-such', SCAN_GROUP_BY_DIRECTORY), [])
  assert.deepEqual(scanFilterGroups(null, 'node', SCAN_GROUP_BY_DIRECTORY), [])
})

test('可见可选项不受分组顺序影响,仍按原结果筛选', () => {
  const result = {
    workspace: '/work/repo',
    suggestions: [
      suggestion('node-late', { kind: 'python', label: 'late', options: { cwd: '/work/repo/z' } }),
      suggestion('node-early', { kind: 'node', label: 'early', options: { cwd: '/work/repo/a' } }),
      suggestion('existing', { existing: true, label: 'existing' }),
      suggestion('node-late', { kind: 'node', label: 'duplicate' }),
    ],
  }
  assert.deepEqual(scanVisibleSelectableKeys(result, ''), ['node-late', 'node-early'])
  assert.deepEqual(scanVisibleSelectableKeys(result, 'early'), ['node-early'])
  const expectedKeys = ['node-late', 'node-early', 'existing', 'node-late'].sort()
  assert.deepEqual(keysOf(scanGroups(result, SCAN_GROUP_BY_DIRECTORY)).sort(), expectedKeys)
  assert.deepEqual(keysOf(scanGroups(result, SCAN_GROUP_BY_LANGUAGE)).sort(), expectedKeys)
})

test('分组:大结果全量归组,不截断且每条只出现一次', () => {
  const suggestions = Array.from({ length: 5000 }, (_, index) => suggestion(`key-${index}`, {
    kind: index % 3 === 0 ? 'node' : index % 3 === 1 ? 'python' : 'rust',
    options: { cwd: `/work/repo/apps/${index % 20}` },
  }))
  for (const mode of SCAN_GROUP_MODES) {
    const groups = scanGroups({ workspace: '/work/repo', suggestions }, mode)
    const keys = keysOf(groups)
    assert.equal(keys.length, suggestions.length)
    assert.equal(new Set(keys).size, suggestions.length)
    assert.equal(groups.reduce((total, group) => total + group.suggestions.length, 0), suggestions.length)
  }
})
