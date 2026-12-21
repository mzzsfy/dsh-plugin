// ACC-HOST-06: 两者差别只有一处:卸载路径对进程发一次强制停止,宿主崩溃路径不补杀、回灌后只探测。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'

const CONFIG = (workspace) => [
  { configId: 'c-h06', label: 'h06', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
]

test('ACC-HOST-06 卸载路径对进程发一次强制停止', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host06a-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const exit = Promise.withResolvers()
  let terminated = 0
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise,
    terminate() { terminated += 1; exit.resolve({ exitCode: 0, signal: 'SIGTERM' }) },
    waitForExit: async () => exit.promise.then(() => true),
  }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: CONFIG(workspace), groups: [] }),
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
  const started = await service.start({ configId: 'c-h06', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  for (let i = 0; i < 200 && service.recordOf(started.runId)?.state !== 'running'; i += 1) await delay(10)
  assert.equal(service.recordOf(started.runId).state, 'running')
  assert.equal(terminated, 0, '启动期间没有终止调用')
  await service.shutdown()
  assert.equal(terminated >= 1, true, '卸载路径对进程发过强制停止(terminate)')
})

test('ACC-HOST-06 宿主崩溃路径不补杀,回灌后只探测', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host06b-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 磁盘上留一条崩溃时的 running 记录(没有可查的进程句柄)
  await writeFile(join(dataDir, 'runs.json'), JSON.stringify({
    version: 1,
    runs: [{
      runId: 'r-crash', configId: 'c-h06', workspace, state: 'running', runSeq: 1, cleared: true,
      startedAt: new Date().toISOString(), configLabel: 'h06',
    }],
  }, null, 2))
  let terminateCalls = 0
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs: CONFIG(workspace), groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => { terminateCalls += 1; throw new Error('不应拉起') },
  })
  const probed = []
  service.processes.probeExit = async (runId) => { probed.push(runId); return { state: 'exited', code: 0 } }
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  // 宿主崩溃回灌:只探测,不补杀、不拉起
  assert.equal(probed.includes('r-crash'), true, '回灌后对记录做了退出探测')
  assert.equal(terminateCalls, 0, '崩溃路径不补杀、不拉起')
  const record = service.recordOf('r-crash')
  assert.notEqual(record, null, '记录仍存在')
})
