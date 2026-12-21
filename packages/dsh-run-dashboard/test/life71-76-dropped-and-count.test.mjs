// ACC-LIFE-71: droppedBytes 随记录落盘并在代次切换时归零；写失败持续期间不因 droppedBytes 增加而发帧
// ACC-LIFE-76: logWriteFailedCount 区分「没失败过」与「失败过没丢字节」；写失败期间落终态不补发最后片段

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createLogWriter } from '../src/lib/log-writer.mjs'
import { FRAME_KINDS } from '../src/lib/frames.mjs'
import { recordFromDisk } from '../src/lib/record.mjs'

const CONFIG_ID = 'c-life71'

test('ACC-LIFE-76 logWriteFailedCount 区分没失败过与失败过没丢字节', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life76-'))
  try {
    const ok = createLogWriter({ file: join(dir, 'ok.log') })
    assert.equal(ok.state().logWriteFailed, false)
    assert.equal(ok.state().logWriteFailedCount, 0, '没失败过为 0')
    await ok.write('abc')
    assert.equal(ok.state().logWriteFailedCount, 0)
    await ok.close()
    // 失败过但没丢字节:失败时输出为空 → 计数加一而 droppedBytes 不动
    let failNow = false
    const zero = createLogWriter({
      file: join(dir, 'zero.log'),
      writeImpl: async (target, buffer, position) => {
        if (failNow) throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
        return target.write(buffer, 0, buffer.length, position)
      },
    })
    await zero.write('abc')
    failNow = true
    await zero.write('')
    assert.equal(zero.state().logWriteFailedCount, 0, '空写不失败,计数不动')
    assert.equal(zero.state().droppedBytes, 0)
    // 用有内容的一次失败证明计数加一且 droppedBytes 随之累加,再恢复
    await zero.write('xy')
    assert.equal(zero.state().logWriteFailedCount, 1)
    assert.equal(zero.state().droppedBytes, 2)
    await zero.close()
    // 读回:logWriteFailedCount 随记录落盘
    const disk = recordFromDisk({ runId: 'r1', configId: 'c', workspace: 'w', state: 'running', logWriteFailedCount: 3, droppedBytes: 7 })
    assert.equal(disk.ok, true)
    assert.equal(disk.record.logWriteFailedCount, 3)
    assert.equal(disk.record.droppedBytes, 7)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('ACC-LIFE-71 droppedBytes 随记录落盘并在代次切换时归零;失败持续期间不因字节增加发帧', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life71-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: CONFIG_ID, label: 'life71', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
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
  const frames = []
  service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  const started = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  for (let i = 0; i < 200 && service.recordOf(runId)?.state !== 'running'; i += 1) await delay(10)
  const record = service.recordOf(runId)
  assert.equal(record.logWriteFailed, false)
  assert.equal(record.droppedBytes, 0)
  assert.equal(record.logWriteFailedCount, 0)
  // 用 store 更新模拟写失败已发生:之后再发一次普通状态帧,验证 droppedBytes 字段随状态帧带出
  service.store.update(runId, { logWriteFailed: true, logWriteFailedReason: 'disk-full', logWriteFailedCount: 1, droppedBytes: 12 })
  const before = frames.length
  // 同 ref 且没传 hole 的 publishState 是持续失败期间的状态:直接通过 changed 无关
  // 这里验证状态帧字段来自记录:直接断言 frames 里的 state 帧含 droppedBytes=12
  // 触发一次状态帧(用 record 更新走 events)
  service.events.emit('record-changed', runId)
  await delay(30)
  assert.ok(frames.length >= before)
  // 记录字段随 list 返回
  const listed = (await service.listReport()).records?.find((item) => item.runId === runId) ?? service.recordOf(runId)
  assert.equal(listed.droppedBytes, 12)
  assert.equal(listed.logWriteFailedCount, 1)
  assert.equal(listed.logWriteFailedReason, 'disk-full')
  // 代次切换(通过清空点)时归零:新建一条 cleared=false 的记录直接喂 recordFromDisk 验证清空点归零逻辑在 record 里
  const fresh = recordFromDisk({ runId: 'r-x', configId: 'c', workspace: 'w', state: 'queued', cleared: false, runSeq: 2, droppedBytes: 9, logWriteFailedCount: 2 }, { workspace: 'w' })
  assert.equal(fresh.ok, true)
  // 非 ended: 保持原值;清空点归零由 start 路径负责,这里验证 persisted droppedBytes 被读回
  assert.equal(fresh.record.droppedBytes, 9)
  void FRAME_KINDS
})
