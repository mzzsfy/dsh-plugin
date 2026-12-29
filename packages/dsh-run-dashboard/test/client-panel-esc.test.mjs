// 面板键盘与编辑器生命周期挂载用例:
//   ACC-ENTRY-17 / ACC-WS-87:Esc 作用于最上层(菜单、搜索条、面板)
//   ACC-EDIT-01:编辑器遮罩期间重新加载被拒
//   ACC-EDIT-02:编辑器打开期间宿主切会话不改变保存目标
//   ACC-EDIT-03:以任何方式关闭编辑器后面板重读配置且不重置日志视图
//   ACC-EDIT-06:取消不写盘
//   有未保存改动时，关闭、Esc 和底栏取消都先确认
// 用真实 DOM + 真实 React + 假宿主服务,跑的是构建产物(lib/client.js)。
// 本文件每个用例都挂一次 296KB 产物 + jsdom + React;一起跑时 V8 堆会顶到 4GB 后被
// 测试超时触发大量未收尾的 act 任务(表现为 Array buffer allocation failed)。
// 每个用例结束强制释放已挂 DOM 并清掉模块缓存,避免进程级堆增长。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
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

// 每个用例结束清掉残留的窗口级订阅与 DOM,防止下一个用例在旧堆上再挂一份
test.afterEach(() => {
  try {
    for (const key of Object.keys(globalThis)) {
      if (key.startsWith('__rd_')) delete globalThis[key]
    }
    const doc = globalThis.document
    if (doc && doc.body) doc.body.innerHTML = ''
  } catch {
    // 清理失败不影响断言
  }
})

// 一条通过清空点、有内容的日志页;/log 请求按 runId 给不同内容
const logPage = (text) => ({
  ok: true,
  runSeq: 1,
  lines: [{ line: 1, text: `${text}\n`, byteStart: 0 }],
  lineCount: 1,
  nextLine: null,
  atStart: true,
  atEnd: true,
})

// 编辑器打开所需的完整 /editor 响应:base 是两台文件快照,供保存载荷带出去
const editorPayload = (configs, over = {}) => ({
  ok: true,
  workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' },
  base: { ledger: { configs }, tasks: [] },
  revision: 3,
  configs,
  groups: [],
  targets: [],
  sdks: [],
  writable: true,
  ...over,
})

const routesOf = ({ configs = [], runs = [], logText = 'LOG', saveAnswer = null } = {}) => ({ path, method, body, headers }) => {
  if (path === '/scan') return scanOf('/work/a', configs, [], [])
  if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new-1', configId: 'c1' }
  if (path === '/runs') return { ok: true, runs }
  if (path === '/editor') return editorPayload(configs)
  if (path === '/editor/save') {
    if (saveAnswer !== null) return saveAnswer({ body, headers })
    return { ok: true, configId: 'c1', revision: 4, base: { ledger: { configs }, tasks: [] }, config: configs[0] }
  }
  if (path.endsWith('/log')) {
    const runId = decodeURIComponent(path.split('/runs/')[1].split('/log')[0])
    const item = runs.find((run) => run.runId === runId)
    return logPage(item?.label ?? logText)
  }
  return { ok: true }
}

const escape = (plugin, target = plugin.document.body) => plugin.keyDown(target, 'Escape')

test('Esc 层级:面板展开时 Esc 收起,菜单与搜索条开着时 Esc 只关最上层', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000, { label: '服务一' })],
      runs: [record('run-1', 'c1', 'running', '/work/a', { label: '日志一', cleared: true })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel !== null, '面板已展开')
  // 选中记录并打开搜索条
  await plugin.click([...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'run-1'))
  await plugin.logMenuAction('searchLog')
  const searchInput = plugin.document.querySelector('[data-find="input"]')
  assert.ok(searchInput !== null, '搜索条开着')

  // 搜索条开着:Esc 只关搜索条,面板保持展开
  const barEvent = await escape(plugin, searchInput)
  assert.equal(barEvent.defaultPrevented, true, '搜索条把 Esc 标成已处理(不让面板收到)')
  if (process.env.ESC_DEBUG === '1') console.log('DBG esc1')
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-find="input"]'), null, '搜索条被 Esc 关掉')
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '面板仍展开')

  // 打开行菜单后再按 Esc:只关菜单
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  assert.ok(plugin.document.querySelector('[data-role="row-menu"]') !== null, '菜单开着')
  if (process.env.ESC_DEBUG === '1') console.log('DBG esc2')
  await escape(plugin)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="row-menu"]'), null, '菜单被 Esc 关掉')
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '面板仍展开')

  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="moveToNewGroup"]'))
  assert.ok(plugin.document.querySelector('[data-role="confirm"]'))
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  assert.equal(plugin.document.querySelector('[data-role="confirm"]'), null, '只取消新建分组')
  assert.ok(plugin.document.querySelector('.rd-float-panel'))
  assert.equal(plugin.calls.some(call => call.method === 'DELETE'), false)

  // 没有浮层时 Esc 收起面板
  await escape(plugin)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '面板被 Esc 收起')
  assert.ok(plugin.document.querySelector('.rd-ball') !== null, '回到悬浮球')
})

test('ACC-EDIT-01:编辑器遮罩期间重新加载被拒,遮罩关掉后同一按钮恢复可用', async (t) => {
  const configs = [config('c1', 1000, { label: '服务一', command: 'node', args: ['a.js'] })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor-overlay') !== null, '遮罩已挂')

  // 遮罩盖在面板上:全页 fixed,inset 0,层级高于面板
  const overlay = plugin.document.querySelector('.rd-editor-overlay')
  const style = plugin.dom.window.getComputedStyle(overlay)
  assert.equal(style.position, 'fixed', '遮罩 fixed 定位')
  assert.equal(style.inset, '0', '遮罩覆盖整页')
  const zIndex = Number(style.zIndex)
  const panelStyle = plugin.dom.window.getComputedStyle(plugin.document.querySelector('.rd-float-panel'))
  assert.ok(Number.isFinite(zIndex) && zIndex >= 1000, `遮罩 z-index 高于面板(实际 ${style.zIndex})`)
  assert.ok(zIndex > (Number(panelStyle.zIndex) || 0), '遮罩压在面板之上')

  // 遮罩期间点面板上的「重新加载工作区」:不发起 /scan 读取
  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  const reloadButton = plugin.document.querySelector('[data-role="reload"]')
  assert.ok(reloadButton !== null, '面板上的重新加载按钮在 DOM 里')
  await plugin.click(reloadButton)
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, scansBefore, '遮罩期间重新加载不发 /scan')

  // 关掉编辑器(取消)后,同一按钮重新可用并发起读取
  await plugin.click(buttonByText(plugin.document, '取消'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '取消后遮罩关闭')
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.ok(plugin.calls.filter((call) => call.path === '/scan').length > scansBefore, '遮罩关闭后重新加载照常发 /scan')
})

test('ACC-EDIT-02:编辑器打开期间宿主切会话不改变保存目标', async (t) => {
  const configs = [config('c1', 1000, { label: '服务一', command: 'node', args: ['a.js'] })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '编辑器打开')
  const openCall = plugin.calls.find((call) => call.path === '/editor')
  assert.equal(openCall.headers['x-dsh-workspace-id'], WS_A.workspaceId, '打开读的是工作区 A')

  // 宿主切会话到 B(快照变化),面板提示但编辑器遮罩仍在
  const before = plugin.calls.length
  await plugin.setSessions(sessionsState('d90b7a18-5e2c-4c39-8b7f-3a6d1e4c9f53'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor-overlay') !== null, '遮罩仍在')

  // 在编辑器里填名称后保存
  const labelInput = plugin.document.querySelector('[data-field="label"]')
  await plugin.typeInto(labelInput, '切会话后的配置')
  await plugin.click(buttonByText(plugin.document, '保存'))
  const saveCall = plugin.calls.slice(before).find((call) => call.path === '/editor/save')
  assert.ok(saveCall !== undefined, '保存请求发出')
  assert.equal(saveCall.headers['x-dsh-workspace-id'], WS_A.workspaceId, '保存仍投给编辑器绑定的工作区 A')
  const saveBody = JSON.parse(String(saveCall.body))
  assert.equal(saveBody.configuration.label, '切会话后的配置', '保存载荷带的是草稿内容')
  assert.equal(saveBody.mode, 'create', '空态新建走 create')
})

test('ACC-EDIT-03:以任何方式关闭编辑器后面板重读配置,日志视图内容不重置', async (t) => {
  const configs = [config('c1', 1000, { label: '服务一' }), config('c2', 2000, { label: '服务二' })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs,
      runs: [record('run-1', 'c1', 'running', '/work/a', { label: '日志一', cleared: true, logPath: '/tmp/run-1.log' })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click([...plugin.document.querySelectorAll('.rd-row')].find((node) => node.getAttribute('data-run-id') === 'run-1'))
  await plugin.refresh()
  const logBefore = logTextOf(plugin.document)
  assert.match(logBefore, /日志一/, '日志区先显示这条记录的日志')
  const logCallsBefore = plugin.calls.filter((call) => call.path.endsWith('/log')).length

  // 方式一:顶部运行配置打开编辑器,再点「取消」关闭
  const editItem = plugin.document.querySelector('[data-role="open-configs"]')
  assert.ok(editItem !== undefined && editItem.disabled === false, '编辑配置入口可点')
  editItem.focus()
  await plugin.click(editItem)
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '编辑器打开')

  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(buttonByText(plugin.document, '取消'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '取消后编辑器关闭')
  await plugin.refresh()
  assert.ok(plugin.document.activeElement === editItem, '关闭后焦点回到运行配置')
  assert.ok(plugin.calls.filter((call) => call.path === '/scan').length > scansBefore, '关闭后重读配置(/scan)')
  assert.equal(logTextOf(plugin.document), logBefore, '日志视图内容未变')
  assert.equal(plugin.calls.filter((call) => call.path.endsWith('/log')).length, logCallsBefore, '关闭编辑器不重读日志')

  // 方式二:点遮罩外的「关闭」按钮(标题栏 ×)
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '再次打开')
  const scansBefore2 = plugin.calls.filter((call) => call.path === '/scan').length
  const closeButton = plugin.document.querySelector('.rd-editor-close') ?? buttonByText(plugin.document, '×')
  assert.ok(closeButton !== null, '编辑器有关闭按钮')
  await plugin.click(closeButton)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '关闭按钮关掉编辑器')
  await plugin.refresh()
  assert.ok(plugin.calls.filter((call) => call.path === '/scan').length > scansBefore2, '关闭按钮后也重读配置')
  assert.equal(logTextOf(plugin.document), logBefore, '日志视图仍不重置')
})

test('ACC-EDIT-06:取消不写盘,不发任何保存请求', async (t) => {
  const configs = [config('c1', 1000, { label: '服务一', command: 'node', args: ['a.js'] })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  await plugin.typeInto(plugin.document.querySelector('[data-field="label"]'), '被取消的配置')
  const writesBefore = plugin.calls.length
  await plugin.click(buttonByText(plugin.document, '取消'))
  assert.equal(plugin.document.querySelector('[data-field="label"]').value, '被取消的配置')
  await plugin.click(plugin.document.querySelector('[data-action="confirm-close"]'))
  await plugin.refresh()
  const writes = plugin.calls.slice(writesBefore).filter((call) => ['/editor/save', '/editor/duplicate', '/tasks/rebuild', '/configs/meta', '/configs/order', '/configs/group', '/groups'].includes(call.path))
  assert.deepEqual(writes, [], '取消不发任何写请求')
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '取消后编辑器关闭')
})

test('无未保存改动时关闭按钮与 Esc 直接关;有未保存改动时先弹「放弃未保存的改动？」确认,取消不闭合', async (t) => {
  const configs = [config('c1', 1000, { label: '服务一', command: 'node', args: ['a.js'] })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor') !== null, '编辑器打开')

  // 无改动:关闭按钮与 Esc 都直接关
  await plugin.click(plugin.document.querySelector('.rd-editor-close'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '无改动关闭按钮直接关')
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  await escape(plugin)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '无改动 Esc 直接关')

  // 有改动:关闭按钮先弹确认,点「取消」后编辑器还在
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  await plugin.refresh()
  await plugin.typeInto(plugin.document.querySelector('[data-field="label"]'), '有改动的配置')
  await plugin.click(plugin.document.querySelector('.rd-editor-close'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay') !== null, true, '有改动关闭按钮不直接关')
  assert.match(textOf(plugin.document), /放弃未保存的改动？/, '弹出确认文案')
  await plugin.click(plugin.document.querySelector('[data-action="cancel-close"]'))
  await plugin.refresh()
  assert.ok(plugin.document.querySelector('.rd-editor-overlay') !== null, '确认取消后编辑器仍在')
  assert.equal(plugin.document.querySelector('[data-banner-confirm="close"]'), null, '确认条收起')

  // 有改动:Esc 同样先弹确认,点「放弃」才关
  await escape(plugin)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay') !== null, true, '有改动 Esc 不直接关')
  assert.match(textOf(plugin.document), /放弃未保存的改动？/, 'Esc 也弹确认文案')
  await plugin.click(plugin.document.querySelector('[data-action="confirm-close"]'))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '确认放弃后编辑器关闭')
})
