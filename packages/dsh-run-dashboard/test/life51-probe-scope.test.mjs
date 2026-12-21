// ACC-LIFE-51 / ACC-LIFE-38: 面板展开只探测已加载工作区的未确认记录;Agent list 探测全部未确认记录;
// 分类表里 running 可 restart。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createRecord } from '../src/lib/record.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { buttonTableOf } from '../src/client-list/menu.js'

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

test('ACC-LIFE-51 面板展开 probeWorkspace 只探测已加载工作区的未确认记录；Agent list 探测全部', async (t) => {
  const probed = []
  const fx = await withFixture(t, probed)
  fx.seed('r-w1', 'w1')
  fx.seed('r-w2', 'w2')

  // 面板展开:只探已加载工作区 w1,不碰 w2
  await fx.service.probeWorkspace('w1')
  assert.deepEqual(probed, ['r-w1'], '面板展开只探测已加载工作区的未确认记录')

  // Agent list:探测全部未确认记录,不论工作区
  probed.length = 0
  await fx.service.listReport()
  assert.deepEqual([...probed].sort(), ['r-w1', 'r-w2'], 'Agent list 探测全部未确认记录')

  // 分类表:running 可 restart
  const table = buttonTableOf({ state: 'running', gray: null })
  const restart = table.find((entry) => entry.id === 'restart')
  assert.equal(restart.enabled, true, 'running 可 restart')
  assert.equal(restart.title, '重启')
  const stoppedTable = buttonTableOf({ state: 'stopped', gray: null })
  assert.equal(stoppedTable.find((entry) => entry.id === 'restart').enabled, false, '非 running 不可 restart')
})
