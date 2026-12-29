// 列表区顶部四类提示的挂载行为(需求第 2 节 L31):顺序、同类 5 条收纳、按配置去重、损坏时只留一条。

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

const noteOf = (i) => ({ type: 'renamed', configId: 'c1', from: `a${i}`, to: `b${i}` })
const reloadButton = (document) => [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
const kindNodes = (document, kind) => [...document.querySelectorAll(`[data-notice-kind="${kind}"]`)]

test('四类提示:计数在核对账之前、对账在操作反馈之前', async (t) => {
  let reject = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') {
        return { ...scanOf('/work/a', [config('c1', 1000)], [], []), unownedTasks: ['用户任务'], notes: [noteOf(1)] }
      }
      if (path === '/runs' && method === 'POST' && reject === true) return { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  reject = true
  await plugin.click(plugin.document.querySelector('.rd-row--selected [data-action="run"]'))
  const kinds = [...plugin.document.querySelectorAll('[data-notice-kind]')].map((node) => node.getAttribute('data-notice-kind'))
  const at = (kind) => kinds.indexOf(kind)
  assert.ok(at('count') >= 0 && at('reconcile') >= 0 && at('feedback') >= 0, '三类都出现')
  assert.ok(at('count') < at('reconcile'), '计数在核对账之前')
  assert.ok(at('reconcile') < at('feedback'), '对账在操作反馈之前')
})

test('显式读回失败也按完成结算清除旧拒绝', async (t) => {
  let scanFails = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') {
        if (scanFails) return { ok: false, code: 'config/corrupted', reason: 'syntax-error', detail: 'JSON 语法错误', workspace: '/work/a', tasksPath: '/work/a/.vscode/tasks.json', supplementPath: '/work/a/.vscode/dsh-tasks.json' }
        return scanOf('/work/a', [config('c1', 1000)], [], [])
      }
      if (path === '/runs' && method === 'POST') return { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.click(plugin.document.querySelector('.rd-row--selected [data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.reason, '已有活动态记录')
  scanFails = true
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.equal(plugin.pageSession.state.loadFailure, 'syntax-error', '这一次的实际读取确已失败')
  const screen = () => plugin.document.body.textContent ?? ''
  assert.equal(plugin.pageSession.rejected, null, '完整的一次重新读取即便失败也清掉旧拒因')
  assert.equal(plugin.pageSession.notices.some(item => item.kind === 'reject'), false, '操作反馈同步清掉')
  assert.doesNotMatch(screen(), /已有活动态记录/, '失败读回后的界面不再显示旧拒绝')
  scanFails = false
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.equal(plugin.pageSession.state.loadFailure, null)
  assert.equal(plugin.pageSession.rejected, null)
  assert.doesNotMatch(screen(), /已有活动态记录/, '恢复之后没有旧拒绝可重现')
  assert.match(screen(), /c1/, '健康列表实际恢复')
})

test('同类提示超过 5 条:只显示前 5 条,其余收进「还有 N 条」,可展开可收起,重新读取保留展开', async (t) => {
  let notes = Array.from({ length: 6 }, (_, i) => noteOf(i + 1))
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000)], [], []), notes }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(kindNodes(plugin.document, 'reconcile').filter((node) => node.getAttribute('data-role') !== 'notice-more').length, 5, '只显示 5 条')
  const more = plugin.document.querySelector('[data-role="notice-more"][data-notice-kind="reconcile"]')
  assert.ok(more !== null, '收纳条出现')
  assert.equal(more.tagName, 'BUTTON')
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  assert.equal(more.textContent, '还有 1 条')
  await plugin.click(more)
  assert.equal(kindNodes(plugin.document, 'reconcile').filter((node) => node.getAttribute('data-role') !== 'notice-more').length, 6, '展开后全部显示')
  assert.equal(plugin.document.querySelector('[data-role="notice-more"][data-notice-kind="reconcile"]').textContent, '收起')
  // 重新读取:仍超过 5 条 → 还是展开的样子;新来的提示直接出现在展开的列表里
  notes = [...notes, noteOf(7)]
  await plugin.click(reloadButton(plugin.document))
  assert.equal(kindNodes(plugin.document, 'reconcile').filter((node) => node.getAttribute('data-role') !== 'notice-more').length, 7, '重新读取保留展开,只按当前内容增删')
  await plugin.click(plugin.document.querySelector('[data-role="notice-more"][data-notice-kind="reconcile"]'))
  assert.equal(kindNodes(plugin.document, 'reconcile').filter((node) => node.getAttribute('data-role') !== 'notice-more').length, 5, '收起回到 5 条')
})

test('被拒原因型按配置去重:同一条配置连续被拒两次只显示最近一次,措辞带「运行被拒」', async (t) => {
  let reason = 'run/conflict'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: false, code: reason, reason: '详情' }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.click(plugin.document.querySelector('.rd-row--selected [data-action="run"]'))
  reason = 'target/unavailable'
  await plugin.click(plugin.document.querySelector('.rd-row--selected [data-action="run"]'))
  const feedback = kindNodes(plugin.document, 'feedback')
  assert.equal(feedback.length, 1, '同一配置只留最近一次')
  assert.match(feedback[0].textContent ?? '', /运行被拒/)
  assert.match(feedback[0].textContent ?? '', /target\/unavailable/)
})

test('全局运行记录损坏时列表区只显示标题、路径和可执行的复制操作', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000)], [], []), unownedTasks: ['用户任务'], notes: [noteOf(1)] }
      if (path === '/runs') return { ok: false, code: 'store/corrupted', store: 'runs', path: '/data/runs.json' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const notices = [...plugin.document.querySelectorAll('[data-notice-kind]')]
  assert.equal(notices.length, 0, '顶部提示区一条都不显示')
  const block = plugin.document.querySelector('[data-role="store-corrupted"]')
  assert.ok(block !== null, '列表区有那条错误块')
  assert.match(block.textContent, /运行记录文件损坏/, '错误标题')
  const path = plugin.document.querySelector('[data-role="store-path"]')
  assert.equal(path?.textContent, '/data/runs.json', '路径')
  const openDir = block.querySelector('[data-role="store-open-dir"]')
  assert.equal(openDir, null, '浏览器的打开网址能力不能用于打开宿主目录')
  const copyPath = block.querySelector('[data-role="store-copy-path"]')
  assert.equal(copyPath?.textContent, '复制路径')
  assert.equal(plugin.document.querySelectorAll('.rd-row').length, 0, '没有任何配置行')
  assert.equal(plugin.document.querySelectorAll('[data-role="other-header"]').length, 0, '没有其他工作区分组')
})

test('全局运行记录损坏且工作区零配置:「手动新建」入口留着但置灰,悬停新文案,空态标题不显示', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [], [], [])
      if (path === '/runs') return { ok: false, code: 'store/corrupted', store: 'runs', path: '/data/runs.json' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const empty = plugin.document.querySelector('[data-role="empty-new"]')
  assert.ok(empty !== null, '零配置时新建入口留着')
  assert.equal(empty.disabled, true, '置灰(点不动)')
  assert.equal(empty.title, '运行记录文件损坏，修复后重新加载再新建', '悬停新文案')
  assert.equal(plugin.document.body.textContent.includes('还没有运行配置'), false, '空态标题不显示')
  assert.equal(plugin.document.querySelectorAll('[data-role="store-corrupted"]').length, 1, '列表区只有那条错误块')
  assert.equal(plugin.document.querySelector('[data-role="new-config"]'), null, '顶部不显示新建配置入口')
  assert.equal(plugin.document.querySelector('[data-role="open-configs"]'), null, '零配置时只保留空态新建，不再显示顶部配置入口')
})

test('`.vscode` 不可写:分组头折叠要写配置文件,点击不发 /groups 请求也不改折叠状态', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return { ...scanOf('/work/a', [config('c1', 1000, { group: '组一' })], [{ name: '组一', collapsed: false, createdSeq: 1, lastOrder: null }], []), writable: false }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = plugin.document.querySelector('.rd-list .rd-group')
  assert.ok(head !== null, '分组头在')
  const before = plugin.calls.filter((call) => call.path === '/groups').length
  await plugin.click(head)
  const after = plugin.calls.filter((call) => call.path === '/groups').length
  assert.equal(after, before, '点击分组头不产生 /groups 调用')
  assert.equal(plugin.pageSession.state.groups.find((group) => group.name === '组一')?.collapsed, false, '折叠状态不变')
})

test('`.vscode` 不可写:/scan 的 writable:false 显示顶部提示,运行可用而写配置的操作置灰', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000)], [], []), writable: false }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const notices = [...plugin.document.querySelectorAll('[data-notice-kind="anomaly"]')]
  assert.equal(notices.length, 1)
  assert.equal(notices[0].textContent, '.vscode 目录不可写，修复后重新加载工作区')
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  const hide = plugin.document.querySelector('[data-menu-item="hide"]')
  assert.equal(hide.disabled, true, '隐藏要写配置文件,置灰')
  assert.equal(hide.title, '.vscode 目录不可写')
  const run = plugin.document.querySelector('[data-menu-item="run"]')
  assert.equal(run.disabled, false, '运行不写配置文件,照常可用')
  assert.equal(plugin.document.querySelector('[data-menu-item="editConfig"]').disabled, false, '只读时仍可打开配置')
  const edit = plugin.document.querySelector('[data-role="open-configs"]')
  assert.equal(edit.disabled, false, '编辑器入口可用')
})
