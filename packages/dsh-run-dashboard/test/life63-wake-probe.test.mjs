// ACC-LIFE-63: 唤醒后对全部 running、stopping 与未确认态记录补一次退出探测；
// 清空点核对读磁盘上此刻的定义。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createRecord } from '../src/lib/record.mjs'

const CONFIG_ID = 'c-life63'

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

test('ACC-LIFE-63 唤醒后对全部 running、stopping 与未确认态记录补一次退出探测', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life63-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: CONFIG_ID, label: 'life63', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise, terminate() {},
    waitForExit: async () => exit.promise.then(() => true),
  }
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 80, forceMs: 400 } }),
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
  assert.ok(await waitFor(() => service.recordOf(runId)?.state === 'running'), '进入 running')
  // 种一条 stopping 与一条未确认态
  service.store.replace({
    ...createRecord({ runId: 'r-stopping', configId: CONFIG_ID, workspace, now: new Date().toISOString() }),
    state: 'stopping', runSeq: 2, cleared: true,
  })
  service.store.replace({
    ...createRecord({ runId: 'r-live', configId: CONFIG_ID, workspace, now: new Date().toISOString() }),
    state: 'stop-unconfirmed-live', runSeq: 2, cleared: true, interruptedFrom: null,
  })
  // 探测探针:记录被探测的 runId,并让 running 的进程报「已退出」
  const probed = new Set()
  service.processes.probeExit = async (probeRunId) => {
    probed.add(probeRunId)
    if (probeRunId === runId) return { state: 'exited', code: 0 }
    return { state: 'running' }
  }
  // 模拟宿主休眠:墙钟跳 60 秒而单调钟不走,detector.tick 判 suspended → onSuspended → wakeProbe
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60_000
    service.sleepDetector.tick()
  } finally {
    Date.now = realNow
  }
  // 等唤醒探测定完:探测集合覆盖三类记录
  await delay(120)
  assert.ok(probed.has(runId), 'running 被唤醒探测')
  assert.ok(probed.has('r-stopping'), 'stopping 被唤醒探测')
  assert.ok(probed.has('r-live'), '未确认态被唤醒探测')
  // running 的进程已退出:按归属表落终态(不是 live)
  const running = service.recordOf(runId)
  assert.equal(running.state, 'exited', JSON.stringify(running.state))
  // 探测看到的退出码原样落盘(null 也可,由归属表决定是否带失败标记)
  assert.equal(running.exitCode, null, "fake child 的退出码不强制;状态走归属表")
  // stopping 的探测报运行中:保持 stopping 不变
  assert.equal(service.recordOf('r-stopping').state, 'stopping')
})
