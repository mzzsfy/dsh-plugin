// 自动识别项目:语言类型与多层文件夹树形分组、组级选择范围。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  DEFAULT_SCAN_GROUP_OPTIONS,
  SCAN_GROUP_DIMENSION_FOLDER,
  SCAN_GROUP_DIMENSION_LABELS,
  SCAN_GROUP_DIMENSION_LANGUAGE,
  SCAN_GROUP_DIMENSIONS,
  SCAN_KIND_LABELS,
  scanGroupSelection,
  scanGroupTree,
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

const findNode = (nodes, key) => {
  for (const node of nodes) {
    if (node.key === key) return node
    const child = findNode(node.children, key)
    if (child !== undefined) return child
  }
  return undefined
}

const allKeys = nodes => nodes.flatMap(node => [
  ...node.suggestions.map(item => item.key),
  ...allKeys(node.children),
])

const countSummary = node => {
  const direct = node.suggestions.length
  const children = node.children.reduce((total, child) => total + child.count, 0)
  assert.equal(node.count, direct + children)
  for (const child of node.children) countSummary(child)
}

test('树形分组:语言类型与文件夹两个维度独立开启,默认全开', () => {
  assert.deepEqual(DEFAULT_SCAN_GROUP_OPTIONS, {
    [SCAN_GROUP_DIMENSION_LANGUAGE]: true,
    [SCAN_GROUP_DIMENSION_FOLDER]: true,
  })
  assert.deepEqual(SCAN_GROUP_DIMENSIONS, [SCAN_GROUP_DIMENSION_LANGUAGE, SCAN_GROUP_DIMENSION_FOLDER])
  assert.deepEqual(SCAN_GROUP_DIMENSION_LABELS, {
    [SCAN_GROUP_DIMENSION_LANGUAGE]: '语言类型',
    [SCAN_GROUP_DIMENSION_FOLDER]: '文件夹',
  })
})

test('树形分组:语言组内嵌文件夹树,语言顺序与未识别兜底保持', () => {
  const workspace = '/work/repo'
  const result = {
    workspace,
    suggestions: [
      suggestion('node-root', { kind: 'node' }),
      suggestion('node-web', { kind: 'node', options: { cwd: '/work/repo/apps/web' } }),
      suggestion('node-api', { kind: 'node', options: { cwd: 'apps/api' } }),
      suggestion('python-service', { kind: 'python', options: { cwd: '/work/repo/b-service' } }),
      suggestion('rust-ext', { kind: 'rust', options: { cwd: '/other/tool' } }),
      suggestion('unknown-other', { kind: undefined, options: { cwd: 42 } }),
      suggestion('zig-1', { kind: 'zig' }),
      suggestion('zig-2', { kind: 'zig' }),
    ],
  }
  const { suggestions, nodes } = scanGroupTree(result)
  assert.equal(suggestions.length, result.suggestions.length)
  assert.deepEqual(nodes.map(node => node.type), ['language', 'language', 'language', 'language', 'language'])
  assert.deepEqual(nodes.map(node => node.kind), ['node', 'python', 'rust', 'zig', 'unknown'])
  assert.deepEqual(nodes.map(node => node.label), ['Node.js', 'Python', 'Rust', 'zig', '其他'])
  assert.deepEqual(allKeys(nodes).sort(), result.suggestions.map(item => item.key).sort())
  for (const node of nodes) countSummary(node)

  const nodeGroup = findNode(nodes, 'language:node')
  assert.equal(nodeGroup.count, 3)
  assert.equal(nodeGroup.suggestions.length, 0)
  assert.deepEqual(nodeGroup.children.map(child => child.key), [
    'language:node/folder:root',
  ])
  const nodeRoot = findNode(nodes, 'language:node/folder:root')
  assert.equal(nodeRoot.label, '项目根目录')
  assert.equal(nodeRoot.fullLabel, '项目根目录')
  assert.equal(nodeRoot.count, 3)
  assert.deepEqual(nodeRoot.suggestions.map(item => item.key), ['node-root'])
  assert.deepEqual(nodeRoot.children.map(child => child.label), ['apps'])
  const apps = findNode(nodes, 'language:node/folder:relative:apps')
  assert.equal(apps.fullLabel, '子目录 apps')
  assert.deepEqual(apps.children.map(child => child.label), ['api', 'web'])
  assert.deepEqual(findNode(nodes, 'language:node/folder:relative:apps/api').suggestions.map(item => item.key), ['node-api'])
  assert.deepEqual(findNode(nodes, 'language:node/folder:relative:apps/web').suggestions.map(item => item.key), ['node-web'])

  const pythonGroup = findNode(nodes, 'language:python')
  assert.equal(pythonGroup.count, 1)
  assert.deepEqual(pythonGroup.children.map(child => child.key), ['language:python/folder:root'])
  const rustGroup = findNode(nodes, 'language:rust')
  assert.deepEqual(rustGroup.children.map(child => child.key), ['language:rust/folder:external:/other/tool'])
  assert.equal(rustGroup.children[0].label, '外部目录 /other/tool')
  const unknownGroup = findNode(nodes, 'language:unknown')
  assert.equal(unknownGroup.label, '其他')
  assert.deepEqual(unknownGroup.children.map(child => child.key), ['language:unknown/folder:other'])
  assert.equal(unknownGroup.children[0].label, '其他')
})

test('树形分组:只开文件夹时顶层混合类型,只开语言时组内直接列条目,都关时平铺', () => {
  const workspace = '/work/repo'
  const result = {
    workspace,
    suggestions: [
      suggestion('node-root', { kind: 'node' }),
      suggestion('python-web', { kind: 'python', options: { cwd: '/work/repo/apps/web' } }),
      suggestion('rust-ext', { kind: 'rust', options: { cwd: '/other/tool' } }),
      suggestion('other', { kind: 'go', options: { cwd: 42 } }),
    ],
  }

  const folderOnly = scanGroupTree(result, { language: false, folder: true })
  assert.deepEqual(folderOnly.nodes.map(node => node.key), ['folder:root', 'folder:external:/other/tool', 'folder:other'])
  assert.deepEqual(folderOnly.nodes.map(node => node.label), ['项目根目录', '外部目录 /other/tool', '其他'])
  const folderRoot = folderOnly.nodes[0]
  assert.equal(folderRoot.count, 2)
  assert.deepEqual(folderRoot.suggestions.map(item => item.key), ['node-root'])
  assert.deepEqual(folderRoot.children.map(node => node.key), ['folder:relative:apps'])
  assert.deepEqual(findNode(folderOnly.nodes, 'folder:relative:apps/web').suggestions.map(item => item.key), ['python-web'])
  assert.deepEqual(allKeys(folderOnly.nodes).sort(), result.suggestions.map(item => item.key).sort())
  for (const node of folderOnly.nodes) countSummary(node)

  const languageOnly = scanGroupTree(result, { language: true, folder: false })
  assert.deepEqual(languageOnly.nodes.map(node => node.kind), ['node', 'python', 'go', 'rust'])
  const python = findNode(languageOnly.nodes, 'language:python')
  assert.deepEqual(python.suggestions.map(item => item.key), ['python-web'])
  assert.deepEqual(python.children, [])
  assert.equal(python.count, 1)
  assert.deepEqual(python.selectableKeys, ['python-web'])

  const neither = scanGroupTree(result, { language: false, folder: false })
  assert.deepEqual(neither.nodes, [])
  assert.deepEqual(neither.suggestions.map(item => item.key), result.suggestions.map(item => item.key))
})

test('文件夹树:根节点显式存在,直接条目在后端顺序,子文件夹按路径段排序', () => {
  const workspace = '/work/repo'
  const result = {
    workspace,
    suggestions: [
      suggestion('root-z', { options: { cwd: '/work/repo' } }),
      suggestion('root-a', { options: { cwd: null } }),
      suggestion('apps-root', { options: { cwd: 'apps' } }),
      suggestion('web-admin', { options: { cwd: '/work/repo/apps/web/admin' } }),
      suggestion('web', { options: { cwd: '/work/repo/apps/web' } }),
      suggestion('alpha', { options: { cwd: '/work/repo/alpha' } }),
      suggestion('api', { options: { cwd: '/work/repo/apps/api' } }),
    ],
  }
  const { nodes } = scanGroupTree(result, { language: false, folder: true })
  const root = nodes[0]
  assert.equal(root.key, 'folder:root')
  assert.equal(root.count, 7)
  assert.deepEqual(root.suggestions.map(item => item.key), ['root-z', 'root-a'])
  assert.deepEqual(root.children.map(node => node.label), ['alpha', 'apps'])
  const apps = findNode(nodes, 'folder:relative:apps')
  assert.deepEqual(apps.suggestions.map(item => item.key), ['apps-root'])
  assert.equal(apps.count, 4)
  assert.deepEqual(apps.children.map(node => node.label), ['api', 'web'])
  assert.deepEqual(findNode(nodes, 'folder:relative:apps/web').suggestions.map(item => item.key), ['web'])
  assert.deepEqual(findNode(nodes, 'folder:relative:apps/web/admin').suggestions.map(item => item.key), ['web-admin'])
  assert.deepEqual(allKeys(nodes).sort(), result.suggestions.map(item => item.key).sort())
  for (const node of nodes) countSummary(node)
})

test('文件夹树:路径归一、外部目录与兜底排序,Windows 路径大小写不敏感', () => {
  const posix = {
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
  }
  const posixTree = scanGroupTree(posix, { language: false, folder: true })
  assert.deepEqual(posixTree.nodes.map(node => node.label), [
    '项目根目录',
    '外部目录 /other/app',
    '外部目录 /work/outside',
    '其他',
  ])
  assert.deepEqual(findNode(posixTree.nodes, 'folder:relative:apps/api').suggestions.map(item => item.key), [
    'sub-nested', 'sub-dotdot', 'sub-repeat',
  ])
  assert.deepEqual(findNode(posixTree.nodes, 'folder:external:/other/app').suggestions.map(item => item.key), [
    'external-trailing', 'external-dot', 'external-nested',
  ])
  assert.deepEqual(findNode(posixTree.nodes, 'folder:external:/work/outside').suggestions.map(item => item.key), ['outside-absolute'])
  assert.deepEqual(findNode(posixTree.nodes, 'folder:other').suggestions.map(item => item.key), [
    'escaping-relative', 'escaping-folder',
  ])
  assert.equal(scanLocationLabel('/work/repo', '../outside'), '未分类')

  const windows = {
    workspace: 'C:\\work\\repo',
    suggestions: [
      suggestion('root-folder', { options: { cwd: '${workspaceFolder}' } }),
      suggestion('root-trailing', { options: { cwd: 'C:\\work\\repo\\' } }),
      suggestion('sub-folder', { options: { cwd: '${workspaceFolder}\\app' } }),
      suggestion('sub-abs', { options: { cwd: 'C:\\work\\repo\\app' } }),
      suggestion('sub-mixed', { options: { cwd: 'C:/work/repo/app' } }),
      suggestion('sub-lower', { options: { cwd: 'c:\\work\\repo\\app' } }),
      suggestion('sub-case', { options: { cwd: 'C:\\work\\repo\\APP\\Sub' } }),
      suggestion('external', { options: { cwd: 'C:\\other\\app' } }),
    ],
  }
  const windowsTree = scanGroupTree(windows, { language: false, folder: true })
  const root = findNode(windowsTree.nodes, 'folder:root')
  assert.deepEqual(root.suggestions.map(item => item.key), ['root-folder', 'root-trailing'])
  const windowsApp = findNode(windowsTree.nodes, 'folder:relative:app')
  assert.equal(windowsApp.label, 'app')
  assert.deepEqual(windowsApp.suggestions.map(item => item.key), ['sub-folder', 'sub-abs', 'sub-mixed', 'sub-lower'])
  assert.deepEqual(windowsApp.children.map(node => node.label), ['Sub'])
  assert.deepEqual(findNode(windowsTree.nodes, 'folder:relative:app/sub').suggestions.map(item => item.key), ['sub-case'])
  assert.deepEqual(findNode(windowsTree.nodes, 'folder:external:c:/other/app').suggestions.map(item => item.key), ['external'])
  assert.equal(findNode(windowsTree.nodes, 'folder:external:c:/other/app').label, '外部目录 C:/other/app')
  for (const node of windowsTree.nodes) countSummary(node)
})

test('文件夹树:根节点随工作区内结果出现,空目录不显示,深层路径不截断', () => {
  const workspace = '/work/repo'
  const deepPath = `/work/repo/${Array.from({ length: 40 }, (_, index) => `d${String(index).padStart(2, '0')}`).join('/')}`
  const { nodes } = scanGroupTree({
    workspace,
    suggestions: [
      suggestion('deep', { options: { cwd: deepPath } }),
      suggestion('external', { options: { cwd: '/elsewhere/tool' } }),
    ],
  }, { language: false, folder: true })
  assert.deepEqual(nodes.map(node => node.label), ['项目根目录', '外部目录 /elsewhere/tool'])
  const root = nodes[0]
  assert.equal(root.suggestions.length, 0)
  assert.equal(root.count, 1)
  let cursor = root
  for (let depth = 0; depth < 40; depth += 1) {
    assert.equal(cursor.children.length, 1)
    cursor = cursor.children[0]
    assert.equal(cursor.label, `d${String(depth).padStart(2, '0')}`)
  }
  assert.deepEqual(cursor.suggestions.map(item => item.key), ['deep'])
  assert.deepEqual(nodes.slice(1).map(node => node.label), ['外部目录 /elsewhere/tool'])

  const noInternal = scanGroupTree({
    workspace,
    suggestions: [suggestion('external-only', { options: { cwd: '/elsewhere/tool' } })],
  }, { language: false, folder: true })
  assert.deepEqual(noInternal.nodes.map(node => node.key), ['folder:external:/elsewhere/tool'])
  assert.equal(findNode(noInternal.nodes, 'folder:root'), undefined)
})

test('文件夹树:根路径与空 cwd 约定、缺失 cwd 进入其他', () => {
  const rootSlash = scanGroupTree({
    workspace: '/',
    suggestions: [
      suggestion('root', { options: { cwd: '/' } }),
      suggestion('app', { options: { cwd: '/app' } }),
      suggestion('deep', { options: { cwd: '/srv/app' } }),
    ],
  }, { language: false, folder: true })
  assert.deepEqual(rootSlash.nodes.map(node => node.label), ['项目根目录'])
  assert.deepEqual(findNode(rootSlash.nodes, 'folder:root').suggestions.map(item => item.key), ['root'])
  assert.deepEqual(findNode(rootSlash.nodes, 'folder:relative:srv/app').suggestions.map(item => item.key), ['deep'])

  const empty = scanGroupTree({
    workspace: '/work/repo',
    suggestions: [
      suggestion('no-options', { options: undefined }),
      suggestion('no-cwd', { options: {} }),
      suggestion('null-cwd', { options: { cwd: null } }),
      suggestion('empty-cwd', { options: { cwd: '   ' } }),
      suggestion('boolean-cwd', { options: { cwd: false } }),
      suggestion('folder-token', { options: { cwd: '${workspaceFolder}' } }),
    ],
  }, { language: false, folder: true })
  assert.deepEqual(empty.nodes.map(node => node.label), ['项目根目录', '其他'])
  assert.deepEqual(findNode(empty.nodes, 'folder:root').suggestions.map(item => item.key), [
    'null-cwd', 'empty-cwd', 'folder-token',
  ])
  assert.deepEqual(findNode(empty.nodes, 'folder:other').suggestions.map(item => item.key), [
    'no-options', 'no-cwd', 'boolean-cwd',
  ])
})

test('筛选先于建树:计数与选择范围只覆盖当前筛选,节点键保持稳定', () => {
  const result = {
    workspace: '/work/repo',
    suggestions: [
      suggestion('node-web', { kind: 'node', label: 'web dev', options: { cwd: '/work/repo/apps/web' } }),
      suggestion('python-api', { kind: 'python', label: 'api dev', options: { cwd: '/work/repo/apps/api' } }),
      suggestion('node-api', { kind: 'node', label: 'api build', options: { cwd: '/work/repo/apps/api' } }),
      suggestion('unknown-root', { kind: '', label: 'root task', options: { cwd: '' } }),
    ],
  }
  const all = scanGroupTree(result)
  const filtered = scanGroupTree(result, { query: 'API' })
  assert.deepEqual(filtered.suggestions.map(item => item.key), ['python-api', 'node-api'])
  assert.deepEqual(filtered.nodes.map(node => node.kind), ['node', 'python'])
  assert.equal(findNode(filtered.nodes, 'language:node').count, 1)
  assert.equal(findNode(filtered.nodes, 'language:python').count, 1)
  assert.deepEqual(findNode(filtered.nodes, 'language:node/folder:relative:apps/api').suggestions.map(item => item.key), ['node-api'])
  assert.deepEqual(findNode(all.nodes, 'language:node/folder:relative:apps/api').selectableKeys, ['node-api'])
  assert.equal(findNode(filtered.nodes, 'language:node/folder:relative:apps').count, 1)
  assert.equal(findNode(filtered.nodes, 'language:node/folder:root').count, 1)
  assert.equal(findNode(filtered.nodes, 'language:node/folder:relative:apps/web'), undefined)

  const byLocation = scanGroupTree(result, { query: '子目录 apps/web' })
  assert.deepEqual(byLocation.suggestions.map(item => item.key), ['node-web'])
  const byRootLabel = scanGroupTree(result, { query: '项目根目录' })
  assert.deepEqual(byRootLabel.suggestions.map(item => item.key), ['unknown-root'])

  const languageOnly = scanGroupTree(result, { query: 'API', folder: false })
  assert.deepEqual(findNode(languageOnly.nodes, 'language:node').suggestions.map(item => item.key), ['node-api'])
  assert.deepEqual(findNode(languageOnly.nodes, 'language:python').suggestions.map(item => item.key), ['python-api'])

  const folderOnly = scanGroupTree(result, { query: 'API', language: false })
  assert.deepEqual(findNode(folderOnly.nodes, 'folder:relative:apps/api').suggestions.map(item => item.key), [
    'python-api', 'node-api',
  ])
  assert.deepEqual(scanGroupTree(result, { query: 'no-such' }).nodes, [])
  assert.deepEqual(scanGroupTree(null, { query: 'node' }).nodes, [])
  assert.deepEqual(scanGroupTree(result, { query: 'no-such' }).suggestions, [])
})

test('组级选择:排除已在看板与无效项,范围含折叠后代,三态由选定集合推导', () => {
  const result = {
    workspace: '/work/repo',
    suggestions: [
      suggestion('node-root', { kind: 'node' }),
      suggestion('node-web', { kind: 'node', options: { cwd: '/work/repo/apps/web' } }),
      suggestion('node-existing', { kind: 'node', existing: true, options: { cwd: '/work/repo/apps/web' } }),
      suggestion('node-no-key', { key: undefined, kind: 'node' }),
      suggestion('node-dup-a', { key: 'dup', kind: 'node', options: { cwd: '/work/repo/apps/api' } }),
      suggestion('node-dup-b', { key: 'dup', kind: 'node', options: { cwd: '/work/repo/apps/api' } }),
    ],
  }
  const { nodes } = scanGroupTree(result)
  const node = findNode(nodes, 'language:node')
  assert.equal(node.count, 6)
  assert.deepEqual(node.selectableKeys.slice().sort(), ['dup', 'node-root', 'node-web'])
  assert.deepEqual(scanGroupSelection(node, new Set()), {
    selectableCount: 3, selectedCount: 0, allSelected: false, someSelected: false,
  })
  assert.deepEqual(scanGroupSelection(node, new Set(['node-root'])), {
    selectableCount: 3, selectedCount: 1, allSelected: false, someSelected: true,
  })
  assert.deepEqual(scanGroupSelection(node, new Set(['node-root', 'node-web', 'dup', 'not-in-group'])), {
    selectableCount: 3, selectedCount: 3, allSelected: true, someSelected: true,
  })
  const web = findNode(nodes, 'language:node/folder:relative:apps/web')
  assert.equal(web.count, 2)
  assert.deepEqual(web.selectableKeys, ['node-web'])
  const existingOnly = {
    workspace: '/work/repo',
    suggestions: [suggestion('existing', { existing: true })],
  }
  const existingTree = scanGroupTree(existingOnly)
  const existingGroup = findNode(existingTree.nodes, 'language:node')
  assert.equal(existingGroup.count, 1)
  assert.deepEqual(existingGroup.selectableKeys, [])
  assert.deepEqual(scanGroupSelection(existingGroup, new Set()), {
    selectableCount: 0, selectedCount: 0, allSelected: false, someSelected: false,
  })
  const filtered = scanGroupTree(result, { query: 'web' })
  assert.deepEqual(findNode(filtered.nodes, 'language:node').selectableKeys, ['node-web'])
  const onlyExisting = scanGroupTree(result, { query: 'existing' })
  assert.deepEqual(onlyExisting.suggestions.map(item => item.key), ['node-existing'])
  assert.deepEqual(onlyExisting.nodes.map(node => node.key), ['language:node'])
  assert.deepEqual(findNode(onlyExisting.nodes, 'language:node').selectableKeys, [])
})

test('树形分组:大结果在四种开关组合下均完整呈现且每条只出现一次', () => {
  const workspace = '/work/repo'
  const suggestions = Array.from({ length: 5000 }, (_, index) => suggestion(`key-${index}`, {
    kind: index % 3 === 0 ? 'node' : index % 3 === 1 ? 'python' : 'rust',
    options: {
      cwd: index % 17 === 0
        ? null
        : `/work/repo/${index % 5 === 0 ? 'apps' : `tools/${index % 7}`}/item-${index % 20}`,
    },
  }))
  const result = { workspace, suggestions }
  const combinations = [
    { language: true, folder: true },
    { language: true, folder: false },
    { language: false, folder: true },
    { language: false, folder: false },
  ]
  for (const options of combinations) {
    const tree = scanGroupTree(result, options)
    assert.equal(tree.suggestions.length, suggestions.length)
    assert.equal(new Set(tree.suggestions.map(item => item.key)).size, suggestions.length)
    if (tree.nodes.length > 0) {
      const keys = allKeys(tree.nodes)
      assert.equal(keys.length, suggestions.length)
      assert.deepEqual(keys.sort(), suggestions.map(item => item.key).sort())
      for (const node of tree.nodes) countSummary(node)
      assert.equal(tree.nodes.reduce((total, node) => total + node.count, 0), suggestions.length)
    } else {
      assert.deepEqual(tree.suggestions.map(item => item.key), suggestions.map(item => item.key))
    }
  }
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
})

test('语言分组标签:已知类型顺序、未登记类型原名与重名消歧保持', () => {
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
  const { nodes } = scanGroupTree(result, { language: true, folder: false })
  assert.deepEqual(nodes.map(node => node.kind), [...known, 'zig', 'cobol', 'unknown'])
  assert.deepEqual(nodes.map(node => node.label), [
    ...Object.values(SCAN_KIND_LABELS),
    'zig',
    'cobol',
    '其他',
  ])
  assert.deepEqual(findNode(nodes, 'language:zig').suggestions.map(item => item.key), ['zig-1', 'zig-2'])
  assert.deepEqual(findNode(nodes, 'language:unknown').suggestions.map(item => item.key), [
    'no-kind', 'empty-kind', 'number-kind', 'literal-unknown',
  ])
  assert.equal(scanGroupTree({
    suggestions: [suggestion('odd', { kind: 'toString' })],
  }, { language: true, folder: false }).nodes[0].label, 'toString')
  const collisions = scanGroupTree({
    suggestions: [
      suggestion('known-node', { kind: 'node' }),
      suggestion('label-node', { kind: 'Node.js' }),
      suggestion('label-other', { kind: '其他' }),
      suggestion('missing-kind', { kind: undefined }),
    ],
  }, { language: true, folder: false })
  assert.deepEqual(collisions.nodes.map(node => node.label), ['Node.js', 'Node.js（Node.js）', '其他', '其他（未识别）'])
  assert.equal(new Set(collisions.nodes.map(node => node.key)).size, collisions.nodes.length)
  assert.equal(new Set(collisions.nodes.map(node => node.label)).size, collisions.nodes.length)
})
