import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, STOP_OUTCOME } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life60-current-'))
  const workspace = join(dir, 'workspace')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  const tasksPath = join(vscode, 'tasks.json')
  const ledgerPath = join(vscode, 'dsh-tasks.json')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const task = { label: 'long', type: 'process', command: 'never-run', args: [] }
  await writeFile(tasksPath, JSON.stringify({ version: '2.0.0', tasks: [task] }, null, 2) + '\n')
  await writeFile(ledgerPath, JSON.stringify({
    version: 1,
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: 'c-long', label: 'long', task: { taskLabel: 'long', command: 'never-run', args: [] }, order: 1000 }],
  }, null, 2) + '\n')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const paused = Promise.withResolvers()
  let terminateCalls = 0
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: paused.promise,
    terminate() { terminateCalls += 1 },
    waitForExit: async () => { await paused.promise; return true },
  }
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: 35, forceMs: 45 } }),
    spawnProcess: () => child,
  })
  const release = () => paused.resolve({ exitCode: 0, signal: null })
  try {
    await service.init()
    return await fn({ service, workspace, tasksPath, ledgerPath, dataDir, release, terminateCalls: () => terminateCalls })
  } finally {
    release()
    await service.shutdown().catch(() => {})
    await delay(70)
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 55 })
  }
}

test('ACC-AGENT-18 公开停止到期后放弃确认，再停止返回真实失败状态的 reason', async () => {
  await withWorkspace(async ({ service, workspace, tasksPath, ledgerPath, dataDir, terminateCalls }) => {
    const tasksBefore = await readFile(tasksPath, 'utf8')
    const started = await service.start({ configId: 'c-long', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(service.recordOf(started.runId)?.state, 'running', JSON.stringify(service.recordOf(started.runId)))
    const ledgerBefore = await readFile(ledgerPath, 'utf8')
    const stopping = await service.stop({ runId: started.runId, force: true })
    assert.equal(stopping.ok, true, JSON.stringify(stopping))
    assert.equal(stopping.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(stopping))
    assert.equal(stopping.state, 'stop-unconfirmed-live')
    assert.equal(terminateCalls(), 1)
    assert.equal(await readFile(tasksPath, 'utf8'), tasksBefore)
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore, '停止与放弃都不改工作区账本')
    const afterTimeout = (JSON.parse(await readFile(runsPathOf(dataDir), 'utf8')).runs ?? []).find((run) => run.runId === started.runId)
    assert.equal(afterTimeout?.state, 'stop-unconfirmed-live', JSON.stringify(afterTimeout))
    const abandoned = await service.abandon(started.runId)
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned))
    assert.equal(abandoned.state, 'failed-exit')
    const secondary = await service.stop({ runId: started.runId })
    assert.equal(secondary.ok, true, JSON.stringify(secondary))
    assert.equal(secondary.outcome, STOP_OUTCOME.ALREADY_STOPPED, JSON.stringify(secondary))
    assert.equal(secondary.reason, 'failed-exit', JSON.stringify(secondary))
    assert.equal('state' in secondary, false, JSON.stringify(secondary))
    assert.equal(await readFile(tasksPath, 'utf8'), tasksBefore)
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore)
  })
})
