import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  WS_A, WS_B, SESSION_A, SESSION_B, config, loadPlugin, logTextOf, scanOf, sessionsState, workspacesState,
} from './helpers/panel-harness.mjs'

const id = 'ai-once:95d115f9-e8a0-4623-a61b-f7bc7423d37a'
const second = 'ai-once:4b715c88-c5b8-45db-91ea-ac1f7a738cbe'
const runPath = `/runs/${encodeURIComponent(id)}`
const group = { name: 'by-ai-once', ephemeral: true, collapsed: false, createdSeq: 1, lastOrder: null }
const task = (runId = id, state = 'running', workspace = WS_A.path) => config(runId, runId === id ? 1 : 2, {
  label: runId === id ? '检查输出' : '另一个任务', group: group.name, ephemeral: true,
  onceRun: { runId, configId: runId, workspace, state, runSeq: 1, cleared: true,
    logPath: '/logs/check.log', exitCode: state === 'running' ? null : state === 'exited' ? 0 : 1 },
})
const snapshot = (configs, workspace = WS_A.path) => ({ workspace, configs, groups: configs.length ? [group] : [] })
const frame = ({ onceRun: { logPath, ...record } }) => ({ ...record, kind: 'state' })
const end = (runId = id, reason = 'cleared') => ({ kind: 'end', runSeq: 1, runId, reason })
const onceScan = call => call.path === '/scan' && call.search === '?once=1'

async function mount(t, initial, extra = () => {}) {
  const db = { tasks: initial }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: call => {
      const { path, headers } = call
      const scoped = headers['x-dsh-workspace-id']
      const workspace = scoped === WS_B.workspaceId ? WS_B.path : WS_A.path
      const once = snapshot(db.tasks.filter(item => item.onceRun.workspace === workspace), workspace)
      const reply = extra(call, once)
      if (reply !== undefined) return reply
      if (onceScan(call)) return { ok: true, ...once }
      if (path === '/scan') return scanOf(workspace, [config('saved', 1000), ...once.configs], once.groups, [])
      if (path === '/runs') return { ok: true, runs: [], ...(scoped ? { once } : {}) }
      if (path === `${runPath}/log`) return { ok: true, runId: id, runSeq: 1, cleared: true, nextByte: 4,
        atEnd: true, atStart: true, lines: [{ line: 1, byteStart: 0, text: 'one', ended: true }] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  const row = (key = id) => q(`.rd-row[data-config-id="${key}"]`)
  await plugin.click(q('.rd-ball'))
  const global = plugin.sources.find(source => !source.url.includes('runId='))
  const reconnect = async () => {
    await plugin.deliverRaw(global, 'error', {})
    await plugin.deliverRaw(global, 'open', {})
  }
  const ask = async () => {
    await plugin.contextMenu(row())
    const clear = q('[data-menu-item="clear"]')
    assert.equal(clear?.textContent, '清理日志')
    await plugin.click(clear)
    return q('[role="alertdialog"]')
  }
  return { plugin, db, q, row, reconnect, ask }
}

for (const opened of [false, true]) {
  test(`运行状态读取失败时${opened ? '撤销临时清理确认' : '禁用临时清理菜单'}`, async t => {
    let offline = false
    const { plugin, row, q, reconnect, ask } = await mount(t, [task(id, 'exited')], call => {
      if (offline && call.path === '/runs') return { ok: false, code: 'network' }
    })
    if (opened) assert.ok(await ask())
    offline = true
    await reconnect()
    if (!opened) {
      await plugin.contextMenu(row())
      assert.equal(q('[data-menu-item="clear"]')?.disabled, true)
    }
    assert.equal(q('[role="alertdialog"]'), null)
    assert.equal(plugin.calls.some(call => call.method === 'DELETE'), false)
  })
}

test('点击临时任务：绑定已加载工作区，连续帧只追加一次，同代结束不重读日志', async t => {
  const { plugin, row, q } = await mount(t, [task()])
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(row())
  assert.equal(q('.rd-log-text')?.textContent, 'one')
  assert.equal(plugin.calls.find(call => call.path === `${runPath}/log`)?.headers['x-dsh-workspace-id'], WS_A.workspaceId)
  const [stream] = plugin.selectedSources()
  const params = new URL(stream.url, 'http://host').searchParams
  assert.equal(params.get('workspaceId'), WS_A.workspaceId)
  assert.equal(params.get('runId'), id)
  const count = plugin.calls.length
  const data = JSON.stringify({ kind: 'output', runId: id, runSeq: 1, startByte: 4, endByte: 8, text: 'two\n' })
  await plugin.deliverRaw(stream, 'message', { data })
  await plugin.deliverRaw(stream, 'message', { data })
  await plugin.emitFrame(frame(task(id, 'failed-exit')))
  await plugin.click(row())
  assert.equal(row().dataset.state, 'failed-exit')
  assert.match(logTextOf(plugin.document), /onetwo(?!two)/)
  assert.equal(plugin.calls.length, count)
  assert.equal(plugin.selectedSources().length, 1)
  assert.equal(plugin.busListenerCount(), 1, '仅看板公共通知，临时日志不另订阅总线')
})

test('一次性任务可深搜，删除帧卸载搜索、菜单、选中流和日志', async t => {
  const { plugin, q, row } = await mount(t, [task()], ({ path }) => path === `${runPath}/search`
    ? { ok: true, snapshotId: 'snapshot', runSeq: 1, windowStart: 1, totalMatches: 0, page: { items: [], pageIndex: 1, hasNext: false } }
    : undefined)
  await plugin.click(row())
  await plugin.logMenuAction('searchLog')
  await plugin.typeInto(q('[data-find="input"]'), 'one')
  await plugin.click(q('[data-find="deep"]'))
  assert.equal(plugin.calls.find(call => call.path === `${runPath}/search`)?.headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.ok(q('.rd-deep'))
  await plugin.emitFrame(end())
  assert.equal(q('.rd-deep'), null)
  assert.equal(q('.rd-log'), null)
  assert.equal(row(), null)
  assert.equal(plugin.selectedSources()[0].readyState, 2)
  await plugin.click(row('saved'))
  assert.equal(q('.rd-deep'), null)
})

test('临时任务菜单能复制路径和二次点击打开原始文件，执行结束前不能清理', async t => {
  const { plugin, q, row } = await mount(t, [task(), task(second)])
  const opened = [], copied = []
  plugin.dom.window.open = path => opened.push(path)
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText: text => copied.push(text) } })
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(row(second))
  await plugin.click(row().querySelector('[data-role="row-more"]'))
  assert.equal(q('[data-menu-item="clear"]'), null)
  const open = q('[data-role="open-log-file"]')
  assert.ok(open, '临时任务提供原始文件入口')
  await plugin.click(open)
  assert.deepEqual(opened, [])
  assert.equal(open.dataset.openState, 'armed')
  await plugin.click(open)
  assert.deepEqual(opened, [`/api/dsh-run-dashboard${runPath}/raw?workspaceId=${WS_A.workspaceId}`])
  await plugin.click(q('[data-role="copy-log-path"]'))
  assert.deepEqual(copied, ['/logs/check.log'])
  assert.equal(row(second).getAttribute('aria-selected'), 'true')
  await plugin.emitFrame(frame(task(id, 'exited')))
  assert.equal(q('[data-menu-item="clear"]')?.disabled, false, '打开的菜单随终态更新')
  assert.equal(plugin.calls.some(call => call.method === 'DELETE'), false)
})

test('清理日志须明确确认，失败可重试，成功后不残留行、空组、选中或日志', async t => {
  let fail = true
  const { plugin, q, row, ask } = await mount(t, [task(id, 'failed-exit')], ({ method }) => method === 'DELETE' && fail
    ? { ok: false, code: 'internal', reason: 'log-remove-failed' } : undefined)
  const deletes = () => plugin.calls.filter(call => call.method === 'DELETE')
  const confirm = await ask()
  assert.match(confirm.textContent, /临时任务.*原始日志文件.*删除.*不可恢复/)
  assert.equal(plugin.document.activeElement, q('[data-role="confirm-cancel"]'))
  await plugin.click(q('[data-role="confirm-cancel"]'))
  assert.equal(deletes().length, 0)
  await ask()
  await plugin.click(q('[data-role="confirm-ok"]'))
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0].path, runPath)
  assert.equal(deletes()[0].headers['x-dsh-workspace-id'], WS_A.workspaceId)
  assert.deepEqual(JSON.parse(deletes()[0].body), { confirm: true })
  assert.match(plugin.document.body.textContent, /原始日志文件删除失败/)
  assert.equal(row().getAttribute('aria-selected'), 'true')
  assert.match(logTextOf(plugin.document), /one/)
  fail = false
  await ask()
  const release = plugin.hold(runPath)
  await plugin.click(q('[data-role="confirm-ok"]'))
  await plugin.contextMenu(row())
  assert.equal(q('[data-menu-item="clear"]')?.disabled, true)
  await plugin.click(q('[data-menu-item="clear"]'))
  assert.equal(deletes().length, 2)
  release()
  await plugin.refresh()
  assert.equal(row(), null)
  assert.equal(q('[data-group-name="by-ai-once"]'), null)
  assert.equal(q('[data-role="row-menu"]'), null)
  assert.ok(q('.rd-log-guide'))
  assert.ok(q('.rd-float-panel').contains(plugin.document.activeElement), '临时任务行和菜单消失后，焦点仍在看板内')
  assert.doesNotMatch(plugin.document.body.textContent, /原始日志文件删除失败/)
  assert.ok(row('saved'))
})

test('未知临时任务只读一次内存快照，异区帧不生成其他工作区分组或触发请求', async t => {
  const { plugin, db, q, row } = await mount(t, [])
  const count = plugin.calls.length
  await plugin.emitFrame(frame(task(second, 'running', WS_B.path)))
  assert.equal(q('[data-role="other-header"]'), null)
  assert.equal(plugin.calls.length, count)
  db.tasks = [task()]
  await plugin.emitFrame(frame(task()))
  assert.equal(row()?.dataset.state, 'running')
  await plugin.emitFrame(frame(task()))
  await plugin.emitFrame(frame(task(id, 'exited')))
  assert.equal(row().dataset.state, 'exited')
  assert.deepEqual(plugin.calls.slice(count).map(call => [call.path, call.search, call.headers['x-dsh-workspace-id']]), [
    ['/scan', '?once=1', WS_A.workspaceId],
  ])
  assert.equal(plugin.pageSession.state.runs.length, 0)
})

for (const state of ['exited', 'failed-exit']) {
  test(`首次补读失败后不轮询，同区 ${state} 帧能再次补读临时任务`, async t => {
    let first = true
    const { plugin, db, row } = await mount(t, [], call => {
      if (!onceScan(call) || !first) return
      first = false
      throw new Error('离线')
    })
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    await plugin.emitFrame(frame(task()))
    assert.equal(row(), null)
    now += 2 * 1000
    await plugin.refresh()
    assert.equal(plugin.calls.filter(onceScan).length, 1)
    db.tasks = [task(id, state)]
    await plugin.emitFrame(frame(task(id, state, WS_B.path)))
    assert.equal(plugin.calls.filter(onceScan).length, 1)
    await plugin.emitFrame(frame(db.tasks[0]))
    assert.equal(plugin.calls.filter(onceScan).length, 2)
    assert.equal(row()?.dataset.state, state)
  })
}

test('重连用工作区临时快照对账，空快照回收临时行，不动常驻配置', async t => {
  const { plugin, db, q, row, reconnect } = await mount(t, [task()])
  await plugin.click(row())
  db.tasks = [task(id, 'exited'), task(second)]
  await reconnect()
  assert.equal(row()?.dataset.state, 'exited')
  assert.equal(row(second)?.dataset.state, 'running')
  assert.equal(row().getAttribute('aria-selected'), 'true')
  await plugin.emitFrame(end(second, 'cancelled'))
  assert.equal(row(second), null)
  assert.ok(q('[data-group-name="by-ai-once"]'))
  db.tasks = []
  await reconnect()
  assert.equal(row(), null)
  assert.equal(q('[data-group-name="by-ai-once"]'), null)
  assert.ok(q('.rd-log-guide'))
  assert.ok(row('saved'))
  assert.equal(plugin.calls.filter(call => call.path === '/scan').length, 1)
})

for (const target of [WS_A, WS_B]) {
  test(`${target === WS_A ? '首次展开' : '切换工作区'}等待设置期间断线重连，补读目标工作区并移除另一端已删除的任务`, async t => {
    const held = Promise.withResolvers()
    let hold = target === WS_A
    const { plugin, db, row, q } = await mount(t, [task(id, 'exited', target.path)], call => {
      if (hold && call.path === '/settings') return held.promise
    })
    if (target === WS_B) {
      hold = true
      await plugin.setSessions(sessionsState(SESSION_B))
      await plugin.click(q('[data-role="reload"]'))
    }
    const global = plugin.sources.find(source => !source.url.includes('runId='))
    const reads = () => plugin.calls.filter(call => call.path === '/runs' && call.headers['x-dsh-workspace-id'] === target.workspaceId)
    assert.equal(reads().length, 1)
    assert.equal(plugin.calls.filter(onceScan).length, 0)
    await plugin.deliverRaw(global, 'error', {})
    db.tasks = []
    await plugin.deliverRaw(global, 'open', {})
    held.resolve({ ok: true })
    await plugin.refresh()
    assert.equal(row(), null)
    assert.equal(q('[data-group-name="by-ai-once"]'), null)
    assert.ok(row('saved'))
    const initial = target === WS_A
    assert.deepEqual(plugin.calls.filter(onceScan).map(call => call.headers['x-dsh-workspace-id']), initial ? [] : [target.workspaceId])
    assert.equal(reads().length, initial ? 2 : 1, '首次重连由完整快照一并对账，切区重连不重复拉取常驻快照')
  })
}

test('删除帧先于快照返回：迟到的临时行不复活，其他任务保持终态', async t => {
  const held = Promise.withResolvers()
  const { plugin, row } = await mount(t, [task()], call => onceScan(call) ? held.promise : undefined)
  await plugin.emitFrame(frame(task(second)))
  assert.equal(plugin.calls.filter(onceScan).length, 1)
  await plugin.emitFrame(frame(task(id, 'exited')))
  await plugin.emitFrame(end(second))
  held.resolve({ ok: true, ...snapshot([task(), task(second)]) })
  await plugin.refresh()
  assert.equal(row(second), null)
  assert.equal(row().dataset.state, 'exited')
})

test('工作区重载后不应用旧区的迟到临时快照，不沿用旧任务选择', async t => {
  const held = Promise.withResolvers()
  const { plugin, q, row } = await mount(t, [task()], call => onceScan(call) ? held.promise : undefined)
  await plugin.click(row())
  await plugin.emitFrame(frame(task(second)))
  assert.equal(plugin.calls.filter(onceScan).length, 1)
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(q('[data-role="reload"]'))
  held.resolve({ ok: true, ...snapshot([task(), task(second)]) })
  await plugin.refresh()
  assert.equal(row(), null)
  assert.equal(row(second), null)
  assert.equal(q('[data-role="other-header"]'), null)
  assert.ok(q('.rd-log-guide'))
})

test('同名常驻分组只渲染一次，临时任务清空后仍保留常驻成员与分组操作', async t => {
  const saved = config('saved', 1000, { group: group.name })
  const { plugin, db, q, row, reconnect } = await mount(t, [], call => {
    if (call.path === '/scan' && !onceScan(call)) return scanOf(WS_A.path, [saved], [{ name: group.name, title: '我的常驻组' }], [])
  })
  db.tasks = [task()]
  await reconnect()
  assert.equal(row()?.dataset.state, 'running')
  assert.equal(plugin.document.querySelectorAll('[data-group-name="by-ai-once"]').length, 1)
  assert.equal(q('.rd-group__title').textContent, '我的常驻组')
  await plugin.click(row('saved'))
  await plugin.emitFrame(end())
  assert.equal(row(), null)
  assert.equal(row('saved').getAttribute('aria-selected'), 'true')
  assert.equal(q('.rd-group__title').textContent, '我的常驻组')
  await plugin.contextMenu(q('.rd-group'))
  assert.ok(q('[data-menu-item="removeEmptyGroup"]'))
})

test('重连对账在途时临时删除先到，快照不能恢复旧任务或更改常驻行归属', async t => {
  const { plugin, row, q, reconnect } = await mount(t, [task()])
  const release = plugin.hold('/runs')
  await reconnect()
  await plugin.emitFrame(end())
  release()
  await plugin.refresh()
  assert.equal(row(), null)
  assert.ok(row('saved'))
  assert.equal(q('[data-group-name="by-ai-once"]'), null)
})

test('旧的轻量快照晚于重连空快照：不恢复任务，不额外扫描', async t => {
  const held = Promise.withResolvers()
  const { plugin, row, reconnect } = await mount(t, [], call => onceScan(call) ? held.promise : undefined)
  await plugin.emitFrame(frame(task()))
  await reconnect()
  held.resolve({ ok: true, ...snapshot([task()]) })
  await plugin.refresh()
  assert.equal(row(), null)
  assert.equal(plugin.calls.filter(onceScan).length, 1)
})

test('旧面板重连响应晚于新面板重开，不能在下一次点击时恢复已消失的临时行', async t => {
  const held = Promise.withResolvers()
  let hold = false
  const { plugin, db, row, q, reconnect } = await mount(t, [task()], call => {
    if (hold && call.path === '/runs' && call.headers['x-dsh-workspace-id']) return held.promise
  })
  hold = true
  await reconnect()
  await plugin.click(q('.rd-float-close'))
  hold = false
  db.tasks = []
  await plugin.click(q('.rd-ball'))
  assert.equal(row(), null)
  held.resolve({ ok: true, runs: [], once: snapshot([task()]) })
  await plugin.refresh()
  await plugin.click(row('saved'))
  assert.equal(row(), null)
})

test('新工作区重载在途时开始并结束的短任务，旧快照落地后仍能显示终态', async t => {
  const held = Promise.withResolvers()
  const { plugin, db, row, q } = await mount(t, [], call => {
    if (call.path === '/runs' && call.headers['x-dsh-workspace-id'] === WS_B.workspaceId) return held.promise
  })
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(q('[data-role="reload"]'))
  await plugin.emitFrame(frame(task(second, 'running', WS_B.path)))
  db.tasks = [task(second, 'exited', WS_B.path)]
  await plugin.emitFrame(frame(db.tasks[0]))
  held.resolve({ ok: true, runs: [], once: snapshot([], WS_B.path) })
  await plugin.refresh()
  assert.equal(row(second)?.dataset.state, 'exited')
  assert.deepEqual(plugin.calls.filter(onceScan).map(call => call.headers['x-dsh-workspace-id']), [WS_B.workspaceId])
})

test('旧工作区的轻量请求未返回，不阻塞加载新工作区的临时任务', async t => {
  const held = Promise.withResolvers()
  const { plugin, db, q, row } = await mount(t, [], call => {
    if (onceScan(call) && call.headers['x-dsh-workspace-id'] === WS_A.workspaceId) return held.promise
  })
  await plugin.emitFrame(frame(task()))
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(q('[data-role="reload"]'))
  db.tasks = [task(second, 'running', WS_B.path)]
  await plugin.emitFrame(frame(db.tasks[0]))
  assert.equal(row(second)?.dataset.state, 'running')
  held.resolve({ ok: true, ...snapshot([task()]) })
  await plugin.refresh()
  assert.equal(row(), null)
  assert.equal(row(second).dataset.state, 'running')
})
