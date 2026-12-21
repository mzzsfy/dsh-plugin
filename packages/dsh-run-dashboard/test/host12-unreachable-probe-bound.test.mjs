// ACC-HOST-12: 目标不可达时面板展开吃满 5 秒。
// 整批探测有墙钟上界 PROBE_BATCH_BOUND_MS,探测慢时按剩余预算传超时,不超过上界。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, PROBE_BATCH_BOUND_MS } from '../src/lib/service.mjs'
import { createRecord } from '../src/lib/record.mjs'

test('ACC-HOST-12 目标不可达时面板展开按 5 秒上界返回', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host12-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => { throw new Error('not used') },
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(30)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 两条未确认记录(同工作区)
  service.store.replace({ ...createRecord({ runId: 'r-a', configId: 'c-a', workspace, now: new Date().toISOString() }), state: 'stop-unconfirmed-live', cleared: true, runSeq: 2, localExitSeq: 1 })
  service.store.replace({ ...createRecord({ runId: 'r-b', configId: 'c-b', workspace, now: new Date().toISOString() }), state: 'stop-unconfirmed-live', cleared: true, runSeq: 2, localExitSeq: 1 })
  // 目标不可达:每条探测一直挂到超时,并且收到的超时预算不超过上界
  const budgets = []
  service.processes.probeExit = async (runId, timeoutMs) => {
    budgets.push(timeoutMs)
    await delay(Math.min(timeoutMs, 4500))
    return { state: 'unknown', reason: 'ssh-unreachable' }
  }
  const began = Date.now()
  await service.probeWorkspace(workspace)
  const elapsed = Date.now() - began
  assert.ok(elapsed <= PROBE_BATCH_BOUND_MS + 1000, `面板展开不超过 5 秒上界:${elapsed}ms`)
  for (const budget of budgets) {
    assert.ok(budget <= PROBE_BATCH_BOUND_MS, `每条探测的超时预算不超过上界:${budget}`)
  }
  assert.equal(service.recordOf('r-a').state, 'stop-unconfirmed-live', '探测失败不改类别')
  assert.equal(service.recordOf('r-b').state, 'stop-unconfirmed-live', '探测失败不改类别')
})
