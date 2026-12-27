// ACC-LIFE-40: live 的「放弃确认」及其后徽章为红色「已停止」且可再次运行;
// 放弃后旧进程输出不再进入日志文件。
// 条款来源 .work/run-dashboard-product-requirements.md 第 5/6 节;
// 本条只用真实临时工作区与受控子进程,不碰生产 ~/.dsh 与 3080 实例。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { badgeClassOfRun } from '../src/client-list/format.js'

const CONFIG_ID = 'c-life40'
const GRACEFUL_MS = 120
const FORCE_MS = 300

const waitFor = async (fn, timeoutMs = 8000, stepMs = 20) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

// 受控子进程:退出由 release() 放行,stdout 由测试喂入
const makeStuckProcess = () => {
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    done: exit.promise,
    terminate() {},
    waitForExit: async () => true,
  }
  return {
    child,
    release: () => exit.resolve({ exitCode: 0, signal: null }),
  }
}

async function makeFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life40-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vs = join(workspace, '.vscode')
  await mkdir(vs, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(vs, 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [{ label: 'life40', type: 'process', command: 'never-run', args: [] }] }), 'utf8')
  await writeFile(join(vs, 'dsh-tasks.json'), JSON.stringify({
    version: 1,
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null,
    groups: [],
    retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life40', task: { taskLabel: 'life40', command: 'never-run', args: [] }, order: 0 }],
  }), 'utf8')
  const stuck = makeStuckProcess()
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: () => stuck.child,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    settingsStore,
    workspaceStore,
    timings: () => ({ gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS }),
  })
  await service.init()
  t.after(async () => {
    stuck.release()
    await service.shutdown().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { dir, workspace, service, stuck }
}

test('ACC-LIFE-40 放弃确认后徽章为红色已停止且可再次运行', async (t) => {
  const fx = await makeFixture(t)
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')

  // 力量停止发不出去:落 stop-unconfirmed-live
  fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
  const stopped = await fx.service.stop({ runId })
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal(stopped.outcome, 'stopUnconfirmedLive', JSON.stringify(stopped))
  assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')

  const abandoned = await fx.service.abandon(runId)
  assert.equal(abandoned.ok, true, JSON.stringify(abandoned))
  assert.equal(abandoned.state, 'failed-exit', JSON.stringify(abandoned))
  assert.equal(abandoned.failureMark, 'failed-exit', JSON.stringify(abandoned))
  const row = fx.service.list().find((item) => item.runId === runId)
  assert.equal(row.badge, '已停止')
  assert.equal(row.failureMark, 'failed-exit')
  assert.equal(badgeClassOfRun(row.state), 'rd-badge--stopped', '异常退出的已停止徽章保持红色')

  // 可再次运行:同一条记录复用
  fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
  const again = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.ok(await waitFor(() => fx.service.recordOf(again.runId)?.state === 'running'), '第二轮进入 running')
})

test('ACC-LIFE-40 放弃后旧进程输出不再进入日志文件', async (t) => {
  const fx = await makeFixture(t)
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  const record = await waitFor(() => fx.service.recordOf(runId)?.state === 'running' ? fx.service.recordOf(runId) : null)
  assert.ok(record !== null, '进入 running')
  const logFile = fx.service.logPathOf(record)
  await writeFile(logFile, 'before-40\n', 'utf8')

  fx.service.processes.stopGracefully = async () => ({ ok: false, reason: 'signal-failed' })
  await fx.service.stop({ runId })
  const abandoned = await fx.service.abandon(runId)
  assert.equal(abandoned.ok, true, JSON.stringify(abandoned))

  const before = await fx.service.readLog({ runId })
  const writtenBefore = fx.service.windowOf(fx.service.recordOf(runId)).writtenPos
  await writeFile(logFile, 'old-after-abandon\n', { flag: 'a' })
  const after = await fx.service.readLog({ runId })
  assert.equal(after.ok, true, JSON.stringify(after))
  assert.equal(after.totalBytes, before.totalBytes, '放弃后旧进程追加不进日志读取')
  assert.equal(after.lines.some((line) => line.text.includes('old-after-abandon')), false, '旧输出不进入 lines')
  assert.equal(fx.service.windowOf(fx.service.recordOf(runId)).writtenPos, writtenBefore, '旧进程追加不推进 DSH 写入位置')
})
