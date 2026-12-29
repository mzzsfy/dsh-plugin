// life70:清空点「清空日志文件」失败的落点核对。
//
// Given 一条记录走到清空点、截断日志文件的动作注定失败(日志路径被预建成同名目录,夹具对齐
//      settings-running-target.test.mjs 的全链路做法),
// When 推进队列执行这次启动事务,
// Then 「清空实现失败」与「清空点检查失败」同落 failed-beforeRun:
//   - state/failureMark 都是 failed-beforeRun,失败阶段是「清空点」,原因档位可区分;
//   - cleared 不置真:未开始记录保持 false,重试也不置真;曾运行的记录保持上一代置真;
//   - 原 runSeq 不变:未开始记录的初始 1 真保持 1,重试不换代,曾运行的记录不换代;
//   - distinct 日志文件保持目录身份:失败路径上没有先删后建,目录与标记文件原样,
//     日志路径没有被换成的日志文件覆盖;
//   - 记录保留(不按落盘闸门失败那一路删记录),盘面与内存一致。
//
// 全链路走 createService:真实准入、真实队列推进、真实截断(mkdir 后 open)在隔离临时目录失败。
// 不起真实容器、不碰网络、不指向任何生产路径。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService } from '../src/lib/service.mjs'
import { readRuns } from '../src/lib/runs-store.mjs'

// 等待节奏:探测循环的步长与上限,给足余量,别把并发下的慢当成失败
const TICK_MS = 20
const TICK_LIMIT = 250

const CONFIG_ID = 'life70'
// 目录身份的标记文件:失败点之后它必须还在,证明没人把目录换成日志文件
const MARKER_NAME = 'life70-marker.txt'

const configurationOf = (workspace) => ({
  configId: CONFIG_ID,
  label: '截断失败夹具',
  command: process.execPath,
  args: ['-e', 'console.log("life70-line")'],
  options: { cwd: workspace, env: {} },
  order: 0,
  group: null,
  hidden: false,
})

const waitTerminal = async (service, runId) => {
  for (let i = 0; i < TICK_LIMIT; i += 1) {
    const state = service.recordOf(runId)?.state
    if (['exited', 'stopped', 'failed-beforeRun', 'failed-spawn', 'failed-exit'].includes(state) === true) return state
    await delay(TICK_MS)
  }
  return null
}

// 日志路径预建成同名目录:清空时必须拒绝，且失败前文件一个字节不动
const prefillDirectoryAt = async (logFile) => {
  await rm(logFile, { force: true, recursive: true })
  await mkdir(logFile, { recursive: true })
  const marker = join(logFile, MARKER_NAME)
  await writeFile(marker, 'identity')
  return marker
}

// distinct 日志文件保持目录身份:失败落定后路径仍是目录、标记仍在
const assertDirectoryIdentity = async (logFile, marker) => {
  const info = await stat(logFile)
  assert.equal(info.isDirectory(), true, 'distinct 日志文件保持目录身份')
  assert.equal(await stat(marker).then(() => true, () => false), true, '目录身份没有被失败路径重建覆盖')
}

// 两条失败路径的共同落点:failed-beforeRun、失败阶段「清空点」,原因档位由调用方区分
const assertClearPointFailure = async (service, runId, detailPattern) => {
  assert.equal(await waitTerminal(service, runId), 'failed-beforeRun', '清空实现失败与检查失败同落 failed-beforeRun')
  const record = service.recordOf(runId)
  assert.equal(record.failureMark, 'failed-beforeRun', '失败标记与状态同形')
  assert.equal(record.failureStage, '清空点', '失败阶段停在清空点')
  assert.ok(detailPattern.test(record.failureDetail), '失败原因档位不符')
  return record
}

const diskRecordOf = async (dataDir, runId) => {
  const disk = await readRuns(dataDir)
  assert.equal(disk.ok, true, JSON.stringify(disk.reason ?? null))
  return disk.records.find((record) => record.runId === runId) ?? null
}

const withFixture = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life70-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  // 工作区目录必须真实存在:它是实例的 cwd,spawn 对不存在的 cwd 直接 ENOENT
  await mkdir(workspace, { recursive: true })
  const ledger = { configs: [configurationOf(workspace)], beforeRead: null }
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: async () => {
      await ledger.beforeRead?.()
      return { ok: true, configs: ledger.configs, groups: [] }
    },
  })
  try {
    await service.init()
    return await fn({
      service,
      dir,
      workspace,
      dataDir,
      ledger,
      logFileOf: () => service.logPathOf({ configId: CONFIG_ID, workspace }),
    })
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

test('life70 未开始记录:清空点截断失败落 failed-beforeRun,cleared 不置真,runSeq 真保持 1', async () => {
  await withFixture(async ({ service, dataDir, workspace, logFileOf }) => {
    const logFile = logFileOf()
    const marker = await prefillDirectoryAt(logFile)
    const started = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    // 受理那一刻的现值:未开始记录 runSeq 1、cleared 为假
    assert.equal(started.runSeq, 1, '受理那一刻 runSeq 就是 1')
    assert.equal(started.cleared, false, '受理那一刻 cleared 为假')
    const record = await assertClearPointFailure(service, started.runId, /^log-truncate-failed: /)
    assert.equal(record.cleared, false, '截断失败 cleared 不置真')
    assert.equal(record.runSeq, 1, '未开始记录 runSeq 初始 1 真保持 1')
    // 记录保留:截断失败不按落盘闸门失败那一路删记录
    assert.notEqual(service.recordOf(started.runId), null, '失败记录保留')
    // distinct 日志文件保持目录身份:失败点之后没有任何路径把它换成日志文件
    await assertDirectoryIdentity(logFile, marker)
    assert.deepEqual(await readdir(logFile), [MARKER_NAME], '日志路径里没有生成日志文件')
    // 盘面与内存一致
    const onDisk = await diskRecordOf(dataDir, started.runId)
    assert.equal(onDisk.state, 'failed-beforeRun')
    assert.equal(onDisk.cleared, false)
    assert.equal(onDisk.runSeq, 1)
  })
})

test('未开始的任务遇到硬链接日志，不能截断或改写别的文件', async () => {
  await withFixture(async ({ service, workspace, logFileOf }) => {
    const original = join(workspace, 'keep.txt')
    await writeFile(original, '保留原文')
    await mkdir(dirname(logFileOf()), { recursive: true })
    await link(original, logFileOf())
    const { runId } = await service.start({ configId: CONFIG_ID, workspace })
    await waitTerminal(service, runId)
    assert.equal(await readFile(original, 'utf8'), '保留原文')
    await assertClearPointFailure(service, runId, /^log-truncate-failed: /)
  })
})

test('life70 未开始记录重试:同一记录仍落同一终态,runSeq 不换代', async () => {
  await withFixture(async ({ service, workspace, logFileOf }) => {
    const logFile = logFileOf()
    const marker = await prefillDirectoryAt(logFile)
    const first = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(first.ok, true, JSON.stringify(first))
    await assertClearPointFailure(service, first.runId, /^log-truncate-failed: /)
    // failed-beforeRun 是已确认终态:同一记录被受理复用,cleared 为假让 runSeq 不加一
    const again = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.notEqual(again.runId, first.runId)
    assert.equal(again.runSeq, 1, '复用受理时 runSeq 仍是 1')
    assert.equal(again.cleared, false, '复用受理时 cleared 仍为假')
    const record = await assertClearPointFailure(service, again.runId, /^log-truncate-failed: /)
    assert.equal(record.runSeq, 1, '重试不换代:runSeq 初始 1 真保持 1')
    assert.equal(record.cleared, false, '重试不置真 cleared')
    await assertDirectoryIdentity(logFile, marker)
  })
})

test('life70 曾运行的记录:清空点截断失败,原 runSeq 与 cleared 保持,目录身份不破', async () => {
  await withFixture(async ({ service, workspace, logFileOf }) => {
    const logFile = logFileOf()
    const first = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(await waitTerminal(service, first.runId), 'exited', '第一代正常跑到退出')
    const prior = service.recordOf(first.runId)
    assert.equal(prior.runSeq, 1)
    assert.equal(prior.cleared, true)
    // 第一代跑完后把日志路径换成目录:夹具替换上一代字节,失败点保护的是这一代清空动作
    const marker = await prefillDirectoryAt(logFile)
    const again = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(again.ok, true, JSON.stringify(again))
    const record = await assertClearPointFailure(service, again.runId, /^log-truncate-failed: /)
    assert.equal(record.runSeq, prior.runSeq, '截断失败不换代:原 runSeq 不变')
    assert.equal(record.cleared, true, '上一代已置真的 cleared 不被截断失败改动')
    await assertDirectoryIdentity(logFile, marker)
  })
})

test('life70 同落 failed-beforeRun:检查失败与清空实现失败同落点、同阶段,只差原因档位', async () => {
  await withFixture(async ({ service, workspace, ledger, logFileOf }) => {
    // 第一代正常退出,拿到一条已确认终态的记录
    const first = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(await waitTerminal(service, first.runId), 'exited')
    const prior = service.recordOf(first.runId)
    // 清空点检查失败:轮到推进读账本时把配置抽走(受理后的 queued 时机,settings-running-target 同款钩子)
    ledger.beforeRead = async () => {
      if (service.store.byConfigId(CONFIG_ID, workspace)?.state !== 'queued') return
      ledger.beforeRead = null
      ledger.configs = []
    }
    const checkedStart = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(checkedStart.ok, true, JSON.stringify(checkedStart))
    const checked = await assertClearPointFailure(service, checkedStart.runId, /^config-missing$/)
    assert.equal(checked.runSeq, prior.runSeq, '检查失败不换代')
    // 恢复配置,日志路径预建目录:清空实现失败走同一个落点
    ledger.configs = [configurationOf(workspace)]
    const logFile = logFileOf()
    const marker = await prefillDirectoryAt(logFile)
    const again = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(again.ok, true, JSON.stringify(again))
    const truncated = await assertClearPointFailure(service, again.runId, /^log-truncate-failed: /)
    assert.equal(truncated.runSeq, checked.runSeq, '两条路径都不换代')
    await assertDirectoryIdentity(logFile, marker)
  })
})
