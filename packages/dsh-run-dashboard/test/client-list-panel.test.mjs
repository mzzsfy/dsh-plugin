// 列表区新功能挂载测试:隐藏开关、其他工作区分组头、右键菜单、二次确认、行操作被拒。
//
// 与 client-panel.test.mjs 共用真实 DOM + 真实 React + 假宿主夹具,跑的是构建产物。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  SESSION_B,
  buttonByAria,
  buttonByText,
  config,
  loadPlugin,
  logTextOf,
  scanOf,
  sessionsState,
  textOf,
  workspacesState,
} from './helpers/panel-harness.mjs'

const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({
  runId,
  configId,
  workspace,
  state,
  runSeq: 1,
  ...patch,
})

// 一个工作区夹具:已加载工作区 A 的配置与记录可调
const makeRoutes = ({ configs = [], runs = [], extra = null } = {}) => ({ path, method, body, search }) => {
  // 用例自己的回答优先:它要能覆盖 /runs 的默认回答
  if (extra !== null) {
    const answer = extra({ path, method, body, search })
    if (answer !== undefined) return answer
  }
  if (path === '/scan') return scanOf('/work/a', configs, [], [])
  if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new-1' }
  if (path === '/runs') return { ok: true, runs }
  return { ok: true }
}

const deletedConfigRoutesOf = ({ configs = [config('c1', 1000)], runs: initialRuns = [], fail = {} } = {}) => {
  const runs = [...initialRuns]
  const routes = ({ path, method }) => {
    if (path === '/scan') return scanOf('/work/a', configs, [], runs.filter(row => row.workspace === '/work/a'))
    if (path === '/runs') return { ok: true, runs }
    if (method === 'DELETE' && path.startsWith('/runs/')) {
      const runId = decodeURIComponent(path.slice('/runs/'.length))
      if (fail[runId] !== undefined) return fail[runId]
      const index = runs.findIndex((run) => run.runId === runId)
      if (index < 0) return { ok: false, code: 'run/not-found' }
      runs.splice(index, 1)
      return { ok: true, runId }
    }
    if (path.endsWith('/log')) {
      return { ok: true, runId: path.split('/')[2], runSeq: 1, lines: [], first: 1, last: 0, nextByte: 0, atStart: true, atEnd: true, lossy: false, cleared: true }
    }
    return { ok: true }
  }
  return { routes, runs, configs, fail }
}

test('列表区:隐藏配置的已确认终态记录只有开关打开才出现,活动态始终在', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [
        config('c1', 1000),
        config('c-hidden', 2000, { hidden: true }),
        config('c-hidden-run', 3000, { hidden: true }),
      ],
      runs: [
        record('r-hidden-run', 'c-hidden-run', 'running'),
        record('r-hidden-stop', 'c-hidden', 'stopped'),
      ],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const text = textOf(plugin.document)
  assert.match(text, /c1/, '普通配置行在')
  assert.match(text, /c-hidden-run/, '活动态记录不因隐藏被收起')
  assert.doesNotMatch(text, /c-hidden(?!-)/, '隐藏配置的已确认终态记录默认不显示')
  const toggle = plugin.document.querySelector('[data-role="show-hidden"]')
  const more = toggle.closest('.rd-float-bar details')
  assert.equal(more.open, false)
  await plugin.click(more.querySelector('summary'))
  assert.equal(more.open, true)
  toggle.dispatchEvent(new plugin.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(more.open, false)
  assert.ok(more.isConnected)
  await plugin.click(more.querySelector('summary'))
  assert.equal(toggle.checked, false, '默认关闭')
  await plugin.click(toggle)
  assert.match(textOf(plugin.document), /c-hidden\b/, '打开开关后隐藏行出现')
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  assert.equal(plugin.document.querySelector('[data-role="show-hidden"]').checked, false)
})

test('列表区:隐藏配置开关只对当前宿主工作区显示,重载到另一工作区后关闭', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      if (path === '/scan') {
        const other = headers['x-dsh-workspace-id'] === WS_B.workspaceId
        return scanOf(other ? '/work/b' : '/work/a', other
          ? [config('b-hidden', 1000, { hidden: true }), config('b-visible', 2000)]
          : [config('a-hidden', 1000, { hidden: true }), config('a-visible', 2000)], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const toggle = () => plugin.document.querySelector('.rd-more [data-role="show-hidden"]')
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  assert.doesNotMatch(textOf(plugin.document), /a-hidden/, '默认不显示隐藏配置')
  await plugin.click(toggle())
  assert.match(textOf(plugin.document), /a-hidden/, '当前工作区打开后可显示隐藏配置')

  await plugin.setSessions(sessionsState(SESSION_B))
  assert.match(textOf(plugin.document), /工作区 A/, '面板仍停在旧工作区')
  assert.equal(toggle(), null, '宿主切到其他工作区且面板未重载时,不显示隐藏配置开关')
  assert.doesNotMatch(textOf(plugin.document), /a-hidden/, '宿主切到其他工作区后不再显示隐藏配置')

  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.match(textOf(plugin.document), /b-visible/, '重载到新工作区')
  assert.doesNotMatch(textOf(plugin.document), /b-hidden/, '不把隐藏配置的显示状态带到另一工作区')
  assert.equal(toggle()?.checked, false, '重载到另一工作区后开关恢复关闭')
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(toggle())
  assert.match(textOf(plugin.document), /b-hidden/, '在新工作区可重新打开隐藏配置')
})

test('列表区:点击一行就选中并打开日志;再点当前行不重读日志', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [record('run-1', 'c1', 'stopped')],
      extra: ({ path }) => {
        if (path.endsWith('/log')) {
          return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'HELLO', byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  assert.ok(row !== null)
  await plugin.click(row)
  const logReads = plugin.calls.filter((call) => call.path.endsWith('/log')).length
  assert.ok(logReads >= 1, '点行打开日志')
  const before = plugin.calls.filter((call) => call.path.endsWith('/log')).length
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  assert.equal(plugin.calls.filter((call) => call.path.endsWith('/log')).length, before, '再点当前行不重读日志')
})

test('列表区:右键打开菜单不改变选择而点菜单项才切;双击无操作;点击当前正选中的行不触发矩阵任何一行', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000), config('c2', 2000)],
      runs: [record('r1', 'c1', 'stopped'), record('r2', 'c2', 'stopped')],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rowOf = (runId) => [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-run-id') === runId)
  await plugin.click(rowOf('r1'))
  assert.equal(plugin.pageSession.selectedRunId, 'r1')
  // 右键打开菜单:菜单出现,选择不变
  await plugin.contextMenu(rowOf('r2'))
  assert.ok(plugin.document.querySelector('[data-role="row-menu"]') !== null, '菜单出现')
  assert.equal(plugin.pageSession.selectedRunId, 'r1', '右键不改选择')
  // 点记录级菜单项才切
  assert.equal(plugin.document.querySelector('[data-menu-item="viewLog"]'), null)
  await plugin.click(plugin.document.querySelector('[data-menu-item="clear"]'))
  assert.equal(plugin.pageSession.selectedRunId, 'r2', '点菜单项才切选择')
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null)
  assert.ok(plugin.document.querySelector('.rd-float-panel'))
  assert.equal(plugin.calls.some(call => call.method === 'DELETE'), false)
  // 双击无操作
  const before = plugin.calls.length
  rowOf('r1').dispatchEvent(new plugin.dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await plugin.refresh()
  assert.equal(plugin.pageSession.selectedRunId, 'r2', '双击无操作')
  assert.equal(plugin.calls.length, before, '双击不发请求')
  // 点击当前正选中的行不触发任何请求
  const logBefore = plugin.calls.filter((call) => call.path.endsWith('/log')).length
  await plugin.click(rowOf('r2'))
  assert.equal(plugin.pageSession.selectedRunId, 'r2', '选中不变')
  assert.equal(plugin.calls.filter((call) => call.path.endsWith('/log')).length, logBefore, '再点当前行不重读日志')
})

test('列表区:右键和行尾更多编辑目标配置，不切换当前日志；取消不写，保存只修改目标行', async (t) => {
  const configs = [config('c1', 1000, { label: '首行', command: 'node' }), config('c2', 2000, { label: '服务', command: 'npm' })]
  const base = { ledger: { configs }, tasks: [] }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs,
      runs: [record('r1', 'c1', 'stopped'), record('r2', 'c2', 'failed-exit')],
      extra: ({ path }) => {
        if (path === '/editor') return { ok: true, configs, base, revision: 1, writable: true }
        if (path === '/editor/save') return { ok: true, configId: 'c2', revision: 2 }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('.rd-row[data-config-id="c1"]'))
  const target = () => doc.querySelector('.rd-row[data-config-id="c2"]')
  await plugin.contextMenu(target())
  const menu = doc.querySelector('[data-role="row-menu"]')
  assert.doesNotMatch(menu.textContent, /复制配置|删除配置/)
  assert.equal(plugin.calls.some(call => call.path.startsWith('/editor')), false, '展开菜单不读编辑器')
  const edit = menu.querySelector('[data-menu-item="editConfig"]')
  assert.equal(edit?.textContent, '编辑配置')
  assert.equal(edit.getAttribute('aria-haspopup'), 'dialog')
  await plugin.keyDown(edit, 'Enter')
  assert.equal(doc.querySelector('[data-role="row-menu"]'), null)
  assert.equal(doc.querySelector('[data-field="label"]').value, '服务')
  assert.equal(plugin.pageSession.selectedRunId, 'r1')
  await plugin.click(buttonByText(doc, '取消'))
  assert.equal(doc.querySelector('.rd-editor'), null)
  assert.equal(plugin.calls.some(call => call.method !== 'GET'), false)

  await plugin.click(target().querySelector('[data-role="row-more"]'))
  await plugin.click(doc.querySelector('[data-menu-item="editConfig"]'))
  const command = doc.querySelector('[data-field="command"]')
  assert.equal(command.value, 'npm')
  await plugin.typeInto(command, 'pnpm')
  await plugin.click(buttonByText(doc, '保存'))
  const writes = plugin.calls.filter(call => call.method !== 'GET')
  assert.deepEqual(writes.map(call => call.path), ['/editor/save'])
  assert.equal(writes[0].headers['x-dsh-workspace-id'], WS_A.workspaceId)
  const payload = JSON.parse(writes[0].body)
  assert.equal(payload.mode, 'update')
  assert.equal(payload.configuration.configId, 'c2')
  assert.equal(payload.configuration.command, 'pnpm')
  assert.deepEqual(payload.base, base)
  assert.equal(plugin.pageSession.selectedRunId, 'r1')
})

test('列表区:编辑配置时目标已被移除，提示重新加载而不是打开首行', async t => {
  const first = config('c1', 1000, { label: '保留', command: 'node' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [first, config('gone', 2000)],
      extra: ({ path }) => path === '/editor' ? { ok: true, configs: [first], writable: true } : undefined,
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.contextMenu(doc.querySelector('.rd-row[data-config-id="gone"]'))
  await plugin.click(doc.querySelector('[data-menu-item="editConfig"]'))
  assert.equal(doc.querySelector('.rd-editor'), null)
  assert.match(textOf(doc), /配置已不存在.*重新加载/)
  assert.equal(plugin.calls.some(call => call.method !== 'GET'), false)
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  assert.equal(doc.querySelector('[data-field="label"]').value, '保留', '顶部仍可打开配置管理')
})

test('列表区:编辑配置读取异常后可重试，不遗留忙碌状态', async t => {
  const configs = [config('c1', 1000, { label: '服务', command: 'node' })]
  let fail = true
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: makeRoutes({ configs, extra: ({ path }) => {
      if (path !== '/editor') return undefined
      if (fail) return new Response(null, { status: 503 })
      return { ok: true, configs, writable: true }
    } }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  const edit = async () => {
    await plugin.click(doc.querySelector('[data-role="row-more"]'))
    await plugin.click(doc.querySelector('[data-menu-item="editConfig"]'))
  }
  await edit()
  assert.equal(doc.querySelector('.rd-editor'), null)
  assert.match(textOf(doc), /无法读取运行配置.*重试/)
  fail = false
  await edit()
  assert.equal(doc.querySelector('[data-field="label"]').value, '服务')
})

test('列表区:收起后旧编辑请求不得在新工作区弹出或解除新请求的忙碌状态', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      const other = headers['x-dsh-workspace-id'] === WS_B.workspaceId
      const configs = [config('same-id', 1000, { label: other ? '乙' : '甲', command: 'node' })]
      if (path === '/scan') return scanOf(other ? '/work/b' : '/work/a', configs, [], [])
      if (path === '/editor') return { ok: true, configs, writable: true }
      return { ok: true, runs: [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  const gate = plugin.holdEach('/editor')
  const openAndEdit = async () => {
    await plugin.click(doc.querySelector('.rd-ball'))
    await plugin.click(doc.querySelector('[data-role="row-more"]'))
    await plugin.click(doc.querySelector('[data-menu-item="editConfig"]'))
  }
  await openAndEdit()
  await gate.waitFor(1)
  await plugin.keyDown(doc.body, 'Escape')
  await plugin.setSessions(sessionsState(SESSION_B))
  await openAndEdit()
  gate.release(0)
  await plugin.refresh()
  assert.equal(doc.querySelector('.rd-editor'), null, '不挂载已收起的甲工作区编辑器')
  assert.equal(plugin.pageSession.editorBusy, true)
  await gate.waitFor(2)
  gate.release(1)
  await plugin.refresh()
  assert.equal(doc.querySelector('[data-field="label"]').value, '乙')
})

test('从顶部进入运行配置：删除必须在编辑器内二次确认，提交原配置 ID 与编辑基准', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path, method }) => {
        if (path === '/editor') return { ok: true, configs: [config('c1', 1000)], base: { ledger: {}, tasks: [] }, revision: 1, writable: true }
        if (path === '/configs' && method === 'DELETE') return { ok: true, revision: 2, base: { ledger: {}, tasks: [] } }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-editor__row-label'))
  await plugin.click(plugin.document.querySelector('.rd-editor__head [data-action="delete"]'))
  assert.ok(plugin.document.querySelector('.rd-editor__delete') !== null, '出现二次确认')
  assert.equal(plugin.calls.filter((call) => call.path === '/configs' && call.method === 'DELETE').length, 0, '确认前不发请求')
  await plugin.click(plugin.document.querySelector('[data-role="editor-delete-confirm"]'))
  const del = plugin.calls.find((call) => call.path === '/configs' && call.method === 'DELETE')
  assert.ok(del !== undefined, '确认后发 DELETE /configs')
  assert.match(del.search, /configId=c1/, '带 configId')
  assert.deepEqual(JSON.parse(del.body).base, { ledger: {}, tasks: [] })
})

test('列表区:终态菜单只留一个日志文件入口，彻底清空日志需明确确认并带确认体', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [record('run-1', 'c1', 'stopped')],
      extra: ({ path, method }) => {
        if (path === '/runs/run-1' && method === 'DELETE') return { ok: true }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.deepEqual([...menu.querySelectorAll('[role="menuitem"]')].map(node => node.textContent), [
    '运行', '重启', '停止', '彻底清空日志', '编辑配置', '新建分组…', '隐藏',
    '复制 configId', '复制 runId', '复制 PID', '打开原始日志文件',
  ])
  await plugin.click(menu.querySelector('[data-menu-item="clear"]'))
  const confirm = plugin.document.querySelector('[data-role="confirm"]')
  assert.match(confirm.textContent, /彻底清空.*日志/)
  assert.match(confirm.textContent, /运行记录.*原始日志文件.*不可恢复/)
  assert.equal(plugin.document.activeElement, confirm.querySelector('[data-role="confirm-cancel"]'))
  assert.equal(confirm.querySelector('[data-role="confirm-ok"]').textContent, '彻底清空日志')
  assert.equal(plugin.calls.some(call => call.method === 'DELETE'), false)
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  const del = plugin.calls.find((call) => call.path === '/runs/run-1' && call.method === 'DELETE')
  assert.ok(del !== undefined, '确认后发 DELETE /runs/run-1')
  assert.deepEqual(JSON.parse(String(del.body)), { confirm: true, expectedArchiveRunId: null }, '仅确认清理当前记录')
})

test('列表区:其他工作区只显示一个默认收起的入口，计运行任务总数，展开逐行标明来源', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [
        record('run-a', 'c1', 'running'),
        record('run-b1', 'cb1', 'running', '/work/b'),
        record('run-b2', 'cb2', 'stopped', '/work/b'),
        record('run-b3', 'cb3', 'running', '/work/b'),
        record('run-c1', 'cb1', 'running', '/work/c'),
      ],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = () => plugin.document.querySelector('[data-role="other-header"]')
  assert.equal(plugin.document.querySelectorAll('[data-role="other-header"]').length, 1)
  assert.equal(head().querySelector('.rd-group__title').textContent, '其他工作区(3)')
  assert.equal(head().getAttribute('aria-expanded'), 'false')
  assert.equal(head().tagName, 'BUTTON')
  assert.equal(plugin.document.querySelector('[data-role="show-stopped"], [data-role="zeroed-groups"]'), null)
  assert.equal(head().querySelector('input, .rd-switch'), null)
  const otherRun = () => plugin.document.querySelector('.rd-row[data-run-id="run-b1"]')
  assert.equal(otherRun(), null)
  const before = plugin.calls.length
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'true')
  assert.equal(plugin.document.querySelectorAll('.rd-row[data-kind="other"]').length, 3)
  assert.equal(otherRun().querySelector('.rd-row__workspace').textContent, WS_B.title)
  assert.equal(plugin.document.querySelector('[data-run-id="run-c1"] .rd-row__workspace').textContent, 'c')
  assert.equal(plugin.document.querySelector('[data-run-id="run-c1"] .rd-row__workspace').title, '/work/c')
  assert.equal(otherRun()?.classList.contains('rd-row--grouped'), true, '其他工作区分组内的行带层级标记')
  assert.equal(plugin.document.querySelector('.rd-row[data-config-id="c1"]')?.classList.contains('rd-row--grouped'), false, '未分组行不带层级标记')
  assert.equal(plugin.dom.window.getComputedStyle(otherRun()).paddingLeft, '24px', '其他工作区分组内的行同样缩进')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="run-b2"]'), null)
  await plugin.typeInto(plugin.document.querySelector('[data-role="list-search-input"]'), '无匹配')
  assert.ok(otherRun(), '当前工作区搜索不改变其他工作区的展开和结果')
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'false', '点分组头收起')
  assert.equal(otherRun(), null)
  assert.equal(head().querySelector('.rd-group__title').textContent, '其他工作区(3)')
  assert.equal(plugin.calls.length, before, '展开、折叠与搜索不发请求')
  await plugin.click(head())
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(head().getAttribute('aria-expanded'), 'false', '重开面板仍默认收起')
})

test('列表区:仅待确认也能展开，同名工作区可区分，状态变化更新运行数', async t => {
  const pending = record('p1', 'api', 'stop-unconfirmed-live', '/a/service')
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: makeRoutes({ runs: [pending, record('p2', 'api', 'stop-unconfirmed-cleanup', '/b/service')] }),
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = () => plugin.document.querySelector('[data-role="other-header"]')
  assert.equal(head().querySelector('.rd-group__title').textContent, '其他工作区(0)')
  assert.match(head().textContent, /2 个待确认/)
  await plugin.click(head())
  assert.deepEqual([...plugin.document.querySelectorAll('.rd-row__workspace')].map(node => node.textContent).sort(), ['service（a）', 'service（b）'])
  await plugin.emitFrame({ kind: 'state', ...pending, state: 'running', runSeq: 2 })
  assert.equal(head().querySelector('.rd-group__title').textContent, '其他工作区(1)')
  assert.match(head().textContent, /1 个待确认/)
  assert.equal(head().getAttribute('aria-expanded'), 'true')
})

test('列表区:展开分组内的行缩进并带浅底,与未分组行区分', async (t) => {
  const groups = [{ name: '构建', collapsed: false, lastOrder: 4000, createdSeq: 1 }]
  const runs = [
    record('orphan-in', 'gone-in', 'stopped', '/work/a', { group: '构建', order: 2500, configLabel: '组内孤儿' }),
    record('orphan-flat', 'gone-flat', 'stopped', '/work/a', { group: null, order: 3500, configLabel: '平铺孤儿' }),
  ]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') {
        return scanOf('/work/a', [
          config('u1', 1000),
          config('g1', 2000, { group: '构建' }),
          config('g2', 3000, { group: '构建' }),
          config('u2', 4000),
        ], groups, runs)
      }
      if (path === '/runs') return { ok: true, runs }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rowOf = (id) => plugin.document.querySelector(`.rd-row[data-config-id="${id}"]`)
  const styleOf = (node) => plugin.dom.window.getComputedStyle(node)
  assert.equal(plugin.document.querySelector('.rd-group[data-group-name="构建"]')?.getAttribute('aria-expanded'), 'true', '分组处于展开状态')
  assert.equal(rowOf('g1').classList.contains('rd-row--grouped'), true, '组内行带分组层级类')
  assert.equal(rowOf('u1').classList.contains('rd-row--grouped'), false, '未分组行不带分组层级类')
  assert.equal(styleOf(rowOf('g1')).paddingLeft, '24px', '组内行相对未分组行缩进')
  assert.notEqual(styleOf(rowOf('u1')).paddingLeft, '24px', '未分组行不套用分组缩进')
  assert.equal(styleOf(rowOf('g1')).getPropertyValue('background'), 'var(--rd-bg-subtle)', '组内行计算背景使用嵌套层浅底')
  const groupedBg = [...plugin.document.styleSheets]
    .flatMap(sheet => [...sheet.cssRules])
    .find(rule => rule.selectorText === '.rd-row--grouped')
  assert.ok(groupedBg !== undefined, '分组内行有浅底规则')
  assert.equal(groupedBg.style.background, 'var(--rd-bg-subtle)', '浅底使用嵌套层主题令牌')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-in"]')?.classList.contains('rd-row--grouped'), true, '组内孤儿随分组缩进')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-flat"]')?.classList.contains('rd-row--grouped'), false, '未归属孤儿保持平铺层级')
  await plugin.click(rowOf('g1'))
  assert.equal(rowOf('g1').classList.contains('rd-row--selected'), true)
  assert.equal(styleOf(rowOf('g1')).paddingLeft, '24px', '选中后保留分组缩进')
  assert.equal(styleOf(rowOf('g1')).getPropertyValue('background'), 'var(--rd-bg-selected)', '选中背景覆盖分组浅底')
})

test('列表区:「更多」菜单清理已删除配置先确认,仅清理当前工作区已确认终态的孤儿记录', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'failed-exit'),
      record('orphan-live', 'gone-live', 'running'),
      record('other-a', 'gone-other', 'stopped', '/work/b'),
    ],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-run-id="orphan-a"]'))
  assert.equal(plugin.pageSession.selectedRunId, 'orphan-a', '先选中待清理的孤儿行')
  const more = () => plugin.document.querySelector('.rd-more')
  const cleanupItem = () => plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]')
  await plugin.click(more().querySelector('summary'))
  assert.ok(more().querySelector('[data-role="show-hidden"]') !== null, '隐藏配置开关仍在同一菜单')
  assert.equal(cleanupItem()?.closest('.rd-listbar'), more().querySelector('.rd-listbar'), '清理项与隐藏配置开关同处“更多”菜单')
  assert.equal(cleanupItem()?.textContent, '清理已删除配置')
  assert.equal(cleanupItem().disabled, false, '存在可清理孤儿时可用')
  await plugin.click(cleanupItem())
  const confirm = plugin.document.querySelector('[data-role="confirm"]')
  assert.ok(confirm !== null, '点击先出二次确认')
  assert.match(confirm.textContent, /清理当前工作区中 2 条已删除配置的运行记录？/, '确认框写明只清当前工作区且给出条数')
  assert.match(confirm.textContent, /运行记录和原始日志文件将被删除，不可恢复。/, '注明记录与原始日志不可恢复')
  assert.match(confirm.textContent, /另有 1 条已删除配置的记录尚未确认结束，不会被清理。/, '注明运行中的孤儿不会被清理')
  assert.equal(confirm.querySelector('[data-role="confirm-ok"]').textContent, '清理已删除配置')
  assert.equal(plugin.calls.some((call) => call.method === 'DELETE'), false, '确认前不发删除请求')
  await plugin.click(confirm.querySelector('[data-role="confirm-cancel"]'))
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null, '取消关闭确认框')
  assert.equal(plugin.calls.some((call) => call.method === 'DELETE'), false, '取消后不清理')

  await plugin.click(more().querySelector('summary'))
  await plugin.click(cleanupItem())
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  const deletes = plugin.calls.filter((call) => call.method === 'DELETE')
  assert.deepEqual(deletes.map((call) => call.path), ['/runs/orphan-a', '/runs/orphan-b'], '只删当前工作区两条已确认终态的孤儿')
  assert.deepEqual(deletes.map((call) => JSON.parse(String(call.body))), [
    { confirm: true, expectedArchiveRunId: null }, { confirm: true, expectedArchiveRunId: null },
  ], '每条都带明确清理范围')
  assert.deepEqual(deletes.map((call) => call.headers['x-dsh-workspace-id']), [WS_A.workspaceId, WS_A.workspaceId], '请求绑定当前工作区')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-a"]'), null, '已清理孤儿行消失')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-b"]'), null, '第二条已清理孤儿行消失')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-live"]') !== null, '运行中的孤儿保留')
  assert.equal(plugin.pageSession.selectedRunId, null, '被清理的选中行清除选择')
  await plugin.click(more().querySelector('summary'))
  assert.equal(cleanupItem().disabled, true, '只剩未结束孤儿时入口置灰')
  assert.equal(cleanupItem().title, '已删除配置的记录尚未确认结束，暂无可清理记录')
})

test('列表区:无配置只剩已删除配置记录时「更多」仍提供清理入口,清理后菜单收起', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    configs: [],
    runs: [record('orphan-only', 'gone-only', 'stopped')],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const more = plugin.document.querySelector('.rd-more')
  assert.ok(more !== null, '无配置但有已删除配置记录时仍有“更多”菜单')
  await plugin.click(more.querySelector('summary'))
  assert.equal(more.querySelector('[data-role="show-hidden"]'), null, '无配置时不出现隐藏配置开关')
  const cleanupItem = more.querySelector('[data-menu-item="clearDeleted"]')
  assert.equal(cleanupItem?.textContent, '清理已删除配置')
  await plugin.click(cleanupItem)
  assert.match(plugin.document.querySelector('[data-role="confirm"]')?.textContent ?? '', /清理当前工作区中 1 条已删除配置的运行记录？/)
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-only"]'), null, '唯一孤儿记录被清理')
  assert.equal(plugin.document.querySelector('.rd-more'), null, '没有可显示配置和记录后菜单收起')
  assert.ok(plugin.document.querySelector('.rd-float-panel').contains(plugin.document.activeElement), '最后一条清理完毕，焦点仍在看板内')
})

test('列表区:已删除配置的记录都未确认结束时清理入口置灰,不出确认也不发请求', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    configs: [],
    runs: [
      record('orphan-live', 'gone-live', 'running'),
      record('orphan-cleanup', 'gone-cleanup', 'stop-unconfirmed-cleanup'),
    ],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const more = plugin.document.querySelector('.rd-more')
  await plugin.click(more.querySelector('summary'))
  const cleanupItem = more.querySelector('[data-menu-item="clearDeleted"]')
  assert.ok(cleanupItem !== null, '只有未结束的孤儿时入口仍可说明不可用')
  assert.equal(cleanupItem.disabled, true, '没有可清理记录时置灰')
  assert.equal(cleanupItem.title, '已删除配置的记录尚未确认结束，暂无可清理记录')
  await plugin.click(cleanupItem)
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null, '置灰项不出二次确认')
  assert.equal(plugin.calls.some((call) => call.method === 'DELETE'), false, '置灰项不发删除请求')
})

test('列表区:配置读取损坏时即使有已删除配置记录也不提供清理入口', async (t) => {
  const corruptedScan = {
    ok: false,
    code: 'config/corrupted',
    reason: 'syntax-error',
    detail: 'Unexpected token } in JSON at position 12',
    workspace: '/work/a',
    tasksPath: '/work/a/.vscode/tasks.json',
    supplementPath: '/work/a/.vscode/dsh-tasks.json',
  }
  let failed = false
  const { routes } = deletedConfigRoutesOf({
    runs: [record('orphan-a', 'gone-a', 'stopped')],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (args.path === '/scan' && failed === true) return corruptedScan
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]') !== null, '正常读取时提供入口')
  failed = true
  await plugin.click(plugin.document.querySelector('.rd-float-bar [data-role="reload"]'))
  await plugin.refresh()
  assert.equal(plugin.pageSession.state.loadState, 'config-corrupted', '进入配置读取损坏态')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-a"]') !== null, '损坏态下孤儿记录仍在列表')
  const more = plugin.document.querySelector('.rd-more')
  assert.ok(more.querySelector('[data-role="show-hidden"]') !== null, '配置行保留时隐藏开关仍在')
  assert.equal(more.querySelector('[data-menu-item="clearDeleted"]'), null, '配置读取不可信时不提供批量清理')
})

test('列表区:批量清理部分失败时保留失败行并提示已清理与失败条数', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    runs: [
      record('orphan-fail', 'gone-fail', 'stopped'),
      record('orphan-ok', 'gone-ok', 'stopped'),
    ],
    fail: { 'orphan-fail': { ok: false, code: 'internal', reason: 'log-remove-failed', detail: 'EPERM' } },
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(plugin.calls.filter((call) => call.method === 'DELETE').map((call) => call.path), ['/runs/orphan-fail', '/runs/orphan-ok'], '单条失败不阻断后续孤儿清理')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-fail"]') !== null, '失败行保留')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-ok"]'), null, '成功的孤儿行消失')
  assert.match(textOf(plugin.document), /已清理 1 条已删除配置的记录，1 条清理失败（原始日志文件删除失败）。/, '提示部分成功和失败原因')
})

test('列表区:确认后配置恢复时中止清理,不发 DELETE', async (t) => {
  const { routes, configs } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
    ],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  assert.ok(plugin.document.querySelector('[data-role="confirm"]') !== null, '确认框已打开')
  configs.push(config('gone-a', 5000))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.equal(plugin.calls.filter((call) => call.method === 'DELETE').length, 0, '配置已恢复时不发 DELETE')
  assert.match(textOf(plugin.document), /已删除配置的状态已变化，未执行清理/, '提示状态已变化')
  assert.ok(plugin.document.querySelector('.rd-row[data-config-id="gone-a"]') !== null, '恢复的配置重新成为配置行')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-b"]') !== null, '原孤儿记录仍保留')
})

test('列表区:逐条复核发现配置恢复时停止后续清理并保留已清理结果', async (t) => {
  const { routes, configs } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
      record('orphan-c', 'gone-c', 'stopped'),
    ],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (args.method === 'DELETE' && args.path === '/runs/orphan-a') {
        const answer = routes(args)
        configs.push(config('gone-b', 5000))
        return answer
      }
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(
    plugin.calls.filter((call) => call.method === 'DELETE').map((call) => call.path),
    ['/runs/orphan-a'],
    '第二条复核时配置已恢复,不再发送 DELETE'
  )
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-a"]'), null, '首条已清理')
  assert.ok(plugin.document.querySelector('.rd-row[data-config-id="gone-b"]') !== null, '第二条成为恢复配置的配置行')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-c"]') !== null, '后续条目未清理')
  assert.match(
    textOf(plugin.document),
    /已清理 1 条已删除配置的记录，2 条清理失败（记录状态已变化，不能清理）。/,
    '汇总已清理与未清理条数'
  )
})

test('列表区:确认时读取不可信则整批不清理并提示原因', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
    ],
  })
  let unreadable = false
  const corruptedScan = {
    ok: false,
    code: 'config/corrupted',
    reason: 'syntax-error',
    detail: 'Unexpected token } in JSON at position 12',
    workspace: '/work/a',
    tasksPath: '/work/a/.vscode/tasks.json',
    supplementPath: '/work/a/.vscode/dsh-tasks.json',
  }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (unreadable && args.path === '/scan') return corruptedScan
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  unreadable = true
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.equal(plugin.calls.filter((call) => call.method === 'DELETE').length, 0, '读取不可信时不发 DELETE')
  assert.match(textOf(plugin.document), /清理已删除配置失败：2 条未清理（配置读取损坏）。/, '提示未清理条数与原因')
})

test('列表区:逐条复核读取不可信时停止后续清理', async (t) => {
  const { routes, runs } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
      record('orphan-c', 'gone-c', 'stopped'),
    ],
  })
  let afterFirst = false
  const corruptedScan = {
    ok: false,
    code: 'config/corrupted',
    reason: 'syntax-error',
    detail: 'Unexpected token } in JSON at position 12',
    workspace: '/work/a',
    tasksPath: '/work/a/.vscode/tasks.json',
    supplementPath: '/work/a/.vscode/dsh-tasks.json',
  }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (args.method === 'DELETE' && args.path === '/runs/orphan-a') {
        const answer = routes(args)
        afterFirst = true
        return answer
      }
      if (afterFirst && args.path === '/scan') return corruptedScan
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(
    plugin.calls.filter((call) => call.method === 'DELETE').map((call) => call.path),
    ['/runs/orphan-a'],
    '首条成功后复核读取不可信,停止后续清理'
  )
  assert.deepEqual(runs.map((run) => run.runId), ['orphan-b', 'orphan-c'], '剩余孤儿未被删除')
  assert.match(
    textOf(plugin.document),
    /已清理 1 条已删除配置的记录，2 条清理失败（配置读取损坏）。/,
    '提示已清理条数、未清理条数与原因'
  )
})

test('列表区:确认时运行记录损坏则整批不清理并显示损坏错误块', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
    ],
  })
  let unreadable = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (unreadable && args.path === '/runs') {
        return { ok: false, code: 'store/corrupted', store: 'runs', path: '/work/a/runs.json' }
      }
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  unreadable = true
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.equal(plugin.calls.filter((call) => call.method === 'DELETE').length, 0, '运行记录损坏时不发 DELETE')
  assert.match(textOf(plugin.document), /运行记录文件损坏/, '显示运行记录损坏错误块')
  assert.doesNotMatch(textOf(plugin.document), /清理已删除配置失败/, '汇总提示由损坏错误块取代')
})

test('列表区:逐条复核运行记录损坏时停止后续清理并显示损坏错误块', async (t) => {
  const { routes, runs } = deletedConfigRoutesOf({
    runs: [
      record('orphan-a', 'gone-a', 'stopped'),
      record('orphan-b', 'gone-b', 'stopped'),
      record('orphan-c', 'gone-c', 'stopped'),
    ],
  })
  let afterFirst = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (args.method === 'DELETE' && args.path === '/runs/orphan-a') {
        const answer = routes(args)
        afterFirst = true
        return answer
      }
      if (afterFirst && args.path === '/runs') {
        return { ok: false, code: 'store/corrupted', store: 'runs', path: '/work/a/runs.json' }
      }
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(
    plugin.calls.filter((call) => call.method === 'DELETE').map((call) => call.path),
    ['/runs/orphan-a'],
    '首条成功后复核发现运行记录损坏,停止后续清理'
  )
  assert.deepEqual(runs.map((run) => run.runId), ['orphan-b', 'orphan-c'], '剩余孤儿未被删除')
  assert.match(textOf(plugin.document), /运行记录文件损坏/, '显示运行记录损坏错误块')
  assert.doesNotMatch(textOf(plugin.document), /已清理 1 条已删除配置的记录/, '汇总提示由损坏错误块取代')
})

test('列表区:批量清理遇到非 2xx 与请求异常后仍继续清理其余孤儿并准确汇总', async (t) => {
  const { routes } = deletedConfigRoutesOf({
    runs: [
      record('orphan-500', 'gone-500', 'stopped'),
      record('orphan-throw', 'gone-throw', 'stopped'),
      record('orphan-ok', 'gone-ok', 'stopped'),
    ],
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: (args) => {
      if (args.method === 'DELETE' && args.path === '/runs/orphan-500') return new Response('failed', { status: 500 })
      if (args.method === 'DELETE' && args.path === '/runs/orphan-throw') throw new Error('offline')
      return routes(args)
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(
    plugin.calls.filter((call) => call.method === 'DELETE').map((call) => call.path),
    ['/runs/orphan-500', '/runs/orphan-throw', '/runs/orphan-ok'],
    '单条异常不阻断后续孤儿清理'
  )
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-500"]') !== null, '非 2xx 的孤儿保留')
  assert.ok(plugin.document.querySelector('.rd-row[data-run-id="orphan-throw"]') !== null, '请求抛错的孤儿保留')
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-ok"]'), null, '其余孤儿被清理')
  assert.match(textOf(plugin.document), /已清理 1 条已删除配置的记录，2 条清理失败（服务端返回 HTTP 500）。/, '汇总全部未清理条数与原因')
})

test('列表区:清理失败后重试成功会移除旧失败提示', async (t) => {
  const { routes, fail } = deletedConfigRoutesOf({
    runs: [
      record('orphan-fail', 'gone-fail', 'stopped'),
      record('orphan-ok', 'gone-ok', 'stopped'),
    ],
    fail: { 'orphan-fail': { ok: false, code: 'internal', reason: 'log-remove-failed' } },
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.match(textOf(plugin.document), /已清理 1 条已删除配置的记录，1 条清理失败（原始日志文件删除失败）。/)
  delete fail['orphan-fail']
  await plugin.click(plugin.document.querySelector('.rd-more summary'))
  await plugin.click(plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]'))
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  await plugin.refresh()
  assert.deepEqual(
    plugin.calls.filter((call) => call.method === 'DELETE' && call.path === '/runs/orphan-fail').length,
    2,
    '重试再次清理剩余孤儿'
  )
  assert.equal(plugin.document.querySelector('.rd-row[data-run-id="orphan-fail"]'), null, '重试后失败行消失')
  assert.doesNotMatch(textOf(plugin.document), /清理失败/, '重试成功后旧失败提示被移除')
})

test('列表区:读取不可信时不提供清理入口,.vscode 不可写仍提供', async (t) => {
  const orphan = record('orphan-a', 'gone-a', 'stopped')
  const okScan = () => scanOf('/work/a', [config('c1', 1000)], [], [orphan])
  const corruptedScan = {
    ok: false,
    code: 'config/corrupted',
    reason: 'syntax-error',
    detail: 'Unexpected token } in JSON at position 12',
    workspace: '/work/a',
    tasksPath: '/work/a/.vscode/tasks.json',
    supplementPath: '/work/a/.vscode/dsh-tasks.json',
  }
  let mode = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        if (mode === 'config-corrupted') return corruptedScan
        if (mode === 'target-unreachable') return { ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' }
        if (mode === 'not-writable') return { ...okScan(), writable: false }
        return okScan()
      }
      if (path === '/runs') {
        if (mode === 'store-corrupted') return { ok: false, code: 'store/corrupted', store: 'runs', path: '/work/a/runs.json' }
        return { ok: true, runs: [orphan] }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const reload = () => plugin.document.querySelector('.rd-float-bar [data-role="reload"]')
  const cleanupItem = () => plugin.document.querySelector('.rd-more [data-menu-item="clearDeleted"]')
  assert.ok(cleanupItem() !== null, '读取正常时提供入口')
  for (const name of ['config-corrupted', 'target-unreachable', 'store-corrupted']) {
    mode = name
    await plugin.click(reload())
    await plugin.refresh()
    assert.equal(cleanupItem(), null, `${name} 下不提供入口`)
    mode = 'ok'
    await plugin.click(reload())
    await plugin.refresh()
    assert.ok(cleanupItem() !== null, `${name} 恢复后重新提供入口`)
  }
  mode = 'not-writable'
  await plugin.click(reload())
  await plugin.refresh()
  assert.equal(cleanupItem()?.disabled, false, '.vscode 不可写但读取可信时入口仍可用')
})

test('列表区:启动被服务端拒绝时给出原因提示,不改变选择', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path, method }) => {
        if (path === '/runs' && method === 'POST') return { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 运行钮在选中行内:先选中这一行
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const runButton = buttonByAria(plugin.document, '运行')
  assert.ok(runButton !== undefined, '配置行有「运行」按钮')
  await plugin.click(runButton)
  const text = textOf(plugin.document)
  assert.match(text, /run\/conflict/, '被拒原因出现')
  // 选择未被改变:点的就是选中行上的按钮,拒绝后这一行仍是选中行
  const row = plugin.document.querySelector('.rd-list .rd-row')
  assert.equal(row.getAttribute('aria-selected'), 'true', '选择未被改变')
  const feedback = plugin.document.querySelector('.rd-log .rd-log-tail')
  assert.ok(feedback !== null, '无记录也能在日志区看到被拒原因')
  assert.match(feedback.textContent ?? '', /run\/conflict/, '被拒原因在日志末尾')
})

test('列表区:准备和停止用方块，未确认显示警告方块，只有运行中是绿圆', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [
        config('c-running', 1000), config('c-preparing', 2000), config('c-stopped', 3000),
        config('c-exited', 4000), config('c-failed', 5000), config('c-cleanup', 6000), config('c-idle', 7000),
        config('c-stopping', 8000), config('c-unconfirmed', 9000),
      ],
      runs: [
        record('r-running', 'c-running', 'running'),
        record('r-preparing', 'c-preparing', 'starting'),
        record('r-stopped', 'c-stopped', 'stopped'),
        record('r-exited', 'c-exited', 'exited'),
        record('r-failed', 'c-failed', 'failed-exit'),
        record('r-cleanup', 'c-cleanup', 'stop-unconfirmed-cleanup'),
        record('r-stopping', 'c-stopping', 'stopping'),
        record('r-unconfirmed', 'c-unconfirmed', 'stop-unconfirmed-live'),
      ],
    }),
  })
  t.after(() => plugin.dispose())
  const colorOf = (state) => {
    const dot = plugin.document.querySelector(`.rd-row[data-state="${state}"] .rd-dot`)
    assert.ok(dot !== null, `存在 ${state} 状态点`)
    return plugin.dom.window.getComputedStyle(dot)
  }
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // jsdom 不解析继承的自定义属性，核对计算样式中的主题槽位与各状态形状。
  const running = colorOf('running')
  const preparing = colorOf('starting')
  const stopped = colorOf('stopped')
  const exited = colorOf('exited')
  const failed = colorOf('failed-exit')
  const cleanup = colorOf('stop-unconfirmed-cleanup')
  assert.equal(running.background, 'var(--rd-ok)', '运行使用成功色')
  assert.equal(running.borderRadius, '50%', '正在运行是圆点')
  assert.equal(preparing.background, running.background, '准备中使用成功色')
  assert.ok(['0', '0px'].includes(preparing.borderRadius), '准备中是正方形')
  const stopping = colorOf('stopping')
  assert.equal(stopping.background, running.background)
  assert.equal(stopping.borderRadius, preparing.borderRadius, '停止中与准备中都用方块')
  assert.equal(colorOf('stop-unconfirmed-live').borderRadius, preparing.borderRadius)
  assert.equal(colorOf('stop-unconfirmed-live').background, 'var(--rd-warn)')
  for (const state of ['failed-exit', 'stop-unconfirmed-cleanup']) {
    assert.equal(colorOf(state).borderRadius, '50%', `${state} 仍用圆点`)
  }
  for (const normal of [stopped, exited]) {
    assert.equal(normal.background, 'var(--rd-text-3)', '正常停止使用次要文字色')
    assert.equal(normal.borderRadius, '50%', '正常停止是实心圆点')
  }
  assert.equal(failed.background, 'var(--rd-err)', '异常退出使用错误色')
  assert.equal(cleanup.background, failed.background, '停止清理未确认使用错误色')
  const idle = colorOf('idle')
  assert.ok(['transparent', 'rgba(0, 0, 0, 0)'].includes(idle.backgroundColor), '未运行配置是空心圆')
  assert.equal(idle.borderRadius, '50%', '未运行配置为圆形')
})

test('列表区:行的更多按钮固定在右端，选中操作出现在更多左侧', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({ configs: [config('c1', 1000)], runs: [record('r-stopped', 'c1', 'stopped')] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  assert.ok(row !== null, '配置行存在')
  await plugin.click(row)
  const styleOf = (node) => {
    assert.ok(node !== null, '存在需要布局的按钮')
    return plugin.dom.window.getComputedStyle(node)
  }
  const more = row.querySelector('.rd-row__more')
  const actions = row.querySelector('.rd-detail__actions')
  assert.equal(styleOf(more).marginLeft, 'auto', '更多按钮右对齐')
  assert.equal(styleOf(more).order, '4', '操作在更多左侧')
  assert.equal(styleOf(actions).order, '3', '运行操作位于更多之前')
})

test('列表区:浅色选中和未选中行的运行状态点和重启图标对比度至少为 3:1', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: makeRoutes({ configs: [config('c1', 1000), config('c2', 2000)], runs: [record('r-active', 'c1', 'running')] }),
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row'))
  const row = plugin.document.querySelector('.rd-row--selected')
  const styleOf = node => plugin.dom.window.getComputedStyle(node)
  assert.equal(styleOf(row.querySelector('.rd-dot')).background, 'var(--rd-ok)')
  assert.equal(styleOf(row.querySelector('[data-action="restart"]')).color, 'var(--rd-ok)')
  // jsdom 不合成主题色，用浅色宿主上选中行、成功色和主文字的实测取样计算。
  const tint = styleOf(row).getPropertyValue('--rd-ok').match(/color-mix\(in srgb, var\(--dsw-alias-state-success-primary\) (\d+)%, var\(--rd-text\)\)/)
  assert.ok(tint, '选中行的成功色随亮暗主题的主文字色调整')
  assert.equal(styleOf(plugin.document.querySelector('.rd-row:not(.rd-row--selected)')).getPropertyValue('--rd-ok'), tint[0], '未选中行悬停时沿用相同的运行色')
  const weight = Number(tint[1]) / 100
  const text = [15, 17, 21]
  const green = [34, 197, 94].map((value, i) => value * weight + text[i] * (1 - weight))
  const luminance = rgb => {
    const [r, g, b] = rgb.map(channel => channel / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  assert.ok((luminance([217, 218, 220]) + 0.05) / (luminance(green) + 0.05) >= 3)
})

test('上次运行:前置构建失败，菜单摘要与日志都说明主命令退出码未知', async t => {
  const previous = record('r-build', 'c1', 'failed-build', WS_A.path, {
    archived: true, failureStage: 'build', failureDetail: '退出码 1', exitCode: -1,
  })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: makeRoutes({ configs: [config('c1', 1000)], runs: [record('r-active', 'c1', 'running', WS_A.path, { previous })] }),
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row'))
  await plugin.click(q('.rd-more summary'))
  await plugin.click(q('[data-role="previous-run"]'))
  assert.match(q('[data-role="history"]').textContent, /退出码未知（-1）/)
  assert.match(q('.rd-log-tail').textContent, /前置构建退出码 1.*主命令未启动，运行退出码未知（-1）/s)
})

test('列表区:启动被受理后选择跟到服务端解析出的 runId,打开日志', async (t) => {
  let started = false
  const runs = () => (started ? [record('run-new-1', 'c1', 'running')] : [])
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs' && method === 'POST') {
        started = true
        return { ok: true, runId: 'run-new-1', configId: 'c1' }
      }
      if (path === '/runs') return { ok: true, runs: runs() }
      if (path.endsWith('/log')) {
        return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'NEW', byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 运行钮在选中行内:先选中这一行
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const gate = plugin.hold('/scan')
  await plugin.click(buttonByAria(plugin.document, '运行'))
  assert.equal(logTextOf(plugin.document).includes('NEW'), true, '受理后不等待行刷新就显示最新日志')
  gate()
  const row = plugin.document.querySelector('.rd-list .rd-row')
  assert.equal(row?.getAttribute('data-run-id'), 'run-new-1', '行指向服务端解析出的 runId')
  assert.notEqual(plugin.document.querySelector('.rd-log'), null, '启动后日志区打开')
})

test('列表区:菜单开着时按 Esc 只关菜单,面板不收起', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({ configs: [config('c1', 1000)], runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  assert.notEqual(plugin.document.querySelector('[data-role="row-menu"]'), null, '菜单开着')
  const escape = new plugin.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  plugin.document.body.dispatchEvent(escape)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="row-menu"]'), null, 'Esc 关掉菜单')
  assert.notEqual(plugin.document.querySelector('.rd-float-panel'), null, '面板不收起')
})

test('列表区:其他工作区的行点「运行」置灰且悬停写明原因;点行选中并打开日志', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [record('run-b1', 'cb1', 'running', '/work/b')],
      extra: ({ path }) => {
        if (path.endsWith('/log')) {
          return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'OTHER', byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = plugin.document.querySelector('[data-role="other-header"]')
  assert.ok(head !== null, '分组头出现')
  await plugin.click(head)
  const row = [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-kind') === 'other')
  assert.ok(row !== undefined, '其他工作区的行出现')
  await plugin.click(row)
  assert.match(plugin.document.querySelector('.rd-log-pane').textContent ?? '', /OTHER/, '点行后日志区显示这条记录的日志')
  // 运行钮在选中行内:运行中的记录主动作是重启,置灰且悬停写明原因;运行不在行内
  const restartButton = row.querySelector('[data-action="restart"]')
  assert.ok(restartButton !== undefined, '选中行有「重启」按钮')
  assert.equal(restartButton.disabled, true, '其他工作区的行「重启」置灰')
  // 悬停原因画在按钮本体上:禁用按钮的原生提示也能弹(IDEA 的做法)
  assert.equal(restartButton.getAttribute('title'), '该记录属于其他工作区', '悬停写明原因')
  assert.equal(row.querySelector('[data-action="run"]'), null, '运行钮不在行内,三键在菜单里')
  // 菜单里的「运行」同样置灰并带同一句原因
  await plugin.contextMenu(row)
  const runItem = plugin.document.querySelector('[data-menu-item="run"]')
  assert.equal(runItem?.disabled, true, '菜单里「运行」置灰')
  assert.equal(runItem?.title, '该记录属于其他工作区', '菜单悬停写明原因')
  assert.equal(plugin.document.querySelectorAll('.rd-menu__sep').length, 1, '只有运行和标识两组，删除查看日志后不留空分隔')
  assert.equal(plugin.document.querySelector('[data-menu-item="manageGroup"]'), null)
  assert.equal(plugin.document.querySelector('.rd-menu__sep').getAttribute('role'), 'separator', '菜单分隔线标记')
  assert.equal(plugin.document.querySelector('[data-role="open-log-file"]')?.textContent, '打开原始日志文件', '原始日志入口保留')
})

test('编辑器:在命令中间录入后编辑器保持打开，字段仍是同一元素', async (t) => {
  const configs = [config('c1', 1000)]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs,
      extra: ({ path }) => path === '/editor' ? {
        ok: true,
        workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
        base: null, revision: 3, configs, groups: [], targets: [], sdks: [], writable: true,
      } : undefined,
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  const input = plugin.document.querySelector('[data-field="command"]')
  assert.ok(input !== null, '编辑配置打开编辑器，出现命令字段')
  await plugin.typeInto(input, 'node alpha next')
  input.focus()
  input.setSelectionRange(9, 9)
  await plugin.typeInto(input, 'node alpha Xnext')
  const text = input.value
  assert.equal(text, 'node alpha Xnext', '中间插入字符后不丢尾部')
  input.setSelectionRange(11, 11)
  await plugin.typeInto(input, text.slice(0, 11) + 'Y' + text.slice(11))
  assert.equal(input.value, 'node alpha YXnext', '连续插入仍保留前后文与中间插入点')
  assert.equal(plugin.document.querySelector('.rd-editor') !== null, true, '录入不能关闭编辑器')
  assert.equal(plugin.document.querySelector('[data-field="command"]'), input, '录入不能替换当前输入元素')
  assert.equal(input.selectionStart, 17, '本夹具把值直接置为新文本，浏览器原生 setter 将光标放到文本末尾')
})

test('列表区:空项目只提供一组自动识别和手动新建入口，不提示选择不存在的记录', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({ configs: [], runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.document.querySelector('.rd-log-pane'), null, '空项目不显示未选中日志引导')
  assert.equal(plugin.document.querySelector('[role="separator"]'), null, '没有日志区时不保留可聚焦的分隔条')
  const desc = plugin.document.querySelector('.rd-empty__desc')
  assert.equal(desc?.textContent, '还没有运行配置。', '说明不重复按钮上的动作')
  assert.equal(plugin.document.defaultView.getComputedStyle(desc).fontSize, '14px')
  const scan = plugin.document.querySelector('[data-role="empty-scan"]')
  const manual = plugin.document.querySelector('[data-role="empty-new"]')
  assert.ok(scan !== null, '空态有自动识别主入口')
  assert.equal(scan.textContent, '自动识别项目')
  assert.equal(scan.classList.contains('rd-button-primary'), true, '自动识别是主按钮')
  assert.ok(manual !== null, '空态有手动新建次入口')
  assert.equal(manual.textContent, '手动新建')
  assert.equal(manual.classList.contains('rd-button-primary'), false)
})

test('列表区:未归属任务只保留并提示「tasks.json 中有 N 个不属于任何运行配置的任务」', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path }) => {
        if (path !== '/scan') return undefined
        return { ...scanOf('/work/a', [config('c1', 1000)], [], []), unownedTasks: ['用户任务', '残留任务'] }
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const notice = plugin.document.querySelector('[data-role="unowned-tasks"]')
  assert.ok(notice !== null, '未归属任务提示出现')
  assert.equal(notice.textContent, 'tasks.json 中有 2 个不属于任何运行配置的任务')
})

test('列表区:提示条不提供手动关闭(出现与消失只由规则决定)', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [
        record('run-1', 'c1', 'stopped'),
        { runId: 'run-bad', configId: 'c2', state: 'stopped', runSeq: 1 },
      ],
      extra: ({ path }) => {
        if (path !== '/scan') return undefined
        return { ...scanOf('/work/a', [config('c1', 1000)], [], []), unownedTasks: ['用户任务'] }
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const notices = [...plugin.document.querySelectorAll('.rd-notice')]
  assert.ok(notices.length >= 2, '计数类提示都在')
  for (const notice of notices) {
    assert.equal(notice.querySelectorAll('button, [role="button"], [aria-label="关闭"]').length, 0, '提示条上没有关闭控件')
    assert.equal(/^[×✕✖]$/.test((notice.textContent ?? '').trim()), false, '提示条上不出现关闭符号')
  }
})

test('列表区:关键字段缺失的记录不显示行,给计数提示', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [
        record('run-1', 'c1', 'stopped'),
        { runId: 'run-bad', configId: 'c2', state: 'stopped', runSeq: 1 },
      ],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const text = textOf(plugin.document)
  assert.match(text, /有 1 条记录的关键字段缺失或重复，未显示/)
  assert.equal([...plugin.document.querySelectorAll('.rd-row')].some((node) => node.getAttribute('data-run-id') === 'run-bad'), false, '缺失记录不显示行')
})

test('列表区:选中隐藏配置的已确认终态记录,关掉开关后该行仍以选中样式临时显示', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000), config('c-hidden', 2000, { hidden: true })],
      runs: [record('r-hidden', 'c-hidden', 'stopped')],
      extra: ({ path }) => {
        if (path.endsWith('/log')) {
          return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'HID', byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  const hiddenRow = () => [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-config-id') === 'c-hidden')
  assert.ok(hiddenRow() !== undefined, '打开开关后隐藏配置行可见')
  await plugin.click(hiddenRow())
  await plugin.click(plugin.document.querySelector('[data-role="show-hidden"]'))
  const still = hiddenRow()
  assert.ok(still !== undefined, '选中期间关开关,行仍临时显示')
  assert.match(still.className, /rd-row--temp/, '临时显示的样式')
  assert.match(still.className, /rd-row--selected/, '选中样式')
  // 改选别的行后,临时行收起
  await plugin.click([...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-config-id') === 'c1'))
  assert.equal(hiddenRow(), undefined, '选择离开后临时行收起')
})

test('列表区:最后一个外区任务停止后不留空入口，再出现时默认收起', async (t) => {
  let running = true
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return {
          ok: true,
          runs: running
            ? [record('run-b1', 'cb1', 'running', '/work/b')]
            : [record('run-b1', 'cb1', 'stopped', '/work/b')],
        }
      }
      if (method === 'POST') return { ok: true }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = () => plugin.document.querySelector('[data-role="other-header"]')
  assert.ok(head() !== null, '有运行中实例时分组头在')
  await plugin.click(head())
  running = false
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.equal(head(), null)
  assert.doesNotMatch(plugin.document.querySelector('.rd-list-pane').textContent ?? '', /cb1\b/, '已停止行默认不显示')
  running = true
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.equal(head().getAttribute('aria-expanded'), 'false')
})

test('列表区:右键「隐藏」直接改配置元数据,只带 hidden 与当前版本', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path, method, body }) => {
        if (path === '/configs/meta' && method === 'PATCH') {
          const parsed = JSON.parse(String(body))
          assert.equal(parsed.configId, 'c1')
          assert.deepEqual(parsed.patch, { hidden: true }, '只改隐藏标记')
          return { ok: true, revision: 8 }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="hide"]'))
  const patches = plugin.calls.filter((call) => call.path === '/configs/meta' && call.method === 'PATCH')
  assert.equal(patches.length, 1, '恰好写一次')
  const writes = plugin.calls.filter((call) => call.path === '/editor/save')
  assert.equal(writes.length, 0, '不再绕编辑器保存')
})

test('列表区:右键「移出分组」直接改分组并带当前版本;在分组里的行才有这一项', async (t) => {
  const configs = [config('c1', 1000), config('c2', 2000)]
  configs[0].group = '构建'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs,
      runs: [],
      extra: ({ path, method, body }) => {
        if (path === '/configs/group' && method === 'PATCH') {
          const parsed = JSON.parse(String(body))
          assert.equal(parsed.configId, 'c1')
          assert.equal(parsed.group, null, '移出分组传 null')
          return { ok: true, revision: 9 }
        }
        if (path === '/scan') return scanOf('/work/a', configs, [{ name: '构建', title: '构建', collapsed: false }], [])
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rowC1 = () => [...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-config-id') === 'c1')
  await plugin.contextMenu(rowC1())
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.equal(menu.querySelector('[data-menu-item="manageGroup"]').textContent, '移到分组')
  assert.doesNotMatch(menu.textContent, /移出分组|分组管理|打开所在分组|新建分组|向上移|向下移|顺序/)
  assert.equal(menu.querySelector('[data-menu-item="viewLog"]'), null, '尚未运行的配置行无查看日志项')
  await plugin.click(menu.querySelector('[data-menu-item="manageGroup"]'))
  assert.equal(plugin.document.querySelector('[aria-checked="true"]').textContent, '构建')
  assert.ok(plugin.document.querySelector('[data-menu-item="moveOutGroup"]') !== null, '分组内的行有「移出分组」')
  await plugin.click(plugin.document.querySelector('[data-menu-item="moveOutGroup"]'))
  assert.equal(plugin.calls.filter((call) => call.path === '/configs/group' && call.method === 'PATCH').length, 1)
  // 不在分组里的行没有「移出分组」
  await plugin.contextMenu([...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-config-id') === 'c2'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="manageGroup"]'))
  assert.equal(plugin.document.querySelector('[data-menu-item="moveOutGroup"]'), null, '未分组的行没有「移出分组」')
})

test('列表区:右键「新建分组并移入」先建分组再移入,名称取自输入框', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path, method, body }) => {
        if (path === '/groups' && method === 'POST') {
          const parsed = JSON.parse(String(body))
          assert.equal(parsed.name, '发布')
          return { ok: true, revision: 10 }
        }
        if (path === '/configs/group' && method === 'PATCH') {
          const parsed = JSON.parse(String(body))
          assert.equal(parsed.group, '发布')
          return { ok: true, revision: 11 }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  assert.equal(plugin.document.querySelector('[data-menu-item="manageGroup"]'), null, '无目标组不提供空子菜单')
  const create = plugin.document.querySelector('[data-menu-item="moveToNewGroup"]')
  assert.equal(create.getAttribute('aria-haspopup'), 'dialog')
  await plugin.click(create)
  const input = plugin.document.querySelector('[data-role="confirm-input"]')
  assert.ok(input !== null, '出现取分组名的输入框')
  assert.equal(plugin.document.activeElement, input)
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.typeInto(input, '发布')
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  assert.equal(plugin.calls.filter((call) => call.path === '/groups' && call.method === 'POST').length, 1, '建分组一次')
  assert.equal(plugin.calls.filter((call) => call.path === '/configs/group' && call.method === 'PATCH').length, 1, '移入一次')
  const writes = plugin.calls.filter(call => call.method !== 'GET')
  assert.deepEqual(writes.map(call => call.headers['x-dsh-workspace-id']), [WS_A.workspaceId, WS_A.workspaceId], '两步都写入右键所在的工作区')
  assert.equal(JSON.parse(writes[1].body).expectedRevision, 10, '用创建分组时提交的版本，不用陈旧的扫描值')
})

test('列表区:一次性任务只读，临时分组仅本地折叠，已有 byAi 分组不改名', async (t) => {
  const normal = config('normal', 1000, { label: '常驻任务', group: 'byAi' })
  const id = 'ai-once:95d115f9-e8a0-4623-a61b-f7bc7423d37a'
  const ephemeral = config(id, 2000, {
    label: '一次性任务', group: 'by-ai-once', ephemeral: true, command: process.execPath,
    onceRun: record(id, id, 'running', WS_A.path, { cleared: true, logPath: '/logs/task.log' }),
  })
  const groups = [
    { name: 'byAi', collapsed: false, lastOrder: null, createdSeq: 1 },
    { name: 'by-ai-once', collapsed: false, lastOrder: null, createdSeq: 2, ephemeral: true },
  ]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [normal, ephemeral],
      runs: [],
      extra: ({ path }) => path === '/scan' ? scanOf('/work/a', [normal, ephemeral], groups, []) : undefined,
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = () => [...plugin.document.querySelectorAll('.rd-row')]
    .find((node) => node.getAttribute('data-config-id') === id)
  const head = () => plugin.document.querySelector('.rd-group[data-group-name="by-ai-once"]')
  assert.ok(plugin.document.querySelector('.rd-group[data-group-name="byAi"]'))
  const writes = () => plugin.calls.filter((call) => call.method !== undefined && call.method !== 'GET'
    && (call.path.startsWith('/configs') || call.path.startsWith('/groups')))
  assert.ok(head() !== null, '临时分组头在')
  assert.ok(row() !== null, '临时任务行在')
  assert.match(row().textContent, /一次性任务/)
  assert.match(row().textContent, /临时/, '临时任务行带只读标记')
  const writeCount = writes().length

  await plugin.click(row())
  assert.equal(row().getAttribute('aria-selected'), 'true')
  assert.equal(row().dataset.state, 'running')
  assert.ok(row().querySelector('.rd-detail__actions') !== null)
  assert.equal(row().querySelector('.rd-detail__actions .rd-button'), null, '临时任务不显示运行/停止按钮')

  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'false')
  assert.equal(row(), undefined, '临时分组可本地收起')
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'true')
  assert.ok(row() !== null)
  assert.equal(writes().length, writeCount, '选中与折叠不发写请求')

  await plugin.contextMenu(row())
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu.querySelector('[data-menu-item="copyConfigId"]'))
  assert.ok(menu.querySelector('[data-role="open-log-file"]'))
  assert.doesNotMatch(menu.textContent, /运行|停止|重启|编辑|删除|分组|隐藏|清理日志/)
})

test('列表区:窄屏移到分组 Esc 和返回只退一层，点已有分组只改右键目标，不创建也不改顺序', async (t) => {
  const configs = [config('c1', 1000), config('c2', 2000)]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs,
      runs: [record('r2', 'c2', 'stopped')],
      extra: ({ path }) => {
        if (path === '/scan') return { ...scanOf('/work/a', configs, [{ name: '发布', title: '发布' }], []), revision: 11 }
        if (path === '/configs/group') return { ok: true, revision: 12 }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const doc = plugin.document
  const item = id => doc.querySelector(`[data-menu-item="${id}"]`)
  Object.defineProperty(doc.defaultView, 'innerWidth', { value: 320, configurable: true })
  await plugin.contextMenu(doc.querySelector('[data-config-id="c2"]'))
  await plugin.click(item('manageGroup'))
  assert.equal(doc.querySelector('[data-role="open-log-file"]'), null)
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(doc.activeElement, item('manageGroup'))
  assert.ok(doc.querySelector('[data-role="open-log-file"]'))
  await plugin.click(item('manageGroup'))
  await plugin.click(item('back'))
  assert.equal(doc.activeElement, item('manageGroup'))
  assert.equal(plugin.calls.some(call => call.method !== 'GET'), false)
  await plugin.click(item('manageGroup'))
  const choice = doc.querySelector('[role="menuitemradio"]')
  assert.equal(choice.textContent, '发布')
  await plugin.click(choice)
  const writes = plugin.calls.filter(call => call.method !== 'GET')
  assert.deepEqual(writes.map(call => [call.method, call.path]), [['PATCH', '/configs/group']])
  assert.deepEqual(JSON.parse(writes[0].body), { configId: 'c2', group: '发布', expectedRevision: 11 })
  assert.equal(doc.querySelector('[data-role="row-menu"]'), null)
})

test('列表区:空分组头右键出「移除空分组」,确认后 DELETE /groups 带名字与版本', async (t) => {
  const configs = [config('c1', 1000)]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs,
      runs: [],
      extra: ({ path, method }) => {
        if (path === '/scan') return scanOf('/work/a', configs, [{ name: '空组', title: '空组', collapsed: false }], [], { revision: 21 })
        if (path === '/groups' && method === 'DELETE') return { ok: true, revision: 22 }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = [...plugin.document.querySelectorAll('.rd-group')].find((node) => (node.textContent ?? '').includes('空组'))
  assert.ok(head !== undefined, '空分组的头出现')
  await plugin.contextMenu(head)
  const item = plugin.document.querySelector('[data-menu-item="removeEmptyGroup"]')
  assert.ok(item !== null, '分组头菜单有「移除空分组」')
  assert.equal(item.disabled, false, '空分组可移除')
  await plugin.click(item)
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  const removed = plugin.calls.find((call) => call.path === '/groups' && call.method === 'DELETE')
  assert.ok(removed !== undefined, '发了 DELETE /groups')
  assert.match(removed.search, /name=/)
})

test('列表区:孤儿行显示冻结的显示名加「（配置已删除）」', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [
        record('run-1', 'c1', 'stopped'),
        { ...record('run-gone', 'gone-id', 'stopped'), configLabel: '旧名' },
      ],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const text = textOf(plugin.document)
  assert.match(text, /旧名（配置已删除）/, '孤儿行用冻结显示名加后缀')
})
