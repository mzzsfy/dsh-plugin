// 全局运行记录文件的损坏口径(r24 L85)。
//
// 两份文件的「什么叫损坏」口径一致,只有五点整份算坏:JSON 不合法、顶层不是对象、
// version 比认识的版本新、`runs` 不是数组、同一个 `configId` 有两条及以上。
// 单条记录的字段坏了不算整份损坏 —— 按封闭清单兜底,兜不住的只丢这一条并计数。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RUNS_VERSION, readRuns, runsPathOf, writeRuns } from '../src/lib/runs-store.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const withDataDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-runs-store-'))
  try {
    return await fn(dir)
  } finally {
    await safeRm(dir)
  }
}

const recordOf = (runId, configId, over = {}) => ({
  runId,
  configId,
  state: 'exited',
  runSeq: 1,
  cleared: false,
  workspace: '/repo/app',
  ...over,
})

const writeRaw = (dir, value) => writeFile(runsPathOf(dir), `${JSON.stringify(value, null, 2)}\n`, 'utf8')

test('runs 文件:顶层字段名是 runs,不是 records', async () => {
  await withDataDir(async (dir) => {
    const written = await writeRuns(dir, [recordOf('r1', 'c1')])
    assert.equal(written.ok, true, JSON.stringify(written))
    const disk = JSON.parse(await (await import('node:fs/promises')).readFile(runsPathOf(dir), 'utf8'))
    assert.equal(Array.isArray(disk.runs), true, '按 L85 落盘字段是 runs')
    assert.equal('records' in disk, false, '不再写 records')
    assert.equal(disk.version, RUNS_VERSION)
  })
})

test('runs 文件:单条记录的 runId 不是字符串时只丢这一条并计数', async () => {
  await withDataDir(async (dir) => {
    await writeRaw(dir, { version: RUNS_VERSION, runs: [recordOf('r1', 'c1'), { configId: 'c2', state: 'exited' }] })
    const read = await readRuns(dir)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.records.length, 1, '好记录照常读出来')
    assert.equal(read.droppedCount, 1, '丢掉的那条要计数')
    assert.equal(read.records[0].runId, 'r1')
  })
})

test('runs 文件:runId 重复时保留书写顺序最前的一条,其余只丢这一条', async () => {
  await withDataDir(async (dir) => {
    await writeRaw(dir, { version: RUNS_VERSION, runs: [recordOf('r1', 'c1'), recordOf('r1', 'c2')] })
    const read = await readRuns(dir)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.records.length, 1)
    assert.equal(read.records[0].configId, 'c1', '保留最前的那一条')
    assert.equal(read.droppedCount, 1)
  })
})

test('runs 文件:同一个 configId 有两条及以上时整份坏,reason 为 config-duplicate', async () => {
  await withDataDir(async (dir) => {
    await writeRaw(dir, { version: RUNS_VERSION, runs: [recordOf('r1', 'c1'), recordOf('r2', 'c1')] })
    const read = await readRuns(dir)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'config-duplicate')
  })
})

test('runs 文件:runs 不是数组时整份坏', async () => {
  await withDataDir(async (dir) => {
    await writeRaw(dir, { version: RUNS_VERSION, runs: {} })
    const read = await readRuns(dir)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'store/corrupted')
  })
})

test('runs 文件:version 比认识的版本新时整份坏', async () => {
  await withDataDir(async (dir) => {
    await writeRaw(dir, { version: RUNS_VERSION + 1, runs: [] })
    const read = await readRuns(dir)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'store/corrupted')
  })
})

test('runs 文件:不是合法 JSON 时整份坏', async () => {
  await withDataDir(async (dir) => {
    await writeFile(runsPathOf(dir), '{ 坏的', 'utf8')
    const read = await readRuns(dir)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'store/corrupted')
  })
})

test('runs 文件:不存在时是空列表,不算损坏', async () => {
  await withDataDir(async (dir) => {
    const read = await readRuns(dir)
    assert.equal(read.ok, true)
    assert.deepEqual(read.records, [])
    assert.equal(read.missing, true)
  })
})

test('runs 文件:字段类型不对时按类型兜底,不整份坏', async () => {
  await withDataDir(async (dir) => {
    // state 不认识、runSeq 不是正整数、cleared 不是布尔、startedAt 不是 ISO 时间
    await writeRaw(dir, {
      version: RUNS_VERSION,
      runs: [recordOf('r1', 'c1', { state: '奇怪的态', runSeq: '12', cleared: '是', startedAt: '昨天' })],
    })
    const read = await readRuns(dir)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.records.length, 1, '这一条要留下来,不能整份报坏')
    const record = read.records[0]
    assert.equal(record.state, 'stop-unconfirmed-live', '不认识的状态按停止未确认处理')
    assert.equal(record.cleared, false)
  })
})
