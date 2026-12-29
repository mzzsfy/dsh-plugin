import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { frameText } from '../src/lib/log-reader.mjs'
import { config, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

const entry = (configId, label, order) => config(configId, order, { label, command: configId })
const a = entry('a', '甲', 1000), b = entry('b', '乙', 2000)
const run = (id, state = 'exited') => ({ runId: `run-${id}`, configId: id, workspace: WS_A.path,
  runSeq: 1, state, cleared: true, logPath: `/logs/${id}.log` })

async function panel(t, { configs = [a, b], runs = [], routes, groups = [] } = {}) {
  const p = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes(call) {
      const result = routes?.(call)
      if (result !== undefined) return result
      if (call.path === '/runs') return { ok: true, runs }
      if (call.path === '/scan') return scanOf(WS_A.path, configs, groups, runs.filter(row => row.workspace === WS_A.path))
      if (call.path.endsWith('/display')) return { ok: true, config: null }
      if (call.path === '/editor') return { ok: true, workspace: WS_A.path, revision: 1, writable: true, configs,
        groups, targets: [], sdks: [], base: { ledger: { configs }, tasks: [] } }
      if (call.path.endsWith('/log')) return { ok: true, lines: [], runSeq: 1, nextByte: 0, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => p.dispose())
  const q = selector => p.document.querySelector(selector)
  const click = selector => p.click(q(selector))
  const row = id => q(`.rd-row[data-run-id="${id}"]`)
  const writes = () => p.calls.filter(c => c.method !== 'GET')
  const menu = async (id, item) => {
    await p.contextMenu(row(id))
    await click(`[data-role="row-menu"] [data-menu-item="${item}"]`)
  }
  await click('.rd-ball')
  return { p, q, click, row, writes, menu }
}

for (const batch of [false, true]) {
  test(`16 ${batch ? '批量' : '单条'}清理仅收到归档编号也明确告知并绑定归档`, async t => {
    const target = run(batch ? 'gone' : 'b')
    const history = { ...target, runId: 'previous', archived: true }
    const runs = [run('a')]
    const { p, q, click, menu, writes } = await panel(t, { runs })
    await click('[data-run-id="run-a"]')
    runs.push({ ...target, previous: history })
    await p.emitFrame({ ...target, kind: 'state', archiveRunId: history.runId })
    if (batch) {
      await click('.rd-more summary')
      await click('[data-menu-item="clearDeleted"]')
    } else await menu(target.runId, 'clear')
    assert.match(q('[data-role="confirm"]').textContent, /上次运行.*一并清理/)
    assert.deepEqual(writes(), [])
    await click('[data-role="confirm-ok"]')
    assert.deepEqual(writes().map(call => [call.path, JSON.parse(call.body)]), [
      [`/runs/${target.runId}`, { confirm: true, expectedArchiveRunId: 'previous' }],
    ])
  })
  test(`16 ${batch ? '批量' : '单条'}清理确认后发现新增归档，不发删除`, async t => {
    const target = run(batch ? 'gone' : 'b')
    const runs = [target]
    const { p, q, click, menu, writes } = await panel(t, { runs })
    if (batch) {
      await click('.rd-more summary')
      await click('[data-menu-item="clearDeleted"]')
      runs[0] = { ...target, previous: { ...target, runId: 'previous', archived: true } }
    } else {
      await menu(target.runId, 'clear')
      await p.emitFrame({ ...target, kind: 'state', archiveRunId: 'previous' })
    }
    if (q('[data-role="confirm-ok"]')) await click('[data-role="confirm-ok"]')
    assert.deepEqual(writes().map(c => c.path), [])
  })
}

test('17 停止后的迟到回读不能覆盖同区手动刷新得到的配置和新运行', async t => {
  let generation = 'initial'
  const pending = Promise.withResolvers()
  const { p, q, click, menu, row } = await panel(t, { routes({ path }) {
    if (path.endsWith('/stop')) generation = 'stopped'
    if (path === '/runs') return { ok: true, runs: [generation === 'new' ? { ...run('a', 'running'), runId: 'new' }
      : run('a', generation === 'initial' ? 'running' : 'stopped')] }
    if (path === '/scan' && generation === 'stopped') return pending.promise
    if (path === '/scan' && generation === 'new') return { ...scanOf(WS_A.path, [entry('a', '新配置', 1000)], [], []), revision: 2 }
  } })
  try {
    await menu('run-a', 'stop')
    generation = 'new'
    await click('[data-role="reload"]')
    assert.match(row('new').textContent, /新配置/)
  } finally { pending.resolve(scanOf(WS_A.path, [a], [], [])) }
  await p.refresh()
  assert.match(q('.rd-list').textContent, /新配置/)
  assert.equal(row('new')?.dataset.state, 'running')
  assert.equal(row('run-a'), null)
})

test('17 操作后读到损坏配置，展示损坏原因，不再允许启动', async t => {
  let broken = false
  const { p, q, row, menu } = await panel(t, { routes({ path }) {
    if (path.endsWith('/stop')) broken = true
    if (path === '/runs') return { ok: true, runs: [run('a', broken ? 'stopped' : 'running')] }
    if (path === '/scan' && broken) return { ok: false, code: 'config/corrupted', reason: 'syntax-error', workspace: WS_A.path }
  } })
  await menu('run-a', 'stop')
  assert.match(q('.rd-list-pane').textContent, /文件语法错误/)
  if (row('run-a')) await p.contextMenu(row('run-a'))
  assert.equal(q('[data-menu-item="run"]:enabled'), null)
})

test('17 旧手动刷新晚于停止回读，不能解除较新的损坏状态', async t => {
  const stop = Promise.withResolvers(), settings = Promise.withResolvers()
  let mode = 'initial'
  const { p, menu, q, click } = await panel(t, { routes({ path }) {
    if (path.endsWith('/stop')) return stop.promise
    if (path === '/runs') return { ok: true, runs: [run('a', mode === 'broken' ? 'stopped' : 'running')] }
    if (path === '/settings' && mode === 'old') return settings.promise
    if (path === '/scan' && mode === 'broken') return { ok: false, code: 'config/corrupted', reason: 'syntax-error', workspace: WS_A.path }
  } })
  await menu('run-a', 'stop')
  mode = 'old'
  await click('[data-role="reload"]')
  mode = 'broken'
  stop.resolve({ ok: true })
  await p.refresh()
  assert.match(q('.rd-list-pane').textContent, /文件语法错误/)
  settings.resolve({ ok: true })
  await p.refresh()
  assert.match(q('.rd-list-pane').textContent, /文件语法错误/)
})

test('17 运行菜单打开期间账本转为损坏，不能从旧菜单启动', async t => {
  const scan = Promise.withResolvers()
  let stopping = false
  const { p, menu, q } = await panel(t, { routes({ path }) {
    if (path.endsWith('/stop')) stopping = true
    if (path === '/runs') return { ok: true, runs: [run('a', stopping ? 'stopped' : 'running')] }
    if (path === '/scan' && stopping) return scan.promise
  } })
  await menu('run-a', 'stop')
  await p.contextMenu(q('[data-config-id="b"]'))
  assert.ok(q('[data-menu-item="run"]:enabled'))
  scan.resolve({ ok: false, code: 'config/corrupted', reason: 'syntax-error', workspace: WS_A.path })
  await p.refresh()
  assert.equal(q('[data-menu-item="run"]:enabled'), null)
})

for (const cleared of [false, true]) {
  test(`17 慢扫描期间断线，旧停止帧不能覆盖重连后${cleared ? '已清理' : '已停止'}的快照`, async t => {
    const scan = Promise.withResolvers()
    let hold = false
    const runs = [run('a', 'running')]
    const { p, click, row } = await panel(t, { runs, routes: ({ path }) => path === '/scan' && hold ? scan.promise : undefined })
    const source = p.sources.find(item => !item.url.includes('runId='))
    hold = true
    await click('[data-role="reload"]')
    await p.emitFrame({ kind: 'state', ...run('a', 'stopping') })
    await p.deliverRaw(source, 'error', {})
    if (cleared) runs.length = 0
    else runs[0] = run('a', 'stopped')
    await p.deliverRaw(source, 'open', {})
    const expected = cleared ? undefined : 'stopped'
    assert.equal(row('run-a')?.dataset.state, expected)
    scan.resolve(scanOf(WS_A.path, [a, b], [], []))
    await p.refresh()
    assert.equal(row('run-a')?.dataset.state, expected)
  })
}

test('17 重连的旧快照延迟返回时，不覆盖手动刷新后的全局列表及后续清理帧', async t => {
  let mode = 'initial'
  const pending = Promise.withResolvers()
  const { p, row, click } = await panel(t, { routes({ path }) {
    if (path !== '/runs') return
    if (mode === 'replay') return pending.promise
    return { ok: true, runs: mode === 'initial' ? [run('a')] : [{ ...run('a', 'running'), runId: 'new' }, run('b')] }
  } })
  const source = p.sources.find(item => !item.url.includes('runId='))
  await p.deliverRaw(source, 'error', {})
  mode = 'replay'
  await p.deliverRaw(source, 'open', {})
  try {
    mode = 'refresh'
    await click('[data-role="reload"]')
    assert.equal(row('new')?.dataset.state, 'running')
    assert.ok(row('run-b'))
    await p.deliverRaw(source, 'message', { data: JSON.stringify({ kind: 'end', runId: 'run-b', runSeq: 1, reason: 'cleared' }) })
  } finally { pending.resolve({ ok: true, runs: [run('a')] }) }
  await p.refresh()
  assert.equal(row('new')?.dataset.state, 'running')
  assert.equal(row('run-a'), null)
  assert.equal(row('run-b'), null)
})

test('17 较早的手动刷新先落地时不清空较新重放期间到达的清理帧', async t => {
  const settings = Promise.withResolvers(), replay = Promise.withResolvers()
  let mode = 'initial'
  const runs = [run('b')]
  const { p, click, row } = await panel(t, { runs, routes({ path }) {
    if (path === '/settings' && mode === 'reload') return settings.promise
    if (path === '/runs' && mode === 'replay') return replay.promise
  } })
  mode = 'reload'
  await click('[data-role="reload"]')
  const source = p.sources.find(item => !item.url.includes('runId='))
  mode = 'replay'
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  await p.emitFrame({ kind: 'end', runId: 'run-b', runSeq: 1, reason: 'cleared' })
  settings.resolve({ ok: true })
  await p.refresh()
  assert.equal(row('run-b'), null)
  replay.resolve({ ok: true, runs })
  await p.refresh()
  assert.equal(row('run-b'), null)
})

test('17 重放期间清理后，较新的全局快照失败不能丢弃清理帧', async t => {
  const replay = Promise.withResolvers()
  const runs = [run('b')]
  let mode = 'initial'
  const { p, row, click } = await panel(t, { runs, routes({ path }) {
    if (path !== '/runs') return
    if (mode === 'replay') return replay.promise
    if (mode === 'reload') return { ok: false, code: 'network' }
  } })
  const source = p.sources.find(item => !item.url.includes('runId='))
  mode = 'replay'
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  await p.emitFrame({ kind: 'end', runId: 'run-b', runSeq: 1, reason: 'cleared' })
  mode = 'reload'
  await click('[data-role="reload"]')
  replay.resolve({ ok: true, runs })
  await p.refresh()
  assert.equal(row('run-b'), null)
})

test('17 连续重连时后一次读取也失败，已收到的清理帧仍生效', async t => {
  const replay = Promise.withResolvers()
  let reads = 0
  const { p, row } = await panel(t, { runs: [{ ...run('a'), runSeq: 2 }, run('b'), run('c')], routes({ path }) {
    if (path !== '/runs' || !reads) return
    return ++reads === 2 ? replay.promise : { ok: false, code: 'network' }
  } })
  const source = p.sources.find(item => !item.url.includes('runId='))
  reads = 1
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  await p.emitFrame({ kind: 'state', ...run('b'), runSeq: 2 })
  await p.emitFrame({ kind: 'end', runId: 'run-a', runSeq: 1, reason: 'cleared' })
  await p.emitFrame({ kind: 'end', runId: 'run-b', runSeq: 2, reason: 'cleared' })
  await p.emitFrame({ kind: 'end', runId: 'run-c', runSeq: 1, reason: 'cleared' })
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  replay.resolve({ ok: true, runs: [run('b')] })
  await p.refresh()
  assert.ok(row('run-a'))
  assert.equal(row('run-b'), null)
  assert.equal(row('run-c'), null)
})

test('17 重连得到新运行后，旧操作回读只合入配置，不能撤销重放', async t => {
  let mode = 'start'
  const pending = Promise.withResolvers()
  const { p, row, menu } = await panel(t, { routes({ path }) {
    if (path.endsWith('/stop')) mode = 'stop'
    if (path === '/runs') return { ok: true, runs: [mode === 'new' ? { ...run('a', 'running'), runId: 'new' }
      : run('a', mode === 'start' ? 'running' : 'stopped')] }
    if (path === '/scan' && mode === 'stop') return pending.promise
  } })
  try {
    await menu('run-a', 'stop')
    mode = 'new'
    const source = p.sources.find(item => !item.url.includes('runId='))
    await p.deliverRaw(source, 'error', {})
    await p.deliverRaw(source, 'open', {})
    assert.equal(row('new')?.dataset.state, 'running')
  } finally { pending.resolve(scanOf(WS_A.path, [entry('a', '已改名', 1000)], [], [])) }
  await p.refresh()
  assert.equal(row('new')?.dataset.state, 'running')
  assert.match(row('new').textContent, /已改名/)
})

for (const late of [false, true]) {
  test(`31 操作回读确认配置已删，${late ? '迟到的摘要' : '旧标题和已打开的菜单'}不能恢复配置级操作`, async t => {
    const scan = Promise.withResolvers(), display = Promise.withResolvers()
    const runs = [run('a', 'running')]
    const summary = { ok: true, config: entry('c', '临时新建', 3000) }
    let stopping = false
    const { p, q, row, menu } = await panel(t, { runs, routes({ path }) {
      if (path.endsWith('/stop')) {
        stopping = true
        runs[0] = run('a', 'stopped')
      }
      if (path === '/scan' && stopping) return scan.promise
      if (path === '/runs/run-c/restart') return { ok: false, code: 'config/not-found' }
      if (path.endsWith('/display')) return stopping ? { ok: true, config: null } : late ? display.promise : summary
    } })
    runs.push(run('c', 'running'))
    await p.emitFrame({ kind: 'state', ...runs[1] })
    if (!late) assert.match(row('run-c').textContent, /临时新建/)
    await menu('run-a', 'stop')
    if (!late) {
      await p.contextMenu(row('run-c'))
      assert.ok(q('[data-menu-item="editConfig"]:enabled'))
    }
    scan.resolve({ ...scanOf(WS_A.path, [a, b], [], []), revision: 3 })
    await p.refresh()
    display.resolve(summary)
    await p.refresh()
    assert.match(row('run-c').textContent, /配置已删除/)
    assert.equal(q('[data-role="row-menu"]'), null)
    await p.contextMenu(row('run-c'))
    assert.equal(q('[data-menu-item="editConfig"]'), null)
    assert.equal(q('[data-menu-item="copyConfigId"]'), null)
    assert.ok(q('[data-menu-item="stop"]:enabled'))
    await p.click(q('[data-menu-item="restart"]:enabled'))
    assert.match(q('.rd-panel').textContent, /配置已不存在，现有实例不受影响。请重新加载或新建配置/)
    assert.doesNotMatch(q('.rd-panel').textContent, /config\/not-found/)
    assert.equal(row('run-c').dataset.state, 'running')
  })
}

for (const action of ['操作回读', '手动重载', '扫描内部新增', '扫描失败']) {
  test(`31 ${action}只有运行快照捕获新增记录时，补读标题而非误报删除`, async t => {
    const runs = [run('a', 'running')]
    const pending = Promise.withResolvers()
    const { p, row, click, menu } = await panel(t, { runs, routes({ path }) {
      if (path === '/runs/run-c/display') return pending.promise
      if (path === '/scan' && runs.length > 1 && action === '扫描失败') return { ok: false, code: 'network' }
      if (path === '/scan') return scanOf(WS_A.path, [a, b], [], action === '扫描内部新增' ? runs.filter(row => row.workspace === WS_A.path) : [runs[0]])
    } })
    runs.push({ ...run('c', 'running'), configLabel: null }, { ...run('gone'), configLabel: '冻结名称' }, { ...run('other'), workspace: '/work/b' })
    if (action === '操作回读') await menu('run-a', 'stop')
    else await click('[data-role="reload"]')
    assert.doesNotMatch(row('run-c').textContent, /配置已删除/)
    pending.resolve({ ok: true, config: entry('c', '快照新增', 3000) })
    await p.refresh()
    assert.match(row('run-c').textContent, /快照新增/)
    assert.equal(p.calls.filter(call => call.path.endsWith('/display')).length, 1)
  })
}

test('31 较早的重载只采纳运行列表，不漏掉本次新见的标题', async t => {
  const stop = Promise.withResolvers(), scan = Promise.withResolvers()
  const runs = [run('a', 'running')]
  let hold = false
  const { p, click, row, menu } = await panel(t, { runs, routes({ path }) {
    if (path.endsWith('/stop')) return stop.promise
    if (path === '/scan' && hold) return scan.promise
    if (path.endsWith('/display')) return { ok: true, config: entry('c', '新快照', 3000) }
  } })
  await menu('run-a', 'stop')
  hold = true
  await click('[data-role="reload"]')
  hold = false
  runs[0] = run('a', 'stopped')
  stop.resolve({ ok: true })
  await p.refresh()
  runs.push(run('c'))
  scan.resolve(scanOf(WS_A.path, [a, b], [], []))
  await p.refresh()
  assert.match(row('run-c').textContent, /新快照/)
})

test('31 重开面板等待扫描时仍保留未知，不把已确认删除的后续状态降级', async t => {
  const scan = Promise.withResolvers()
  const gone = { ...run('gone', 'running'), configLabel: '旧名称' }
  let hold = false
  const { p, click, row, q } = await panel(t, { runs: [gone], routes({ path }) {
    if (path.endsWith('/display')) return { ok: false, code: 'network' }
    if (path === '/scan' && hold) return scan.promise
  } })
  await p.emitFrame({ kind: 'state', ...run('gone') })
  await p.emitFrame({ kind: 'state', ...run('c') })
  assert.match(row('run-gone').textContent, /配置已删除/)
  assert.match(row('run-c').textContent, /配置状态未知/)
  hold = true
  await click('.rd-float-close')
  await click('.rd-ball')
  try {
    assert.match(row('run-c').textContent, /配置状态未知/)
    assert.ok(q('[data-menu-item="clearDeleted"]').disabled)
  } finally { scan.resolve(scanOf(WS_A.path, [a, b], [], [gone])); await p.refresh() }
})

for (const mode of ['已缓存', '失败', '在途']) {
  test(`31 重连收到冻结名时作废${mode}的摘要，保留清理入口`, async t => {
    const runs = [run('a', 'running')]
    const display = Promise.withResolvers()
    const summary = { ok: true, config: entry('c', '旧标题', 3000) }
    const { p, q, row } = await panel(t, { runs, routes({ path }) {
      if (path.endsWith('/display')) return mode === '在途' ? display.promise : mode === '失败' ? { ok: false } : summary
    } })
    await p.emitFrame({ kind: 'state', ...run('c', 'running') })
    assert.match(row('run-c').textContent, mode === '已缓存' ? /旧标题/ : /配置状态未知/)
    runs.push({ ...run('c'), configLabel: '冻结名称' })
    const source = p.sources.find(item => !item.url.includes('runId='))
    await p.deliverRaw(source, 'error', {})
    await p.deliverRaw(source, 'open', {})
    display.resolve(summary)
    await p.refresh()
    assert.match(row('run-c').textContent, /冻结名称（配置已删除）/)
    assert.ok(q('[data-menu-item="clearDeleted"]:enabled'))
    await p.contextMenu(row('run-c'))
    assert.equal(q('[data-menu-item="editConfig"]'), null)
  })
}

test('31 收起前移出分组的迟到回执不得打断新面板的扫描', async t => {
  const change = Promise.withResolvers(), scan = Promise.withResolvers()
  let reopen = false
  const { p, q, click, row, menu } = await panel(t, { configs: [{ ...a, group: '构建' }], groups: [{ name: '构建' }], runs: [run('a')], routes({ path }) {
    if (path === '/configs/group') return change.promise
    if (path === '/scan' && reopen) return scan.promise
  } })
  await menu('run-a', 'manageGroup')
  await click('[data-menu-item="moveOutGroup"]')
  await click('.rd-float-close')
  reopen = true
  await click('.rd-ball')
  change.resolve({ ok: true, revision: 2 })
  await p.refresh()
  scan.resolve(scanOf(WS_A.path, [entry('a', '新面板', 1000)], [], []))
  await p.refresh()
  assert.match(row('run-a').textContent, /新面板/)
  assert.equal(q('[data-role="open-configs"]').disabled, false)
  assert.equal(p.calls.filter(call => call.path === '/scan').length, 2)
})

test('31 收起后旧重载才返回，不能在后台发摘要或在重开时误报删除', async t => {
  const snapshot = Promise.withResolvers(), scan = Promise.withResolvers()
  let mode = 'initial'
  const { p, row, click } = await panel(t, { runs: [run('a')], routes({ path }) {
    if (path === '/runs' && mode === 'reload') return snapshot.promise
    if (path === '/scan' && mode === 'reopen') return scan.promise
  } })
  mode = 'reload'
  await click('[data-role="reload"]')
  await click('.rd-float-close')
  mode = 'reopen'
  snapshot.resolve({ ok: true, runs: [run('a'), run('c')] })
  await p.refresh()
  await click('.rd-ball')
  try {
    assert.equal(p.calls.filter(call => call.path.endsWith('/display')).length, 0)
    assert.doesNotMatch(row('run-c')?.textContent ?? '', /配置已删除/)
  } finally { scan.resolve(scanOf(WS_A.path, [a, b], [], [])); await p.refresh() }
})

test('31 摘要未决或读取失败的终态行不进入已删除配置的批量清理', async t => {
  const pending = Promise.withResolvers()
  const runs = [{ ...run('gone'), configLabel: '已删项' }]
  const { p, q, row, click, writes } = await panel(t, { runs, routes({ path }) {
    if (path.endsWith('/display')) return pending.promise
  } })
  runs.push(run('c'))
  await p.emitFrame({ ...run('c'), kind: 'state' })
  assert.match(row('run-c').textContent, /配置状态未知/)
  await click('.rd-more summary')
  await click('[data-menu-item="clearDeleted"]')
  assert.match(q('[data-role="confirm"]').textContent, /清理当前工作区中 1 条已删除配置的运行记录/)
  await click('[data-role="confirm-cancel"]')
  pending.resolve({ ok: false, code: 'network' })
  await p.refresh()
  await click('.rd-more summary')
  await click('[data-menu-item="clearDeleted"]')
  assert.match(q('[data-role="confirm"]').textContent, /清理当前工作区中 1 条已删除配置的运行记录/)
  await p.click(q('[data-role="confirm-ok"]'))
  assert.deepEqual(writes().map(call => call.path), ['/runs/run-gone'])
})

test('31 操作回读等待扫描期间重连新增运行，保留补读的配置标题', async t => {
  const pending = Promise.withResolvers()
  let stopping = false
  const runs = [run('a', 'running')]
  const { p, row, menu } = await panel(t, { runs, routes({ path }) {
    if (path.endsWith('/stop')) stopping = true
    if (path === '/scan' && stopping) return pending.promise
    if (path.endsWith('/display')) return { ok: true, config: entry('c', '重连新增', 3000) }
  } })
  await menu('run-a', 'stop')
  const source = p.sources.find(item => !item.url.includes('runId='))
  await p.deliverRaw(source, 'error', {})
  runs.push(run('c', 'running'))
  await p.deliverRaw(source, 'open', {})
  assert.match(row('run-c').textContent, /重连新增/)
  pending.resolve(scanOf(WS_A.path, [a, b], [], []))
  await p.refresh()
  assert.match(row('run-c').textContent, /重连新增/)
  assert.equal(p.calls.filter(call => call.path.endsWith('/display')).length, 1)
})

test('31 老扫描响应来得比重放晚，不能抹掉重放新增的标题', async t => {
  const pending = Promise.withResolvers(), runs = []
  let refreshing = false
  const { p, row, click } = await panel(t, { runs, routes({ path }) {
    if (path === '/scan' && refreshing) return pending.promise
    if (path === '/runs/run-c/display') return { ok: true, config: entry('c', '新增标题', 3000) }
  } })
  refreshing = true
  await click('[data-role="reload"]')
  runs.push(run('c', 'running'))
  const source = p.sources.find(item => !item.url.includes('runId='))
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  assert.match(row('run-c').textContent, /新增标题/)
  pending.resolve(scanOf(WS_A.path, [a, b], [], []))
  await p.refresh()
  assert.match(row('run-c').textContent, /新增标题/)
})

for (const recovery of ['计数校准', '断线重放']) {
  test(`31 ${recovery}补到新运行时获取配置标题，不误报孤儿`, async t => {
    const runs = []
    const { p, row, q } = await panel(t, { runs, routes: ({ path }) => path === '/runs/run-c/display'
      ? { ok: true, config: entry('c', '补到的任务', 3000) } : undefined })
    runs.push(run('c', 'running'))
    if (recovery === '计数校准') {
      await p.emitBus({ type: 'run-counts', ok: true, runs: [{ runId: 'run-c', runSeq: 1, state: 'running' }] })
    } else {
      const source = p.sources.find(source => !source.url.includes('runId='))
      await p.deliverRaw(source, 'error', {})
      await p.deliverRaw(source, 'open', {})
    }
    await p.click(row('run-c'))
    assert.match(row('run-c').textContent, /补到的任务/)
    assert.doesNotMatch(q('.rd-list').textContent, /配置已删除/)
  })
}

test('32 运行库损坏且未取得路径时不提供无效操作', async t => {
  const { q } = await panel(t, { routes: ({ path }) => path === '/runs'
    ? { ok: false, code: 'store/corrupted', store: 'runs', reason: 'config-duplicate' } : undefined })
  const block = q('[data-role="store-corrupted"]')
  assert.match(block.textContent, /运行记录文件损坏/)
  assert.equal(block.querySelectorAll('button').length, 0)
})

test('31 摘要等待中和失败后不误报已删除，切行可重试，确认空结果才按孤儿显示', async t => {
  let reads = 0
  const { p, row } = await panel(t, { routes({ path }) {
    if (path === '/runs/run-c/display') return ++reads === 1 ? { ok: false, code: 'network' } : { ok: true, config: null }
  } })
  const release = p.hold('/runs/run-c/display')
  try {
    await p.emitFrame({ kind: 'state', ...run('c', 'running') })
    await p.emitFrame({ kind: 'state', ...run('c', 'running') })
    assert.doesNotMatch(row('run-c').textContent, /已删除/)
  } finally { release() }
  await p.refresh()
  assert.equal(reads, 1)
  assert.doesNotMatch(row('run-c').textContent, /已删除/)
  await p.click(row('run-c'))
  assert.equal(reads, 2)
  assert.match(row('run-c').textContent, /配置已删除/)
})

test('39 Windows 主机路径原样复制，即便有弹窗能力也不导航', async t => {
  const tasksPath = 'C:\\工作\\.vscode\\tasks.json'
  const { p, click } = await panel(t, { routes: ({ path }) => path === '/scan'
    ? { ok: false, code: 'config/corrupted', reason: 'syntax-error', tasksPath } : undefined })
  const attempted = [], copied = []
  p.dom.window.open = url => { attempted.push(url); return null }
  p.dom.window.navigator.clipboard = { writeText: async value => copied.push(value) }
  await click('[data-action="copy-files"]')
  assert.deepEqual(copied, [tasksPath])
  assert.deepEqual(attempted, [])
})

test('32 运行库损坏时复制路径失败，错误在损坏块内可见；重新复制成功给出反馈', async t => {
  const { p, q, click } = await panel(t, { routes: ({ path }) => path === '/runs'
    ? { ok: false, code: 'store/corrupted', store: 'runs', path: '/data/runs.json' } : undefined })
  const copied = []
  p.dom.window.navigator.clipboard = { writeText: async text => { if (copied.push(text) === 1) throw Error('denied') } }
  const block = () => q('[data-role="store-corrupted"]').textContent
  await click('[data-role="store-copy-path"]')
  assert.match(block(), /复制失败/)
  await click('[data-role="store-copy-path"]')
  assert.match(block(), /已复制/)
  assert.doesNotMatch(block(), /复制失败/)
  assert.deepEqual(copied, ['/data/runs.json', '/data/runs.json'])
})

test('33 坏行统计包含服务端丢弃、解包丢弃和去重，刷新后不累计', async t => {
  const { q, click } = await panel(t, { routes: ({ path }) => path === '/runs'
    ? { ok: true, runs: [run('a'), {}, run('a')], droppedCount: 3 } : undefined })
  assert.match(q('.rd-list-pane').textContent, /有 5 条记录/)
  await click('[data-role="reload"]')
  assert.match(q('.rd-list-pane').textContent, /有 5 条记录/)
})

test('33 服务端丢弃全部运行行也显示条数，下一份干净快照清除诊断', async t => {
  let droppedCount = 3
  const { q, click } = await panel(t, { configs: [], routes: ({ path }) => path === '/runs'
    ? { ok: true, runs: [], droppedCount } : undefined })
  assert.match(q('.rd-list-pane').textContent, /有 3 条记录/)
  droppedCount = 0
  await click('[data-role="reload"]')
  assert.doesNotMatch(q('.rd-list-pane').textContent, /条记录的关键字段/)
})

test('34 选择甲，乙的菜单二次确认只打开乙的原始日志', async t => {
  const { p, q, click, row } = await panel(t, { runs: [run('a'), run('b')] })
  const opened = []
  p.dom.window.open = url => { opened.push(url); return {} }
  await p.click(row('run-a'))
  await p.contextMenu(row('run-b'))
  await click('[data-role="open-log-file"]')
  assert.deepEqual(opened, [])
  await click('[data-role="open-log-file"]')
  assert.deepEqual(opened, [`/api/dsh-run-dashboard/runs/run-b/raw?workspaceId=${WS_A.workspaceId}`])
  assert.equal(q('.rd-row[aria-selected="true"]').dataset.runId, 'run-a')
})

test('35 选中甲，乙已有终态，乙启动被拒不能切走甲的日志', async t => {
  const { p, q, row, menu } = await panel(t, { runs: [run('a'), run('b')], routes({ path, method }) {
    if (path === '/runs' && method === 'POST') return { ok: false, code: 'config/invalid' }
    if (path === '/runs/run-a/log') return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'A', byteStart: 0 }], nextByte: 2, atEnd: true }
  } })
  await p.click(row('run-a'))
  await menu('run-b', 'run')
  assert.match(q('.rd-list-pane').textContent, /运行被拒/)
  assert.equal(q('.rd-row[aria-selected="true"]').dataset.runId, 'run-a')
  assert.equal(q('.rd-log-text')?.textContent, 'A')
  assert.equal(p.calls.some(call => call.path === '/runs/run-b/log'), false)
})

test('38 刷新后旧折叠冲突不能回滚其他窗口已写入的折叠值', async t => {
  const patch = Promise.withResolvers()
  let collapsed = false
  const { p, click, q } = await panel(t, { routes({ path }) {
    if (path === '/scan') return { ...scanOf(WS_A.path, [{ ...a, group: '组' }], [{ name: '组', collapsed }], []), revision: collapsed ? 2 : 1 }
    if (path === '/groups') return patch.promise
  } })
  await click('[data-group-name="组"]')
  collapsed = true
  await click('[data-role="reload"]')
  patch.resolve({ ok: false, code: 'config/conflict' })
  await p.refresh()
  assert.equal(q('[data-group-name="组"]').getAttribute('aria-expanded'), 'false')
})

for (const offline of [true, false]) {
  test(`38 折叠分组${offline ? '断网' : '冲突'}后还原并给出重试原因`, async t => {
    const { click, q } = await panel(t, { configs: [{ ...a, group: '组' }], groups: [{ name: '组', collapsed: false }], routes({ path }) {
      if (path !== '/groups') return
      if (offline) throw Error('offline')
      return { ok: false, code: 'config/conflict', reason: 'external-change' }
    } })
    await click('[data-group-name="组"]')
    assert.equal(q('[data-group-name="组"]').getAttribute('aria-expanded'), 'true')
    assert.match(q('.rd-list-pane').textContent, offline ? /撤销.*网络.*重新加载/ : /撤销.*外部修改.*重新加载/)
  })
}

test('12 已提交删除但归档不可读且无运行号，提示按配置重试而不是清理无效编号', async t => {
  const { click, q } = await panel(t, { routes: ({ path }) => path === '/configs' ? {
    ok: true, configId: 'a', revision: 2, base: { ledger: { configs: [b] }, tasks: [] },
    cleanupFailures: [{ configId: 'a', reason: 'previous-runs-unavailable', code: 'internal' }],
  } : undefined })
  await click('[data-role="open-configs"]')
  await click('[data-editor-action="delete"]')
  await click('[data-role="editor-delete-confirm"]')
  const message = q('.rd-editor [role="alert"]').textContent
  assert.match(message, /已删除.*修复.*run\.clear.*configId=a&confirm=true/)
  assert.doesNotMatch(message, /undefined|清理已删除配置/)
})

for (const rebuilding of [false, true]) {
  test(`22 ${rebuilding ? '重建' : '删除'}回滚不完整时提醒核对两文件而不是普通重试`, async t => {
    const { q, click } = await panel(t, { routes({ path }) {
      if (rebuilding && path === '/scan') return { ok: false, code: 'config/corrupted', reason: 'tasks-file-missing', workspace: WS_A.path }
      if (path === '/configs' || path === '/tasks/rebuild') return { ok: false, code: 'config/conflict', keptExternal: true, inconsistent: true }
    } })
    if (rebuilding) {
      await click('[data-action="rebuild-tasks"]')
      await click('[data-role="confirm-ok"]')
    } else {
      await click('[data-role="open-configs"]')
      await click('[data-editor-action="delete"]')
      await click('[data-role="editor-delete-confirm"]')
    }
    const text = q(rebuilding ? '.rd-list-pane' : '.rd-editor').textContent
    assert.match(text, /保留.*外部/)
    assert.match(text, /不一致.*核对.*重新/)
  })
}

const output = (p, startByte, endByte, text) => p.deliverRaw(p.selectedSources().at(-1), 'message', {
  data: JSON.stringify({ kind: 'output', runId: 'run-a', runSeq: 1, startByte, endByte, text }),
})

test('30 帧边界落在空行后：下一行保留原始行号和字节偏移', async t => {
  const { p, q, click } = await panel(t, { runs: [run('a', 'running')] })
  await click('[data-run-id="run-a"]')
  await output(p, 0, 3, 'a\n\n')
  await output(p, 3, 5, 'b\n')
  assert.equal(q('[data-log-line="3"]')?.textContent, 'b')
  const { appendLogText, anchorOf } = p.exports.__testing
  const split = appendLogText([], 'a\n\n')
  assert.equal(anchorOf(split, 1).endByte, 3)
  assert.equal(appendLogText(split, 'b\n').at(-1).byteStart, 3)
})

test('30 真替换字符和坏字节在同帧出现时，可按源字节切去已有前缀', async t => {
  const { p, q, click } = await panel(t, { runs: [run('a', 'running')] })
  await click('[data-run-id="run-a"]')
  const transmitted = frameText(Buffer.concat([Buffer.from('𠮷\ufffd\n'), Buffer.from([255, 10])]))
  assert.deepEqual(transmitted.literalReplacements, [2])
  await output(p, 0, 8, '𠮷\ufffd\n')
  await p.deliverRaw(p.selectedSources().at(-1), 'message', { data: JSON.stringify({
    kind: 'output', runId: 'run-a', runSeq: 1, startByte: 0, endByte: 10, ...transmitted,
  }) })
  assert.equal(q('[data-log-line="2"]')?.textContent, '\ufffd')
})

test('30 非法字节紧邻 LF，HTTP 页接增量保留源分行', async t => {
  const { p, q, click } = await panel(t, { runs: [run('a', 'running')], routes: ({ path }) => path.endsWith('/log')
    ? { ok: true, runSeq: 1, lines: [{ line: 1, byteStart: 0, text: '\ufffd', ended: true }], nextByte: 2, atEnd: true } : undefined })
  await click('[data-run-id="run-a"]')
  await output(p, 2, 4, 'b\n')
  assert.equal(q('[data-log-line="1"]')?.textContent, '\ufffd')
  assert.equal(q('[data-log-line="2"]')?.textContent, 'b')
})

test('30 补读到达前又收坏字节帧和下一行，按源字节释放且不再补读', async t => {
  const wait = Promise.withResolvers()
  const lines = [1, 2].map(line => ({ line, byteStart: (line - 1) * 2, text: '\ufffd', ended: true }))
  const page = count => ({ ok: true, runSeq: 1, lines: lines.slice(0, count), nextByte: count * 2, totalBytes: count * 2, atEnd: true })
  let calls = 0
  const { p, q, click } = await panel(t, { runs: [run('a', 'running')], routes({ path }) {
    if (path.endsWith('/log')) return [page(0), wait.promise, page(2)][calls++] ?? page(2)
  } })
  await click('[data-run-id="run-a"]')
  const source = p.sources.find(item => !item.url.includes('runId='))
  await p.deliverRaw(source, 'error', {})
  await p.deliverRaw(source, 'open', {})
  await output(p, 0, 2, '\ufffd\n')
  await output(p, 2, 4, '\ufffd\n')
  await output(p, 4, 6, 'b\n')
  wait.resolve(page(1))
  await p.refresh()
  assert.equal(q('[data-log-line="2"]')?.textContent, '\ufffd')
  assert.equal(q('[data-log-line="3"]')?.textContent, 'b')
  for (let start = 6; start < 106; start += 2) await output(p, start, start + 2, '\ufffd\n')
  assert.equal(calls, 2)
})

test('30 增量含坏字节且与旧页重叠，按原始偏移去重', async t => {
  let ready = false
  const { p, q, click } = await panel(t, { runs: [run('a', 'running')], routes({ path }) {
    if (!path.endsWith('/log')) return
    const lines = [{ line: 1, byteStart: 0, text: '\ufffd', ended: true }]
    if (ready) lines.push({ line: 2, byteStart: 2, text: 'b' })
    return { ok: true, runSeq: 1, lines, nextByte: ready ? 4 : 2, totalBytes: ready ? 4 : 2, atEnd: true }
  } })
  await click('[data-run-id="run-a"]')
  ready = true
  await output(p, 0, 4, '\ufffd\nb\n')
  assert.equal(q('[data-log-line="1"]')?.textContent, '\ufffd')
  assert.equal(q('[data-log-line="2"]')?.textContent, 'b')
})
