// 历史提示:随记录落盘、只在详情区(面板)展示,不进 Agent list / 状态帧 / scan.runs
// (r24 §6:记录字段十八个封闭;history 是记录上多出的展示字段)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { recordFromDisk, recordSummary } from '../src/lib/record.mjs'

test('history:非空字符串原样读回,其余取值一律 null', () => {
  const readOf = (raw) =>
    recordFromDisk({ runId: 'r1', configId: 'c1', workspace: '/w', state: 'exited', ...raw }).record
  assert.equal(readOf({ history: '中断前状态:running' }).history, '中断前状态:running')
  for (const value of [null, '', 0, false, {}, []]) {
    assert.equal(readOf({ history: value }).history, null, `${JSON.stringify(value)} 不该当历史提示`)
  }
  assert.equal(readOf({}).history, null, '字段缺失按 null')
})

test('history:落盘摘要带出,面板快照可见', () => {
  const summary = recordSummary(
    { runId: 'r1', configId: 'c1', workspace: '/w', state: 'exited', history: '探测失败:无法连接目标,未能确认' },
    { logPath: '/l' },
  )
  assert.equal(summary.history, '探测失败:无法连接目标,未能确认')
})

test('history:面板加载已有未确认记录，合并同一探测原因、保留其他诊断', () => {
  const record = { state: 'stop-unconfirmed-live', history: '旧提示;无法连接目标，未能确认;探测失败:无法连接目标，未能确认;探测失败:probe-timeout' }
  assert.equal(recordSummary(record, { logPath: '/l' }).history, '旧提示;无法连接目标，未能确认;探测失败:probe-timeout')
})

// 临时工作区 + 真实 service
const withService = async (fn) => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const { mkdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-history-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 200, forceMs: 1000 }),
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir })
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const saveConfig = async (service, workspace, configId, label) => {
  const saved = await service.saveConfig({
    workspace,
    configuration: { configId, label, command: process.execPath, args: ['-e', 'process.exit(0)'] },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
}

test('history:面板 /runs 快照带出,Agent list/scan.runs 不带', async () => {
  await withService(async ({ service, workspace }) => {
    await saveConfig(service, workspace, 'c1', 'svc')
    const started = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    // 写入历史提示
    service.store.update(started.runId, { history: '中断前状态:running' })
    await service.store.persist()
    // 面板快照带出
    const snapshot = service.runsState()
    const run = snapshot.runs.find((item) => item.runId === started.runId)
    assert.equal(run.history, '中断前状态:running', '/runs 快照给详情区读')
    // Agent list 不含
    const listed = await service.runAction('list', {}, {})
    const agentItem = listed.runs.find((item) => item.runId === started.runId)
    assert.equal(Object.hasOwn(agentItem, 'history'), false, 'Agent list 不带 history')
    assert.equal(Object.hasOwn(agentItem, 'configLabel'), false, 'Agent list 不带 configLabel')
    // scan.runs 不含
    service.store.update(started.runId, { state: 'exited' })
    const scan = await service.runAction('scan', {}, { workspace })
    const scanRun = scan.runs.find((item) => item.runId === started.runId)
    assert.equal(Object.hasOwn(scanRun, 'history'), false, 'scan.runs 不带 history')
  })
})

test('history:受理运行先清空(上一轮的历史提示不跟着新一轮)', async () => {
  await withService(async ({ service, workspace }) => {
    await saveConfig(service, workspace, 'c1', 'svc')
    const first = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(first.ok, true)
    for (let i = 0; i < 200; i += 1) {
      const state = service.recordOf(first.runId)?.state
      if (state === 'exited' || state === 'failed-exit' || state === 'stopped') break
      await delay(20)
    }
    service.store.update(first.runId, { history: '上一轮的历史提示' })
    await service.store.persist()
    // 再次受理运行:清空
    const second = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(service.recordOf(second.runId).history, null, '受理运行先清空历史提示')
  })
})

test('history:复用记录时清空(受理运行的固定顺序:先清空)', async () => {
  const { prepareReuse } = await import('../src/lib/record.mjs')
  const prev = {
    runId: 'r1', configId: 'c1', workspace: '/w', state: 'stop-unconfirmed-cleanup',
    history: '清理未确认,实例标识 inst-1', interruptedFrom: null,
  }
  const next = prepareReuse(prev, { queuePosition: 1, readyAt: 0 })
  assert.equal(next.history, null, '受理运行先清空历史提示')
  assert.equal(next.state, 'queued')
})
