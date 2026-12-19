import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

const run = {
  runId: 'r-end', workspace: '/work/a', configId: 'c1', state: 'stop-unconfirmed-live',
  runSeq: 3, cleared: true, logPath: '/logs/end.log', badge: '运行中', failureMark: null,
  failureDetail: null, history: '等待退出确认', queued: false, queuePosition: null,
}

function frame(kind, more = {}) {
  return { kind, runId: run.runId, runSeq: run.runSeq, ...more }
}

async function open(t, playback = {}) {
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      const { panelRunSeq = 3, includeLateTail = false } = playback
      if (path === '/scan') return scanOf('/work/a', [config('/c1', 1000)], [], [])
      if (path === '/runs/r-end/log') {
        const upper = panelRunSeq === 3 ? (includeLateTail ? 11 : 5) : 6
        return { ok: true, runSeq: panelRunSeq, totalBytes: upper, lines: [{ line: 1, byteStart: 0, text: panelRunSeq === 3 ? 'live\n' : 'fresh\n' }, ...(includeLateTail ? [{ line: 2, byteStart: 5, text: 'late!\n' }] : [])], nextByte: upper, atEnd: false, lossy: false }
      }
      if (path === '/runs') return { ok: true, runs: [{ ...run, runSeq: panelRunSeq }] }
      return { ok: true }
    },
  })
  t.after(() => panel.dispose())
  await panel.refresh()
  await panel.click(panel.document.querySelector('.rd-ball'))
  await panel.click(panel.document.querySelector('.rd-row[data-run-id="r-end"]'))
  await panel.refresh()
  return panel
}

test('终止帧后同一代帧即便留在本地也不追加或显示', async (t) => {
  const panel = await open(t)
  const source = panel.selectedSources().at(-1)
  await deliver(panel, source, frame('end', { reason: 'abandoned' }))
  await deliver(panel, source, frame('output', { startByte: 5, endByte: 11, text: 'late!\n' }))
  assert.doesNotMatch(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /late!/)
  await deliver(panel, panel.sources.find(candidate => !candidate.url.includes('runId=')), frame('end', { reason: 'abandoned' }))
  await deliver(panel, panel.sources.find(candidate => !candidate.url.includes('runId=')), frame('state', { state: 'failed-exit', failureMark: 'failed-exit' }))
  assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /live/)
})

test('同代终帧后的状态通知不重新引入日志中的迟到尾部', async t => {
  const playback = {}
  const panel = await open(t, playback)
  const source = panel.selectedSources().at(-1)
  await deliver(panel, source, frame('end', { reason: 'abandoned' }))
  playback.includeLateTail = true
  await deliver(panel, source, frame('state', { state: 'failed-exit', failureMark: 'failed-exit' }))
  assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /live/)
  await panel.refresh()
  assert.doesNotMatch(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /late!/)
  assert.ok(panel.calls.some(call => call.path.includes('/log')), '已实际打开日志')
})

async function deliver(panel, source, message) {
  await panel.React.act(async () => { source.deliver('message', { data: JSON.stringify(message) }) })
  await panel.refresh()
}

test('同代选定流终帧后立即迟到输出不显示', async t => {
  const panel = await open(t)
  const source = panel.selectedSources().at(-1)
  assert.ok(source !== undefined, '选中流连接')
  assert.doesNotMatch(panel.document.querySelector('.rd-log-pane').textContent, /late!/, '打开时只加载本例的初始日志')
  await deliver(panel, source, frame('end', { reason: 'abandoned' }))
  await deliver(panel, source, frame('output', { startByte: 5, endByte: 11, text: 'late!\n' }))
  assert.equal(panel.document.querySelector('.rd-log-pane')?.textContent.includes('late!'), false)
})

test('旧代终结帧不使新一代输出被拒', async (t) => {
  const playback = {}
  const panel = await open(t, playback)
  const old = panel.selectedSources().at(-1)
  playback.panelRunSeq = 4
  const fresh = frame('state', { runSeq: 4, state: 'running' })
  await deliver(panel, old, fresh)
  const next = panel.selectedSources().at(-1)
  assert.notEqual(old, next, '新代会重开订阅')
  assert.equal(old.readyState, 2)
  assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /fresh/)
  await deliver(panel, next, frame('output', { runSeq: 4, startByte: 6, endByte: 12, text: 'later\n' }))
  assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /fresh.*later/)
})

test('新代到达后再收到旧终止帧不更改当前代', async (t) => {
  const playback = {}
  const panel = await open(t, playback)
  const old = panel.selectedSources().at(-1)
  playback.panelRunSeq = 4
  await deliver(panel, old, frame('state', { runSeq: 4, state: 'running' }))
  const next = panel.selectedSources().at(-1)
  await deliver(panel, old, frame('end', { reason: 'abandoned' }))
  await deliver(panel, next, frame('output', { runSeq: 4, startByte: 6, endByte: 12, text: 'later\n' }))
  assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /fresh.*later/)
})
