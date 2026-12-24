// 扫描工作区:纯逻辑(默认勾选/分组/状态与失败文案)与编辑器渲染。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  SCAN_KIND_LABELS,
  defaultSelectedKeys,
  scanAllSelected,
  scanCommandPreview,
  scanFailureText,
  scanFilterGroups,
  scanGroups,
  scanImportFailureText,
  scanSelectableKeys,
  scanStatusText,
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

test('分组:按固定类型顺序,未知排最后且保持组内返回顺序,空结果安全', () => {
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
  assert.deepEqual(groups.map(group => group.kind), ['node', 'python', 'go', 'zig', 'unknown', 'cobol'])
  assert.deepEqual(groups.find(group => group.kind === 'node').suggestions.map(item => item.key), ['node-1', 'node-2'])
  assert.deepEqual(groups.find(group => group.kind === 'zig').suggestions.map(item => item.key), ['zig-1', 'zig-2'])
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

test('状态文案:统计建议、已存在与已选,截断时追加说明,空值安全', () => {
  const result = { suggestions: [{ key: 'a' }, { key: 'b' }], truncated: false }
  assert.equal(scanStatusText(result, 1), '扫描到 2 条建议 · 已存在 0 条 · 已选 1 条')
  assert.equal(scanStatusText({
    suggestions: [{ key: 'a' }, { key: 'b', existing: true }],
    truncated: true,
  }, 1), '扫描到 2 条建议 · 已存在 1 条 · 已选 1 条 · 结果被截断，已省略部分工程')
  assert.equal(scanStatusText(null, undefined), '扫描到 0 条建议 · 已存在 0 条 · 已选 0 条')
  assert.equal(scanStatusText({ suggestions: [] }, -1), '扫描到 0 条建议 · 已存在 0 条 · 已选 0 条')
})

test('状态文案:诊断提示只在对应计数大于零时追加,缺失字段保持原样', () => {
  const base = { suggestions: [{ key: 'a' }], truncated: false }
  const plain = '扫描到 1 条建议 · 已存在 0 条 · 已选 1 条'
  assert.equal(scanStatusText(base, 1), plain, '没有 diagnostics 时保持原样')
  assert.equal(scanStatusText({ ...base, diagnostics: {} }, 1), plain, '字段缺失保持原样')
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 0, oversizedManifests: 0 } }, 1), plain)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 2, unreadableManifests: 0, oversizedManifests: 0 } }, 1),
    `${plain} · 部分目录或清单无法读取`)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 1, oversizedManifests: 0 } }, 1),
    `${plain} · 部分目录或清单无法读取`)
  assert.equal(scanStatusText({ ...base, diagnostics: { unreadableDirs: 0, unreadableManifests: 0, oversizedManifests: 3 } }, 1),
    `${plain} · 部分清单超出大小上限`)
  assert.equal(scanStatusText({
    ...base,
    truncated: true,
    diagnostics: { unreadableDirs: 1, unreadableManifests: 1, oversizedManifests: 1 },
  }, 1), `${plain} · 结果被截断，已省略部分工程 · 部分目录或清单无法读取 · 部分清单超出大小上限`)
  assert.equal(scanStatusText({ ...base, diagnostics: null }, 1), plain)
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

test('状态文案:筛选时追加匹配数,空查询与空值不影响原样', () => {
  const result = { suggestions: [{ key: 'a' }], truncated: true }
  const plain = '扫描到 1 条建议 · 已存在 0 条 · 已选 1 条 · 结果被截断，已省略部分工程'
  assert.equal(scanStatusText(result, 1), plain)
  assert.equal(scanStatusText(result, 1, 1), `${plain} · 匹配 1 条`)
  assert.equal(scanStatusText(result, 1, 0), `${plain} · 匹配 0 条`)
  assert.equal(scanStatusText(result, 1, null), plain)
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
})

test('导入失败文案:常见原因映射为可读中文,未知原因带原因与代号', () => {
  assert.equal(scanImportFailureText({ code: 'scan-selection-changed' }), '扫描结果已变化，请重新扫描')
  assert.equal(scanImportFailureText({ code: 'label-taken' }), '配置名冲突，请重新扫描')
  assert.equal(scanImportFailureText({ reason: 'label-taken' }), '配置名冲突，请重新扫描')
  for (const code of ['config/conflict', 'config/externally-modified', 'config/stale-revision']) {
    assert.equal(scanImportFailureText({ code }), '配置已被其他修改，请重新打开编辑器后再试')
  }
  assert.equal(scanImportFailureText({ code: 'other-code', reason: '磁盘已满' }), '导入失败：other-code / 磁盘已满')
  assert.equal(scanImportFailureText({ reason: '磁盘已满' }), '导入失败：磁盘已满')
  assert.equal(scanImportFailureText(null), '导入失败，请重试')
  assert.notEqual(scanImportFailureText({}), '')
})

test('导入失败文案:部分写入带已添加数量,常见代号不原样展示', () => {
  assert.equal(scanImportFailureText({ ok: false, code: 'label-taken', reason: 'label-taken', added: 2, skipped: 1 }),
    '已添加 2 条，剩余配置未写入：配置名冲突，请重新扫描')
  assert.equal(scanImportFailureText({ ok: false, code: 'config/corrupted', reason: 'disk-error', added: 1 }),
    '已添加 1 条，剩余配置未写入：配置文件损坏，请修复后重试')
  assert.equal(scanImportFailureText({ ok: false, code: 'label-taken', added: 0 }), '配置名冲突，请重新扫描')
  assert.equal(scanImportFailureText({ code: 'workspace/unavailable', reason: 'no-workspace' }),
    '工作区不可用，请重新打开工作区后再试')
  assert.equal(scanImportFailureText({ code: 'config/invalid', reason: 'keys-required' }),
    '没有可导入的建议，请重新选择')
})

test('导入失败文案:回滚失败/文件不一致/保留外部内容追加明确提示', () => {
  const restore = '文件可能未完全恢复，请重新打开编辑器核对/重新加载'
  const external = '检测到外部修改，已保留外部内容'
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true }),
    `配置名冲突，请重新扫描。${restore}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', inconsistent: true }),
    `配置名冲突，请重新扫描。${restore}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', keptExternal: true }),
    `配置名冲突，请重新扫描。${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true, inconsistent: true, keptExternal: true }),
    `配置名冲突，请重新扫描。${restore}；${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: true, keptExternal: true, added: 1, skipped: 1 }),
    `已添加 1 条，剩余配置未写入：配置名冲突，请重新扫描。${restore}；${external}`)
  assert.equal(scanImportFailureText({ code: 'label-taken', restoreFailed: false, inconsistent: false, keptExternal: false }),
    '配置名冲突，请重新扫描', '标志为假时不改变原文案')
})

test('扫描失败文案:常见代号映射中文,未知原因保留详情', () => {
  for (const [code, expected] of [
    ['workspace/unavailable', '工作区不可用'],
    ['store/corrupted', '运行记录文件损坏'],
    ['config/corrupted', '配置文件损坏'],
    ['config/invalid', '配置数据无效'],
    ['network', '网络请求失败'],
  ]) {
    const text = scanFailureText({ ok: false, code, reason: 'unknown-detail' })
    assert.match(text, /^扫描失败：/)
    assert.match(text, new RegExp(expected))
    assert.equal(text.includes(code), false, '不展示内部代号')
  }
  assert.match(scanFailureText({ code: 'config/corrupted', reason: 'tasks-file-missing' }), /任务文件缺失/)
  assert.match(scanFailureText({ code: 'workspace/unavailable', reason: 'no-workspace' }), /工作区不可用/)
  assert.match(scanFailureText({ code: 'config/conflict' }), /配置已被其他修改/)
  assert.equal(scanFailureText({ code: 'weird/code', reason: '磁盘不可读' }), '扫描失败：磁盘不可读 / weird/code')
  assert.equal(scanFailureText({ code: 'only-code' }), '扫描失败：only-code')
  assert.equal(scanFailureText(null), '扫描失败，请重试')
  assert.notEqual(scanFailureText({}), '')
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

test('扫描面板:分组、状态、勾选与禁用、命令与来源、按钮', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan() })
    const panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.ok(panel !== null, '扫描面板存在')
    assert.equal(panel.querySelector('.rd-editor__detail-title').textContent, '扫描工作区')
    assert.match(panel.textContent, /扫描到 3 条建议 · 已存在 1 条 · 已选 1 条 · 结果被截断，已省略部分工程/)
    assert.deepEqual([...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['node', 'python'])
    assert.equal(panel.querySelector('[data-scan-checkbox="node:app"]').checked, true)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').checked, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="py:svc"]').disabled, false)
    assert.equal(panel.querySelector('[data-scan-checkbox="node:old"]').disabled, true, '已存在的不可选')
    assert.match(panel.querySelector('[data-scan-key="node:old"]').textContent, /已存在/)
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /npm run dev/)
    assert.equal(panel.querySelector('[data-scan-key="node:app"] [data-role="scan-command"]').textContent,
      'npm run dev --name "a b"', '带空格参数按 argument-line 口径加引号')
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /目录：\/work\/a\/app/)
    assert.match(panel.querySelector('[data-role="scan-group"][data-kind="node"]').textContent, /来源：package\.json/)
    assert.equal(panel.querySelector('[data-role="scan-rescan"]').textContent, '重新扫描')
    assert.equal(panel.querySelector('[data-role="scan-close"]').textContent, '取消')
    assert.equal(panel.querySelector('[data-role="scan-import"]').textContent, '添加所选（1）')
    assert.equal(view.container.querySelector('.rd-editor__left').hasAttribute('inert'), true)
    assert.equal(view.container.querySelector('.rd-editor__right').hasAttribute('inert'), true)

    const click = async selector => {
      await view.React.act(async () => view.container.querySelector(selector).click())
    }
    await click('[data-scan-checkbox="py:svc"]')
    assert.deepEqual(view.calls.at(-1), ['scan-toggle', 'py:svc', true])
    const beforeDisabledClick = view.calls.length
    await click('[data-scan-checkbox="node:old"]')
    assert.equal(view.calls.length, beforeDisabledClick, '已存在的行不可勾选')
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
    await view.render(buildState(), { scan: idleScan({ filter: 'python' }) })
    let panel = view.container.querySelector('[data-role="editor-scan"]')
    const filter = panel.querySelector('[data-role="scan-filter"]')
    assert.equal(filter.value, 'python')
    assert.equal(filter.getAttribute('aria-label'), '筛选扫描建议')
    assert.deepEqual([...panel.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['python'])
    assert.equal(panel.querySelectorAll('[data-role="scan-item"]').length, 1)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /匹配 1 条/)
    assert.ok(panel.querySelector('[data-role="scan-filter-scope"]') !== null, '筛选时说明全选范围')
    assert.equal(panel.querySelector('[data-role="scan-import"]').textContent, '添加所选（1）', '隐藏的已选项仍计入')
    assert.equal(panel.querySelector('[data-role="scan-toggle-all"]').textContent, '全选')
    await view.React.act(async () => panel.querySelector('[data-role="scan-toggle-all"]').click())
    assert.deepEqual(view.calls.at(-1), ['scan-toggle-all', true])

    await view.render(buildState(), { scan: idleScan({ filter: 'zzz' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelectorAll('[data-role="scan-group"]').length, 0)
    assert.match(panel.querySelector('[data-role="scan-empty"]').textContent, /没有匹配的建议/)
    assert.match(panel.querySelector('[data-role="scan-status"]').textContent, /匹配 0 条/)

    await view.render(buildState(), { scan: idleScan({ filter: '' }) })
    panel = view.container.querySelector('[data-role="editor-scan"]')
    assert.equal(panel.querySelector('[data-role="scan-empty"]'), null)
    assert.doesNotMatch(panel.querySelector('[data-role="scan-status"]').textContent, /匹配/)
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

test('扫描面板:loading、error、空结果与 busy 禁用', async () => {
  const view = await mountEditor()
  try {
    await view.render(buildState(), { scan: idleScan({ loading: true, result: null, selected: new Set() }) })
    assert.match(view.container.querySelector('[data-role="editor-scan"]').textContent, /正在扫描…/)
    assert.equal(view.container.querySelector('[data-role="scan-rescan"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-import"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-filter"]').disabled, true)
    assert.equal(view.container.querySelector('[data-role="scan-close"]').disabled, false)
    assert.equal(view.container.querySelector('[data-role="scan-empty"]'), null)

    await view.render(buildState(), { scan: idleScan({ result: { suggestions: [] }, selected: new Set() }) })
    assert.match(view.container.querySelector('[data-role="editor-scan"]').textContent, /没有发现可自动生成的工程配置/)

    await view.render(buildState(), { scan: idleScan({ result: null, selected: new Set(), error: '扫描失败：磁盘不可读' }) })
    const alert = view.container.querySelector('[data-role="scan-error"]')
    assert.ok(alert !== null)
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.match(alert.textContent, /扫描失败：磁盘不可读/)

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
    await view.render(buildState({ dirty: true }))
    assert.equal(scanButton().disabled, true)
    assert.equal(scanButton().getAttribute('title'), '先保存或取消当前修改再扫描')
    assert.ok(scanButton().querySelector('[data-icon="search"]') !== null, '复用搜索图标')
    await view.React.act(async () => view.container.querySelector('[data-role="editor-list-more"]').click())
    const menuItem = view.container.querySelector('[data-action="scan"]')
    assert.ok(menuItem !== null, '更多菜单有扫描项')
    assert.equal(menuItem.disabled, true)
    assert.equal(menuItem.getAttribute('title'), '先保存或取消当前修改再扫描')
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
    assert.equal(scanButton().getAttribute('title'), '正在处理扫描结果，请稍候')

    await view.render(buildState())
    assert.equal(scanButton().disabled, false)
    await view.React.act(async () => scanButton().click())
    assert.deepEqual(view.calls.at(-1), ['scan-open'])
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

    await view.render(buildState(), { scan: idleScan({ busy: true }) })
    await escape()
    assert.equal(view.calls.filter(call => call[0] === 'scan-close').length, closes)
    assert.equal(view.calls.some(call => call[0] === 'close'), false, 'busy 时也不落到编辑器关闭')
  } finally {
    await view.dispose()
  }
})
