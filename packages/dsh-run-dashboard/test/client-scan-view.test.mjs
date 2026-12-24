// 自动识别项目:纯逻辑(默认勾选/分组/状态与失败文案)与编辑器渲染。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  SCAN_KIND_LABELS,
  defaultSelectedKeys,
  scanAllSelected,
  scanAllSelectedKeys,
  scanCommandPreview,
  scanFailureText,
  scanFilterGroups,
  scanGroups,
  scanImportFailureText,
  scanLocationLabel,
  scanProgressText,
  scanRetryFailureText,
  scanSelectableKeys,
  scanStatusText,
  scanVisibleSelectableKeys,
  selectedKeysAfterRescan,
} from '../src/model/scan-view.js'
import { createEditorView } from '../src/client-editor-view.js'
import { openedState } from '../src/editor-page.js'
import { enableAct, installDom, loadReact, loadReactDom, settleOnce } from './helpers/real-dom.mjs'

// ---------- 纯逻辑 ----------

test('扫描类型标签:已知类型有中文标签,未知类型原样兜底', () => {
  assert.deepEqual(Object.keys(SCAN_KIND_LABELS), [
    'node', 'deno', 'python', 'go', 'rust', 'java', 'dotnet', 'php', 'ruby', 'elixir', 'scala', 'dart', 'swift',
  ])
  assert.equal(SCAN_KIND_LABELS.node, 'Node.js')
  assert.equal(SCAN_KIND_LABELS.java, 'Java / Kotlin（Spring Boot）')
  assert.equal(SCAN_KIND_LABELS.dart, 'Dart / Flutter')
  const groups = scanGroups({ suggestions: [{ key: 'x', kind: 'zig' }] })
  assert.deepEqual(groups.map(group => [group.kind, group.label]), [['zig', 'zig']])
})

test('默认勾选:已存在与明确未选的不选,缺字段默认选,空值安全', () => {
  const result = {
    suggestions: [
      { key: 'a' },
      { key: 'b', existing: true },
      { key: 'c', selected: false },
      { key: 'd', existing: false, selected: true },
      { key: 'e', existing: true, selected: true },
      { key: 'a' },
      { label: '缺 key' },
      null,
    ],
  }
  assert.deepEqual(defaultSelectedKeys(result), ['a', 'd'])
  assert.deepEqual(defaultSelectedKeys(null), [])
  assert.deepEqual(defaultSelectedKeys({ suggestions: null }), [])
  assert.deepEqual(defaultSelectedKeys({}), [])
})

test('分组:已知类型固定顺序,未登记类型其次,其他兜底最后且保持组内顺序', () => {
  const result = {
    suggestions: [
      { key: 'py-1', kind: 'python' },
      { key: 'go-1', kind: 'go' },
      { key: 'node-1', kind: 'node' },
      { key: 'zig-1', kind: 'zig' },
      { key: 'node-2', kind: 'node' },
      { key: 'zig-2', kind: 'zig' },
      { key: 'no-kind' },
      { key: 'unknown-2', kind: 'cobol' },
    ],
  }
  const groups = scanGroups(result)
  assert.deepEqual(groups.map(group => group.kind), ['node', 'python', 'go', 'zig', 'cobol', 'unknown'])
  assert.deepEqual(groups.find(group => group.kind === 'node').suggestions.map(item => item.key), ['node-1', 'node-2'])
  assert.deepEqual(groups.find(group => group.kind === 'zig').suggestions.map(item => item.key), ['zig-1', 'zig-2'])
  assert.equal(groups.find(group => group.kind === 'unknown').label, '其他')
  assert.deepEqual(scanGroups(null), [])
  assert.deepEqual(scanGroups({ suggestions: [] }), [])
  assert.deepEqual(scanGroups({ suggestions: [null, 'x'] }), [])
})

test('分组:固定顺序覆盖全部已知类型', () => {
  const kinds = Object.keys(SCAN_KIND_LABELS).reverse()
  const groups = scanGroups({ suggestions: kinds.map(kind => ({ key: kind, kind })) })
  assert.deepEqual(groups.map(group => group.kind), Object.keys(SCAN_KIND_LABELS))
  assert.deepEqual(groups.map(group => group.label), Object.values(SCAN_KIND_LABELS))
})

test('状态文案:统计可添加与已选,已在看板中单列,截断时追加说明,空值安全', () => {
  const result = { suggestions: [{ key: 'a' }, { key: 'b' }], truncated: false }
  assert.equal(scanStatusText(result, 1), '找到 2 个可添加的运行方式 · 已选 1 个')
  assert.equal(scanStatusText({
    suggestions: [{ key: 'a' }, { key: 'b', existing: true }],
    truncated: true,
  }, 1), '找到 1 个可添加的运行方式 · 已选 1 个 · 1 个已在看板中 · 结果被截断，已省略部分工程')
  assert.equal(scanStatusText(null, undefined), '没有识别到可运行的脚本或启动入口')
  assert.equal(scanStatusText({ suggestions: [] }, -1), '没有识别到可运行的脚本或启动入口')
})

test('状态文案:诊断提示只在对应计数大于零时追加,缺失字段保持原样', () => {
  const base = { suggestions: [{ key: 'a' }], truncated: false }
  const plain = '找到 1 个可添加的运行方式 · 已选 1 个'
  assert.equal(scanStatusText(base, 1), plain, '没有 diagnostics 时保持原样')
  assert.equal(scanStatusText({ ...base, diagnostics: {} }, 1), plain, '字段缺失保持原样')
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 0, oversizedManifests: 0, incompleteEntryProbes: 0 } }, 1), plain)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 2, unreadableManifests: 0, oversizedManifests: 0 } }, 1),
    `${plain} · 部分目录或清单无法读取`)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 1, oversizedManifests: 0 } }, 1),
    `${plain} · 部分目录或清单无法读取`)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 0, oversizedManifests: 3 } }, 1),
    `${plain} · 部分清单超出大小上限`)
  assert.equal(scanStatusText({
    ...base,
    truncated: true,
    diagnostics: { unreadableDirs: 1, unreadableManifests: 1, oversizedManifests: 1, incompleteEntryProbes: 2 },
  }, 1), `${plain} · 结果被截断，已省略部分工程 · 部分目录或清单无法读取 · 部分清单超出大小上限 · 部分工程的入口探测未完成`)
  assert.equal(scanStatusText({ ...base, diagnostics: null }, 1), plain)
})

test('状态文案:入口探测未完成单独提示,不与结果截断混淆', () => {
  const base = { suggestions: [{ key: 'a' }], truncated: false }
  const plain = '找到 1 个可添加的运行方式 · 已选 1 个'
  assert.equal(scanStatusText({ ...base, diagnostics: { incompleteEntryProbes: 0 } }, 1), plain, '入口探测计数为 0 不追加')
  const incomplete = scanStatusText({ ...base, diagnostics: { incompleteEntryProbes: 3 } }, 1)
  assert.equal(incomplete, `${plain} · 部分工程的入口探测未完成`)
  assert.equal(incomplete.includes('结果被截断'), false, '入口未探测完不代表结果被截断')
  assert.equal(
    scanStatusText({ ...base, truncated: true, diagnostics: { incompleteEntryProbes: 3 } }, 1),
    `${plain} · 结果被截断，已省略部分工程 · 部分工程的入口探测未完成`,
    '结果截断与入口探测未完成可以同时出现',
  )
})

test('筛选:label、命令、参数、来源与类型中文名大小写不敏感,空查询保持原有分组', () => {
  const result = {
    suggestions: [
      { key: 'a', kind: 'node', label: 'App', command: 'npm', args: ['run', 'dev', '--name', 'a b'], source: 'package.json', existing: false },
      { key: 'b', kind: 'java', label: '服务', command: 'java', args: ['-jar', 'app.jar'], source: 'pom.xml', existing: false },
      { key: 'c', kind: 'zig', label: 'Tool', command: 'zig', args: ['build'], source: 'build.zig', existing: true },
      { key: 'd', kind: 'dotnet', label: 'Web', command: 'dotnet', args: ['run'], source: 'Web.csproj', existing: false },
    ],
  }
  assert.deepEqual(scanFilterGroups(result, ' ').map(group => group.kind), ['node', 'java', 'dotnet', 'zig'])
  assert.deepEqual(scanFilterGroups(result, 'NPM').map(group => group.kind), ['node'])
  assert.deepEqual(scanFilterGroups(result, 'a b').flatMap(group => group.suggestions).map(item => item.key), ['a'])
  assert.deepEqual(scanFilterGroups(result, 'npm run dev --name "a b"').flatMap(group => group.suggestions).map(item => item.key), ['a'],
    '命令预览口径也参与筛选')
  assert.deepEqual(scanFilterGroups(result, 'dotnet').map(group => group.kind), ['dotnet'])
  assert.deepEqual(scanFilterGroups(result, 'PACKAGE.JSON').flatMap(group => group.suggestions).map(item => item.key), ['a'])
  assert.deepEqual(scanFilterGroups(result, 'spring boot').map(group => group.kind), ['java'])
  assert.deepEqual(scanFilterGroups(result, '服务').map(group => group.kind), ['java'])
  assert.deepEqual(scanFilterGroups(result, 'zig').flatMap(group => group.suggestions).map(item => item.key), ['c'])
  assert.deepEqual(scanFilterGroups(result, 'no-such'), [])
  assert.deepEqual(scanFilterGroups(null, 'node'), [])
})

test('筛选:位置文案参与搜索,项目根目录与子目录都可命中', () => {
  const result = {
    workspace: '/work/a',
    suggestions: [
      { key: 'node:app', kind: 'node', label: 'App', command: 'npm', args: ['run', 'dev'], source: 'package.json', options: { cwd: '/work/a/app' }, existing: false },
      { key: 'py:api', kind: 'python', label: 'API', command: 'uvicorn', args: ['main:app'], source: 'pyproject.toml', options: { cwd: '/work/a/api' }, existing: false },
      { key: 'go:root', kind: 'go', label: 'Root', command: 'go', args: ['run', '.'], source: 'go.mod', options: { cwd: '${workspaceFolder}' }, existing: false },
    ],
  }
  assert.deepEqual(
    scanFilterGroups(result, '子目录 app').flatMap(group => group.suggestions).map(item => item.key),
    ['node:app'],
    '子目录定位可参与筛选,且不依赖名称或命令字段',
  )
  assert.deepEqual(
    scanFilterGroups(result, '子目录 api').flatMap(group => group.suggestions).map(item => item.key),
    ['py:api'],
  )
  assert.deepEqual(
    scanFilterGroups(result, '项目根目录').flatMap(group => group.suggestions).map(item => item.key),
    ['go:root'],
  )
})

test('重扫选择:仍可新增项保留上次选择,新 key 才用默认规则', () => {
  const previous = {
    suggestions: [
      { key: 'kept-on', existing: false },
      { key: 'kept-off', existing: false },
      { key: 'became-existing', existing: false },
      { key: 'was-existing', existing: true },
      { key: 'removed', existing: false },
    ],
  }
  const next = {
    suggestions: [
      { key: 'kept-on', existing: false, selected: false },
      { key: 'kept-off', existing: false, selected: true },
      { key: 'became-existing', existing: true, selected: true },
      { key: 'was-existing', existing: false, selected: true },
      { key: 'new-on', existing: false },
      { key: 'new-off', existing: false, selected: false },
    ],
  }
  assert.deepEqual(selectedKeysAfterRescan(previous, new Set(['kept-on', 'removed']), next),
    ['kept-on', 'was-existing', 'new-on'])
  assert.deepEqual(selectedKeysAfterRescan(previous, ['kept-on'], next),
    ['kept-on', 'was-existing', 'new-on'])
  assert.deepEqual(selectedKeysAfterRescan(null, null, next),
    ['kept-off', 'was-existing', 'new-on'])
  assert.deepEqual(selectedKeysAfterRescan(previous, new Set(['kept-off', 'became-existing', 'was-existing']), next),
    ['kept-off', 'was-existing', 'new-on'], '变为已存在或不在新结果中的 key 不参与')
})

test('命令预览:使用 argument-line 的引号口径,命令本身带空格也保持边界', () => {
  assert.equal(scanCommandPreview({ command: 'npm', args: ['run', 'dev', '--name', 'a b'] }),
    'npm run dev --name "a b"')
  assert.equal(scanCommandPreview({ command: 'C:\\Program Files\\tool.exe', args: ['say "hi"', ''] }),
    '"C:\\Program Files\\tool.exe" "say \\"hi\\"" ""')
  assert.equal(scanCommandPreview(null), '')
})

test('识别进度文案:根目录、子目录、秒数取整与非法字段回退', () => {
  assert.equal(
    scanProgressText({ dir: '', scannedDirs: 0, discovered: 0, elapsedMs: 0 }),
    '正在查看：项目根目录 · 已查看 0 个目录 · 已发现 0 个运行方式 · 已用时 0 秒',
  )
  assert.equal(
    scanProgressText({ dir: 'apps/web', scannedDirs: 12, discovered: 3, elapsedMs: 1999 }),
    '正在查看：子目录 apps/web · 已查看 12 个目录 · 已发现 3 个运行方式 · 已用时 1 秒',
  )
  assert.equal(
    scanProgressText({ dir: 'apps/web', scannedDirs: 2.9, discovered: 7.8, elapsedMs: 1500 }),
    '正在查看：子目录 apps/web · 已查看 2 个目录 · 已发现 7 个运行方式 · 已用时 1 秒',
  )
  const empty = '正在查看：项目根目录 · 已查看 0 个目录 · 已发现 0 个运行方式 · 已用时 0 秒'
  assert.equal(scanProgressText(null), empty)
  assert.equal(scanProgressText({ dir: '/outside/project', scannedDirs: -3, discovered: '9', elapsedMs: '1500' }), empty)
  assert.equal(scanProgressText({ dir: 42, scannedDirs: Number.NaN, discovered: Number.POSITIVE_INFINITY, elapsedMs: -1 }), empty)
})

test('状态文案:筛选显示当前数量与隐藏已选,全部已存在和无可添加有专属文案', () => {
  const result = { suggestions: [{ key: 'a' }], truncated: true }
  const plain = '找到 1 个可添加的运行方式 · 已选 1 个 · 结果被截断，已省略部分工程'
  assert.equal(scanStatusText(result, 1), plain)
  assert.equal(scanStatusText(result, 1, { filterActive: true, visibleCount: 1 }), `${plain} · 当前显示 1 个`)
  assert.equal(scanStatusText({ suggestions: [{ key: 'a' }, { key: 'b' }, { key: 'c', existing: true }] }, 2, {
    filterActive: true, visibleCount: 1, hiddenSelectedCount: 1,
  }), '找到 2 个可添加的运行方式 · 已选 2 个 · 另有 1 个已选项未显示 · 1 个已在看板中 · 当前显示 1 个')
  assert.equal(scanStatusText({ suggestions: [{ key: 'a', existing: true }, { key: 'b', existing: true }] }, 0),
    '这些运行方式都已在运行看板中')
  assert.equal(scanStatusText({ suggestions: [{ label: '缺 key' }] }, 0), '没有可添加的运行方式')
})

test('全选:只取未存在项的 key,全部选中判定忽略已存在项', () => {
  const result = {
    suggestions: [
      { key: 'a' },
      { key: 'b', existing: true },
      { key: 'c', selected: false },
      { key: 'a' },
      { key: 'd', existing: false },
      { label: '缺 key' },
    ],
  }
  assert.deepEqual(scanSelectableKeys(result), ['a', 'c', 'd'])
  assert.deepEqual(scanSelectableKeys(null), [])
  assert.equal(scanAllSelected(result, new Set(['a', 'c'])), false)
  assert.equal(scanAllSelected(result, new Set(['a', 'c', 'd'])), true)
  assert.equal(scanAllSelected(result, new Set(['a', 'c', 'd', 'b'])), true, '已存在项不参与判定')
  assert.equal(scanAllSelected(result, ['a', 'c', 'd']), true)
  assert.equal(scanAllSelected({ suggestions: [{ key: 'b', existing: true }] }, new Set(['b'])), false, '无可选时不算全选')
  assert.equal(scanAllSelectedKeys(['a', 'c'], new Set(['a', 'b'])), false)
  assert.equal(scanAllSelectedKeys(['a', 'c'], new Set(['a', 'b', 'c'])), true)
  const filtered = { suggestions: [{ key: 'a', label: 'alpha' }, { key: 'b', label: 'beta' }, { key: 'c', label: 'gamma' }] }
  assert.deepEqual(scanVisibleSelectableKeys(filtered, 'be'), ['b'], '筛选后全选只看当前显示项')
  assert.deepEqual(scanVisibleSelectableKeys(filtered, ''), ['a', 'b', 'c'], '未筛选时作用于全部可添加项')
})

test('位置文案:项目根目录、子目录与外部路径可读', () => {
  const workspace = '/work/a'
  assert.equal(scanLocationLabel(workspace, null), '项目根目录')
  assert.equal(scanLocationLabel(workspace, ''), '项目根目录')
  assert.equal(scanLocationLabel(workspace, workspace), '项目根目录')
  assert.equal(scanLocationLabel(workspace, '${workspaceFolder}'), '项目根目录')
  assert.equal(scanLocationLabel(workspace, `${workspace}/`), '项目根目录')
  assert.equal(scanLocationLabel(workspace, '/work/a/app'), '子目录 app')
  assert.equal(scanLocationLabel(workspace, '${workspaceFolder}/sub'), '子目录 sub')
  assert.equal(scanLocationLabel(workspace, 'sub'), '子目录 sub')
  assert.equal(scanLocationLabel('C:\\work\\a', 'C:\\work\\a\\sub'), '子目录 sub')
  assert.equal(scanLocationLabel(workspace, '/other/app'), '/other/app')
})

test('导入失败文案:常见原因映射为可读中文,未知原因带原因与代号', () => {
  assert.equal(scanImportFailureText({ code: 'scan-selection-changed' }), '添加失败：识别结果已变化，请重新识别')
  assert.equal(scanImportFailureText({ code: 'label-taken' }), '添加失败：配置名冲突，请重新识别')
  assert.equal(scanImportFailureText({ reason: 'label-taken' }), '添加失败：配置名冲突，请重新识别')
  for (const code of ['config/conflict', 'config/externally-modified', 'config/stale-revision']) {
    assert.equal(scanImportFailureText({ code }), '添加失败：配置已被其他修改，请重新打开编辑器后再试')
  }
  assert.equal(scanImportFailureText({ code: 'other-code', reason: '磁盘已满' }), '添加失败：other-code / 磁盘已满')
  assert.equal(scanImportFailureText({ reason: '磁盘已满' }), '添加失败：磁盘已满')
  assert.equal(scanImportFailureText(null), '添加失败，请重试')
  assert.notEqual(scanImportFailureText({}), '')
})

test('导入失败文案:部分写入带已添加数量,常见代号不原样展示', () => {
  assert.equal(scanImportFailureText({ ok: false, code: 'label-taken', reason: 'label-taken', added: 2, skipped: 1 }),
    '添加失败：已添加 2 条，剩余配置未写入：配置名冲突，请重新识别')
  assert.equal(scanImportFailureText({ ok: false, code: 'config/corrupted', reason: 'disk-error', added: 1 }),
    '添加失败：已添加 1 条，剩余配置未写入：配置文件损坏，请修复后重试')
  assert.equal(scanImportFailureText({ ok: false, code: 'label-taken', added: 0 }), '添加失败：配置名冲突，请重新识别')
  assert.equal(scanImportFailureText({ code: 'workspace/unavailable', reason: 'no-workspace' }),
    '添加失败：工作区不可用，请重新打开工作区后再试')
  assert.equal(scanImportFailureText({ code: 'config/invalid', reason: 'keys-required' }),
    '添加失败：没有可添加的运行方式，请重新选择')
})

test('导入失败文案:回滚失败/文件不一致/保留外部内容追加明确提示', () => {
  const restore = '文件可能未完全恢复，请重新打开编辑器核对/重新加载'
  const external = '检测到外部修改，已保留外部内容'
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true }),
    `添加失败：配置名冲突，请重新识别。${restore}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', inconsistent: true }),
    `添加失败：配置名冲突，请重新识别。${restore}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', keptExternal: true }),
    `添加失败：配置名冲突，请重新识别。${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true, inconsistent: true, keptExternal: true }),
    `添加失败：配置名冲突，请重新识别。${restore}；${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true, keptExternal: true, added: 1, skipped: 1 }),
    `添加失败：已添加 1 条，剩余配置未写入：配置名冲突，请重新识别。${restore}；${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: false, inconsistent: false, keptExternal: false }),
    '添加失败：配置名冲突，请重新识别', '标志为假时不改变原文案')
})

test('扫描失败文案:常见代号映射中文,未知原因保留详情', () => {
  for (const [code, expected] of [
    ['workspace/unavailable', '工作区不可用'],
    ['store/corrupted', '运行记录文件损坏'],
    ['config/corrupted', '配置文件损坏'],
    ['config/invalid', '配置数据无效'],
    ['internal', '识别过程出错'],
    ['network', '网络请求失败'],
  ]) {
    const text = scanFailureText({ ok: false, code, reason: 'unknown-detail' })
    assert.match(text, /^识别失败：/)
    assert.match(text, new RegExp(expected))
    assert.equal(text.includes(code), false, '不展示内部代号')
  }
  assert.match(scanFailureText({ code: 'config/corrupted', reason: 'tasks-file-missing' }), /任务文件缺失/)
  assert.match(scanFailureText({ code: 'workspace/unavailable', reason: 'no-workspace' }), /工作区不可用/)
  assert.match(scanFailureText({ code: 'config/conflict' }), /配置已被其他修改/)
  assert.equal(scanFailureText({ code: 'internal' }), '识别失败：识别过程出错，请重试')
  assert.equal(scanFailureText({ code: 'weird/code', reason: '磁盘不可读' }), '识别失败：磁盘不可读 / weird/code')
  assert.equal(scanFailureText({ code: 'only-code' }), '识别失败：only-code')
  assert.equal(scanFailureText(null), '识别失败，请重试')
  assert.notEqual(scanFailureText({}), '')
  assert.equal(scanRetryFailureText({ code: 'network', reason: 'timeout' }), '重新识别失败，仍显示上次结果：网络请求失败，请检查连接后重试')
  assert.equal(scanRetryFailureText(null), '重新识别失败，仍显示上次结果：请重试')
})

// ---------- 渲染 ----------

let shared = null
let root = null

function domRig() {
  if (shared === null) {
    enableAct()
    const dom = installDom()
    shared = { dom, React: loadReact(), ReactDOMClient: loadReactDom() }
  }
  return shared
}

async function unmount() {
  const current = root
  root = null
  if (current === null) return
  await shared.React.act(async () => {
    current.instance.unmount()
  })
  current.container.remove()
}

function buildState(patch = {}) {
  const state = {
    ...openedState({
      workspace: { id: 'w1', path: '/work/a', title: '工作区' },
      configs: [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }],
      groups: [],
      targets: [{ targetId: 't-local', name: '本地', type: 'local' }],
      base: null,
      revision: 3,
      writable: true,
    }, { mode: 'edit' }),
    selectedId: 'cfg-a',
    mode: 'edit',
    ...patch,
  }
  return state
}

async function mountEditor() {
  const { dom, React, ReactDOMClient } = domRig()
  if (root !== null) await unmount()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const instance = ReactDOMClient.createRoot(container)
  root = { instance, container }
  const EditorView = createEditorView(React.createElement, {
    useState: React.useState,
    useEffect: React.useEffect,
    useRef: React.useRef,
    toolIcon: name => React.createElement('svg', { 'data-icon': name }),
  })
  const calls = []
  const render = async (state, override = {}) => {
    await React.act(async () => {
      instance.render(React.createElement(EditorView, {
        state,
        busy: false,
        onEdit: () => {},
        onSelect: () => {},
        onSave: () => {},
        onCancel: () => {},
        onDuplicate: () => {},
        onCreate: () => calls.push(['create']),
        onClose: () => calls.push(['close']),
        onScanOpen: () => calls.push(['scan-open']),
        onScanRescan: () => calls.push(['scan-rescan']),
        onScanClose: () => calls.push(['scan-close']),
        onScanToggle: (key, checked) => calls.push(['scan-toggle', key, checked]),
        onScanToggleAll: checked => calls.push(['scan-toggle-all', checked]),
        onScanFilter: value => calls.push(['scan-filter', value]),
        onScanImport: () => calls.push(['scan-import']),
        ...override,
      }))
    })
    await settleOnce(React, 6)
  }
  return { dom, React, container, calls, render, async dispose() { await unmount() } }
}

const scanResult = {
  ok: true,
  workspace: '/work/a',
  suggestions: [
    { key: 'node:app', kind: 'node', label: 'app', command: 'npm', args: ['run', 'dev', '--name', 'a b'], options: { cwd: '/work/a/app', env: {} }, source: 'package.json', existing: false, selected: true },
    { key: 'py:svc', kind: 'python', label: 'svc', command: 'uvicorn', args: ['main:app'], options: { cwd: '/work/a/svc' }, source: 'pyproject.toml', existing: false, selected: false },
    { key: 'node:old', kind: 'node', label: 'old', command: 'node', args: ['index.js'], options: { cwd: '' }, source: 'package.json', existing: true, selected: false, existingConfigId: 'cfg-a', existingLabel: '已有配置' },
  ],
  truncated: true,
  summary: {},
  limits: {},
}

const idleScan = (patch = {}) => ({
  loading: false,
  result: scanResult,
  selected: new Set(['node:app']),
  busy: false,
  error: null,
  ...patch,
})

const groupingScanResult = {
  ok: true,
  workspace: '/work/a',
  suggestions: [
    {
      key: 'node:root', kind: 'node', label: 'root', command: 'npm', args: ['start'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'node:old', kind: 'node', label: 'old', command: 'node', args: ['old.js'],
      options: { cwd: null }, source: 'package.json', existing: true, selected: false,
      existingConfigId: 'cfg-a', existingLabel: '已有配置',
    },
    {
      key: 'py:web', kind: 'python', label: 'web', command: 'uvicorn', args: ['main:app'],
      options: { cwd: '${workspaceFolder}/apps/web' }, source: 'pyproject.toml', existing: false, selected: false,
    },
    {
      key: 'go:ext', kind: 'go', label: 'tool', command: 'go', args: ['run', '.'],
      options: { cwd: '/outside/tool' }, source: 'go.mod', existing: false, selected: false,
    },
    {
      key: 'sh:missing', kind: '', label: 'script', command: 'sh', args: ['run.sh'],
      source: 'Makefile', existing: false, selected: false,
    },
    {
      key: 'sh:bad', kind: 'shell', label: 'bad', command: 'sh', args: ['bad.sh'],
      options: { cwd: 42 }, source: 'Makefile', existing: false, selected: false,
    },
  ],
  truncated: false,
  summary: {},
  limits: {},
}

test('扫描面板:分组、状态、勾选与禁用、命令与来源、按钮', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan() })
    const panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.ok(panel !== null, '扫描面板存在')
    assert.equal(panel.querySelector('.rd-editor__detail-title').textContent, '自动识别项目')
    assert.match(panel.textContent, /自动识别当前项目里可运行的脚本和启动入口/)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent,
      /找到 2 个可添加的运行方式 · 已选 1 个 · 1 个已在看板中 · 结果被截断，已省略部分工程/)
    assert.deepEqual([...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['node', 'python'])
    assert.equal(panel.querySelector('[data-scan-checkbox="node:app"]').checked, true)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').checked, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').disabled, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="node:old"]'), null, '已在看板中的行不渲染开关')
    assert.equal(panel.querySelector('[data-scan-key="node:old"]').classList.contains('rd-editor__scan-item--existing'), true)
    assert.match(panel.querySelector('[data-scan-key="node:old"]').textContent, /已在看板中/)
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /npm run dev/)
    assert.equal(panel.querySelector('[data-scan-key="node:app"] [data-role="scan-command"]').textContent,
      'npm run dev --name "a b"', '带空格参数按 argument-line 口径加引号')
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /运行命令/)
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /位置：子目录 app/)
    assert.match(panel.querySelector('[data-scan-key="node:old"]').textContent, /位置：项目根目录/)
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /来源：package\.json/)
    assert.equal(panel.querySelector('[data-role="scan-filter"]').placeholder, '搜索脚本名称、命令或目录')
    assert.equal(panel.querySelector('[data-role="scan-filter"]').parentElement,
      panel.querySelector('[data-role="scan-rescan"]').parentElement, '搜索与重新识别同一行')
    assert.equal(panel.querySelector('[data-role="scan-rescan"]').textContent, '重新识别')
    assert.equal(panel.querySelector('[data-role="scan-close"]').textContent, '暂不添加')
    assert.equal(panel.querySelector('[data-role="scan-import"]').textContent, '添加 1 个运行配置')
    assert.match(panel.querySelector('[data-role="scan-foot-hint"]').textContent, /缺少运行环境时可在配置里调整/)
    assert.equal(view.container.querySelector('.rd-editor__left').hasAttribute('inert'), true)
    assert.equal(view.container.querySelector('.rd-editor__right').hasAttribute('inert'), true)

    const click = async selector => {
      await view.React.act(async () => view.container.querySelector(selector).click())
    }
    await click('[data-scan-checkbox="py:svc"]')
    assert.deepEqual(view.calls.at(-1), ['scan-toggle', 'py:svc', true])
    const beforeDisabledClick = view.calls.length
    await view.React.act(async () => panel.querySelector('[data-scan-key="node:old"]').click())
    assert.equal(view.calls.length, beforeDisabledClick, '已在看板中的静态行不触发勾选')
    await click('[data-role="scan-rescan"]')
    assert.deepEqual(view.calls.at(-1), ['scan-rescan'])
    await click('[data-role="scan-import"]')
    assert.deepEqual(view.calls.at(-1), ['scan-import'])
    await click('[data-role="scan-close"]')
    assert.deepEqual(view.calls.at(-1), ['scan-close'])
  } finally {
    await view.dispose()
  }
})

test('扫描面板:筛选只影响显示,空匹配、清除恢复与全选文案', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ filter: '子目录 app' }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.deepEqual(
      [...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind),
      ['node'],
      '占位符承诺的目录搜索可命中位置为子目录 app 的条目',
    )
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, 1)
    assert.equal(panel.querySelector('[data-scan-key="node:app"]') !== null, true)

    await view.render(buildState(), { scan: idleScan({ filter: 'python' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    const filter = panel.querySelector('[data-role="scan-filter"]')
    assert.equal(filter.value, 'python')
    assert.equal(filter.getAttribute('aria-label'), '搜索脚本名称、命令或目录')
    assert.deepEqual([...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['python'])
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, 1)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /另有 1 个已选项未显示/)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /当前显示 1 个/)
    assert.equal(panel.querySelector('[data-role="scan-filter-scope"]').textContent, '全选只作用于当前显示项')
    assert.equal(panel.querySelector('[data-role="scan-import"]').textContent, '添加 1 个运行配置', '隐藏的已选项仍计入')
    assert.equal(panel.querySelector('[data-role="scan-toggle-all"]').textContent, '全选')
    await view.React.act(async () => panel.querySelector('[data-role="scan-toggle-all"]').click())
    assert.deepEqual(view.calls.at(-1), ['scan-toggle-all', true])

    await view.render(buildState(), { scan: idleScan({ filter: 'zzz' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelectorAll('[data-role="scan-group"]').length, 0)
    assert.match(panel.querySelector('[data-role="scan-empty"]').textContent, /没有符合条件的运行方式。清空搜索查看全部。/)
    assert.equal(panel.querySelector('[data-role="scan-manual"]'), null, '筛选无匹配时不显示手动新建按钮')
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /当前显示 0 个/)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /另有 1 个已选项未显示/)

    await view.render(buildState(), { scan: idleScan({ filter: '' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-empty"]'), null)
    assert.doesNotMatch(panel.querySelector('[data-role="scan-status"]').textContent, /当前显示|另有/)
    assert.deepEqual([...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['node', 'python'])
    assert.equal(panel.querySelector('[data-role="scan-filter-scope"]'), null)

    const input = panel.querySelector('[data-role="scan-filter"]')
    await view.React.act(async () => {
      Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, 'go')
      input.dispatchEvent(new view.dom.window.Event('input', { bubbles: true }))
    })
    assert.deepEqual(view.calls.at(-1), ['scan-filter', 'go'])

    await view.render(buildState(), { scan: idleScan({ loading: true, result: null, selected: new Set(), filter: 'go' }) })
    assert.equal(view.container.querySelector('[data-role="scan-filter"]').disabled, true)
  } finally {
    await view.dispose()
  }
})

test('扫描分组:默认按语言,可切到按目录并显示完整标签与计数', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const modeContainer = panel.querySelector('[role="group"][aria-label="分组方式"]')
    assert.ok(modeContainer !== null)
    let modes = [...modeContainer.querySelectorAll('[data-role="scan-group-mode"]')]
    assert.deepEqual(modes.map(node => [node.dataset.groupBy, node.textContent, node.getAttribute('aria-pressed')]), [
      ['language', '按语言', 'true'],
      ['directory', '按目录', 'false'],
    ])

    const labelsOf = currentPanel => [...currentPanel.querySelectorAll('[data-role="scan-group"] .rd-editor__scan-group-name')]
      .map(node => node.textContent)
    const countsOf = currentPanel => [...currentPanel.querySelectorAll('[data-role="scan-group"] [data-role="scan-group-count"]')]
      .map(node => Number(node.textContent))
    let groups = [...panel.querySelectorAll('[data-role="scan-group"]')]
    assert.deepEqual(groups.map(node => node.dataset.groupBy), ['language', 'language', 'language', 'language', 'language'])
    assert.deepEqual(groups.map(node => node.dataset.kind), ['node', 'python', 'go', 'shell', 'unknown'])
    assert.deepEqual(labelsOf(panel), ['Node.js', 'Python', 'Go', 'shell', '其他'])
    assert.deepEqual(countsOf(panel), [2, 1, 1, 1, 1])
    assert.equal(countsOf(panel).reduce((total, count) => total + count, 0), groupingScanResult.suggestions.length)

    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group-mode"][data-group-by="directory"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    modes = [...panel.querySelectorAll('[data-role="scan-group-mode"]')]
    assert.deepEqual(modes.map(node => node.getAttribute('aria-pressed')), ['false', 'true'])
    groups = [...panel.querySelectorAll('[data-role="scan-group"]')]
    assert.deepEqual(groups.map(node => node.dataset.groupBy), ['directory', 'directory', 'directory', 'directory'])
    assert.equal(groups.every(node => node.dataset.kind === undefined), true, '目录组不沿用语言 kind')
    assert.deepEqual(labelsOf(panel), ['项目根目录', '子目录 apps/web', '外部目录 /outside/tool', '其他'])
    assert.deepEqual(countsOf(panel), [2, 1, 1, 2])
    assert.equal(countsOf(panel).reduce((total, count) => total + count, 0), groupingScanResult.suggestions.length)
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, groupingScanResult.suggestions.length)
    assert.match(panel.querySelector('[data-role="scan-group"][data-group-key="directory:other"]').textContent, /位置：未分类/)
    assert.deepEqual(view.calls, [], '切换分组不触发扫描动作')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:折叠隐藏组内条目并保留计数,提示全选范围', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    let group = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    let toggle = group.querySelector('[data-role="scan-group-toggle"]')
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(toggle.getAttribute('aria-label'), 'Node.js，2 项')
    assert.equal(toggle.querySelector('.rd-editor__scan-group-arrow').getAttribute('aria-hidden'), 'true')
    let bodyId = toggle.getAttribute('aria-controls')
    let body = view.dom.document.getElementById(bodyId)
    assert.ok(body !== null)
    assert.equal(body.hidden, false)
    assert.equal(group.querySelectorAll('[data-role="scan-item"]').length, 2)

    await view.React.act(async () => toggle.click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    group = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    toggle = group.querySelector('[data-role="scan-group-toggle"]')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(group.querySelector('[data-role="scan-group-count"]').textContent, '2')
    body = view.dom.document.getElementById(toggle.getAttribute('aria-controls'))
    assert.equal(body.hidden, true)
    assert.equal(group.querySelectorAll('[data-role="scan-item"]').length, 0)
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, 4)
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')

    await view.React.act(async () => toggle.click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    group = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    toggle = group.querySelector('[data-role="scan-group-toggle"]')
    body = view.dom.document.getElementById(toggle.getAttribute('aria-controls'))
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(body.hidden, false)
    assert.equal(group.querySelectorAll('[data-role="scan-item"]').length, 2)
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]'), null)
  } finally {
    await view.dispose()
  }
})

test('扫描分组:筛选自动展开命中组,筛选期折叠在清空后恢复原状', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: scanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').click()
    })

    await view.render(buildState(), { scan: idleScan({ result: scanResult, filter: 'app' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    let nodeGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    let pythonGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
      '筛选命中时，筛选前折叠的组自动展开')
    assert.equal(nodeGroup.querySelector('[data-scan-key="node:app"]') !== null, true)
    assert.equal(pythonGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true')

    await view.React.act(async () => {
      pythonGroup.querySelector('[data-role="scan-group-toggle"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-group"][data-group-key="language:python"] [data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')

    await view.render(buildState(), { scan: idleScan({ result: scanResult, filter: 'python' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    pythonGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
    assert.equal(pythonGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
      '筛选文本变化后临时折叠重置')
    assert.equal(pythonGroup.querySelector('[data-scan-key="py:svc"]') !== null, true)

    await view.render(buildState(), { scan: idleScan({ result: scanResult, filter: '' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    nodeGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    pythonGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false',
      '清空筛选后恢复筛选前折叠')
    assert.equal(nodeGroup.querySelectorAll('[data-role="scan-item"]').length, 0)
    assert.equal(pythonGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
      '筛选期临时折叠不写回筛选前状态')
    assert.equal(pythonGroup.querySelectorAll('[data-role="scan-item"]').length, 1)
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:不同分组方式的折叠互不覆盖', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').click()
    })
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group-mode"][data-group-by="directory"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    let rootGroup = panel.querySelector('[data-role="scan-group"][data-group-key="directory:root"]')
    assert.equal(rootGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true')
    await view.React.act(async () => {
      rootGroup.querySelector('[data-role="scan-group-toggle"]').click()
    })

    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group-mode"][data-group-by="language"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group-mode"][data-group-by="directory"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    rootGroup = panel.querySelector('[data-role="scan-group"][data-group-key="directory:root"]')
    assert.equal(rootGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:关闭扫描清空折叠但保留分组方式', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group-mode"][data-group-by="directory"]').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group"][data-group-key="directory:root"] [data-role="scan-group-toggle"]').click()
    })
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]') !== null, true)

    await view.render(buildState(), { scan: null })
    assert.equal(view.container.querySelector('[data-role="editor-scan"]'), null)
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-group-mode"][data-group-by="directory"]').getAttribute('aria-pressed'), 'true')
    assert.equal([...panel.querySelectorAll('[data-role="scan-group-toggle"]')].every(node => node.getAttribute('aria-expanded') === 'true'), true)
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]'), null)
  } finally {
    await view.dispose()
  }
})

test('扫描分组:重新扫描保留仍存在组的折叠', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      panel.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').click()
    })
    assert.equal(panel.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')

    await view.render(buildState(), { scan: idleScan({ loading: true, result: null, selected: new Set() }) })
    await view.render(buildState(), { scan: idleScan({ result: { ...groupingScanResult, truncated: true }, selected: new Set() }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    const nodeGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-count"]').textContent, '2')
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')
  } finally {
    await view.dispose()
  }
})

test('扫描面板:loading、error、空结果与 busy 禁用', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ loading: true, result: null, selected: new Set() }) })
    assert.match(view.container.querySelector('[data-role="editor-scan"]').textContent, /正在识别项目里可运行的内容…/)
    assert.equal(view.container.querySelector('[data-role="scan-rescan"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-import"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-filter"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-close"]').disabled, false)
    assert.equal(view.container.querySelector('[data-role="scan-empty"]'), null)
    assert.equal(view.container.querySelector('[data-role="scan-progress"]'), null, 'loading 无 progress 时不渲染进度行')

    await view.render(buildState(), {
      scan: idleScan({
        loading: true,
        result: null,
        selected: new Set(),
        progress: { dir: 'apps/web', scannedDirs: 12, discovered: 3, elapsedMs: 1500 },
      }),
    })
    const progress = view.container.querySelector('[data-role="scan-progress"]')
    assert.ok(progress !== null, 'loading 且有 progress 时渲染进度行')
    assert.equal(
      progress.textContent,
      '正在查看：子目录 apps/web · 已查看 12 个目录 · 已发现 3 个运行方式 · 已用时 1 秒',
    )
    assert.equal(progress.getAttribute('role'), null, '进度行不设 live 角色')
    assert.equal(progress.getAttribute('aria-live'), null)
    assert.equal(progress.previousElementSibling, view.container.querySelector('[data-role="scan-status"]'),
      '进度行紧跟在状态行下方')

    await view.render(buildState(), {
      scan: idleScan({
        result: { suggestions: [] },
        selected: new Set(),
        progress: { dir: 'apps/web', scannedDirs: 12, discovered: 3, elapsedMs: 1500 },
      }),
    })
    assert.equal(view.container.querySelector('[data-role="scan-progress"]'), null, 'loading 结束后移除进度行')
    const empty = view.container.querySelector('[data-role="scan-empty"]')
    assert.match(empty.textContent, /没有识别到可运行的脚本或启动入口。可以关闭后手动新建配置。/)
    const manual = empty.querySelector('[data-role="scan-manual"]')
    assert.ok(manual !== null, '无结果时给出手动新建入口')
    await view.React.act(async () => manual.click())
    assert.deepEqual(view.calls.slice(-2), [['scan-close'], ['create']], '先关面板再进入新建草稿')

    await view.render(buildState(), {
      scan: idleScan({ result: { suggestions: [] }, selected: new Set(), filter: 'python' }),
    })
    const filteredEmpty = view.container.querySelector('[data-role="scan-empty"]')
    assert.match(
      filteredEmpty.textContent,
      /没有识别到可运行的脚本或启动入口。可以关闭后手动新建配置。/,
      '原本零结果再输入搜索词仍按无结果文案显示',
    )
    assert.doesNotMatch(filteredEmpty.textContent, /没有符合条件的运行方式/)
    assert.ok(filteredEmpty.querySelector('[data-role="scan-manual"]') !== null, '零结果筛选后仍保留手动新建')

    await view.render(buildState(), {
      scan: idleScan({
        result: { suggestions: [{ key: 'old-only', kind: 'node', label: 'old', command: 'node', args: ['a.js'], options: { cwd: '' }, source: 'package.json', existing: true }] },
        selected: new Set(),
      }),
    })
    assert.equal(view.container.querySelector('[data-role="scan-status"]').textContent, '这些运行方式都已在运行看板中')
    assert.equal(view.container.querySelector('[data-scan-checkbox="old-only"]'), null)

    await view.render(buildState(), { scan: idleScan({ result: null, selected: new Set(), error: '识别失败：磁盘不可读' }) })
    const alert = view.container.querySelector('[data-role="scan-error"]')
    assert.ok(alert !== null)
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.match(alert.textContent, /识别失败：磁盘不可读/)
    assert.equal(view.container.querySelector('[data-role="scan-status"]').textContent, '识别未完成，请查看下方原因')

    await view.render(buildState(), { scan: idleScan({ busy: true }) })
    for (const role of ['scan-rescan', 'scan-close', 'scan-import', 'scan-filter']) {
      assert.equal(view.container.querySelector(`[data-role="${role}"]`).disabled, true)
    }
    assert.equal(view.container.querySelector('[data-scan-checkbox="node:app"]').disabled, true)
  } finally {
    await view.dispose()
  }
})

test('扫描入口:标题栏与更多菜单共用禁用条件与原因', async () => {
  const view = await mountEditor()
  try {
    const scanButton = () => view.container.querySelector('[data-editor-action="scan"]')
    const entry = () => view.container.querySelector('[data-role="editor-scan-entry"]')
    const entryReason = () => view.container.querySelector('[data-role="editor-scan-entry-reason"]')
    await view.render(buildState({ dirty: true }))
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '先保存或取消当前修改再自动识别')
    assert.ok(scanButton().querySelector('[data-icon="search"]') !== null, '复用搜索图标')
    assert.equal(entry().textContent, '自动识别项目')
    assert.equal(entry().getAttribute('data-editor-action'), null, '文字入口不重复标题栏动作标识')
    assert.equal(entry().disabled, true)
    assert.equal(entryReason().textContent, '先保存或取消当前修改再自动识别')
    await view.React.act(async () => view.container.querySelector('[data-role="editor-list-more"]').click())
    const menuItem = view.container.querySelector('[data-action="scan"]')
    assert.ok(menuItem !== null, '更多菜单有扫描项')
    assert.equal(menuItem.disabled, true)
    assert.equal(menuItem.getAttribute('title'), '先保存或取消当前修改再自动识别')
    await view.React.act(async () => menuItem.click())
    assert.deepEqual(view.calls, [])

    await view.render(buildState({ dirty: false, readOnly: true }))
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '当前不可写')
    assert.equal(entry().disabled, true)
    assert.equal(entryReason().textContent, '当前不可写')

    await view.render(buildState(), { busy: true })
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '正在保存或处理当前修改，请稍候')
    assert.equal(entryReason().textContent, '正在保存或处理当前修改，请稍候')

    await view.render(buildState(), { scan: idleScan({ busy: true }) })
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '正在处理识别结果，请稍候')
    assert.equal(entryReason().textContent, '正在处理识别结果，请稍候')

    await view.render(buildState())
    assert.equal(scanButton().disabled, false)
    assert.equal(entry().disabled, false)
    assert.equal(entryReason(), null, '可用时不显示禁用原因')
    await view.React.act(async () => scanButton().click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
    await view.React.act(async () => entry().click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
  } finally {
    await view.dispose()
  }
})

test('入口:空配置编辑器不重复显示文字入口', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState({ configs: [], drafts: new Map(), selectedId: null, mode: 'create' }))
    assert.equal(view.container.querySelector('[data-role="editor-scan-entry"]'), null, '空配置没有行时不重复入口')
    assert.ok(view.container.querySelector('[data-editor-action="scan"]') !== null, '标题栏图标入口保留')
  } finally {
    await view.dispose()
  }
})

test('导入成功横幅:焦点、次按钮、完成关闭与错误/脏状态不叠加', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState({ importSuccess: 2 }))
    const banner = view.container.querySelector('[data-banner="import-success"]')
    assert.ok(banner !== null, '成功横幅存在')
    assert.equal(banner.getAttribute('role'), 'status')
    assert.match(banner.textContent,
      /已添加 2 个运行配置，并已自动保存。关闭此窗口后，在运行看板中选中配置，点击运行按钮即可启动。/)
    assert.equal(view.dom.window.document.activeElement, banner, '显示时焦点落到横幅')
    const done = banner.querySelector('[data-action="import-done"]')
    assert.equal(done.textContent, '完成')
    assert.equal(done.classList.contains('rd-button-primary'), false, '完成按钮不抢底栏主按钮')
    await view.React.act(async () => done.click())
    assert.deepEqual(view.calls.at(-1), ['close'])

    await view.render(buildState({ importSuccess: 2, saveError: { kind: 'internal', text: '保存失败' } }))
    assert.equal(view.container.querySelector('[data-banner="import-success"]'), null, '已有错误横幅不叠加成功')
    assert.ok(view.container.querySelector('[data-banner="internal"]') !== null)

    await view.render(buildState({ importSuccess: 2, dirty: true, saveError: { kind: 'internal', text: '保存失败' } }))
    assert.equal(view.container.querySelector('[data-banner="import-success"]'), null)

    await view.render(buildState({ importSuccess: 2, dirty: true }))
    assert.equal(view.container.querySelector('[data-banner="import-success"]'), null, '错误消失后脏状态仍挡住旧成功横幅')
    assert.equal(
      view.dom.window.document.activeElement?.closest?.('[data-banner="import-success"]') ?? null,
      null,
      '脏状态下不再把焦点交给旧成功横幅',
    )
  } finally {
    await view.dispose()
  }
})

test('Escape:扫描面板打开且非 busy 时先关扫描,busy 时不关', async () => {
  const view = await mountEditor()
  try {
    const escape = async () => {
      await view.React.act(async () => {
        view.dom.window.document.dispatchEvent(new view.dom.window.KeyboardEvent('keydown', {
          key: 'Escape', bubbles: true, cancelable: true,
        }))
      })
      await settleOnce(view.React, 3)
    }
    await view.render(buildState(), { scan: idleScan() })
    await escape()
    assert.deepEqual(view.calls.at(-1), ['scan-close'])
    const closes = view.calls.filter(call => call[0] === 'scan-close').length
    assert.equal(view.calls.some(call => call[0] === 'close'), false)

    await view.render(buildState(), { scan: idleScan({ filter: 'python' }) })
    const filter = view.container.querySelector('[data-role="scan-filter"]')
    filter.focus()
    await escape()
    assert.deepEqual(view.calls.at(-1), ['scan-filter', ''], '搜索有内容时 Esc 只清空搜索')
    assert.equal(view.calls.filter(call => call[0] === 'scan-close').length, closes)

    await view.render(buildState(), { scan: idleScan({ filter: '' }) })
    view.container.querySelector('[data-role="scan-filter"]').focus()
    await escape()
    assert.equal(view.calls.filter(call => call[0] === 'scan-close').length, closes + 1,
      '搜索为空时 Esc 才关闭面板')

    const closesAfterEmpty = view.calls.filter(call => call[0] === 'scan-close').length
    await view.render(buildState(), { scan: idleScan({ busy: true }) })
    await escape()
    assert.equal(view.calls.filter(call => call[0] === 'scan-close').length, closesAfterEmpty)
    assert.equal(view.calls.some(call => call[0] === 'close'), false, 'busy 时也不落到编辑器关闭')
  } finally {
    await view.dispose()
  }
})
