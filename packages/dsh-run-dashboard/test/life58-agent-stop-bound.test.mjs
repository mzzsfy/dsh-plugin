// ACC-LIFE-58: Agent stop 的 60 秒阻塞上界与强制停止上界谁先到期谁生效，记录只落一次 live。
// 用 STOP_BLOCK_BOUND_MS 常量为 60 秒、短 forceMs 走真实计时。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { STOP_BLOCK_BOUND_MS, STOP_OUTCOME, createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const CONFIG_ID = 'c-life58'
const GRACEFUL_MS = 50
const FORCE_MS = 250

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
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life58-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life58', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life58', task: { taskLabel: 'life58', command: 'never-run', args: [] }, order: 0 }],
  }), 'utf8')
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise,
    terminate() {},
    waitForExit: async () => exit.promise.then(() => true),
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
  return { service, workspace }
}

test('ACC-LIFE-58 Agent stop 上界:强停上界先到期只落一次 live,不等到 60 秒', async (t) => {
  assert.equal(STOP_BLOCK_BOUND_MS, 60 * 1000, '阻塞上界常量必须为 60 秒')
  const fx = await withFixture(t)
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')

  const t0 = Date.now()
  const verdict = await fx.service.stop({ runId, force: true })
  const elapsed = Date.now() - t0
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  assert.equal(verdict.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(verdict))
  assert.equal(verdict.state, 'stop-unconfirmed-live', JSON.stringify(verdict))
  assert.ok(elapsed < STOP_BLOCK_BOUND_MS, `强停上界先到,不得等 60 秒:实测 ${elapsed}ms`)
  assert.ok(elapsed >= FORCE_MS - 50, `应贴近强停上界:实测 ${elapsed}ms`)

  const record = fx.service.recordOf(runId)
  assert.equal(record.state, 'stop-unconfirmed-live')
  assert.equal(record.failureMark ?? null, null, '落 live 不带失败标记')
  // list 是只读快照，不触发探测也不改写记录
  await fx.service.list()
  assert.equal(fx.service.recordOf(runId)?.state, 'stop-unconfirmed-live', '重复读取不改变记录')
})
