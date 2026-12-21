// ACC-LIFE-53: 清空点按「先核对配置与目标、再截断日志文件、最后落盘 cleared 与 runSeq」的固定顺序执行；
// 截断已完成而落盘运行记录失败时事务失败且记录落 failed-beforeRun 而文件已空。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const CONFIG_ID = 'c-life53'

const waitState = async (service, runId, states, timeoutMs = 5000) => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const record = service.recordOf(runId)
    if (record === null) return null
    if (states.includes(record.state)) return record
    await delay(10)
  }
  return null
}

async function makeFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life53-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const configs = [
    { configId: CONFIG_ID, label: 'life53', command: process.execPath, args: ['-e', 'setTimeout(()=>{},200)'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false },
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
    timings: () => ({ local: { gracefulMs: 50, forceMs: 200 } }),
    spawnProcess: () => child,
  })
  await service.init()
  t.after(async () => {
    exit.resolve({ exitCode: 0, signal: null })
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { service, workspace, dataDir }
}

test('ACC-LIFE-53 清空点按「先核对配置与目标、再截断日志文件、最后落盘 cleared 与 runSeq」的固定顺序', async (t) => {
  const fx = await makeFixture(t)
  // 启动一次 → 首次通过清空点(cleared 置真,runSeq 1);停止后清空点落盘已发生
  const first = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.cleared, false, '受理那一刻 cleared 为假')
  assert.equal(first.runSeq, 1)
  const running = await waitState(fx.service, first.runId, ['running'])
  assert.equal(running?.cleared, true, '通过清空点后 cleared 置真')
  // 通过清空点时 runSeq 不加一(首次仍为 1);之后再来一轮(再次运行复用)时 runSeq 加一
  assert.equal(running.runSeq, 1, '首次运行 runSeq 为 1')
  // 日志文件被创建(截断/建空文件在清空点这一步发生)
  const logFile = fx.service.logPathOf(fx.service.recordOf(first.runId))
  const content = await readFile(logFile, 'utf8').catch(() => null)
  assert.notEqual(content, null, '清空点已建日志文件')
  // 停止记录
  await fx.service.shutdown().catch(() => {})
})

test('ACC-LIFE-53 截断已完成而落盘运行记录失败时事务失败且记录落 failed-beforeRun 而文件已空', async (t) => {
  const fx = await makeFixture(t)
  // 注入:清空点落盘失败一次。首次清空点 applyClearPoint(runId, true) 把 cleared 暂置假,
  // 落盘这一下 gateWrite(firstClearId=runId) 带上首次清空标记——注入这次写失败。
  const realPersist = fx.service.store.persist.bind(fx.service.store)
  let injected = false
  fx.service.store.persist = async (firstClearId) => {
    if (injected === false && typeof firstClearId === 'string') {
      injected = true
      return { ok: false, reason: 'write-failed', detail: 'injected' }
    }
    return realPersist(firstClearId)
  }
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, `受理成功:${JSON.stringify(started)}`)
  // 推进队列:等事务失败落 failed-beforeRun
  let record = null
  for (let i = 0; i < 300; i += 1) {
    record = fx.service.list().find((row) => row.configId === CONFIG_ID) ?? null
    if (record?.state === 'failed-beforeRun') break
    await delay(10)
  }
  assert.notEqual(record, null)
  const full = fx.service.recordOf(record.runId)
  assert.notEqual(full, null, '记录保留(不按落盘闸门失败那一路删记录)')
  assert.equal(full.state, 'failed-beforeRun', `实测 ${full.state}`)
  assert.equal(full.failureStage, '清空点')
  assert.equal(full.cleared, false, '首次清空点落盘失败 cleared 以磁盘旧值为准(仍为假)')
  assert.equal(full.runSeq, 1, 'runSeq 不加一(以磁盘旧值为准)')
  assert.match(String(full.failureDetail ?? ''), /log-cleared-but-persist-failed/)
  // 日志文件已截断为空
  const logFile = fx.service.logPathOf(record)
  const bytes = await readFile(logFile).catch(() => null)
  assert.notEqual(bytes, null, '日志文件存在')
  assert.equal(bytes.length, 0, '日志文件被截断为空')
})
