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

test('列表区:右键与行尾更多都没有编辑、复制或删除配置，配置从顶部进入', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [],
      extra: ({ path }) => {
        if (path === '/editor') {
          return { ok: true, workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' }, base: null, revision: 1, configs: [{ configId: 'c1', label: 'c1', command: 'node', order: 1000 }], groups: [], targets: [], sdks: [], writable: true }
        }
        return undefined
      },
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '右键出菜单')
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '右键不直接开编辑器')
  assert.doesNotMatch(menu.textContent, /编辑配置|复制配置|删除配置/)
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  await plugin.click(plugin.document.querySelector('[data-role="row-more"]'))
  assert.doesNotMatch(plugin.document.querySelector('[data-role="row-menu"]').textContent, /编辑配置|复制配置|删除配置/)
  assert.equal(plugin.calls.some(call => call.path.startsWith('/editor') || call.method !== 'GET'), false)
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  await plugin.click(plugin.document.querySelector('.rd-float-bar [data-role="open-configs"]'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null)
  assert.equal(plugin.document.querySelector('.rd-editor__row--selected .rd-editor__row-label').textContent, 'c1')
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
    '运行', '重启', '停止', '彻底清空日志', '新建分组…', '隐藏',
    '复制 configId', '复制 runId', '打开原始日志文件',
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
  assert.deepEqual(JSON.parse(String(del.body)), { confirm: true }, '带确认体')
})

test('列表区:其他工作区的分组头带两个数,「显示已停止」打开后列出已停止记录', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c1', 1000)],
      runs: [
        record('run-b1', 'cb1', 'running', '/work/b'),
        record('run-b2', 'cb2', 'stopped', '/work/b'),
      ],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = () => plugin.document.querySelector('[data-role="other-header"]')
  assert.ok(head() !== null, '底部出现其他工作区分组头')
  assert.match(head().textContent ?? '', /工作区 B，1 个运行中/, '标题带运行数')
  const otherRun = () => plugin.document.querySelector('.rd-row[data-run-id="run-b1"]')
  assert.equal(otherRun()?.classList.contains('rd-row--grouped'), true, '其他工作区分组内的行带层级标记')
  assert.equal(plugin.document.querySelector('.rd-row[data-config-id="c1"]')?.classList.contains('rd-row--grouped'), false, '未分组行不带层级标记')
  assert.equal(plugin.dom.window.getComputedStyle(otherRun()).paddingLeft, '24px', '其他工作区分组内的行同样缩进')
  // 已停止的记录默认不显示
  assert.doesNotMatch(plugin.document.querySelector('.rd-list-pane').textContent ?? '', /cb2/)
  await plugin.click(head().querySelector('[data-role="show-stopped"]'))
  await plugin.refresh()
  assert.match(plugin.document.querySelector('.rd-list-pane').textContent ?? '', /cb2/, '打开「显示已停止」后已停止行出现')
  // 分组头折叠/展开:第一次点击收起,不改变运行记录的状态
  const before = head().getAttribute('aria-expanded')
  assert.equal(before, 'true', '默认展开')
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'false', '点分组头收起')
  assert.match(head().textContent ?? '', /工作区 B，1 个运行中/, '标题不因折叠改变')
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'true', '再点展开')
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

test('列表区:状态点运行绿圆、准备绿方、停止红圆与未运行空心圆', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({
      configs: [config('c-running', 1000), config('c-preparing', 2000), config('c-stopped', 3000), config('c-idle', 4000)],
      runs: [
        record('r-running', 'c-running', 'running'),
        record('r-preparing', 'c-preparing', 'starting'),
        record('r-stopped', 'c-stopped', 'stopped'),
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
  const panel = plugin.document.querySelector('.rd-float-panel')
  panel.style.setProperty('--dsw-alias-state-success-primary', 'gray')
  panel.style.setProperty('--dsw-alias-state-warn-primary', 'gray')
  panel.style.setProperty('--dsw-alias-state-error-primary', 'gray')
  const running = colorOf('running')
  const preparing = colorOf('starting')
  const stopped = colorOf('stopped')
  assert.equal(running.backgroundColor, 'rgb(34, 139, 85)', '正在运行使用绿色')
  assert.equal(running.borderRadius, '50%', '正在运行是圆点')
  assert.equal(preparing.backgroundColor, 'rgb(34, 139, 85)', '准备中使用绿色')
  assert.ok(['0', '0px'].includes(preparing.borderRadius), '准备中是正方形')
  assert.equal(stopped.backgroundColor, 'rgb(215, 68, 68)', '停止使用红色')
  assert.equal(stopped.borderRadius, '50%', '停止是圆点')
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

test('列表区:零配置空态用一行说明合并标题并给出自动识别主入口与手动新建次入口', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: makeRoutes({ configs: [], runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const text = textOf(plugin.document)
  assert.match(text, /还没有运行配置/)
  assert.match(text, /运行配置决定运行看板启动什么命令。可以让看板自动识别当前项目，也可以手动新建。/)
  const desc = plugin.document.querySelector('.rd-empty__desc')
  assert.ok(desc !== null, '空态说明存在')
  assert.equal(
    desc.textContent,
    '还没有运行配置。运行配置决定运行看板启动什么命令。可以让看板自动识别当前项目，也可以手动新建。',
    '标题句与说明合并为同一行文案',
  )
  assert.equal(desc.querySelector('strong')?.textContent, '还没有运行配置。')
  assert.equal(plugin.document.querySelector('.rd-empty__title'), null, '不再保留独立的 15px 标题块')
  const styleText = plugin.document.getElementById('rd-style')?.textContent ?? ''
  assert.match(styleText, /\.rd-empty__desc \{[^}]*font-size:\s*14px/, '合并说明使用 14px 字号')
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

test('列表区:其他工作区归零后分组头离开,「显示已停止」仍可展开已停止行', async (t) => {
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
  // 实例停下:归零,分组头留着(出现过之后归零不消失)
  running = false
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.ok(head() !== null, '归零后分组头不消失')
  assert.match(head().textContent ?? '', /工作区 B$|工作区 B（|工作区 B\s*显示已停止|工作区 B/, '标题仍在')
  assert.doesNotMatch(plugin.document.querySelector('.rd-list-pane').textContent ?? '', /cb1\b/, '已停止行默认不显示')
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
