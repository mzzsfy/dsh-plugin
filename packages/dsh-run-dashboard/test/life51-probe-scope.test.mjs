// ACC-LIFE-51 / ACC-LIFE-38: 面板与注入工具只探测当前工作区，未限定范围的内部查询探测全部。
// 分类表里 running 可 restart。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, PROBE_BATCH_BOUND_MS } from '../src/lib/service.mjs'
import { createRecord } from '../src/lib/record.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { buttonTableOf } from '../src/client-list/menu.js'
import { createActionTools } from '../src/tool.mjs'

const CONFIG_ID = 'c-life51'
const GRACEFUL_MS = 60
const FORCE_MS = 500

async function withFixture(t, probeSpy) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life51-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } }),
    spawnProcess: () => { throw new Error('not used') },
  })
  await service.init()
  service.processes.probeExit = async (runId) => { probeSpy?.push(runId); return { state: 'running', code: null } }
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(30)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const seed = (runId, ws) => service.store.replace({
    ...createRecord({ runId, configId: CONFIG_ID, workspace: ws, now: new Date().toISOString() }),
    state: 'stop-unconfirmed-live', cleared: true, runSeq: 2, localExitSeq: 1,
  })
  return { service, seed }
}

test('ACC-LIFE-51 面板展开只探测已加载工作区，未限定范围的内部查询探测全部', async (t) => {
  const probed = []
  const fx = await withFixture(t, probed)
  fx.seed('r-w1', 'w1')
  fx.seed('r-w2', 'w2')

  // 面板展开:只探已加载工作区 w1,不碰 w2
  await fx.service.probeWorkspace('w1')
  assert.deepEqual(probed, ['r-w1'], '面板展开只探测已加载工作区的未确认记录')

  probed.length = 0
  await fx.service.listReport()
  assert.deepEqual([...probed].sort(), ['r-w1', 'r-w2'], '全局查询探测全部未确认记录')

  // 分类表:running 可 restart
  const table = buttonTableOf({ state: 'running', gray: null })
  const restart = table.find((entry) => entry.id === 'restart')
  assert.equal(restart.enabled, true, 'running 可 restart')
  assert.equal(restart.title, '重启')
  const stoppedTable = buttonTableOf({ state: 'stopped', gray: null })
  assert.equal(stoppedTable.find((entry) => entry.id === 'restart').enabled, false, '非 running 不可 restart')
})

test('面板和当前工作区的 runner_run.list 并发，共用探测且不触及其他工作区', async t => {
  const { service, seed } = await withFixture(t)
  seed('local', 'w1')
  seed('other', 'w2')
  const probe = Promise.withResolvers()
  const calls = []
  service.processes.probeExit = async id => {
    calls.push(id)
    return probe.promise
  }
  const [runner] = createActionTools({
    call: (action, args) => service.runAction(action, args, { workspaceScoped: true, workspace: 'w1' }),
  })
  const panel = service.probeWorkspace('w1')
  const query = runner.execute({ action: 'list' }, {})
  await new Promise(resolve => setImmediate(resolve))
  probe.resolve({ state: 'exited', code: 0 })
  const [, result] = await Promise.all([panel, query])
  assert.deepEqual(calls, ['local'])
  assert.deepEqual(result.runs.map(row => [row.runId, row.state]), [['local', 'exited']])
  assert.equal(service.recordOf('other').state, 'stop-unconfirmed-live')
})

test('面板与全局查询并发时只合并同一轮探测，另一工作区不被跳过', async t => {
  const { service, seed } = await withFixture(t)
  seed('local', 'w1')
  seed('other', 'w2')
  const first = Promise.withResolvers()
  const calls = []
  service.processes.probeExit = async runId => {
    calls.push(runId)
    return runId === 'local' ? first.promise : { state: 'exited', code: 0 }
  }
  const panel = service.probeWorkspace('w1')
  const all = service.listReport()
  first.resolve({ state: 'running' })
  const [, rows] = await Promise.all([panel, all])
  assert.deepEqual(calls.sort(), ['local', 'other'])
  assert.equal(rows.find(row => row.runId === 'other').state, 'exited')
  assert.equal(service.recordOf('local').state, 'stop-unconfirmed-live')
})

test('重用记录后旧探测退出不能确认新一轮；新一轮独立探测', async t => {
  const { service, seed } = await withFixture(t)
  seed('same', 'w1')
  const first = Promise.withResolvers()
  let count = 0
  service.processes.probeExit = async () => ++count === 1 ? first.promise : { state: 'running' }
  const previous = service.probeWorkspace('w1')
  service.store.replaceInstance('same', 'next')
  service.store.update('next', { state: 'stop-unconfirmed-live' })
  const current = service.listReport()
  first.resolve({ state: 'exited', code: 0 })
  await Promise.all([previous, current])
  assert.equal(service.recordOf('next').state, 'stop-unconfirmed-live')
  assert.equal(count, 2)
})

test('探测超过墙钟预算只记录超时，迟到的退出回执不能推进状态', async t => {
  const { service, seed } = await withFixture(t)
  seed('slow', 'w1')
  const slow = Promise.withResolvers()
  service.processes.probeExit = () => slow.promise
  const pending = service.probeWorkspace('w1')
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + PROBE_BATCH_BOUND_MS + 1)
  const guard = setTimeout(() => slow.resolve({ state: 'running' }), 1500)
  try {
    await pending
    assert.match(service.recordOf('slow').history, /probe-timeout/)
  } finally {
    clock.mock.restore()
    clearTimeout(guard)
    slow.resolve({ state: 'exited', code: 0 })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.recordOf('slow').state, 'stop-unconfirmed-live')
})
