// 批量放弃:更多菜单入口、多选、逐条提交、状态复核与结果反馈。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  SESSION_A,
  WS_A,
  WS_B,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const live = (runId, configId, workspace = WS_A.path, over = {}) => ({
  runId,
  configId,
  workspace,
  state: 'stop-unconfirmed-live',
  runSeq: 1,
  cleared: true,
  startedAt: '2026-01-02T03:04:05.000Z',
  logPath: `/logs/${runId}.log`,
  ...over,
})

const configs = [
  config('a1', 1, { label: '甲服务', command: 'alpha' }),
  config('a2', 2, { label: '乙服务', command: 'beta' }),
]

async function mount(t, { records, abandon } = {}) {
  const disk = records ?? [
    live('run-a1', 'a1'),
    live('run-a2', 'a2'),
    live('run-b1', 'b1', WS_B.path),
  ]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes({ path, method, body }) {
      if (path === '/scan') return scanOf(WS_A.path, configs, [], [])
      if (path === '/runs' && method === 'GET') return { ok: true, runs: disk.map(record => ({ ...record })) }
      if (path.endsWith('/abandon')) {
        const runId = decodeURIComponent(path.split('/')[2] ?? '')
        const record = disk.find(item => item.runId === runId)
        const result = abandon?.(runId, record) ?? { ok: true, runId, state: 'failed-exit', failureMark: 'failed-exit' }
        if (result?.ok === true && record !== undefined) {
          record.state = 'failed-exit'
          record.failureMark = 'failed-exit'
          record.exitCode = -1
        }
        return result
      }
      if (/^\/runs\/[^/]+\/log$/.test(path)) return { ok: true, lines: [], runSeq: 1, nextByte: 0, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return { plugin, disk }
}

const q = (plugin, selector) => plugin.document.querySelector(selector)
const more = async plugin => plugin.click(q(plugin, '.rd-more summary'))
const openBatch = async plugin => {
  await more(plugin)
  await plugin.click(q(plugin, '[data-role="batch-abandon"]'))
}
const abandonCalls = plugin => plugin.calls.filter(call => call.path.endsWith('/abandon'))
const choice = (plugin, runId) => q(plugin, `[data-role="confirm-choice"][data-choice-id="${runId}"]`)

test('批量放弃:入口在自动换行旁,候选包含其他工作区待确认任务', async t => {
  const { plugin } = await mount(t)
  await plugin.click(q(plugin, '.rd-row'))
  await more(plugin)
  const items = [...q(plugin, '.rd-listbar').children]
  const batch = q(plugin, '[data-role="batch-abandon"]')
  const wrap = q(plugin, '[data-role="log-wrap"]')?.closest('label')
  assert.ok(batch !== null, '批量放弃入口在更多菜单')
  assert.ok(wrap !== null, '选中日志后自动换行仍在')
  assert.equal(batch.textContent, '批量放弃')
  assert.equal(items.indexOf(wrap) - items.indexOf(batch), 1, '批量放弃紧邻自动换行')
  await plugin.click(q(plugin, '[data-role="batch-abandon"]'))
  const dialog = q(plugin, '[data-role="confirm"]')
  assert.ok(dialog !== null)
  assert.match(dialog.textContent, /可选 3 个/)
  assert.ok(choice(plugin, 'run-a1') !== null)
  assert.ok(choice(plugin, 'run-a2') !== null)
  assert.ok(choice(plugin, 'run-b1') !== null, '其他工作区待确认任务也可选择')
  assert.equal(q(plugin, '[data-role="confirm-ok"]').disabled, true, '未选择时不能放弃')
  assert.deepEqual(abandonCalls(plugin), [])
})

test('批量放弃:单选后确认只提交所选任务,全部成功后给出反馈并收起入口', async t => {
  const { plugin } = await mount(t)
  await openBatch(plugin)
  assert.equal(q(plugin, '[data-role="confirm-ok"]').disabled, true)
  await plugin.click(choice(plugin, 'run-a1'))
  await plugin.click(choice(plugin, 'run-b1'))
  assert.equal(q(plugin, '[data-role="confirm-ok"]').disabled, false)
  assert.equal(choice(plugin, 'run-a2').checked, false)
  await plugin.click(q(plugin, '[data-role="confirm-ok"]'))
  await plugin.waitFor(() => abandonCalls(plugin).length === 2, '等待两条放弃请求')
  await plugin.waitFor(() => plugin.document.body.textContent.includes('已放弃 2 个任务'), '等待批量反馈')

  assert.deepEqual(abandonCalls(plugin).map(call => [call.method, call.path, JSON.parse(call.body)]), [
    ['POST', '/runs/run-a1/abandon', { confirm: true }],
    ['POST', '/runs/run-b1/abandon', { confirm: true }],
  ])
  assert.equal(choice(plugin, 'run-a1'), null, '确认后对话框关闭')
  await more(plugin)
  assert.ok(q(plugin, '[data-role="batch-abandon"]') !== null, '仍有一个未确认任务，入口保留')
  await plugin.click(q(plugin, '.rd-more summary'))
  await openBatch(plugin)
  assert.ok(choice(plugin, 'run-a1') === null)
  assert.ok(choice(plugin, 'run-b1') === null)
  assert.ok(choice(plugin, 'run-a2') !== null)
})

test('批量放弃:全选、清空与取消不提交;某条状态变化时跳过并继续处理其余', async t => {
  const { plugin, disk } = await mount(t)
  await openBatch(plugin)
  await plugin.click(q(plugin, '[data-role="confirm-select-all"]'))
  assert.equal(choice(plugin, 'run-a1').checked, true)
  assert.equal(choice(plugin, 'run-a2').checked, true)
  assert.equal(choice(plugin, 'run-b1').checked, true)
  await plugin.click(q(plugin, '[data-role="confirm-select-all"]'))
  assert.equal(choice(plugin, 'run-a1').checked, false)
  assert.equal(q(plugin, '[data-role="confirm-ok"]').disabled, true)
  await plugin.keyDown(q(plugin, '[data-role="confirm-cancel"]'), 'Escape')
  assert.equal(q(plugin, '[data-role="confirm"]'), null)
  assert.deepEqual(abandonCalls(plugin), [])

  await openBatch(plugin)
  await plugin.click(q(plugin, '[data-role="confirm-select-all"]'))
  disk.find(record => record.runId === 'run-a2').state = 'stopped'
  disk.find(record => record.runId === 'run-a2').exitCode = 0
  await plugin.emitFrame({
    kind: 'state',
    runId: 'run-a2',
    configId: 'a2',
    workspace: WS_A.path,
    runSeq: 1,
    state: 'stopped',
    exitCode: 0,
  })
  const diskRecord = plugin.pageSession?.state?.runs?.find(run => run.runId === 'run-a2')
  assert.equal(diskRecord?.state, 'stopped', '状态变化先反映到面板')
  await plugin.click(q(plugin, '[data-role="confirm-ok"]'))
  await plugin.waitFor(() => abandonCalls(plugin).length === 2, '只处理仍可放弃的两条')
  await plugin.waitFor(
    () => plugin.document.body.textContent.includes('已放弃 2 个任务，1 个失败（任务状态已变化，不能再放弃）'),
    '等待部分失败反馈',
  )
  assert.deepEqual(abandonCalls(plugin).map(call => call.path), ['/runs/run-a1/abandon', '/runs/run-b1/abandon'])
})

test('批量放弃:部分请求失败仍继续,明确汇总成功数与失败原因', async t => {
  const { plugin } = await mount(t, {
    records: [live('run-a1', 'a1'), live('run-a2', 'a2')],
    abandon: runId => runId === 'run-a2'
      ? { ok: false, code: 'run/abandon-rejected', reason: 'not-unconfirmed-live' }
      : { ok: true, runId, state: 'failed-exit', failureMark: 'failed-exit' },
  })
  await openBatch(plugin)
  await plugin.click(choice(plugin, 'run-a1'))
  await plugin.click(choice(plugin, 'run-a2'))
  await plugin.click(q(plugin, '[data-role="confirm-ok"]'))
  await plugin.waitFor(() => abandonCalls(plugin).length === 2, '等待两条请求都发出')
  await plugin.waitFor(
    () => plugin.document.body.textContent.includes('已放弃 1 个任务，1 个失败（任务状态已变化，不能再放弃）'),
    '等待失败汇总',
  )
  assert.deepEqual(abandonCalls(plugin).map(call => call.path), ['/runs/run-a1/abandon', '/runs/run-a2/abandon'])
  assert.equal(plugin.pageSession.state.runs.find(run => run.runId === 'run-a2')?.state, 'stop-unconfirmed-live')
})
