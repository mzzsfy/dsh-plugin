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
import { SCAN_KIND_LABELS } from '../src/model/scan-view.js'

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

async function openScanWhileLoading(plugin) {
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await waitFor(plugin, () => plugin.document.querySelector('[data-role="empty-scan"]') !== null, '空态没有扫描入口')
  await plugin.click(plugin.document.querySelector('[data-role="empty-scan"]'))
  await waitFor(plugin, () => plugin.document.querySelector('[data-role="editor-scan"]') !== null
    && plugin.pageSession.editorScan?.loading === true
    && plugin.calls.some(call => call.path === '/configs/scan'), '流式识别面板没有进入加载态')
}

function ndjsonStream() {
  const encoder = new TextEncoder()
  let controller = null
  const stream = new ReadableStream({
    start(value) { controller = value },
  })
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    }),
    send(text) { controller.enqueue(encoder.encode(text)) },
    close() { controller.close() },
  }
}

const controlOf = (plugin, key) => plugin.document.querySelector(`[data-scan-checkbox="${key}"]`)
const scanGroupOf = (plugin, key) => plugin.document.querySelector(`[data-role="scan-group"][data-group-key="${key}"]`)
const groupSwitchOf = (plugin, dimension) => plugin.document.querySelector(`[data-role="scan-group-switch"][data-dimension="${dimension}"]`)
const topLevelScanGroups = plugin => [...plugin.document.querySelectorAll('[data-role="scan-group"]')]
  .filter(group => group.parentElement?.closest('[data-role="scan-group"]') === null)
const scanCalls = (plugin) => plugin.calls.filter(call => call.path === '/configs/scan')
const importCalls = (plugin) => plugin.calls.filter(call => call.path === '/configs/import')
const editorLoads = (plugin) => plugin.calls.filter(call => call.path === '/editor')

test('扫描视觉:实际注入样式覆盖全部分类色、选中蓝作用域与轻量行底', async (t) => {
  const fake = board()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const css = plugin.document.getElementById('rd-style')?.textContent ?? ''
  assert.ok(css.length > 0, '客户端样式已注入')
  const colorStart = css.indexOf('/* 扫描结果的分类识别色与选中蓝')
  const colorEnd = css.indexOf('/* ---------- 悬浮球', colorStart)
  assert.ok(colorStart >= 0 && colorEnd > colorStart)
  const colorCss = css.slice(colorStart, colorEnd)
  const blockAt = (selector) => {
    const at = colorCss.indexOf(selector)
    assert.ok(at >= 0, `缺少 ${selector}`)
    const open = colorCss.indexOf('{', at)
    const close = colorCss.indexOf('}', open)
    return colorCss.slice(open + 1, close)
  }
  const tonesOf = (block) => [...block.matchAll(/--rd-scan-kind-([a-z]+): hsl\((\d+) (\d+)% (\d+)%\)/g)]
    .map(match => ({
      kind: match[1], hue: Number(match[2]), saturation: Number(match[3]), light: Number(match[4]),
    }))
  const lightTones = tonesOf(blockAt('.rd-editor-overlay {'))
  const darkTones = tonesOf(blockAt('[data-ds-dark-theme] .rd-editor-overlay {'))
  const kinds = Object.keys(SCAN_KIND_LABELS)
  assert.deepEqual(lightTones.map(tone => tone.kind), kinds)
  assert.deepEqual(darkTones.map(tone => tone.kind), kinds)
  assert.equal(new Set(lightTones.map(tone => tone.hue)).size, kinds.length)
  for (let index = 0; index < kinds.length; index += 1) {
    assert.ok(lightTones[index].saturation >= 70, `${kinds[index]} 分类色饱和度达到区分色门槛`)
    assert.ok(darkTones[index].light > lightTones[index].light, `${kinds[index]} 暗色有独立亮度`)
    assert.ok(colorCss.includes(`[data-kind="${kinds[index]}"] { --rd-scan-tone: var(--rd-scan-kind-${kinds[index]}); }`),
      `${kinds[index]} 的分类色映射到语言组`)
  }
  assert.match(blockAt('.rd-editor-overlay {'), /--rd-scan-tone:\s*var\(--dsw-alias-label-tertiary\);/)
  assert.match(blockAt('.rd-editor-overlay {'), /--rd-scan-active:\s*var\(--dsw-alias-state-business-primary\);/)

  const scanStart = css.indexOf('.rd-editor__scan { position: absolute;')
  const scanEnd = css.indexOf('/* 右键菜单:', scanStart)
  assert.ok(scanStart >= 0 && scanEnd > scanStart)
  const scanCss = css.slice(scanStart, scanEnd)
  const scanBlock = (selector) => {
    const at = scanCss.indexOf(selector)
    assert.ok(at >= 0, `缺少 ${selector}`)
    const open = scanCss.indexOf('{', at)
    const close = scanCss.indexOf('}', open)
    return scanCss.slice(open + 1, close)
  }
  assert.doesNotMatch(scanCss, /--rd-accent/, '扫描面板不重配品牌 accent，底部主按钮仍用宿主品牌色')
  assert.doesNotMatch(scanCss, /rd-button-primary/, '扫描面板不覆写主按钮填充')
  assert.match(css, /\.rd-button-primary:not\(:disabled\) \{\s*background: var\(--rd-accent\);/)
  assert.match(scanCss, /\.rd-editor__scan-group-checkbox:checked \+ \.rd-editor__scan-group-box,[\s\S]*?background: var\(--rd-scan-active\)/)
  assert.match(scanCss, /\.rd-editor__scan-group-option input:checked \+ \.rd-switch__track \{ background: var\(--rd-scan-active\)/)
  const itemCheck = scanBlock('.rd-editor__scan-item-check {')
  assert.match(itemCheck, /width: 28px;/)
  assert.match(itemCheck, /height: 20px;/)
  const itemBox = scanBlock('.rd-editor__scan-item-box {')
  assert.match(itemBox, /width: 16px;/)
  assert.match(itemBox, /height: 16px;/)
  assert.match(itemBox, /border: 1px solid var\(--dsw-alias-border-l3\);/)
  assert.match(itemBox, /border-radius: 2px;/)
  assert.match(scanBlock('.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box {'), /background: var\(--rd-scan-active\);/)
  const itemCheckMark = scanBlock('.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box::after {')
  assert.match(itemCheckMark, /width: 4px;/)
  assert.match(itemCheckMark, /height: 8px;/)
  assert.match(itemCheckMark, /border-right: 2px solid currentColor;/)
  assert.match(itemCheckMark, /border-bottom: 2px solid currentColor;/)
  assert.match(itemCheckMark, /transform: translateY\(-1px\) rotate\(45deg\);/)
  assert.match(itemCheckMark, /opacity: 1;/)
  assert.match(scanBlock('.rd-editor__scan-item-checkbox:focus-visible + .rd-editor__scan-item-box {'), /outline: 2px solid var\(--rd-scan-active\);/)
  assert.match(scanBlock('.rd-editor__scan-item-checkbox:disabled + .rd-editor__scan-item-box {'), /opacity: 0\.5;/)
  assert.match(scanBlock('label.rd-editor__scan-item:hover {'), /background: var\(--rd-bg-hover\);/)
  assert.doesNotMatch(scanCss, /\.rd-editor__scan-item \.rd-switch__track/, '条目不再沿用开关轨道样式')
  assert.match(scanCss, /\.rd-editor__scan-group\[data-group-type="language"\] > \.rd-editor__scan-group-head \{/)
  assert.ok(scanCss.includes('.rd-editor__scan > .rd-editor__detail-head { flex: none; }'))
  assert.ok(scanCss.includes('background: color-mix(in srgb, var(--rd-bg-muted) 70%, var(--rd-bg-panel))'))
})

test('真实接线:空态扫描、Esc 关闭、默认勾选与取消、导入后重读并选中新增配置、脏草稿禁用入口', async (t) => {
  const fake = board({ diagnostics: { unreadableDirs: 1, unreadableManifests: 1, oversizedManifests: 1, incompleteEntryProbes: 0 } })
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
    '找到 3 个可添加的运行方式 · 已选 2 个 · 1 个已在看板中 · 部分目录或清单无法读取 · 部分清单超出大小上限')

  assert.equal(controlOf(plugin, 'node:app').checked, true, '缺 selected 字段默认勾选')
  assert.equal(controlOf(plugin, 'py:svc').checked, true, 'selected=true 默认勾选')
  assert.equal(controlOf(plugin, 'go:tool').checked, false, 'selected=false 不勾选')
  assert.equal(controlOf(plugin, 'node:old'), null, '已在看板中的项不渲染勾选框')
  assert.match(doc.querySelector('[data-scan-key="node:old"]').textContent, /已在看板中/)
  assert.equal(doc.querySelector('[data-scan-key="node:app"] [data-role="scan-command"]').textContent,
    'npm run dev --name "a b"', '命令预览保留带空格参数的引号')
  const rowCommand = doc.querySelector('[data-scan-key="go:tool"] [data-role="scan-command"]')
  await plugin.click(rowCommand)
  assert.equal(controlOf(plugin, 'go:tool').checked, true, '点击条目正文同样勾选')
  assert.ok(plugin.pageSession.editorScan.selected.has('go:tool'))
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /已选 3 个/)
  await plugin.click(rowCommand)
  assert.equal(controlOf(plugin, 'go:tool').checked, false, '再次点击条目正文取消勾选')
  assert.equal(plugin.pageSession.editorScan.selected.has('go:tool'), false)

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
  await plugin.click(doc.querySelector('[data-scan-key="node:old"]'))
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
  const success = doc.querySelector('[data-banner="import-success"]')
  assert.ok(success !== null, '导入成功横幅出现')
  assert.equal(success.getAttribute('role'), 'status')
  assert.match(success.textContent,
    /已添加 1 个运行配置，并已自动保存。关闭此窗口后，在运行看板中选中配置，点击运行按钮即可启动。/)
  assert.equal(doc.activeElement, success, '焦点从关闭的扫描面板移到成功横幅')
  assert.equal(doc.querySelector('[data-role="editor-scan-entry"]'), null, '已有配置后不再常驻文字入口')

  const label = doc.querySelector('.rd-editor [data-field="label"]')
  assert.ok(label !== null)
  label.focus()
  await plugin.typeInto(label, 'changed')
  assert.equal(plugin.pageSession.editorState.dirty, true)
  assert.equal(plugin.pageSession.editorState.importSuccess, 0, '开始编辑后清掉旧导入成功计数')
  assert.equal(doc.querySelector('[data-banner="import-success"]'), null, '开始编辑后移除旧成功横幅')
  assert.equal(doc.activeElement, label, '编辑输入不被旧成功横幅抢焦点')
  const scanButton = doc.querySelector('[data-editor-action="scan"]')
  assert.equal(scanButton.disabled, true, '脏草稿禁用扫描')
  assert.equal(scanButton.getAttribute('title'), '先保存或取消当前修改再自动识别')
  await plugin.click(doc.querySelector('[data-role="editor-list-more"]'))
  const menuItem = doc.querySelector('.rd-editor__more-menu [data-action="scan"]')
  assert.ok(menuItem !== null)
  assert.equal(menuItem.disabled, true)
  assert.equal(menuItem.getAttribute('title'), '先保存或取消当前修改再自动识别')
  const scanCountBeforeClick = scanCalls(plugin).length
  await plugin.click(menuItem)
  assert.equal(scanCalls(plugin).length, scanCountBeforeClick, '禁用的菜单项不发起扫描')
})

test('真实接线:全选只作用于当前显示、隐藏已选仍保留并导入', async (t) => {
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
  assert.doesNotMatch(doc.querySelector('[data-role="scan-status"]').textContent, /当前显示|另有/)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 4, '无筛选时原有列表完整')

  await plugin.typeInto(filter(), 'PYTHON')
  assert.equal(plugin.pageSession.editorScan.filter, 'PYTHON')
  assert.deepEqual(
    [...doc.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
    ['python'],
  )
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 1)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /找到 3 个可添加的运行方式 · 已选 2 个/)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /另有 1 个已选项未显示/)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /当前显示 1 个/)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加 2 个运行配置', '隐藏的已选项仍计入')
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['node:app', 'py:svc'])
  assert.equal(doc.querySelector('[data-role="scan-filter-scope"]').textContent, '全选只作用于当前显示项')
  assert.equal(doc.querySelector('[data-role="scan-toggle-all"]').textContent, '取消全选')

  await plugin.click(doc.querySelector('[data-role="scan-toggle-all"]'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['node:app'],
    '取消全选只移除当前显示项，隐藏的已选项保留')
  assert.equal(controlOf(plugin, 'py:svc').checked, false)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加 1 个运行配置')

  await plugin.click(doc.querySelector('[data-role="scan-toggle-all"]'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['node:app', 'py:svc'],
    '全选只新增当前显示项，不清掉隐藏的已选项')
  assert.equal(doc.querySelector('[data-role="scan-toggle-all"]').textContent, '取消全选')

  await plugin.typeInto(filter(), 'does-not-exist')
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 0)
  assert.equal(doc.querySelector('[data-role="scan-empty"]').textContent, '没有符合条件的运行方式。清空搜索查看全部。')
  assert.equal(doc.querySelector('[data-role="scan-manual"]'), null, '筛选无匹配时不显示手动新建按钮')
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /另有 2 个已选项未显示/)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /当前显示 0 个/)
  assert.equal(doc.querySelector('[data-role="scan-import"]').textContent, '添加 2 个运行配置')

  await plugin.typeInto(filter(), '')
  assert.equal(doc.querySelector('[data-role="scan-empty"]'), null)
  assert.doesNotMatch(doc.querySelector('[data-role="scan-status"]').textContent, /当前显示|另有/)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, 4)
  assert.equal(doc.querySelector('[data-role="scan-filter-scope"]'), null)

  await plugin.typeInto(filter(), 'python')
  const importBefore = importCalls(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === importBefore + 1, '筛选状态下导入未发出')
  assert.deepEqual(JSON.parse(importCalls(plugin).at(-1).body), { keys: ['node:app', 'py:svc'] },
    '隐藏的已选项随导入提交')
})

test('真实接线:语言类型与文件夹开关默认开启,切换不改扫描状态也不重新请求', async (t) => {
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
  let switches = [...doc.querySelectorAll('[data-role="scan-group-switch"]')]
  assert.deepEqual(switches.map(node => [node.dataset.dimension, node.checked]), [
    ['language', true],
    ['folder', true],
  ])
  assert.deepEqual(switches.map(node => node.closest('label').querySelector('.rd-editor__scan-group-option-label').textContent), [
    '语言类型',
    '文件夹',
  ])
  const languageGroups = () => [...doc.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')]
  assert.deepEqual(languageGroups().map(node => node.dataset.kind), ['node', 'python', 'go'])
  assert.deepEqual(languageGroups().map(node => node.querySelector('.rd-editor__scan-group-name').textContent), [
    'Node.js', 'Python', 'Go',
  ])
  assert.deepEqual(languageGroups().map(node => node.querySelector('[data-role="scan-group-count"]').textContent), [
    '2 项', '1 项', '1 项',
  ])
  assert.equal(languageGroups().reduce((total, group) =>
    total + Number(group.querySelector('[data-role="scan-group-count"]').dataset.count), 0),
  SUGGESTIONS.length, '语言组计数总和等于结果条目数')
  assert.ok(scanGroupOf(plugin, 'language:node/folder:root') !== null)
  assert.ok(scanGroupOf(plugin, 'language:node/folder:relative:app') !== null)

  const scanBefore = plugin.pageSession.editorScan
  const resultBefore = scanBefore.result
  const selectedBefore = [...scanBefore.selected]
  const scanCallsBefore = scanCalls(plugin).length
  const dirtyBefore = plugin.pageSession.editorState?.dirty

  await plugin.click(groupSwitchOf(plugin, 'folder'))
  assert.equal(groupSwitchOf(plugin, 'folder').checked, false)
  assert.equal(groupSwitchOf(plugin, 'language').checked, true)
  assert.equal(doc.querySelector('[data-role="scan-group"][data-group-type="folder"]'), null)
  assert.equal(scanGroupOf(plugin, 'language:node').querySelectorAll(':scope > .rd-editor__scan-group-items > [data-role="scan-item"]').length,
    2, '只开语言类型时语言组直接列出条目')
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, SUGGESTIONS.length)

  await plugin.click(groupSwitchOf(plugin, 'language'))
  assert.equal(groupSwitchOf(plugin, 'language').checked, false)
  assert.equal(groupSwitchOf(plugin, 'folder').checked, false)
  assert.equal(doc.querySelectorAll('[data-role="scan-group"]').length, 0)
  assert.equal(doc.querySelectorAll('[data-role="scan-group-checkbox"]').length, 0)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, SUGGESTIONS.length)

  await plugin.click(groupSwitchOf(plugin, 'folder'))
  assert.equal(groupSwitchOf(plugin, 'language').checked, false)
  assert.equal(groupSwitchOf(plugin, 'folder').checked, true)
  assert.equal(doc.querySelectorAll('[data-role="scan-group"][data-group-type="language"]').length, 0)
  assert.deepEqual(topLevelScanGroups(plugin).map(group => group.querySelector('.rd-editor__scan-group-name').textContent), [
    '项目根目录',
  ])
  assert.ok(scanGroupOf(plugin, 'folder:relative:app') !== null)
  assert.ok(scanGroupOf(plugin, 'folder:relative:svc') !== null)
  assert.ok(scanGroupOf(plugin, 'folder:relative:tool') !== null)
  assert.equal(doc.querySelectorAll('[data-role="scan-item"]').length, SUGGESTIONS.length)
  assert.equal(scanCalls(plugin).length, scanCallsBefore, '切换分组不发起扫描请求')
  assert.equal(plugin.pageSession.editorScan, scanBefore, '切换分组不改扫描状态对象')
  assert.equal(plugin.pageSession.editorScan.result, resultBefore)
  assert.equal(plugin.pageSession.editorScan.filter, '')
  assert.deepEqual([...plugin.pageSession.editorScan.selected], selectedBefore)
  assert.equal(plugin.pageSession.editorState?.dirty, dirtyBefore)
})

test('真实接线:文件夹分组覆盖根目录与缺失/非法 cwd 的其他兜底', async (t) => {
  const suggestions = [
    { key: 'root:empty', kind: 'node', label: 'empty', command: 'npm', args: ['start'], options: { cwd: '' }, source: 'package.json', existing: false },
    { key: 'root:folder', kind: 'node', label: 'folder', command: 'npm', args: ['run', 'start'], options: { cwd: '${workspaceFolder}' }, source: 'package.json', existing: false },
    { key: 'root:null', kind: 'node', label: 'null-root', command: 'node', args: ['null.js'], options: { cwd: null }, source: 'package.json', existing: false },
    { key: 'other:missing', kind: 'node', label: 'missing', command: 'sh', args: ['run.sh'], source: 'Makefile', existing: false },
    { key: 'other:bad', kind: 'node', label: 'bad', command: 'sh', args: ['bad.sh'], options: { cwd: 42 }, source: 'Makefile', existing: false },
  ]
  const fake = board({ scanSuggestions: suggestions })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  await plugin.click(groupSwitchOf(plugin, 'language'))
  const groups = topLevelScanGroups(plugin)
  assert.deepEqual(groups.map(node => node.querySelector('.rd-editor__scan-group-name').textContent), ['项目根目录', '其他'])
  assert.deepEqual(groups.map(node => Number(node.querySelector('[data-role="scan-group-count"]').dataset.count)), [3, 2])
  assert.equal(groups.reduce((total, node) => total + Number(node.querySelector('[data-role="scan-group-count"]').dataset.count), 0),
    suggestions.length)
  assert.match(groups[0].textContent, /位置：项目根目录/)
  assert.match(groups[1].textContent, /位置：未分类/)
})

test('真实接线:组级多选批量更新选择,不发请求也不改结果与筛选', async (t) => {
  const suggestions = [
    {
      key: 'node:a', kind: 'node', label: 'a', command: 'npm', args: ['run', 'a'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: true,
    },
    {
      key: 'node:b', kind: 'node', label: 'b', command: 'npm', args: ['run', 'b'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'node:c', kind: 'node', label: 'c', command: 'npm', args: ['run', 'c'],
      options: { cwd: '' }, source: 'package.json', existing: false, selected: false,
    },
    {
      key: 'node:old', kind: 'node', label: 'old', command: 'node', args: ['old.js'],
      options: { cwd: '' }, source: 'package.json', existing: true, selected: false,
      existingConfigId: 'cfg-old', existingLabel: '旧配置',
    },
    {
      key: 'py:x', kind: 'python', label: 'x', command: 'python', args: ['x.py'],
      options: { cwd: '' }, source: 'pyproject.toml', existing: false, selected: false,
    },
  ]
  const fake = board({ scanSuggestions: suggestions })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.deepEqual([...plugin.pageSession.editorScan.selected], ['node:a'])
  const parentGroup = () => scanGroupOf(plugin, 'language:node')
  const childGroup = () => scanGroupOf(plugin, 'language:node/folder:root')
  let parentInput = parentGroup().querySelector('[data-role="scan-group-checkbox"]')
  let childInput = childGroup().querySelector('[data-role="scan-group-checkbox"]')
  assert.equal(parentInput.checked, false)
  assert.equal(parentInput.indeterminate, true)
  assert.equal(childInput.indeterminate, true)
  assert.match(parentInput.getAttribute('aria-label'), /可添加 3/)
  assert.match(parentInput.getAttribute('aria-label'), /已选 1/)

  const scanBefore = plugin.pageSession.editorScan
  const resultBefore = scanBefore.result
  const callsBefore = plugin.calls.length
  const dirtyBefore = plugin.pageSession.editorState?.dirty
  await plugin.click(parentInput)
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['node:a', 'node:b', 'node:c'])
  assert.equal(plugin.pageSession.editorScan.result, resultBefore)
  assert.equal(plugin.pageSession.editorScan.filter, '')
  assert.equal(plugin.pageSession.editorScan.loading, scanBefore.loading)
  assert.equal(plugin.pageSession.editorScan.busy, scanBefore.busy)
  assert.equal(plugin.pageSession.editorState?.dirty, dirtyBefore)
  assert.equal(plugin.calls.length, callsBefore, '组选不发起请求')
  parentInput = parentGroup().querySelector('[data-role="scan-group-checkbox"]')
  childInput = childGroup().querySelector('[data-role="scan-group-checkbox"]')
  assert.equal(parentInput.checked, true)
  assert.equal(parentInput.indeterminate, false)
  assert.equal(childInput.checked, true)
  assert.equal(childInput.indeterminate, false)

  await plugin.click(childInput)
  assert.deepEqual([...plugin.pageSession.editorScan.selected], [])
  assert.equal(plugin.calls.length, callsBefore)
  parentInput = parentGroup().querySelector('[data-role="scan-group-checkbox"]')
  assert.equal(parentInput.checked, false)
  assert.equal(parentInput.indeterminate, false)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null)
})

test('真实接线:折叠不改变选择与导入,折叠时全选仍覆盖折叠项', async (t) => {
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
  const appGroup = () => scanGroupOf(plugin, 'language:node/folder:relative:app')
  assert.ok(appGroup() !== null)
  const selectedBefore = [...plugin.pageSession.editorScan.selected]
  await plugin.click(appGroup().querySelector('[data-role="scan-group-toggle"]'))
  assert.equal(appGroup().querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
  assert.equal(controlOf(plugin, 'node:app'), null, '折叠组的条目不再展开显示')
  assert.equal(appGroup().querySelector('[data-role="scan-group-count"]').textContent, '1 项')
  assert.deepEqual([...plugin.pageSession.editorScan.selected], selectedBefore, '折叠不改已选集合')
  assert.equal(doc.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')

  await plugin.click(doc.querySelector('[data-role="scan-toggle-all"]'))
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), ['go:tool', 'node:app', 'py:svc'],
    '全选包含折叠项')
  assert.equal(doc.querySelector('[data-role="scan-toggle-all"]').textContent, '取消全选')
  assert.equal(doc.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')

  const importBefore = importCalls(plugin).length
  await plugin.click(doc.querySelector('[data-role="scan-import"]'))
  await waitFor(plugin, () => importCalls(plugin).length === importBefore + 1
    && plugin.pageSession.editorScan === null, '折叠状态下导入未完成')
  assert.deepEqual(JSON.parse(importCalls(plugin).at(-1).body), { keys: ['node:app', 'py:svc', 'go:tool'] },
    '导入集合包含折叠项')
})

test('真实接线:筛选自动展开折叠组,清空后恢复筛选前折叠', async (t) => {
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
  await plugin.click(doc.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]'))
  assert.equal(doc.querySelector('[data-role="scan-group"][data-group-key="language:node"] [data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')

  await plugin.typeInto(doc.querySelector('[data-role="scan-filter"]'), 'app')
  assert.deepEqual(
    [...doc.querySelectorAll('[data-role="scan-group"][data-group-type="language"]')].map(node => node.dataset.kind),
    ['node', 'python'],
  )
  let nodeGroup = doc.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
  let pythonGroup = doc.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
  assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
    '筛选命中时自动展开筛选前折叠组')
  assert.equal(nodeGroup.querySelector('[data-scan-key="node:app"]') !== null, true)
  await plugin.click(pythonGroup.querySelector('[data-role="scan-group-toggle"]'))
  assert.equal(doc.querySelector('[data-role="scan-group"][data-group-key="language:python"] [data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')
  assert.equal(doc.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')

  await plugin.typeInto(doc.querySelector('[data-role="scan-filter"]'), 'python')
  pythonGroup = doc.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
  assert.equal(pythonGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
    '筛选文本变化后临时折叠重置')
  assert.equal(pythonGroup.querySelector('[data-scan-key="py:svc"]') !== null, true)

  await plugin.typeInto(doc.querySelector('[data-role="scan-filter"]'), '')
  nodeGroup = doc.querySelector('[data-role="scan-group"][data-group-key="language:node"]')
  pythonGroup = doc.querySelector('[data-role="scan-group"][data-group-key="language:python"]')
  assert.equal(nodeGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false',
    '清空筛选后恢复筛选前折叠')
  assert.equal(pythonGroup.querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'true',
    '筛选期临时折叠不写回筛选前状态')
  assert.equal(nodeGroup.querySelectorAll('[data-role="scan-item"]').length, 0)
  assert.equal(pythonGroup.querySelectorAll('[data-role="scan-item"]').length, 1)
  assert.equal(doc.querySelector('[data-role="scan-collapse-scope"]').textContent, '全选包含已折叠项')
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
  assert.equal(controlOf(plugin, 'node:old'), null, '已在看板中的项不渲染勾选框')
})

test('真实接线:筛选输入框保持焦点，Esc 先清空搜索，空值再关闭并回到扫描按钮', async (t) => {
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
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, '有搜索内容时 Esc 不关面板')
  assert.equal(plugin.pageSession.editorScan.filter, '', 'Esc 清空搜索')
  assert.equal(input.value, '')
  assert.equal(doc.activeElement, input, '清空后焦点仍留在搜索框')
  await plugin.keyDown(input, 'Escape')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.ok(doc.querySelector('.rd-editor') !== null, '关闭扫描后编辑器保留')
  assert.equal(doc.activeElement, doc.querySelector('[data-editor-action="scan"]'), '关闭后焦点回到扫描按钮')
})

test('真实接线:原本零结果再输入搜索词仍显示无结果文案并保留手动新建', async (t) => {
  const fake = board({ scanSuggestions: [] })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: fake.routes,
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.match(doc.querySelector('[data-role="scan-empty"]').textContent,
    /没有识别到可运行的脚本或启动入口。可以关闭后手动新建配置。/)

  const input = doc.querySelector('[data-role="scan-filter"]')
  await plugin.typeInto(input, 'python')
  assert.equal(plugin.pageSession.editorScan.filter, 'python')
  assert.equal(plugin.pageSession.editorScan.result.suggestions.length, 0)
  const empty = doc.querySelector('[data-role="scan-empty"]')
  assert.match(empty.textContent,
    /没有识别到可运行的脚本或启动入口。可以关闭后手动新建配置。/,
    '零结果在筛选后仍保持无结果文案')
  assert.equal(empty.textContent.includes('没有符合条件的运行方式'), false, '不误报为筛选无匹配')
  const manual = empty.querySelector('[data-role="scan-manual"]')
  assert.ok(manual !== null, '零结果筛选后仍保留手动新建入口')

  await plugin.click(manual)
  await waitFor(plugin, () => plugin.pageSession.editorScan === null
    && plugin.pageSession.editorState?.mode === 'create'
    && doc.querySelector('.rd-editor [data-field="command"]') !== null, '手动新建未进入新草稿')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.ok(doc.querySelector('.rd-editor') !== null)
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
  assert.match(alert.textContent, /识别失败：工作区不可用/)
  assert.equal(alert.textContent.includes('workspace/unavailable'), false, '不展示内部代号')
  assert.equal(alert.textContent.includes('no-workspace'), false, '不展示内部原因代号')
  assert.equal(doc.querySelector('[data-role="scan-status"]').textContent, '识别未完成，请查看下方原因')
  assert.ok(doc.querySelector('.rd-editor') !== null, '扫描失败不清空编辑器')
  assert.notEqual(plugin.pageSession.editorState, null)
  assert.equal(plugin.pageSession.editorScan.result, null, '首次识别失败保留空结果')
  assert.equal(plugin.pageSession.editorScan.selected.size, 0)
  assert.equal(doc.querySelectorAll('[data-role="scan-group"]').length, 0)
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
  assert.match(alert.textContent, /添加失败：已添加 1 条，剩余配置未写入/)
  assert.match(alert.textContent, /配置名冲突，请重新识别/)
  assert.ok(doc.querySelector('[data-role="editor-scan"]') !== null, '失败后扫描面板保留')
  assert.equal(doc.querySelector('[data-banner="import-success"]'), null, '部分失败不显示成功横幅')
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
  assert.match(alert.textContent, /添加失败：已添加 1 条，剩余配置未写入：配置名冲突，请重新识别/)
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
  assert.equal(controlOf(plugin, 'node:old'), null, '已在看板中的项不参与全选')
  assert.equal(toggleAll().textContent, '取消全选')
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent,
    /找到 3 个可添加的运行方式 · 已选 3 个 · 1 个已在看板中/)
  await plugin.click(toggleAll())
  assert.equal(plugin.pageSession.editorScan.selected.size, 0)
  assert.equal(controlOf(plugin, 'node:app').checked, false)
  assert.equal(toggleAll().textContent, '全选')

  const release = plugin.hold('/configs/scan')
  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === true, '重扫未进入 loading')
  assert.equal(toggleAll().disabled, true, 'loading 时禁用全选')
  const loadingText = doc.querySelector('[data-role="editor-scan"]').textContent
  assert.equal((loadingText.match(/正在识别项目里可运行的内容…/g) ?? []).length, 1, 'loading 只显示一行')
  assert.equal(doc.querySelectorAll('.rd-editor__scan-loading').length, 0)
  await plugin.React.act(async () => { release() })
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false, '重扫未完成')

  await plugin.keyDown(doc.body, 'Escape')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.equal(doc.activeElement, doc.querySelector('[data-editor-action="scan"]'), '关闭后焦点回到扫描按钮')
})

test('真实接线:重扫失败保留上次结果、选择与筛选并保留编辑器', async (t) => {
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
  await plugin.typeInto(doc.querySelector('[data-role="scan-filter"]'), 'python')
  const resultBefore = plugin.pageSession.editorScan.result
  const selectedBefore = [...plugin.pageSession.editorScan.selected].sort()
  failure = { ok: false, code: 'config/corrupted', reason: 'broken-file' }
  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false
    && typeof plugin.pageSession.editorScan?.error === 'string', '重扫失败未落地')
  assert.equal(plugin.pageSession.editorScan.result, resultBefore, '失败后保留上次结果')
  assert.deepEqual([...plugin.pageSession.editorScan.selected].sort(), selectedBefore, '失败后保留上次选择')
  assert.equal(plugin.pageSession.editorScan.filter, 'python', '失败后保留筛选')
  assert.equal(doc.querySelector('[data-role="scan-filter"]').value, 'python')
  assert.equal(doc.querySelectorAll('[data-role="scan-group"][data-group-type="language"]').length, 1,
    '仍显示上次筛选出的结果')
  assert.ok(controlOf(plugin, 'py:svc') !== null)
  assert.ok(doc.querySelector('.rd-editor') !== null, '编辑器保留')
  const alert = doc.querySelector('[data-role="scan-error"]')
  assert.ok(alert !== null)
  assert.equal(alert.getAttribute('role'), 'alert')
  assert.match(alert.textContent, /重新识别失败，仍显示上次结果：配置文件损坏，请修复后重试/)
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
  assert.equal(doc.querySelector('[data-role="scan-group-checkbox"]').disabled, true, 'busy 时组选禁用')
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

  const success = doc.querySelector('[data-banner="import-success"]')
  assert.ok(success !== null)
  assert.equal(doc.activeElement, success)
  await plugin.click(doc.querySelector('[data-editor-action="new"]'))
  await waitFor(plugin, () => plugin.pageSession.editorState?.importSuccess === 0
    && plugin.pageSession.editorState?.mode === 'create'
    && doc.querySelector('.rd-editor [data-field="command"]') !== null, '新建后旧导入成功状态未清除')
  assert.equal(doc.querySelector('[data-banner="import-success"]'), null, '新建后不再显示旧成功横幅')
  assert.equal(doc.activeElement, doc.querySelector('.rd-editor [data-field="command"]'), '焦点交给新建配置的第一个字段')
})

test('真实接线:流式识别实时更新进度,结果帧清空进度并显示结果', async (t) => {
  const fake = board()
  const stream = ndjsonStream()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: args => args.path === '/configs/scan' ? stream.response : fake.routes(args),
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const progressRow = () => doc.querySelector('[data-role="scan-progress"]')

  await plugin.refresh()
  await openScanWhileLoading(plugin)

  assert.equal(scanCalls(plugin).length, 1)
  const scanCall = scanCalls(plugin)[0]
  assert.equal(scanCall.headers.accept, 'application/x-ndjson')
  assert.equal(scanCall.headers['content-type'], 'application/json')
  assert.equal(scanCall.headers['x-dsh-session-id'], SESSION_A)
  assert.equal(scanCall.headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.ok(
    typeof scanCall.headers['x-dsh-panel-id'] === 'string' && scanCall.headers['x-dsh-panel-id'].trim() !== '',
    '流式扫描沿用面板身份头',
  )
  assert.equal(doc.querySelector('[data-role="scan-status"]').textContent, '正在识别项目里可运行的内容…')
  assert.equal(progressRow(), null, '还没有进度帧时不渲染进度行')

  const first = JSON.stringify({
    kind: 'progress',
    progress: { dir: 'apps/web', scannedDirs: 12, discovered: 3, elapsedMs: 1400 },
  })
  const cut = first.indexOf(',"scannedDirs"')
  assert.ok(cut > 0)
  stream.send(first.slice(0, cut))
  await plugin.refresh()
  assert.equal(progressRow(), null, '跨 chunk 未成行时不能先渲染半帧')
  stream.send(first.slice(cut) + '\n')
  await waitFor(plugin, () => progressRow()?.textContent
    === '正在查看：子目录 apps/web · 已查看 12 个目录 · 已发现 3 个运行方式 · 已用时 1 秒', '进度帧未实时更新到界面')
  assert.equal(plugin.pageSession.editorScan.loading, true, '进度更新期间仍处于加载态')
  assert.equal(plugin.pageSession.editorScan.result, null)

  stream.send(JSON.stringify({
    kind: 'progress',
    progress: { dir: '', scannedDirs: 13, discovered: 4, elapsedMs: 2100 },
  }) + '\n')
  await waitFor(plugin, () => progressRow()?.textContent
    === '正在查看：项目根目录 · 已查看 13 个目录 · 已发现 4 个运行方式 · 已用时 2 秒', '后续进度帧未更新')

  stream.send(JSON.stringify({
    kind: 'result',
    result: { ok: true, workspace: '/work/a', suggestions: SUGGESTIONS, truncated: false, summary: {}, limits: {} },
  }) + '\n')
  stream.close()
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false
    && plugin.pageSession.editorScan?.result?.ok === true, '结果帧未落地')

  assert.equal(plugin.pageSession.editorScan.progress, null, '最终结果清空进度')
  assert.equal(progressRow(), null, '结果落地后移除进度行')
  assert.equal(plugin.pageSession.editorScan.error, null)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent,
    /找到 3 个可添加的运行方式 · 已选 2 个 · 1 个已在看板中/)
  assert.equal(controlOf(plugin, 'node:app').checked, true)
  assert.equal(controlOf(plugin, 'py:svc').checked, true)
  assert.equal(controlOf(plugin, 'go:tool').checked, false)
})

test('真实接线:流式识别未收到结果帧时按网络失败结束并清空进度', async (t) => {
  const fake = board()
  const stream = ndjsonStream()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: args => args.path === '/configs/scan' ? stream.response : fake.routes(args),
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openScanWhileLoading(plugin)
  stream.send(JSON.stringify({
    kind: 'progress',
    progress: { dir: 'apps/web', scannedDirs: 2, discovered: 1, elapsedMs: 200 },
  }) + '\n')
  await waitFor(plugin, () => doc.querySelector('[data-role="scan-progress"]') !== null, '进度帧未出现')
  stream.close()
  await waitFor(plugin, () => plugin.pageSession.editorScan?.loading === false
    && typeof plugin.pageSession.editorScan?.error === 'string', '无结果帧的流没有失败结束')

  assert.equal(plugin.pageSession.editorScan.progress, null)
  assert.equal(plugin.pageSession.editorScan.result, null)
  assert.equal(doc.querySelector('[data-role="scan-progress"]'), null)
  assert.match(doc.querySelector('[data-role="scan-error"]').textContent, /识别失败：网络请求失败/)
  assert.ok(doc.querySelector('.rd-editor') !== null, '识别失败保留当前编辑器')
})

test('真实接线:流式进度更新后关闭面板,迟到结果不写回', async (t) => {
  const fake = board()
  const stream = ndjsonStream()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: args => args.path === '/configs/scan' ? stream.response : fake.routes(args),
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openScanWhileLoading(plugin)
  stream.send(JSON.stringify({
    kind: 'progress',
    progress: { dir: 'apps/web', scannedDirs: 5, discovered: 1, elapsedMs: 600 },
  }) + '\n')
  await waitFor(plugin, () => doc.querySelector('[data-role="scan-progress"]') !== null, '进度帧未出现')

  await plugin.click(doc.querySelector('[data-role="scan-close"]'))
  assert.equal(plugin.pageSession.editorScan, null)
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  stream.send(JSON.stringify({
    kind: 'result',
    result: { ok: true, workspace: '/work/a', suggestions: SUGGESTIONS, truncated: false, summary: {}, limits: {} },
  }) + '\n')
  stream.close()
  await new Promise(resolve => setTimeout(resolve, 0))
  await plugin.refresh()

  assert.equal(plugin.pageSession.editorScan, null, '关闭后的迟到结果不得写回扫描状态')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)
  assert.ok(doc.querySelector('.rd-editor') !== null)
})

test('真实接线:关闭扫描后迟到结果不恢复,折叠清空但分组方式保留', async (t) => {
  const fake = board()
  const stream = ndjsonStream()
  let scanCount = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: args => {
      if (args.path !== '/configs/scan') return fake.routes(args)
      scanCount += 1
      return scanCount === 2 ? stream.response : fake.routes(args)
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  await plugin.click(groupSwitchOf(plugin, 'folder'))
  assert.equal(groupSwitchOf(plugin, 'folder').checked, false)
  let nodeGroup = scanGroupOf(plugin, 'language:node')
  assert.ok(nodeGroup !== null)
  await plugin.click(nodeGroup.querySelector('[data-role="scan-group-toggle"]'))
  assert.equal(scanGroupOf(plugin, 'language:node').querySelector('[data-role="scan-group-toggle"]').getAttribute('aria-expanded'), 'false')

  await plugin.click(doc.querySelector('[data-role="scan-rescan"]'))
  await waitFor(plugin, () => scanCalls(plugin).length === 2
    && plugin.pageSession.editorScan?.loading === true, '流式重扫未进入加载态')
  stream.send(JSON.stringify({
    kind: 'progress',
    progress: { dir: 'apps/web', scannedDirs: 5, discovered: 1, elapsedMs: 600 },
  }) + '\n')
  await waitFor(plugin, () => doc.querySelector('[data-role="scan-progress"]') !== null, '重扫进度帧未出现')
  await plugin.click(doc.querySelector('[data-role="scan-close"]'))
  assert.equal(plugin.pageSession.editorScan, null)
  stream.send(JSON.stringify({
    kind: 'result',
    result: { ok: true, workspace: '/work/a', suggestions: SUGGESTIONS, truncated: false, summary: {}, limits: {} },
  }) + '\n')
  stream.close()
  await new Promise(resolve => setImmediate(resolve))
  await plugin.refresh()
  assert.equal(plugin.pageSession.editorScan, null, '关闭后的迟到结果不得恢复扫描状态')
  assert.equal(doc.querySelector('[data-role="editor-scan"]'), null)

  await plugin.click(doc.querySelector('[data-editor-action="scan"]'))
  await waitFor(plugin, () => doc.querySelector('[data-role="scan-group-toggle"]') !== null
    && plugin.pageSession.editorScan?.loading === false, '重新打开扫描失败')
  assert.equal(scanCalls(plugin).length, 3)
  assert.equal(groupSwitchOf(plugin, 'language').checked, true)
  assert.equal(groupSwitchOf(plugin, 'folder').checked, false, '扫描关闭后保留分组开关')
  assert.equal([...doc.querySelectorAll('[data-role="scan-group-toggle"]')].every(node => node.getAttribute('aria-expanded') === 'true'), true,
    '重新打开后折叠状态已清空')
  assert.equal(doc.querySelector('[data-role="scan-collapse-scope"]'), null)
  nodeGroup = scanGroupOf(plugin, 'language:node')
  assert.ok(nodeGroup !== null)
})

test('真实接线:非 ndjson 的 Response 仍按 JSON 读取', async (t) => {
  const fake = board()
  const result = { ok: true, workspace: '/work/a', suggestions: SUGGESTIONS, truncated: false, summary: {}, limits: {} }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: args => args.path === '/configs/scan'
      ? new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
      : fake.routes(args),
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document

  await plugin.refresh()
  await openEmptyScan(plugin)
  assert.equal(plugin.pageSession.editorScan.loading, false)
  assert.equal(plugin.pageSession.editorScan.result.ok, true)
  assert.equal(doc.querySelector('[data-role="scan-progress"]'), null)
  assert.match(doc.querySelector('[data-role="scan-status"]').textContent, /找到 3 个可添加的运行方式/)
})
