import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, STOP_OUTCOME } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

async function withStuck(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life60-wait-'))
  const workspace = join(dir, 'workspace')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const task = { label: 'long', type: 'process', command: 'never-run', args: [] }
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [task] }, null, 2) + '\n')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: 'c-long', label: 'long', task: { taskLabel: 'long', command: 'never-run', args: [] }, order: 1000 }],
  }, null, 2) + '\n')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const waiters = new Set()
  let terminateCalls = 0
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: new Promise(() => {}),
    terminate() { terminateCalls += 1 },
    waitForExit: (signal) => new Promise((resolve) => {
      const wake = (value) => { signal?.removeEventListener?.('abort', abort); waiters.delete(wake); resolve(value) }
      const abort = () => wake(false)
      signal?.addEventListener?.('abort', abort, { once: true })
      waiters.add(wake)
    }),
  }
  const service = createService({
    dataDir, workspaceStore, settingsStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    spawnProcess: () => child,
    timings: () => ({ local: { gracefulMs: 15, forceMs: 20 } }),
  })
  try {
    await service.init()
    return await fn({ service, workspace, terminateCalls: () => terminateCalls })
  } finally {
    for (const wake of waiters) wake(true)
    await service.shutdown().catch(() => {})
    await delay(40)
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

test('ACC-LIFE-60 第二次公开 stop 与进行中的停止竞争：走同一条在途停止不追加信号', async () => {
  await withStuck(async ({ service, workspace, terminateCalls }) => {
    const started = await service.start({ configId: 'c-long', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(service.recordOf(started.runId)?.state, 'running')
    const first = service.stop({ runId: started.runId, force: true })
    while (terminateCalls() < 1) await delay(2)
    assert.equal(service.processes.isStoppingByForce(started.runId), true, '第一次已发出强制停止在途')
    const second = await service.stop({ runId: started.runId, force: false })
    assert.equal(second.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, '第二次停止立刻返回停止未确认')
    assert.equal(second.state, 'running', '不抢先改掉已由第一个 stop 持有的活动态')
    const a = await first
    assert.equal(a.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(a))
    assert.equal(terminateCalls(), 1, '并发第二次不应发第二次强停')
    assert.equal(service.recordOf(started.runId)?.state, 'stop-unconfirmed-live')
  })
})
