import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const LONG_RUN = 'process.stdout.write("hi\\n");setTimeout(()=>{},15000)'

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // 清理失败不影响断言
  }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-'))
  const data = join(root, 'data')
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(data, { recursive: true })
  const settingsStore = createSettingsStore({ dataDir: data })
  const store = createWorkspaceStore({ dataDir: data, loadSettings: () => settingsStore.read() })
  // 这里验证宿主进程范围回执，不经 cmd 二次派生，避免停止恰逢外壳启动后代的竞态。
  const fake = createFakeSubprocess({ transform: spec => ({ ...spec, argv: [process.execPath, '-e', LONG_RUN] }) })
  const make = () => createService({
    dataDir: data,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 400, forceMs: 3000 }),
  })
  const config = { configId: 'c-replay', label: '长跑', command: process.execPath, args: ['-e', LONG_RUN], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false }
  // 回灌的是已管理配置；不能先写独立手写任务，再要求工作区认领它。
  const saved = await store.write(workspace, async () => ({
    ledger: { revision: 1, configs: [config], groups: [] },
    tasksText: JSON.stringify({ version: '2.0.0', tasks: [{ label: config.label, type: 'process', command: config.command, args: config.args, options: config.options }] }),
  }))
  assert.equal(saved.ok, true, JSON.stringify(saved))
  return { root, data, workspace, store, settingsStore, fake, make }
}

test('回灌:新宿主无退出凭证时不能重复拉起，不能按已退出处理', async t => {
  const { root, data, workspace, make, fake } = await setup()
  t.after(() => safeRm(root))
  await writeFile(join(data, 'runs.json'), JSON.stringify({ version: 1, runs: [
    { runId: 'previous', configId: 'c-replay', workspace, state: 'running', runSeq: 1 },
  ] }))
  const service = make()
  try {
    await service.init()
    const record = service.recordOf('previous')
    assert.equal(record.state, 'stop-unconfirmed-live')
    assert.equal(record.interruptedFrom, 'running')
    const before = record.history
    assert.match(before, /无法确认/)
    const again = await service.start({ configId: 'c-replay', workspace })
    assert.equal(again.ok, false)
    assert.equal(again.reason, 'stop-unconfirmed-live')
    assert.equal(fake.spawned.length, 0)
    assert.equal(service.recordOf('previous').history, before, '重复探测不追加相同历史')
  } finally { await service.shutdown() }
})

test('正常卸载确认本机进程树已空，下一宿主能复用配置，不把凭证带到下一代', async t => {
  const { root, data, workspace, make } = await setup()
  t.after(() => safeRm(root))
  const first = make()
  await first.init()
  let runId
  try {
    const started = await first.start({ configId: 'c-replay', workspace })
    assert.equal(started.ok, true)
    runId = started.runId
    for (let i = 0; i < 100 && first.recordOf(runId)?.state !== 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(first.recordOf(runId).state, 'running')
  } finally { await first.shutdown() }
  const path = join(data, 'runs.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.runs[0].state, 'stop-unconfirmed-live')
  assert.equal(saved.localExits?.[0]?.runId, runId)
  const second = make()
  try {
    await second.init()
    assert.equal(second.recordOf(runId).state, 'stopped')
    assert.equal(second.recordOf(runId).exitCode, -1)
    const again = await second.start({ configId: 'c-replay', workspace })
    assert.equal(again.ok, true)
    assert.notEqual(again.runId, runId)
  } finally { await second.shutdown() }
  saved.runs[0].runId = 'another-instance'
  await writeFile(path, JSON.stringify(saved))
  const third = make()
  try {
    await third.init()
    assert.equal(third.recordOf('another-instance').state, 'stop-unconfirmed-live')
  } finally { await third.shutdown() }
})

test('回灌:宿主重启后本地 running 记录直接落 stopped 并置退出码 -1', async () => {
  const { root, data, workspace, make } = await setup()
  try {
    const svc1 = make()
    await svc1.init()
    const started = await svc1.start({ configId: 'c-replay', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const runId = started.runId
    await svc1.shutdown()

    // 把落盘记录改成崩溃时的样子(磁盘上停在 running)
    const runsPath = join(data, 'runs.json')
    const raw = JSON.parse(await readFile(runsPath, 'utf8'))
    const record = raw.runs.find((item) => item.runId === runId)
    assert.ok(record !== undefined, '落盘有这条记录')
    record.state = 'running'
    record.cleared = true
    await writeFile(runsPath, JSON.stringify(raw, null, 2))

    const svc2 = make()
    svc2.processes.probeExit = async () => ({ state: 'exited', code: null })
    const initResult = await svc2.init()
    assert.equal(initResult.ok, true, JSON.stringify(initResult))
    const after = svc2.recordOf(runId)
    assert.ok(after !== null, '回灌后有记录')
    assert.equal(after.state, 'stopped', `回灌后应落 stopped,实际 ${after.state}`)
    assert.equal(after.exitCode, -1, '本地任务状态丢失后退出码统一为 -1')
    assert.equal(after.failureMark, null, '已停止不带失败标记')
    assert.equal(after.interruptedFrom, null, '落终态后 interruptedFrom 清空')
    await svc2.shutdown()
  } finally {
    await safeRm(root)
  }
})
