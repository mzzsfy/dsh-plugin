// ACC-LIFE-49: 落 live 后进行中的强制停止继续执行但只经探测体现；
// 主命令拉起失败落 failed-spawn 且 cleared 为真。
//
// 第一句的实测：先让强制停止上界到期落 live；此时在途的强制停止仍持有进程句柄，
// 之后进程退出（本地退出事实）并不自动把记录推进到终态——记录仍 live，直到下一次
// 会触发探测的调用（list）才落 stopped。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { STOP_OUTCOME, createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const CONFIG_ID = 'c-life49'
const GRACEFUL_MS = 30
const FORCE_MS = 120

const waitFor = async (fn, timeoutMs = 5000, stepMs = 10) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await delay(stepMs)
  }
  return null
}

async function withFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life49-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life49', type: 'process', command: 'never-run', args: [] }],
  }), 'utf8')
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life49', task: { taskLabel: 'life49', command: 'never-run', args: [] }, order: 0 }],
  }), 'utf8')
  const exit = Promise.withResolvers()
  const child = {
    stdin: undefined, stdout: undefined, stderr: undefined,
    done: exit.promise,
    terminate() {},
    waitForExit: async () => exit.promise.then(() => true),
  }
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { service, workspace, exit }
}

test('ACC-LIFE-49 落 live 后强制停止继续执行但只经探测体现;failed-spawn 的 cleared 为真', async (t) => {
  const fx = await withFixture(t)
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const runId = started.runId
  assert.ok(await waitFor(() => fx.service.recordOf(runId)?.state === 'running'), '进入 running')

  // 强制停止上界先到期:落 live
  const first = await fx.service.stop({ runId, force: true })
  assert.equal(first.outcome, STOP_OUTCOME.STOP_UNCONFIRMED_LIVE, JSON.stringify(first))
  assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live')
  assert.equal(fx.service.recordOf(runId).failureMark ?? null, null)

  // 落 live 后在途的强制停止继续执行:进程退出不自动推进终态,记录仍 live
  fx.exit.resolve({ exitCode: 9, signal: null })
  await delay(120)
  assert.equal(fx.service.recordOf(runId).state, 'stop-unconfirmed-live', '退出事实不由后台自动推进终态')

  // 只有下一次会触发探测的调用(list)才推进到已确认终态
  await fx.service.listReport()
  assert.equal(fx.service.recordOf(runId).state, 'failed-exit', 'list 的探测把非零退出的 live 推进到 failed-exit')
  assert.equal(fx.service.recordOf(runId).failureMark, 'failed-exit')
})

test('ACC-LIFE-49 主命令拉起失败落 failed-spawn 且 cleared 为真', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life49-spawn-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [{ label: 'life49', type: 'process', command: 'life49-main', args: [] }] }), 'utf8')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life49', task: { taskLabel: 'life49', command: 'life49-main', args: [] }, order: 0 }],
  }), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    timings: () => ({ local: { gracefulMs: GRACEFUL_MS, forceMs: FORCE_MS } }),
    spawnProcess: () => { throw new Error('主命令拉起失败') },
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const started = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const state = await waitFor(() => service.recordOf(started.runId)?.state === 'failed-spawn' ? true : null)
  assert.ok(state, '落 failed-spawn')
  const record = service.recordOf(started.runId)
  assert.equal(record.failureMark, 'failed-spawn')
  assert.equal(record.cleared, true, 'failed-spawn 的 cleared 为真')
  assert.equal(record.failureStage, '拉起')
})
