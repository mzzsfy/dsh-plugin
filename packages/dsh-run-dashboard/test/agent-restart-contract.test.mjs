import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createActionTools } from '../src/tool.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-restart-'))
  const workspace = join(root, 'current')
  const other = join(root, 'other')
  const dataDir = join(root, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: ws => workspaceStore.read(ws),
    scanWorkspace: ws => workspaceStore.scan(ws),
    spawnProcess: () => assert.fail('拒绝重启和查询记录均不应拉起进程'),
  })
  t.after(async () => {
    try { await service.shutdown() } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
  })
  for (const dir of [workspace, other, dataDir]) await mkdir(dir)
  await service.init()
  const [run, config] = createActionTools({ call: (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true }) })
  const invoke = args => (args.action === 'config.save' ? config : run).execute(args, {})
  function seed(ws, configId, state) {
    const { runId } = service.store.create({ workspace: ws, configId })
    service.store.update(runId, {
      state, queued: state === 'queued', queuePosition: state === 'queued' ? 1 : null,
      restartTransaction: state === 'restarting' ? 'preparing' : null,
    })
    return runId
  }
  return { workspace, other, service, invoke, seed }
}

for (const [states, code] of [
  [['queued', 'building', 'starting', 'restarting', 'stopping'], 'run/conflict'],
  [['exited', 'stopped', 'failed-exit', 'failed-spawn', 'failed-build', 'failed-beforeRun'], 'run/not-restartable'],
]) {
  for (const state of states) {
    test(`ACC-AGENT-15 restart ${state} 返回 ${code}、原始 state 与业务 reason`, async t => {
      const { workspace, invoke, seed } = await fixture(t)
      const configuration = { configId: 'demo', label: 'demo', command: process.execPath, args: ['--version'] }
      const saved = await invoke({ action: 'config.save', data: configuration })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      const runId = seed(workspace, configuration.configId, state)

      const result = await invoke({ action: 'restart', id: runId })

      assert.equal(result.ok, false)
      assert.equal(result.code, code)
      assert.equal(result.state, state)
      if (code === 'run/conflict') assert.equal(result.reason, 'active-run')
      else assert.match(result.reason, /\S/, '第 12 节要求所有业务错误带 reason，未限定终态 reason 的枚举')
    })
  }
}

test('ACC-AGENT-46 list 跨工作区并行探测一批，返回确认退出与探测失败后的内部状态', async t => {
  const { workspace, other, service, invoke, seed } = await fixture(t)
  const confirmed = seed(other, 'confirmed', 'stop-unconfirmed-live')
  const unreachable = seed(workspace, 'unreachable', 'stop-unconfirmed-live')
  const terminal = seed(other, 'terminal', 'exited')
  const probes = []
  let inFlight = 0
  let peak = 0
  service.processes.probeExit = async runId => {
    probes.push(runId)
    peak = Math.max(peak, ++inFlight)
    await new Promise(resolve => setImmediate(resolve))
    inFlight--
    if (runId === unreachable) throw new Error('目标不可达')
    return { state: 'exited', code: 0 }
  }
  service.processes.carrierState = async () => 'clean'

  const result = await service.runAction('list', {}, {})

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(probes.sort(), [confirmed, unreachable].sort())
  assert.equal(peak, 2)
  assert.equal(result.runs.length, 3)
  assert.deepEqual(new Map(result.runs.map(row => [row.runId, [row.workspace, row.state]])), new Map([
    [confirmed, [other, 'exited']],
    [unreachable, [workspace, 'stop-unconfirmed-live']],
    [terminal, [other, 'exited']],
  ]))
  assert.deepEqual((await invoke({ action: 'list' })).runs.map(row => row.runId), [unreachable])
})
