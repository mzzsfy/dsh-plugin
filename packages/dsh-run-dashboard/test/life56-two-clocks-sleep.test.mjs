// ACC-LIFE-56: 超时与上界按第 13 节两份时钟清单计（单调清单不计休眠、墙钟清单照走）、
// 每种目标类型一个固定值；宿主休眠不产生状态变化。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { STOP_TIMINGS, timingsFor } from '../src/lib/process.mjs'
import { createSleepDetector, monotonicNow, wallNow } from '../src/lib/clock.mjs'
import { createService } from '../src/lib/service.mjs'

test('ACC-LIFE-56 每种目标类型都有固定值,单调清单不计休眠', () => {
  for (const type of ['local', 'wsl-bare', 'wslc', 'docker-local', 'docker-remote', 'ssh']) {
    const timing = timingsFor(type)
    assert.ok(timing.gracefulMs > 0, `${type} gracefulMs`)
    assert.ok(timing.forceMs > 0, `${type} forceMs`)
  }
  // 单调时钟不受墙钟跳跃影响
  const mono = monotonicNow()
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 3600_000
    const after = monotonicNow()
    assert.ok(after - mono < 1000, '单调时钟不因墙钟前跳而推进')
  } finally {
    Date.now = realNow
  }
  // 墙钟照走:跳一小时之后 wallNow 也前跳了
  const realWall = wallNow()
  Date.now = () => realNow() + 3600_000
  try {
    assert.ok(wallNow() - realWall >= 3600_000 - 50, '墙钟照走')
  } finally {
    Date.now = realNow
  }
  void STOP_TIMINGS
})

test('ACC-LIFE-56 宿主休眠不产生状态变化', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life56-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-life56', label: 'life56', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise, terminate() {},
    waitForExit: async () => exit.promise.then(() => true),
  }
  const service = createService({
    dataDir,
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
  const started = await service.start({ configId: 'c-life56', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  for (let i = 0; i < 200 && service.recordOf(runId)?.state !== 'running'; i += 1) await delay(10)
  assert.equal(service.recordOf(runId).state, 'running')
  const before = service.recordOf(runId).state
  // 模拟宿主休眠:墙钟跳 60 秒(单调不走),detector 判 suspended 触发 wakeProbe,
  // 此刻 process 仍在(running),不产生状态变化
  service.processes.probeExit = async () => ({ state: 'running' })
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60_000
    service.sleepDetector.tick()
  } finally {
    Date.now = realNow
  }
  await delay(150)
  assert.equal(service.recordOf(runId).state, before, '宿主休眠不产生状态变化')
  // 休眠探测本身不写记录
  assert.equal(service.recordOf(runId).interruptedFrom ?? null, null)
})

test('ACC-LIFE-56 sleepDetector 判断休眠与回拨', () => {
  const events = []
  const detector = createSleepDetector({ onSuspended: (info) => events.push(info) })
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60_000
    detector.tick()
  } finally {
    Date.now = realNow
  }
  detector.tick()
  assert.ok(events.some((e) => e.gapMs >= 60_000 - 100), `判 suspended: ${JSON.stringify(events)}`)
})
