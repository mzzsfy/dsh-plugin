// ACC-HOST-02: 插件卸载与宿主重启对记录的结果相同:排队事务删除记录且回灌后 list 不返回;
// 准备中的事务删除记录。两种状态(queued/building/starting/restarting)在回灌时都被删除。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { HOST_INTERRUPTED_REMOVED, isRemovedByHostInterrupt } from '../src/lib/record.mjs'

async function makeService(t, dir, exit) {
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-h02', label: 'h02', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => child,
  })
  return { service, workspace, dataDir }
}

test('ACC-HOST-02 卸载与宿主重启:排队/准备中的记录两边都删除且回灌后 list 不返回', async (t) => {
  // 前置事实:四个状态属于宿主中断删除集
  assert.deepEqual([...HOST_INTERRUPTED_REMOVED].sort(), ['building', 'queued', 'restarting', 'starting'])
  for (const state of HOST_INTERRUPTED_REMOVED) assert.equal(isRemovedByHostInterrupt(state), true, `${state} 回灌时被删除`)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-host02-'))
  const exit = Promise.withResolvers()
  const { service, workspace, dataDir } = await makeService(t, dir, exit)
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 占住名额,让 start 排成 queued
  service.queue.enqueue('holder')
  service.queue.acquire()
  const waiting = await service.start({ configId: 'c-h02', workspace })
  assert.equal(waiting.queued, true, '记录处于 queued')
  const queuedRunId = waiting.runId
  assert.equal(service.recordOf(queuedRunId).state, 'queued')
  // 卸载:queued 属于准备中状态,卸载路径直接删除记录
  await service.shutdown()
  const runsPath = join(dataDir, 'runs.json')
  const afterUnload = JSON.parse(await readFile(runsPath, 'utf8'))
  assert.equal(afterUnload.runs.some((r) => r.runId === queuedRunId), false, '卸载后 queued 记录从磁盘删除')

  // 宿主重启回灌:新 service 读同一磁盘,记录也不在 list 里
  const service2 = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => ({ stdin: undefined, stdout: undefined, stderr: undefined, done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: async () => true }),
  })
  await service2.init()
  t.after(async () => {
    await service2.shutdown().catch(() => {})
    await delay(50)
  })
  const listed = await service2.listReport()
  const rows = Array.isArray(listed) ? listed : (listed.runs ?? [])
  assert.equal(rows.some((row) => row.runId === queuedRunId), false, '回灌后 list 不返回 queued 记录')
})

test('ACC-HOST-02 卸载时准备中的记录也删除(building)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host02b-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 带一个不会退出的 build 准备步骤(账本形态与 life09 夹具一致),让记录停在 building
  const configs = [
    { configId: 'c-build', label: 'build', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], hooks: [{ kind:'build', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const childExit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: childExit.promise, terminate() { childExit.resolve({ exitCode: 0, signal: null }) }, waitForExit: async () => childExit.promise.then(() => true) }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    childExit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const started = service.start({ configId: 'c-build', workspace })
  for (let i = 0; i < 300; i += 1) {
    const row = service.list()[0]
    if (row?.state === 'building') break
    await delay(10)
  }
  const row = service.list()[0]
  assert.equal(row?.state, 'building', `准备中状态:${row?.state}`)
  const buildingRunId = row.runId
  await service.shutdown()
  const runsPath = join(dataDir, 'runs.json')
  const afterUnload = JSON.parse(await readFile(runsPath, 'utf8'))
  assert.equal(afterUnload.runs.some((r) => r.runId === buildingRunId), false, '卸载后 building 记录从磁盘删除')
  void started
})
