// ACC-HOST-04: 重启准备段被中断后配置回到未运行(记录删除),配置可重新启动。
// 重启准备段的记录形态:state=restarting, restartTransaction=preparing, queued=真。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createRecord } from '../src/lib/record.mjs'

test('ACC-HOST-04 重启准备段被中断后配置回到未运行', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host04-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-h04', label: 'h04', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() {}, waitForExit: async () => exit.promise.then(() => true) }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 造一条重启准备段记录(restarting + preparing + queued)
  const seed = service.store.create({ configId: 'c-h04', workspace })
  service.store.update(seed.runId, { state: 'restarting', restartTransaction: 'preparing', queued: true, queuePosition: 1 })
  assert.equal(service.recordOf(seed.runId).state, 'restarting')
  // 卸载中断该准备段
  await service.shutdown()
  const runsPath = join(dataDir, 'runs.json')
  const afterUnload = JSON.parse(await readFile(runsPath, 'utf8'))
  assert.equal(afterUnload.runs.some((r) => r.runId === seed.runId), false, '重启准备段记录被删除')

  // 新宿主:该配置回到未运行态,可以重新 start
  const exit2 = Promise.withResolvers()
  const service2 = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => ({ stdin: undefined, stdout: undefined, stderr: undefined, done: exit2.promise, terminate() {}, waitForExit: async () => exit2.promise.then(() => true) }),
  })
  await service2.init()
  t.after(async () => {
    exit2.resolve({ exitCode: 0, signal: null })
    await service2.shutdown().catch(() => {})
    await delay(50)
  })
  assert.equal(service2.recordOf(seed.runId), null, '回灌后重启准备段记录不在')
  // 配置回到未运行:可以 start
  const restarted = await service2.start({ configId: 'c-h04', workspace })
  assert.equal(restarted.ok, true, `配置回到未运行可 start:${JSON.stringify(restarted)}`)
})
