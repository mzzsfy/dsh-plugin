// ACC-LIST-56 / 57：运行行不提供删除。检查顶部入口、编辑器只读保护和二次确认。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const reloadButton = (document) =>
  document.querySelector('[data-role="reload"]')
  ?? [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
const rowOf = (document, configId) => document.querySelector(`.rd-list .rd-row[data-config-id="${configId}"]`)
const menuItemOf = (document, id) => document.querySelector(`[data-role="row-menu"] [data-menu-item="${id}"]`)

// 五种异常态的 /scan 响应与各自期望的悬停文案(需求 L72/L76/L79/L80/L269)
const CORRUPTED_FILE_SCAN = {
  ok: false,
  code: 'config/corrupted',
  reason: 'syntax-error',
  detail: 'Unexpected token } in JSON at position 12',
  workspace: '/work/a',
  tasksPath: '/work/a/.vscode/tasks.json',
  supplementPath: '/work/a/.vscode/dsh-tasks.json',
  legacyPath: null,
}
const MIGRATION_FAILED_SCAN = {
  ok: false,
  code: 'config/corrupted',
  reason: 'migration-failed',
  detail: 'legacy configs.json: Unexpected token } in JSON at position 12',
  workspace: '/work/a',
  tasksPath: '/work/a/.vscode/tasks.json',
  supplementPath: '/work/a/.vscode/dsh-tasks.json',
  legacyPath: '/work/a/.dsh/run/configs.json',
}
const UNREACHABLE_SCAN = { ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' }

const editorPayload = (writable, settingsCorrupted = false) => ({
  ...scanOf('/work/a', [config('c1', 1000, { label: 'c1', command: 'node' })], [], []), writable, settingsCorrupted, base: { ledger: {}, tasks: [] },
})
const deleteItemOf = async (plugin, configId = 'c1') => {
  const row = rowOf(plugin.document, configId)
  assert.ok(row !== null, `配置行 ${configId} 在`)
  await plugin.contextMenu(row)
  assert.ok(plugin.document.querySelector('[data-role="row-menu"]') !== null, '右键菜单出现')
  for (const id of ['duplicate', 'deleteConfig']) assert.equal(menuItemOf(plugin.document, id), null)
  const edit = menuItemOf(plugin.document, 'editConfig')
  assert.equal(edit.disabled, plugin.document.querySelector('[data-role="open-configs"]').disabled)
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  const entry = plugin.document.querySelector('[data-role="open-configs"]')
  if (entry.disabled) return { disabled: true, title: entry.title, item: entry }
  await plugin.click(entry)
  const item = plugin.document.querySelector('[data-editor-action="delete"]')
  assert.equal(item.getAttribute('aria-label'), '删除配置')
  return { disabled: item.disabled, title: item.title, item }
}

test('ACC-LIST-56 NONE:正常态删除配置可用,点击弹二次确认,确认后发 DELETE /configs', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/editor') return editorPayload(true)
      if (path === '/configs' && method === 'DELETE') return { ok: true, configId: 'c1', revision: 2 }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, false, '正常态删除配置可用')
  assert.equal(state.title, '删除配置')
  await plugin.click(state.item)
  assert.ok(plugin.document.querySelector('.rd-editor__delete') !== null, '点删除弹二次确认')
  const deletesBefore = plugin.calls.filter((call) => call.path === '/configs' && call.method === 'DELETE').length
  assert.equal(deletesBefore, 0, '确认之前不发 DELETE')
  await plugin.click(plugin.document.querySelector('[data-role="editor-delete-confirm"]'))
  assert.equal(plugin.calls.filter(call => call.path === '/configs' && call.method === 'DELETE').length, 1)
})

test('ACC-LIST-56 `.vscode` 不可写:删除配置出现、置灰,悬停「`.vscode` 目录不可写」,点击不弹确认不发 DELETE', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method, search }) => {
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000)], [], []), writable: false }
      if (path === '/editor') return editorPayload(false)
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/configs' && method === 'DELETE') return { ok: true, configId: new URLSearchParams(search).get('configId'), revision: 2 }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 先确认确实进了不可写态
  assert.equal(plugin.pageSession.state.notWritable, true, '.vscode 不可写态成立')
  const state = await deleteItemOf(plugin)
  // 需求 L79:`.vscode` 不可写时置灰清单剩七项,删除配置是其中之一
  assert.equal(state.disabled, true, '`.vscode` 不可写时删除配置置灰')
  assert.equal(state.title, '.vscode 目录不可写', '悬停原因')
  await plugin.click(state.item)
  assert.equal(plugin.document.querySelector('.rd-editor__delete'), null, '置灰项不弹二次确认')
  const deletes = plugin.calls.filter((call) => call.path === '/configs' && call.method === 'DELETE')
  assert.equal(deletes.length, 0, '置灰项不发 DELETE')
})

// 其余四种异常态:首次展开即进入(目标不可访问由 /scan 失败进入;文件级损坏/迁移失败首次展开为读取失败态,补一次成功读取后再进入)
const setupAndEnter = async (mode) => {
  if (mode.kind === 'file') {
    const plugin = await loadPlugin({
      sessions: sessionsState(SESSION_A),
      workspaces: workspacesState(WS_A, WS_B),
      routes: ({ path }) => {
        if (path === '/scan') return mode.mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : CORRUPTED_FILE_SCAN
        if (path === '/runs') return { ok: true, runs: [] }
        return { ok: true }
      },
    })
    await plugin.refresh()
    await plugin.click(plugin.document.querySelector('.rd-ball'))
    assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
    mode.mode = 'corrupted'
    await plugin.click(reloadButton(plugin.document))
    return plugin
  }
  if (mode.kind === 'migration') {
    const plugin = await loadPlugin({
      sessions: sessionsState(SESSION_A),
      workspaces: workspacesState(WS_A, WS_B),
      routes: ({ path }) => {
        if (path === '/scan') return mode.mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : MIGRATION_FAILED_SCAN
        if (path === '/runs') return { ok: true, runs: [] }
        return { ok: true }
      },
    })
    await plugin.refresh()
    await plugin.click(plugin.document.querySelector('.rd-ball'))
    assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
    mode.mode = 'migration'
    await plugin.click(reloadButton(plugin.document))
    return plugin
  }
  // 目标不可访问:首次展开就能进入,已加载列表保持上一份(这里首次展开无上一份,先成功再切)
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode.mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : UNREACHABLE_SCAN
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
  mode.mode = 'gone'
  await plugin.click(reloadButton(plugin.document))
  return plugin
}

test('ACC-LIST-56 文件级损坏:没有配置行(需求 L68),删除配置项不可达;读取失败提示为文件级损坏文案', async (t) => {
  const mode = { kind: 'file', mode: 'ok' }
  const plugin = await setupAndEnter(mode)
  t.after(() => plugin.dispose())
  assert.equal(plugin.pageSession.state.loadFailure, 'syntax-error', '进入文件级损坏')
  // L68:文件级损坏是行可见性总表的前置例外——没有配置行(配置不可信),故配置级项(删除配置)没有可触发的行
  assert.equal(rowOf(plugin.document, 'c1'), null, '文件级损坏下没有配置行')
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.equal(block?.getAttribute('data-kind'), 'config-corrupted', '读取失败提示为文件级损坏档')
  assert.equal(plugin.document.querySelector('[data-role="read-failure-action"]') !== null, true, '文件级损坏带恢复入口')
})

test('ACC-LIST-56 目标不可访问:运行配置入口置灰,悬停「工作区目录不可访问」', async (t) => {
  const mode = { kind: 'unreachable', mode: 'ok' }
  const plugin = await setupAndEnter(mode)
  t.after(() => plugin.dispose())
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '不可访问态配置行保留')
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, true, '删除配置置灰')
  assert.equal(state.title, '工作区目录不可访问', '悬停文案(L76)')
  // 置灰项点击不产生任何调用
  const before = plugin.calls.length
  await plugin.click(state.item)
  assert.equal(plugin.calls.length, before, '点置灰的删除配置不发请求')
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null, '不弹二次确认')
})

test('ACC-LIST-56 迁移失败:运行配置入口置灰,悬停「配置尚未迁移完成」', async (t) => {
  const mode = { kind: 'migration', mode: 'ok' }
  const plugin = await setupAndEnter(mode)
  t.after(() => plugin.dispose())
  assert.equal(plugin.pageSession.state.loadFailure, 'migration-failed', '进入迁移失败')
  assert.ok(rowOf(plugin.document, 'c1') !== null, '迁移失败下配置行仍在')
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, true, '删除配置置灰')
  assert.equal(state.title, '配置尚未迁移完成', '悬停文案(L269)')
})

test('ACC-LIST-56 迁移撞名(L78 五种之一):运行配置入口置灰,悬停「配置尚未迁移完成」', async (t) => {
  const mode = { mode: 'ok' }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode.mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : {
        ...MIGRATION_FAILED_SCAN,
        reason: 'migration-collision',
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
  mode.mode = 'collision'
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.loadFailure, 'migration-collision', '进入迁移撞名')
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, true, '删除配置置灰')
  assert.equal(state.title, '配置尚未迁移完成', '悬停文案沿用迁移失败那一句(L291)')
})

test('ACC-LIST-57 迁移失败下删除配置按文件级损坏那一份规则:置灰悬停读失败文案的迁移版,不弹确认不写盘', async (t) => {
  const mode = { mode: 'ok' }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode.mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : MIGRATION_FAILED_SCAN
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'c1') !== null, '正常态先载入配置行')
  mode.mode = 'migration'
  await plugin.click(reloadButton(plugin.document))
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '迁移失败读取失败提示出现')
  assert.equal(block.getAttribute('data-kind'), 'migration', '迁移失败档位')
  const anomaly = [...plugin.document.querySelectorAll('[data-notice-kind="anomaly"]')].map((node) => node.textContent)
  assert.deepEqual(anomaly, ['读取工作区失败：旧配置迁移失败'], '原因文案在顶部异常态提示')
  assert.doesNotMatch(anomaly.join('、'), /配置文件损坏/, '不写文件级损坏的文案')
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, true, '删除配置置灰')
  assert.equal(state.title, '配置尚未迁移完成', '悬停文案')
  const before = plugin.calls.length
  await plugin.click(state.item)
  assert.equal(plugin.calls.length, before, '点置灰删除配置不发请求')
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null, '不弹二次确认')
})

// 全局设置损坏:客户端不读 /settings(设置页另挂),面板列表里没有任何全局设置损坏的标记;
// 这里给 /settings 返回 store/corrupted(store: settings),模拟「设置文件坏了」的真实响应。
test('ACC-LIST-57 全局设置损坏下删除配置照常可用:菜单可点,确认后发 DELETE /configs', async (t) => {
  let deleteCount = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method, search }) => {
      if (path === '/settings') return { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/data/settings.json' }
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/configs' && method === 'DELETE') {
        deleteCount += 1
        return { ok: true, configId: new URLSearchParams(search).get('configId'), revision: 2 }
      }
      if (path === '/editor') return editorPayload(true, true)
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, false, '全局设置损坏下删除配置可用(L83)')
  assert.equal(state.title, '删除配置')
  await plugin.click(state.item)
  assert.match(plugin.document.querySelector('.rd-editor__delete').textContent, /删除配置「c1」/, '确认框点名配置名')
  await plugin.click(plugin.document.querySelector('[data-role="editor-delete-confirm"]'))
  assert.equal(deleteCount, 1, '确认后发一次 DELETE /configs')
})

// 需求 L83:全局设置损坏不影响删除配置,「运行」照常可点(不启动由服务端拒)
test('ACC-LIST-57 全局设置损坏不改变列表:运行仍可点,删除配置仍可点', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/settings') return { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/data/settings.json' }
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/editor') return editorPayload(true, true)
      if (path === '/configs' && method === 'DELETE') return { ok: false, code: 'config/conflict', reason: 'expectedRevision 不一致' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = rowOf(plugin.document, 'c1')
  await plugin.contextMenu(row)
  const run = menuItemOf(plugin.document, 'run')
  assert.equal(run?.disabled, false, '全局设置损坏下菜单「运行」仍可点(L83 可点,不启动)')
  const state = await deleteItemOf(plugin)
  assert.equal(state.disabled, false, '删除配置仍可点')
})
