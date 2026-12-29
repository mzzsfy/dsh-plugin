import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, WS_B, SESSION_A, SESSION_B, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const entry = (name = '任务甲') => config('site', 1000, { name, label: name })
const record = (patch = {}) => ({ runId: 'run-site', configId: 'site', configLabel: '任务甲', workspace: WS_A.path, state: 'running', runSeq: 1, cleared: true, ...patch })
async function open(t, initial = []) {
  const disk = { configs: [entry()], runs: initial, logSeq: 1, other: entry('任务乙') }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      const b = headers['x-dsh-session-id'] === SESSION_B
      if (path === '/scan') return scanOf(b ? WS_B.path : WS_A.path, b ? [entry('任务乙')] : disk.configs, [], [])
      if (path === '/runs') return { ok: true, runs: disk.runs }
      if (path === '/runs/other/display') return { ok: true, config: disk.other }
      if (path.endsWith('/log')) return { ok: true, runSeq: disk.logSeq, lines: [{ text: disk.logSeq === 1 ? '原始输出' : '新代输出', line: 1, byteStart: 0, ended: true }], nextByte: 13, atEnd: true, atStart: true, lineCount: 1 }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = s => plugin.document.querySelector(s)
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row[data-config-id="site"]'))
  const otherHeader = q('[data-role="other-header"]')
  if (otherHeader) await plugin.click(otherHeader)
  const global = plugin.sources.find(source => !source.url.includes('runId='))
  const replay = async () => {
    await plugin.deliverRaw(global, 'error', {})
    await plugin.deliverRaw(global, 'open', {})
    await plugin.refresh()
  }
  const refresh = () => plugin.click([...plugin.document.querySelectorAll('button')].find(el => (el.title || el.getAttribute('aria-label') || el.textContent) === '重新加载工作区'))
  const text = () => q('.rd-log-pane').textContent
  return { plugin, disk, q, replay, refresh, text }
}

for (const via of ['状态帧', '重连重放']) {
  test(`ACC-LIST-53 ${via}发现已选配置有了新记录，立即跟到新记录，不选另一工作区的同名项`, async t => {
    const { plugin, disk, replay, text } = await open(t)
    assert.match(text(), /配置尚无记录/)
    const other = record({ runId: 'other', workspace: WS_B.path })
    await plugin.emitFrame({ kind: 'state', ...other })
    assert.match(text(), /配置尚无记录/)
    if (via === '状态帧') await plugin.emitFrame({ kind: 'state', ...record() })
    else { disk.runs = [other, record()]; await replay() }
    assert.equal(plugin.pageSession.selectedRunId, 'run-site')
    assert.match(text(), /原始输出/)
  })
}

for (const reason of ['cleared', 'cancelled', 'interrupted']) {
  test(`ACC-LIST-53 ${reason} 删除记录但配置仍在，回到配置且没有流中断错误`, async t => {
    const { plugin, text } = await open(t, [record()])
    assert.match(text(), /原始输出/)
    await plugin.emitFrame({ kind: 'end', runId: 'run-site', runSeq: 1, reason })
    assert.equal(plugin.pageSession.selectedRunId, null)
    assert.equal(plugin.pageSession.selectedConfigId, 'site')
    assert.match(text(), /配置尚无记录/)
    assert.doesNotMatch(text(), /日志流已结束|原始输出|读取失败/)
  })
}

test('ACC-LIST-53 选中无记录配置后切换工作区，不借用新工作区的同 ID 名称或读取假日志', async t => {
  const { plugin, refresh, text } = await open(t)
  await plugin.setSessions(sessionsState(SESSION_B))
  await refresh()
  assert.equal(plugin.pageSession.selectedWorkspacePath, WS_A.path)
  assert.equal(plugin.pageSession.selectedDisplay?.label, '任务甲')
  assert.match(text(), /配置尚无记录/)
  assert.ok(!plugin.calls.some(call => call.path.endsWith('/log')))
})

test('ACC-LIST-53 关闭隐藏开关保留选中终态和日志，改选前不丢失临时行', async t => {
  const { plugin, q, text, disk, refresh } = await open(t, [record({ state: 'stopped' })])
  const toggle = () => plugin.click(q('input[type="checkbox"]'))
  await toggle()
  disk.configs[0].hidden = true
  await refresh()
  assert.equal(plugin.pageSession.list.showHidden, true)
  assert.ok(!q('.rd-row--temp'))
  await toggle()
  assert.equal(plugin.pageSession.list.showHidden, false)
  assert.equal(q('.rd-row--temp.rd-row--selected')?.dataset.runId, 'run-site')
  assert.match(text(), /原始输出/)
})

test('ACC-LIST-53 其他工作区离开运行中并从宿主移除，先保留日志，记录清理后回到原配置', async t => {
  const other = record({ workspace: WS_B.path, runId: 'other', configLabel: '任务乙' })
  const { plugin, q, text } = await open(t, [other])
  await plugin.click(q('.rd-row[data-kind="other"]'))
  await plugin.emitFrame({ kind: 'state', ...other, state: 'stopped' })
  await plugin.React.act(async () => plugin.snapshots.workspaces.set(workspacesState(WS_A)))
  await plugin.refresh()
  assert.equal(plugin.pageSession.selectedRunId, 'other')
  assert.equal(plugin.pageSession.selectedDisplay?.label, '任务乙')
  assert.equal(q('[data-role="other-header"] .rd-group__title').textContent, '其他工作区(0)')
  assert.equal(q('.rd-row[data-kind="other"]').getAttribute('aria-selected'), 'true')
  await plugin.click(q('[data-role="other-header"]'))
  assert.equal(q('.rd-row[data-kind="other"]'), null)
  assert.match(text(), /原始输出/)
  await plugin.emitFrame({ kind: 'end', runId: 'other', runSeq: 1, reason: 'cleared' })
  assert.equal(q('[data-role="other-header"]'), null)
  assert.equal(plugin.pageSession.selectedRunId, null)
  assert.equal(plugin.pageSession.selectedWorkspacePath, WS_B.path)
  assert.equal(plugin.pageSession.selectedDisplay?.label, '任务乙')
  assert.match(text(), /配置尚无记录/)
  assert.doesNotMatch(text(), /原始输出/)
})

test('ACC-LIST-53 仅从记录订阅收到同代删除帧也校正选择', async t => {
  const { plugin, text } = await open(t, [record()])
  await plugin.deliverRaw(plugin.selectedSources().at(-1), 'message', { data: JSON.stringify({ kind: 'end', runId: 'run-site', runSeq: 1, reason: 'cancelled' }) })
  assert.match(text(), /配置尚无记录/)
  assert.doesNotMatch(text(), /日志流已结束|原始输出/)
})

for (const frame of [
  { kind: 'end', reason: 'cancelled' },
  { kind: 'output', text: '帧不能直接追加\n', startByte: 0, endByte: 22 },
  { kind: 'state', ...record({ runSeq: 2 }) },
]) {
  test(`ACC-LIST-53 选中流高代 ${frame.kind} 只重开一次，当前连接再收到旧代删除不丢选择`, async t => {
    const { plugin, disk, text } = await open(t, [record()])
    const deliver = data => {
      const stream = plugin.selectedSources().findLast(source => source.readyState !== 2)
      assert.ok(stream, '有活动的记录订阅')
      return plugin.deliverRaw(stream, 'message', { data: JSON.stringify({ runId: 'run-site', ...data }) })
    }
    disk.logSeq = 2
    await deliver({ ...frame, runSeq: 2 })
    assert.doesNotMatch(text(), /第 \d+ 轮日志/)
    assert.match(text(), /新代输出/)
    await deliver({ kind: 'end', runSeq: 1, reason: 'cancelled' })
    assert.equal(plugin.pageSession.selectedRunId, 'run-site')
    assert.match(text(), /新代输出/)
    assert.doesNotMatch(text(), /原始输出|帧不能直接追加|配置尚无记录/)
    assert.equal(plugin.calls.filter(call => call.path.endsWith('/log')).length, 2)
  })
}

for (const exists of [true, false]) {
  test(`ACC-LIST-53 外区归属确认晚于记录清理：${exists ? '回到原配置' : '配置已删除则清除选择'}`, async t => {
    const other = record({ workspace: WS_B.path, runId: 'other', configLabel: '任务乙' })
    const { plugin, q, text, disk } = await open(t, [other])
    const release = plugin.hold('/runs/other/display')
    try {
      await plugin.click(q('.rd-row[data-kind="other"]'))
      assert.ok(plugin.calls.some(call => call.path === '/runs/other/display'))
      await plugin.emitFrame({ kind: 'end', runId: 'other', runSeq: 1, reason: 'cleared' })
      assert.doesNotMatch(text(), /原始输出/)
      assert.equal(plugin.pageSession.selectedDisplay?.label, '任务乙')
      assert.match(text(), /配置尚无记录/)
      if (!exists) disk.other = null
    } finally {
      release()
      await plugin.refresh()
    }
    assert.equal(plugin.pageSession.selectedRunId, null)
    assert.equal(plugin.pageSession.selectedWorkspacePath, exists ? WS_B.path : null)
    assert.match(text(), exists ? /配置尚无记录/ : /未选中运行记录/)
    assert.deepEqual(plugin.calls.filter(call => call.path.endsWith('/log')).map(call => call.path), ['/runs/other/log'])
  })
}

test('ACC-LIST-53 外区未找到配置时保留孤儿日志，直到记录也被清理', async t => {
  const other = record({ workspace: WS_B.path, runId: 'other', configLabel: '任务乙' })
  const { plugin, q, text, disk } = await open(t, [other])
  disk.other = null
  await plugin.click(q('.rd-row[data-kind="other"]'))
  assert.match(text(), /原始输出/)
  await plugin.emitFrame({ kind: 'end', runId: 'other', runSeq: 1, reason: 'cleared' })
  assert.match(text(), /未选中运行记录/)
})

test('ACC-LIST-53 改选再选同一外区记录，旧归属响应不能覆盖新名称', async t => {
  const other = record({ workspace: WS_B.path, runId: 'other', configLabel: '任务乙' })
  const { plugin, q, text, disk } = await open(t, [other])
  const requests = plugin.holdEach('/runs/other/display')
  await plugin.click(q('.rd-row[data-kind="other"]'))
  await requests.waitFor(1)
  await plugin.click(q('.rd-row[data-kind="config"]'))
  await plugin.click(q('.rd-row[data-kind="other"]'))
  await requests.waitFor(2)
  disk.other = entry('新名称')
  requests.release(1)
  await plugin.refresh()
  disk.other = entry('旧名称')
  requests.release(0)
  await plugin.refresh()
  await plugin.emitFrame({ kind: 'end', runId: 'other', runSeq: 1, reason: 'cleared' })
  assert.equal(plugin.pageSession.selectedDisplay?.label, '新名称')
  assert.match(text(), /配置尚无记录/)
})

test('ACC-LIST-53 只选了空配置，删除后有记录就切孤儿、没有记录就清除', async t => {
  const { plugin, disk, refresh, text, q } = await open(t)
  disk.configs = []
  disk.runs = [record({ state: 'stopped' })]
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, 'run-site')
  assert.match(text(), /原始输出/)
  disk.configs = [entry()]
  disk.runs = []
  await refresh()
  assert.match(text(), /配置尚无记录/)
  disk.configs = []
  await refresh()
  assert.equal(plugin.pageSession.selectedConfigId, null)
  assert.equal(q('.rd-log-pane'), null)
  assert.ok(q('[data-role="empty-guide"]'))
  disk.configs = [entry()]
  await refresh()
  assert.ok(q('.rd-splitter'))
  assert.match(text(), /未选中运行记录/)
})

test('ACC-LIST-54 复制、改名和改命令时保留记录视图；放弃确认只终结日志流', async t => {
  const { plugin, disk, refresh, text } = await open(t, [record({ state: 'stop-unconfirmed-live' })])
  const retained = () => {
    assert.equal(plugin.pageSession.selectedRunId, 'run-site')
    assert.match(text(), /原始输出/)
  }
  retained()
  disk.configs.push(config('copy', 2000, { label: '副本' }))
  await refresh()
  retained()
  disk.configs[0] = { ...entry('新名称'), command: 'new-command' }
  await refresh()
  retained()
  assert.equal(plugin.pageSession.selectedDisplay?.label, '新名称')
  await plugin.emitFrame({ kind: 'end', runId: 'run-site', runSeq: 1, reason: 'abandoned' })
  await plugin.emitFrame({ kind: 'state', ...record({ state: 'failed-exit' }) })
  retained()
})

test('ACC-LIST-55 重读同时失去配置和记录时清除选择；只删配置时仍保留已有的孤儿日志', async t => {
  const { plugin, disk, refresh, text, q } = await open(t, [record({ state: 'stopped' })])
  disk.configs = []
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, 'run-site')
  assert.match(text(), /原始输出/)
  disk.runs = []
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, null)
  assert.equal(plugin.pageSession.selectedConfigId, null)
  assert.equal(q('.rd-log-pane'), null)
  assert.ok(q('[data-role="empty-guide"]'))
})

test('ACC-LIST-55 同次读取配置和记录都消失，其他工作区同 ID 的运行不能抢走选择', async t => {
  const { plugin, disk, refresh, text } = await open(t, [record()])
  disk.configs = []
  disk.runs = [record({ workspace: WS_B.path, runId: 'other' })]
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, null)
  assert.equal(plugin.pageSession.selectedConfigId, null)
  assert.match(text(), /未选中运行记录/)
})
