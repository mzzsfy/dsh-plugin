import { test } from 'node:test'
import assert from 'node:assert/strict'
import { config, loadPlugin, scanOf, sessionsState, workspacesState, SESSION_A, WS_A, WS_B } from './helpers/panel-harness.mjs'

const run = (configId, state, fields = {}) => ({ runId: `r-${configId}`, configId, workspace: WS_A.path, runSeq: 1, state, ...fields })
const configs = [config('web', 1), config('db', 2)]
const mount = async (getRuns, list = configs, groups = []) => {
  const p = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes({ path }) {
      if (path === '/scan') return scanOf(WS_A.path, list, groups, [])
      if (path === '/runs') return getRuns()
      if (path.endsWith('/log')) return { ok: true, lines: ['ready'], runSeq: 1, nextByte: 5, atEnd: true }
      return { ok: true }
    },
  })
  const node = selector => p.document.querySelector(selector)
  const badge = node('.rd-ball').textContent
  await p.click(node('.rd-ball'))
  return { p, node, badge }
}

test('首读 runs 抛错：悬浮球按零隐藏，行与选中的日志均为未知，不允许以未运行状态启动；重试恢复', async () => {
  let offline = true
  const { p, node } = await mount(() => {
    if (offline) throw new Error('offline')
    return { ok: true, runs: [run('web', 'running')] }
  })
  assert.equal(node('.rd-ball-badge'), null, '运行状态读取失败时按零个运行中隐藏徽章')
  const row = node('[data-config-id="web"]')
  assert.equal(row.dataset.state, 'unknown')
  await p.click(row)
  assert.match(node('.rd-log-pane').textContent, /状态未知/)
  assert.equal(row.querySelector('[data-action="run"]').disabled, true)
  await p.contextMenu(row)
  assert.equal(node('[data-menu-item="run"]').disabled, true)
  offline = false
  await p.click(node('[data-role="retry-runs"]'))
  assert.equal(node('[data-config-id="web"]').dataset.state, 'running')
  assert.equal(node('[data-role="retry-runs"]'), null)
})

test('重连 runs 业务失败：保留已知行，明确过期，局部状态帧不能充当全量快照', async () => {
  let response = { ok: true, runs: [run('web', 'running')] }
  const { p, node } = await mount(() => response)
  const source = p.sources[0]
  await p.deliverRaw(source, 'error')
  response = { ok: false, code: 'network' }
  await p.deliverRaw(source, 'open')
  assert.match(node('.rd-list-pane').textContent, /快照已过期/)
  assert.equal(node('[data-run-id="r-web"]').dataset.state, 'running')
  await p.emitFrame({ kind: 'state', ...run('web', 'stopped') })
  assert.match(node('.rd-list-pane').textContent, /快照已过期/)
  response = { ok: true, runs: [] }
  await p.click(node('[data-role="reload"]'))
  assert.equal(node('[data-config-id="web"]').dataset.state, 'idle')
  assert.doesNotMatch(node('.rd-list-pane').textContent, /快照已过期/)
})

test('仅看异常：包含隐藏折叠失败、失联、残留、孤儿写失败、外区终态，去重且可处理', async () => {
  const runs = [run('web', 'running'), run('db', 'failed-spawn', { logWriteFailed: true }),
    run('lost', 'stop-unconfirmed-live'), run('left', 'stop-unconfirmed-cleanup'), run('write', 'running', { logWriteFailed: true }),
    run('foreign', 'failed-exit', { workspace: WS_B.path })]
  const { p, node } = await mount(() => ({ ok: true, runs }),
    [configs[0], config('db', 2, { group: 'ops', hidden: true }), config('lost', 3), config('left', 4)], [{ name: 'ops', collapsed: true }])
  assert.ok(!node('.rd-list-pane [data-role="only-issues"]'), '列表不应常驻异常筛选行')
  await p.typeInto(node('[data-role="list-search-input"]'), 'web')
  await p.click(node('.rd-more summary'))
  const toggle = node('.rd-more[open] [data-role="only-issues"]')
  assert.match(toggle?.closest('label').textContent ?? '', /只看异常.*5/)
  assert.ok(toggle.closest('.rd-listbar') === node('[data-role="show-hidden"]').closest('.rd-listbar'))
  await p.click(toggle)
  const ids = [...p.document.querySelectorAll('.rd-row')].map(row => row.dataset.runId).sort()
  assert.deepEqual(ids, ['r-db', 'r-foreign', 'r-left', 'r-lost', 'r-write'])
  await p.contextMenu(node('[data-run-id="r-left"]'))
  assert.equal(node('[data-menu-item="retryCleanup"]').disabled, false)
  if (!node('.rd-more').open) await p.click(node('.rd-more summary'))
  const active = node('.rd-more[open] [data-role="only-issues"]')
  assert.ok(active.checked)
  await p.click(active)
  assert.equal(node('[data-role="list-search-input"]').value, 'web')
  assert.equal(node('[data-run-id="r-db"]'), null)
  assert.ok(node('[data-run-id="r-web"]'))
  assert.ok(!p.calls.some(call => call.path === '/groups'))
})

test('只有外区异常时仍有更多菜单，异常清零后能从原菜单退出', async () => {
  const foreign = run('foreign', 'failed-exit', { workspace: WS_B.path })
  const { p, node } = await mount(() => ({ ok: true, runs: [foreign] }), [])
  assert.ok(node('.rd-more summary'), '外区异常筛选也应提供入口')
  await p.click(node('.rd-more summary'))
  assert.equal(node('[data-role="show-hidden"]'), null)
  await p.click(node('.rd-more[open] [data-role="only-issues"]'))
  await p.emitFrame({ kind: 'state', ...foreign, state: 'exited', exitCode: 0 })
  assert.match(node('.rd-list-pane').textContent, /没有异常任务/)
  if (!node('.rd-more').open) await p.click(node('.rd-more summary'))
  const toggle = node('.rd-more[open] [data-role="only-issues"]')
  assert.equal(toggle.checked, true)
  await p.click(toggle)
  assert.ok(!node('.rd-more'))
})

test('主命令就绪状态与进程运行分开，随帧更新；换代、停止或代次不符时不沿用', async () => {
  const readiness = (status, runSeq = 1) => ({ kind: 'log', runSeq, status })
  const { p, node } = await mount(() => ({ ok: true, runs: [run('web', 'running', { readiness: readiness('waiting') })] }))
  const row = () => node('[data-config-id="web"]')
  assert.match(row().textContent, /运行中.*等待就绪/)
  for (const [status, text] of [['timeout', '就绪超时'], ['cancelled', '就绪检查已取消']]) {
    await p.emitFrame({ kind: 'state', ...run('web', 'running', { readiness: readiness(status) }) })
    assert.match(row().textContent, new RegExp(`运行中.*${text}`))
  }
  await p.emitFrame({ kind: 'state', ...run('web', 'running', { readiness: readiness('ready') }) })
  assert.doesNotMatch(row().textContent, /已就绪/, '已就绪不占行内文字')
  await p.emitFrame({ kind: 'state', ...run('web', 'running', { environmentPending: true, readiness: readiness('ready') }) })
  assert.doesNotMatch(row().textContent, /就绪/)
  await p.emitFrame({ kind: 'state', ...run('web', 'running', { runSeq: 2, readiness: readiness('ready') }) })
  assert.doesNotMatch(row().textContent, /就绪/)
  await p.emitFrame({ kind: 'state', ...run('web', 'stopped', { runSeq: 2, readiness: readiness('ready', 2) }) })
  assert.doesNotMatch(row().textContent, /就绪/)
})
