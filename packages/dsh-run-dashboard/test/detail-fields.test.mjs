// 详情区第 3 项的展示字段:失败阶段、失败原因文本、退出码。
// 它们随落盘字段保存;面板 /runs 快照与状态帧带出,不进 Agent list / scan.runs。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { recordFromDisk, recordSummary } from '../src/lib/record.mjs'

test('展示字段:失败阶段/原因/退出码读回,不认识的值一律 null', () => {
  const readOf = (raw) =>
    recordFromDisk({ runId: 'r1', configId: 'c1', workspace: '/w', state: 'failed-exit', ...raw }).record
  const rec = readOf({ failureStage: '退出', failureDetail: '异常退出', exitCode: 3 })
  assert.equal(rec.failureStage, '退出')
  assert.equal(rec.failureDetail, '异常退出')
  assert.equal(rec.exitCode, 3)
  for (const value of [null, '', 0, false, {}, []]) {
    assert.equal(readOf({ failureStage: value }).failureStage, null, `failureStage: ${JSON.stringify(value)}`)
    assert.equal(readOf({ failureDetail: value }).failureDetail, null, `failureDetail: ${JSON.stringify(value)}`)
  }
  for (const value of [null, '3', 1.5, NaN, Infinity, undefined]) {
    assert.equal(readOf({ exitCode: value }).exitCode, -1, `未知退出码归一为 -1: ${JSON.stringify(value)}`)
  }
  assert.equal(readOf({ exitCode: 0 }).exitCode, 0, '退出码 0 是合法值')
})

test('展示字段:面板快照与状态帧可见,Agent list/scan.runs 不带', async () => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const { mkdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-detail-fields-'))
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
  const frames = []
  service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  try {
    await service.init()
    const saved = await service.saveConfig({
      workspace,
      configuration: { configId: 'c1', label: 'svc', command: process.execPath, args: ['-e', 'process.exit(3)'] },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    for (let i = 0; i < 300; i += 1) {
      const state = service.recordOf(started.runId)?.state
      if (state === 'failed-exit' || state === 'exited' || state === 'stopped') break
      await delay(20)
    }
    const record = service.recordOf(started.runId)
    assert.equal(record.state, 'failed-exit', JSON.stringify(record))
    assert.equal(record.failureStage, '退出', '失败阶段写「退出」')
    assert.equal(record.exitCode, 3, '退出码记下来')

    // 面板 /runs 快照带出
    const snapshot = service.runsState()
    const run = snapshot.runs.find((item) => item.runId === started.runId)
    assert.equal(run.failureStage, '退出')
    assert.equal(run.exitCode, 3)

    // 状态帧同步带出失败详情,面板不靠额外补拉 /runs 获取退出码
    const terminal = frames.findLast((frame) => frame.kind === 'state' && frame.runId === started.runId && frame.state === 'failed-exit')
    assert.equal(terminal?.failureStage, '退出')
    assert.equal(terminal?.exitCode, 3)

    // Agent list 不带展示字段
    const listed = await service.runAction('list', {}, {})
    const agentItem = listed.runs.find((item) => item.runId === started.runId)
    for (const field of ['failureStage', 'failureDetail', 'exitCode', 'history', 'configLabel']) {
      assert.equal(Object.hasOwn(agentItem, field), false, `Agent list 不带 ${field}`)
    }
    // scan.runs 不带
    const scan = await service.runAction('scan', {}, { workspace })
    const scanRun = scan.runs.find((item) => item.runId === started.runId)
    for (const field of ['failureStage', 'failureDetail', 'exitCode', 'history', 'configLabel']) {
      assert.equal(Object.hasOwn(scanRun, field), false, `scan.runs 不带 ${field}`)
    }
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test('展示字段:失败原因文本随失败落盘(找不到可执行文件 → 拉起)', () => {
  // 纯记录形态:failed-spawn 带阶段「拉起」与原因文本
  const rec = recordFromDisk({
    runId: 'r2', configId: 'c2', workspace: '/w', state: 'failed-spawn',
    failureStage: '拉起', failureDetail: 'spawn-failed: ENOENT',
  }).record
  assert.equal(rec.failureStage, '拉起')
  assert.equal(rec.failureDetail, 'spawn-failed: ENOENT')
  assert.equal(recordSummary(rec, { logPath: '/l' }).failureDetail, 'spawn-failed: ENOENT')
})

test('退出码未知:宿主重启后探测到进程已退出、拿不到退出码,落 failed-exit 并归一为 -1', async () => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const { runsPathOf } = await import('../src/lib/runs-store.mjs')
  const { mkdir } = await import('node:fs/promises')
  const { writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-exit-code-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 宿主重启前留下的一条 running 记录:没有可查的进程句柄,探测只看到进程没了、退出码拿不到
  await writeFile(
    runsPathOf(dataDir),
    JSON.stringify({
      version: 1,
      runs: [{ runId: 'r-exit', configId: 'c1', workspace, state: 'running', runSeq: 1 }],
    }),
    'utf8',
  )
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
  const frames = []
  service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  try {
    service.processes.probeExit = async () => ({ state: 'exited', code: null })
    await service.init()
    for (let i = 0; i < 100; i += 1) {
      const state = service.recordOf('r-exit')?.state
      if (state === 'failed-exit' || state === 'exited' || state === 'stopped') break
      await delay(20)
    }
    const record = service.recordOf('r-exit')
    assert.equal(record.state, 'failed-exit', '拿不到退出码不能当成正常退出')
    assert.equal(record.failureMark, 'failed-exit')
    assert.equal(record.failureStage, '退出')
    assert.equal(record.exitCode, -1, '未知退出码统一为 -1')
    assert.equal(record.failureDetail, null, '不再改写失败原因文本')
    const terminal = frames.findLast((frame) => frame.kind === 'state' && frame.runId === 'r-exit' && frame.state === 'failed-exit')
    assert.equal(terminal?.failureStage, '退出')
    assert.equal(terminal?.failureDetail, null)
    assert.equal(terminal?.exitCode, -1)
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test('名额持有者:build 跑着时 preparingSnapshot 给出占着名额的配置与步骤和已用时长', async () => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const { mkdir: mk } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-preparing-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mk(join(workspace, '.vscode'), { recursive: true })
  await mk(dataDir, { recursive: true })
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
    const saved = await service.saveConfig({
      workspace,
      configuration: {
        configId: 'c1',
        label: '构建服务',
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 600)'],
        hooks: [{ kind:'build', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 500)'] }],
      },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    // start 等这一轮推进(含 build)才返回,这里先不等它,才能看到 build 期间的占位
    const starting = service.runAction('start', { configId: 'c1' }, { workspace })
    let holder = null
    for (let i = 0; i < 200; i += 1) {
      holder = (await service.preparingSnapshot()).preparing
      if (holder !== null) break
      await delay(10)
    }
    assert.ok(holder !== null, 'build 期间有人占着名额')
    const started = await starting
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(holder.runId, started.runId)
    assert.equal(holder.configId, 'c1')
    assert.equal(holder.label, '构建服务', '显示名单独读配置')
    assert.equal(holder.phase, 'build')
    assert.ok(Number.isFinite(holder.elapsedMs) && holder.elapsedMs >= 0, '按单调时钟算已用时长')
    for (let i = 0; i < 300 && (await service.recordOf(started.runId))?.state !== 'exited'; i += 1) await delay(20)
    assert.equal((await service.preparingSnapshot()).preparing, null, '结束后名额释放')
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
