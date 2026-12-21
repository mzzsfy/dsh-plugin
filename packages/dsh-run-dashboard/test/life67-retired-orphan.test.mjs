// ACC-LIFE-67(第 10 节《生命周期》第 67 项):清理孤儿记录时把 configId 写进该工作区补充文件的 retiredIds。
// 矩阵行:.work/run-dashboard-acceptance/验收矩阵.md ACC-LIFE-67(此前无逐用例回执,本文件补行为证据)。
// r24 L123:清理一条孤儿记录时,把它的 configId 记进它所属工作区的待写退役集,由那个工作区下一次被读取或写入时
// 在写入锁内补进补充文件 retiredIds;run.clear 是全局动作,不进别的工作区的写入锁,也不碰任何配置文件。
// 工作区此刻不可访问时同样只记着,下一次所属工作区可访问的读写才补写;无关工作区的读写不提前把它落到该文件。
//
// 既有行为特征测试(实现已存在,矩阵缺口是无用例):首跑即绿属预期;
// 每条断言旁注释点名能杀死的生产代码变异(可证伪性与变异检查)。
// 夹具:mkdtemp 真临时盘 + createService(真实 settingsStore/workspaceStore/日志落盘,假宿主拉起),
// 与 test/integration.test.mjs 的 withService 同一套接线;不碰生产 profile 与 3080 实例。
//
// 孤儿口径:记录的 configId 已不在账本 configs 里。直接手改补充文件制造(ACC-AGENT-11 同一手法),
// 不经 config.delete——那会先把它写进 retiredIds,清理就变成无操作,测不到「清理前不在退役集」这个输入。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const WAIT_EXIT_MS = 6000
const TERMINAL_STATES = ['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit']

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

const waitForTerminal = async (service, runId) => {
  const deadline = Date.now() + WAIT_EXIT_MS
  while (Date.now() < deadline) {
    const record = service.recordOf(runId)
    if (record !== null && TERMINAL_STATES.includes(record.state)) return record
    await delay(20)
  }
  return service.recordOf(runId)
}

// 补充文件路径与读写:DSH 写出的是纯 JSON(两空格缩进 + 结尾换行),这里按同一格式手改
const supplementPathOf = (workspace) => join(workspace, '.vscode', 'dsh-tasks.json')
const readLedgerOf = async (workspace) => JSON.parse(await readFile(supplementPathOf(workspace), 'utf8'))
const writeLedgerOf = async (workspace, disk) =>
  writeFile(supplementPathOf(workspace), `${JSON.stringify(disk, null, 2)}\n`, 'utf8')

// 制造孤儿:从账本抹掉这条配置(保留其余顶层键与 retiredIds 原样),返回抹掉前的退役集
const dropConfigFromLedger = async (workspace, configId) => {
  const disk = await readLedgerOf(workspace)
  const before = Array.isArray(disk.retiredIds) ? [...disk.retiredIds] : []
  await writeLedgerOf(workspace, { ...disk, configs: disk.configs.filter((item) => item.configId !== configId) })
  return before
}

// 两个配置文件原样字节快照(补充文件此时应已在盘上)
const configFileBytesOf = async (workspace) => ({
  supplement: await readFile(supplementPathOf(workspace)),
  tasks: await readFile(join(workspace, '.vscode', 'tasks.json')),
})
const assertConfigFilesUnchanged = (after, before, message) => {
  assert.deepEqual(after.supplement, before.supplement, `${message}:dsh-tasks.json 字节不变`)
  assert.deepEqual(after.tasks, before.tasks, `${message}:tasks.json 字节不变`)
}

// 让所属工作区暂不可访问:.vscode 换成一个同名普通文件(读取按 storage-path-invalid,写入 mkdir 失败),还原目录
const parkDirectory = async (dir) => {
  const { rename: renamePath, writeFile: writeText } = await import('node:fs/promises')
  const parked = `${dir}.parked`
  await renamePath(dir, parked)
  await writeText(dir, 'temporarily inaccessible\n', 'utf8')
  return async () => {
    const { rm: removePath } = await import('node:fs/promises')
    await removePath(dir, { force: true })
    await renamePath(parked, dir)
  }
}

// 等这条记录落已确认终态,并制造孤儿(从账本抹掉配置定义)
const runOrphan = async (service, workspace, configId) => {
  const saved = await saveExitConfig(service, workspace, configId)
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const started = await service.runAction('start', { configId }, { workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  const record = await waitForTerminal(service, started.runId)
  assert.equal(record?.state, 'exited', `进程应自落已确认终态,实际 ${record?.state}`)
  const retiredBefore = await dropConfigFromLedger(workspace, configId)
  assert.equal(retiredBefore.includes(configId), false, '给定前置:清理前 configId 不在退役集')
  return started.runId
}

const withService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life67-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const otherWorkspace = join(dir, 'other')
  await mkdir(join(otherWorkspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  // 与生产装配同一套入口:真实设置存储 + 工作区 store(锁内读取),Agent 面走 store.scan
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: (spec) => createFakeSubprocess().spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
  })
  try {
    await service.init()
    return await fn({ service, workspace, otherWorkspace, dataDir, store })
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
}

// 一条跑完即退的配置:启动后自落已确认终态 exited,清理动作才受理
const saveExitConfig = (service, workspace, configId) =>
  service.runAction(
    'config.save',
    { configuration: { configId, label: configId, command: process.execPath, args: ['-e', 'process.exit(0)'] } },
    { workspace },
  )

test('ACC-LIFE-67 清理孤儿记录:run.clear 不碰配置文件,下一次所属工作区读写才在锁内补写 retiredIds', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const configId = 'orphan-67'
    const runId = await runOrphan(service, workspace, configId)
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const tasksBefore = await readFile(tasksPath, 'utf8')
    const logPath = logPathIn(dataDir, workspace, configId)
    await assert.doesNotReject(() => stat(logPath), '清理前日志文件应在盘上')
    const beforeClear = await configFileBytesOf(workspace)

    const cleared = await service.runAction('run.clear', { runId, confirm: true }, {})
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    // 变异:清理后不删记录/不发终结——记录还查得到会在这里红
    assert.equal(service.recordOf(runId), null, '清理后记录从列表消失')
    await assert.rejects(() => stat(logPath), '清理应同时删掉原始日志文件')
    // 变异:清理时同步写补充文件(旧实现)——两个配置文件任一字节变了都在这里红
    assertConfigFilesUnchanged(await configFileBytesOf(workspace), beforeClear, 'run.clear 不得读写配置文件')
    // run.clear 不碰 tasks.json(变异:清理路径误写任务文件会在这里红)
    assert.equal(await readFile(tasksPath, 'utf8'), tasksBefore, 'tasks.json 字节不变')

    // 下一次所属工作区被读取:待写退役集在锁内补进它自己的补充文件
    const readBack = await service.runAction('scan', {}, { workspace })
    assert.equal(readBack.ok, true, JSON.stringify(readBack))
    // 变异:只记待写不补写 / 补写跑进 tasks.json 之外的文件——重读磁盘不在 retiredIds 里会在这里红
    const disk = await readLedgerOf(workspace)
    assert.ok(
      Array.isArray(disk.retiredIds) && disk.retiredIds.includes(configId),
      `下次读取后 retiredIds 应含 ${configId},实际 ${JSON.stringify(disk.retiredIds)}`,
    )
    assert.equal(
      (disk.configs ?? []).some((item) => item.configId === configId),
      false,
      '孤儿仍不在账本里,清理不得把它建回来',
    )
    assert.equal(await readFile(tasksPath, 'utf8'), tasksBefore, 'tasks.json 字节不变')
  })
})

test('ACC-LIFE-67 待写退役集在其所属工作区下一次写入时落盘,已有退役 ID 原样在前', async () => {
  await withService(async ({ service, workspace }) => {
    const configId = 'orphan-67b'
    const preId = 'pre-67'
    const first = await saveExitConfig(service, workspace, configId)
    assert.equal(first.ok, true, JSON.stringify(first))

    // 先种一个无关退役 ID 进盘面(变异:追加时丢掉既有退役 ID / 乱序会在这里红)
    const diskWithPre = await readLedgerOf(workspace)
    await writeLedgerOf(workspace, { ...diskWithPre, retiredIds: [...(diskWithPre.retiredIds ?? []), preId] })

    const runId = await runOrphan(service, workspace, configId)
    const retired = await readLedgerOf(workspace)
    assert.deepEqual(retired.retiredIds, [preId], '给定前置:清理前退役集只含先前那个 ID')
    const beforeClear = await configFileBytesOf(workspace)

    const cleared = await service.runAction('run.clear', { runId, confirm: true }, {})
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    assertConfigFilesUnchanged(await configFileBytesOf(workspace), beforeClear, 'run.clear 不得读写配置文件')

    // 下一次写入该工作区(面板侧的锁内读取同路径):补写与立即写盘同锁,不交错
    const next = await service.openEditor({ workspace })
    assert.equal(next.ok, true, JSON.stringify(next))

    const disk = await readLedgerOf(workspace)
    // 顺序按首次写入排列、不重复、不丢失既有条目(retiredIdsOf + 追加一条的实现口径)
    assert.deepEqual(disk.retiredIds, [preId, configId], `实际 ${JSON.stringify(disk.retiredIds)}`)
  })
})

test('ACC-LIFE-67 反向对照:清理配置仍在的记录不得写退役集,清理后所属工作区读写也不得写', async () => {
  await withService(async ({ service, workspace }) => {
    const configId = 'keeper-67'
    const saved = await saveExitConfig(service, workspace, configId)
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const record = await waitForTerminal(service, started.runId)
    assert.equal(record?.state, 'exited', `进程应自落已确认终态,实际 ${record?.state}`)
    const beforeClear = await configFileBytesOf(workspace)

    const cleared = await service.runAction('run.clear', { runId: started.runId, confirm: true }, {})
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    assert.equal(service.recordOf(started.runId), null, '清理后记录从列表消失')
    assertConfigFilesUnchanged(await configFileBytesOf(workspace), beforeClear, 'run.clear 不得读写配置文件')

    // 变异:configOf 分支走反(把仍在的配置也当孤儿退役)会在这里红
    const readBack = await service.runAction('scan', {}, { workspace })
    assert.equal(readBack.ok, true, JSON.stringify(readBack))
    const disk = await readLedgerOf(workspace)
    assert.equal(
      (disk.retiredIds ?? []).includes(configId),
      false,
      `配置仍在时不得进退役集,实际 ${JSON.stringify(disk.retiredIds)}`,
    )
    assert.equal(
      (disk.configs ?? []).some((item) => item.configId === configId),
      true,
      '配置定义原样保留',
    )
  })
})

test('ACC-LIFE-67 工作区暂不可访问:run.clear 照常成功并只记着,恢复后下一次所属工作区读取补写,无关工作区读取不提前写', async () => {
  await withService(async ({ service, workspace, otherWorkspace, dataDir }) => {
    const configId = 'orphan-67c'
    const runId = await runOrphan(service, workspace, configId)
    const logPath = logPathIn(dataDir, workspace, configId)
    const beforeClear = await configFileBytesOf(workspace)
    // 让所属工作区暂不可访问(.vscode 被同名普通文件占住)
    const restore = await parkDirectory(join(workspace, '.vscode'))
    try {
      const cleared = await service.runAction('run.clear', { runId, confirm: true }, {})
      assert.equal(cleared.ok, true, `不可访问不得影响清理本身,实际 ${JSON.stringify(cleared)}`)
      assert.equal(service.recordOf(runId), null, '清理后记录从列表消失')
      await assert.rejects(() => stat(logPath), '清理应同时删掉原始日志文件')
    } finally {
      await restore()
    }
    // 不可访问期间那段补写不能改到任何字节,也不留下临时文件
    assertConfigFilesUnchanged(await configFileBytesOf(workspace), beforeClear, '不可访问期间不得改所属工作区配置文件')

    // 无关工作区读取:不得把别的工作区的待写退役集提前写进任何文件
    const otherSaved = await saveExitConfig(service, otherWorkspace, 'other-67')
    assert.equal(otherSaved.ok, true, JSON.stringify(otherSaved))
    // 无关工作区先被读一次,对账补全产生的写盘算完后留基准;之后的读取不得再改动任何字节
    const otherReadBefore = await service.runAction('scan', {}, { workspace: otherWorkspace })
    assert.equal(otherReadBefore.ok, true, JSON.stringify(otherReadBefore))
    const otherAfterSave = await configFileBytesOf(otherWorkspace)
    const otherRead = await service.runAction('scan', {}, { workspace: otherWorkspace })
    assert.equal(otherRead.ok, true, JSON.stringify(otherRead))
    assertConfigFilesUnchanged(await configFileBytesOf(otherWorkspace), otherAfterSave, '无关工作区读写不得提前写退役集')
    const ledgerAfterOther = await readLedgerOf(workspace)
    assert.deepEqual(ledgerAfterOther.retiredIds, [], '无关工作区读取不得提前把待写退役集落进所属工作区')

    // 恢复后:所属工作区下一次被读取才在锁内补写
    const readBack = await service.runAction('scan', {}, { workspace })
    assert.equal(readBack.ok, true, JSON.stringify(readBack))
    const disk = await readLedgerOf(workspace)
    assert.ok(
      Array.isArray(disk.retiredIds) && disk.retiredIds.includes(configId),
      `恢复后下一次读取 retiredIds 应含 ${configId},实际 ${JSON.stringify(disk.retiredIds)}`,
    )
  })
})
