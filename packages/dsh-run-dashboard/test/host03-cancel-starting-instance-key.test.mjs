// ACC-HOST-03: 只有确认终止才发终结帧，未确认保留控制入口。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { FRAME_KINDS } from '../src/lib/frames.mjs'

// 用闸门卡住 processes.start 的返回:真实拉起之后、记录仍 starting、handle 已存在的窗口
async function runCancelInStarting(t, forceOk) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host03-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: 'c-h03', label: 'h03', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
  ]
  const exit = Promise.withResolvers()
  const child = { stdin: undefined, stdout: undefined, stderr: undefined, done: exit.promise, terminate() { if (forceOk) exit.resolve({ exitCode: 0, signal: 'SIGTERM' }) }, waitForExit: () => exit.promise.then(() => true) }
  const service = createService({
    dataDir,
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    timings: () => ({ local: { gracefulMs: 60, forceMs: 300 } }),
    spawnProcess: () => child,
  })
  await service.init()
  const frames = []
  service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  const realStart = service.processes.start
  const gate = Promise.withResolvers()
  service.processes.start = async (spec) => { const out = await realStart(spec); await gate.promise; return out }
  const startPromise = service.start({ configId: 'c-h03', workspace })
  let runId = null
  for (let i = 0; i < 300; i += 1) {
    const row = service.list().find((item) => item.configId === 'c-h03')
    if (row && service.processes.handleOf(row.runId) !== null) { runId = row.runId; break }
    await delay(5)
  }
  assert.ok(runId, '主命令已拉起(handle 存在)')
  assert.equal(service.recordOf(runId).state, 'starting', '取消发生在 starting')
  service.processes.forceStop = async () => (forceOk ? { ok: true } : { ok: false, reason: 'forced-failed' })
  const stopped = await service.stop({ runId })
  assert.equal(stopped.outcome, forceOk ? 'cancelled' : 'stopUnconfirmedLive')
  if (!forceOk) {
    assert.equal(service.recordOf(runId).state,'stop-unconfirmed-live')
    assert.match(service.recordOf(runId).history,/退出未确认/)
  }
  const cancelled = frames.find((f) => f.kind === FRAME_KINDS.END && f.reason === 'cancelled')
  gate.resolve()
  await startPromise.catch(() => {})
  exit.resolve({ exitCode: 0, signal: null })
  await service.shutdown().catch(() => {})
  await delay(50)
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  return cancelled
}

test('ACC-HOST-03 拉起阶段取消未确认保留记录，不发终结帧', async (t) => {
  const cancelled = await runCancelInStarting(t, false)
  assert.equal(cancelled, undefined)
})

test('ACC-HOST-03 拉起阶段取消且终止成功:终结帧不带实例标识与提示', async (t) => {
  const cancelled = await runCancelInStarting(t, true)
  assert.ok(cancelled, '收到 cancelled 终结帧')
  assert.equal(Object.hasOwn(cancelled, 'instanceKey'), false, '终止成功不带实例标识')
  assert.equal(cancelled.notice ?? null, null, '终止成功不写提示')
})
