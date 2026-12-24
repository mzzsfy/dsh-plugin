// 真实 client 接线:空态入口 → 扫描 → 默认勾选/取消 → 导入 → 重读编辑器。
// 跑构建产物与生产挂载路径,假 fetch 走完整 HTTP 请求。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  WS_A,
  WS_B,
  SESSION_A,
  SESSION_B,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const SUGGESTIONS = [
  {
    key: 'node:app', kind: 'node', label: 'app', command: 'npm', args: ['run', 'dev', '--name', 'a b'],
    options: { cwd: '/work/a/app', env: {} }, source: 'package.json', existing: false,
  },
  {
    key: 'py:svc', kind: 'python', label: 'svc', command: 'uvicorn', args: ['main:app'],
    options: { cwd: '/work/a/svc' }, source: 'pyproject.toml', existing: false, selected: true,
  },
  {
    key: 'node:old', kind: 'node', label: '旧配置', command: 'node', args: ['index.js'],
    options: { cwd: '' }, source: 'package.json', existing: true, selected: false,
    existingConfigId: 'cfg-old', existingLabel: '旧配置',
  },
  {
    key: 'go:tool', kind: 'go', label: 'tool', command: 'go', args: ['run', '.'],
    options: { cwd: '/work/a/tool' }, source: 'go.mod', existing: false, selected: false,
  },
]

async function waitFor(plugin, predicate, message, attempts = 40) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return
    await plugin.refresh()
  }
  throw new Error(message)
}

function board({ scanFailure = null, importMode = 'normal', importFlags = null, diagnostics = null, scanSuggestions = null } = {}) {
  const state = { configs: [], revision: 3, nextId: 1 }
  const routes = ({ path, body }) => {
    if (path === '/scan') return scanOf('/work/a', state.configs, [], [])
    if (path === '/runs') return { ok: true, runs: [] }
    if (path === '/settings') return { ok: true }
    if (path === '/editor') {
      return {
        ok: true, workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
        base: null, revision: state.revision, configs: state.configs,
        groups: [], targets: [], sdks: [], writable: true,
      }
    }
    if (path === '/configs/scan') {
      const failure = typeof scanFailure === 'function' ? scanFailure() : scanFailure
      if (failure !== null && failure !== undefined) return failure
      const suggestions = typeof scanSuggestions === 'function' ? scanSuggestions() : scanSuggestions ?? SUGGESTIONS
      return {
        ok: true, workspace: '/work/a', suggestions, truncated: false,
        diagnostics: diagnostics ?? undefined, summary: {}, limits: {},
      }
    }
    if (path === '/configs/import') {
      const keys = JSON.parse(body ?? '{}').keys ?? []
      if (importMode === 'skipped') {
        return { ok: true, added: 0, skipped: keys.length, configIds: [], revision: state.revision }
      }
      const added = []
      let skipped = 0
      for (const key of keys) {
        const suggestion = SUGGESTIONS.find(item => item.key === key)
        if (suggestion === undefined || suggestion.existing === true) {
          skipped += 1
          continue
        }
        const configId = `cfg-new-${state.nextId}`
        state.nextId += 1
        state.configs.push({
          configId, label: suggestion.label, name: suggestion.label,
          command: suggestion.command, args: suggestion.args,
          cwd: suggestion.options?.cwd ?? '', order: state.configs.length * 1000 + 1000, group: null,
        })
        added.push(configId)
        if (importMode === 'partial') {
          state.revision += 1
          return {
            ok: false, code: 'label-taken', reason: 'label-taken', label: suggestion.label,
            added: added.length, skipped, configIds: added, revision: state.revision,
            ...(importFlags ?? {}),
          }
        }
      }
      state.revision += 1
      return { ok: true, added: added.length, skipped, configIds: added, revision: state.revision }
    }
    return { ok: true }
  }
  return { state, routes }
}

async function openEmptyScan(plugin) {
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await waitFor(plugin, () => plugin.document.querySelector('[data-role="empty-scan"]') !== null, '空态没有扫描入口')
  await plugin.click(plugin.document.querySelector('[data-role="empty-scan"]'))
  await waitFor(plugin, () => plugin.document.querySelector('[data-role="editor-scan"]') !== null
    && plugin.pageSession.editorScan?.loading !== true, '扫描面板没有打开')
}

const controlOf = (plugin, key) => plugin.document.querySelector(`[data-scan-checkbox="${key}"]`)
const scanCalls = (plugin) => plugin.calls.filter(call => call.path === '/configs/scan')
const importCalls = (plugin) => plugin.calls.filter(call => call.path === '/configs/import')
const editorLoads = (plugin) => plugin.calls.filter(call => call.path === '/editor')

test('真实接线:空态扫描、Esc 关闭、默认勾选与取消、导入后重读并选中新增配置、脏草稿禁用入口', async (t) => {
  const fake = board({ diagnostics: { unreadableDirs: 1, unreadableManifests: 1, oversizedManifests: 1 } })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)

  assert.ok(doc.querySelector('.rd-editor') !== null, '扫描入口先打开编辑器')
  assert.equal(scanCalls(plugin).length, 1)
  const scanCall = scanCalls(plugin)[0]
  assert.equal(scanCall.method, 'POST')
  assert.equal(scanCall.body, undefined, '扫描请求不带请求体')
  assert.equal(scanCall.headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.equal(doc.querySelector('[data-role="scan-status"]').textContent,
    '扫描到 4 条建议 · 已存在 1 条 · 已选 2 条 · 部分目录或清单无法读取 · 部分清单超出大小上限')

  assert.equal(controlOf(plugin, 'node:app').checked, true, '缺 selected 字段默认勾选')
  assert.equal(controlOf(plugin, 'py:svc').checked, true, 'selected=true 默认勾选')
  assert.equal(controlOf(plugin, 'go:tool').checked, false, 'selected=false 不勾选')
  assert.equal(controlOf(plugin, 'node:old').checked, false)
  assert.equal(controlOf(plugin, 'node:old').disabled, true, '已存在项不可选')
  assert.match(doc.querySelector('[data-scan-key="node:old"]').textContent, /已存在/)
  assert.equal(doc.querySelector('[data-scan-key="node:app"] [data-role="scan-command"]').textContent,
    'npm run dev --name "a b"', '命令预览保留带空格参数的引号')

  await plugin.keyDown(doc.body, 'Escape')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null, '非 busy 时 Esc 关闭扫描')
  assert.ok(doc.querySelector('.rd-editor') !== null, '编辑器保留')
  assert.notEqual(plugin.pageSession.editorState, null)
  assert.equal(plugin.pageSession.editorScan, null)

  await plugin.click(doc.querySelector('[data-editor-action="scan"]'))
  await waitFor(plugin, () => doc.querySelector('[data-scan-checkbox="node:app"]') !== null, '重新扫描失败')
  assert.equal(scanCalls(plugin).length, 2)

  await plugin.click(controlOf(plugin, 'py:svc'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected], ['node:app'], '取消勾选只影响选中的那一条')
  assert.equal(controlOf(plugin, 'py:svc').checked, false)
  const selectedBeforeExisting = [...plugin.pageSession.editorScan.selected]
  await plugin.click(controlOf(plugin, 'node:old'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected], selectedBeforeExisting, '已存在项点击不改变选择')

  const editorLoadsBefore = editorLoads(plugin).length
  const importBefore = importCalls(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === importBefore + 1
    && editorLoads(plugin).length === editorLoadsBefore + 1
    && plugin.pageSession.editorScan === null, '导入后没有重读编辑器')

  const importCall = importCalls(plugin).at(-1)
  assert.equal(importCall.method, 'POST')
  assert.deepEqual(JSON.parse(importCall.body), { keys: ['node:app'] })
  assert.equal(importCall.headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.equal(plugin.pageSession.editorState.selectedId, 'cfg-new-1', '重读后选中新增的第一条配置')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null, '导入成功后关闭扫描面板')
  assert.ok(doc.querySelector('.rd-editor') !== null, '导入后编辑器仍打开')
  assert.equal(plugin.pageSession.editorState.drafts.get('cfg-new-1').label, 'app')

  const label = doc.querySelector('.rd-editor [data-field="label"]')
  assert.ok(label !== null)
  await plugin.typeInto(label, 'changed')
  assert.equal(plugin.pageSession.editorState.dirty, true)
  const scanButton = doc.querySelector('[data-editor-action="scan"]')
  assert.equal(scanButton.disabled, true, '脏草稿禁用扫描')
  assert.equal(scanButton.getAttribute('title'), '先保存或取消当前修改再扫描')
  await plugin.click(doc.querySelector('[data-role="editor-list-more"]'))
  const menuItem = doc.querySelector('.rd-editor__more-menu [data-action="scan"]')
  assert.ok(menuItem !== null)
  assert.equal(menuItem.disabled, true)
  assert.equal(menuItem.getAttribute('title'), '先保存或取消当前修改再扫描')
  const scanCountBeforeClick = scanCalls(plugin).length
  await plugin.click(menuItem)
  assert.equal(scanCalls(plugin).length, scanCountBeforeClick, '禁用的菜单项不发起扫描')
})

test('真实接线:筛选只影响显示、空匹配与清除恢复，全选和导入仍覆盖全部可新增项', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const filter = () => doc.querySelector('[data-role="scan-filter"]')
  assert.equal(filter().value, '')
  assert.equal(doc.querySelector('[data-role="scan-filter-scope"]'), null)
  assert.doesNotMatch(doc.querySelector('[data-role="scan-status"]').textContent, /匹配/)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 4, '无筛选时原有列表完整')

  await plugin.typeInto(filter(), 'PYTHON')
  assert.equal(plugin.pageSession.editorScan.filter, 'PYTHON')
  assert.deepEqual([...doc.querySelectorAll('[data-role="scan-group"]')].map(node => node.dataset.kind), ['python'])
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 1)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /匹配 1 条/)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加所选（2）', '隐藏的已选项仍计入')
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['node:app', 'py:svc'])
  assert.ok(doc.querySelector('[data-role="scan-filter-scope"]') !== null, '筛选时明确全选范围')

  await plugin.typeInto(filter(), 'does-not-exist')
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 0)
  assert.equal(doc.querySelector('[data-role="scan-empty"]').textContent, '没有匹配的建议')
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /匹配 0 条/)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加所选（2）')

  await plugin.typeInto(filter(), '')
  assert.equal(doc.querySelector('[data-role="scan-empty"]'), null)
  assert.doesNotMatch(doc.querySelector('[data-role="scan-status"]').textContent, /匹配/)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 4)
  assert.equal(doc.querySelector('[data-role="scan-filter-scope"]'), null)

  await plugin.typeInto(filter(), 'python')
  await plugin.click(doc.querySelector('[data-role="scan-toggle-all"]'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['go:tool', 'node:app', 'py:svc'],
    '筛选时全选仍作用于全部可新增项')
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 1)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /已选 3 条/)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加所选（3）')
  assert.ok(doc.querySelector('[data-role="scan-filter-scope"]') !== null)

  const importBefore = importCalls(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === importBefore + 1, '筛选状态下导入未发出')
  assert.deepEqual(JSON.parse(importCalls(plugin).at(-1).body), { keys: ['node:app', 'py:svc', 'go:tool'] },
    '隐藏的已选项随导入提交')
})

test('真实接线:重新扫描保留仍可新增项的选择，新 key 才用默认规则', async (t) => {
  let current = SUGGESTIONS
  const fake = board({ scanSuggestions: () => current })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  await plugin.click(controlOf(plugin, 'py:svc'))
  await plugin.click(controlOf(plugin, 'node:app'))
  await plugin.click(controlOf(plugin, 'go:tool'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected], ['go:tool'])

  current = [
    { key: 'node:app', kind: 'node', label: 'app', command: 'npm', args: ['run', 'dev'], options: { cwd: '' }, source: 'package.json', existing: false, selected: true },
    { key: 'py:svc', kind: 'python', label: 'svc', command: 'uvicorn', args: ['main:app'], options: { cwd: '' }, source: 'pyproject.toml', existing: false, selected: true },
    { key: 'go:tool', kind: 'go', label: 'tool', command: 'go', args: ['run', '.'], options: { cwd: '' }, source: 'go.mod', existing: false, selected: false },
    { key: 'node:old', kind: 'node', label: '旧配置', command: 'node', args: ['index.js'], options: { cwd: '' }, source: 'package.json', existing: true, selected: true },
    { key: 'new:on', kind: 'node', label: 'new', command: 'npm', args: ['test'], options: { cwd: '' }, source: 'package.json', existing: false },
    { key: 'new:off', kind: 'node', label: 'new-off', command: 'node', args: ['x'], options: { cwd: '' }, source: 'package.json', existing: false, selected: false },
  ]
  const scanBefore = scanCalls(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => scanCalls(plugin).length === scanBefore + 1
    && plugin.pageSession.editorScan?.loading === false
    && plugin.pageSession.editorScan?.result?.suggestions?.length === current.length, '重扫未完成')
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['go:tool', 'new:on'],
    '上次未选的仍不选，上次选的仍选，新 key 按默认规则')
  assert.equal(controlOf(plugin, 'node:app').checked, false)
  assert.equal(controlOf(plugin, 'py:svc').checked, false)
  assert.equal(controlOf(plugin, 'go:tool').checked, true)
  assert.equal(controlOf(plugin, 'new:on').checked, true)
  assert.equal(controlOf(plugin, 'new:off').checked, false)
  assert.equal(controlOf(plugin, 'node:old').disabled, true)
})

test('真实接线:筛选输入框保持焦点，Esc 关闭扫描并回到扫描按钮', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const input = doc.querySelector('[data-role="scan-filter"]')
  input.focus()
  assert.equal(doc.activeElement, input)
  await plugin.typeInto(input, 'python')
  assert.equal(doc.activeElement, input, '筛选重绘后输入框保持焦点')
  assert.equal(input.value, 'python')
  await plugin.keyDown(input, 'Escape')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.ok(doc.querySelector('.rd-editor') !== null, '关闭扫描后编辑器保留')
  assert.equal(doc.activeElement, doc.querySelector('[data-editor-action="scan"]'), '关闭后焦点回到扫描按钮')
})

test('真实接线:扫描失败显示中文错误且保留当前编辑器', async (t) => {
  const fake = board({ scanFailure: { ok: false, code: 'workspace/unavailable', reason: 'no-workspace' } })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const alert = doc.querySelector('[data-role="scan-error"]')
  assert.ok(alert !== null)
  assert.equal(alert.getAttribute('role'), 'alert')
  assert.match(alert.textContent, /扫描失败：工作区不可用/)
  assert.equal(alert.textContent.includes('workspace/unavailable'), false, '不展示内部代号')
  assert.equal(alert.textContent.includes('no-workspace'), false, '不展示内部原因代号')
  assert.ok(doc.querySelector('.rd-editor') !== null, '扫描失败不清空编辑器')
  assert.notEqual(plugin.pageSession.editorState, null)
  assert.equal(doc.querySelector('.rd-editor [data-field="command"]')?.value, '', '原先的空白草稿仍在')
  assert.equal(importCalls(plugin).length, 0)

  await plugin.click(doc.querySelector('[data-role="scan-close"]'))
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.ok(doc.querySelector('.rd-editor') !== null, '关闭扫描面板不关闭编辑器')
})

test('真实接线:导入部分失败提示已添加数量并重读编辑器保留扫描面板', async (t) => {
  const fake = board({ importMode: 'partial' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const editorLoadsBefore = editorLoads(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === 1
    && plugin.pageSession.editorScan?.busy === false
    && typeof plugin.pageSession.editorScan?.error === 'string', '部分失败后没有给出错误')
  assert.equal(editorLoads(plugin).length, editorLoadsBefore + 1, '已写入部分配置后重读编辑器')
  assert.deepEqual(JSON.parse(importCalls(plugin)[0].body), { keys: ['node:app', 'py:svc'] })
  const alert = doc.querySelector('[data-role="scan-error"]')
  assert.ok(alert !== null)
  assert.equal(alert.getAttribute('role'), 'alert')
  assert.match(alert.textContent, /已添加 1 条，剩余配置未写入/)
  assert.match(alert.textContent, /配置名冲突，请重新扫描/)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, '失败后扫描面板保留')
  assert.ok(doc.querySelector('.rd-editor') !== null)
  assert.equal(plugin.pageSession.editorState.selectedId, 'cfg-new-1')
  assert.equal(plugin.pageSession.editorState.drafts.get('cfg-new-1')?.label, 'app')
})

test('真实接线:导入失败携带回滚失败/保留外部标志时追加明确提示', async (t) => {
  const fake = board({
    importMode: 'partial',
    importFlags: { restoreFailed: true, inconsistent: true, keptExternal: true },
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const editorLoadsBefore = editorLoads(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === 1
    && plugin.pageSession.editorScan?.busy === false
    && typeof plugin.pageSession.editorScan?.error === 'string', '带恢复标志的导入失败未落地')
  assert.equal(editorLoads(plugin).length, editorLoadsBefore + 1, '已写入部分配置后仍重读编辑器')
  const alert = doc.querySelector('[data-role="scan-error"]')
  assert.ok(alert !== null)
  assert.match(alert.textContent, /已添加 1 条，剩余配置未写入：配置名冲突，请重新扫描/)
  assert.match(alert.textContent, /文件可能未完全恢复，请重新打开编辑器核对\/重新加载/)
  assert.match(alert.textContent, /检测到外部修改，已保留外部内容/)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, '失败后扫描面板保留')
  assert.equal(plugin.pageSession.editorState.selectedId, 'cfg-new-1')
})

test('真实接线:导入全部跳过保持扫描面板并提示没有新增配置', async (t) => {
  const fake = board({ importMode: 'skipped' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const editorLoadsBefore = editorLoads(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === 1
    && plugin.pageSession.editorScan?.busy === false
    && typeof plugin.pageSession.editorScan?.notice === 'string', '全部跳过提示没有出现')
  assert.equal(editorLoads(plugin).length, editorLoadsBefore, '全部跳过不重读编辑器')
  const notice = doc.querySelector('[data-role="scan-notice"]')
  assert.ok(notice !== null)
  assert.match(notice.textContent, /没有新增配置，已跳过 2 条/)
  assert.equal(doc.querySelector('[data-role="scan-error"]'), null)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, '全部跳过时扫描面板保留')
  assert.ok(doc.querySelector('.rd-editor') !== null)
})

test('真实接线:全选/取消全选、面板可访问性与焦点回归、loading 单行提示', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const panel = doc.querySelector('[data-role="editor-scan"]')
  assert.equal(panel.getAttribute('role'), 'dialog')
  assert.equal(panel.getAttribute('aria-modal'), 'true')
  assert.equal(doc.activeElement, panel, '打开后焦点进入扫描面板')

  const toggleAll = () => doc.querySelector('[data-role="scan-toggle-all"]')
  assert.equal(toggleAll().textContent, '全选')
  await plugin.click(toggleAll())
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['go:tool', 'node:app', 'py:svc'])
  assert.equal(controlOf(plugin, 'go:tool').checked, true)
  assert.equal(controlOf(plugin, 'node:old').checked, false, '已存在项不参与全选')
  assert.equal(controlOf(plugin, 'node:old').disabled, true)
  assert.equal(toggleAll().textContent, '取消全选')
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /已存在 1 条 · 已选 3 条/)
  await plugin.click(toggleAll())
  assert.equal(plugin.pageSession.editorScan.selected.size, 0)
  assert.equal(controlOf(plugin, 'node:app').checked, false)
  assert.equal(toggleAll().textContent, '全选')

  const release = plugin.hold('/configs/scan')
  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === true, '重扫未进入 loading')
  assert.equal(toggleAll().disabled, true, 'loading 时禁用全选')
  const loadingText = doc.querySelector('[data-role="editor-scan"]').textContent
  assert.equal((loadingText.match(/正在扫描…/g) ?? []).length, 1, 'loading 只显示一行')
  assert.equal(doc.querySelectorAll('.rd-editor__scan-loading').length, 0)
  await plugin.React.act(async () => { release() })
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false, '重扫未完成')

  await plugin.keyDown(doc.body, 'Escape')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.equal(doc.activeElement, doc.querySelector('[data-editor-action="scan"]'), '关闭后焦点回到扫描按钮')
})

test('真实接线:重扫失败清空旧结果并保留编辑器', async (t) => {
  let failure = null
  const fake = board({ scanFailure: () => failure })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.ok(controlOf(plugin, 'node:app') !== null)
  failure = { ok: false, code: 'config/corrupted', reason: 'broken-file' }
  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false
    && typeof plugin.pageSession.editorScan?.error === 'string', '重扫失败未落地')
  assert.equal(doc.querySelectorAll('[data-scan-checkbox]').length, 0, '失败后旧结果清空')
  assert.equal(doc.querySelectorAll('[data-role="scan-group"]').length, 0)
  assert.ok(doc.querySelector('.rd-editor') !== null, '编辑器保留')
  const alert = doc.querySelector('[data-role="scan-error"]')
  assert.ok(alert !== null)
  assert.equal(alert.getAttribute('role'), 'alert')
  assert.match(alert.textContent, /配置文件损坏/)
  assert.equal(alert.textContent.includes('config/corrupted'), false, '不展示内部代号')
})

test('真实接线:关闭编辑器清空扫描状态', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null)
  await plugin.click(doc.querySelector('.rd-editor-close'))
  await waitFor(plugin, () => plugin.pageSession.editorState === null
    && plugin.pageSession.editorScan === null, '关闭编辑器后扫描状态仍在')
  assert.equal(doc.querySelector('.rd-editor'), null)
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
})

test('真实接线:编辑器重新加载清空扫描状态', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  // 构造冲突横幅以走编辑器的重新加载出口
  plugin.pageSession.editorState = {
    ...plugin.pageSession.editorState,
    saveError: { kind: 'conflict' },
    conflict: { rounds: 2 },
  }
  await plugin.click(controlOf(plugin, 'py:svc'))
  const reload = doc.querySelector('.rd-editor__banner-action--reload')
  assert.ok(reload !== null, '冲突横幅提供重新加载')
  await plugin.click(reload)
  const confirm = doc.querySelector('.rd-editor-reload-confirm')
  assert.ok(confirm !== null, '重新加载先二次确认')
  await plugin.click(confirm)
  await waitFor(plugin, () => plugin.pageSession.editorState === null
    && plugin.pageSession.editorScan === null, '重新加载后扫描状态仍在')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.equal(doc.querySelector('.rd-editor'), null)
})

test('真实接线:切换工作区重新应用后清空扫描状态', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null)
  await plugin.React.act(async () => {
    plugin.snapshots.sessions.set(sessionsState(SESSION_B))
    plugin.teardown()
    plugin.exports.apply(plugin.ctx)
  })
  await plugin.refresh()
  assert.equal(plugin.pageSession.editorState, null)
  assert.equal(plugin.pageSession.editorScan, null)
  assert.equal(doc.querySelector('.rd-editor'), null)
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
})

test('真实接线:导入 busy 时 Esc 不关扫描,放行后完成导入', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  const release = plugin.hold('/configs/import')
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => plugin.pageSession.editorScan?.busy === true, '导入未进入 busy')
  assert.equal(doc.querySelector('[data-role="scan-import"]').disabled, true)
  assert.equal(doc.querySelector('[data-role="scan-close"]').disabled, true)
  assert.equal(doc.querySelector('[data-role="scan-rescan"]').disabled, true)
  assert.equal(doc.querySelector('[data-role="scan-toggle-all"]').disabled, true)
  assert.equal(controlOf(plugin, 'node:app').disabled, true)
  const filterInput = doc.querySelector('[data-role="scan-filter"]')
  assert.equal(filterInput.disabled, true, 'busy 时筛选输入禁用')
  const busyScan = plugin.pageSession.editorScan
  const propsKey = Object.keys(filterInput).find(key => key.startsWith('__reactProps$'))
  assert.equal(typeof filterInput[propsKey]?.onChange, 'function', '筛选输入挂了 React onChange')
  await plugin.React.act(async () => {
    filterInput[propsKey].onChange({ currentTarget: { value: 'busy-filter' } })
  })
  await plugin.refresh()
  assert.equal(plugin.pageSession.editorScan, busyScan, 'busy 中筛选回调不改扫描状态')
  assert.equal(plugin.pageSession.editorScan.busy, true)
  assert.equal(plugin.pageSession.editorScan.filter, '')

  await plugin.keyDown(doc.body, 'Escape')
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, 'busy 时 Esc 不关扫描')
  assert.ok(doc.querySelector('.rd-editor') !== null)

  await plugin.React.act(async () => { release() })
  await waitFor(plugin, () => plugin.pageSession.editorScan === null, '导入完成后扫描面板没有关闭')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.equal(plugin.pageSession.editorState.selectedId, 'cfg-new-1')
})
