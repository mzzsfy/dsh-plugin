// ACC-HOST-01: 页面刷新或前端重连后进程存活且面板重放运行态记录
// ACC-HOST-14: 准备中取消的终结帧不带实例标识键；拉起阶段取消在终止成功与终止不了两档都带实例标识
// ACC-HOST-15: cleanup 记录复用时 start 返回的 runSeq 是旧值（复用不清空）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createRecord } from '../src/lib/record.mjs'
import { FRAME_KINDS } from '../src/lib/frames.mjs'

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

const fakeSse = () => {
  const chunks = []
  const req = { on: () => {}, off: () => {} }
  const res = {
    writeHead: () => {},
    write: (wire) => { chunks.push(wire); return true },
    end: () => {},
    on: () => {}, once: () => {}, off: () => {},
  }
  return { req, res, chunks }
}

test('ACC-HOST-01 前端重连后进程存活且面板重放运行态记录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host01-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-host', label: 'host', command: process.execPath, args: ['-e', 'console.log("hi")'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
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
  const started = await service.start({ configId: 'c-host', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  for (let i = 0; i < 200 && service.recordOf(started.runId)?.state !== 'running'; i += 1) await delay(10)
  assert.equal(service.recordOf(started.runId).state, 'running')
  // 前端重连:订阅带 runId 与当前显示代次
  const sse = fakeSse()
  const url = new URL(`http://x/api/events?runId=${started.runId}&at=0&seq=${service.recordOf(started.runId).runSeq}`)
  await service.subscribeFrames({ req: sse.req, res: sse.res, url, fallbackClientId: 'panel-refresh' })
  const frames = sse.chunks.filter((w) => w.startsWith('data: ')).map((w) => JSON.parse(w.split('\n')[0].slice(6)))
  assert.ok(frames.length >= 1, '订阅后至少收到一帧')
  assert.equal(frames[0].kind, FRAME_KINDS.STATE, '第一帧是状态帧(重放运行态记录)')
  assert.equal(frames[0].runId, started.runId)
  assert.equal(frames[0].state, 'running', '重放的状态是 running')
  // 进程存活(未退出)且记录仍是 running
  assert.equal(service.recordOf(started.runId).state, 'running', '重连后进程存活、记录不变')
  assert.equal(service.processes.isRunning(started.runId), true, '进程仍在运行')
})

test('ACC-HOST-15 cleanup 记录复用时 start 返回的 runSeq 是旧值', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host15-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-host15', label: 'host15', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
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
  // 种一条 cleanup 记录:runSeq 2,cleared 真
  service.store.replace({
    ...createRecord({ runId: 'r-cleanup', configId: 'c-host15', workspace, now: new Date().toISOString() }),
    state: 'stop-unconfirmed-cleanup', runSeq: 2, cleared: true, interruptedFrom: null,
  })
  const started = await service.start({ configId: 'c-host15', workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.runSeq, 2, 'cleanup 复用返回的 runSeq 是旧值(2)')
  assert.equal(started.runId, 'r-cleanup', '复用同一条记录')
})

test('ACC-HOST-14 准备中取消的终结帧不带实例标识键', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host14-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-host14', label: 'host14', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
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
  const frames = []
  service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  // 占住全局名额,让 start 排队
  service.queue.enqueue('holder')
  service.queue.acquire()
  const waiting = await service.start({ configId: 'c-host14', workspace })
  assert.equal(waiting.ok, true, JSON.stringify(waiting))
  assert.equal(waiting.queued, true, '排进 FIFO')
  const before = frames.length
  const stopped = await service.stop({ runId: waiting.runId })
  assert.equal(stopped.outcome, 'dequeued', `排队中取消返回 dequeued:${JSON.stringify(stopped)}`)
  const after = frames.slice(before)
  assert.equal(after.length >= 1, true, '发终结帧')
  const cancelled = after.filter((f) => f.kind === FRAME_KINDS.END && f.reason === 'cancelled')
  assert.equal(cancelled.length, 1, '发一帧 cancelled 终结帧')
  assert.equal(Object.hasOwn(cancelled[0], 'instanceKey'), false, '准备中取消的终结帧不带实例标识键')
  assert.equal(service.recordOf(waiting.runId), null, '取消后记录删除')
})
