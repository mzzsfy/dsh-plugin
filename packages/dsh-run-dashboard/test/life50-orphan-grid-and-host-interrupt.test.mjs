// ACC-LIFE-50: 孤儿记录的「运行」「重启」只在该状态原本可用的格保持可点；
// 宿主中断落 live 时 restartTransaction 为 null。
//
// 第一句：孤儿行(kind=orphan)的按钮表与同状态配置仍在的行逐格相同——只按记录状态决定可用格。
// 第二句：运行中记录在卸载(shutdown)时落 stop-unconfirmed-live，restartTransaction 归 null。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { buttonTableOf, rowMenuOf } from '../src/client-list/menu.js'

const CONFIG_ID = 'c-life50'
const STATES = ['queued', 'building', 'starting', 'running', 'stopping', 'restarting',
  'stop-unconfirmed-live', 'stop-unconfirmed-cleanup', 'exited', 'stopped',
  'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']

test('ACC-LIFE-50 孤儿记录的运行与重启只在原本可用的格保持可点', () => {
  for (const state of STATES) {
    const table = buttonTableOf({ state, gray: null })
    const orphan = rowMenuOf({ kind: 'orphan', state })
      .filter((item) => table.some((cell) => cell.id === item.id))
      .map((item) => ({ id: item.id, text: item.text, enabled: item.enabled }))
    assert.deepEqual(
      orphan,
      table.map((cell) => ({ id: cell.id, text: cell.text, enabled: cell.enabled })),
      `${state}: 孤儿行按钮格与同状态配置仍在的行逐格相同`,
    )
    const runEnabled = orphan.find((item) => item.id === 'run')?.enabled ?? false
    const restartEnabled = orphan.find((item) => item.id === 'restart')?.enabled ?? false
    assert.equal(restartEnabled, state === 'running', `${state}: 重启只在 running 可点`)
    const runAllowed = ['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit', 'stop-unconfirmed-cleanup'].includes(state)
    assert.equal(runEnabled, runAllowed, `${state}: 运行只在该状态原本可用的格可点`)
  }
})

test('ACC-LIFE-50 宿主中断落 live 时 restartTransaction 为 null', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life50-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life50', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life50', task: { taskLabel: 'life50', command: 'never-run', args: [] }, order: 0 }],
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
    timings: () => ({ local: { gracefulMs: 100, forceMs: 800 } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const started = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  for (let i = 0; i < 300; i += 1) {
    if (service.recordOf(runId)?.state === 'running') break
    await delay(20)
  }
  assert.equal(service.recordOf(runId)?.state, 'running')
  assert.equal(service.recordOf(runId)?.restartTransaction ?? null, null)
  // 宿主中断(卸载):运行中的记录落 stop-unconfirmed-live,restartTransaction 为 null
  const shutdown = service.shutdown()
  exit.resolve({ exitCode: 0, signal: null })
  await shutdown
  const record = service.recordOf(runId)
  assert.equal(record.state, 'stop-unconfirmed-live', '宿主中断落 live')
  assert.equal(record.restartTransaction ?? null, null, '宿主中断落 live 时 restartTransaction 为 null')
  assert.equal(record.interruptedFrom, 'running')
})
