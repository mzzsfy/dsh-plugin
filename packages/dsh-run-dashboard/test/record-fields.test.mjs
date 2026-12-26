// 记录字段的磁盘兜底口径(r24 L85 的封闭清单)。
//
// 三处要点:startedAt 只认合法 ISO;状态认不出时依赖原状态的字段一律按空处理并留下去向;
// 内存层不能把 disk 的 reason 与 droppedCount 丢掉。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { runsPathOf } from '../src/lib/runs-store.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { RECORD_FIELDS, recordFromDisk, recordSummary } from '../src/lib/record.mjs'

// r24 L760 的 Agent `list` 口径:十八个字段 + 派生 logPath;configLabel 只落盘与面板快照用
const LIST_FIELDS = Object.freeze([
  'runId',
  'configId',
  'workspace',
  'state',
  'badge',
  'failureMark',
  'runSeq',
  'cleared',
  'startedAt',
  'queued',
  'queuePosition',
  'restartTransaction',
  'logWriteFailed',
  'logWriteFailedReason',
  'logWriteFailedReasonDetail',
  'droppedBytes',
  'logWriteFailedCount',
  'interruptedFrom',
])

const base = (over = {}) => ({
  runId: 'r1',
  configId: 'c1',
  workspace: '/repo/app',
  state: 'exited',
  ...over,
})

const readOf = (over) => {
  const result = recordFromDisk(base(over))
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

test('startedAt:合法 ISO 原样保留', () => {
  const result = readOf({ startedAt: '2026-01-02T03:04:05.000Z' })
  assert.equal(result.record.startedAt, '2026-01-02T03:04:05.000Z')
})

test('startedAt:任何字符串都不能当时间,不合法的按 null', () => {
  for (const value of ['昨天', '', '2026-01-02', 'not-a-date', '2026-13-45T99:99:99Z']) {
    assert.equal(readOf({ startedAt: value }).record.startedAt, null, `${JSON.stringify(value)} 不该被当成时间`)
  }
})

test('状态认不出时:队列字段与中断前状态一律按空处理,失败标记也不带', () => {
  const result = readOf({
    state: '莫名其妙',
    queued: true,
    queuePosition: 3,
    interruptedFrom: 'running',
    failureMark: 'failed',
  })
  assert.equal(result.record.state, 'stop-unconfirmed-live', '不认识的状态按停止未确认处理')
  assert.equal(result.record.queued, false, '未确认态不在队列里')
  assert.equal(result.record.queuePosition, null)
  assert.equal(result.record.interruptedFrom, null, '中断前状态按空处理')
  assert.equal(result.record.failureMark, null, '未确认态不带失败标记')
})

test('状态认不出时:原值随 discarded 交出去,供历史提示使用', () => {
  const result = readOf({ state: '莫名其妙', interruptedFrom: 'running' })
  assert.deepEqual(result.discarded, { state: '莫名其妙', interruptedFrom: 'running' })
  // 认得出的状态不需要 discarded
  assert.equal(readOf({ state: 'running' }).discarded, undefined)
})

test('状态认得出时:队列字段与中断前状态照常保留', () => {
  const result = readOf({ state: 'running', queued: true, queuePosition: 2, interruptedFrom: 'running' })
  assert.equal(result.record.queued, true)
  assert.equal(result.record.queuePosition, 2)
  assert.equal(result.record.interruptedFrom, 'running')
})

test('configLabel:非空字符串原样保留,其余取值一律回 null', () => {
  assert.equal(readOf({ configLabel: 'svc 名' }).record.configLabel, 'svc 名')
  for (const value of [null, '', 7, true, ['svc'], { label: 'svc' }]) {
    assert.equal(readOf({ configLabel: value }).record.configLabel, null, `${JSON.stringify(value)} 不该当显示名`)
  }
  assert.equal(readOf({}).record.configLabel, null, '字段缺失按 null')
})

test('落盘清单:展示用字段只落盘与进入面板快照，不进 Agent list', () => {
  const displayOnly = ['configLabel', 'group', 'order', 'history', 'failureStage', 'failureDetail', 'exitCode']
  assert.equal(RECORD_FIELDS.length, LIST_FIELDS.length + displayOnly.length)
  assert.deepEqual(new Set(RECORD_FIELDS), new Set([...LIST_FIELDS, ...displayOnly]))
  const summary = recordSummary(
    { runId: 'r1', configId: 'c1', workspace: '/w', state: 'exited', configLabel: 'svc' },
    { logPath: '/l' },
  )
  assert.equal(summary.configLabel, 'svc', '面板快照的摘要保留 configLabel')
  assert.deepEqual(new Set(Object.keys(summary)), new Set([...LIST_FIELDS, ...displayOnly, 'logPath']))
})

// 临时工作区 + 真实 service:配置走「账本 → 真实 workspace store」,删除配置才能冻结显示名
const withService = async (fn) => {
  const { createService } = await import('../src/lib/service.mjs')
  const { createWorkspaceStore } = await import('../src/lib/workspace.mjs')
  const { createSettingsStore } = await import('../src/lib/settings.mjs')
  const { createFakeSubprocess } = await import('./helpers/subprocess.mjs')
  const { mkdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-record-fields-'))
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
    configuration: {
      configId,
      label,
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
    },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
}

const saveLongConfig = async (service, workspace, configId, label) => {
  const saved = await service.saveConfig({
    workspace,
    configuration: {
      configId,
      label,
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
}

const waitRunning = async (service, runId) => {
  for (let i = 0; i < 200; i += 1) {
    if (service.recordOf(runId)?.state === 'running') return true
    await delay(20)
  }
  return false
}

const waitTerminal = async (service, runId) => {
  for (let i = 0; i < 200; i += 1) {
    const state = service.recordOf(runId)?.state
    if (state === 'exited' || state === 'failed-exit' || state === 'stopped') return state
    await delay(20)
  }
  return null
}

test('Agent list 每项恰好十八个字段 + logPath,configLabel 不出现', async () => {
  await withService(async ({ service, workspace }) => {
    await saveConfig(service, workspace, 'c1', 'svc')
    const started = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.notEqual(await waitTerminal(service, started.runId), null, '要跑到终态')
    // 把冻结名写进记录,再看 Agent list 是否把它挡在外面
    service.store.update(started.runId, { configLabel: 'svc' })
    const listed = await service.runAction('list', {}, {})
    assert.equal(listed.ok, true)
    const item = listed.runs.find((entry) => entry.runId === started.runId)
    assert.ok(item !== undefined, 'list 里要能找到刚起的记录')
    assert.deepEqual(Object.keys(item).sort(), [...LIST_FIELDS, 'logPath'].sort(), 'Agent list 每项字段集合封闭')
    assert.equal(Object.hasOwn(item, 'configLabel'), false, 'configLabel 不进 Agent list')
    const scanned = await service.runAction('scan', {}, { workspace })
    for (const run of scanned.runs ?? []) {
      const frameFields = [...LIST_FIELDS, 'logPath'].filter((field) => field !== 'interruptedFrom' && field !== 'logPath')
      assert.deepEqual(Object.keys(run).sort(), frameFields.sort(), 'scan.runs 不带 interruptedFrom 与 logPath、configLabel')
    }
  })
})

test('ACC-LIST-27 删除最后一个配置再移除分组，磁盘和面板仍保留孤儿原组及位置', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    assert.equal((await service.createGroup({ workspace, name: '原组' })).ok, true)
    const saved = await service.saveConfig({ workspace, configuration: {
      configId: 'svc', label: '服务', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], group: '原组', order: 1500,
    } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'svc' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitRunning(service, started.runId), true, '要跑到运行中')
    assert.equal((await service.deleteConfig({ workspace, configId: 'svc' })).ok, true)
    const removed = await service.removeGroup({ workspace, name: '原组' })
    assert.equal(removed.ok, true, JSON.stringify(removed))
    const ledger = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(ledger.groups ?? [], [])
    const disk = JSON.parse(await readFile(runsPathOf(dataDir), 'utf8')).runs[0]
    for (const row of [disk, recordFromDisk(disk).record, service.runsState().runs[0]]) {
      assert.deepEqual([row.runId, row.configLabel, row.group, row.order], [started.runId, '服务', '原组', 1500])
    }
    assert.deepEqual(Object.keys(service.list()[0]).sort(), [...LIST_FIELDS, 'logPath'].sort())
  })
})

test('服务 deleteConfig:配置删除时把显示名冻结进该配置每一条记录', async () => {
  await withService(async ({ service, workspace }) => {
    await saveLongConfig(service, workspace, 'c1', 'svc')
    const started = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitRunning(service, started.runId), true, '要跑到运行中')
    assert.equal(service.recordOf(started.runId).configLabel, null, '删除之前不冻结')
    const deleted = await service.deleteConfig({ workspace, configId: 'c1' })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(service.recordOf(started.runId).configLabel, 'svc', '删除后记录冻结原显示名')
  })
})

test('服务 deleteConfig:配置删除时显示名冻结后,再次读取补充文件也不改记录', async () => {
  await withService(async ({ service, workspace }) => {
    await saveLongConfig(service, workspace, 'c1', 'svc')
    const started = await service.runAction('start', { configId: 'c1' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitRunning(service, started.runId), true, '要跑到运行中')
    assert.equal((await service.deleteConfig({ workspace, configId: 'c1' })).ok, true)
    assert.equal(service.recordOf(started.runId).configLabel, 'svc')
    // 重载运行记录:冻结名随盘读回,后续不会因为配置没了而丢
    await service.store.persist()
    await service.store.load()
    assert.equal(service.recordOf(started.runId).configLabel, 'svc', '冻结名落盘后重载仍在')
  })
})

test('服务删除配置:已确认终态任务随配置和日志一起删除,编辑器与普通入口一致', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    await saveConfig(service, workspace, 'quick', 'quick')
    const started = await service.runAction('start', { configId: 'quick' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.notEqual(await waitTerminal(service, started.runId), null, '要跑到终态')
    const logPath = service.list().find(row => row.runId === started.runId)?.logPath
    assert.equal((await service.deleteConfig({ workspace, configId: 'quick' })).ok, true)
    assert.equal(service.recordOf(started.runId), null, '已确认终态任务随配置删除')
    assert.deepEqual(JSON.parse(await readFile(runsPathOf(dataDir), 'utf8')).runs, [], '运行记录文件同步删除')
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.tasks.some(task => task.label === 'quick'), false, '关联任务块同步删除')
    await assert.rejects(stat(logPath), { code: 'ENOENT' }, '原始日志同步删除')

    await saveConfig(service, workspace, 'quick-editor', 'quick-editor')
    const second = await service.runAction('start', { configId: 'quick-editor' }, { workspace })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.notEqual(await waitTerminal(service, second.runId), null, '要跑到终态')
    const edited = await service.deleteConfigEditor({ workspace, configId: 'quick-editor' })
    assert.equal(edited.ok, true, JSON.stringify(edited))
    assert.equal(service.recordOf(second.runId), null, '编辑器删除入口同样清理已确认终态任务')
  })
})

test('内存层:损坏原因与被丢条数不能丢', async () => {
  const { createRunStore } = await import('../src/lib/run-store.mjs')
  const { writeFile, mkdir } = await import('node:fs/promises')
  const { runsPathOf } = await import('../src/lib/runs-store.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-run-store-'))
  try {
    await mkdir(dir, { recursive: true })
    // 同一个 configId 两条:整份坏,reason 必须是 config-duplicate 而不是笼统的 store/corrupted
    await writeFile(
      runsPathOf(dir),
      `${JSON.stringify(
        {
          version: 1,
          runs: [
            { runId: 'r1', configId: 'c1', workspace: '/w', state: 'exited' },
            { runId: 'r2', configId: 'c1', workspace: '/w', state: 'exited' },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const store = createRunStore({ dataDir: dir })
    const loaded = await store.load()
    assert.equal(loaded.ok, false)
    assert.equal(loaded.reason, 'config-duplicate', 'load 要把具体原因带出来')
    const state = store.runsState()
    assert.equal(state.ok, false)
    assert.equal(state.reason, 'config-duplicate', '快照也要带具体原因')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test('内存层:坏单行被丢掉时条数要带给上层', async () => {
  const { createRunStore } = await import('../src/lib/run-store.mjs')
  const { writeFile, mkdir } = await import('node:fs/promises')
  const { runsPathOf } = await import('../src/lib/runs-store.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-run-store-'))
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(
      runsPathOf(dir),
      `${JSON.stringify(
        {
          version: 1,
          runs: [
            { runId: 'r1', configId: 'c1', workspace: '/w', state: 'exited' },
            { configId: 'c2', workspace: '/w', state: 'exited' },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const store = createRunStore({ dataDir: dir })
    const loaded = await store.load()
    assert.equal(loaded.ok, true, JSON.stringify(loaded))
    assert.equal(loaded.droppedCount, 1, 'load 要报丢了几条')
    const state = store.runsState()
    assert.equal(state.ok, true)
    assert.equal(state.runs.length, 1)
    assert.equal(state.droppedCount, 1, '快照也要报丢了几条')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
