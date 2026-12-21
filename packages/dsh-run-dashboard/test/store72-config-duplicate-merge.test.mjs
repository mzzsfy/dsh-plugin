// ACC-STORE-72（r24 L727 第 72 项）：
//   1) 同一工作区里同一个 configId 出现两条运行记录：整份运行记录损坏，reason 是 config-duplicate（不是笼统的 store/corrupted）；
//   2) 两个进程（两个 store 实例）各自启动一条不同配置的运行记录，先后落盘，读回后两条都在（按 runId 合并，后写的不覆盖先写的）。
// 只验证这两句；「config-duplicate 之后画面怎么显示」属其他条目，不在此折算。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRunStore } from '../src/lib/run-store.mjs'
import { readRuns, runsPathOf } from '../src/lib/runs-store.mjs'

const logPathOf = (record) => `/logs/${record.runId}.log`

const withDataDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store72-'))
  await mkdir(dir, { recursive: true })
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('ACC-STORE-72 同一 configId 两条记录按 config-duplicate 报全局运行记录损坏', async () => {
  await withDataDir(async (dataDir) => {
    const payload = {
      version: 1,
      runs: [
        { runId: 'r1', configId: 'dup', workspace: '/work/a', state: 'exited', runSeq: 1 },
        { runId: 'r2', configId: 'dup', workspace: '/work/a', state: 'exited', runSeq: 2 },
      ],
    }
    await writeFile(runsPathOf(dataDir), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

    const direct = await readRuns(dataDir)
    assert.equal(direct.ok, false)
    assert.equal(direct.reason, 'config-duplicate')

    const store = createRunStore({ dataDir, logPathOf })
    const loaded = await store.load()
    assert.equal(loaded.ok, false)
    assert.equal(loaded.reason, 'config-duplicate', 'load 要报具体原因 config-duplicate')
    assert.equal(loaded.corrupted, 'config-duplicate')
    const state = store.runsState()
    assert.equal(state.ok, false)
    assert.equal(state.reason, 'config-duplicate', '对外快照也要带 config-duplicate')
  })
})

test('ACC-STORE-72 两个进程各启动一条不同配置的记录，合并后两条都在', async () => {
  await withDataDir(async (dataDir) => {
    // 两个互不共享内存的 store 实例 = 两个宿主进程各自打开同一份 runs.json
    const processA = createRunStore({ dataDir, logPathOf })
    const processB = createRunStore({ dataDir, logPathOf })
    assert.equal((await processA.load()).ok, true)
    assert.equal((await processB.load()).ok, true)

    const a = processA.create({ configId: 'cfg-a', workspace: '/work/a' })
    assert.equal((await processA.persist()).ok, true)

    // B 的 load 发生在 A 落盘之前；它落盘时不许用自己的空快照盖掉 A 的记录
    const b = processB.create({ configId: 'cfg-b', workspace: '/work/a' })
    assert.equal((await processB.persist()).ok, true)

    const disk = JSON.parse(await readFile(runsPathOf(dataDir), 'utf8'))
    const diskIds = disk.runs.map((record) => record.runId).sort()
    assert.deepEqual(diskIds, [a.runId, b.runId].sort(), '磁盘上两条记录都在')
    const diskConfigIds = disk.runs.map((record) => record.configId).sort()
    assert.deepEqual(diskConfigIds, ['cfg-a', 'cfg-b'])

    const loaded = await readRuns(dataDir)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.records.map((record) => record.runId).sort(), [a.runId, b.runId].sort())
  })
})
