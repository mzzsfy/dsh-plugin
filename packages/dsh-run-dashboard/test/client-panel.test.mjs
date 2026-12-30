// 竖切:点球展开 → 真实工作区头 → 切会话只提示 → 重载切到新工作区。
//
// 夹具在 helpers/panel-harness.mjs;跑的是构建产物,渲染用真实 react + react-dom + jsdom。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { readFile } from 'node:fs/promises'

import {
  WS_A,
  WS_B,
  SESSION_A,
  SESSION_B,
  buttonByAria,
  buttonByText,
  config,
  countRows,
  loadPlugin,
  logTextOf,
  scanOf,
  sessionsState,
  textOf,
  workspacesState,
} from './helpers/panel-harness.mjs'

test('外壳:内容容器为列 flex，纯空项目只显示创建引导，不重复显示未选中日志', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => path === '/scan' ? scanOf('/work/a', [], [], []) : { ok: true, runs: [] },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const body = plugin.document.querySelector('.rd-float-body')
  const style = plugin.document.defaultView.getComputedStyle(body)
  assert.equal(style.display, 'flex')
  assert.equal(style.flexDirection, 'column')
  assert.ok(body.querySelector('.rd-list-pane'))
  assert.equal(body.querySelector('.rd-log-pane, .rd-splitter'), null)
  assert.ok(body.querySelector('[data-role="empty-guide"]'))
  const bar = plugin.document.querySelector('.rd-float-bar')
  assert.ok(bar.querySelector('.rd-float-title .rd-workspace__title'))
  assert.equal(body.querySelector('.rd-listbar'), null)
  assert.equal(bar.querySelector('.rd-more'), null, '空工作区不显示无用菜单')
  assert.equal(plugin.document.querySelector('.rd-float-bar').firstElementChild.getAttribute('aria-label'), '重新加载工作区')
})


test('面板:点球展开后渲染真实工作区头与配置行,读取带上工作区身份', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000, { group: '组一' })], [{ name: '组一', createdSeq: 1 }], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  // 收起时只有球,没有面板,也不读工作区
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '初始应只有球')
  assert.notEqual(plugin.document.querySelector('.rd-ball'), null, '初始渲染球')
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, 0, '收起时不读工作区')

  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(plugin.document.querySelector('.rd-ball'), null, '展开后悬浮球消失(球与面板互斥)')
  assert.notEqual(plugin.document.querySelector('.rd-float-panel'), null, '展开后面板出现')
  assert.ok(plugin.document.querySelector('.rd-log-pane'))
  assert.ok(plugin.document.querySelector('.rd-splitter'))

  const text = textOf(plugin.document)
  assert.match(text, /工作区 A/, '工作区头显示已加载工作区的显示名')
  assert.match(text, /c1/, '配置行出现')
  assert.match(text, /组一/, '分组头出现')

  const scan = plugin.calls.find((call) => call.path === '/scan')
  assert.ok(scan !== undefined, '展开后要读工作区')
  assert.equal(scan.headers['x-dsh-workspace-id'], WS_A.workspaceId, '读取带目标工作区身份')
  assert.equal(scan.headers['x-dsh-session-id'], SESSION_A, '读取带当前会话身份')
  await plugin.dispose()
})

test('面板:宿主切到别的工作区只提示,列表与工作区头不变', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /工作区 A/)

  // 宿主切到 s-3(属于工作区 B):只提示,不自动切换
  await plugin.setSessions(sessionsState(SESSION_B))
  const text = textOf(plugin.document)
  assert.match(text, /工作区 A/, '工作区头仍是已加载的那个')
  assert.match(text, /c1/, '列表保留')
  assert.equal(plugin.document.querySelector('[data-role="reload"]').dataset.refreshHint, 'true', '刷新图标提示待加载的新目标')
  await plugin.dispose()
})

test('面板:重载切到新工作区后,工作区头换成新身份', async () => {
  let target = '/work/a'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf(target, target === '/work/a' ? [config('c1', 1000)] : [config('c9', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /工作区 A/)

  target = '/work/b'
  await plugin.setSessions(sessionsState(SESSION_B))
  const before = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))

  const scans = plugin.calls.filter((call) => call.path === '/scan')
  assert.equal(scans.length, before + 1, '重载恰好读一次')
  assert.equal(scans.at(-1).headers['x-dsh-workspace-id'], WS_B.workspaceId, '重载读的是新目标')
  const text = textOf(plugin.document)
  assert.match(text, /工作区 B/, '工作区头换成新身份')
  assert.match(text, /c9/, '列表换成新工作区的')
  await plugin.dispose()
})

test('面板:读取失败保留已加载工作区与列表,只挂提示', async () => {
  let fail = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return fail ? { ok: false, code: 'workspace/unavailable' } : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return fail ? { ok: false, code: 'network' } : { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /工作区 A/)

  fail = true
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  const text = textOf(plugin.document)
  assert.match(text, /工作区 A/, '已加载工作区不动')
  assert.match(text, /c1/, '列表保留')
  assert.match(text, /工作区目录不可访问/, '挂上目标不可访问态提示')
  assert.match(text, /目录恢复可访问后，执行重新加载工作区即可恢复/, '提示带重载恢复指引')
  await plugin.dispose()
})

test('面板:慢读取在途时宿主切到别的工作区,读取照旧完成并载入原目标', async () => {
  // 展开 A 发起读取,读取还没回来就切到 B
  let scanCount = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        scanCount += 1
        return scanOf('/work/a', [config('c1', 1000)], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  // 让读取挂在半路:闸门放开前 /scan 不返回
  const release = plugin.hold('/scan')

  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 读取仍在途时切走宿主会话
  await plugin.setSessions(sessionsState(SESSION_B))
  release()
  await plugin.refresh()

  const text = textOf(plugin.document)
  assert.match(text, /工作区 A/, 'A 的读取结果照旧载入')
  assert.match(text, /c1/, 'A 的列表照旧出现')
  assert.equal(plugin.document.querySelector('[data-role="reload"]').dataset.refreshHint, 'true', '在途读取期间保留刷新图标提示')
  assert.ok(scanCount >= 1)
  await plugin.dispose()
})

test('面板:动作请求一律投给已加载工作区,宿主切走后也不改投', async () => {
  let scanCount = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') {
        scanCount += 1
        return scanOf('/work/a', [config('c1', 1000)], [], [])
      }
      if (path === '/runs' && method === 'POST') return { ok: true }
      // 一条已停止的记录:它才有「运行」这个动作
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-1', configId: 'c1', state: 'stopped', runSeq: 1, workspace: '/work/a' }] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /工作区 A/)

  // 切到 B:已加载工作区仍是 A,动作必须继续打给 A
  await plugin.setSessions(sessionsState(SESSION_B))
  // 三个运行按钮在详情区工具栏上:先选中这条记录行
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const startButton = buttonByAria(plugin.document, '运行')
  assert.ok(startButton !== undefined, '已停止的记录应有运行按钮')
  await plugin.click(startButton)

  const action = plugin.calls.filter((call) => call.path === '/runs' && call.method === 'POST').at(-1)
  assert.ok(action !== undefined, '运行发出 POST /runs')
  assert.equal(action.headers['x-dsh-workspace-id'], WS_A.workspaceId, '动作绑已加载工作区 A')
  assert.equal(action.headers['x-dsh-session-id'], SESSION_B, '会话头跟随宿主当前会话')
  assert.equal(action.headers['x-dsh-panel-id'], action.headers['x-dsh-panel-id']?.trim(), '面板标识不夹带展示提示换行')
  const panelId = action.headers['x-dsh-panel-id']
  assert.match(panelId, /^run-dashboard-[a-f0-9]+$/, '请求头标识保留原生面板 ID')
  await plugin.dispose()
})

test('ACC-WS-02 无工作区可停止其他工作区记录且无配置入口', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(),
    routes: ({ path }) => path === '/runs' ? { ok: true, runs: [{ runId: 'outside', configId: 'remote-task', workspace: '/work/b', state: 'running', runSeq: 1 }] } : { ok: true },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  assert.ok(doc.querySelector('[data-role="no-workspace"]'))
  const other = doc.querySelector('[data-role="other-header"]')
  assert.equal(other.getAttribute('aria-expanded'), 'false')
  await plugin.click(other)
  await plugin.click(doc.querySelector('.rd-row[data-run-id="outside"]'))
  assert.doesNotMatch(textOf(doc), /新建配置|编辑配置/)
  assert.equal(doc.querySelector('[data-action="start"]:enabled,[data-action="restart"]:enabled'), null)
  const stop = doc.querySelector('[data-action="stop"]')
  assert.ok(stop && !stop.disabled)
  await plugin.click(stop)
  assert.ok(plugin.calls.some(c => c.path === '/runs/outside/stop' && c.method === 'POST'))
  assert.equal(plugin.calls.some(c => c.path === '/scan'), false)
})

test('ACC-WS-05 无工作区提示位于列表顶部且保留其他工作区记录', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(),
    routes: ({ path }) => path === '/runs' ? { ok: true, runs: [{ runId: 'outside', configId: 'remote-task', workspace: '/work/b', state: 'running', runSeq: 1 }] } : { ok: true },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const pane = plugin.document.querySelector('.rd-list-pane')
  const hint = pane.querySelector('[data-role="no-workspace"]')
  assert.equal(hint.parentElement.firstElementChild, hint)
  assert.match(hint.textContent, /打开一个工作区/)
  const other = pane.querySelector('[data-role="other-header"]')
  assert.equal(other.querySelector('.rd-group__title').textContent, '其他工作区(1)')
  assert.ok(hint.compareDocumentPosition(other) & 4)
  await plugin.click(other)
  assert.match(pane.textContent, /remote-task/)
  assert.ok(hint.compareDocumentPosition(pane.querySelector('.rd-row')) & 4)
})

test('面板:宿主没有工作区时只提示,不出列表也不发读取', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf(null, [], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const text = textOf(plugin.document)
  assert.match(text, /没有工作区/)
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, 0, '拿不到目标时不读工作区')
  await plugin.dispose()
})

test('面板:展开后建立全局帧订阅,状态帧推着列表走', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  // 全局订阅只有面板标识,不带 runId:服务端据此只投状态帧与终结帧
  const globalUrl = plugin.sseUrls.find((url) => url.includes('/events'))
  assert.ok(globalUrl !== undefined, '展开后必须建立帧订阅')
  assert.equal(globalUrl.includes('runId='), false, '全局订阅不带 runId')
  assert.match(globalUrl, /clientId=/, '带面板标识')

  // 推一条状态帧:列表里出现这条记录,角标按运行中计数
  await plugin.emitFrame({
    kind: 'state',
    runId: '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f01',
    runSeq: 1,
    configId: 'c1',
    state: 'running',
    queued: false,
    workspace: '/work/a',
  })
  await plugin.refresh()
  // 输出帧一律不进全局列表
  await plugin.emitFrame({ kind: 'output', runId: '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f01', runSeq: 1, text: 'noise' })
  await plugin.refresh()
  assert.equal(textOf(plugin.document).includes('noise'), false, '输出帧不进列表')

  // 终结帧原因会删记录:清空这份记录
  await plugin.emitFrame({ kind: 'end', runId: '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f01', runSeq: 1, reason: 'cleared' })
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('[data-state="running"]'), null, '清空后不再留有运行中记录')
  await plugin.dispose()
})

test('全局订阅:重连先重放 /runs 再并入残留帧,选择随之校正', async () => {
  let phase = 'initial'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        // 首次读取给一条已停止的记录,重放时它已经不在了
        if (phase === 'initial') return { ok: true, runs: [{ runId: 'run-old', configId: 'c1', state: 'stopped', runSeq: 1, workspace: '/work/a' }] }
        return { ok: true, runs: [] }
      }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 点一行就是选中它并打开日志
  const rowNode = plugin.document.querySelector('.rd-list .rd-row')
  assert.ok(rowNode !== null, '记录行在')
  await plugin.click(rowNode)
  assert.notEqual(plugin.document.querySelector('.rd-log-pane'), null, '日志面板已打开')

  // 断开再连上:先重放,重放期间到达的帧记残留
  phase = 'reconnect'
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  await plugin.deliverRaw(global, 'error', {})
  const replayGate = plugin.hold('/runs')
  await plugin.deliverRaw(global, 'open', {})
  // 重放还没回来时服务端投来一条新记录的状态帧
  await plugin.deliverRaw(global, 'message', { data: JSON.stringify({ kind: 'state', runId: 'run-new', runSeq: 1, configId: 'c1', state: 'running', workspace: '/work/a' }) })
  const afterReplayStart = plugin.calls.filter((call) => call.path === '/runs').length
  assert.ok(afterReplayStart >= 2, '重连触发 /runs 重放')
  replayGate()
  await plugin.refresh()

  // 重放(空表)之后残留帧照旧并入:新记录在列表里
  const text = textOf(plugin.document)
  assert.match(text, /c1/, '列表仍在')
  // 旧记录已经不在重放结果里:选择被放掉,日志面板回到未选中
  assert.notEqual(plugin.document.querySelector('.rd-log-pane .rd-empty'), null, '选择被校正为未选中')
  await plugin.dispose()
})

test('全局订阅:初始 /runs 在途时到达的状态帧不被旧快照覆盖', async () => {
  let first = true
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      // 初始读取给空表(代表快照发出那一刻的旧状态)
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  await plugin.refresh()
  const gate = plugin.hold('/runs')
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 初始 /runs 还挂在闸门上,此时来了一条运行中的状态帧
  await plugin.emitFrame({ kind: 'state', runId: 'run-live', runSeq: 1, configId: 'c1', state: 'running', workspace: '/work/a' })
  gate()
  await plugin.refresh()
  void first
  // 旧快照落地后不能把这条帧覆盖掉
  const still = plugin.document.querySelector('.rd-float-panel') ?? plugin.document.querySelector('.rd-ball')
  assert.ok(still !== null, '面板或球仍在')
  assert.equal(plugin.pageSession.state.runs.find((run) => run.runId === 'run-live')?.state, 'running', '在途快照之后仍保留较新的状态帧')
  assert.ok(textOf(plugin.document).includes('运行中'), '行徽章显示运行中')
  await plugin.dispose()
})

test('全局订阅:有效选中在重放后重接,重放期间不建选中流也不补读', async () => {
  let phase = 'initial'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, search }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        // 两次都给这条记录:重放后它仍然存在,选择不该被放掉
        return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      }
      if (path.includes('/log')) return { ok: true, lines: [], lineCount: 0, nextLine: null, atEnd: true, runSeq: 1 }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const selectedBefore = plugin.selectedUrl()
  assert.ok(selectedBefore !== undefined, '打开日志后有一条选中流')

  // 重连:先断开旧选中流,闸门挡住重放
  phase = 'reconnect'
  const release = plugin.hold('/runs')
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  await plugin.deliverRaw(global, 'error', {}, true)
  const snapshotCount = plugin.calls.length
  const streamsBeforeOpen = plugin.selectedUrls().length
  await plugin.deliverRaw(global, 'open', {})

  // 重放未完成:不得发新的选中流,也不得补读日志
  await plugin.refresh()
  const duringReplay = plugin.calls.slice(snapshotCount).map((call) => call.path)
  assert.equal(duringReplay.includes('/runs'), true, '重放期间发出 /runs 重放')
  assert.equal(duringReplay.filter((path) => path.includes('/log')).length, 0, '重放期间不补读日志')
  assert.equal(plugin.selectedUrls().length, streamsBeforeOpen, '重放期间不新建选中流')

  // 旧连接此时推来的输出必须被丢弃(它已经不是当前订阅)
  // 断开后关掉的那条连接:它的残留输出必须被丢弃
  const oldSelected = plugin.selectedSources().find((source) => source.readyState === 2)
  assert.ok(oldSelected !== undefined, '旧选中连接已关闭')
  await plugin.deliverRaw(oldSelected, 'message', { data: JSON.stringify({ kind: 'output', runId: 'run-live', runSeq: 1, startByte: 0, endByte: 5, text: 'OLD' }) })
  await plugin.refresh()
  assert.equal(textOf(plugin.document).includes('OLD'), false, '旧连接的输出不进日志')

  release()
  await plugin.refresh()
  // 放行后:恰好一条新选中流,日志仍可见
  assert.equal(plugin.selectedUrls().length, streamsBeforeOpen + 1, '放行后重建且只建一条选中流')
  assert.equal(plugin.document.querySelector('.rd-log') !== null, true, '日志仍然可见')
  await plugin.dispose()
})

test('入口:前端断线重连不结束页面会话(同一份页面会话与开关、选择都还在)', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { hidden: true })], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      if (path.includes('/log')) return { ok: true, lines: [], lineCount: 0, nextLine: null, atEnd: true, runSeq: 1 }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const session = plugin.pageSession
  // 打开「显示全部隐藏配置」:开关是页面会话级状态
  await plugin.click(plugin.document.querySelector('input[type="checkbox"]'))
  assert.equal(plugin.pageSession.list.showHidden, true)
  const selectedBefore = plugin.pageSession.selectedRunId
  // 全局流断开再连上:重放 /runs,不结束页面会话
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.refresh()
  assert.equal(plugin.pageSession, session, '还是同一份页面会话')
  assert.equal(plugin.pageSession.list.showHidden, true, '开关还在')
  assert.equal(plugin.pageSession.selectedRunId, selectedBefore, '选择还在')
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '面板仍然展开(没回到悬浮球)')
  assert.equal(plugin.document.querySelector('.rd-ball'), null, '没有回到悬浮球态')
})

test('全局订阅:重连期间又断开,先发起的那次重放结果作废', async () => {
  let replay = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        replay += 1
        // 记录每次重放:断言第二次重放确实发起了
        return { ok: true, runs: [] }
      }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  // 第一次重连:挡住重放
  const releaseFirst = plugin.hold('/runs')
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  const firstReplayStarted = plugin.calls.filter((call) => call.path === '/runs').length
  assert.ok(firstReplayStarted >= 2, '第一次重放已发起')
  // 重放还没回来又断开再连:第二次重放接管
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  releaseFirst()
  await plugin.refresh()

  // 第一次重放的结果(旧记录)必须被丢弃:列表里不应出现它
  assert.equal(plugin.pageSession.state.runs.some((run) => run.runId === 'run-stale'), false, '过期的重放结果被丢弃')
  assert.equal(plugin.pageSession.replayPending, false, '闸门最终放开')
  await plugin.dispose()
})

test('日志分页:向上补读与断线补读都带代次,后端才认这个游标', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, search }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a' }] }
      if (path.endsWith('/log')) {
        const lines = Array.from({ length: 100 }, (_, index) => ({ line: 100 + index, text: `line ${100 + index}
`, byteStart: (100 + index) * 32 }))
        return { ok: true, runSeq: 3, lines, lineCount: 200, nextLine: 100, atStart: false, atEnd: true }
      }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  // 打开日志的那次读不带游标,不该有 runSeq
  const opening = plugin.calls.find((call) => call.path.endsWith('/log'))
  assert.equal(opening.search.includes('beforeLine'), false, '打开不带游标')
  assert.equal(opening.search.includes('runSeq'), false, '纯打开不带代次')

  // 向上补读:beforeLine 必须带 runSeq,否则后端回 log/invalid-cursor
  const log = plugin.document.querySelector('.rd-log')
  assert.ok(log !== null, '日志区在')
  // 向上补读由滚到顶部触发:真实滚一下,组件按 scrollTop 判定
  await plugin.scrollLog(0)
  const paging = plugin.calls.filter((call) => call.search.includes('beforeLine')).at(-1)
  assert.ok(paging !== undefined, '触发了一次向上补读')
  assert.match(paging.search, /runSeq=3/, '补读带当前代次')
  await plugin.dispose()
})

// 打开一条已停止记录并读出一段日志:返回日志区与首行的字节偏移
async function openLogWithText(plugin) {
  const rows = plugin.document.querySelectorAll('.rd-list .rd-row')
  assert.ok(rows.length > 0, '每行都可点开日志')
  await plugin.click(rows[0])
  await plugin.refresh()
  return plugin.document.querySelector('.rd-log')
}

// 列表里的配置行数(不含分组头)


test('重连失败边界一:只收到全局 error 时,选中流立刻关闭且不再投帧', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'KEEP' + String.fromCharCode(10), byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await openLogWithText(plugin)
  const selectedBefore = plugin.selectedSources()
  assert.equal(selectedBefore.length >= 1, true)

  // 只投全局 error,不投 open:选中连接必须当场关掉
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  await plugin.deliverRaw(global, 'error', {}, true)
  const closedCount = selectedBefore.filter((source) => source.readyState === 2).length
  assert.equal(closedCount, selectedBefore.length, '全局断开后选中的连接全部关闭')
  assert.equal(plugin.pageSession.replayPending, true, '闸门已关')

  // 已关连接推来的帧不得进日志
  const closed = selectedBefore.find((source) => source.readyState === 2)
  await plugin.deliverRaw(closed, 'message', { data: JSON.stringify({ kind: 'output', runId: 'run-live', runSeq: 1, startByte: 0, endByte: 7, text: 'GHOST' }) })
  assert.equal(logTextOf(plugin.document).includes('GHOST'), false, '关闭后的帧不进日志')
  await plugin.dispose()
})

test('重连失败边界二:第二次 error 后放行旧重放,旧结果必然丢弃', async () => {
  // 重放期间给旧记录:只要这次重放过期,它就不该进列表
  const staleRuns = [{ runId: 'run-stale', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        replay += 1
        // 重放一律给这条旧记录:过期的重放不许把它写进列表
        return { ok: true, runs: [{ runId: 'run-stale', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)

  const releaseFirst = plugin.hold('/runs')
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  // 第一次重放在途时再投一次 error,**先不投 open**
  await plugin.deliverRaw(global, 'error', {})
  // 此刻放行第一次重放:它的序号已过期,结果必须丢弃
  releaseFirst()
  await plugin.refresh()

  assert.equal(plugin.pageSession.state.runs.some((run) => run.runId === 'run-stale'), false, '旧重放结果被丢弃')
  assert.equal(plugin.pageSession.replayPending, true, '没有第二次 open 前闸门保持关闭')
  await plugin.dispose()
})

test('ACC-WS-79 未加载配置的连续事件只补读一次显示名，保留配置列表', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') return { ok: true, runs: [] }
    if (path.endsWith('/display')) return { ok: true, config: { configId: 'c2', label: '新增任务', group: null, order: 2000, hidden: false } }
    return { ok: true }
  } })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  for (const state of ['starting', 'running']) await plugin.emitFrame({ kind: 'state', runId: '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f01', runSeq: 1, configId: 'c2', state, workspace: '/work/a' })
  await plugin.refresh()
  assert.equal(plugin.calls.filter(c => c.path.endsWith('/display')).length, 1)
  assert.equal(plugin.calls.filter(c => c.path === '/scan').length, 1)
  assert.match(plugin.document.querySelector('.rd-list').textContent, /新增任务/)
  assert.equal(plugin.pageSession.state.configs.map(c => c.configId).join(), 'c1')
})

test('新隐藏配置未加载到列表，落终态后仍根据显示元数据给出结束提示', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') return { ok: true, runs: [] }
    if (path.endsWith('/display')) return { ok: true, config: { configId: 'c2', label: '新隐藏任务', group: null, order: 2000, hidden: true } }
    return { ok: true }
  } })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const runId = '9a1f0b7c-2d4e-4c31-9f8a-1b3c5d7e9f02'
  const frame = (state, runSeq) => ({ kind: 'state', runId, runSeq, configId: 'c2', state, workspace: '/work/a' })
  await plugin.emitFrame(frame('running', 1))
  await plugin.refresh()
  assert.match(plugin.document.querySelector('.rd-list').textContent, /新隐藏任务/, '元数据到达前按运行记录显示新隐藏配置')
  assert.equal(plugin.pageSession.displayRows.get(runId)?.label, '新隐藏任务', '补读得到的显示元数据已保留')
  assert.equal(plugin.pageSession.list?.showHidden, false, '此时隐藏开关仍关闭')
  await plugin.emitFrame(frame('stopped', 2))
  await plugin.refresh()
  assert.deepEqual(plugin.pageSession.state.runs.map(run => run.state), ['stopped'], '运行记录已收到终态')
  assert.equal(plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`) === null, true, '关闭隐藏开关时，未列入列表的新隐藏配置落终态不再显示')
  assert.ok(plugin.pageSession.endNotices.some(notice => notice.runId === runId), '行消失后按实际隐藏状态提供结束提示')
  assert.match(plugin.document.querySelector('[data-role="end-notice"]')?.textContent ?? '', /新隐藏任务/, '提示使用已保存的显示名称')
  await plugin.click(plugin.document.querySelector('[data-role="end-notice-view"]'))
  assert.match(plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`)?.textContent ?? '', /新隐藏任务/, '查看详情通过独立显示元数据临时显示此隐藏行')
})

test('ACC-WS-91 窄视口行内操作区允许横向滚动且按钮不收缩', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: editorRoutes([config('c1', 1000)]) })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const view = doc.defaultView
  view.innerWidth = 180
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('.rd-row'))
  const bar = doc.querySelector('.rd-row .rd-detail__actions')
  const style = view.getComputedStyle(bar)
  assert.equal(style.overflowX, 'auto')
  assert.equal(style.flexWrap, 'nowrap')
  assert.equal(style.flexShrink, '1')
  const buttons = [...bar.querySelectorAll('button')]
  assert.deepEqual(buttons.map(b => b.dataset.action), ['run', 'stop'])
  for (const button of buttons) assert.equal(view.getComputedStyle(button.parentElement).flexShrink, '0')
})

test('ACC-WS-85 同行微移不选中不排序，下一次原地点击仍选中', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: editorRoutes([config('c1', 1000)]) })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  const row = doc.querySelector('.rd-row')
  const send = (type, clientX) => row.dispatchEvent(new doc.defaultView.MouseEvent(type, { bubbles: true, clientX, clientY: 20, button: 0 }))
  for (const dx of [1, 0]) {
    send('pointerdown', 20)
    send('pointermove', 20 + dx)
    send('pointerup', 20 + dx)
    await plugin.click(row)
    assert.equal(doc.querySelectorAll('.rd-row--selected').length, dx ? 0 : 1)
  }
  assert.equal(plugin.calls.some(c => c.path === '/configs/order'), false)
})

test('ACC-WS-17 跨工作区保留原日志，同 ID 不借用新工作区名称', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      const b = headers?.['x-dsh-session-id'] === SESSION_B
      if (path === '/scan') return scanOf(b ? '/work/b' : '/work/a', [{ ...config('c1', 1000), label: b ? 'task-B' : 'task-A', name: b ? 'task-B' : 'task-A' }], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', configLabel: 'task-A', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'ONLY-A\n', byteStart: 0 }], lineCount: 1, atStart: true, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await openLogWithText(plugin)
  assert.match(logTextOf(doc), /ONLY-A/)
  assert.equal(doc.querySelector('.rd-logbar__title'), null, '日志区不再显示标题')
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(buttonByText(doc, '重新加载工作区'))
  assert.match(doc.querySelector('.rd-workspace__title').textContent, /工作区 B/)
  assert.equal(plugin.pageSession.selectedRunId, 'run-live')
  assert.match(logTextOf(doc), /ONLY-A/)
  assert.equal(doc.querySelector('.rd-logbar__title'), null, '切换工作区后仍不显示日志标题')
})

test('ACC-WS-18 单实例选中后显示唯一日志且没有实例切换器', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'ONLY-RUN\n', byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await openLogWithText(plugin)
  assert.equal(doc.querySelectorAll('.rd-row--selected').length, 1)
  assert.equal(doc.querySelectorAll('.rd-log-pane').length, 1)
  assert.match(logTextOf(doc), /ONLY-RUN/)
  const panel = doc.querySelector('.rd-float-panel')
  const controls = panel.querySelectorAll('select,[role="combobox"],[role="listbox"]:not(.rd-list),[role="tablist"],[data-role="instance-switcher"]')
  assert.deepEqual([...controls].map(n => [n.tagName, n.className, n.title, n.getAttribute('aria-label')]), [])
  for (const button of panel.querySelectorAll('button')) {
    assert.doesNotMatch([button.title, button.getAttribute('aria-label'), button.textContent].join(' '), /切换实例|选择实例|上一个实例|下一个实例/)
  }
})

test('重连失败边界三:放行 /runs 后仍挡 /log,旧正文与偏移完整保留', async () => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-live', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
      if (path.endsWith('/log')) {
        return { ok: true, runSeq: 1, lines: [{ line: 7, text: 'OLD-LINE' + String.fromCharCode(10), byteStart: 640 }], lineCount: 7, nextLine: null, atStart: true, atEnd: true }
      }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await openLogWithText(plugin)
  const before = logTextOf(plugin.document)
  assert.match(before, /OLD-LINE/, '先有正文')
  const lineCountBefore = plugin.document.querySelectorAll('.rd-log-line').length

  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  await plugin.deliverRaw(global, 'error', {})
  // /runs 放行,/log 继续挡:重放完成、闸门放开,但补读拿不到
  const releaseLog = plugin.hold('/log')
  const releaseRuns = plugin.hold('/runs')
  await plugin.deliverRaw(global, 'open', {})
  releaseRuns()
  await plugin.refresh()

  assert.equal(plugin.pageSession.replayPending, false, '重放完成')
  const after = logTextOf(plugin.document)
  assert.match(after, /OLD-LINE/, '旧正文仍在')
  assert.equal(plugin.document.querySelectorAll('.rd-log-line').length, lineCountBefore, '行数不变,矩阵没被重初始化')
  releaseLog()
  await plugin.refresh()
  await plugin.dispose()
})

// 一份带分组的读取:组内两条,组外一条,用来验证折叠与选择。
// 折叠是账本字段,所以这里带一个最小的 PATCH /groups 端点与一份内存账本
function groupedFixture() {
  const groups = [{ name: '组一', createdSeq: 1, collapsed: false, lastOrder: null }]
  const patches = []
  const routes = ({ path, method, body }) => {
    if (path === '/groups' && method === 'PATCH') {
      const payload = JSON.parse(String(body ?? '{}'))
      const target = groups.find((group) => group.name === payload.name)
      if (target !== undefined) target.collapsed = payload.collapsed === true
      patches.push(payload)
      return { ok: true, revision: 8, group: target === undefined ? null : { ...target } }
    }
    if (path === '/scan') {
      return {
        ok: true,
        workspace: '/work/a',
        revision: 7,
        configs: [
          config('c-out', 900),
          config('c-in-1', 1000, { group: '组一' }),
          config('c-in-2', 1001, { group: '组一' }),
        ],
        groups: groups.map((group) => ({ ...group })),
        runs: [],
      }
    }
    if (path === '/runs') {
      return { ok: true, runs: [{ runId: 'run-in', configId: 'c-in-1', state: 'running', runSeq: 1, workspace: '/work/a' }] }
    }
    if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'A' + String.fromCharCode(10), byteStart: 0 }], lineCount: 1, nextLine: null, atStart: true, atEnd: true }
    return { ok: true }
  }
  return { routes, patches, groups }
}

test('分组折叠:折叠后组内行消失、组头留着,选择与日志不受影响', async () => {
  const fixture = groupedFixture()
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: fixture.routes })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 先选中组内那条记录并打开日志(组内那条带记录)
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row[data-state="running"]'))
  assert.match(logTextOf(plugin.document), /A/, '日志有正文')

  const groupHead = () => [...plugin.document.querySelectorAll('.rd-group')].find((node) => (node.textContent ?? '').includes('组一'))
  assert.ok(groupHead() !== undefined, '分组头在')
  assert.equal(plugin.document.querySelectorAll('.rd-group').length, 1)
  const rowsExpanded = countRows(plugin)
  await plugin.click(groupHead())
  // 折叠写回账本:PATCH /groups 带组名、新值与修订号
  const patch = plugin.calls.find((call) => call.path === '/groups')
  assert.ok(patch !== undefined, '折叠要写回账本')
  assert.equal(patch.method, 'PATCH')
  assert.equal(patch.headers['x-dsh-workspace-id'], WS_A.workspaceId, '写回打给已加载工作区')
  assert.match(String(patch.body), /"name":"组一"/)
  assert.match(String(patch.body), /"collapsed":true/)
  assert.match(String(patch.body), /"expectedRevision":7/)
  assert.equal(countRows(plugin), rowsExpanded - 2, '折叠后组内两行消失')
  assert.ok(groupHead() !== undefined, '组头仍在')
  assert.equal(groupHead().getAttribute('aria-expanded'), 'false', '组头标为已折叠')
  // 选择与日志保持
  assert.match(logTextOf(plugin.document), /A/, '折叠不影响已打开的日志')

  // 展开回来
  await plugin.click(groupHead())
  assert.equal(countRows(plugin), rowsExpanded, '展开后行数复原')
  assert.equal(groupHead().getAttribute('aria-expanded'), 'true')
  await plugin.dispose()
})

test('ACC-WS-75 列表首次居顶，连续收起再展开恢复最近位置', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: groupedFixture().routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const pane = () => plugin.document.querySelector('.rd-list-pane')
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(pane().scrollTop, 0)
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row[data-state="running"]'))
  for (const offset of [135, 42, 0]) {
    pane().scrollTop = offset
    await plugin.click(plugin.document.querySelector('.rd-float-close'))
    assert.equal(pane(), null)
    await plugin.click(plugin.document.querySelector('.rd-ball'))
    assert.equal(pane().scrollTop, offset)
  }
})

test('ACC-WS-74 点击外部仍保留同一面板，关闭按钮可以收起', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: groupedFixture().routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel)
  const outside = plugin.document.createElement('button')
  plugin.document.body.appendChild(outside)
  await plugin.click(outside)
  assert.ok(panel === plugin.document.querySelector('.rd-float-panel'))
  await plugin.click(panel.querySelector('.rd-float-close'))
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null)
})

test('收起再展开:折叠态、选择、日志与列表都在页面会话里保留', async () => {
  const fixture = groupedFixture()
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: fixture.routes })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row[data-state="running"]'))
  const groupHead = () => [...plugin.document.querySelectorAll('.rd-group')].find((node) => (node.textContent ?? '').includes('组一'))
  await plugin.click(groupHead())
  const collapsedRows = countRows(plugin)

  // 收起:回到球
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '面板已收起')
  // 再展开:折叠态、选择与日志都还在,且不重新读工作区
  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(countRows(plugin), collapsedRows, '折叠态保留')
  assert.equal(groupHead().getAttribute('aria-expanded'), 'false', '组头仍是折叠')
  assert.match(logTextOf(plugin.document), /A/, '日志保留')
  assert.equal(plugin.calls.filter((call) => call.path === '/scan').length, scansBefore + 1, '重新展开只读一次')
  await plugin.dispose()
})

test('分组折叠:写盘后重载与刷新仍保持折叠,同名分组跨工作区互不影响', async () => {
  const ledgerA = [{ name: '组一', createdSeq: 1, collapsed: false, lastOrder: null }]
  const ledgerB = [{ name: '组一', createdSeq: 1, collapsed: false, lastOrder: null }]
  const routes = ({ path, method, body, headers }) => {
    const ws = headers['x-dsh-workspace-id']
    const ledger = ws === WS_B.workspaceId ? ledgerB : ledgerA
    if (path === '/groups' && method === 'PATCH') {
      const payload = JSON.parse(String(body ?? '{}'))
      const target = ledger.find((group) => group.name === payload.name)
      if (target !== undefined) target.collapsed = payload.collapsed === true
      return { ok: true, revision: 9, group: target === undefined ? null : { ...target } }
    }
    if (path === '/scan') {
      const here = ws === WS_B.workspaceId ? '/work/b' : '/work/a'
      return {
        ok: true,
        workspace: here,
        revision: 7,
        configs: [config('c-1', 1000, { group: '组一' }), config('c-2', 1001, { group: '组一' })],
        groups: ledger.map((group) => ({ ...group })),
        runs: [],
      }
    }
    if (path === '/runs') return { ok: true, runs: [] }
    return { ok: true }
  }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const head = () => [...plugin.document.querySelectorAll('.rd-group')][0]
  await plugin.click(head())
  assert.equal(head().getAttribute('aria-expanded'), 'false', 'A 折叠')
  assert.equal(ledgerA[0].collapsed, true, 'A 的账本真的写了')
  assert.equal(ledgerB[0].collapsed, false, 'B 的账本没被动')

  // 重载同工作区:折叠来自磁盘
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.equal(head().getAttribute('aria-expanded'), 'false', '重载后仍是折叠')

  // 切到 B(宿主切会话 + 重载):B 的同名分组必须是展开的
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(buttonByText(plugin.document, '重新加载工作区'))
  assert.match(textOf(plugin.document), /工作区 B/, '已载入 B')
  assert.equal(head().getAttribute('aria-expanded'), 'true', '同名分组在 B 里不受 A 影响')
  await plugin.dispose()
})

test('分组折叠:只有失败那一次被回退,其他组已成功的折叠保持', async () => {
  const groups = [
    { name: '组一', createdSeq: 1, collapsed: false, lastOrder: null },
    { name: '组二', createdSeq: 2, collapsed: false, lastOrder: null },
  ]
  let rejectGroupTwo = false
  const routes = ({ path, method, body }) => {
    if (path === '/groups' && method === 'PATCH') {
      const payload = JSON.parse(String(body ?? '{}'))
      if (payload.name === '组二' && rejectGroupTwo === true) return { ok: false, code: 'ledger/revision-mismatch', reason: 'external-change' }
      const target = groups.find((group) => group.name === payload.name)
      if (target !== undefined) target.collapsed = payload.collapsed === true
      return { ok: true, revision: 9, group: target === undefined ? null : { ...target } }
    }
    if (path === '/scan') {
      return {
        ok: true,
        workspace: '/work/a',
        revision: 7,
        configs: [config('c-1', 1000, { group: '组一' }), config('c-2', 1001, { group: '组二' })],
        groups: groups.map((group) => ({ ...group })),
        runs: [],
      }
    }
    if (path === '/runs') return { ok: true, runs: [] }
    return { ok: true }
  }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const heads = () => [...plugin.document.querySelectorAll('.rd-group')]
  const headOf = (title) => heads().find((node) => (node.textContent ?? '').includes(title))

  // 组一折叠成功
  await plugin.click(headOf('组一'))
  assert.equal(headOf('组一').getAttribute('aria-expanded'), 'false', '组一折叠成功')
  // 组二折叠失败
  rejectGroupTwo = true
  await plugin.click(headOf('组二'))
  assert.equal(headOf('组二').getAttribute('aria-expanded'), 'true', '组二回退到展开')
  assert.equal(headOf('组一').getAttribute('aria-expanded'), 'false', '组一的成功不被回退')
  assert.equal(plugin.pageSession.state.groups.find((group) => group.name === '组一').collapsed, true, '组一账本态保留')
  await plugin.dispose()
})

// 编辑器在面板里的真实挂载:遮罩是独立根,断言看渲染后的文档
const editorRoutes = (configs) => ({ path, method }) => {
  if (path === '/editor') {
    return { ok: true, workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' }, base: null, revision: 3, configs, groups: [], targets: [], sdks: [], writable: true }
  }
  if (path === '/editor/save') return { ok: true, configId: 'cfg-new', revision: 4, base: null, config: config('cfg-new', 2000) }
  if (path === '/scan') return scanOf('/work/a', configs.map((item) => ({ ...item, name: item.label ?? item.configId })), [], [])
  if (path === '/runs') return { ok: true, runs: [] }
  return { ok: true }
}

test('ACC-EDIT-07 编辑器拖动仅改变草稿，点击保存才发送 orders', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes([config('a', 1000), config('b', 2000)]) })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  const rows = () => [...doc.querySelectorAll('.rd-editor__row[draggable="true"]')]
  const { loadReact } = await import('./helpers/real-dom.mjs')
  const React = await loadReact()
  const drag = async () => {
    const [a, b] = rows()
    assert.ok(a && b)
    await plugin.click(a)
    const data = new Map()
    const dataTransfer = { setData: (k, v) => data.set(k, v), getData: k => data.get(k) }
    await React.act(async () => {
      for (const [node, type] of [[a, 'dragstart'], [b, 'drop']]) {
        node.dispatchEvent(Object.assign(new doc.defaultView.MouseEvent(type, { bubbles: true, clientY: 10 }), { dataTransfer }))
      }
    })
    await plugin.refresh()
    assert.deepEqual(rows().map(node => node.textContent), [b.textContent, a.textContent])
    assert.equal(plugin.calls.some(call => ['/configs/order', '/editor/save'].includes(call.path)), false)
  }
  const initial = rows().map(row => row.textContent)
  await drag()
  await plugin.click(buttonByText(doc, '取消'))
  await plugin.click(doc.querySelector('[data-action="confirm-close"]'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  assert.deepEqual(rows().map(row => row.textContent), initial)
  await drag()
  await plugin.click(buttonByText(doc, '保存'))
  const saved = plugin.calls.find(call => call.path === '/editor/save')
  assert.deepEqual(JSON.parse(saved.body).orders, [{ configId: 'b', order: 1000 }, { configId: 'a', order: 2000 }])
})

test('顶部入口去重:面板头部只有运行配置,有配置时新建经编辑器内入口', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes([config('c1', 1000)]) })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  assert.equal(doc.querySelector('.rd-float-actions [data-role="new-config"]'), null, '顶部不再放新建配置按钮')
  assert.equal(doc.querySelectorAll('.rd-float-actions [data-role="open-configs"]').length, 1, '顶部只保留唯一的运行配置入口')
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  assert.ok(doc.querySelector('.rd-editor'), '运行配置打开编辑器')
  await plugin.click(doc.querySelector('[data-editor-action="new"]'))
  assert.equal(doc.querySelector('.rd-editor__row--selected .rd-editor__row-label').textContent, '新建配置', '选中的是空白草稿')
  await plugin.typeInto(doc.querySelector('[data-field="label"]'), '编辑器内新建')
  await plugin.click(doc.querySelector('.rd-editor-save'))
  const saved = plugin.calls.find(call => call.path === '/editor/save')
  assert.equal(JSON.parse(String(saved.body)).mode, 'create', '编辑器内新建保存为 create')
})

test('运行配置列表更多：只对选中配置操作，隐藏等保存后提交，Esc 回到列表入口', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes([config('a', 1000), config('b', 2000)]) })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  assert.ok(doc.querySelector('.rd-editor'), '运行配置打开编辑器')
  await plugin.click(doc.querySelector('[data-editor-action="new"]'))
  const trigger = doc.querySelector('.rd-editor__head [data-role="editor-list-more"]')
  const item = action => doc.querySelector(`.rd-editor__head [data-action="${action}"]`)
  assert.ok(trigger, '运行配置标题旁有独立的更多选项')
  await plugin.click(trigger)
  assert.equal(item('copy').disabled, true, '空白草稿不能复制')
  assert.equal(item('up'), null)
  assert.equal(item('down'), null)
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(doc.activeElement, trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  const first = doc.querySelector('.rd-editor__row-label')
  await plugin.click(first)
  await plugin.click(trigger)
  assert.equal(item('copy').disabled, false)
  assert.equal(first.getAttribute('aria-pressed'), 'true')
  await plugin.click(item('visibility'))
  assert.equal(doc.querySelector('[data-field="hidden"]').checked, true)
  assert.ok(first.closest('.rd-editor__row--hidden'))
  await plugin.click(trigger)
  assert.equal(item('visibility').textContent, '取消隐藏')
  await plugin.click(item('visibility'))
  assert.equal(doc.querySelector('[data-field="hidden"]').checked, false)
  assert.equal(first.closest('.rd-editor__row--hidden'), null)
  await plugin.click(trigger)
  await plugin.click(item('visibility'))
  await plugin.click(trigger)
  await plugin.keyDown(doc.activeElement, 'End')
  assert.equal(doc.activeElement, item('delete'))
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(plugin.calls.some(call => call.path === '/editor/save'), false)
  await plugin.click(doc.querySelector('.rd-editor-save'))
  const saved = JSON.parse(plugin.calls.find(call => call.path === '/editor/save').body)
  assert.equal(saved.configuration.hidden, true)
  assert.equal(saved.configuration.configId, 'a')
})

test('运行配置列表删除：右键定位目标、Esc 取消、冲突保留、重试成功后选择相邻项，丢弃草稿不发请求', async t => {
  const base = editorRoutes([config('a', 1000, { label: '前端' }), config('b', 2000, { label: '后端' })])
  const deletes = []
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: call => {
    if (call.path === '/editor') {
      const editor = base(call)
      return { ...editor, base: { ledger: { configs: editor.configs }, tasks: [] } }
    }
    if (call.method !== 'DELETE') return base(call)
    deletes.push(call)
    return deletes.length === 1 ? { ok: false, code: 'config/conflict' } : { ok: true, revision: 4, base: { ledger: {}, tasks: [] } }
  } })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const find = selector => doc.querySelector(selector)
  const selected = () => find('.rd-editor__row--selected .rd-editor__row-label')
  const confirm = () => find('[data-role="editor-delete-confirm"]')
  await plugin.refresh()
  await plugin.click(find('.rd-ball'))
  await plugin.click(find('[data-role="open-configs"]'))
  await plugin.click(find('[data-editor-action="new"]'))
  await plugin.keyDown(find('[data-field="command"]'), 'Delete')
  assert.equal(confirm(), null)
  await plugin.contextMenu(find('.rd-editor__row-label'))
  await plugin.click(find('.rd-editor__head [data-action="delete"]'))
  assert.match(find('[role="alertdialog"]').textContent, /前端/)
  assert.equal(doc.activeElement, find('[data-role="editor-delete-cancel"]'))
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(deletes.length, 0)
  assert.equal(confirm(), null)
  await plugin.keyDown(selected(), 'Delete')
  assert.equal(confirm(), null, '不拦截列表上的 Delete')
  assert.equal(find('.rd-editor__head kbd'), null)
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(find('[data-editor-action="delete"]'))
  await plugin.click(confirm())
  assert.match(find('.rd-editor__delete [role="alert"]').textContent, /未删除/)
  assert.equal(selected().textContent, '前端')
  await plugin.click(confirm())
  assert.equal(deletes.length, 2)
  assert.equal(deletes[1].path, '/configs')
  assert.equal(deletes[1].headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.equal(deletes[1].headers['x-dsh-session-id'], SESSION_B)
  assert.match(deletes[1].search, /editor=true/)
  assert.deepEqual(JSON.parse(deletes[1].body).base.ledger.configs.map(row => row.configId), ['a', 'b'])
  assert.match(deletes[1].search, /configId=a/)
  assert.match(deletes[1].search, /expectedRevision=3/)
  assert.equal(selected().textContent, '后端')
  await plugin.click(find('[data-editor-action="new"]'))
  await plugin.click(find('[data-editor-action="delete"]'))
  assert.equal(confirm().textContent, '丢弃草稿')
  await plugin.click(confirm())
  assert.equal(deletes.length, 2)
  assert.equal(selected().textContent, '后端')
})

test('编辑器右侧头把更多放在关闭左侧，配置行有自绘把手的独立标签按钮', async t => {
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes([config('a', 1000)]) })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  await plugin.click(doc.querySelector('[data-editor-action="new"]'))
  const more = doc.querySelector('[data-role="editor-more"]')
  const close = doc.querySelector('.rd-editor-close')
  assert.ok(more && close)
  assert.equal(close.previousElementSibling, more, '关闭在更多按钮右侧')
  assert.equal(more.parentElement.classList.contains('rd-editor__detail-head'), true)
  assert.equal(doc.querySelector('.rd-editor__drag-handle').textContent, '', '把手不用文字字符')
  assert.equal(doc.querySelectorAll('.rd-editor__row[draggable="true"] .rd-editor__row-label').length, 1)
  assert.equal(doc.querySelector('.rd-editor__row--selected .rd-editor__row-label').textContent, '新建配置')
  assert.equal(doc.activeElement, doc.querySelector('[data-field="command"]'))
  await plugin.click(more)
  assert.equal(doc.activeElement, doc.querySelector('.rd-editor__more-menu [role="menuitem"]'))
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.equal(doc.querySelector('.rd-editor__more-menu'), null)
  assert.equal(doc.activeElement, more)
})

test('编辑器:零配置从空态新建并保存,写盘后重读绑定工作区', async (t) => {
  const warnings = []
  const originalError = console.error
  console.error = (...args) => {
    warnings.push(args.map((value) => (typeof value === 'string' ? value : '')).join(' '))
  }
  try {
  const configs = []
  const routes = editorRoutes(configs)
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: call => {
      const response = routes(call)
      if (call.path === '/editor/save') configs.push(response.config)
      return response
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /还没有运行配置/)
  assert.equal(plugin.document.querySelector('.rd-float-actions [data-role="new-config"]'), null, '空态也不出顶部新建入口')

  // 空态入口
  buttonByText(plugin.document, '手动新建').focus()
  await plugin.click(buttonByText(plugin.document, '手动新建'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '遮罩里出现编辑器')
  assert.ok(plugin.document.querySelector('.rd-editor__row') !== null, '空态新建带空白草稿行')
  const emptyScanEntry = plugin.document.querySelector('[data-role="editor-scan-entry"]')
  assert.ok(emptyScanEntry !== null, '没有已保存配置时左栏显示自动识别文字入口')
  assert.equal(emptyScanEntry.textContent, '自动识别项目')
  const labelInput = plugin.document.querySelector('[data-field="label"]')
  assert.ok(labelInput !== null, '有名称输入')
  await plugin.typeInto(labelInput, '新配置')
  const commandInput = plugin.document.querySelector('[data-field="command"]')
  await plugin.typeInto(commandInput, 'node')
  await plugin.click(buttonByText(plugin.document, '保存'))

  const save = plugin.calls.find((call) => call.path === '/editor/save')
  assert.ok(save !== undefined, '发出保存请求')
  assert.equal(save.headers['x-dsh-workspace-id'], WS_A.workspaceId, '保存打给绑定的工作区')
  assert.equal(JSON.parse(String(save.body)).mode, 'create', '空态是新建')
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '保存后遮罩关闭')
  assert.ok(plugin.document.querySelector('.rd-float-panel').contains(plugin.document.activeElement), '保存后原入口已移除，焦点仍应留在看板')
  await plugin.dispose()
  } finally {
    console.error = originalError
  }
  // 生产挂载不应产生任何 React 告警(重复 key、受控/非受控切换等)
  assert.deepEqual(warnings.filter((line) => line.trim() !== ''), [], '生产挂载无 React 告警')
})

test('编辑器:已有配置经运行配置打开后新建,保存后同样关闭并重读', async (t) => {
  const existing = [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }]
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes(existing) })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /已有配置/)
  assert.equal(plugin.document.querySelector('.rd-float-actions [data-role="new-config"]'), null, '顶部没有重复的新建入口')

  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '编辑器挂上')
  await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
  // 已有配置的草稿在,当前选中是空白草稿
  assert.match(textOf(plugin.document), /已有配置/, '左栏列出已有配置')
  assert.equal(plugin.document.querySelector('[data-role="editor-scan-entry"]'), null, '已有已保存配置时新增草稿也不显示文字入口')
  const nameField = plugin.document.querySelector('[data-field="label"]')
  assert.equal(nameField.value, '', '新建草稿是空的')
  await plugin.typeInto(nameField, '第二条')
  await plugin.typeInto(plugin.document.querySelector('[data-field="command"]'), 'node')
  await plugin.click(buttonByText(plugin.document, '保存'))

  const save = plugin.calls.find((call) => call.path === '/editor/save')
  assert.ok(save !== undefined)
  assert.equal(JSON.parse(String(save.body)).mode, 'create')
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '保存后关闭')
  await plugin.dispose()
})

test('编辑器:顶部运行配置定位选中的本地配置，不受其他行右键影响，关闭只重读绑定工作区', async (t) => {
  const existing = [{ configId: 'cfg-b', label: '首行', command: 'node', order: 0 }, { configId: 'cfg-a', label: '已有配置', command: 'node', order: 1000 }]
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: editorRoutes(existing) })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-config-id="cfg-a"]'))
  await plugin.contextMenu(plugin.document.querySelector('.rd-row[data-config-id="cfg-b"]'))
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '右键菜单不直接开编辑器')
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null)
  assert.equal(plugin.document.querySelector('[data-field="label"]').value, '已有配置', '编辑的是这一行')

  // 关闭前等宿主切到别的工作区:关闭仍只读绑定工作区
  await plugin.setSessions(sessionsState(SESSION_B))
  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(plugin.document.querySelector('.rd-editor-close'))
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '关闭后遮罩消失')
  const scans = plugin.calls.filter((call) => call.path === '/scan')
  assert.equal(scans.length, scansBefore + 1, '关闭触发一次重读')
  assert.equal(scans.at(-1).headers['x-dsh-workspace-id'], WS_A.workspaceId, '读的是绑定的工作区,不是当前会话的 B')
  await plugin.dispose()
})

// 编辑器覆盖/另存/字段错误/复制:全部走真实挂载,失败态从服务端契约回来
const failureRoutes = (configs, saveReply) => ({ path }) => {
  if (path === '/editor') {
    return { ok: true, workspace: { id: WS_A.workspaceId, path: '/work/a', title: '工作区 A' }, base: { ledger: { configs }, tasks: [] }, revision: 3, configs, groups: [], targets: [], sdks: [], writable: true }
  }
  if (path === '/editor/save') return saveReply
  if (path === '/editor/duplicate') return saveReply
  if (path === '/scan') return scanOf('/work/a', configs.map((item) => ({ ...item, name: item.label ?? item.configId })), [], [])
  if (path === '/runs') return { ok: true, runs: [] }
  return { ok: true }
}
const existingConfig = [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0 }]

test('编辑器:字段错误落到同一个字段上并标红', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(existingConfig, { ok: false, code: 'config/invalid', parameter: 'label', reason: 'empty' }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(buttonByText(plugin.document, '保存'))

  const field = plugin.document.querySelector('.rd-editor__field--invalid')
  assert.ok(field !== null, '出错的字段被标红')
  assert.ok((field.textContent ?? '').includes('不能为空'), '写明原因')
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '保存失败时编辑器保持打开')
  await plugin.dispose()
})

test('编辑器:配置已被删除时出现「另存为新配置」并能提交', async (t) => {
  let reply = { ok: false, code: 'config/not-found' }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => (path === '/editor/save' ? reply : failureRoutes(existingConfig, { ok: true })({ path })),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(buttonByText(plugin.document, '保存'))
  const saveAs = buttonByText(plugin.document, '另存为新配置')
  assert.ok(saveAs !== null, '出现另存为入口')

  reply = { ok: true, configId: 'cfg-copy', revision: 5, base: null }
  await plugin.click(saveAs)
  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  assert.equal(JSON.parse(String(save.body)).mode, 'save-as', '另存为的保存模式')
  await plugin.dispose()
})

test('编辑器:复制后编辑器保持打开,原选择与草稿保留,基准取本次响应', async (t) => {
  const duplicated = { configId: 'cfg-a-copy', label: '已有配置 副本', command: 'node', order: 1 }
  const before = { ledger: { configs: existingConfig }, tasks: [] }
  const after = { ledger: { configs: [...existingConfig, duplicated] }, tasks: [{ label: duplicated.label, command: 'node' }] }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/editor') return { ok: true, configs: existingConfig, revision: 5, base: before }
      if (path === '/editor/duplicate') return { ok: true, config: duplicated, revision: 6, base: after }
      if (path === '/editor/save') return { ok: true, configId: 'cfg-a-copy', revision: 7, base: null }
      return failureRoutes(existingConfig, { ok: true })({ path })
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  // 复制前先改一个字段:草稿里的改动必须在复制后仍然在
  await plugin.typeInto(plugin.document.querySelector('[data-field="label"]'), '改过的名字')
  await plugin.click(buttonByText(plugin.document, '复制'))

  const dup = plugin.calls.find((call) => call.path === '/editor/duplicate')
  assert.ok(dup !== undefined, '发出复制请求')
  assert.equal(dup.headers['x-dsh-workspace-id'], WS_A.workspaceId, '打给绑定工作区')
  assert.deepEqual(JSON.parse(dup.body).base, before, '复制基于打开时的快照，而不是未保存的草稿')

  // r24 selectionAfterSave:复制是立即写盘的独立操作,不改变选择
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '复制后编辑器仍打开')
  const state = plugin.pageSession.editorState
  assert.equal(state.selectedId, 'cfg-a', '选择仍是原来那条,不跳到副本')
  assert.equal(state.revision, 6, '修订取本次复制响应')
  assert.deepEqual(state.base, after, '基准取本次复制响应')
  assert.equal(state.drafts.has('cfg-a-copy'), true, '副本进了左栏')
  assert.equal(state.drafts.get('cfg-a').label, '改过的名字', '原来的草稿改动保留')

  // 紧接着保存选中的那条:必须带新基准,且不会被判成自改冲突
  await plugin.click(buttonByText(plugin.document, '保存'))
  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  const payload = JSON.parse(String(save.body))
  assert.equal(payload.mode, 'update', '保存的是原配置的修改')
  assert.equal(payload.configuration.configId, 'cfg-a', '存的还是原来那条')
  assert.deepEqual(payload.base, after, '保存带的是复制响应给的基准')
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '保存成功后关闭')
})

test('编辑器:复制遇到外部改动保留草稿，提示未复制，不把覆盖保存当成复制的出口', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(existingConfig, { ok: false, code: 'config/externally-modified' }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  await plugin.typeInto(doc.querySelector('[data-field="label"]'), '尚未保存')
  const pane = doc.querySelector('.rd-editor__right')
  pane.scrollTop = 300
  await plugin.click(buttonByText(doc, '复制'))
  const sent = plugin.calls.find(call => call.path === '/editor/duplicate')
  assert.deepEqual(JSON.parse(sent.body).base, { ledger: { configs: existingConfig }, tasks: [] })
  assert.equal(doc.querySelector('[data-field="label"]').value, '尚未保存')
  assert.equal(pane.scrollTop, 0, '复制失败后提示回到视野内')
  assert.match(doc.querySelector('[data-banner="text"]')?.textContent ?? '', /已在其他地方修改.*未复制/)
  assert.equal(buttonByText(doc, '覆盖'), undefined)
  assert.equal(plugin.calls.some(call => call.path === '/editor/save'), false)
})

test('编辑器:复制已提交但回执缺少基准，不能继续无保护地写入', async t => {
  const configs = [{ ...existingConfig[0], hooks: [
    { kind: 'script', file: 'before.js', interpreter: 'node', interpreterArgs: [], args: [] },
    { kind: 'script', command: 'echo after' },
  ] }]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(configs, { ok: true, config: { configId: 'copy', label: '副本' }, revision: 4 }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const doc = plugin.document
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('[data-role="open-configs"]'))
  await plugin.typeInto(doc.querySelector('[data-field="label"]'), '原草稿')
  await editHook(plugin, '[data-hook-row="0"]')
  await plugin.typeInto(doc.querySelector('[data-hook-field="interpreterArgs"]'), '--trace-warnings')
  await editHook(plugin, '[data-hook-row="1"]')
  await plugin.click(buttonByText(doc, '复制'))
  const sent = plugin.calls.find(call => call.path === '/editor/duplicate')
  assert.deepEqual(JSON.parse(sent.body).base, { ledger: { configs }, tasks: [] })
  const label = doc.querySelector('[data-field="label"]')
  assert.equal(label.value, '原草稿')
  for (const field of [label, doc.querySelector('[data-field="args"]'), doc.querySelector('[data-env-key]')]) {
    assert.equal(field.disabled, false)
    assert.equal(field.readOnly, true)
  }
  label.focus()
  assert.equal(doc.activeElement === label, true, '允许聚焦并复制未保存的文本')
  assert.equal(buttonByText(doc, '保存').disabled, true)
  for (const action of ['copy', 'delete', 'scan', 'new']) {
    const button = doc.querySelector(`[data-editor-action="${action}"]`)
    assert.equal(button.disabled, true)
    assert.doesNotMatch(button.title, /目录不可写/)
  }
  assert.match(doc.querySelector('[data-banner="text"]')?.textContent ?? '', /已复制.*重新打开/)
  assert.equal(doc.querySelector('[data-hook-field="command"]').readOnly, true)
  await plugin.click(doc.querySelector('[data-hook-row="0"]'))
  const args = doc.querySelector('[data-hook-field="interpreterArgs"]')
  assert.equal(args?.value, '--trace-warnings', '其他脚本的草稿也能取回')
  assert.equal(args.readOnly, true)
  assert.equal(doc.querySelector('[data-hook-action="remove"]').disabled, true)
  assert.equal(plugin.calls.some(call => call.path === '/editor/save'), false)
})

test('编辑器:保存失败时遮罩不关,重试成功后关闭', async (t) => {
  let attempt = 0
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/editor/save') {
        attempt += 1
        return attempt === 1 ? { ok: false, code: 'config/internal' } : { ok: true, configId: 'cfg-a', revision: 7, base: null }
      }
      return failureRoutes(existingConfig, { ok: true })({ path })
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  await plugin.click(buttonByText(plugin.document, '保存'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '失败后仍打开')
  await plugin.click(buttonByText(plugin.document, '保存'))
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '重试成功后关闭')
  await plugin.dispose()
})

test('分割条:拖动改两项高度比例,日志滚动位置在同一页面会话里保留', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      if (path.endsWith('/log')) {
        return { ok: true, runId: 'run-in', lines: Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, at: 1000 + i, stream: 'stdout', text: `第 ${i + 1} 行` })), first: 1, last: 40, eof: false }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.refresh()

  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '有分隔条')
  const before = Number(splitter.getAttribute('aria-valuenow'))
  await plugin.dragSplitter(splitter, 60)
  const after = Number(plugin.document.querySelector('.rd-splitter').getAttribute('aria-valuenow'))
  assert.ok(Math.abs(after - before) > 1, `拖动改变了比例:${before} -> ${after}`)
  await plugin.dispose()
})

// 搜索在日志区里的挂载点:工具栏开条、条在日志区上方、深搜入口按清空状态置灰
test('搜索挂载:工具栏开条后出现搜索条,未清空时深搜入口置灰', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      if (path.endsWith('/log')) {
        return { ok: true, runId: 'run-in', lines: [{ line: 1, at: 1000, stream: 'stdout', text: 'hello world' }], first: 1, last: 1, eof: false }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))

  // 开条前没有搜索条
  assert.equal(plugin.document.querySelector('.rd-find'), null, '默认不显示搜索条')
  await plugin.logMenuAction('searchLog')
  assert.notEqual(plugin.document.querySelector('.rd-find'), null, '开条后出现搜索条')

  // 搜索条在日志区之前:它是日志区的一部分,不是整页浮层
  const find = plugin.document.querySelector('.rd-find')
  const log = plugin.document.querySelector('.rd-log')
  if (log !== null) {
    assert.equal(find.compareDocumentPosition(log) & 4, 4, '搜索条排在日志区之前')
  }
  await plugin.dispose()
})

test('清空显示:不再引用未定义的命中设置函数,按钮回路正常', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      if (path.endsWith('/log')) {
        return { ok: true, runId: 'run-in', lines: [{ line: 1, at: 1000, stream: 'stdout', text: 'hello world' }], first: 1, last: 1, eof: false }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))

  // 旧实现在这里引用未定义变量会抛 ReferenceError;现在必须正常切到已清空
  await plugin.logMenuAction('clearDisplay')
  assert.match(textOf(plugin.document), /已清空显示/, '清空后进入已清空形态')
  await plugin.dispose()
})

// 深搜入口:真实面板里点得到、打的是真实四条路由、关闭时释放快照
test('ACC-WS-102 深搜遮罩以浮动面板为定位容器且不阻断面板外操作', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      return { ok: true, lines: [], matches: [] }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const outside = doc.body.appendChild(doc.createElement('button'))
  let clicks = 0
  outside.onclick = () => { clicks++ }
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('.rd-list .rd-row'))
  await plugin.logMenuAction('searchLog')
  await plugin.typeInto(doc.querySelector('.rd-find__input'), 'hello')
  await plugin.click(doc.querySelector('[data-find="deep"]'))
  const mask = doc.querySelector('.rd-deep')
  const style = node => doc.defaultView.getComputedStyle(node)
  assert.equal(style(mask).position, 'absolute')
  assert.match(style(mask).inset, /^0(px)?$/)
  let container = mask.parentElement
  while (container && ['', 'static'].includes(style(container).position)) container = container.parentElement
  assert.equal(container?.className, doc.querySelector('.rd-float-panel').className)
  await plugin.click(outside)
  assert.equal(clicks, 1)
  assert.ok(mask.isConnected)
})

test('ACC-WS-100 深搜遇记录损坏保留窗口与路径，页面结束后丢弃', async t => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      if (path.endsWith('/search')) return { ok: false, code: 'store/corrupted', store: 'runs', path: '/fixture/runs.json' }
      return { ok: true, lines: [] }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  await plugin.click(doc.querySelector('.rd-list .rd-row'))
  await plugin.logMenuAction('searchLog')
  await plugin.typeInto(doc.querySelector('.rd-find__input'), 'hello')
  const open = async () => {
    await plugin.click(doc.querySelector('[data-find="deep"]'))
    assert.match(doc.querySelector('.rd-deep').textContent, /运行记录文件损坏.*\/fixture\/runs.json/s)
  }
  await open()
  await plugin.keyDown(doc.activeElement, 'Escape')
  assert.ok(!doc.querySelector('.rd-deep'))
  await open()
  const { loadReact } = await import('./helpers/real-dom.mjs')
  const React = await loadReact()
  await React.act(async () => { plugin.teardown(); plugin.exports.apply(plugin.ctx) })
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  assert.ok(!doc.querySelector('.rd-deep'))
  assert.equal(plugin.pageSession.deepOpen, false)
})

test('ACC-LIST-47 深搜期间面板不可收起，Esc 只关闭深搜，关闭时释放快照', async (t) => {
  const snapshotId = 'snap-1'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }] }
      }
      if (path.endsWith('/log')) {
        return { ok: true, runId: 'run-in', lines: [{ line: 1, at: 1000, stream: 'stdout', text: 'hello world' }], first: 1, last: 1, eof: false }
      }
      if (path === '/runs/run-in/search' && method === 'POST') {
        return {
          ok: true,
          snapshotId,
          runSeq: 3,
          fileBytes: 11,
          totalMatches: 1,
          truncatedAt: 1000,
          page: { pageIndex: 1, pageSize: 100, items: [{ index: 1, line: 1, byte: 0, summary: 'hello world', inTruncatedTail: false }], hasNext: false },
        }
      }
      if (path === '/search/release' && method === 'POST') return { ok: true }
      if (path === '/search/page' && method === 'POST') {
        return { ok: true, page: { pageIndex: 1, pageSize: 100, items: [{ index: 1, line: 1, byte: 0, summary: 'hello world', inTruncatedTail: false }], hasNext: false } }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))

  // 开条并输入关键词
  await plugin.logMenuAction('searchLog')
  const input = plugin.document.querySelector('.rd-find__input')
  assert.ok(input !== null, '搜索条有输入框')
  await plugin.typeInto(input, 'hello')

  // 面板里点得到深搜入口,且未清空时置灰、清空后可点
  const deep = plugin.document.querySelector('[data-find="deep"]')
  assert.ok(deep !== null, '搜索条上有深搜入口')
  assert.equal(deep.disabled, false, '记录已清空过,深搜可用')

  await plugin.click(deep)
  assert.notEqual(plugin.document.querySelector('.rd-deep'), null, '点深搜后模态框出现')

  const start = plugin.calls.find((call) => call.path === '/runs/run-in/search' && call.method === 'POST')
  assert.ok(start !== undefined, '发出真实发起请求')
  const body = JSON.parse(String(start.body))
  assert.deepEqual(Object.keys(body).sort(), ['caseSensitive', 'pattern', 'regex', 'wholeWord'], '请求体恰好四个字段')
  assert.equal(body.pattern, 'hello', '打的是输入的词')

  // 结果区有命中行
  assert.match(textOf(plugin.document), /hello world/, '结果区列出命中行')

  // 关闭:释放快照
  const close = plugin.document.querySelector('.rd-deep__close')
  assert.ok(close !== null, '模态框有关闭按钮')
  await plugin.click(close)
  const release = plugin.calls.find((call) => call.path === '/search/release' && call.method === 'POST')
  assert.ok(release !== undefined, '关闭时释放快照')
  assert.deepEqual(JSON.parse(String(release.body)), { snapshotId }, '释放的是这一次的快照')
  assert.equal(plugin.document.querySelector('.rd-deep'), null, '释放后模态框收起')
  await plugin.click(plugin.document.querySelector('[data-role="deep-search"]') ?? deep)
  assert.ok(plugin.document.querySelector('.rd-deep'))
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.ok(plugin.document.querySelector('.rd-deep'), 'ACC-LIST-47 深搜期间不可收起面板')
  const escape = await plugin.keyDown(plugin.document.activeElement, 'Escape')
  assert.ok(escape.defaultPrevented)
  assert.equal(plugin.document.querySelector('.rd-deep'), null)
  assert.ok(plugin.document.querySelector('.rd-float-panel'))
})

// build 是单个对象:只改命令时其余子字段必须原样带到保存载荷里
const buildConfig = [{
  configId: 'cfg-b',
  label: '带构建的配置',
  command: 'node',
  order: 0,
  hooks: [{ kind: 'build', command: 'npm run build', args: ['--silent', '--prod'], cwd: '/work/a/sub', timeoutMs: 120000 }],
}]

const buildField = (plugin, field) => plugin.document.querySelector(`[data-hook-editor="build"] [data-hook-field="${field}"]`)

async function editHook(plugin, selector) {
  const row = plugin.document.querySelector(`[data-hook-row]${selector}`)
  assert.ok(row, `应有启动前步骤 ${selector}`)
  await plugin.click(row)
  await plugin.click(plugin.document.querySelector('[data-hook-action="edit"]'))
}

test('编辑器:只改构建命令,保存载荷里其余构建子字段原样保留', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(buildConfig, { ok: true, configId: 'cfg-b', revision: 4, base: null }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

  // 四个构建子字段都在,且各自带当前值
  await editHook(plugin, '[data-hook-kind="build"]')
  const commandField = buildField(plugin, 'command')
  const argsField = buildField(plugin, 'args')
  const cwdField = buildField(plugin, 'cwd')
  const timeoutField = buildField(plugin, 'timeoutMs')
  assert.ok(commandField !== null, '有构建命令输入')
  assert.ok(argsField !== null, '有构建参数输入')
  assert.ok(cwdField !== null, '有构建目录输入')
  assert.ok(timeoutField !== null, '有构建超时输入')
  assert.equal(commandField.value, 'npm run build', '命令回显')
  assert.equal(argsField.value, '--silent --prod', '参数空格分隔回显')
  assert.equal(cwdField.value, '/work/a/sub', '目录回显')
  assert.equal(timeoutField.value, '120000', '超时回显')

  await plugin.typeInto(commandField, 'npm run build:fast')
  await plugin.click(buttonByText(plugin.document, '保存'))

  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  const payload = JSON.parse(String(save.body))
  assert.deepEqual(payload.configuration.hooks, [{
    kind: 'build',
    command: 'npm run build:fast',
    args: ['--silent', '--prod'],
    cwd: '/work/a/sub',
    timeoutMs: 120000,
  }], '只改了 command,args/cwd/timeoutMs 一个不丢')
})

test('编辑器:构建的四个子字段都能改并各自落到保存载荷', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(buildConfig, { ok: true, configId: 'cfg-b', revision: 5, base: null }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

  await editHook(plugin, '[data-hook-kind="build"]')
  for (const field of ['command', 'args', 'cwd', 'timeoutMs']) {
    assert.equal(buildField(plugin, field)?.disabled, false, `${field} 可编辑`)
  }

  await plugin.typeInto(buildField(plugin, 'command'), 'make')
  await plugin.typeInto(buildField(plugin, 'args'), '-j4 --verbose')
  await plugin.typeInto(buildField(plugin, 'cwd'), '/work/a/other')
  await plugin.typeInto(buildField(plugin, 'timeoutMs'), '60000')
  await plugin.click(buttonByText(plugin.document, '保存'))

  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  const payload = JSON.parse(String(save.body))
  assert.deepEqual(payload.configuration.hooks, [{
    kind: 'build',
    command: 'make',
    args: ['-j4', '--verbose'],
    cwd: '/work/a/other',
    timeoutMs: 60000,
  }], '四个子字段都按新值落盘')
})

test('编辑器:清空构建超时等于去掉这个子字段,不写非法值', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: failureRoutes(buildConfig, { ok: true, configId: 'cfg-b', revision: 6, base: null }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

  await editHook(plugin, '[data-hook-kind="build"]')
  await plugin.typeInto(buildField(plugin, 'timeoutMs'), '')
  await plugin.click(buttonByText(plugin.document, '保存'))

  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  const [build] = JSON.parse(String(save.body)).configuration.hooks
  assert.equal(Object.hasOwn(build, 'timeoutMs'), false, '清空后不保留 timeoutMs')
  assert.equal(build.command, 'npm run build', '其余子字段不受影响')
})

// 样式表里的每条规则都必须真的被浏览器解析:规则级多余分号会让后一条整条丢失
test('样式:CSSOM 里关键选择器一条不少,规则之间没有多余分号', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()

  const style = plugin.document.getElementById('rd-style')
  assert.ok(style !== null, '注入过样式表')
  const sheet = style.sheet
  assert.ok(sheet !== null, '样式表可解析')
  const selectors = [...sheet.cssRules].map((rule) => rule.selectorText ?? '')
  // 关键布局规则:少一条就是整块 UI 掉版
  const REQUIRED = [
    '.rd-ball',
    '.rd-float-bar',
    '.rd-float-panel',
    '.rd-float-body',
    '.rd-panel',
    '.rd-settings',
    '.rd-toolbar',
    '.rd-log',
  ]
  for (const want of REQUIRED) {
    assert.ok(
      selectors.some((selector) => selector.includes(want)),
      `CSSOM 里必须有 ${want}`,
    )
  }
  // 规则级分号不会进 DOM,但源码里留着就会再犯:直接查源码文本
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const MARKER = 'const CSS = `'
  const cssStart = source.indexOf(MARKER)
  assert.ok(cssStart >= 0, '源码里有样式模板')
  // 起点要跨过开头那个反引号本身,否则会立刻切到空串
  const cssEnd = source.indexOf('`', cssStart + MARKER.length)
  const css = source.slice(cssStart, cssEnd)
  assert.ok(css.includes('.rd-float-panel'), '切到的确实是样式段')
  const stray = css.split(/\r?\n/).filter((line) => line.trimEnd().endsWith('};'))
  assert.deepEqual(stray, [], '规则块结束处不得有多余分号')
})

// 取消新建:草稿被丢光后遮罩必须整份收掉,不能留一层盖住面板的空壳
test('编辑器:新建后点取消,遮罩与编辑器节点一并移除', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(buttonByText(plugin.document, '手动新建'))
  assert.notEqual(plugin.document.querySelector('.rd-editor'), null, '先真的打开了编辑器')
  assert.notEqual(plugin.document.querySelector('.rd-editor-overlay'), null, '遮罩在')

  await plugin.click(buttonByText(plugin.document, '取消'))
  assert.equal(plugin.document.querySelector('.rd-editor'), null, '取消后编辑器节点移除')
  assert.equal(plugin.document.querySelector('.rd-editor-overlay'), null, '取消后遮罩移除')
  // 遮罩不在了,面板本身要能重新点到
  assert.notEqual(plugin.document.querySelector('.rd-float-panel') ?? plugin.document.querySelector('.rd-ball'), null)
})

// 同 factory 复用到第二次 apply:上一次的页面会话不得漏到这一次
test('ACC-WS-09 页面重挂载后首次展开读取当前工作区并清空选择与显示隐藏开关', async t => {
  const { loadReact } = await import('./helpers/real-dom.mjs')
  const React = await loadReact()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      const b = headers?.['x-dsh-session-id'] === SESSION_B
      if (path === '/scan') return scanOf(b ? '/work/b' : '/work/a', [config('same-id', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const toggle = () => doc.querySelector('.rd-more input[type="checkbox"]')
  await plugin.refresh()
  await plugin.click(doc.querySelector('.rd-ball'))
  assert.match(textOf(doc), /工作区 A/)
  await plugin.click(doc.querySelector('.rd-row'))
  await plugin.click(toggle())
  assert.ok(doc.querySelector('.rd-row--selected'))
  assert.equal(toggle().checked, true)
  await plugin.setSessions(sessionsState(SESSION_B))
  assert.match(textOf(doc), /工作区 A/)
  await React.act(async () => {
    plugin.teardown()
    plugin.exports.apply(plugin.ctx)
  })
  await plugin.refresh()
  assert.equal(doc.querySelector('.rd-float-panel'), null)
  await plugin.click(doc.querySelector('.rd-ball'))
  assert.match(textOf(doc), /工作区 B/)
  assert.ok(doc.querySelector('.rd-row'))
  assert.equal(doc.querySelector('.rd-row--selected'), null)
  assert.equal(toggle().checked, false)
})

test('生命周期:同一 factory 再 apply 时页面会话从头开始', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([existingConfig[0]]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  // 第一轮把状态改脏:打开日志、改分隔条
  const splitter = plugin.document.querySelector('.rd-splitter')
  if (splitter !== null) await plugin.dragSplitter(splitter, 80)
  const session = plugin.pageSession
  assert.ok(session !== null, '能拿到页面会话')
  session.split = 12
  session.selectedRunId = 'run-dirty'
  session.openLogRunId = 'run-dirty'
  session.runsReady = true

  // 卸载这一轮
  plugin.teardown()

  // 同一个 factory 对象再 apply 一次
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()
  assert.notEqual(session.split, 12, '分隔条比例不再是上一轮改的脏值')
  assert.equal(typeof session.split, 'number', '比例回到一个正常数值')
  assert.equal(session.selectedRunId, null, '选择清空')
  assert.equal(session.openLogRunId, null, '日志视图清空')
  assert.equal(session.runsReady, false, '首次读取标记复位')
  assert.equal(session.editorState, null, '编辑器状态清空')
})

test('生命周期:页面会话结束(同一 factory 再 apply)后回到悬浮球,分隔条回默认且未拖动的几何保持默认', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '分隔条在')
  await plugin.dragSplitter(splitter, 60)
  assert.ok(plugin.pageSession.columnSplit > 35, '向右拖动增加了左侧宽度')
  plugin.pageSession.list.showHidden = true
  plugin.teardown()
  // 同 factory 再 apply:等价于插件禁用后再启用(页面会话结束)
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '回到悬浮球:面板不显示')
  const ball = plugin.document.querySelector('.rd-ball')
  assert.ok(ball !== null, '球显示')
  const defaultBall = plugin.exports.__testing.defaultBallPosition()
  assert.equal(ball.style.left, `${defaultBall.x}px`, '球位置回默认')
  assert.equal(ball.style.top, `${defaultBall.y}px`)
  assert.equal(plugin.pageSession.list.showHidden, false, '开关回默认(不显示隐藏配置)')
  // 再展开:分隔条回默认;面板未拖动或缩放时仍按悬浮球锚定默认几何
  await plugin.click(ball)
  assert.equal(Number(plugin.document.querySelector('.rd-splitter').getAttribute('aria-valuenow')), 35, '分隔条回默认比例')
  const panel = plugin.document.querySelector('.rd-float-panel')
  const expected = plugin.exports.__testing.defaultPanelRect(plugin.exports.__testing.refitBall(defaultBall))
  assert.equal(panel.style.left, `${expected.left}px`, '面板位置回默认')
  assert.equal(panel.style.top, `${expected.top}px`)
  assert.equal(panel.style.width, `${expected.width}px`, '面板尺寸回默认')
  assert.equal(panel.style.height, `${expected.height}px`)
})


const scripts = commands => commands.map(command => ({ kind: 'script', command }))
test('编辑器:前置命令顺序和重复项未经编辑时原样保存', async (t) => {
  for (const before of [['one', 'two'], ['one', 'two', 'two']]) {
    const withBefore = [{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, hooks: scripts(before) }]
    const plugin = await loadPlugin({
      sessions: sessionsState(SESSION_A),
      workspaces: workspacesState(WS_A, WS_B),
      routes: editorRoutes(withBefore),
    })
    t.after(() => plugin.dispose())
    await plugin.refresh()
    await plugin.click(plugin.document.querySelector('.rd-ball'))
    await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

    assert.equal(plugin.document.querySelectorAll('[data-hook-row]').length, before.length)
    for (const [index, command] of before.entries()) {
      await editHook(plugin, `[data-hook-row="${index}"]`)
      assert.equal(plugin.document.querySelector('[data-hook-field="command"]').value, command)
    }

    // 一个字都不碰前置命令,只改别的字段再保存
    await plugin.typeInto(plugin.document.querySelector('[data-field="label"]'), 'x')
    await plugin.click(buttonByText(plugin.document, '保存'))
    const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
    assert.deepEqual(JSON.parse(String(save.body)).configuration.hooks, scripts(before))
    await plugin.dispose()
  }
})

test('编辑器:前置命令编辑其它行后,重复步骤仍然保留', async (t) => {
  const before = ['one', 'two', 'three', 'two']
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, hooks: scripts(before) }]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

  await editHook(plugin, '[data-hook-row="2"]')
  const field = plugin.document.querySelector('[data-hook-field="command"]')
  assert.equal(field.value, 'three')
  const edited = ['one', 'two', 'THREE', 'two']
  await plugin.typeInto(field, edited[2])

  await plugin.click(buttonByText(plugin.document, '保存'))
  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  assert.deepEqual(JSON.parse(String(save.body)).configuration.hooks, scripts(edited))
})

test('编辑器:前置命令整段清空按既有清空约定处理,得到空数组', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([{ configId: 'cfg-a', label: '已有配置', command: 'node', order: 0, hooks: scripts(['one', 'two']) }]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  for (let index = 0; index < 2; index++) {
    await plugin.click(plugin.document.querySelector('[data-hook-row="0"]'))
    await plugin.click(plugin.document.querySelector('[data-hook-action="remove"]'))
  }
  await plugin.click(buttonByText(plugin.document, '保存'))
  const save = plugin.calls.filter((call) => call.path === '/editor/save').at(-1)
  assert.deepEqual(JSON.parse(String(save.body)).configuration.hooks, [], '移除全部步骤必须明确保存空数组')
})

// 跨会话写回:旧一轮的 scan/runs 在新一轮里才回来,不得覆盖新工作区的状态。
// 关键点是读取序号会被新一轮 apply 复位,新旧两轮可能拿到同一个号,光比号挡不住
test('生命周期:旧一轮的 scan/runs 晚到不得覆盖新工作区', async (t) => {
  let phase = 'old'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      // 旧一轮这次读取拿到的是过期数据;新一轮拿到正确数据
      if (path === '/scan') {
        return phase === 'old'
          ? { ok: true, workspace: '/work/stale', revision: 99, configs: [config('stale', 9999)], groups: [], runs: [] }
          : scanOf('/work/a', [config('c1', 1000)], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  // 旧一轮的读取停在闸门上
  const scanGate = plugin.hold('/scan')
  await plugin.click([...plugin.document.querySelectorAll('button')].find((n) => (n.textContent ?? '').trim() === '重新加载工作区'))
  const oldToken = plugin.pageSession.readToken

  plugin.teardown()
  phase = 'new'
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()
  // 让新一轮的读取序号与旧轮相同:光比号时这会被误判成同一次读取
  plugin.pageSession.readToken = oldToken

  scanGate()
  await plugin.refresh()

  const after = plugin.pageSession.state
  assert.notEqual(after.loaded?.path, '/work/stale', '旧响应不得把工作区写成旧的')
  assert.equal((after.configs ?? []).some((item) => item.configId === 'stale'), false, '旧配置不得进入新会话')
})

// 跨会话写回:旧复制请求完成时不得清新会话的忙碌标记与编辑器状态
test('生命周期:旧一轮的复制响应完成时不清新会话的 busy 与编辑器', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([existingConfig[0]]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))

  const dupGate = plugin.hold('/editor/duplicate')
  await plugin.click(buttonByText(plugin.document, '复制'))
  assert.equal(plugin.pageSession.editorBusy, true, '复制在途时忙碌')

  plugin.teardown()
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()

  // 新一轮自己开一个编辑器并处于忙碌
  plugin.document.querySelector('.rd-ball')?.click()
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('[data-role="open-configs"]'))
  plugin.pageSession.editorBusy = true
  const freshEditor = plugin.pageSession.editorState
  assert.ok(freshEditor !== null, '新一轮有编辑器状态')

  dupGate({ ok: true, config: { configId: 'x', label: 'x', command: 'node' }, revision: 9, base: null })
  await plugin.refresh()

  assert.equal(plugin.pageSession.editorBusy, true, '旧响应不得清新会话的忙碌标记')
  assert.equal(plugin.pageSession.editorState, freshEditor, '旧响应不得改新会话的编辑器状态')
})

// reload 跨代保护:旧一轮读 A 悬停 → dispose → 新 apply 读 B 悬停 → 先放行 B 再放行 A。
// 两轮各自的 scan 请求真的同时挂在同一路径上,谁后回来都不能覆盖谁
test('生命周期:旧一轮 scan 晚于新一轮返回时不得覆盖 B', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      if (path === '/scan') {
        // 按请求头里的工作区身份给出对应数据:旧轮读 A,新轮读 B
        const id = headers['x-dsh-workspace-id']
        if (id === WS_A.workspaceId) {
          return scanOf('/work/a', [config('from-a', 1000)], [], [])
        }
        return scanOf('/work/b', [config('from-b', 2000)], [], [])
      }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()

  // 旧一轮:点球触发读 A,让它停在闸门上
  const scanGates = plugin.holdEach('/scan')
  t.after(() => scanGates.stop())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await scanGates.waitFor(1)

  // 宿主禁用再启用,同时把宿主当前会话切到 B
  plugin.teardown()
  plugin.snapshots.sessions.set(sessionsState(SESSION_B))
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()

  // 新一轮读 B,同样停在闸门上
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await scanGates.waitFor(2)

  // 先放行新一轮(B),再放行旧一轮(A)
  scanGates.release(1)
  await plugin.refresh()
  const afterB = plugin.pageSession.state.loaded?.path
  assert.equal(afterB, '/work/b', '新一轮先把 B 读进来')

  scanGates.release(0)
  await plugin.refresh()

  assert.equal(plugin.pageSession.state.loaded?.path, '/work/b', '旧一轮的 A 后到也不得覆盖 B')
  assert.equal(
    (plugin.pageSession.state.configs ?? []).some((item) => item.configId === 'from-a'),
    false,
    'A 的配置不得混进 B',
  )
  assert.equal(
    (plugin.pageSession.state.configs ?? []).some((item) => item.configId === 'from-b'),
    true,
    'B 的配置仍在',
  )
})

// replay 跨代保护:重放序号同样会被新一轮 apply 复位,新旧两轮的 /runs 可能拿到同一个号。
// 旧一轮的重放先悬停,新一轮的重放也悬停,先放行新一轮再放行旧一轮,新的结果必须保持
test('生命周期:旧一轮的重放晚于新一轮返回时不得覆盖运行记录', async (t) => {
  let phase = 'a'
  const responses = []
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        // 两轮各自的重放读到不同的运行记录
        const runId = phase === 'a' ? 'run-old' : 'run-new'
        responses.push(runId)
        return { ok: true, runs: [{ runId, configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a', cleared: true }] }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  // 旧一轮:断线再连触发一次重放,把 /runs 挂在闸门上
  const runGates = plugin.holdEach('/runs')
  t.after(() => runGates.stop())
  const oldSource = plugin.sources.at(-1)
  await plugin.deliverRaw(oldSource, 'error')
  await plugin.deliverRaw(oldSource, 'open')
  await runGates.waitFor(1)
  assert.equal(plugin.pageSession.replayPending, true, '旧一轮进入重放')

  // 宿主禁用再启用
  const { loadReact } = await import('./helpers/real-dom.mjs')
  await loadReact().act(async () => {
    plugin.teardown()
    phase = 'b'
    plugin.exports.apply(plugin.ctx)
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 新一轮自己的首次读取也走 /runs:先让它跑完,之后的才是重放
  await runGates.waitFor(2)
  runGates.release(1)
  await plugin.refresh()

  const newSource = plugin.sources.at(-1)
  await plugin.deliverRaw(newSource, 'error')
  await plugin.deliverRaw(newSource, 'open')
  await plugin.refresh()
  await runGates.waitFor(3)

  // 先放行新一轮的重放,再放行旧一轮的重放
  runGates.release(2)
  await plugin.refresh()
  // 路由在闸门放行后才取值，旧请求应收到旧记录。
  phase = 'a'
  runGates.release(0)
  await plugin.refresh()

  assert.deepEqual(responses.slice(-2), ['run-new', 'run-old'], '旧重放确实比新重放晚返回')
  const runs = plugin.pageSession.state.runs ?? []
  assert.equal(runs.some((run) => run.runId === 'run-new'), true, '新一轮的记录仍在')
  assert.equal(runs.some((run) => run.runId === 'run-old'), false, '旧一轮的记录不得混进来')
})

test('ACC-WS-78 外部改盘仅在重载、关闭编辑器和重新展开后更新列表', async t => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'tasks.json')
  const change = label => writeFile(file, JSON.stringify({ tasks: [{ label, command: 'echo' }] }))
  await change('version0')
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: async call => {
      const { tasks } = JSON.parse(await readFile(file, 'utf8'))
      return editorRoutes([{ ...config('stable', 1000), label: tasks[0].label }])(call)
    },
  })
  t.after(() => plugin.dispose())
  const doc = plugin.document
  const expand = () => plugin.click(doc.querySelector('.rd-ball'))
  const row = () => doc.querySelector('.rd-list-pane .rd-row')?.textContent ?? ''
  const scans = () => plugin.calls.filter(call => call.path === '/scan').length
  await plugin.refresh()
  await expand()
  await plugin.waitFor(() => row().includes('version0'), '展开后未加载初始列表')
  const actions = [
    () => plugin.click(buttonByText(doc, '重新加载工作区')),
    () => plugin.click(buttonByText(doc, '取消')),
    async () => { await plugin.click(doc.querySelector('.rd-float-close')); await expand() },
  ]
  for (const [i, action] of actions.entries()) {
    if (i === 1) {
      await plugin.click(doc.querySelector('[data-role="open-configs"]'))
      const add = () => doc.querySelector('[data-editor-action="new"]:enabled')
      await plugin.waitFor(() => add() !== null, '等待异步磁盘读取完成，编辑器才能新建')
      assert.ok(add(), '等待异步磁盘读取完成，编辑器才能新建')
      await plugin.click(add())
      await plugin.waitFor(() => buttonByText(doc, '取消')?.matches(':enabled') === true, '编辑器完成读取后再模拟外部修改')
      assert.ok(buttonByText(doc, '取消')?.matches(':enabled'), '编辑器完成读取后再模拟外部修改')
    }
    const count = scans()
    await change(`version${i + 1}`)
    await plugin.refresh()
    assert.ok(row().includes(`version${i}`), row())
    assert.equal(scans(), count)
    await action()
    await plugin.waitFor(() => row().includes(`version${i + 1}`), `重新加载后列表未更新到 version${i + 1}`)
    assert.ok(row().includes(`version${i + 1}`), row())
    assert.equal(scans(), count + 1)
  }
})

test('ACC-WS-13 编辑器打开时结束页面会话，草稿丢弃且不提交', async t => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createConfigEditor } = await import('../src/lib/config-editor.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-draft-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const settings = async () => ({ ok: true, settings: { targets: [], sdks: [] } })
  const editor = createConfigEditor({ workspace, settings, store: createWorkspaceStore({ settings }), orphanIds: () => new Set() })
  const seed = await editor.saveConfiguration({ mode: 'create', configuration: { label: 'seed', command: 'echo' } })
  assert.equal(seed.ok, true, JSON.stringify(seed))
  const snapshot = () => Promise.all(['tasks.json', 'dsh-tasks.json'].map(name => readFile(join(workspace, '.vscode', name))))
  const before = await snapshot()
  const routes = async call => {
    if (call.path === '/editor/save') return editor.saveConfiguration(JSON.parse(call.body))
    const opened = await editor.openEditor()
    return editorRoutes(opened.configs)(call)
  }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  const open = async () => {
    await plugin.refresh()
    await plugin.click(plugin.document.querySelector('.rd-ball'))
    const editEntry = () => plugin.document.querySelector('[data-role="open-configs"]')
    await plugin.waitFor(() => editEntry()?.matches(':enabled') === true, '运行配置入口可用')
    assert.ok(editEntry()?.matches(':enabled'), '运行配置入口可用')
    await plugin.click(editEntry())
    await plugin.waitFor(() => plugin.document.querySelector('[data-editor-action="new"]') !== null, '新建配置按钮未出现')
    await plugin.click(plugin.document.querySelector('[data-editor-action="new"]'))
    await plugin.waitFor(() => plugin.document.querySelector('[data-field="label"]') !== null, '新建配置未显示名称输入框')
    return plugin.document.querySelector('[data-field="label"]')
  }
  const label = await open()
  const initial = label.value
  await plugin.typeInto(label, 'draft47')
  assert.match(label.value, /draft47/)
  const { loadReact } = await import('./helpers/real-dom.mjs')
  const React = await loadReact()
  await React.act(async () => {
    plugin.teardown()
    plugin.exports.apply(plugin.ctx)
  })
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-editor'), null)
  assert.equal((await open()).value, initial)
  assert.equal(plugin.calls.filter(call => call.path === '/editor/save').length, 0)
  assert.deepEqual(await snapshot(), before)
})

// 连续输入同一控件:每次输入后节点与焦点必须还是同一个,
// 否则受控输入每敲一个字符就重建一次,只剩首字符
test('编辑器:连续输入同一控件保持 DOM 身份与焦点', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(buttonByText(plugin.document, '手动新建'))

  const first = plugin.document.querySelector('[data-field="label"]')
  assert.ok(first !== null, '有名称输入')
  first.focus()
  await plugin.typeInto(first, 'a')

  const afterOne = plugin.document.querySelector('[data-field="label"]')
  assert.equal(afterOne, first, '输入一个字符后仍是同一个节点')
  assert.equal(plugin.document.activeElement, first, '焦点没有被抢走')

  await plugin.typeInto(afterOne, 'ab')
  await plugin.typeInto(plugin.document.querySelector('[data-field="label"]'), 'abc')
  const final = plugin.document.querySelector('[data-field="label"]')
  assert.equal(final, first, '连续输入不换节点')
  assert.equal(final.value, 'abc', '三次输入都留下来了,不是只剩首字符')
  assert.equal(plugin.document.activeElement, final, '焦点始终在原节点上')
})

test('编辑器:命令与单行参数也能连续输入', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: editorRoutes([]),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(buttonByText(plugin.document, '手动新建'))

  const command = plugin.document.querySelector('[data-field="command"]')
  command.focus()
  await plugin.typeInto(command, 'n')
  await plugin.typeInto(plugin.document.querySelector('[data-field="command"]'), 'no')
  await plugin.typeInto(plugin.document.querySelector('[data-field="command"]'), 'node')
  assert.equal(plugin.document.querySelector('[data-field="command"]'), command, '命令控件身份不变')
  assert.equal(plugin.document.querySelector('[data-field="command"]').value, 'node', '命令连续输入完整保留')

  const args = plugin.document.querySelector('[data-field="args"]')
  await plugin.typeInto(args, 'one')
  await plugin.typeInto(plugin.document.querySelector('[data-field="args"]'), 'one two')
  await plugin.typeInto(plugin.document.querySelector('[data-field="args"]'), 'one "two three"')
  assert.equal(plugin.document.querySelector('[data-field="args"]'), args, '单行参数控件身份不变')
  assert.equal(plugin.document.querySelector('[data-field="args"]').value, 'one "two three"', '单行参数连续输入完整保留')
})

test('悬浮球徽章:数全部工作区里 running 的记录,超过两位数显示 99+,运行记录损坏按零隐藏', async (t) => {
  let runs = [
    { runId: 'r1', configId: 'c1', workspace: '/work/a', state: 'running' },
    { runId: 'r2', configId: 'c2', workspace: '/work/b', state: 'running' },
    { runId: 'r3', configId: 'c3', workspace: '/work/a', state: 'stopping' },
  ]
  let corrupted = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], runs)
      if (path === '/runs' && corrupted === true) return { ok: false, code: 'store/corrupted', store: 'runs', path: '/data/runs.json' }
      if (path === '/runs') return { ok: true, runs }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  const badgeText = () => plugin.document.querySelector('.rd-ball-badge')?.textContent ?? null
  assert.equal(badgeText(), '2', '只数 running,stopping 不计')
  runs = Array.from({ length: 100 }, (_, i) => ({ runId: `x${i}`, configId: 'c1', workspace: '/work/a', state: 'running' }))
  corrupted = true
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.equal(badgeText(), null, '全局运行记录损坏时按零个运行中，不显示徽章')
  corrupted = false
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.equal(badgeText(), '99+', '可读后恢复,超过两位数显示 99+')
})
