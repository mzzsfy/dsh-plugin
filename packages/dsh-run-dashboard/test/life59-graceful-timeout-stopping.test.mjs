// ACC-LIFE-59: 点一次停止、优雅停止超时到期、记录仍 stopping 且不带任何失败标记。
// 与 ACC-LIFE-58 的 60 秒阻塞上界无冲突:用短 timings 走真实计时,不 mock.timers。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const CONFIG_ID = 'c-life59'
const GRACEFUL_MS = 60
const FORCE_MS = 800

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

async function withFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life59-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life59', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life59', task: { taskLabel: 'life59', command: 'never-run', args: [] }, order: 0 }],
  }), 'utf8')
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise,
    terminate() {},
    waitForExit: async () => true,
  }
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { service, workspace, release: () => exit.resolve({ exitCode: 0, signal: null }) }
}

test('ACC-LIFE-59 优雅停止超时到期后记录仍 stopping 且不带任何失败标记', async (t) => {
  const fx = await withFixture(t)
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')

  const pending = fx.service.stop({ runId })
  const stopping = await waitFor(() => fx.service.recordOf(runId)?.state === 'stopping', 1000)
  assert.ok(stopping, '点一次停止进入 stopping')
  assert.equal(stopping.failureMark ?? null, null, '停止处理中不带失败标记')

  // 优雅停止到期后自动升级为强制停止;记录仍是 stopping,不落终态、不带失败标记
  await delay(GRACEFUL_MS + 100)
  const record = fx.service.recordOf(runId)
  assert.equal(record.state, 'stopping', '优雅停止到期后仍 stopping')
  assert.equal(record.failureMark ?? null, null, '不带任何失败标记')
  assert.equal(record.failureStage ?? null, null)
  assert.equal(record.failureDetail ?? null, null)

  fx.release()
  const result = await pending
  assert.equal(result.ok, true, JSON.stringify(result))
})
