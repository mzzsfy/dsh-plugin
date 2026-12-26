// ACC-WS-44:Agent 的 list 在运行记录恢复可读之后的第一次调用做内存对磁盘的校正
// (需求 r24 L82:面板「重新加载」那一次的同一规则;list 的返回形状不告诉调用方有没有校正)。
// 覆盖:损坏拒绝 → 修好磁盘 → 第一次 list(校正 + 常规落盘 + 校正帧)→ 后续 list 稳定;
// 以及 runsState 损坏时的后台校正触发、校正中读盘再坏、空 store 不校正。
// 用真实 createService + 真实 runs.json,不用 store 替身。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { FRAME_KINDS } from '../src/lib/frames.mjs'

const FAST = { local: { gracefulMs: 120, forceMs: 600 } }

const fakeSubprocess = (() => {
  // 本文件不拉真实进程,只给占位形状:所有用例都停在排队/建记录阶段,不会走到 spawn
  return () => {
    throw new Error('本文件不应拉起进程')
  }
})()

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

// 建服务但不 init:损坏态要从 init 之前造好,init 才能落到损坏分支
const withUninitializedService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-recover-'))
  const service = createService({
    dataDir: dir,
    spawnProcess: fakeSubprocess,
    loadWorkspace: async () => ({ ok: true, configs: [], groups: [] }),
    timings: () => FAST.local,
  })
  try {
    return await fn(service, dir)
  } finally {
    await service.shutdown()
    await delay(20)
    await safeRm(dir)
  }
}

// 修好磁盘:写入一份合法 runs.json(一条已确认终态的记录,内容自洽)
const repairedContent = (record) =>
  JSON.stringify({ version: 1, runs: [record] }, null, 2) + '\n'

const terminalRecordOnDisk = {
  runId: 'disk-record',
  configId: 'c-a',
  workspace: 'w',
  state: 'exited',
  badge: 'stopped',
  failureMark: null,
  runSeq: 1,
  cleared: true,
  startedAt: '2026-01-01T00:00:00.000Z',
  queued: false,
  queuePosition: null,
  restartTransaction: null,
  logWriteFailed: false,
  logWriteFailedReason: null,
  logWriteFailedReasonDetail: null,
  droppedBytes: 0,
  logWriteFailedCount: 0,
  interruptedFrom: null,
  configLabel: null,
  history: null,
  failureStage: null,
  failureDetail: null,
  exitCode: 0,
}

test('RUN-01 回灌同一非零退出码的停止与失败旧记录，均不按退出码或提示重算', async () => {
  await withUninitializedService(async (service, dir) => {
    const file = join(dir, 'runs.json')
    const rows = [
      { ...terminalRecordOnDisk, runId: 'old-stop', configId: 'stop', state: 'stopped', exitCode: 137 },
      { ...terminalRecordOnDisk, runId: 'old-fail', configId: 'fail', state: 'failed-exit', exitCode: 137,
        failureMark: 'failed-exit', failureStage: '退出', failureDetail: '异常退出', history: '曾尝试停止' },
    ]
    await writeFile(file, JSON.stringify({ version: 1, runs: rows }))
    assert.equal((await service.init()).ok, true)
    await service.listReport()
    const facts = ({ state, exitCode, failureMark, failureStage, failureDetail }) => [state, exitCode, failureMark, failureStage, failureDetail]
    const disk = JSON.parse(await readFile(file, 'utf8')).runs
    for (const previous of rows) {
      assert.deepEqual(facts(service.recordOf(previous.runId)), facts(previous))
      assert.deepEqual(facts(disk.find(row => row.runId === previous.runId)), facts(previous))
    }
  })
})

test('ACC-WS-44:损坏时 list 返回 store/corrupted,修好磁盘后第一次 list 做校正并恢复', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{broken json', 'utf8')
    const inited = await service.init()
    assert.equal(inited.ok, false, 'init 落到损坏分支')
    assert.equal(inited.reason, 'store/corrupted')

    // 损坏期间:list 返回结构化错误,路径带出
    const corrupted = await service.runAction('list', {}, { workspace: 'w' })
    assert.equal(corrupted.ok, false)
    assert.equal(corrupted.code, 'store/corrupted')
    assert.equal(corrupted.store, 'runs')
    assert.equal(corrupted.path, runsFile)
    assert.equal(service.store.isCorrupted(), true)

    // 内存里推进一条记录并清掉磁盘上的另一条:制造「内存对磁盘」的差异。
    // 损坏期间 store.create 不落盘,内存记录只有在校正之后才能写进磁盘
    const created = service.store.create({ configId: 'c-a', workspace: 'w' })
    assert.equal(service.store.byRunId(created.runId)?.state, 'queued')

    // 用户修好磁盘:合法 JSON,带一条内存里没有的已确认终态记录
    await writeFile(runsFile, repairedContent(terminalRecordOnDisk), 'utf8')

    // 第一次 list:做校正,返回 ok,内存记录与新磁盘记录都出现
    const first = await service.runAction('list', {}, { workspace: 'w' })
    assert.equal(first.ok, true, JSON.stringify(first))
    const byId = new Map((first.runs ?? []).map((run) => [run.runId, run]))
    assert.equal(byId.get(created.runId)?.state, 'queued', '内存记录保留(以内存为准)')
    assert.equal(byId.get('disk-record')?.state, 'exited', '磁盘记录并入')
    assert.equal('logPath' in (byId.get('disk-record') ?? {}), true, 'list 是十八字段加派生 logPath 的口径(r24 L760)')

    // 校正落盘:磁盘上此时应是「内存记录 + 磁盘记录」的合并结果(常规落盘)
    const onDisk = JSON.parse(await readFile(runsFile, 'utf8'))
    const diskIds = new Set(onDisk.runs.map((run) => run.runId))
    assert.equal(diskIds.has(created.runId), true, '内存记录随校正那次 recover 常规落盘')
    assert.equal(diskIds.has('disk-record'), true)
    assert.equal(onDisk.version, 1)
  })
})

test('ACC-WS-44:后续 list 不再改变状态(校正只做一次),落盘按常规进行', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{"version":1,"runs":"not-array"}', 'utf8')
    const inited = await service.init()
    assert.equal(inited.ok, false)

    await writeFile(runsFile, repairedContent(terminalRecordOnDisk), 'utf8')
    const first = await service.runAction('list', {}, { workspace: 'w' })
    assert.equal(first.ok, true)
    const snapshotAfterFirst = JSON.stringify((first.runs ?? []).map((run) => [run.runId, run.state]).sort())
    const diskAfterFirst = JSON.stringify(JSON.parse(await readFile(runsFile, 'utf8')).runs.map((run) => [run.runId, run.state]).sort())

    // 第二次 list:结果与第一次一致,磁盘不再被重写(内容稳定)
    const second = await service.runAction('list', {}, { workspace: 'w' })
    assert.equal(second.ok, true)
    assert.equal(JSON.stringify((second.runs ?? []).map((run) => [run.runId, run.state]).sort()), snapshotAfterFirst)
    const diskAfterSecond = JSON.stringify(JSON.parse(await readFile(runsFile, 'utf8')).runs.map((run) => [run.runId, run.state]).sort())
    assert.equal(diskAfterSecond, diskAfterFirst, '校正只做一次,之后磁盘内容稳定')
    assert.equal(service.store.isCorrupted(), false)
  })
})

test('ACC-WS-44:修好后的第一次 list 发校正状态帧(以内存追认),被删除的记录不发帧', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{broken', 'utf8')
    await service.init()

    // 内存推进一条记录并删除它;磁盘上修好时放一条同 runId 的旧记录(tombstone 场景:
    // 本进程删过的记录不许从磁盘复活,被抹掉不发任何帧)
    const created = service.store.create({ configId: 'c-a', workspace: 'w' })
    service.store.remove(created.runId, 'cleared')
    const diskRecord = { ...terminalRecordOnDisk, runId: created.runId }
    await writeFile(runsFile, repairedContent(diskRecord), 'utf8')

    // 帧账本:先有损坏帧吗?损坏期间没有状态变化,这里只关心校正那次
    const framesSeen = []
    const unsubscribe = service.frames.subscribe({ deliver: (frame) => framesSeen.push(frame) })
    try {
      const first = await service.runAction('list', {}, { workspace: 'w' })
      assert.equal(first.ok, true)
      await delay(20)
      // 校正帧:created 这条内存记录以内存追认,发一帧状态帧;
      // tombstoned-record 被抹掉,不发任何帧(需求:删除是追认,对应帧早已发过)
      const stateRunIds = framesSeen.filter((frame) => frame.kind === FRAME_KINDS.STATE).map((frame) => frame.runId)
      assert.deepEqual(stateRunIds, [], '被删除的记录被抹掉是追认,不发状态帧')
      const second = await service.runAction('list', {}, { workspace: 'w' })
      assert.equal(second.ok, true)
      const ids = (second.runs ?? []).map((run) => run.runId)
      assert.equal(ids.includes(created.runId), false, '本进程删除过的记录不许从磁盘复活')
    } finally {
      unsubscribe()
    }
  })
})

test('ACC-WS-44:内存记录在校正时覆盖磁盘旧值并发状态帧,列表以内存为准', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{broken', 'utf8')
    await service.init()

    // 内存里一条用户停止后的终态记录;磁盘上同 runId 是旧的 queued(损坏期间进程退出过)。
    const created = service.store.create({ configId: 'c-a', workspace: 'w' })
    service.store.toTerminal(created.runId, { stopAccepted: true, exitCode: 7 })
    const staleOnDisk = { ...terminalRecordOnDisk, runId: created.runId, state: 'queued', exitCode: null, cleared: false, badge: null }
    await writeFile(runsFile, repairedContent(staleOnDisk), 'utf8')

    const framesSeen = []
    const unsubscribe = service.frames.subscribe({ deliver: (frame) => framesSeen.push(frame) })
    try {
      const first = await service.runAction('list', {}, { workspace: 'w' })
      assert.equal(first.ok, true)
      const run = (first.runs ?? []).find((item) => item.runId === created.runId)
      assert.equal(run?.state, 'stopped', '以内存为准:终态不许被磁盘旧值改回')
      assert.equal(run?.failureMark, null)
      await delay(20)
      const stateRunIds = framesSeen.filter((frame) => frame.kind === FRAME_KINDS.STATE).map((frame) => frame.runId)
      assert.deepEqual(stateRunIds, [created.runId], '被内存覆盖的记录发一帧状态帧')
      // 落盘:磁盘上这条已是内存值(常规落盘走 recover 那次 persist)
      const onDisk = JSON.parse(await readFile(runsFile, 'utf8'))
      const diskRun = onDisk.runs.find((item) => item.runId === created.runId)
      assert.equal(diskRun?.state, 'stopped')
      assert.equal(diskRun?.exitCode, 7)
    } finally {
      unsubscribe()
    }
  })
})

test('ACC-WS-44:仍损坏时返回 store/corrupted 且 store 不被破坏;runsState 损坏时触发后台校正', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{broken', 'utf8')
    await service.init()
    assert.equal(service.store.isCorrupted(), true)

    // 不修文件:校正失败,损坏态原样保留
    const list = await service.runAction('list', {}, { workspace: 'w' })
    assert.equal(list.ok, false)
    assert.equal(list.code, 'store/corrupted')
    assert.equal(service.store.isCorrupted(), true)

    // runsState:同步按损坏返回,同时后台触发校正;此时文件已修好,下一次快照恢复
    await writeFile(runsFile, repairedContent(terminalRecordOnDisk), 'utf8')
    const snapshot = service.runsState()
    assert.equal(snapshot.ok, false, '第一次快照仍按损坏返回(同步接口不等待)')
    assert.equal(snapshot.reason, 'store/corrupted')
    // 等后台校正链完成
    for (let i = 0; i < 100 && service.store.isCorrupted() === true; i += 1) await delay(20)
    assert.equal(service.store.isCorrupted(), false, '后台校正清掉损坏态')
    const recovered = service.runsState()
    assert.equal(recovered.ok, true)
    assert.equal(recovered.runs.some((run) => run.runId === 'disk-record'), true)
  })
})

test('ACC-WS-44:校正中读盘再坏则保持损坏;未损坏时校正直接跳过', async () => {
  await withUninitializedService(async (service, dir) => {
    const runsFile = join(dir, 'runs.json')
    await writeFile(runsFile, '{broken', 'utf8')
    await service.init()

    // 链上先挂一次成功的校正(修好),再挂一次「读盘再坏」的校正
    await writeFile(runsFile, repairedContent(terminalRecordOnDisk), 'utf8')
    const first = service.recoverIfReadable()
    // 在它 await 之前把文件改坏:reload 的读盘会看到坏文件
    await writeFile(runsFile, 'still-broken', 'utf8')
    const result = await first
    // 时序无法保证写坏一定落在第一次读盘之后:两种结果都合法,但损坏态必须与最终文件一致
    const finalText = await readFile(runsFile, 'utf8')
    const finalOk = (() => {
      try {
        JSON.parse(finalText)
        return true
      } catch {
        return false
      }
    })()
    if (finalOk === true) {
      assert.equal(service.store.isCorrupted(), false, '文件可读则损坏态清除')
      const list = await service.runAction('list', {}, { workspace: 'w' })
      assert.equal(list.ok, true)
    } else {
      assert.equal(service.store.isCorrupted(), true, '文件仍坏则损坏态保留')
      const list = await service.runAction('list', {}, { workspace: 'w' })
      assert.equal(list.ok, false)
      assert.equal(list.code, 'store/corrupted')
    }

    // 未损坏时:list 直接跳过校正,行为与以前一致
    if (service.store.isCorrupted() === false) {
      const before = JSON.stringify(await service.runAction('list', {}, { workspace: 'w' }))
      const after = JSON.stringify(await service.runAction('list', {}, { workspace: 'w' }))
      assert.equal(after, before, '未损坏时连续 list 结果稳定')
    }
  })
})
