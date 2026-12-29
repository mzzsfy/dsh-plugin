// 行内运行钮与日志末尾的运行说明:
//   - 选中行内才出现图标运行钮(主动作+停止),未选中的行只有行尾「更多」;
//   - 行尾 [data-role="row-more"] 与右键都打开行菜单,打开菜单不改变选中;
//   - 选中行不展开，异常提示随正文滚动，
//     name/badge/vscode-diff/普通 log-path 不再显示;
//   - 原始日志入口进菜单,两段式打开与失败原因都在菜单里(raw-log-*.test.mjs 细化)。
// 内容取舍在 detail-lines.test.mjs。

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

const record = (runId, configId, state, workspace = '/work/a', patch = {}) => ({
  runId,
  configId,
  workspace,
  state,
  runSeq: 1,
  ...patch,
})

const routesOf = ({ configs = [], runs = [] }) => ({ path }) => {
  if (path === '/scan') return scanOf('/work/a', configs, [], [])
  if (path === '/runs') return { ok: true, runs }
  return { ok: true }
}

const feedbackOf = (plugin) => plugin.document.querySelector('.rd-log .rd-log-tail')
const bodyTextOf = (plugin) => plugin.document.body.textContent ?? ''

test('行内运行钮:选中一行才出现,未运行配置行是运行加停止;健康行没有反馈块;菜单三键齐全', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs: [config('c1', 1000), config('c2', 2000)], runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.document.querySelector('[data-role="detail"]'), null, '详情区标识不再存在')
  assert.equal(feedbackOf(plugin), null, '未选中没有反馈块')
  assert.equal(plugin.document.querySelectorAll('[data-run-icon]').length, 0, '未选中行上没有运行钮')

  const row = [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-config-id') === 'c2')
  await plugin.click(row)
  const icons = [...row.querySelectorAll('[data-run-icon]')]
  assert.deepEqual(icons.map((node) => node.getAttribute('data-run-icon')), ['run', 'stop'], '未运行配置行:主动作是运行')
  assert.equal(icons[0].disabled, false, '未运行配置行「运行」可用')
  assert.equal(icons[1].disabled, true, '无记录可停止,停止置灰')
  assert.ok(row.querySelector('[data-role="row-more"]') !== null, '选中行也有行尾更多')
  assert.equal(feedbackOf(plugin), null, '健康配置行没有异常反馈块')

  // 完整三键只在菜单里:重启置灰(没有记录可重启)
  await plugin.contextMenu(row)
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '右键菜单出现')
  const ids = [...menu.querySelectorAll('[data-menu-item]')].map((node) => node.getAttribute('data-menu-item'))
  assert.deepEqual(ids.slice(0, 3), ['run', 'restart', 'stop'], '菜单前三项是运行/重启/停止')
  const restart = menu.querySelector('[data-menu-item="restart"]')
  assert.equal(restart.disabled, true, '无记录可重启,菜单重启置灰')
  assert.equal(restart.title, '没有记录可重启', '置灰悬停给原因')
})

test('行尾更多:未选中的记录行只有更多一个按钮;更多与右键都开菜单且不改选中;菜单内原始日志首次点击只武装不开日志', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000)],
      runs: [record('r1', 'c1', 'running', '/work/a', { logPath: '/tmp/r1.log' })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  const buttons = [...row.querySelectorAll('button')]
  assert.equal(buttons.length, 1, '未选中的记录行只有行尾更多一个按钮')
  assert.equal(buttons[0].getAttribute('data-role'), 'row-more', '行尾触发区是更多按钮')
  assert.equal(buttons[0].getAttribute('aria-label'), '更多操作', '更多按钮有无障碍名')
  assert.deepEqual(buttons.map((node) => node.getAttribute('data-action')).filter((action) => action !== null), [], '行上没有运行按钮')
  // 点更多:菜单出现,选中不变,日志区未选中
  await plugin.click(buttons[0])
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '更多打开行菜单')
  assert.equal(row.getAttribute('aria-selected'), 'false', '点更多不改变选中')
  const logButton = menu.querySelector('[data-role="open-log-file"]')
  assert.ok(logButton !== null, '菜单里有原始日志按钮')
  assert.equal(logButton.getAttribute('title'), '打开原始日志文件:/tmp/r1.log', '悬停写明功能与保存路径')
  await plugin.click(logButton)
  const armed = plugin.document.querySelector('[data-role="open-log-file"]')
  assert.equal(armed.getAttribute('data-open-state'), 'armed', '首次点击只进入再次确认')
  assert.match(armed.textContent ?? '', /再次点击打开日志/, '首次点击变成再次点击按钮')
  assert.ok(plugin.document.querySelector('[data-role="row-menu"]') !== null, '首次点击保留菜单')
  assert.match(plugin.document.querySelector('.rd-log-pane')?.textContent ?? '', /未选中/, '点原始日志按钮不打开日志')
  assert.equal(row.getAttribute('aria-selected'), 'false', '武装也不改变选中')
  // Esc 关菜单后右键同样开菜单且不改选中
  plugin.document.body.dispatchEvent(new plugin.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await plugin.refresh()
  await plugin.contextMenu(row)
  assert.ok(plugin.document.querySelector('[data-role="row-menu"]') !== null, '右键菜单出现')
  assert.equal(row.getAttribute('aria-selected'), 'false', '右键不改变选中')
})

test('日志末尾:失败记录显示失败阶段、原因与退出码，不在列表下方展开，也不显示路径', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000)],
      runs: [record('r1', 'c1', 'failed-exit', '/work/a', {
        failureMark: 'failed-exit',
        failureStage: '退出',
        failureDetail: '异常退出',
        exitCode: 3,
        logPath: '/tmp/r1.log',
      })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  await plugin.click(row)
  assert.equal(plugin.document.querySelectorAll('.rd-row-feedback').length, 0, '列表不展开行下说明')
  const feedback = feedbackOf(plugin)
  assert.equal(feedback.getAttribute('data-for'), 'r1', '反馈块属于选中的那一行')
  assert.equal(feedback, plugin.document.querySelector('.rd-log').lastElementChild, '失败信息是日志区的最后一条')
  const failureItem = feedback.querySelector('[data-item="failure"]')
  assert.ok(failureItem !== null, '失败信息是反馈项')
  const text = failureItem.textContent ?? ''
  assert.match(text, /失败阶段：退出/, '失败阶段')
  assert.match(text, /异常退出/, '原因文本')
  assert.equal(feedback.querySelector('[data-item="exit-code"]')?.textContent, '退出码 3', '退出码单独成行')
  assert.equal(feedback.querySelector('[data-item="log-path"]'), null, '普通日志路径不进反馈块')
  assert.equal(feedback.querySelector('[data-item="name"]'), null, '显示名不进反馈块')
  assert.equal(feedback.querySelector('[data-item="badge"]'), null, '徽章不进反馈块')
  assert.equal(feedback.querySelector('[data-item="vscode-diff"]'), null, 'VS Code 差异说明不进反馈块')
  assert.doesNotMatch(feedback.textContent ?? '', /日志文件：/, '反馈块里没有日志路径一句')
  // 日志路径改由菜单里原始日志按钮的悬停交代
  await plugin.contextMenu(row)
  const logButton = plugin.document.querySelector('[data-role="open-log-file"]')
  assert.equal(logButton?.getAttribute('title'), '打开原始日志文件:/tmp/r1.log', '菜单内原始日志按钮悬停带完整路径')
})

test('行内异常反馈:孤儿记录显示配置已删除', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [],
      runs: [record('r-orphan', 'c-gone', 'exited', '/work/a', { configLabel: '旧名' })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  assert.ok(row !== null, '孤儿记录行出现')
  await plugin.click(row)
  const feedback = feedbackOf(plugin)
  const item = feedback?.querySelector('[data-item="deleted-config"]')
  assert.ok(item !== null, '配置已删除是反馈项')
  assert.match(item.textContent ?? '', /配置已删除（c-gone）/, '孤儿记录标明配置已删除与原 configId')
  assert.equal(feedback.getAttribute('data-for'), 'r-orphan', '反馈块属于孤儿行')
})

test('行内异常反馈:历史提示有值就显示;VS Code 差异说明不再显示', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000)],
      runs: [record('r1', 'c1', 'exited', '/work/a', { history: '清理未确认，实例标识 I-1' })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  await plugin.click(row)
  const feedback = feedbackOf(plugin)
  const historyItem = feedback?.querySelector('[data-item="history"]')
  assert.ok(historyItem !== null, '历史提示是反馈项')
  assert.match(historyItem.textContent ?? '', /清理未确认，实例标识 I-1/, '历史提示有值就显示')
  assert.equal(feedback.querySelector('[data-item="vscode-diff"]'), null, 'VS Code 差异说明不再显示')
  assert.doesNotMatch(feedback.textContent ?? '', /VS Code 会替换/, '反馈块里没有 VS Code 差异一句')
})

test('行内异常反馈:命令相关的对账提示出现在反馈块', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return {
          ...scanOf('/work/a', [config('c1', 1000)], [], []),
          notes: [{ type: 'type-fixed', configId: 'c1', label: 'c1' }],
          unownedTasks: [],
        }
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  await plugin.click(row)
  const feedback = feedbackOf(plugin)
  assert.match(feedback?.textContent ?? '', /任务 c1 的类型被改/, '对账提示出现在反馈块')
  assert.ok(feedback?.querySelector('[data-item="note-type-fixed"]') !== null, '对账提示带自己的 data-item')
})

test('行内异常反馈只跟选中行:换选健康行旧反馈消失,再选回失败行重新出现', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000), config('c2', 2000)],
      runs: [record('r1', 'c1', 'failed-exit', '/work/a', { failureMark: 'failed-exit', failureStage: '退出', failureDetail: '异常退出', exitCode: 3 })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rowOf = (configId) => [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-config-id') === configId)
  await plugin.click(rowOf('c1'))
  assert.equal(feedbackOf(plugin)?.getAttribute('data-for'), 'r1', '失败行选中后出现反馈块')
  await plugin.click(rowOf('c2'))
  assert.equal(feedbackOf(plugin), null, '换选健康行后旧反馈消失')
  await plugin.click(rowOf('c1'))
  assert.equal(feedbackOf(plugin)?.getAttribute('data-for'), 'r1', '再选回失败行反馈重新出现')
})

test('行内异常反馈:排队记录显示名额被谁占着(含另一个工作区的配置名)', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs') {
        return {
          ok: true,
          runs: [
            record('r-q', 'c1', 'queued', '/work/a', { queued: true, queuePosition: 1 }),
            record('r-b', 'cb', 'building', '/work/b'),
          ],
          preparing: { runId: 'r-b', configId: 'cb', workspace: '/work/b', label: '构建服务', phase: 'build', elapsedMs: 125000 },
        }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-run-id') === 'r-q')
  assert.ok(row !== undefined, '排队中的配置行出现')
  await plugin.click(row)
  const feedback = feedbackOf(plugin)
  assert.match(feedback?.textContent ?? '', /排队中，排第 1 位/, '排队位置是反馈项')
  assert.match(feedback?.textContent ?? '', /名额被「构建服务」的 build 占着（已用 2 分 5 秒）/, '名额持有者可能是另一个工作区的配置')
  assert.ok(feedback?.querySelector('[data-item="queue"]') !== null, '排队位置带 data-item')
  assert.ok(feedback?.querySelector('[data-item="slot-holder"]') !== null, '名额持有者带 data-item')
  await plugin.emitFrame({ kind: 'state', ...record('r-b', 'cb', 'failed-build', '/work/b'), preparing: null })
  assert.doesNotMatch(feedbackOf(plugin).textContent, /构建服务/, '释放名额后不能继续显示旧持有者')
  const preparing = { runId: 'r-c', configId: 'c2', workspace: '/work/a', label: '下一项', phase: 'build', elapsedMs: 0 }
  await plugin.emitFrame({ kind: 'state', ...record('r-c', 'c2', 'building'), preparing })
  assert.match(feedbackOf(plugin).textContent, /名额被「下一项」/, '不刷新即可看到下一位持有者')
  const holder = { ...preparing, runId: 'r-d', configId: 'c3', label: '新占位' }
  await plugin.emitFrame({ kind: 'state', ...record('r-d', 'c3', 'building'), preparing: holder })
  assert.match(feedbackOf(plugin).textContent, /名额被「新占位」/, '即使漏了原持有者的释放帧，也只能有一个持有者')
  await plugin.emitFrame({ kind: 'state', ...record('r-d', 'c3', 'running'), preparing: null })
  assert.doesNotMatch(feedbackOf(plugin).textContent, /名额被/, '释放新占位时旧持有者不能复现')
})

for (const origin of ['首读', '在途帧', '断线期间']) test(`首次打开等待设置期间断线交接，${origin}出现的队列与占位者一起对账`, async t => {
  const settings = Promise.withResolvers()
  let moved = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/settings') return settings.promise
      if (path === '/scan') return scanOf(WS_A.path, ['a', 'b', 'c'].map((id, i) => config(id, i + 1)), [], [])
      if (path === '/runs') {
        if (!moved && origin !== '首读') return { ok: true, runs: [] }
        const owner = moved ? 'b' : 'a'
        return { ok: true, runs: [
          record('a', 'a', moved ? 'failed-build' : 'building'),
          record('b', 'b', moved ? 'building' : 'queued', WS_A.path, { queued: !moved, queuePosition: moved ? null : 1 }),
          record('c', 'c', 'queued', WS_A.path, { queued: true, queuePosition: moved ? 1 : 2 }),
        ], preparing: { runId: owner, configId: owner, workspace: WS_A.path, label: moved ? '乙' : '甲', phase: 'build', elapsedMs: 0 } }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const global = plugin.sources.find(source => !source.url.includes('runId='))
  const reads = () => plugin.calls.filter(call => call.path === '/runs' && call.headers['x-dsh-workspace-id'] === WS_A.workspaceId)
  assert.equal(reads().length, 1)
  if (origin === '在途帧') {
    const preparing = { runId: 'a', configId: 'a', workspace: WS_A.path, label: '甲', phase: 'build', elapsedMs: 0 }
    await plugin.emitFrame({ kind: 'state', ...record('a', 'a', 'building'), preparing })
    await plugin.emitFrame({ kind: 'state', ...record('c', 'c', 'queued'), queued: true, queuePosition: 2 })
  }
  await plugin.deliverRaw(global, 'error', {})
  moved = true
  await plugin.deliverRaw(global, 'open', {})
  settings.resolve({ ok: true })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-row[data-run-id="c"]'))
  assert.match(feedbackOf(plugin).textContent, /排第 1 位.*名额被「乙」/s)
  assert.equal(reads().length, 2)
})

test('被拒原因:只显示在当前选中对象自己的反馈块;被拒对象没选中时只在列表区显示,两处同生命周期', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const rowOf = (configId) => [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-config-id') === configId)
  await plugin.click(rowOf('c1'))
  // 选中的对象自己被拒:行内反馈块与列表区都显示
  await plugin.click(rowOf('c1').querySelector('[data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.configId, 'c1')
  const feedback = feedbackOf(plugin)
  assert.match(feedback?.textContent ?? '', /run\/conflict/, '选中对象自己的被拒原因进行内反馈块')
  assert.ok(feedback?.querySelector('[data-item="rejected"]') !== null, '被拒原因是反馈项')
  assert.match(bodyTextOf(plugin), /run\/conflict/, '列表区同时显示')
  // 改选别的对象:反馈块不再显示那一条(被拒对象已不是当前选中对象)
  await plugin.click(rowOf('c2'))
  assert.equal(feedbackOf(plugin), null, '不是当前选中对象自己的被拒原因没有反馈块')
  assert.match(bodyTextOf(plugin), /run\/conflict/, '列表区那条仍在')
  // 被拒对象不是当前选中对象时:只在列表区显示(菜单运行会把被拒记录换到 c2 上)
  await plugin.click(rowOf('c1'))
  await plugin.contextMenu(rowOf('c2'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="run"]'))
  assert.equal(plugin.pageSession.rejected?.configId, 'c2', '菜单运行被拒记在被拒对象上')
  assert.equal(feedbackOf(plugin), null, '被拒对象不是当前选中对象时没有行内反馈块')
  assert.match(bodyTextOf(plugin), /run\/conflict/, '列表区那条仍在')
  // 下一次重新读取:两处一起清掉
  const reload = [...plugin.document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
  await plugin.click(reload)
  assert.equal(plugin.pageSession.rejected, null, '重新读取后被拒原因清掉')
  assert.equal(/run\/conflict/.test(bodyTextOf(plugin)), false, '列表区与反馈块都不再显示')
})

test('被拒原因在显式重新读取时清除', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs' && method === 'POST') {
        return { ok: false, code: 'store/corrupted', reason: 'settings-corrupted' }
      }
      return { ok: true, runs: [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-config-id="c1"]'))
  await plugin.click(plugin.document.querySelector('[data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.code, 'store/corrupted')
  assert.match(bodyTextOf(plugin), /运行被拒/, '被拒后先向用户显示原因')
  const reads = plugin.calls.filter(call => call.path === '/scan').length
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))
  assert.equal(plugin.calls.filter(call => call.path === '/scan').length, reads + 1, '用户显式重新读取完成')
  assert.equal(plugin.pageSession.rejected, null, '显式重新读取清掉旧原因')
  assert.doesNotMatch(bodyTextOf(plugin), /settings-corrupted/, '界面同时清掉旧拒绝')
})

test('行操作被拒后的自动刷新不清掉拒绝原因', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return { ...scanOf('/work/a', [config('c1', 1000)], [], []), settingsCorrupted: true }
      if (path === '/runs' && method === 'POST') return { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
      if (path === '/settings') return { ok: false, code: 'store/corrupted', store: 'settings', reason: 'settings-corrupted', path: '/isolated/settings.json' }
      return { ok: true, runs: [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-config-id="c1"]'))
  await plugin.click(plugin.document.querySelector('[data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.reason, '已有活动态记录', '自动刷新结束后拒绝原因仍存在')
  assert.match(bodyTextOf(plugin), /运行被拒/, '刷新完成后行内可见拒绝原文')
})

test('运行受理后的自动刷新会清除上一条拒绝原因', async (t) => {
  let reject = true
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs' && method === 'POST') return reject
        ? { ok: false, code: 'run/conflict', reason: '已有活动态记录' }
        : { ok: true, runId: 'r-started', configId: 'c1', state: 'queued', runSeq: 1, cleared: false }
      return { ok: true, runs: [] }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-config-id="c1"]'))
  await plugin.click(plugin.document.querySelector('[data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.reason, '已有活动态记录')
  reject = false
  await plugin.click(plugin.document.querySelector('[data-action="run"]'))
  assert.equal(plugin.pageSession.rejected, null, '重试受理后清除旧拒绝')
  assert.doesNotMatch(bodyTextOf(plugin), /已有活动态记录/, '界面不再显示旧拒绝')
})

test('日志末尾的失败信息不随分隔条拖动换位或丢失', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000), config('c2', 2000)],
      runs: [record('r1', 'c1', 'failed-exit', '/work/a', { failureMark: 'failed-exit', failureStage: '退出', failureDetail: '异常退出', logPath: '/tmp/r1.log' })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = [...plugin.document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-run-id') === 'r1')
  await plugin.click(row)
  const feedback = feedbackOf(plugin)
  assert.ok(feedback !== null, '选中失败行后出现反馈块')
  assert.equal(plugin.document.querySelector('.rd-log')?.contains(feedback), true, '属于可滚动日志正文')
  assert.equal(plugin.document.querySelector('.rd-list-pane')?.contains(feedback), false, '不挤占列表空间')
  const before = feedback.textContent ?? ''
  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '有分隔条')
  const splitBefore = splitter.getAttribute('aria-valuenow')
  await plugin.dragSplitter(splitter, 60)
  assert.notEqual(splitter.getAttribute('aria-valuenow'), splitBefore, '拖动确实改了分隔比例')
  const after = feedbackOf(plugin)
  assert.equal(after, feedback, '拖动后反馈块还是同一个节点')
  assert.equal(after, plugin.document.querySelector('.rd-log').lastElementChild)
  assert.equal(after.textContent, before, '拖动分隔条不改变反馈块内容')
})

test('行内异常反馈按异常清单顺序排列:失败在前、历史在后', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({
      configs: [config('c1', 1000)],
      runs: [record('r1', 'c1', 'failed-exit', '/work/a', {
        failureMark: 'failed-exit',
        failureStage: '退出',
        failureDetail: '异常退出',
        history: '清理未确认，实例标识 I-1',
      })],
    }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const row = plugin.document.querySelector('.rd-list .rd-row')
  await plugin.click(row)
  const items = [...feedbackOf(plugin).querySelectorAll('[data-item]')].map((node) => node.getAttribute('data-item'))
  assert.deepEqual(items, ['failure', 'exit-code', 'history'], '顺序就是异常清单的顺序')
})

test('选中行滚动:选中行不完整可见时列表区只滚一次让它可见;比列表区高时对齐顶部', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf({ configs: [config('c1', 1000), config('c2', 2000)], runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 几何目标就是选中行本身(.rd-row--selected):列表区高 100,第一行高 110、整体在下方
  const proto = plugin.dom.window.HTMLElement.prototype
  const original = proto.getBoundingClientRect
  let rowRect = { top: 150, bottom: 260, height: 110 }
  proto.getBoundingClientRect = function () {
    if (this.classList?.contains('rd-list-pane')) return { top: 0, bottom: 100, height: 100, left: 0, right: 0, width: 0 }
    if (this.classList?.contains('rd-row--selected')) return { ...rowRect, left: 0, right: 0, width: 0 }
    return original.call(this)
  }
  t.after(() => { proto.getBoundingClientRect = original })
  const pane = plugin.document.querySelector('.rd-list-pane')
  assert.equal(pane.scrollTop, 0)
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  // 比列表区高且整体在下方:对齐顶部,scrollTop 增加 row.top - pane.top
  assert.equal(pane.scrollTop, 150, '比列表区高的选中行对齐顶部')
  // 再次渲染(非选中变化)不重复滚动
  await plugin.refresh()
  assert.equal(pane.scrollTop, 150, '非选中变化的重渲染不再滚动')
  // 换选矮行:先把列表滚回顶部,再选中;底部超出 30,一次滚动刚好完整可见
  pane.scrollTop = 0
  rowRect = { top: 80, bottom: 130, height: 50 }
  const second = [...plugin.document.querySelectorAll('.rd-list .rd-row')][1]
  await plugin.click(second)
  assert.equal(pane.scrollTop, 30, '矮选中行滚到刚好完整可见')
  await plugin.refresh()
  assert.equal(pane.scrollTop, 30, '已完整可见的选中行不再滚动')
})
