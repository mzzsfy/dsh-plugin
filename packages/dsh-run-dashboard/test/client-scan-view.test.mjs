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
  scanGroupTree,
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

const languageGroupsOf = (result, query = '') => scanGroupTree(result, { query, folder: false }).nodes
const filteredSuggestionsOf = (result, query = '') => scanGroupTree(result, { query, folder: false }).suggestions

// ---------- 纯逻辑 ----------

test('扫描类型标签:已知类型有中文标签,未知类型原样兜底', () => {
  assert.deepEqual(Object.keys(SCAN_KIND_LABELS), [
    'node', 'deno', 'python', 'go', 'rust', 'java', 'dotnet', 'php', 'ruby', 'elixir', 'scala', 'dart', 'swift',
  ])
  assert.equal(SCAN_KIND_LABELS.node, 'Node.js')
  assert.equal(SCAN_KIND_LABELS.java, 'Java / Kotlin（Spring Boot）')
  assert.equal(SCAN_KIND_LABELS.dart, 'Dart / Flutter')
  const groups = languageGroupsOf({ suggestions: [{ key: 'x', kind: 'zig' }] })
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
  const groups = languageGroupsOf(result)
  assert.deepEqual(groups.map(group => group.kind), ['node', 'python', 'go', 'zig', 'cobol', 'unknown'])
  assert.deepEqual(groups.find(group => group.kind === 'node').suggestions.map(item => item.key), ['node-1', 'node-2'])
  assert.deepEqual(groups.find(group => group.kind === 'zig').suggestions.map(item => item.key), ['zig-1', 'zig-2'])
  assert.equal(groups.find(group => group.kind === 'unknown').label, '其他')
  assert.deepEqual(languageGroupsOf(null), [])
  assert.deepEqual(languageGroupsOf({ suggestions: [] }), [])
  assert.deepEqual(languageGroupsOf({ suggestions: [null, 'x'] }), [])
})

test('分组:固定顺序覆盖全部已知类型', () => {
  const kinds = Object.keys(SCAN_KIND_LABELS).reverse()
  const groups = languageGroupsOf({ suggestions: kinds.map(kind => ({ key: kind, kind })) })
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
  assert.deepEqual(languageGroupsOf(result, ' ').map(group => group.kind), ['node', 'java', 'dotnet', 'zig'])
  assert.deepEqual(languageGroupsOf(result, 'NPM').map(group => group.kind), ['node'])
  assert.deepEqual(filteredSuggestionsOf(result, 'a b').map(item => item.key), ['a'])
  assert.deepEqual(filteredSuggestionsOf(result, 'npm run dev --name "a b"').map(item => item.key), ['a'],
    '命令预览口径也参与筛选')
  assert.deepEqual(languageGroupsOf(result, 'dotnet').map(group => group.kind), ['dotnet'])
  assert.deepEqual(filteredSuggestionsOf(result, 'PACKAGE.JSON').map(item => item.key), ['a'])
  assert.deepEqual(languageGroupsOf(result, 'spring boot').map(group => group.kind), ['java'])
  assert.deepEqual(languageGroupsOf(result, '服务').map(group => group.kind), ['java'])
  assert.deepEqual(filteredSuggestionsOf(result, 'zig').map(item => item.key), ['c'])
  assert.deepEqual(languageGroupsOf(result, 'no-such'), [])
  assert.deepEqual(languageGroupsOf(null, 'node'), [])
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
    filteredSuggestionsOf(result, '子目录 app').map(item => item.key),
    ['node:app'],
    '子目录定位可参与筛选,且不依赖名称或命令字段',
  )
  assert.deepEqual(
    filteredSuggestionsOf(result, '子目录 api').map(item => item.key),
    ['py:api'],
  )
  assert.deepEqual(
    filteredSuggestionsOf(result, '项目根目录').map(item => item.key),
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

const editorOpened = (configs, mode = 'edit') => openedState({
  workspace: { id: 'w1', path: '/work/a', title: '工作区' },
  configs,
  groups: [],
  targets: [{ targetId: 't-local', name: '本地', type: 'local' }],
  base: null,
  revision: 3,
  writable: true,
}, { mode })

function buildState(patch = {}) {
  const state = {
    ...editorOpened([{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }]),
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
        onScanGroupToggle: (keys, checked) => calls.push(['scan-group-toggle', [...keys], checked]),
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

const triStateScanResult = {
  ok: true,
  workspace: '/work/a',
  suggestions: [
    {
      key: 'ts:root', kind: 'node', label: 'root', command: 'npm', args: ['start'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'ts:web', kind: 'node', label: 'web', command: 'npm', args: ['run', 'web'],
      options: { cwd: 'apps/web' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'ts:api', kind: 'node', label: 'api', command: 'npm', args: ['run', 'api'],
      options: { cwd: 'apps/api' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'ts:old', kind: 'node', label: 'old', command: 'node', args: ['old.js'],
      options: { cwd: '' }, source: 'package.json', existing: true, selected: false,
      existingConfigId: 'cfg-a', existingLabel: '已有配置',
    },
    {
      kind: 'node', label: 'no-key', command: 'node', args: ['no-key.js'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'py:old', kind: 'python', label: 'only-old', command: 'python', args: ['old.py'],
      options: { cwd: '' }, source: 'pyproject.toml', existing: true, selected: false,
      existingConfigId: 'cfg-b', existingLabel: '已有配置',
    },
  ],
  truncated: false,
  summary: {},
  limits: {},
}

const scanGroupOf = (panel, key) => panel.querySelector(`[data-role="scan-group"][data-group-key="${key}"]`)
const scanGroupInputOf = (panel, key) => scanGroupOf(panel, key)?.querySelector('[data-role="scan-group-checkbox"]')
const topLevelScanGroups = panel => [...panel.querySelectorAll('[data-role="scan-group"]')]
  .filter(group => group.parentElement?.closest('[data-role="scan-group"]') === null)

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
    assert.deepEqual(
      [...panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
      ['node', 'python'],
    )
    const addableInput = panel.querySelector('[data-scan-checkbox="node:app"]')
    const addableLabel = addableInput.closest('label')
    const addableCheck = addableInput.closest('.rd-editor__scan-item-check')
    assert.equal(addableInput.checked, true)
    assert.equal(addableInput.className, 'rd-editor__scan-item-checkbox')
    assert.ok(addableCheck !== null, '条目勾选使用复选框槽位')
    assert.equal(addableInput.nextElementSibling.className, 'rd-editor__scan-item-box', '复选框显示方形选框而不是开关轨道')
    assert.equal(addableLabel.classList.contains('rd-editor__scan-item'), true)
    assert.equal(addableLabel.classList.contains('rd-switch'), false, '条目不再是开关')
    assert.equal(addableLabel.querySelector('.rd-switch__track, .rd-switch__thumb'), null)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').checked, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').disabled, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="node:old"]'), null, '已在看板中的行不渲染勾选框')
    assert.equal(panel.querySelector('[data-scan-key="node:old"]').classList.contains('rd-editor__scan-item--existing'), true)
    assert.ok(panel.querySelector('[data-scan-key="node:old"] .rd-editor__scan-item-check--space') !== null,
      '已在看板中的行保留同宽勾选占位以对齐标签')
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
    await view.React.act(async () => addableLabel.click())
    assert.deepEqual(view.calls.at(-1), ['scan-toggle', 'node:app', false], '点击条目整行同样切换复选框')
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
      [...panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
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
    assert.deepEqual(
      [...panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
      ['python'],
    )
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
    assert.deepEqual(
      [...panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
      ['node', 'python'],
    )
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

test('扫描面板:缺少标识的条目显示禁用复选框,整行点击不勾选', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set() }) })
    const input = view.container.querySelector('[data-scan-checkbox=""]')
    assert.ok(input !== null, '缺少标识的条目仍显示禁用复选框')
    assert.equal(input.disabled, true)
    const callsBefore = view.calls.length
    await view.React.act(async () => input.closest('.rd-editor__scan-item').click())
    assert.equal(view.calls.length, callsBefore, '缺少标识的条目点击整行不触发勾选')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:语言类型与文件夹两个开关默认开启,四种组合决定树形或平铺', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: groupingScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const options = panel.querySelector('[data-role="scan-group-options"]')
    assert.ok(options !== null)
    assert.equal(options.getAttribute('role'), 'group')
    assert.equal(options.getAttribute('aria-label'), '分组方式')
    const switchOf = dimension => panel.querySelector(`[data-role="scan-group-switch"][data-dimension="${dimension}"]`)
    const switches = () => [...panel.querySelectorAll('[data-role="scan-group-switch"]')]
    assert.deepEqual(switches().map(node => [node.dataset.dimension, node.checked]), [
      ['language', true],
      ['folder', true],
    ])
    assert.deepEqual(switches().map(node => node.closest('label').querySelector('.rd-editor__scan-group-option-label').textContent), [
      '语言类型',
      '文件夹',
    ])
    assert.equal(switches().every(node => node.closest('label').classList.contains('rd-switch')
      && node.nextElementSibling.classList.contains('rd-switch__track')
      && node.nextElementSibling.firstElementChild.classList.contains('rd-switch__thumb')), true)
    const languageNames = () => [...panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')]
      .map(group => group.querySelector('.rd-editor__scan-group-name').textContent)
    assert.deepEqual(languageNames(), ['Node.js', 'Python', 'Go', 'shell', '其他'])
    let nodeGroup = scanGroupOf(panel, 'language:node')
    assert.equal(nodeGroup.querySelector(':scope > .rd-editor__scan-group-items > [data-role="scan-item"]'), null,
      '语言与文件夹同时开启时语言组不直接列出条目')
    assert.ok(scanGroupOf(panel, 'language:node/folder:root') !== null)
    assert.ok(scanGroupOf(panel, 'language:python/folder:relative:apps/web') !== null)

    await view.React.act(async () => switchOf('folder').click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('folder').checked, false)
    assert.equal(switchOf('language').checked, true)
    assert.deepEqual(languageNames(), ['Node.js', 'Python', 'Go', 'shell', '其他'])
    assert.equal(panel.querySelector('[data-role="scan-group"][data-group-type="folder"]'), null)
    nodeGroup = scanGroupOf(panel, 'language:node')
    assert.ok(nodeGroup.querySelector(':scope > .rd-editor__scan-group-items > [data-scan-key="node:root"]') !== null,
      '只开语言类型时语言组直接列出条目')
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, groupingScanResult.suggestions.length)

    await view.React.act(async () => switchOf('language').click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('language').checked, false)
    assert.equal(switchOf('folder').checked, false)
    assert.equal(panel.querySelectorAll('[data-role="scan-group"]').length, 0)
    assert.equal(panel.querySelectorAll('[data-role="scan-group-checkbox"]').length, 0)
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, groupingScanResult.suggestions.length)
    assert.ok(panel.querySelector('[data-role="scan-toggle-all"]') !== null, '无分组时只保留全局全选')

    await view.React.act(async () => switchOf('folder').click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('language').checked, false)
    assert.equal(switchOf('folder').checked, true)
    assert.equal(panel.querySelectorAll('[data-role="scan-group"][data-group-type="language"]').length, 0)
    assert.deepEqual(topLevelScanGroups(panel).map(group => group.querySelector('.rd-editor__scan-group-name').textContent), [
      '项目根目录',
      '外部目录 /outside/tool',
      '其他',
    ])
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, groupingScanResult.suggestions.length)
    assert.deepEqual(view.calls, [], '切换分组开关不触发扫描动作')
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
    assert.equal(toggle.getAttribute('aria-label'), 'Node.js，共 2 项，可添加 1')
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
    assert.equal(group.querySelector('[data-role="scan-group-count"]').textContent, '2 项')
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

test('扫描分组:切换开关不清筛选、已选与折叠,筛选临时折叠不写回', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']) }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const switchOf = dimension => panel.querySelector(`[data-role="scan-group-switch"][data-dimension="${dimension}"]`)
    const toggleOf = key => scanGroupOf(panel, key).querySelector('[data-role="scan-group-toggle"]')
    await view.React.act(async () => {
      toggleOf('language:node').click()
    })
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false')
    assert.equal(scanGroupInputOf(panel, 'language:node').indeterminate, true)

    await view.React.act(async () => {
      switchOf('folder').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('folder').checked, false)
    assert.equal(switchOf('language').checked, true)
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false', '切换文件夹开关保留折叠')
    assert.equal(scanGroupInputOf(panel, 'language:node').indeterminate, true, '切换文件夹开关保留已选')
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, '')

    await view.React.act(async () => {
      switchOf('folder').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false')

    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:api']), filter: 'api' }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, 'api')
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'true', '筛选自动展开筛选前折叠的组')
    assert.equal(scanGroupInputOf(panel, 'language:node').checked, true)

    await view.React.act(async () => {
      toggleOf('language:node').click()
    })
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false')

    await view.React.act(async () => {
      switchOf('folder').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('folder').checked, false)
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false', '筛选期折叠不被开关切换清除')
    assert.equal(scanGroupInputOf(panel, 'language:node').checked, true)
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, 'api')

    await view.React.act(async () => {
      switchOf('folder').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false')
    assert.equal(scanGroupInputOf(panel, 'language:node').checked, true)
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, 'api')

    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']) }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(toggleOf('language:node').getAttribute('aria-expanded'), 'false', '筛选临时折叠不覆盖筛选前折叠')
    assert.equal(scanGroupInputOf(panel, 'language:node').indeterminate, true)
    assert.deepEqual(view.calls, [])
  } finally {
    await view.dispose()
  }
})

test('扫描分组:关闭扫描清空折叠但保留开关', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const switchOf = dimension => panel.querySelector(`[data-role="scan-group-switch"][data-dimension="${dimension}"]`)
    await view.React.act(async () => {
      switchOf('folder').click()
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => {
      scanGroupOf(panel, 'language:node').querySelector('[data-role="scan-group-toggle"]').click()
    })
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]') !== null, true)

    await view.render(buildState(), { scan: null })
    assert.equal(view.container.querySelector('[data-role="editor-scan"]'), null)
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set() }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(switchOf('language').checked, true)
    assert.equal(switchOf('folder').checked, false)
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
    await view.render(buildState(), {
      scan: idleScan({
        result: {
          ...groupingScanResult,
          suggestions: [
            ...groupingScanResult.suggestions,
            {
              key: 'rust:new', kind: 'rust', label: 'new', command: 'cargo', args: ['run'],
              options: { cwd: '' }, source: 'Cargo.toml', existing: false, selected: false,
            },
          ],
        },
        selected: new Set(),
      }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    const nodeGroup = panel.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
    assert.equal(nodeGroup.querySelector('[data-role="scan-group-count"]').textContent, '2 项')
    assert.equal(scanGroupOf(panel, 'language:rust').querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
      '重新扫描新增的组默认展开')
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:组头三态方框、计数元信息与折叠后的组选', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']) }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    let group = scanGroupOf(panel, 'language:node')
    let input = group.querySelector('[data-role="scan-group-checkbox"]')
    assert.equal(input.checked, false)
    assert.equal(input.indeterminate, true, '混合态是真实 DOM 属性,不是颜色或 HTML 属性')
    assert.equal(input.disabled, false)
    assert.equal(input.tabIndex, 0, '组选方框可键盘触达')
    input.focus()
    assert.equal(view.dom.document.activeElement, input)
    assert.equal(group.querySelector('[data-role="scan-group-count"]').textContent, '5 项')
    assert.equal(group.querySelector('[data-role="scan-group-count"]').dataset.count, '5')
    assert.equal(group.querySelector('[data-role="scan-group-meta"]').textContent, '可添加 3 · 已选 1/3')
    assert.match(input.getAttribute('aria-label'), /Node\.js/)
    assert.match(input.getAttribute('aria-label'), /可添加 3/)
    assert.match(input.getAttribute('aria-label'), /已选 1/)
    let toggle = group.querySelector('[data-role="scan-group-toggle"]')
    assert.match(toggle.getAttribute('aria-label'), /Node\.js，共 5 项/)
    assert.match(toggle.getAttribute('aria-label'), /可添加 3/)
    assert.match(toggle.getAttribute('aria-label'), /已选 1\/3/)
    assert.equal(toggle.getAttribute('title'), 'Node.js')
    assert.equal(toggle.querySelector('.rd-editor__scan-group-name').textContent, 'Node.js')
    assert.equal(group.querySelectorAll('button button').length, 0, '组头不得按钮套按钮')
    assert.equal(group.querySelectorAll('label button').length, 0, 'label 不包折叠按钮')

    const webGroup = scanGroupOf(panel, 'language:node/folder:relative:apps/web')
    assert.equal(webGroup.querySelector('.rd-editor__scan-group-name').textContent, 'web')
    assert.equal(webGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('title'), '子目录 apps/web')
    assert.match(webGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-label'), /子目录 apps\/web，共 1 项/)
    assert.match(webGroup.querySelector('[data-role="scan-group-checkbox"]').getAttribute('aria-label'), /子目录 apps\/web/)

    const pythonGroup = scanGroupOf(panel, 'language:python')
    assert.equal(pythonGroup.querySelector('[data-role="scan-group-checkbox"]'), null)
    assert.equal(pythonGroup.querySelector('[data-role="scan-group-meta"]').textContent, '无可添加')
    assert.equal(scanGroupOf(panel, 'language:node/folder:relative:apps').querySelector('[data-role="scan-group-meta"]'), null)

    await view.React.act(async () => toggle.click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    group = scanGroupOf(panel, 'language:node')
    toggle = group.querySelector('[data-role="scan-group-toggle"]')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(group.querySelector('.rd-editor__scan-group-items').hidden, true)
    assert.equal(group.querySelectorAll('[data-role="scan-item"]').length, 0)
    assert.equal(group.querySelector('[data-role="scan-group-count"]').textContent, '5 项')
    assert.equal(group.querySelector('[data-role="scan-group-meta"]').textContent, '可添加 3 · 已选 1/3')
    input = group.querySelector('[data-role="scan-group-checkbox"]')
    assert.equal(input.indeterminate, true)
    assert.equal(panel.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')
    await view.React.act(async () => input.click())
    assert.deepEqual(view.calls.at(-1), ['scan-group-toggle', ['ts:root', 'ts:api', 'ts:web'], true])
    assert.equal(view.calls.some(call => call[0] === 'scan-toggle'), false, '组选不走单条回调')

    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root', 'ts:api', 'ts:web']) }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    group = scanGroupOf(panel, 'language:node')
    input = group.querySelector('[data-role="scan-group-checkbox"]')
    assert.equal(input.checked, true)
    assert.equal(input.indeterminate, false)
    assert.equal(group.querySelector('[data-role="scan-group-meta"]').textContent, '可添加 3',
      '全选且存在不可添加项时只保留可用数量，不重复已选数字')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:父组与子组三态由已选集合推导,混合点击全选、全选点击全清', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']) }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    let parentInput = scanGroupInputOf(panel, 'language:node')
    let appsInput = scanGroupInputOf(panel, 'language:node/folder:relative:apps')
    let rootInput = scanGroupInputOf(panel, 'language:node/folder:root')
    assert.equal(parentInput.indeterminate, true)
    assert.equal(rootInput.indeterminate, true)
    assert.equal(appsInput.checked, false)
    assert.equal(appsInput.indeterminate, false)

    await view.React.act(async () => appsInput.click())
    assert.deepEqual(view.calls.at(-1), ['scan-group-toggle', ['ts:api', 'ts:web'], true])

    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root', 'ts:web']) }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    parentInput = scanGroupInputOf(panel, 'language:node')
    appsInput = scanGroupInputOf(panel, 'language:node/folder:relative:apps')
    rootInput = scanGroupInputOf(panel, 'language:node/folder:root')
    assert.equal(parentInput.indeterminate, true, '子组变化自动反映到祖先混合态')
    assert.equal(appsInput.indeterminate, true)
    assert.equal(appsInput.checked, false)
    assert.equal(rootInput.indeterminate, true)

    await view.React.act(async () => parentInput.click())
    assert.deepEqual(view.calls.at(-1), ['scan-group-toggle', ['ts:root', 'ts:api', 'ts:web'], true])

    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root', 'ts:api', 'ts:web']) }),
    })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    parentInput = scanGroupInputOf(panel, 'language:node')
    appsInput = scanGroupInputOf(panel, 'language:node/folder:relative:apps')
    rootInput = scanGroupInputOf(panel, 'language:node/folder:root')
    assert.equal(parentInput.checked, true)
    assert.equal(parentInput.indeterminate, false)
    assert.equal(appsInput.checked, true)
    assert.equal(rootInput.checked, true)
    assert.equal(scanGroupOf(panel, 'language:node/folder:relative:apps').querySelector('[data-role="scan-group-meta"]'), null,
      '全选且不存在无法添加项时组头保持单行')

    await view.React.act(async () => appsInput.click())
    assert.deepEqual(view.calls.at(-1), ['scan-group-toggle', ['ts:api', 'ts:web'], false])

    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']) }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(scanGroupInputOf(panel, 'language:node/folder:relative:apps').checked, false)
    assert.equal(scanGroupInputOf(panel, 'language:node').indeterminate, true)
    assert.equal(view.calls.some(call => call[0] === 'scan-toggle'), false)
  } finally {
    await view.dispose()
  }
})

test('扫描分组:筛选后组选只取当前树中的可添加项', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), {
      scan: idleScan({ result: triStateScanResult, selected: new Set(['ts:root']), filter: 'api' }),
    })
    const panel = view.container.querySelector('[data-role="editor-scan"]')
    const group = scanGroupOf(panel, 'language:node')
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, 'api')
    assert.equal(group.querySelector('[data-role="scan-group-count"]').textContent, '1 项')
    assert.equal(group.querySelector('[data-role="scan-group-meta"]'), null)
    const input = group.querySelector('[data-role="scan-group-checkbox"]')
    assert.equal(input.checked, false)
    await view.React.act(async () => input.click())
    assert.deepEqual(view.calls.at(-1), ['scan-group-toggle', ['ts:api'], true])
    assert.equal(view.calls.some(call => call[0] === 'scan-toggle' || call[0] === 'scan-filter'), false)
    assert.equal(panel.querySelector('[data-role="scan-filter"]').value, 'api')
  } finally {
    await view.dispose()
  }
})

test('扫描分组:深层文件夹树完整渲染,不截断节点与条目', async () => {
  const view = await mountEditor()
  try {
    const segments = Array.from({ length: 20 }, (_, index) => `d${String(index).padStart(2, '0')}`)
    const deepResult = {
      ok: true,
      workspace: '/work/a',
      suggestions: [{
        key: 'deep', kind: 'node', label: 'deep', command: 'node', args: ['deep.js'],
        options: { cwd: `/work/a/${segments.join('/')}` }, source: 'package.json', existing: false, selected: false,
      }],
      truncated: false,
      summary: {},
      limits: {},
    }
    await view.render(buildState(), { scan: idleScan({ result: deepResult, selected: new Set() }) })
    const panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelectorAll('[data-role="scan-group"]').length, 1 + 1 + segments.length)
    assert.equal(panel.querySelectorAll('[data-scan-key="deep"]').length, 1)
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, 1)
    const deepest = scanGroupOf(panel, `language:node/folder:relative:${segments.join('/')}`)
    assert.ok(deepest !== null)
    assert.equal(deepest.querySelector('.rd-editor__scan-group-name').textContent, segments[segments.length - 1])
    assert.equal(deepest.querySelector('[data-role="scan-group-count"]').textContent, '1 项')
    assert.equal(deepest.querySelector('[data-scan-key="deep"]') !== null, true)
    assert.equal([...panel.querySelectorAll('[data-role="scan-group-count"]')]
      .every(node => node.textContent === '1 项'), true)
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
    const panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.textContent.match(/没有识别到可运行的脚本或启动入口/g)?.length, 1)
    assert.doesNotMatch(panel.textContent, /关闭后|添加后/)
    for (const role of ['scan-filter', 'scan-toggle-all', 'scan-group-options', 'scan-import', 'scan-foot-hint']) {
      assert.equal(panel.querySelector(`[data-role="${role}"]`), null)
    }
    await view.React.act(async () => panel.querySelector('[data-role="scan-rescan"]').click())
    assert.deepEqual(view.calls.at(-1), ['scan-rescan'])
    const manual = empty.querySelector('[data-role="scan-manual"]')
    assert.ok(manual.classList.contains('rd-button-primary'), '手动新建是唯一主操作')
    assert.equal(panel.querySelectorAll('.rd-button-primary').length, 1)
    await view.React.act(async () => manual.click())
    assert.deepEqual(view.calls.slice(-2), [['scan-close'], ['create']], '先关面板再进入新建草稿')

    await view.render(buildState(), {
      scan: idleScan({ result: { suggestions: [], diagnostics: { unreadableDirs: 1 } }, selected: new Set(), filter: 'python' }),
    })
    const filteredEmpty = view.container.querySelector('[data-role="scan-empty"]')
    assert.match(
      filteredEmpty.textContent,
      /没有识别到可运行的脚本或启动入口.*无法读取/,
      '重扫后无候选时保留诊断，不受旧搜索词影响',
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
    assert.equal(view.container.querySelector('[data-role="scan-group-checkbox"]').disabled, true)
    const busyCalls = view.calls.length
    await view.React.act(async () => view.container.querySelector('[data-scan-key="node:app"]').click())
    assert.equal(view.calls.length, busyCalls, 'busy 时点击条目整行不触发勾选')
  } finally {
    await view.dispose()
  }
})

test('扫描入口:标题栏与更多菜单共用禁用条件与原因', async () => {
  const view = await mountEditor()
  try {
    const scanButton = () => view.container.querySelector('[data-editor-action="scan"]')
    await view.render(buildState({ dirty: true }))
    assert.equal(view.container.querySelector('[data-role="editor-scan-entry"]'), null, '有配置时不常驻文字入口')
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '先保存或取消当前修改再自动识别')
    assert.ok(scanButton().querySelector('[data-icon="search"]') !== null, '复用搜索图标')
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

    await view.render(buildState(), { busy: true })
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '正在保存或处理当前修改，请稍候')

    await view.render(buildState(), { scan: idleScan({ busy: true }) })
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '正在处理识别结果，请稍候')

    await view.render(buildState())
    assert.equal(scanButton().disabled, false)
    await view.React.act(async () => scanButton().click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
  } finally {
    await view.dispose()
  }
})

test('入口:有配置时文字入口隐藏,更多菜单仍可识别', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState())
    assert.equal(view.container.querySelector('[data-role="editor-scan-entry"]'), null, '有配置时不显示文字入口')
    await view.React.act(async () => view.container.querySelector('[data-role="editor-list-more"]').click())
    const menuItem = view.container.querySelector('.rd-editor__more-menu [data-action="scan"]')
    assert.ok(menuItem !== null, '更多菜单保留识别项')
    await view.React.act(async () => menuItem.click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
    await view.render(editorOpened([{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }], 'create'))
    assert.ok(view.container.querySelectorAll('.rd-editor__row').length > 1, '已有配置与空白草稿同时存在')
    assert.equal(view.container.querySelector('[data-role="editor-scan-entry"]'), null, '已有配置时即使有空白草稿也不显示文字入口')
  } finally {
    await view.dispose()
  }
})

test('入口:没有已保存配置的编辑器(含新建草稿)显示文字入口', async () => {
  const view = await mountEditor()
  try {
    const emptyState = (patch = {}) => ({ ...editorOpened([], 'create'), ...patch })
    await view.render(emptyState({ dirty: true }))
    const entry = () => view.container.querySelector('[data-role="editor-scan-entry"]')
    const reason = () => view.container.querySelector('[data-role="editor-scan-entry-reason"]')
    assert.equal(view.container.querySelector('.rd-editor__row').textContent.trim(), '新建配置', '真实空态带一条新建草稿行')
    assert.ok(entry() !== null, '空配置时显示文字入口')
    assert.equal(entry().textContent, '自动识别项目')
    assert.equal(entry().getAttribute('data-editor-action'), null, '文字入口不重复标题栏动作标识')
    assert.equal(entry().disabled, true)
    assert.equal(reason().textContent, '先保存或取消当前修改再自动识别')
    assert.ok(view.container.querySelector('[data-editor-action="scan"]') !== null, '标题栏图标入口保留')
    await view.render(emptyState({ readOnly: true }))
    assert.equal(entry().disabled, true)
    assert.equal(reason().textContent, '当前不可写')
    await view.render(emptyState(), { busy: true })
    assert.equal(entry().disabled, true)
    assert.equal(reason().textContent, '正在保存或处理当前修改，请稍候')
    await view.render(emptyState(), { scan: idleScan({ busy: true }) })
    assert.equal(entry().disabled, true)
    assert.equal(reason().textContent, '正在处理识别结果，请稍候')
    await view.render(emptyState())
    assert.equal(entry().disabled, false)
    assert.equal(reason(), null, '可用时不显示禁用原因')
    await view.React.act(async () => entry().click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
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

test('扫描视觉:语言组色带与图标、文件夹根图标、嵌套留位及独立提示行', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set() }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const glyphOf = key => scanGroupOf(panel, key).querySelector(':scope > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle > .rd-editor__scan-group-glyph')
    assert.equal(panel.querySelector('[data-role="scan-hints"]'), null, '无筛选与折叠时不占提示行')
    const toolbar = panel.querySelector('.rd-editor__scan-toolbar')
    assert.ok(toolbar.querySelector('[data-role="scan-group-options"]') !== null, '全选与分组开关在同一条工具条')

    const nodeGroup = scanGroupOf(panel, 'language:node')
    const nodeToggle = nodeGroup.querySelector('[data-role="scan-group-toggle"]')
    assert.equal(nodeToggle.querySelector('.rd-editor__scan-group-arrow').textContent, '', '折叠箭头由样式绘制')
    const languageGlyph = glyphOf('language:node')
    assert.equal(languageGlyph.tagName, 'SPAN')
    assert.equal(languageGlyph.getAttribute('aria-hidden'), 'true')
    assert.equal(languageGlyph.classList.contains('rd-editor__scan-group-glyph--space'), false)
    assert.ok(languageGlyph.querySelector('svg') !== null, '语言组带代码图标')

    const rootGlyph = glyphOf('language:node/folder:root')
    assert.equal(rootGlyph.classList.contains('rd-editor__scan-group-glyph--space'), false)
    assert.ok(rootGlyph.querySelector('svg') !== null, '文件夹森林根带文件夹图标')
    const appsGlyph = glyphOf('language:node/folder:relative:apps')
    assert.equal(appsGlyph.classList.contains('rd-editor__scan-group-glyph--space'), true, '嵌套文件夹保留同宽图标位但不画图标')
    assert.equal(appsGlyph.querySelector('svg'), null)

    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(), filter: 'apps' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    const hints = panel.querySelector('[data-role="scan-hints"]')
    assert.ok(hints !== null)
    assert.equal(hints.querySelector('[data-role="scan-filter-scope"]').textContent, '全选只作用于当前显示项')
    assert.equal(hints.closest('.rd-editor__scan-toolbar'), null, '范围提示不撑高着色工具条')

    await view.render(buildState(), { scan: idleScan({ result: triStateScanResult, selected: new Set(), filter: '' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    await view.React.act(async () => panel.querySelector('[data-role="scan-group-switch"][data-dimension="language"]').click())
    panel = view.container.querySelector('[data-role="editor-scan"]')
    const folderRoot = scanGroupOf(panel, 'folder:root')
    assert.ok(folderRoot.querySelector(':scope > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle > .rd-editor__scan-group-glyph svg') !== null,
      '只开文件夹时顶层文件夹带文件夹图标')
    const nestedFolder = scanGroupOf(panel, 'folder:relative:apps')
    assert.equal(nestedFolder.querySelector(':scope > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle > .rd-editor__scan-group-glyph').classList.contains('rd-editor__scan-group-glyph--space'), true,
      '只开文件夹时嵌套文件夹不叠图标')
  } finally {
    await view.dispose()
  }
})
