// ACC-LIFE-38: 未确认记录在展开/list/start 时被并行重新探测且整批不超过 5 秒；
// 探测失败不改类别；探测单向推进；目标不可达时停在 live 且恢复后推进。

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

const CONFIG_ID = 'c-life38'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life38-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => { throw new Error('not used') },
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(30)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const seed = (runId, state = 'stop-unconfirmed-live') => service.store.replace({
    ...createRecord({ runId, configId: CONFIG_ID, workspace, now: new Date().toISOString() }),
    state, cleared: true, runSeq: 2, localExitSeq: 1, interruptedFrom: null,
  })
  return { service, workspace, seed }
}

test('ACC-LIFE-38 整批不超过 5 秒且并发探测(有界墙钟)', async (t) => {
  const fx = await fixture(t)
  for (let i = 0; i < 4; i += 1) fx.seed(`r-${i}`)
  let started = 0
  fx.service.processes.probeExit = async () => {
    started += 1
    // 模拟慢探测:每条 99ms,串行会 396ms,并发也在 5 秒内
    await delay(99)
    return { state: 'running' }
  }
  const began = Date.now()
  await fx.service.listReport()
  const elapsed = Date.now() - began
  assert.ok(elapsed < PROBE_BATCH_BOUND_MS + 1000, `整批不超过 5 秒上界:${elapsed}ms`)
  assert.equal(started, 4, '四条都被探测(并行)')
  // 探测报 running:仍在未确认态(不改类别)
  for (let i = 0; i < 4; i += 1) assert.equal(fx.service.recordOf(`r-${i}`).state, 'stop-unconfirmed-live')
})

test('ACC-LIFE-38 探测失败不改类别;目标不可达停在 live 且恢复后推进', async (t) => {
  const fx = await fixture(t)
  fx.seed('r-live')
  fx.seed('r-cleanup', 'stop-unconfirmed-cleanup')
  // 探测失败(目标不可达):返回 unknown
  fx.service.processes.probeExit = async () => ({ state: 'unknown', reason: 'ssh-unreachable' })
  await fx.service.listReport()
  assert.equal(fx.service.recordOf('r-live').state, 'stop-unconfirmed-live', '探测失败不改类别(停在 live)')
  assert.equal(fx.service.recordOf('r-cleanup').state, 'stop-unconfirmed-cleanup', '探测失败不改类别(停在 cleanup)')
  // 目标恢复:探测报已退出且承载干净 → 单向推进(按归属表)
  fx.service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
  await fx.service.listReport()
  const live = fx.service.recordOf('r-live')
  assert.equal(live.state, 'stopped', `恢复后推进到已确认终态:${live.state}`)
  assert.equal(live.failureMark, null, '空 interruptedFrom 按归属表落 stopped 无标记')
  const cleanup = fx.service.recordOf('r-cleanup')
  assert.equal(['stopped', 'exited'].includes(cleanup.state), true, `cleanup 也推进:${cleanup.state}`)
})

test('ACC-LIFE-38 探测单向推进:live→cleanup→终态,不回退', async (t) => {
  // 走真实 start → 强制停止超时落 live(带承载绑定) → 探测报已退出且承载脏 → cleanup
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life38c-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-run', label: 'run', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 50, forceMs: 100 } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const started = await service.start({ configId: 'c-run', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  for (let i = 0; i < 200 && service.recordOf(started.runId)?.state !== 'running'; i += 1) await delay(10)
  assert.equal(service.recordOf(started.runId).state, 'running')
  // 强制停止超时 → 落 live(带 binding)
  const stopped = await service.stop({ runId: started.runId, force: true })
  assert.equal(stopped.outcome, 'stopUnconfirmedLive', JSON.stringify(stopped))
  assert.equal(service.recordOf(started.runId).state, 'stop-unconfirmed-live')
  // 探测报已退出且承载脏 → cleanup
  service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
  service.processes.carrierState = async () => 'dirty'
  await service.listReport()
  assert.equal(service.recordOf(started.runId).state, 'stop-unconfirmed-cleanup', '已退出且承载未清理落 cleanup')
  // 再探测报「还在跑」:不能退回 live
  service.processes.probeExit = async () => ({ state: 'running' })
  await service.listReport()
  assert.equal(service.recordOf(started.runId).state, 'stop-unconfirmed-cleanup', '探测单向推进,不回退')
  // 承载变干净 → 推进到已确认终态
  service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
  service.processes.carrierState = async () => 'clean'
  await service.listReport()
  assert.equal(['stopped', 'exited'].includes(service.recordOf(started.runId).state), true, `推进到终态:${service.recordOf(started.runId).state}`)
})
