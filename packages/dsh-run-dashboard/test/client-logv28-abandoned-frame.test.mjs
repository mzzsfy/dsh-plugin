import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'
import { applyRunFrame } from '../src/model/readout.js'

const run = {
  runId: 'r-abn', configId: 'c1', workspace: '/work/a', state: 'running',
  runSeq: 2, cleared: true, failureMark: null, failureDetail: null, history: '', queued: false, queuePosition: null,
}

function mount() {
  return loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('/c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ ...run, runSeq: 2, logPath: '/test/abn.log' }] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 2, lines: [{ line: 1, byteStart: 0, text: 'live', ended: true }], nextByte: 4, atStart: true, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
}

test('日志回归：同代全局状态帧不改已加载日志，选中订阅终帧有提示', async () => {
  const panel = await mount()
  try {
    await panel.refresh()
    await panel.click(panel.document.querySelector('.rd-ball'))
    await panel.click(panel.document.querySelector('.rd-row[data-run-id="r-abn"]'))
    await panel.refresh()
    const original = panel.pageSession.state.runs[0]
    assert.equal(original.state, 'running')
    const before = applyRunFrame([{ ...run, history: '已有内容' }], { kind: 'end', runId: 'r-abn', runSeq: 2, reason: 'abandoned' })
    assert.deepEqual(before[0], { ...run, history: '已有内容' }, '终结帧不删除记录也不提前写终态')

    await panel.emitFrame({ kind: 'end', runId: 'r-abn', runSeq: 2, reason: 'abandoned' })
    assert.equal(panel.document.querySelector('.rd-toast')?.textContent ?? null, null, '终态帧不承诺瞬时提示')
    assert.deepEqual(panel.pageSession.state.runs[0], original)
    assert.equal(panel.document.querySelector('.rd-row[data-run-id="r-abn"]')?.getAttribute('data-state'), 'running')
    assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /live/)
    assert.ok(panel.selectedSources().length > 0, '日志订阅已连接')
    const selected = panel.selectedSources().at(-1)
    await panel.React.act(async () => {
      selected.deliver('message', { data: JSON.stringify({ kind: 'end', runId: 'r-abn', runSeq: 2, reason: 'abandoned' }) })
    })
    await panel.refresh()
    assert.equal(panel.document.querySelector('.rd-toast')?.textContent ?? null, '日志流已结束', '选中日志的最后一代明示输出流结束')

    await panel.emitFrame({
      ...run, kind: 'state', state: 'failed-exit', failureMark: 'failed-exit',
      failureStage: '退出', failureDetail: '用户放弃确认，退出未被确认', exitCode: null,
      history: '已放弃退出确认，实例仍有残留',
    })
    assert.equal(panel.pageSession.state.runs.length, 1, '终态更新仍复用同一记录')
    assert.equal(panel.pageSession.state.runs[0].state, 'failed-exit')
    assert.equal(panel.pageSession.state.runs[0].failureMark, 'failed-exit')
    assert.equal(panel.document.querySelector('.rd-row[data-run-id="r-abn"]')?.getAttribute('data-state'), 'failed-exit')
    assert.match(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /live/, '终态状态帧不清空已加载日志')
    assert.equal(panel.document.querySelector('.rd-toast')?.textContent ?? null, '日志流已结束', '同代状态帧不清掉此前的输出流提醒')
  } finally {
    await panel.dispose()
  }
})

test('面板重开后悬浮球和选定日志保留，搜索条不在重开前残留', async () => {
  const panel = await mount()
  try {
    await panel.refresh()
    await panel.click(panel.document.querySelector('.rd-ball'))
    await panel.click(panel.document.querySelector('.rd-row[data-run-id="r-abn"]'))
    await panel.refresh()
    const find = () => [...panel.document.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === '搜索')
    await panel.click(find())
    const input = panel.document.querySelector('[data-find="input"]')
    assert.equal(panel.document.activeElement, input)
    await panel.typeInto(input, 'live')
    await panel.click(panel.document.querySelector('[data-find="prev"]'))
    assert.match(panel.document.querySelector('[data-find="count"]')?.textContent ?? '', /第 1 \/ 1 处/)
    await panel.click(panel.document.querySelector('.rd-float-close'))
    await panel.click(panel.document.querySelector('.rd-ball'))
    assert.equal(panel.document.querySelector('.rd-find'), null, '收起再展开清空搜索关键词并关闭搜索条')
    await panel.click(find())
    assert.equal(find().isConnected, true, '入口不随收起消失')
  } finally {
    await panel.dispose()
  }
})
