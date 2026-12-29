// 结束提示的挂载行为(需求第 2 节「结束提示」):隐藏配置的记录落终态时那一行消失,
// 给提示;同一条记录一轮只提示一次;离开终态时提示消失、再落终态照给;
// 「查看详情」切到那条记录并临时显示那一行。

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

const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  ...patch,
})

const stateFrame = (runId, runSeq, state, patch = {}) => ({
  kind: 'state',
  runId,
  runSeq,
  configId: 'c1',
  workspace: '/work/a',
  state,
  ...patch,
})

const openHidden = (runs) => loadPlugin({
  sessions: sessionsState(SESSION_A),
  workspaces: workspacesState(WS_A, WS_B),
  routes: ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], runs)
    if (path === '/runs') return { ok: true, runs }
    return { ok: true }
  },
})

const noticeTexts = (document) => [...document.querySelectorAll('[data-role="end-notice"]')].map((node) => node.textContent ?? '')
const rowOf = (document, runId) => [...document.querySelectorAll('.rd-list .rd-row')].find((node) => node.getAttribute('data-run-id') === runId) ?? null

test('结束提示:隐藏配置的记录落终态时那一行消失并给提示,同一条记录一轮只提示一次', async (t) => {
  const plugin = await openHidden([record('r1', 'c1', 'running')])
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'r1') !== null, '活动态行显示,不看隐藏开关')
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.equal(rowOf(plugin.document, 'r1'), null, '落终态后隐藏行收起')
  const texts = noticeTexts(plugin.document)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /「构建服务」已正常结束/, '提示写明配置名与结果')
  assert.ok(texts[0].includes('查看详情'), '带「查看详情」入口')
  // 同一 runId 再来一帧终态:不重复提示
  await plugin.emitFrame(stateFrame('r1', 3, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1, '同一条记录一轮只提示一次')
})

test('结束提示:计数通知先触发校准，随后到达的在线终态帧仍提示一次', async t => {
  const runs = [record('r1', 'c1', 'running')]
  const plugin = await openHidden(runs)
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  runs[0] = record('r1', 'c1', 'exited')
  await plugin.emitBus({ type: 'run-counts', ok: true, runs: [] })
  assert.equal(rowOf(plugin.document, 'r1'), null)
  assert.deepEqual(noticeTexts(plugin.document), [], '校准本身不补播提示')
  await plugin.emitFrame(stateFrame('r1', 1, 'exited'))
  await plugin.emitFrame(stateFrame('r1', 1, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1)
})

test('结束提示:记录离开已确认终态时提示消失,再落终态照给', async (t) => {
  const plugin = await openHidden([record('r1', 'c1', 'running')])
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1)
  // 再次运行:记录离开终态,提示立即丢,行回到活动态显示
  await plugin.emitFrame(stateFrame('r1', 3, 'running'))
  assert.deepEqual(noticeTexts(plugin.document), [], '离开终态时提示立即丢')
  assert.ok(rowOf(plugin.document, 'r1') !== null, '行回到活动态显示')
  // 第二轮落终态:再给一次
  await plugin.emitFrame(stateFrame('r1', 4, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1, '第二轮结束照给提示')
})

test('结束提示:不属于已加载工作区、或非隐藏配置的记录不给', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: false })], [], [record('r1', 'c1', 'running')])
      }
      if (path === '/runs') return { ok: true, runs: [record('r1', 'c1', 'running')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.deepEqual(noticeTexts(plugin.document), [], '非隐藏配置落终态后行仍在,不给提示')
})

test('结束提示:四条以上时只显示最新三条,其余收进「还有 N 条已结束」并可收起', async (t) => {
  const runs = ['r1', 'r2', 'r3', 'r4', 'r5'].map((runId) => record(runId, 'c1', 'running'))
  const plugin = await openHidden(runs)
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  for (let i = 0; i < runs.length; i += 1) await plugin.emitFrame(stateFrame(runs[i].runId, 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 3, '只显示最新三条')
  const more = plugin.document.querySelector('[data-role="end-notice-more"]')
  assert.ok(more !== null, '有收纳条')
  assert.equal(more.tagName, 'BUTTON')
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  assert.equal(more.textContent, '还有 2 条已结束')
  await plugin.click(more)
  assert.equal(noticeTexts(plugin.document).length, 5, '展开后全部显示')
  const less = plugin.document.querySelector('[data-role="end-notice-more"]')
  assert.equal(less.getAttribute('aria-expanded'), 'true')
  assert.equal(less.textContent, '收起')
  await plugin.click(less)
  assert.equal(noticeTexts(plugin.document).length, 3, '收起回到三条')
})

test('结束提示:点「查看详情」切到这条记录并临时显示那一行,提示随之移除', async (t) => {
  const plugin = await openHidden([record('r1', 'c1', 'running')])
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  const view = plugin.document.querySelector('[data-role="end-notice-view"]')
  assert.ok(view !== null, '提示带「查看详情」入口')
  await plugin.click(view)
  assert.deepEqual(noticeTexts(plugin.document), [], '提示随之移除')
  const row = rowOf(plugin.document, 'r1')
  assert.ok(row !== null, '选中的行临时显示出来')
  assert.equal(row.getAttribute('aria-selected'), 'true', '选择切到这条记录')
  assert.equal(plugin.exports.__testing.pageSession.selectedRunId, 'r1')
})

test('结束提示:重新读取丢弃已不成立的提示,且不补发', async (t) => {
  let runs = [record('r1', 'c1', 'running')]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], runs)
      if (path === '/runs') return { ok: true, runs }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1)
  // 记录被清理:下一次重新读取时该提示丢弃,不补发
  runs = []
  const reload = [...plugin.document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
  assert.ok(reload !== undefined, '有「重新加载工作区」')
  await plugin.click(reload)
  assert.deepEqual(noticeTexts(plugin.document), [], '重新读取丢弃已不成立的提示')
})

test('结束提示:显示在列表区顶部四类提示的最下面(计数类之下)', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        return { ...scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], [record('r1', 'c1', 'running')]), unownedTasks: ['用户任务'] }
      }
      if (path === '/runs') return { ok: true, runs: [record('r1', 'c1', 'running')] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  const count = plugin.document.querySelector('[data-role="unowned-tasks"]')
  const end = plugin.document.querySelector('[data-role="end-notice"]')
  assert.ok(count !== null && end !== null, '计数类与结束提示都在')
  const following = plugin.dom.window.Node.DOCUMENT_POSITION_FOLLOWING
  assert.equal((count.compareDocumentPosition(end) & following) === following, true, '结束提示在计数类之下')
})

test('结束提示:展开状态在重新读取时保留,展开期间新提示进最前', async (t) => {
  const records = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((runId) => record(runId, 'c1', 'running'))
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], records)
      if (path === '/runs') return { ok: true, runs: records }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  for (let i = 0; i < 5; i += 1) {
    await plugin.emitFrame(stateFrame(records[i].runId, 2, 'exited'))
    records[i] = { ...records[i], state: 'exited' }
  }
  assert.equal(noticeTexts(plugin.document).length, 3)
  await plugin.click(plugin.document.querySelector('[data-role="end-notice-more"]'))
  assert.equal(noticeTexts(plugin.document).length, 5, '展开后全部显示')
  // 展开期间新来的结束提示直接出现在展开列表最前面
  await plugin.emitFrame(stateFrame('r6', 2, 'exited'))
  records[5] = { ...records[5], state: 'exited' }
  const shown = [...plugin.document.querySelectorAll('[data-role="end-notice"]')].map((node) => node.getAttribute('data-run-id'))
  assert.equal(shown[0], 'r6', '新提示进最前')
  assert.equal(shown.length, 6, '展开期间不受三条上限')
  // 重新读取保留展开状态
  const reload = [...plugin.document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
  await plugin.click(reload)
  assert.equal(noticeTexts(plugin.document).length, 6, '重新读取后仍是展开的样子')
  assert.equal(plugin.document.querySelector('[data-role="end-notice-more"]')?.textContent, '收起')
})

test('结束提示:前端重连的重放不补发结束提示,并校正已不成立的提示', async (t) => {
  let phase = 'initial'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], [])
      if (path === '/runs') {
        if (phase === 'initial') return { ok: true, runs: [record('r1', 'c1', 'running')] }
        if (phase === 'replay-terminal') return { ok: true, runs: [record('r1', 'c1', 'exited', { runSeq: 2 })] }
        if (phase === 'replay-active') return { ok: true, runs: [record('r1', 'c1', 'running', { runSeq: 5 })] }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'r1') !== null, '初始活动态行显示')
  const global = plugin.sources.find((source) => source.url.includes('runId=') === false)
  assert.ok(global !== undefined, '全局订阅已建立')
  // 断线期间记录落终态:重放快照里它已是终态,不补发结束提示
  phase = 'replay-terminal'
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.refresh()
  assert.deepEqual(noticeTexts(plugin.document), [], '重放不补发结束提示')
  assert.equal(rowOf(plugin.document, 'r1'), null, '行按重放后的终态收起')
  // 在线时再次运行并落终态:给提示
  await plugin.emitFrame(stateFrame('r1', 3, 'running'))
  await plugin.emitFrame(stateFrame('r1', 4, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1, '在线落终态给提示')
  // 再重连:重放说记录回到活动态,已不成立的提示被校正丢弃
  phase = 'replay-active'
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.refresh()
  assert.deepEqual(noticeTexts(plugin.document), [], '重放校正已不成立的提示')
})

test('结束提示:文件级损坏期间不给,目标不可访问期间照常给', async (t) => {
  let mode = 'ok'
  const runs = [record('r1', 'c1', 'running')]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') {
        if (mode === 'config-corrupted') return { ok: false, code: 'config/corrupted', reason: 'config/corrupted' }
        if (mode === 'target-unreachable') return { ok: false, code: 'workspace/unavailable', reason: 'workspace/unavailable' }
        return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], runs)
      }
      if (path === '/runs') return { ok: true, runs }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const reloadButton = () => [...plugin.document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
  // 文件级损坏:期间落终态不给结束提示
  mode = 'config-corrupted'
  await plugin.click(reloadButton())
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.deepEqual(noticeTexts(plugin.document), [], '文件级损坏期间不给结束提示')
  // 目标不可访问:照常给
  mode = 'target-unreachable'
  await plugin.click(reloadButton())
  await plugin.emitFrame(stateFrame('r1', 3, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1, '目标不可访问期间照常给结束提示')
})

test('页面会话清空:结束提示与已提示记录清空，其他工作区恢复默认收起', async (t) => {
  const plugin = await openHidden([record('r1', 'c1', 'running'), record('r2', 'c2', 'running', { workspace: WS_B.path })])
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1)
  const session = plugin.pageSession
  assert.equal(session.endNotices.length, 1)
  assert.equal(session.endShown.size, 1)
  const header = () => plugin.document.querySelector('[data-role="other-header"]')
  await plugin.click(header())
  assert.equal(header().getAttribute('aria-expanded'), 'true')
  // 结束这一轮页面会话,同一个 factory 再 apply 一次
  plugin.teardown()
  plugin.exports.apply(plugin.ctx)
  await plugin.refresh()
  assert.deepEqual(session.endNotices, [], '结束提示随页面会话清空')
  assert.equal(session.endShown.size, 0, '已提示记录随页面会话清空')
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.equal(header().getAttribute('aria-expanded'), 'false')
})

test('收起再展开:结束提示与已提示记录另起一份', async (t) => {
  const plugin = await openHidden([record('r1', 'c1', 'running')])
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.emitFrame(stateFrame('r1', 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1)
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.ok(plugin.document.querySelector('.rd-ball') !== null, '已收起为球')
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.deepEqual(noticeTexts(plugin.document), [], '收起再展开不再显示上一轮的结束提示')
  assert.equal(plugin.pageSession.endShown.size, 0, '已提示记录清空')
})

test('结束提示:面板没展开时开始并结束的记录不给提示;清理由终结帧来时提示立即丢弃', async (t) => {
  let runs = [record('r1', 'c1', 'running')]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000, { label: '构建服务', hidden: true })], [], runs)
      if (path === '/runs') return { ok: true, runs }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.ok(rowOf(plugin.document, 'r1') !== null, '展开时行可见')
  // 收起面板:期间这条记录落终态
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  runs = [record('r1', 'c1', 'exited', { runSeq: 2 })]
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.deepEqual(noticeTexts(plugin.document), [], '面板没展开时开始并结束的不给提示')
  // 展开期间落终态给提示,随后记录被清理(终结帧)时提示立即丢弃
  const globals = plugin.sources.filter((source) => source.url.includes('runId=') === false)
  const global = globals[globals.length - 1]
  const deliver = (frame) => plugin.deliverRaw(global, 'message', { data: JSON.stringify(frame) })
  await deliver(stateFrame('r2', 1, 'running'))
  await deliver(stateFrame('r2', 2, 'exited'))
  assert.equal(noticeTexts(plugin.document).length, 1, '展开期间落终态给提示')
  await deliver({ kind: 'end', runId: 'r2', runSeq: 2, reason: 'cleared' })
  assert.deepEqual(noticeTexts(plugin.document), [], '记录被清理时提示立即丢弃')
})
