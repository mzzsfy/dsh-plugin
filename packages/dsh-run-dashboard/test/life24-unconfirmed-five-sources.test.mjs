// ACC-LIFE-24: 未确认态五种来路（强制停止超时、宿主中断、停止信号发不出去、
// 停止路径上进程已退出而承载清理没完成、state 认不出）；只有宿主中断写 interruptedFrom。
//
// 来路一/二/三走真实 service；来路四用 applyPromotion 纯函数；来路五用 recordFromDisk。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { applyPromotion, recordFromDisk, createRecord } from '../src/lib/record.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const CONFIG_ID = 'c-life24'
const GRACEFUL_MS = 30
const FORCE_MS = 100

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

async function makeService(t, { child, timings = { local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life24-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life24', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life24', task: { taskLabel: 'life24', command: 'never-run', args: [] }, order: 0 }],
  }), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => timings,
    spawnProcess: () => child,
  })
  await service.init()
  return { service, workspace, dir }
}

test('ACC-LIFE-24 强制停止超时落 live，interruptedFrom 为空', async (t) => {
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const fx = await makeService(t, { child })
  try {
    const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')
    const result = await fx.service.stop({ runId, force: true })
    assert.equal(result.outcome, 'stopUnconfirmedLive')
    assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')
    assert.equal(fx.service.recordOf(runId).interruptedFrom ?? null, null, '强制停止超时不写 interruptedFrom')
  } finally {
    exit.resolve({ exitCode: 0, signal: null })
    await fx.service.shutdown().catch(() => {})
    await delay(50)
    await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('ACC-LIFE-24 停止信号发不出去落 live，interruptedFrom 为空', async (t) => {
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const fx = await makeService(t, { child })
  try {
    const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')
    fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    const result = await fx.service.stop({ runId })
    assert.equal(result.outcome, 'stopUnconfirmedLive', JSON.stringify(result))
    assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')
    assert.equal(fx.service.recordOf(runId).interruptedFrom ?? null, null, '停止信号发不出去不写 interruptedFrom')
  } finally {
    exit.resolve({ exitCode: 0, signal: null })
    await fx.service.shutdown().catch(() => {})
    await delay(50)
    await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('ACC-LIFE-24 停止路径上进程已退出而承载未清理落 cleanup', async (t) => {
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const fx = await makeService(t, { child })
  try {
    const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')
    fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
    await fx.service.stop({ runId })
    assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')
    // 进程退出,但承载探测报 dirty → cleanup
    exit.resolve({ exitCode: 0, signal: null })
    fx.service.processes.probeExit = async () => ({ state: 'exited', code: 0 })
    fx.service.processes.carrierState = async () => 'dirty'
    await fx.service.listReport()
    const record = fx.service.recordOf(runId)
    assert.equal(record.state, 'stop-unconfirmed-cleanup', JSON.stringify(record.state))
    assert.equal(record.interruptedFrom ?? null, null, '非宿主中断不写 interruptedFrom')
  } finally {
    exit.resolve({ exitCode: 0, signal: null })
    await fx.service.shutdown().catch(() => {})
    await delay(50)
    await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('ACC-LIFE-24 宿主中断落 live 并写 interruptedFrom;state 认不出兜底 live 不带 interruptedFrom', async (t) => {
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const fx = await makeService(t, { child })
  try {
    const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')
    // 宿主中断(卸载):中断前状态写进 interruptedFrom
    const shutdown = fx.service.shutdown()
    exit.resolve({ exitCode: 0, signal: null })
    await shutdown
    const record = fx.service.recordOf(runId)
    assert.equal(record.state, 'stop-unconfirmed-live')
    assert.equal(record.interruptedFrom, 'running', '只有宿主中断写 interruptedFrom')
  } finally {
    await delay(50)
    await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 })
  }
  // 来路五:state 认不出,读取按 stop-unconfirmed-live 兜底且不带 interruptedFrom
  const unknown = recordFromDisk({ runId: 'r-x', configId: 'c', workspace: 'w', state: '啥也不是' }, { workspace: 'w' })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.record.state, 'stop-unconfirmed-live')
  assert.equal(unknown.record.interruptedFrom ?? null, null)
  // 纯函数:applyPromotion 不产生 interruptedFrom
  const promoted = applyPromotion({ ...createRecord({ runId: 'r1', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: null })
  assert.equal(promoted.state, 'failed-exit')
  assert.equal(promoted.exitCode, -1, '未取得退出码时统一归一为 -1')
  const normal = applyPromotion({ ...createRecord({ runId: 'r2', configId: 'c', workspace: 'w', now: null }), state: 'stop-unconfirmed-live', interruptedFrom: null }, { exitCode: 0 })
  assert.equal(normal.state, 'exited', '无停止证据的零码是自然退出')
})
