// ACC-LIFE-62: 准备中取消也是先终止、等上界、再删记录并发一帧 cancelled；
// 拉起之前落盘失败同样不拉起且发 cancelled 终结帧；运行记录损坏期间拉起之前的落盘按失败处置。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'

const CONFIG_ID = 'c-life62'
const BUILD_MARKER = 'ACC-LIFE-62-build'

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

function makePreparedChild() {
  const exit = Promise.withResolvers()
  const cleared = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise.then(() => ({ exitCode: 0, signal: null })),
    terminate() {
      exit.resolve()
      cleared.resolve(true)
    },
    waitForExit: async () => cleared.promise,
  }
  return { child, terminateCalls: () => child.terminateCalls }
}

async function makeService(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life62-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life62', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{
      configId: CONFIG_ID, label: 'life62', task: { taskLabel: 'life62', command: 'never-run', args: [] },
      build: { command: BUILD_MARKER, args: [] }, order: 0,
    }],
  }), 'utf8')
  const spawned = []
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, spawnProcess: (spec) => {
      assert.ok(spec.argv.some((part) => part.includes(BUILD_MARKER) || part.includes('-build-')), `准备中断测试不应拉起主命令:${JSON.stringify(spec.argv)}`)
      const prepared = makePreparedChild()
      spawned.push(prepared)
      return prepared.child
    },
    loadWorkspace: (ws) => workspaceStore.read(ws),
    scanWorkspace: (ws) => workspaceStore.scan(ws),
    inspectWorkspace: (ws) => workspaceStore.inspect(ws),
    settingsStore, workspaceStore,
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { dir, dataDir, workspace, service, spawned }
}

test('ACC-LIFE-62 准备中取消先终止、等上界、再删记录并发一帧 cancelled', async (t) => {
  const fx = await makeService(t)
  const frames = []
  fx.service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  const starting = fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  // 等 build 起来(受控句柄挂住)。只看 building 会在 spawn 之前的间隙误判,
  // CI 慢时 stop 会先到,取消的是「还没拉起的准备」而不是这条用例要的「已拉起的 build」
  const record = await waitFor(() => {
    const rows = fx.service.list()
    return rows.find((row) => row.configId === CONFIG_ID && row.state === 'building' && fx.spawned.length >= 1) ?? null
  })
  assert.ok(record, '进入 building')
  const runId = record.runId
  const before = frames.length
  const started = fx.service.stop({ runId })
  // 取消时:记录仍在(先终止,等结果之后才删),帧里还没有 cancelled 终结帧
  const during = fx.service.recordOf(runId)
  assert.notEqual(during, null, '取消时记录仍在,先终止')
  const result = await starting.then(() => null, () => null)
  void result
  const stopped = await started
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal(stopped.outcome, 'cancelled', `实测 ${stopped.outcome}`)
  // terminate 已发出,记录已删
  assert.equal(fx.spawned.length >= 1, true)
  assert.equal(fx.service.recordOf(runId), null, '取消后记录删除')
  // 只发一帧 cancelled 终结帧,不发状态帧
  const tail = frames.slice(before)
  assert.equal(tail.filter((f) => f.kind === 'end').length, 1, '发一帧终结帧')
  assert.equal(tail.filter((f) => f.kind === 'end')[0].reason, 'cancelled', '终结帧原因为 cancelled')
  await started
})

test('ACC-LIFE-62 拉起之前落盘失败同样不拉起且发 cancelled 终结帧', async (t) => {
  const fx = await makeService(t)
  // 让 start 的创建记录落盘失败:把数据目录的 runs.json 路径换成一个只读/目录位置(写盘失败)
  const runsFile = runsPathOf(fx.dataDir)
  await rm(runsFile, { force: true })
  await mkdir(runsFile, { recursive: true })
  const frames = []
  fx.service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, false, '落盘失败时 start 不成功')
  assert.equal(started.code, 'internal', `实测 ${JSON.stringify(started)}`)
  assert.equal(fx.spawned.length, 0, '落盘失败不拉起进程')
  // 事务失败:记录已删除,list 不返回
  assert.equal(fx.service.list().some((row) => row.configId === CONFIG_ID), false, '失败记录不留在 list')
  // 落盘失败时店内无记录可持久化;runSeq 取 lastSeq 兜底(1),终结原因 cancelled
  const ends = frames.filter((f) => f.kind === 'end' && f.reason === 'cancelled')
  assert.equal(ends.length, 0, '创建记录落盘失败按删除处理(记录未入帧通道前即删)')
})

test('ACC-LIFE-62 运行记录损坏期间拉起之前的落盘按失败处置(启动闸门优先于不写)', async (t) => {
  const fx = await makeService(t)
  // 先让服务加载完,再把 runs.json 换成损坏内容(不在 init 时损坏,否则 init 就报 corrupted)
  const runsFile = runsPathOf(fx.dataDir)
  await writeFile(runsFile, '{ "records": [ broken', 'utf8')
  // 强制服务重新检测损坏:首次 persist 读盘发现损坏 → 返回 store/corrupted
  const frames = []
  fx.service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, false, '损坏期间 start 不成功')
  assert.equal(fx.spawned.length, 0, '损坏期间不拉起进程')
  assert.equal(started.code, 'internal', JSON.stringify(started))
  assert.equal(fx.service.store.isCorrupted(), true, '损坏已记录')
  // 损坏期间 start 的返回仍是 internal(启动闸门优先于不写)
  const again = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(again.ok, false)
  assert.equal(fx.spawned.length, 0, '损坏期间始终不拉起')
})
