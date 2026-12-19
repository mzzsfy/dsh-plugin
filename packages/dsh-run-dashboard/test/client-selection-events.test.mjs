import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { WS_A, WS_B, SESSION_A, SESSION_B, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const entry = (name = '任务甲') => config('site', 1000, { name, label: name })
const record = (patch = {}) => ({ runId: 'run-site', configId: 'site', configLabel: '任务甲', workspace: WS_A.path, state: 'running', runSeq: 1, cleared: true, ...patch })
async function open(t, initial = []) {
  const disk = { configs: [entry()], runs: initial }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, headers }) => {
      const b = headers['x-dsh-session-id'] === SESSION_B
      if (path === '/scan') return scanOf(b ? WS_B.path : WS_A.path, b ? [entry('任务乙')] : disk.configs, [], [])
      if (path === '/runs') return { ok: true, runs: disk.runs }
      if (path === '/runs/other/display') return { ok: true, config: entry('任务乙') }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ text: '原始输出', line: 1, byteStart: 0, ended: true }], nextByte: 12, atEnd: true, atStart: true, lineCount: 1 }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = s => plugin.document.querySelector(s)
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row[data-config-id="site"]'))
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
  assert.match(text(), /任务甲/)
  assert.match(text(), /配置尚无记录/)
  assert.doesNotMatch(text(), /任务乙/)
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
  assert.match(text(), /任务乙/)
  assert.match(text(), /原始输出/)
  await plugin.emitFrame({ kind: 'end', runId: 'other', runSeq: 1, reason: 'cleared' })
  assert.equal(plugin.pageSession.selectedRunId, null)
  assert.equal(plugin.pageSession.selectedWorkspacePath, WS_B.path)
  assert.match(text(), /任务乙/)
  assert.match(text(), /配置尚无记录/)
  assert.doesNotMatch(text(), /任务甲|原始输出/)
})

test('ACC-LIST-53 仅从记录订阅收到删除帧也校正选择；迟到的旧代帧无效', async t => {
  const { plugin, text } = await open(t, [record()])
  const source = plugin.sources.findLast(source => source.url.includes('runId=run-site'))
  const deliver = runSeq => plugin.deliverRaw(source, 'message', { data: JSON.stringify({ kind: 'end', runId: 'run-site', runSeq, reason: 'cancelled' }) })
  await deliver(2)
  assert.match(text(), /原始输出/)
  await deliver(1)
  assert.match(text(), /配置尚无记录/)
  assert.doesNotMatch(text(), /日志流已结束|原始输出/)
})

test('ACC-LIST-53 只选了空配置，删除后有记录就切孤儿、没有记录就清除', async t => {
  const { plugin, disk, refresh, text } = await open(t)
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
  assert.match(text(), /新名称/)
  await plugin.emitFrame({ kind: 'end', runId: 'run-site', runSeq: 1, reason: 'abandoned' })
  await plugin.emitFrame({ kind: 'state', ...record({ state: 'failed-exit' }) })
  retained()
})

test('ACC-LIST-55 重读同时失去配置和记录时清除选择；只删配置时仍保留已有的孤儿日志', async t => {
  const { plugin, disk, refresh, text } = await open(t, [record({ state: 'stopped' })])
  disk.configs = []
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, 'run-site')
  assert.match(text(), /原始输出/)
  disk.runs = []
  await refresh()
  assert.equal(plugin.pageSession.selectedRunId, null)
  assert.equal(plugin.pageSession.selectedConfigId, null)
  assert.match(text(), /未选中运行记录/)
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
