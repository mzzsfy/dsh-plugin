// ACC-WS-38 目标不可访问态剩余子条件(需求 L74/L76/L77):
//   1. 首次展开即不可访问同样显示,列表区只有提示,不带读取失败的三动作;
//   2. 不可访问时配置行的运行/重启置灰(悬停「工作区目录不可访问」),点击不产生调用、没有反馈;
//   3. 孤儿记录的运行与重启同样置灰,点击同样不产生调用、没有反馈。
//
// 实跑发现的状态缺口(2026-12-16):/scan 不可访问返回
//   { ok:false, code:'workspace/unavailable', reason:'directory-unreadable' } (routes.mjs:265-269)
// readScanResponse 解包后 reason='directory-unreadable' (readout.js:103),
// anomalyOf 只在 loadFailure 前缀为 'workspace/' 时把它归到工作区级 (menu.js:37-39),
// 于是 targetUnreachable=true 时 anomaly 仍落到 CONFIG_CORRUPTED:
//   提示档位变成 config-corrupted 且带三个恢复动作,配置行与孤儿行被 blocksRow 隐藏,
//   悬停文案变成「配置文件损坏」,新建入口仍是「配置文件损坏」。
// 下面用例按需求 L74/L76/L77 断言正确行为;在修复 workspace 级 loadFailure 判定之前,
// 它们在本仓库现状下会失败(失败即证据),修复后应转绿。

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

// 服务端对不可访问的 /scan 响应(routes.mjs:265-269)
const UNREACHABLE_SCAN = { ok: false, code: 'workspace/unavailable', reason: 'directory-unreadable' }
const UNAVAILABLE_TITLE = '工作区目录不可访问'
const UNAVAILABLE_HINT = '目录恢复可访问后，执行重新加载工作区即可恢复'

const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({
  runId,
  configId,
  workspace,
  state,
  runSeq: 1,
  ...patch,
})

const reloadButton = (document) =>
  document.querySelector('[data-role="reload"]')
  ?? [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))

// 失败原因:loadFailure 取的是 /scan 响应包里的 reason 字段(解包后是 'directory-unreadable'),
// 而 anomalyOf 把「带 workspace/ 前缀」的 loadFailure 才归到工作区级两档(menu.js:37-39)。
// 服务端 /scan 不可访问响应是 { ok:false, code:'workspace/unavailable', reason:'directory-unreadable' }(routes.mjs:265-269),
// 客户端 readScanResponse 解包后 reason=directory-unreadable 覆盖了 code,导致 anomalyOf 落到文件级损坏分支。
// 建议修复:readScanResponse 在 code==='workspace/unavailable' 时把 reason 规整为 'workspace/unavailable',
// 或 anomalyOf 在 targetUnreachable===true 时不再把 loadFailure 当文件级损坏。

// 反馈类观察值:data-notice-kind 提示(含异常态一句)、行内反馈块、被拒原因与操作反馈
const noticeSnapshot = (plugin) => ({
  kinds: [...plugin.document.querySelectorAll('[data-notice-kind]')].map((node) => `${node.getAttribute('data-notice-kind')}:${node.getAttribute('data-role') ?? ''}:${node.textContent ?? ''}`),
  feedback: [...plugin.document.querySelectorAll('[data-notice-kind="feedback"]')].map((node) => node.textContent ?? ''),
  rejected: plugin.pageSession.rejected,
  notices: plugin.pageSession.notices,
  feedbackBlock: plugin.document.querySelector('.rd-log .rd-log-tail')?.textContent ?? null,
})

// 非 GET 的请求(会改状态的调用)计数
const mutatingCalls = (plugin) => plugin.calls.filter((call) => call.method !== 'GET')
const countMutating = (plugin) => mutatingCalls(plugin).length

// 选中行并返回点击后的那一行:运行/重启的图标钮挂在选中行内
const openSelectedRow = async (plugin, row) => {
  await plugin.click(row)
  const selected = plugin.document.querySelector('.rd-row--selected')
  assert.ok(selected !== null, '选中后行出现')
  return selected
}
const detailButton = (row, id) => {
  const button = row.querySelector(`[data-action="${id}"]`)
  assert.ok(button !== null, `选中行内有 ${id} 按钮`)
  return button
}
const assertDisabledWithTitle = (button, label) => {
  assert.equal(button.disabled, true, `${label} 按钮置灰(disabled)`)
  // 悬停文案画在按钮本体上:禁用按钮的原生提示也能弹(IDEA 的做法)
  assert.equal(button.getAttribute('title'), UNAVAILABLE_TITLE, `${label} 悬停文案`)
}

test('目标不可访问:首次展开即不可访问同样显示提示与指引,不带读取失败三动作,列表区没有配置行', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return UNREACHABLE_SCAN
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, 0, '收起时不读工作区')
  // 首次展开就碰到不可访问
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(plugin.calls.some((call) => call.path === '/scan'), '展开后首次读取发 /scan')
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  assert.equal(plugin.pageSession.state.loaded, null, '从未加载过工作区')

  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '列表区出现不可访问提示')
  assert.equal(block.getAttribute('data-kind'), 'target-unreachable', '提示档位是目标不可访问')
  // 标题在顶部异常态提示那一条里(与文件级损坏的「读取工作区失败」同一位置),指引在 read-failure 块里
  const anomalyOfFirst = [...plugin.document.querySelectorAll('[data-notice-kind="anomaly"]')]
  assert.equal(anomalyOfFirst.length, 1, '顶部异常态提示一条')
  assert.equal(anomalyOfFirst[0].textContent, UNAVAILABLE_TITLE, '提示标题')
  const hint = plugin.document.querySelector('[data-role="read-failure-hint"]')
  assert.equal(hint?.textContent, UNAVAILABLE_HINT, '提示带重载恢复指引一句')
  assert.equal(plugin.document.querySelectorAll('[data-role="read-failure-action"]').length, 0, '不带三个恢复动作')

  assert.equal(plugin.document.querySelectorAll('.rd-list .rd-row').length, 0, '没有已加载工作区的行')
  assert.equal(plugin.document.querySelectorAll('[data-role="other-header"]').length, 0, '没有其他工作区分组')
  // 宿主会话切到同一会话的快照:提示保持(不自动切换,也不清除不可访问态)
  await plugin.setSessions(sessionsState(SESSION_A))
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]')?.getAttribute('data-kind'), 'target-unreachable', '宿主会话快照不变时提示保持')
})

test('目标不可访问:配置行运行/重启置灰,悬停「工作区目录不可访问」,点击不产生调用也没有反馈', async (t) => {
  let target = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return target === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : UNREACHABLE_SCAN
      if (path === '/runs' && method === 'GET') {
        return { ok: true, runs: [record('r1', 'c1', 'running', '/work/a', { logPath: '/tmp/r1.log' })] }
      }
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'r-new' }
      if (path === '/runs/r1/restart' && method === 'POST') return { ok: true, runId: 'r-restarted' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(plugin.document.body.textContent ?? '', /c1/, '先成功载入配置 c1 与运行中记录 r1')
  assert.equal(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]')?.getAttribute('data-state'), 'running', '配置 c1 有运行中记录')

  // 目录变得不可访问:重新加载工作区
  target = 'gone'
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '重新加载后进入目标不可访问态')
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/a', '已加载工作区保留')
  assert.ok(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]') !== null, '配置行保留')

  const row = await openSelectedRow(plugin, plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]'))
  // 运行中的记录主动作是重启:置灰并带悬停文案;停止是记录级操作,仍可用;运行不在行内
  const restartButton = detailButton(row, 'restart')
  assertDisabledWithTitle(restartButton, 'restart')
  assert.equal(row.querySelector('[data-action="stop"]')?.disabled, false, '停止属记录级操作不置灰')
  assert.equal(row.querySelector('[data-action="run"]'), null, '运行钮不在行内,三键在菜单里')

  // 不可访问之前记下的请求数:点击置灰按钮不产生新请求
  const beforeMutating = countMutating(plugin)
  const beforeCalls = plugin.calls.length
  const beforeSnapshot = noticeSnapshot(plugin)
  await plugin.click(restartButton)
  assert.equal(countMutating(plugin), beforeMutating, '点击置灰的运行/重启不产生 POST/PATCH/DELETE 调用')
  assert.equal(plugin.calls.length, beforeCalls, '不产生任何新请求(含 GET)')
  assert.deepEqual(mutatingCalls(plugin).filter((call) => call.path === '/runs' || call.path.includes('/restart')), [], '没有 /runs 或 /restart 调用')
  assert.deepEqual(noticeSnapshot(plugin), beforeSnapshot, '点击后没有新提示、行内反馈块不变')
  assert.equal(plugin.pageSession.state.loaded?.path, '/work/a', '点击不改变已加载工作区')

  // 右键菜单:同一条记录行的运行/重启同样置灰并带悬停文案
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '右键菜单出现')
  for (const id of ['run', 'restart']) {
    const item = menu.querySelector(`[data-menu-item="${id}"]`)
    assert.ok(item !== null, `菜单有 ${id}`)
    assert.equal(item.disabled, true, `菜单 ${id} 置灰`)
    assert.equal(item.title, UNAVAILABLE_TITLE, `菜单 ${id} 悬停文案`)
  }
  const beforeMenuSnapshot = noticeSnapshot(plugin)
  await plugin.click(menu.querySelector('[data-menu-item="run"]'))
  await plugin.click(menu.querySelector('[data-menu-item="restart"]'))
  assert.equal(countMutating(plugin), beforeMutating, '点菜单里置灰的运行/重启同样不产生调用')
  assert.deepEqual(noticeSnapshot(plugin), beforeMenuSnapshot, '点菜单里置灰项没有反馈')

  // 顶部只保留「运行配置」入口,不再提供紧邻的 ＋ 新建入口;入口置灰并悬停同一句
  assert.equal(plugin.document.querySelector('[data-role="new-config"]'), null, '顶部不显示新建配置入口')
  assert.equal(plugin.document.querySelectorAll('.rd-float-actions [data-role="open-configs"]').length, 1, '顶部保留唯一的运行配置入口')
  const openConfigs = plugin.document.querySelector('[data-role="open-configs"]')
  assert.equal(openConfigs?.disabled, true, '目标不可访问时运行配置入口置灰')
  assert.equal(openConfigs?.getAttribute('title'), UNAVAILABLE_TITLE, '运行配置入口悬停文案')
  const beforeConfigs = countMutating(plugin)
  await plugin.click(openConfigs)
  assert.equal(countMutating(plugin), beforeConfigs, '点置灰的运行配置入口不发调用')
})

test('目标不可访问:孤儿记录的运行与重启同样置灰,悬停「工作区目录不可访问」,点击不产生调用也没有反馈', async (t) => {
  let target = 'ok'
  const orphan = record('r-orphan', 'c-gone', 'running', '/work/a', { logPath: '/tmp/orphan.log', configLabel: '旧名' })
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return target === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : UNREACHABLE_SCAN
      if (path === '/runs' && method === 'GET') return { ok: true, runs: [orphan] }
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'r-new' }
      if (path === '/runs/r-orphan/restart' && method === 'POST') return { ok: true, runId: 'r-restarted' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const orphanRow = plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-orphan"]')
  assert.ok(orphanRow !== null, '孤儿记录行出现')
  assert.equal(orphanRow.getAttribute('data-kind'), 'orphan', '行类型是孤儿')
  assert.equal(orphanRow.getAttribute('data-config-id'), null, '孤儿行没有现存配置')

  target = 'gone'
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  assert.ok(plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-orphan"]') !== null, '孤儿行在不可访问态仍显示')

  const orphanSelected = await openSelectedRow(plugin, plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-orphan"]'))
  assert.equal(orphanSelected.getAttribute('data-kind'), 'orphan', '选中样式落在孤儿行')
  const feedbackOfOrphan = () => plugin.document.querySelector('.rd-log .rd-log-tail[data-for="r-orphan"]')
  assert.match(feedbackOfOrphan()?.textContent ?? '', /配置已删除（c-gone）/, '日志末尾标明配置已删除')
  // 运行中的孤儿记录主动作是重启:置灰并带悬停文案;停止仍可用;运行不在行内
  const restartButton = detailButton(orphanSelected, 'restart')
  assertDisabledWithTitle(restartButton, '孤儿行 restart')
  assert.equal(orphanSelected.querySelector('[data-action="run"]'), null, '孤儿行运行钮不在行内,三键在菜单里')
  assert.equal(orphanSelected.querySelector('[data-action="stop"]')?.disabled, false, '孤儿行停止属记录级操作仍可用')

  const beforeMutating = countMutating(plugin)
  const beforeCalls = plugin.calls.length
  const beforeSnapshot = noticeSnapshot(plugin)
  await plugin.click(restartButton)
  assert.equal(countMutating(plugin), beforeMutating, '点孤儿行置灰的重启不产生调用')
  assert.equal(plugin.calls.length, beforeCalls, '不产生任何新请求')
  assert.deepEqual(noticeSnapshot(plugin), beforeSnapshot, '点孤儿行置灰按钮没有新提示(不进「本次操作已撤销」,也不进行内反馈块)')
  assert.doesNotMatch(feedbackOfOrphan()?.textContent ?? '', /config\/not-found/, '不返回配置不存在')

  // 右键菜单:孤儿行的运行/重启同样置灰并带悬停文案
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row[data-run-id="r-orphan"]'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '孤儿行右键菜单出现')
  for (const id of ['run', 'restart']) {
    const item = menu.querySelector(`[data-menu-item="${id}"]`)
    assert.ok(item !== null, `孤儿行菜单有 ${id}`)
    assert.equal(item.disabled, true, `孤儿行菜单 ${id} 置灰`)
    assert.equal(item.title, UNAVAILABLE_TITLE, `孤儿行菜单 ${id} 悬停文案`)
  }
  const beforeMenuSnapshot = noticeSnapshot(plugin)
  await plugin.click(menu.querySelector('[data-menu-item="run"]'))
  await plugin.click(menu.querySelector('[data-menu-item="restart"]'))
  assert.equal(countMutating(plugin), beforeMutating, '点孤儿行菜单置灰项不产生调用')
  assert.deepEqual(noticeSnapshot(plugin), beforeMenuSnapshot, '点孤儿行菜单置灰项没有反馈')
})

test('目标不可访问:配置行是已停止记录时运行仍置灰;配置无记录时运行也置灰', async (t) => {
  let target = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return target === 'ok' ? scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], []) : UNREACHABLE_SCAN
      if (path === '/runs' && method === 'GET') return { ok: true, runs: [record('r1', 'c1', 'exited', '/work/a', { logPath: '/tmp/r1.log' })] }
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'r-new' }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  target = 'gone'
  await plugin.click(reloadButton(plugin.document))
  assert.equal(plugin.pageSession.state.targetUnreachable, true, '进入目标不可访问态')
  // 目标不可访问态不改变行显示规则(L74):已加载的两条配置行原样保留
  assert.ok(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]') !== null, '配置 c1 行保留')
  assert.ok(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c2"]') !== null, '配置 c2 行保留')

  // 已停止记录:主动作是运行,置灰并带悬停文案;重启不在行内,菜单里仍置灰
  let row = await openSelectedRow(plugin, plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]'))
  assertDisabledWithTitle(detailButton(row, 'run'), '已停止记录 run')
  assert.equal(row.querySelector('[data-action="restart"]'), null, '重启钮不在行内')
  assert.equal(row.querySelector('[data-action="clear"]'), null, '清理不在行内运行钮')
  // 清理是记录级操作:右键菜单里仍可用
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row[data-config-id="c1"]'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  const clear = menu.querySelector('[data-menu-item="clear"]')
  assert.equal(clear?.disabled, false, '目标不可访问态下清理仍可点(记录级操作)')
  assert.equal(menu.querySelector('[data-menu-item="restart"]')?.disabled, true, '菜单里的重启置灰')
  // 关闭右键菜单
  plugin.dom.window.document.dispatchEvent(new plugin.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-role="row-menu"]'), null, '菜单已关闭')

  // 无记录配置行:主动作是运行,置灰;点击不产生调用
  const beforeMutating = countMutating(plugin)
  row = await openSelectedRow(plugin, plugin.document.querySelector('.rd-list .rd-row[data-config-id="c2"]'))
  assert.equal(row.getAttribute('data-config-id'), 'c2', '无记录配置行按 configId 选中')
  assertDisabledWithTitle(detailButton(row, 'run'), '无记录配置行 run')
  await plugin.click(detailButton(row, 'run'))
  assert.equal(countMutating(plugin), beforeMutating, '点无记录配置行置灰的运行不产生调用')
})
