// ACC-LIFE-43:同配置重启只留一条记录和一个文件，运行编号切换且新旧输出隔离。
//
// Given 一个真实临时工作区与隔离数据目录里的同一配置记录
// When 使用旧编号请求重启，退出后由新编号接管同一份日志文件
// Then 磁盘上仍只有一条记录、一个日志文件,runSeq 递增,旧代输出从磁盘与日志读取中消失

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { FRAME_KINDS } from '../src/lib/frames.mjs'

const CONFIG_ID = 'life43-restart'
const MARKER_NAME = 'life43-round.txt'
const SCRIPT = [
  "const fs=require('node:fs');",
  `const marker=process.cwd()+'/${MARKER_NAME}';`,
  "const round=fs.existsSync(marker)?'new':'old';",
  "if(round==='old') fs.writeFileSync(marker,'1');",
  "process.stdout.write('LIFE43-'+round+'-'+process.pid+'\\n');",
  "process.on('SIGTERM',()=>process.exit(0));",
  "setInterval(()=>{},1000);",
].join('')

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

const waitFor = async (probe, { tries = 300, gap = 20 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    if ((await probe()) === true) return true
    await delay(gap)
  }
  return false
}

const waitValue = async (probe, { tries = 300, gap = 20 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await probe()
    if (value !== null && value !== undefined) return value
    await delay(gap)
  }
  return null
}

const lineWithPrefix = (lines, prefix) => lines.find((line) => line.text.startsWith(prefix)) ?? null
const pidOf = (text) => Number(/^LIFE43-(?:old|new)-(\d+)$/.exec(text)?.[1] ?? NaN)

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life43-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore, orphanIds: () => [] })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    settingsStore,
    workspaceStore: store,
    timings: () => ({ local: { gracefulMs: 300, forceMs: 1500 } }),
  })
  try {
    await service.init()
    return await fn({ service, store, settingsStore, workspace, dataDir, fake, dir })
  } finally {
    await service.shutdown().catch(() => {})
    await delay(150)
    await safeRm(dir)
  }
}

test('ACC-LIFE-43 同配置重启换编号且只留一条记录和一个文件，日志换代隔离', async () => {
  await withWorkspace(async ({ service, workspace, dataDir }) => {
    const saved = await service.saveConfig({
      workspace,
      configuration: {
        configId: CONFIG_ID,
        label: '生命线重启',
        command: process.execPath,
        args: ['-e', SCRIPT],
        options: { cwd: workspace, env: {} },
        group: null,
        hidden: false,
      },
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))

    const started = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitFor(() => service.recordOf(started.runId)?.state === 'running'), true, '首轮必须进入 running')
    const first = service.recordOf(started.runId)
    assert.equal(first.runSeq, 1, '首轮日志代次为 1')
    assert.equal(first.cleared, true, '首轮已通过清空点')

    const firstPage = await waitValue(async () => {
      const page = await service.readLog({ runId: started.runId })
      const line = page.ok === true ? lineWithPrefix(page.lines, 'LIFE43-old-') : null
      return line === null ? null : { page, line }
    })
    assert.ok(firstPage !== null, '首轮输出必须落到日志文件')
    const oldLine = firstPage.line.text
    const oldPid = pidOf(oldLine)
    assert.ok(Number.isInteger(oldPid) && oldPid > 0, `首轮输出必须带有效 PID: ${oldLine}`)
    assert.equal(firstPage.page.runSeq, 1, '首轮日志读取代次为 1')
    assert.equal(firstPage.page.lines.some((line) => line.text.includes('LIFE43-new-')), false, '首轮读取不能出现新代标记')

    const logFile = logPathIn(dataDir, workspace, CONFIG_ID)
    const frames = []
    const unsubscribe = service.frames.subscribe({ deliver: (frame) => frames.push(frame) })
    try {
      const restarted = await service.restart(started.runId, { workspace })
      assert.equal(restarted.ok, true, JSON.stringify(restarted))
      assert.notEqual(restarted.runId, started.runId)
      assert.equal(restarted.previousRunId, started.runId)
      assert.equal(restarted.state, 'stopping', '受理时进入重启停止段')
      assert.equal(restarted.restartTransaction, 'stopping', '受理时重启事务处于停止段')

      const current = await waitValue(() => {
        const candidate = service.recordOf(restarted.runId)
        if (candidate?.state === 'running' && candidate.runSeq === 2) return candidate
        return null
      })
      assert.ok(current !== null, `重启后必须重新进入 running 并切换代次: ${JSON.stringify(service.recordOf(restarted.runId))}`)
      assert.equal(current.runId, restarted.runId)
      assert.equal(service.recordOf(started.runId), null)
      assert.equal(current.configId, CONFIG_ID)
      assert.equal(current.runSeq, 2, 'runSeq 从 1 递增到 2')
      assert.equal(current.cleared, true, '第二代已通过清空点')
      assert.notEqual(current.startedAt, first.startedAt, '第二代 startedAt 另行记录')

      const secondPage = await waitValue(async () => {
        const page = await service.readLog({ runId: restarted.runId })
        const line = page.ok === true ? lineWithPrefix(page.lines, 'LIFE43-new-') : null
        return line === null ? null : { page, line }
      })
      assert.ok(secondPage !== null, `新代输出必须写入同一日志文件: ${JSON.stringify(await readFile(logFile, 'utf8').catch(() => ''))}`)
      const newLine = secondPage.line.text
      const newPid = pidOf(newLine)
      assert.ok(Number.isInteger(newPid) && newPid > 0, `新代输出必须带有效 PID: ${newLine}`)
      assert.notEqual(newPid, oldPid, '新旧两代必须是不同的进程')
      assert.equal(secondPage.page.runSeq, 2, '日志读取返回新代次')
      assert.equal(secondPage.page.lines.some((line) => line.text.includes(oldLine)), false, '旧代行不能出现在新代读取中')
      assert.equal(secondPage.page.lines.some((line) => line.text === newLine), true, '新代行可见')

      assert.equal((await service.readLog({runId: started.runId})).ok, false)
      const stale = await service.readLog({ runId: restarted.runId, beforeLine: 1, runSeq: 1 })
      assert.equal(stale.ok, false, JSON.stringify(stale))
      assert.equal(stale.code, 'log/invalid-cursor', '旧代游标必须失效')
      assert.equal(stale.runSeq, 2, '失效响应回带当前代次')

      const diskLog = await readFile(logFile, 'utf8')
      assert.equal(diskLog.includes(oldLine), false, '旧代输出必须从磁盘日志中清掉')
      assert.equal(diskLog.includes(newLine), true, '新代输出必须留在同一日志文件')

      const listResult = await service.runAction('list', {}, {})
      assert.equal(listResult.ok, true, JSON.stringify(listResult))
      const rows = listResult.runs.filter((item) => item.configId === CONFIG_ID && item.workspace === workspace)
      assert.equal(rows.length, 1, 'list 只返回同 ID 一条记录')
      assert.equal(rows[0].runId, restarted.runId)
      assert.equal(rows[0].runSeq, 2)

      const runsDoc = JSON.parse(await readFile(join(dataDir, 'runs.json'), 'utf8'))
      const persisted = runsDoc.runs.filter((record) => record.configId === CONFIG_ID && record.workspace === workspace)
      assert.equal(persisted.length, 1, 'runs.json 只留一条同 ID 记录')
      assert.equal(persisted[0].runId, restarted.runId)
      assert.equal(persisted[0].runSeq, 2, '磁盘记录体现新代次')

      const logsDir = join(dataDir, 'logs')
      const logFiles = await readdir(join(logsDir, (await readdir(logsDir))[0]))
      assert.deepEqual(logFiles, [`${CONFIG_ID}.log`], '日志目录只有一个同 ID 文件')

      assert.equal(
        await waitFor(() => frames.some((frame) => frame.kind === FRAME_KINDS.OUTPUT && frame.runId === restarted.runId && frame.runSeq === 2)),
        true,
        `重启后应收到第二代输出帧: ${JSON.stringify(frames.filter((frame) => frame.runId === restarted.runId && frame.kind === FRAME_KINDS.OUTPUT))}`,
      )
      const newFrame = frames.find((frame) => frame.kind === FRAME_KINDS.OUTPUT && frame.runId === restarted.runId && frame.runSeq === 2)
      assert.ok(newFrame !== undefined, '重启后应收到第二代输出帧')
      assert.equal(newFrame.text.includes(newLine), true, '第二代帧携带新输出')
      assert.equal(newFrame.text.includes(oldLine), false, '第二代帧不能携带旧输出')
    } finally {
      unsubscribe()
    }
  })
})
