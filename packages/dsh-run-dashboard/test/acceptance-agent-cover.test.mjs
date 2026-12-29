// §12 Agent 动作表验收补测:覆盖 ACC-AGENT 组未执行条目。
//
// 分别走两个宿主工具的 execute 和真实服务；使用独立的临时工作区。
// 每条测试名带 ACC-AGENT 编号,可被验收矩阵按名引用。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createActionTools } from '../src/tool.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { DEFAULT_LIMIT_LINES, MAX_LIMIT_LINES, PAGE_BYTE_BUDGET } from '../src/lib/log-reader.mjs'

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

const waitFor = async (fn, timeoutMs = 8000, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

const nodeCmd = (code) => ({ command: process.execPath, args: ['-e', code] })
const LONG_RUN = 'process.stdout.write("hi\\n");setInterval(()=>{},1000)'
const QUICK_EXIT = 'process.stdout.write("bye\\n")'

// 与 agent-interface-fixes 同一套夹具:两个工作区 + 临时数据目录 + 真 service + 真工具定义
async function makeFixture({ settings = undefined, hang = false, resolveExecutable } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acc-agent-'))
  const workspace = join(dir, 'ws')
  const otherWorkspace = join(dir, 'ws2')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(otherWorkspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  if (settings !== undefined) await writeFile(join(dataDir, 'settings.json'), JSON.stringify(settings), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  // hang:用一条不可终止的假进程(同 stop-upper-bound.test.mjs 的挤占夹具)顶替真实 spawn,
  // 让 stop 在 stopping 上停住,以便用例在阻塞期间改写记录状态(而不是和真进程退出的时机赛跑)
  const stuck = { release: () => {} }
  const stuckSpawn = () => {
    let release
    const released = new Promise((resolve) => { release = resolve })
    stuck.release = () => release()
    return {
      stdin: undefined, stdout: undefined, stderr: undefined,
      done: released.then(() => ({ exitCode: 0, signal: null })),
      terminate: () => {},
      waitForExit: async () => { await released; return true },
      control: undefined, collected: {},
    }
  }
  const service = createService({
    dataDir,
    inspectEnvironment: async () => ({ stdout: '' }),
    resolveExecutable,
    spawnProcess: (spec) => (hang === true ? stuckSpawn() : fake.spawn(spec)),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ gracefulMs: 400, forceMs: 3000 }),
  })
  await service.init()
  const host = { workspace, workspaceReason: null }
  const [run, config] = createActionTools({
    call: async (action, args) =>
      service.runAction(action, args, { workspace: host.workspace, workspaceReason: host.workspaceReason, workspaceScoped: true }),
  })
  const inv = args => (args.action.startsWith('config.') ? config : run).execute(args, {})
  const teardown = async () => {
    stuck.release()
    await service.shutdown().catch(() => {})
    await delay(120)
    await safeRm(dir)
  }
  return { dir, workspace, otherWorkspace, dataDir, settingsStore, store, fake, stuck, service, run, config, host, inv, teardown }
}

const save = async (inv, configId, label, code) => {
  const saved = await inv({ action: 'config.save', data: { configId, label, ...nodeCmd(code) } })
  assert.ok(saved.ok !== false, JSON.stringify(saved))
  return saved
}

const settleTerminal = (service, runId, timeoutMs = 8000) =>
  waitFor(async () => {
    const state = service.recordOf(runId)?.state
    return state !== undefined && !['queued', 'building', 'starting', 'restarting', 'stopping', 'running'].includes(state) ? state : null
  }, timeoutMs)

// 独立读落盘配置账本:确认用户手改后原样保留
const ledgerOf = async (workspace) => {
  const text = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8')
  return JSON.parse(text)
}

test('ACC-AGENT-05 停止等待中配置已换实例：旧编号的回执和重试均不得影响新实例', async () => {
  const fx = await makeFixture({ hang: true })
  try {
    await save(fx.inv, 'c5', '重新运行', LONG_RUN)
    const started = await fx.inv({ action: 'start', id: 'c5' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '应进入 running')
    const pending = fx.inv({ action: 'stop', id: runId })
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'stopping', 5000), 'stop 将记录推进到 stopping')
    const next = fx.service.store.replaceInstance(runId)
    assert.notEqual(next.runId, runId)
    const stopped = await pending
    assert.deepEqual(stopped, { ok: true, runId, state: null, outcome: 'alreadyStopped', reason: 'not-found' })
    assert.deepEqual(await fx.inv({ action: 'stop', id: runId, query: 'force=true' }), { ok: false, code: 'run/not-found' })
    assert.equal(fx.service.recordOf(runId), null)
    assert.equal(fx.service.recordOf(next.runId).state, 'queued')
  } finally {
    fx.stuck.release()
    await fx.teardown()
  }
})

// ---- ACC-AGENT-08:隐藏配置不产生拒绝 ----

test('ACC-AGENT-08 隐藏配置不产生任何拒绝:start/stop/restart/config.delete 与未隐藏配置同样可执行', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({
      action: 'config.save',
      data: { configId: 'hidden-1', label: '隐藏配置', hidden: true, ...nodeCmd(LONG_RUN) },
    })
    assert.ok(saved.ok !== false, JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'hidden-1' })
    assert.ok(started.ok !== false, `隐藏配置 start 不得被拒:${JSON.stringify(started)}`)
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), 'running')
    const restarted = await fx.inv({ action: 'restart', id: runId })
    assert.ok(restarted.ok !== false, `隐藏配置 restart 不得被拒:${JSON.stringify(restarted)}`)
    assert.equal(restarted.state, 'stopping', JSON.stringify(restarted))
    assert.equal(restarted.restartTransaction, 'stopping')
    assert.equal(restarted.previousRunId, runId)
    assert.notEqual(restarted.runId, runId)
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.ok(stopped.ok !== false, `隐藏配置 stop 不得被拒:${JSON.stringify(stopped)}`)
    assert.equal(stopped.reason, 'restart-cancelled', 'stop 在重启停止段取消重启')
    const deleted = await fx.inv({ action: 'config.delete', id: 'hidden-1' })
    assert.ok(deleted.ok !== false, JSON.stringify(deleted))
    const scan = await fx.inv({ action: 'scan' })
    assert.equal(scan.ok, true, JSON.stringify(scan))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-10:scan 损坏态下的未托管任务 ----

test('ACC-AGENT-10 scan 损坏时 tasks.json 可解析照常给 unownedTasks,解析不了为空数组', async () => {
  const fx = await makeFixture()
  try {
    await writeFile(
      join(fx.workspace, '.vscode', 'tasks.json'),
      JSON.stringify({ version: '2.0.0', tasks: [{ label: '用户任务', type: 'shell', command: 'echo hi' }] }),
      'utf8',
    )
    // 补充文件语法错误,但 tasks.json 能解析
    await writeFile(join(fx.workspace, '.vscode', 'dsh-tasks.json'), '{ 这不是 JSON', 'utf8')
    const scan = await fx.inv({ action: 'scan', query: 'part=unowned' })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.equal(scan.corrupted, true)
    assert.deepEqual(scan.items, ['用户任务'], '任务文件解析得出时照常给')
    // tasks.json 也解析不了 → 空数组
    await writeFile(join(fx.workspace, '.vscode', 'tasks.json'), '{ 坏的 too', 'utf8')
    const scan2 = await fx.inv({ action: 'scan', query: 'part=unowned' })
    assert.equal(scan2.ok, true, JSON.stringify(scan2))
    assert.equal(scan2.corrupted, true)
    assert.deepEqual(scan2.items, [], '任务文件解析不了时给空数组')
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-10 scan 不读取旧配置目录，不产生迁移状态或导入记录', async () => {
  const fx = await makeFixture()
  try {
    await mkdir(join(fx.workspace, '.dsh', 'run'), { recursive: true })
    await writeFile(
      join(fx.workspace, '.dsh', 'run', 'configs.json'),
      JSON.stringify({
        version: '1',
        configurations: [
          { id: 'a', name: '同名', run: { command: 'node', args: ['a.js'] } },
          { id: 'b', name: '同名', run: { command: 'node', args: ['b.js'] } },
        ],
      }),
      'utf8',
    )
    await writeFile(join(fx.workspace, '.vscode', 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [] }), 'utf8')
    const scan = await fx.inv({ action: 'scan' })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.equal(scan.corrupted, false)
    assert.equal(scan.counts.configs, 0)
    assert.equal(Object.hasOwn(scan, 'legacyPath'), false)
    assert.equal(Object.hasOwn(scan, 'migration'), false)
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-11:config/invalid 的 retired-id 与 orphan-record-exists、生成 configId ----

test('ACC-AGENT-11 config/invalid 含 retired-id 与 orphan-record-exists;不带 configId 由适配器生成', async () => {
  const fx = await makeFixture()
  try {
    // 1. 生成的 configId:不带 configId 的新建由适配器生成
    const generated = await fx.inv({
      action: 'config.save',
      data: { label: '生成名', ...nodeCmd(QUICK_EXIT) },
    })
    assert.ok(generated.ok !== false, JSON.stringify(generated))
    assert.equal(typeof generated.config.configId, 'string', '适配器必须生成 configId')
    assert.ok(generated.config.configId.length > 0)
    const genId = generated.config.configId

    // 2. retired-id:删除现有配置后其 id 进 retiredIds,再用同 id 新建被拒
    const deleted = await fx.inv({ action: 'config.delete', id: genId })
    assert.ok(deleted.ok !== false, JSON.stringify(deleted))
    const retired = await fx.inv({
      action: 'config.save',
      data: { configId: genId, label: '退役重名', ...nodeCmd(QUICK_EXIT) },
    })
    assert.equal(retired.ok, false, JSON.stringify(retired))
    assert.equal(retired.code, 'config/invalid', JSON.stringify(retired))
    assert.equal(retired.reason, 'retired-id', JSON.stringify(retired))

    // 3. orphan-record-exists:存在未清理记录的同名 configId 新建被拒
    await save(fx.inv, 'orphan-cfg', '孤儿来源', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'orphan-cfg' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    assert.ok(await settleTerminal(fx.service, started.runId), '记录落终态但仍未清理')
    // 直接从账本抹掉该配置(不经 config.delete,避免 id 进 retiredIds)
    const ledgerPath = join(fx.workspace, '.vscode', 'dsh-tasks.json')
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    ledger.configs = ledger.configs.filter((c) => c.configId !== 'orphan-cfg')
    await writeFile(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8')
    const orphan = await fx.inv({
      action: 'config.save',
      data: { configId: 'orphan-cfg', label: '孤儿重建', ...nodeCmd(QUICK_EXIT) },
    })
    assert.equal(orphan.ok, false, JSON.stringify(orphan))
    assert.equal(orphan.code, 'config/invalid', JSON.stringify(orphan))
    assert.equal(orphan.reason, 'orphan-record-exists', JSON.stringify(orphan))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-12:config/conflict 与 config.duplicate 的 expectedRevision ----

test('ACC-AGENT-12 config/conflict 仅由 expectedRevision 不一致触发,config.duplicate 也接受 expectedRevision', async () => {
  const fx = await makeFixture()
  try {
    const saved = await fx.inv({
      action: 'config.save',
      data: { configId: 'dup-src', label: '复制源', ...nodeCmd(QUICK_EXIT) },
    })
    assert.ok(saved.ok !== false, JSON.stringify(saved))
    const revision = saved.revision
    assert.ok(Number.isInteger(revision), JSON.stringify(saved))
    // duplicate 带不匹配的 expectedRevision → config/conflict
    const badDup = await fx.inv({ action: 'config.duplicate', id: 'dup-src', query: `expectedRevision=${revision + 99}` })
    assert.equal(badDup.ok, false, JSON.stringify(badDup))
    assert.equal(badDup.code, 'config/conflict', JSON.stringify(badDup))
    // duplicate 带匹配的 expectedRevision → 成功
    const okDup = await fx.inv({ action: 'config.duplicate', id: 'dup-src', query: `expectedRevision=${revision}` })
    assert.ok(okDup.ok !== false, JSON.stringify(okDup))
    assert.notEqual(okDup.config.configId, 'dup-src', '复制出新 configId')
    // save 带不匹配的 expectedRevision → config/conflict;不带不触发
    const badSave = await fx.inv({
      action: 'config.save',
      data: { configId: 'dup-src', label: '复制源改', ...nodeCmd(QUICK_EXIT) },
      query: `expectedRevision=${revision + 99}`,
    })
    assert.equal(badSave.ok, false, JSON.stringify(badSave))
    assert.equal(badSave.code, 'config/conflict', JSON.stringify(badSave))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-13:Agent 不返回 config/externally-modified,用户手改后 agent 保存成功且用户任务保留 ----

test('ACC-AGENT-13 用户手改文件后 Agent 保存成功且用户任务原样保留,不返回 config/externally-modified', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'agent-cfg', 'Agent 配置', QUICK_EXIT)
    // 用户手工往 tasks.json 里加一条自己的任务
    const tasksPath = join(fx.workspace, '.vscode', 'tasks.json')
    const tasks = JSON.parse(await readFile(tasksPath, 'utf8'))
    tasks.tasks.push({ label: '用户自建任务', type: 'shell', command: 'echo 用户' })
    await writeFile(tasksPath, JSON.stringify(tasks, null, 2), 'utf8')
    const resaved = await fx.inv({
      action: 'config.save',
      data: { configId: 'agent-cfg', label: 'Agent 配置改', ...nodeCmd(QUICK_EXIT) },
    })
    assert.notEqual(resaved.code, 'config/externally-modified', 'Agent 不得返回 externally-modified')
    assert.ok(resaved.ok !== false, JSON.stringify(resaved))
    const ledger = await ledgerOf(fx.workspace)
    assert.ok(ledger.configs.some((c) => c.configId === 'agent-cfg'), '配置已保存')
    const after = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.ok(after.tasks.some((t) => t.label === '用户自建任务'), '用户手加的任务必须原样保留')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-16:stop 各内部状态带与不带 force ----

test('ACC-AGENT-16 stop 对 queued 带与不带 force 都返回 dequeued 且记录删除', async () => {
  for (const force of [false, true]) {
    const fx = await makeFixture({ hang: true })
    try {
      await save(fx.inv, 's16', '排队停止', LONG_RUN)
      const started = await fx.inv({ action: 'start', id: 's16' })
      assert.ok(started.ok !== false, JSON.stringify(started))
      const runId = started.runId
      assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), 'running')
      // 构造内部状态 queued
      fx.service.store.update(runId, { state: 'queued', queued: true, queuePosition: 1 })
      const stopped = await fx.inv({ action: 'stop', id: runId, ...(force ? { query: 'force=true' } : {}) })
      assert.ok(stopped.ok !== false, JSON.stringify(stopped))
      assert.equal(stopped.outcome, 'dequeued', `force=${force}: ${JSON.stringify(stopped)}`)
      assert.equal(stopped.state, 'queued', '返回删除前的内部状态')
      assert.equal(fx.service.recordOf(runId), null, '记录删除')
    } finally {
      await fx.teardown()
    }
  }
})

test('ACC-AGENT-16 stop 对 stopped 等已确认终态带与不带 force 都返回 alreadyStopped', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 's16b', '终态停止', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 's16b' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    for (const force of [false, true]) {
      const stopped = await fx.inv({ action: 'stop', id: runId, ...(force ? { query: 'force=true' } : {}) })
      assert.ok(stopped.ok !== false, JSON.stringify(stopped))
      assert.equal(stopped.outcome, 'alreadyStopped', `force=${force}: ${JSON.stringify(stopped)}`)
    }
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-16 stop 在重启停止段两列相同并取消重启(reason=restart-cancelled)', async () => {
  for (const force of [false, true]) {
    const fx = await makeFixture()
    try {
      await save(fx.inv, 's16c', '重启停止段', LONG_RUN)
      const started = await fx.inv({ action: 'start', id: 's16c' })
      assert.ok(started.ok !== false, JSON.stringify(started))
      const runId = started.runId
      assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), 'running')
      const restart = await fx.inv({ action: 'restart', id: runId })
      assert.ok(restart.ok !== false, JSON.stringify(restart))
      assert.equal(restart.previousRunId, runId)
      assert.notEqual(restart.runId, runId)
      assert.equal(restart.state, 'stopping')
      assert.equal(restart.restartTransaction, 'stopping')
      const stopped = await fx.inv({ action: 'stop', id: runId, ...(force ? { query: 'force=true' } : {}) })
      assert.ok(stopped.ok !== false, JSON.stringify(stopped))
      // 返回后 restartTransaction 已置为 null,不再进入准备段
      const record = fx.service.recordOf(runId)
      assert.equal(record?.restartTransaction ?? null, null, `force=${force}: 重启意图必须取消: ${JSON.stringify(record)}`)
      assert.equal(stopped.reason, 'restart-cancelled', JSON.stringify(stopped))
      assert.ok(['stopped', 'alreadyStopping', 'stopUnconfirmedLive', 'stopUnconfirmedCleanup'].includes(stopped.outcome), JSON.stringify(stopped))
    } finally {
      await fx.teardown()
    }
  }
})

// ---- ACC-AGENT-18:state 取返回那一刻真实状态、restart-cancelled 五种情况 ----

test('ACC-AGENT-18 stop 返回 state 取返回那一刻记录的真实内部状态', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 's18', '真实状态', LONG_RUN)
    const started = await fx.inv({ action: 'start', id: 's18' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), 'running')
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.ok(stopped.ok !== false, JSON.stringify(stopped))
    assert.equal(stopped.outcome, 'stopped', JSON.stringify(stopped))
    assert.equal(stopped.state, fx.service.recordOf(runId)?.state, 'state 必须等于返回那一刻记录的实际状态')
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-18 取消重启时 reason=restart-cancelled:取消重启准备段的 cancelled', { timeout: 20000 }, async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let holding = false
  const fx = await makeFixture({ resolveExecutable(file, env, signal) {
    if (!holding) return
    entered.resolve(signal)
    return release.promise
  } })
  try {
    await save(fx.inv, 's18b', '重启准备段', LONG_RUN)
    const started = await fx.inv({ action: 'start', id: 's18b' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    assert.ok(await waitFor(() => fx.service.recordOf(started.runId)?.state === 'running'), 'running')
    // 让旧实例真实退出，卡住后继的查找；不可终止的存活主进程不能伪装成排队记录。
    holding = true
    const restarted = await fx.inv({ action: 'restart', id: started.runId })
    assert.ok(restarted.ok !== false, JSON.stringify(restarted))
    const { runId } = restarted
    const signal = await entered.promise
    assert.equal(fx.service.recordOf(runId)?.restartTransaction, 'preparing')
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.ok(stopped.ok !== false, JSON.stringify(stopped))
    assert.equal(stopped.outcome, 'cancelled', JSON.stringify(stopped))
    assert.equal(stopped.reason, 'restart-cancelled', '取消重启准备段的 cancelled 带 restart-cancelled')
    assert.equal(signal.aborted, true)
    assert.equal(fx.service.recordOf(runId), null)
  } finally {
    release.resolve()
    await fx.teardown()
  }
})

test('ACC-AGENT-19 list 仅返回当前工作区的运行，含代次和排队状态', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'list-a', '列表一', LONG_RUN)
    const a = await fx.inv({ action: 'start', id: 'list-a' })
    assert.ok(a.ok !== false, JSON.stringify(a))
    // 另一个工作区也放一条记录(直接走 service,模拟另一会话在工作区 2 运行)
    const other = await fx.service.saveConfig({
      workspace: fx.otherWorkspace,
      configuration: { configId: 'list-b', label: '列表二', ...nodeCmd(LONG_RUN) },
    })
    assert.equal(other.ok, true, JSON.stringify(other))
    const b = await fx.service.start({ configId: 'list-b', workspace: fx.otherWorkspace })
    assert.equal(b.ok, true, JSON.stringify(b))
    // 当前工作区这条停在 running,另一工作区这条也是 running
    try {
      assert.ok(await waitFor(() => fx.service.recordOf(a.runId)?.state === 'running'), 'a running')
      assert.ok(await waitFor(() => fx.service.recordOf(b.runId)?.state === 'running'), 'b running')
      for (const [workspace, runId] of [[fx.workspace, a.runId], [fx.otherWorkspace, b.runId]]) {
        fx.host.workspace = workspace
        const listed = await fx.inv({ action: 'list' })
        assert.equal(listed.ok, true, JSON.stringify(listed))
        assert.deepEqual(listed.runs.map(r => r.runId), [runId])
        assert.equal(listed.total, 1)
        const [item] = listed.runs
        assert.equal(item.workspace, workspace)
        assert.ok(Number.isInteger(item.runSeq) && item.runSeq >= 1, 'runSeq')
        assert.equal(typeof item.cleared, 'boolean', 'cleared')
        assert.equal(typeof item.queued, 'boolean', 'queued')
        assert.ok(item.queued === false ? item.queuePosition === null : Number.isInteger(item.queuePosition), 'queuePosition 条件')
        assert.equal('restartTransaction' in item, true, 'restartTransaction 字段不得省略')
      }
    } finally {
      fx.host.workspace = fx.workspace
      await fx.inv({ action: 'stop', id: a.runId }).catch(() => {})
      await fx.service.stop({ runId: b.runId }).catch(() => {})
    }
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-21:sdks 字段 env/source;environments 三段 ----

test('ACC-AGENT-21 sdks 每项含 env 与 source;environments 的 wsl/docker/remote 三段结构', async () => {
  const fx = await makeFixture()
  try {
    // 直接放一份 settings.json,置一个 sdk(带 env 与 source)
    const sdkDir = join(fx.dir, 'sdk-bin')
    await mkdir(sdkDir, { recursive: true })
    await writeFile(
      join(fx.dataDir, 'settings.json'),
      JSON.stringify({
        version: 2,
        targets: [],
        sdks: [{ sdkId: 'sdk-a', type: 'node', name: 'Node', binDir: sdkDir, env: { PATH: '/x' }, isDefault: true }],
      }),
      'utf8',
    )
    const sdks = await fx.inv({ action: 'sdks' })
    assert.ok(sdks.ok !== false, JSON.stringify(sdks))
    assert.equal(sdks.items.length, 1, JSON.stringify(sdks))
    const item = sdks.items[0]
    assert.deepEqual(item.env, { PATH: '/x' }, 'env 字段')
    assert.equal(item.source, 'manual', 'source 字段')
    assert.equal(item.available, true)
    assert.equal(item.reason, null)

    const envs = await fx.inv({ action: 'environments' })
    assert.ok(envs.ok !== false, JSON.stringify(envs))
    assert.equal(envs.section, 'summary')
    assert.equal(envs.summary.remote.configured, 0)
    const remote = await fx.inv({ action: 'environments', query: 'section=remote' })
    assert.deepEqual(remote.items, [])
    for (const name of ['wsl', 'docker']) {
      const detail = await fx.inv({ action: 'environments', query: `section=${name}` })
      assert.equal(typeof detail[name].available, 'boolean')
      assert.equal(detail[name].available, envs.summary[name].available)
      assert.ok('reason' in detail[name], '每段带 reason')
    }
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-23:log 叠加格 cleared=false ----

test('ACC-AGENT-23 log 在 cleared 为假且文件读不出时返回 log/unreadable,文件可读时按空文件返回', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'log23', '清零点', QUICK_EXIT)
    // 构造一条 cleared=false、runSeq 已定的 queued 记录,文件不存在
    fx.service.store.replace({
      runId: 'r-log23-missing',
      runSeq: 1,
      workspace: fx.workspace,
      configId: 'log23',
      cleared: false,
      state: 'queued',
      queued: true,
      queuePosition: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const missing = await fx.inv({ action: 'log', id: 'r-log23-missing', query: 'limitLines=10' })
    assert.equal(missing.ok, false, JSON.stringify(missing))
    assert.equal(missing.code, 'log/unreadable', JSON.stringify(missing))
    assert.equal(missing.reason, 'file-missing', JSON.stringify(missing))

    // 记录还在,清零点未过,但磁盘文件存在且可读 → 按空文件返回
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'log23')
    await mkdir(join(logFile, '..'), { recursive: true }).catch(() => {})
    const dirname = logFile.slice(0, logFile.lastIndexOf('\\') >= 0 ? logFile.lastIndexOf('\\') : logFile.lastIndexOf('/'))
    await mkdir(dirname, { recursive: true })
    await writeFile(logFile, '应该被忽略\n', 'utf8')
    const empty = await fx.inv({ action: 'log', id: 'r-log23-missing', query: 'limitLines=10' })
    assert.ok(empty.ok !== false, JSON.stringify(empty))
    assert.equal(empty.cleared, false, JSON.stringify(empty))
    assert.deepEqual(empty.lines, [], 'cleared 为假按空文件返回')
    assert.equal(empty.totalLines, 0, JSON.stringify(empty))
    assert.equal(empty.totalBytes, 0, JSON.stringify(empty))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-26:logWriteFailedCount 在 list 每项里 ----

test('ACC-AGENT-26 list 每项含 logWriteFailedCount 与写失败四字段,正常记录为 false/null/null/0', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'list26', '计数字段', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'list26' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    assert.ok(await settleTerminal(fx.service, started.runId), '落终态')
    const listed = await fx.inv({ action: 'list' })
    assert.ok(listed.ok !== false, JSON.stringify(listed))
    const item = listed.runs.find((r) => r.runId === started.runId)
    assert.ok(item !== undefined, '记录在列表里')
    assert.equal(item.logWriteFailed, false)
    assert.equal(item.logWriteFailedReason, null)
    assert.equal(item.logWriteFailedReasonDetail, null)
    assert.equal(item.droppedBytes, 0)
    assert.equal('logWriteFailedCount' in item, true, 'logWriteFailedCount 必须在 list 每项里')
    assert.equal(Number.isInteger(item.logWriteFailedCount), true, 'logWriteFailedCount 是整数')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-27:单页预算截短的页 atEnd 一律为假 ----

test('ACC-AGENT-27 log 打开日志时末行被单页预算截短 atEnd 为假', async () => {
  const fx = await makeFixture()
  try {
    // 让进程自己输出一行超过单页预算(256 KiB)的字节:预算判定只在「这条记录自己的日志」上成立,
    // 直接往日志文件多写字节不会被记录的水线认可。脚本走工作区文件:命令行塞 256K 会超过 Windows 上限
    await writeFile(join(fx.workspace, 'big.js'), `process.stdout.write('a'.repeat(${PAGE_BYTE_BUDGET + 5000}) + '\\n')\n`, 'utf8')
    const saved = await fx.inv({
      action: 'config.save',
      data: { configId: 'bigline', label: '超长行', command: process.execPath, args: ['big.js'], options: { cwd: fx.workspace } },
    })
    assert.ok(saved.ok !== false, JSON.stringify(saved))
    const started = await fx.inv({ action: 'start', id: 'bigline' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    assert.equal(opened.truncated.length > 0, true, `有行被截短,truncated 非空: ${JSON.stringify(opened).slice(0, 400)}`)
    assert.equal(opened.atEnd, false, '有截短行的页 atEnd 必须为假(§12 L849/L853)')
    assert.ok(opened.lines.length === 1, `超长行独占一页,实际 ${opened.lines.length}`)
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-33:limitLines 超 3200 按 3200、第 2/3 组必须带 runSeq、无参默认 100 ----

test('ACC-AGENT-33 log 无参默认 limitLines=100;limitLines 超 3200 按 3200 处理', async () => {
  const fx = await makeFixture()
  try {
    const lineCount = MAX_LIMIT_LINES + 1
    await save(fx.inv, 'many33', '超上限多行', `for (let i = 1; i <= ${lineCount}; i += 1) console.log('L'+i)`)
    const started = await fx.inv({ action: 'start', id: 'many33' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    // 无参打开:默认 100 行
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    assert.equal(opened.lines.length, DEFAULT_LIMIT_LINES, `无参默认 ${DEFAULT_LIMIT_LINES}`)
    assert.equal(opened.lines[0], `L${lineCount - DEFAULT_LIMIT_LINES + 1}`, JSON.stringify(opened).slice(0, 200))
    // limitLines 超过 3200 不报错,按 3200 截断
    const clamped = await fx.inv({ action: 'log', id: runId, query: 'limitLines=999999' })
    assert.ok(clamped.ok !== false, JSON.stringify(clamped).slice(0, 200))
    assert.equal(clamped.lines.length, MAX_LIMIT_LINES)
    assert.equal(clamped.lines[0], 'L2')
    // limitLines 是 0 时第 0 步 log/invalid-argument
    const zero = await fx.inv({ action: 'log', id: runId, query: 'limitLines=0' })
    assert.equal(zero.ok, false, JSON.stringify(zero))
    assert.equal(zero.code, 'log/invalid-argument', JSON.stringify(zero))
    assert.equal(zero.parameter, 'limitLines')
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-33 log 第 2、3 组参数缺 runSeq 返回 log/invalid-cursor', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'seq33', '代次', 'for (let i = 1; i <= 10; i += 1) console.log(`L${i}`)')
    const started = await fx.inv({ action: 'start', id: 'seq33' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    // 第 2 组 beforeLine 不带 runSeq
    const before = await fx.inv({ action: 'log', id: runId, query: 'beforeLine=5' })
    assert.equal(before.ok, false, JSON.stringify(before))
    assert.equal(before.code, 'log/invalid-cursor', JSON.stringify(before))
    // 第 3 组 afterByte 不带 runSeq
    const after = await fx.inv({ action: 'log', id: runId, query: 'afterByte=0' })
    assert.equal(after.ok, false, JSON.stringify(after))
    assert.equal(after.code, 'log/invalid-cursor', JSON.stringify(after))
    // 第 1 组只带 runId 就够(不带 runSeq 合法)
    const openNoSeq = await fx.inv({ action: 'log', id: runId, query: 'limitLines=5' })
    assert.ok(openNoSeq.ok !== false, JSON.stringify(openNoSeq).slice(0, 200))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-34:atEnd 定义 ----

test('ACC-AGENT-34 log 向后跟随与打开日志 atEnd 是 nextByte 等于文件长度', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'end34', '末尾', 'process.stdout.write("a\\nb\\nc\\n")')
    const started = await fx.inv({ action: 'start', id: 'end34' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'end34')
    const size = (await readFile(logFile)).length
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    assert.equal(opened.nextByte, size, '打开日志读末尾 nextByte 等于文件长度')
    assert.equal(opened.atEnd, true, '打开日志 nextByte 等于文件长度时 atEnd 为真')
    const seq = opened.runSeq
    // 向后跟随到末尾
    const tail = await fx.inv({ action: 'log', id: runId, query: `afterByte=${size}&runSeq=${seq}` })
    assert.ok(tail.ok !== false, JSON.stringify(tail).slice(0, 200))
    assert.equal(tail.nextByte, size)
    assert.equal(tail.atEnd, true, '向后跟随到达末尾 atEnd 为真')
    // 文件末尾之前的部分 → atEnd 假
    const mid = await fx.inv({ action: 'log', id: runId, query: `afterByte=0&runSeq=${seq}&limitLines=1` })
    assert.ok(mid.ok !== false, JSON.stringify(mid).slice(0, 200))
    assert.equal(mid.atEnd, false, '还没到末尾时 atEnd 为假')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-37:log/unreadable 的 file-missing 与 log/deleted 边界 ----

test('ACC-AGENT-37 log/unreadable 的 file-missing 只表示记录还在而文件不在', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'miss37', '缺文件', 'process.stdout.write("x\\n")')
    const started = await fx.inv({ action: 'start', id: 'miss37' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    // 记录还在,删掉磁盘上的日志文件
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'miss37')
    await rm(logFile, { force: true })
    const res = await fx.inv({ action: 'log', id: runId })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.equal(res.code, 'log/unreadable', JSON.stringify(res))
    assert.equal(res.reason, 'file-missing', JSON.stringify(res))
    // 记录仍在 list 中
    const listed = await fx.inv({ action: 'list' })
    assert.ok(listed.runs.some((r) => r.runId === runId), '记录还在')
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-37 log 对已清理记录返回 log/deleted(不是 run/not-found)', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'del37', '已清理', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'del37' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const cleared = await fx.inv({ action: 'run.clear', id: runId, query: 'confirm=true' })
    assert.ok(cleared.ok !== false, JSON.stringify(cleared))
    const res = await fx.inv({ action: 'log', id: runId })
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.equal(res.code, 'log/deleted', JSON.stringify(res))
    // 其他动作对同一 runId 返回 run/not-found
    const stopped = await fx.inv({ action: 'stop', id: runId })
    assert.equal(stopped.code, 'run/not-found', JSON.stringify(stopped))
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-39:空页 nextByte 与重发、向后跟随到末尾 ----

test('ACC-AGENT-39 log 空页 nextByte 取请求起点顺延后的位置且重发得到同样空页', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'empty39', '空页', 'process.stdout.write("a\\nb\\n")')
    const started = await fx.inv({ action: 'start', id: 'empty39' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    const seq = opened.runSeq
    // 向上翻页到第 1 行:beforeLine=1 返回空页且 atEnd 为真
    const head = await fx.inv({ action: 'log', id: runId, query: `beforeLine=1&runSeq=${seq}` })
    assert.ok(head.ok !== false, JSON.stringify(head).slice(0, 200))
    assert.deepEqual(head.lines, [], 'beforeLine=1 空页')
    assert.equal(head.atEnd, true, '到开头 atEnd 真')
    assert.equal(head.nextByte, 0, '开头 nextByte 为 0')
    // 重发同一请求得到同样空页
    const again = await fx.inv({ action: 'log', id: runId, query: `beforeLine=1&runSeq=${seq}` })
    assert.ok(again.ok !== false, JSON.stringify(again).slice(0, 200))
    assert.deepEqual(again.lines, [], '重发同样空页')
    assert.equal(again.nextByte, head.nextByte, 'nextByte 一致')
    // 向后跟随到文件末尾后重发得到空页且 atEnd 为真
    const size = opened.totalBytes
    const tail = await fx.inv({ action: 'log', id: runId, query: `afterByte=${size}&runSeq=${seq}` })
    assert.ok(tail.ok !== false, JSON.stringify(tail).slice(0, 200))
    assert.deepEqual(tail.lines, [], '末尾之后空页')
    assert.equal(tail.atEnd, true)
    const tailAgain = await fx.inv({ action: 'log', id: runId, query: `afterByte=${tail.nextByte}&runSeq=${seq}` })
    assert.ok(tailAgain.ok !== false, JSON.stringify(tailAgain).slice(0, 200))
    assert.deepEqual(tailAgain.lines, [])
    assert.equal(tailAgain.nextByte, tail.nextByte)
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-41:log/invalid-cursor 的两种触发条件并带 runSeq ----

test('ACC-AGENT-41 log/invalid-cursor 两种触发条件(代次过期、游标越界)都带当前 runSeq', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'cursor41', '游标', 'for (let i = 1; i <= 10; i += 1) console.log(`L${i}`)')
    const started = await fx.inv({ action: 'start', id: 'cursor41' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    const seq = opened.runSeq
    // 触发 1:runSeq 与当前代次不等
    const stale = await fx.inv({ action: 'log', id: runId, query: `beforeLine=5&runSeq=${seq + 1}` })
    assert.equal(stale.ok, false, JSON.stringify(stale))
    assert.equal(stale.code, 'log/invalid-cursor', JSON.stringify(stale))
    assert.equal(stale.runSeq, seq, '带出当前 runSeq')
    // 触发 2:beforeLine 越界(大于总行数)
    const outBefore = await fx.inv({ action: 'log', id: runId, query: `beforeLine=${opened.totalLines + 1}&runSeq=${seq}` })
    assert.equal(outBefore.ok, false, JSON.stringify(outBefore))
    assert.equal(outBefore.code, 'log/invalid-cursor', JSON.stringify(outBefore))
    assert.equal(outBefore.runSeq, seq)
    // 触发 2:afterByte 越界(大于文件长度)
    const outAfter = await fx.inv({ action: 'log', id: runId, query: `afterByte=${opened.totalBytes + 1}&runSeq=${seq}` })
    assert.equal(outAfter.ok, false, JSON.stringify(outAfter))
    assert.equal(outAfter.code, 'log/invalid-cursor', JSON.stringify(outAfter))
    assert.equal(outAfter.runSeq, seq)
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-42:cleared=false 三组都按空文件返回 ----

test('ACC-AGENT-42 cleared 为假的记录三组读取(log 打开/向上翻页/向后跟随)都按空文件返回', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'clr42', '未清空', QUICK_EXIT)
    fx.service.store.replace({
      runId: 'r-clr42',
      runSeq: 1,
      workspace: fx.workspace,
      configId: 'clr42',
      cleared: false,
      state: 'queued',
      queued: true,
      queuePosition: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'clr42')
    const dirname = logFile.slice(0, Math.max(logFile.lastIndexOf('\\'), logFile.lastIndexOf('/')))
    await mkdir(dirname, { recursive: true })
    await writeFile(logFile, '不该读到的内容\n', 'utf8')
    // 打开
    const open = await fx.inv({ action: 'log', id: 'r-clr42' })
    assert.ok(open.ok !== false, JSON.stringify(open))
    assert.deepEqual(open.lines, [], '打开按空文件')
    assert.equal(open.totalLines, 0)
    assert.equal(open.totalBytes, 0)
    // 向上翻页
    const before = await fx.inv({ action: 'log', id: 'r-clr42', query: `beforeLine=1&runSeq=${open.runSeq}&limitLines=10` })
    assert.ok(before.ok !== false, JSON.stringify(before))
    assert.deepEqual(before.lines, [], '向上翻页按空文件')
    // 向后跟随
    const after = await fx.inv({ action: 'log', id: 'r-clr42', query: `afterByte=0&runSeq=${open.runSeq}&limitLines=10` })
    assert.ok(after.ok !== false, JSON.stringify(after))
    assert.deepEqual(after.lines, [], '向后跟随按空文件')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-44:run.clear 的不同 reason ----

test('ACC-AGENT-44 run.clear 缺 confirm 与记录不可清理返回不同 reason', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'clr44', '清理拒绝', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'clr44' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    // 都没传 confirm: true → 先报 confirm-required
    const missing = await fx.inv({ action: 'run.clear', id: runId })
    assert.equal(missing.ok, false, JSON.stringify(missing))
    assert.equal(missing.code, 'run/clear-rejected', JSON.stringify(missing))
    assert.equal(missing.reason, 'confirm-required', JSON.stringify(missing))
    // 记录仍在活动态(未到 clear 点)→ 带 confirm: true 返回 not-clearable;
    // 先构造一个明确的 queued 记录,避开进程快速退出的竞态
    fx.service.store.update(runId, { state: 'queued', queued: true, queuePosition: 1 })
    const notClearable = await fx.inv({ action: 'run.clear', id: runId, query: 'confirm=true' })
    assert.equal(notClearable.ok, false, JSON.stringify(notClearable))
    assert.equal(notClearable.code, 'run/clear-rejected', JSON.stringify(notClearable))
    assert.equal(notClearable.reason, 'not-clearable', JSON.stringify(notClearable))
    assert.notEqual(notClearable.reason, missing.reason, '两个 reason 必须不同')
    await fx.inv({ action: 'stop', id: runId }).catch(() => {})
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-45:run.abandon 仅接受 live 记录 ----

test('ACC-AGENT-45 run.abandon 缺 confirm 返回 confirm-required;对活动态返回 not-unconfirmed-live;成功落 failed-exit 带 failureMark', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'abn45', '放弃确认', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'abn45' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    // 缺 confirm
    const noConfirm = await fx.inv({ action: 'run.abandon', id: runId })
    assert.equal(noConfirm.ok, false, JSON.stringify(noConfirm))
    assert.equal(noConfirm.code, 'run/abandon-rejected', JSON.stringify(noConfirm))
    assert.equal(noConfirm.reason, 'confirm-required', JSON.stringify(noConfirm))
    // 对活动态/非 live 记录 → not-unconfirmed-live(构造明确的 queued,避开进程快速退出竞态)
    fx.service.store.update(runId, { state: 'queued', queued: true, queuePosition: 1 })
    const notLive = await fx.inv({ action: 'run.abandon', id: runId, query: 'confirm=true' })
    assert.equal(notLive.ok, false, JSON.stringify(notLive))
    assert.equal(notLive.code, 'run/abandon-rejected', JSON.stringify(notLive))
    assert.equal(notLive.reason, 'not-unconfirmed-live', JSON.stringify(notLive))
    // 转成 live 后确认放弃 → 成功,state=failed-exit 且 failureMark 为真
    fx.service.store.update(runId, { state: 'stop-unconfirmed-live' })
    const done = await fx.inv({ action: 'run.abandon', id: runId, query: 'confirm=true' })
    assert.ok(done.ok !== false, JSON.stringify(done))
    assert.equal(done.state, 'failed-exit', JSON.stringify(done))
    assert.ok(done.failureMark !== null && done.failureMark !== false, '失败标记为真')
    assert.equal(fx.service.recordOf(runId)?.state, 'failed-exit')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-49:保留设备名 ----

test('ACC-AGENT-49 新建用的 configId 命中保留设备名返回 config/invalid 且 reason 为 reserved-name', async () => {
  const fx = await makeFixture()
  try {
    for (const reserved of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt9']) {
      const res = await fx.inv({
        action: 'config.save',
        data: { configId: reserved, label: `保留-${reserved}`, ...nodeCmd(QUICK_EXIT) },
      })
      assert.equal(res.ok, false, `${reserved}: ${JSON.stringify(res)}`)
      assert.equal(res.code, 'config/invalid', JSON.stringify(res))
      assert.equal(res.reason, 'reserved-name', `${reserved}: ${JSON.stringify(res)}`)
      assert.equal(res.parameter, 'configId', JSON.stringify(res))
    }
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-50:list 写失败四字段 ----

test('ACC-AGENT-50 list 每条带 logWriteFailed/logWriteFailedReason/logWriteFailedReasonDetail/droppedBytes 且正常记录固定值', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'lf50', '正常记录', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'lf50' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    assert.ok(await settleTerminal(fx.service, started.runId), '落终态')
    const listed = await fx.inv({ action: 'list' })
    assert.ok(listed.ok !== false, JSON.stringify(listed))
    const item = listed.runs.find((r) => r.runId === started.runId)
    assert.ok(item !== undefined)
    assert.equal(Object.hasOwn(item, 'logWriteFailed'), true)
    assert.equal(Object.hasOwn(item, 'logWriteFailedReason'), true)
    assert.equal(Object.hasOwn(item, 'logWriteFailedReasonDetail'), true)
    assert.equal(Object.hasOwn(item, 'droppedBytes'), true)
    assert.equal(item.logWriteFailed, false)
    assert.equal(item.logWriteFailedReason, null)
    assert.equal(item.logWriteFailedReasonDetail, null)
    assert.equal(item.droppedBytes, 0)
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-51:scan 多异常同时成立 ----

test('ACC-AGENT-51 scan 在多异常态同时成立时 reason 取固定顺序第一个且 corruptedReasons 列出全部', async () => {
  const fx = await makeFixture()
  try {
    // 同时:补充文件语法错误 + 任务文件语法错误
    await writeFile(join(fx.workspace, '.vscode', 'dsh-tasks.json'), '{ 坏的补充', 'utf8')
    await writeFile(join(fx.workspace, '.vscode', 'tasks.json'), '{ 坏的任务', 'utf8')
    const scan = await fx.inv({ action: 'scan' })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.equal(scan.corrupted, true, JSON.stringify(scan))
    assert.ok(Array.isArray(scan.corruptedReasons) && scan.corruptedReasons.length >= 1, JSON.stringify(scan.corruptedReasons))
    assert.equal(scan.reason, scan.corruptedReasons[0], 'reason 取固定顺序第一个')
  } finally {
    await fx.teardown()
  }
})

// ---- ACC-AGENT-53:totalLines 含未终结末行 ----

test('ACC-AGENT-53 log 的 totalLines 含未终结末行(abc 为 1,beforeLine=1 合法)', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'term53', '末行', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'term53' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    // 日志文件只有 abc 不带换行符
    const logFile = logPathIn(fx.dataDir, fx.workspace, 'term53')
    await writeFile(logFile, 'abc', 'utf8')
    const opened = await fx.inv({ action: 'log', id: runId })
    assert.ok(opened.ok !== false, JSON.stringify(opened).slice(0, 200))
    assert.equal(opened.totalLines, 1, '未终结的末行计为 1 行')
    // beforeLine=1 是合法的:向上翻页到第 1 行返回该行还是空页 atEnd 真
    const before = await fx.inv({ action: 'log', id: runId, query: `beforeLine=1&runSeq=${opened.runSeq}` })
    assert.ok(before.ok !== false, `beforeLine=1 必须合法: ${JSON.stringify(before)}`)
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-54 start 受理返回代次，scan 概览只做计数，配置页不包含日志路径', async () => {
  const fx = await makeFixture()
  try {
    await save(fx.inv, 'seq54', '代次现值', QUICK_EXIT)
    const started = await fx.inv({ action: 'start', id: 'seq54' })
    assert.ok(started.ok !== false, JSON.stringify(started))
    assert.ok(Number.isInteger(started.runSeq) && started.runSeq >= 1, 'runSeq 是受理时的现值')
    const runId = started.runId
    assert.ok(await settleTerminal(fx.service, runId), '落终态')
    const scan = await fx.inv({ action: 'scan' })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.equal(scan.counts.runs, 1)
    assert.equal('runs' in scan, false)
    const page = await fx.inv({ action: 'scan', query: 'part=configs' })
    assert.deepEqual(page.items.map(item => item.configId), ['seq54'])
    assert.equal(Object.hasOwn(page.items[0], 'runId'), false, '已结束记录从 list 查，配置页只给出阻挡启动的记录编号')
    assert.deepEqual((await fx.inv({ action: 'list', query: 'configId=seq54' })).runs.map(item => item.runId), [runId])
    for (const run of page.items) {
      assert.equal('interruptedFrom' in run, false)
      assert.equal('logPath' in run, false)
    }
  } finally {
    await fx.teardown()
  }
})

test('ACC-AGENT-56 仅运行工具提供 log.search，两份帮助与动作枚举一致，不公开面板内部动作', async () => {
  const fx = await makeFixture()
  try {
    for (const tool of [fx.run, fx.config]) {
      const help = await tool.execute({ action: 'help' })
      const actions = help.actions.map(row => row.action)
      assert.deepEqual(actions, tool.parameters.properties.action.enum)
      assert.equal(actions.includes('log.search'), tool === fx.run)
      for (const action of ['log.page', 'deepsearch']) assert.equal(actions.includes(action), false)
    }
  } finally {
    await fx.teardown()
  }
})
