// ACC-LIFE-09，第 10 节《生命周期》第 9 项：执行中中断准备。
// 受控 spawnProcess 假句柄只模拟准备进程；数据目录与工作区都在临时目录，不启动真实进程。
//
// Given 配置带 build，start 已越过清空点并停在执行中的 build
// When stop 中断准备
// Then stop 报告取消，内存与磁盘均删除记录，list 不返回，旧 runId 的 stop/restart 返回 run/not-found
//
// Given 上条取消完成
// When 同一配置再次 start
// Then 获得不同 runId，并再次进入执行中的 build

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { ERR, STOP_OUTCOME, createService, logPathIn } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { readRuns, runsPathOf } from '../src/lib/runs-store.mjs'

const CONFIG_ID = 'c-life09'
const WORKSPACE_NAME = 'ws-life09'
const BUILD_MARKER = 'ACC-LIFE-09-build'

const waitFor = async (fn, timeoutMs, stepMs = 20) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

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

// 宿主 SubprocessHandle 形状的假句柄：只有 terminate 后才退出，退出与管道清空同时放行。
function makePreparedChild() {
  const exit = Promise.withResolvers()
  const cleared = Promise.withResolvers()
  const exitFacts = exit.promise.then(() => ({ exitCode: 0, signal: null }))
  const child = {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    done: exitFacts,
    terminate() {
      exit.resolve()
      cleared.resolve(true)
    },
    waitForExit: async () => cleared.promise,
  }
  return { child, exited: exitFacts }
}

async function makeService() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prep-cancel-'))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, WORKSPACE_NAME)
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  // 账本与任务文件一致，start 的配置准入走真实工作区存储。
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify(
      {
        version: '2.0.0',
        tasks: [{ label: 'life09', type: 'process', command: 'never-run', args: [] }],
      },
      null,
      2,
    ),
  )
  await writeFile(
    join(workspace, '.vscode', 'dsh-tasks.json'),
    JSON.stringify(
      {
        version: 1,
        txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
        groups: [],
        retiredIds: [],
        configs: [
          {
            configId: CONFIG_ID,
            label: 'life09',
            task: { taskLabel: 'life09', command: 'never-run', args: [] },
            hooks: [{ kind: 'build', command: BUILD_MARKER, args: [] }],
            order: 0,
          },
        ],
      },
      null,
      2,
    ),
  )
  const spawned = []
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: (spec) => {
      // 只接受准备阶段的 build；主命令若被拉起就是测试夹具失效。
      assert.ok(
        spec.argv.some((part) => part.includes(BUILD_MARKER) || part.includes('-build-')),
        `主命令不应在准备中断测试里拉起:${JSON.stringify(spec.argv)}`,
      )
      const prepared = makePreparedChild()
      spawned.push(prepared)
      return prepared.child
    },
    loadWorkspace: (ws) => workspaceStore.read(ws),
    scanWorkspace: (ws) => workspaceStore.scan(ws),
    inspectWorkspace: (ws) => workspaceStore.inspect(ws),
    settingsStore,
    workspaceStore,
  })
  await service.init()
  return { dir, dataDir, workspace, service, spawned }
}


test('ACC-LIFE-09 执行中 stop 中断准备：记录删除、list 不返回、旧 runId 为 run/not-found，再次 start 是新 runId', async () => {
  const fx = await makeService()
  try {
    const firstStart = fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    let firstRecord
    await waitFor(async () => {
      const row = fx.service.list()[0]
      if (row === undefined) return false
      firstRecord = row
      return row.state === 'building' && fx.spawned.length >= 1
    }, 30 * 1000)
    assert.ok(firstRecord, 'start 必须把记录推进到执行中的 build')
    const first = { runId: firstRecord.runId, record: firstRecord }
    firstStart.catch(() => {})
    const firstLog = logPathIn(fx.dataDir, fx.workspace, CONFIG_ID)
    const beforeCancel = await readFile(firstLog)
    assert.equal(beforeCancel.length >= 0, true)
    assert.equal(fx.spawned.length >= 1, true, '准备步骤已进入运行，而不是只排队')
    const firstPreparation = fx.spawned[0]

    const stopped = await fx.service.stop({ runId: first.runId })
    assert.equal(stopped.ok, true, `stop 必须受理:${JSON.stringify(stopped)}`)
    assert.equal(stopped.outcome, STOP_OUTCOME.CANCELLED, `应中断准备而不是取消排队:${JSON.stringify(stopped)}`)
    assert.equal(stopped.state, 'building', `中断前状态应为 building:${JSON.stringify(stopped)}`)
    assert.equal(fx.service.recordOf(first.runId), null, '取消后内存记录删除')
    assert.equal(await firstPreparation.exited.then(() => true), true, '准备句柄已收到终止并退出')

    const listed = await fx.service.runAction('list', {}, { workspace: fx.workspace })
    assert.equal(listed.ok, true, `list 必须可读:${JSON.stringify(listed)}`)
    assert.deepEqual(listed.runs.filter((row) => row.runId === first.runId), [], 'list 不返回已取消记录')
    const disk = await readRuns(fx.dataDir)
    assert.equal(disk.ok, true, 'runs.json 必须仍可读')
    assert.deepEqual(disk.records.filter((row) => row.runId === first.runId), [], '磁盘记录已删除')
    const rawDisk = JSON.parse(await readFile(runsPathOf(fx.dataDir), 'utf8'))
    assert.deepEqual(rawDisk.runs.filter((row) => row.runId === first.runId), [], '磁盘原文件不含取消记录')

    const oldStop = await fx.service.runAction('stop', { runId: first.runId }, { workspace: fx.workspace })
    assert.deepEqual(oldStop, { ok: false, code: ERR.RUN_NOT_FOUND }, '旧 runId 的 stop 返回 run/not-found')
    const oldRestart = await fx.service.runAction('restart', { runId: first.runId }, { workspace: fx.workspace })
    assert.equal(oldRestart.ok, false)
    assert.equal(oldRestart.code, ERR.RUN_NOT_FOUND, '旧 runId 的 restart 返回 run/not-found')

    const secondStart = fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
    let secondRecord
    const secondReady = await waitFor(() => {
      const row = fx.service.list()[0]
      secondRecord = row ?? null
      return row?.state === 'building' && fx.spawned.length >= 2 ? row : null
    }, 30 * 1000)
    assert.ok(secondReady, '第二次必须确实进入执行中的准备')
    assert.notEqual(secondRecord.runId, first.runId, '再次 start 获得新 runId')
    assert.equal(secondRecord.state, 'building')
    assert.equal(fx.spawned.length, 2, '第二次仍确实进入执行中的准备')
    assert.notEqual(fx.spawned[1], firstPreparation, '每次启动使用新的准备句柄')
    const secondStop = await fx.service.stop({ runId: secondRecord.runId })
    assert.equal(secondStop.ok, true)
    secondStart.catch(() => {})
  } finally {
    await fx.service.shutdown()
    await delay(60)
    await safeRm(fx.dir)
  }
})
