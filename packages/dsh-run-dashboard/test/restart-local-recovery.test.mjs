// 宿主重启恢复:目标类型随启动身份落盘;只有本地直接运行的任务按句柄丢失收口。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRunStore } from '../src/lib/run-store.mjs'
import { readRuns, runsPathOf, writeRuns } from '../src/lib/runs-store.mjs'

const STARTED = '2026-01-02T03:04:05.000Z'

const recordOf = (runId, over = {}) => ({
  runId,
  configId: `config-${runId}`,
  workspace: '/work/a',
  state: 'running',
  runSeq: 2,
  cleared: true,
  startedAt: STARTED,
  queued: false,
  ...over,
})

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-local-recovery-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('目标类型:按启动身份落盘与回灌,身份不符时不沿用', async () => {
  await withDir(async (dir) => {
    await writeRuns(dir, [
      recordOf('local', { targetType: 'local' }),
      recordOf('remote', { targetType: 'docker-remote', startedAt: '2026-01-02T03:04:06.000Z' }),
    ])
    const raw = JSON.parse(await readFile(runsPathOf(dir), 'utf8'))
    assert.deepEqual(raw.runTargets, [
      { runId: 'local', runSeq: 2, startedAt: STARTED, type: 'local' },
      { runId: 'remote', runSeq: 2, startedAt: '2026-01-02T03:04:06.000Z', type: 'docker-remote' },
    ])
    const read = await readRuns(dir)
    assert.equal(read.ok, true)
    assert.deepEqual(read.records.map(row => [row.runId, row.targetType]), [
      ['local', 'local'],
      ['remote', 'docker-remote'],
    ])

    raw.runTargets[0].runSeq = 3
    await writeFile(runsPathOf(dir), JSON.stringify(raw), 'utf8')
    const stale = await readRuns(dir)
    assert.equal(stale.ok, true)
    assert.equal(stale.records.find(row => row.runId === 'local')?.targetType, undefined, '旧代的目标类型不能贴到新代记录')
  })
})

test('重启恢复:本地直接运行统一 stopped/-1,容器、SSH 与旧记录保持原流程', async () => {
  await withDir(async (dir) => {
    await writeRuns(dir, [
      recordOf('local-running', { targetType: 'local' }),
      recordOf('local-launching', { targetType: 'local', state: 'starting', mainLaunchPending: true }),
      recordOf('local-stopping', { targetType: 'local', state: 'stopping' }),
      recordOf('local-live', { targetType: 'local', state: 'stop-unconfirmed-live', interruptedFrom: 'running' }),
      recordOf('local-cleanup', { targetType: 'local', state: 'stop-unconfirmed-cleanup' }),
      recordOf('local-queued', { targetType: 'local', state: 'building' }),
      recordOf('local-exited', { targetType: 'local', state: 'exited', exitCode: 0 }),
      recordOf('remote-ssh', { targetType: 'ssh' }),
      recordOf('remote-wsl', { targetType: 'wsl-bare' }),
      recordOf('remote-container', { targetType: 'docker-remote', state: 'stopping' }),
      recordOf('legacy-running'),
    ])
    const store = createRunStore({ dataDir: dir })
    const loaded = await store.load()
    assert.equal(loaded.ok, true)
    store.restoreAfterHostRestart()

    for (const runId of ['local-running', 'local-launching', 'local-stopping', 'local-live', 'local-cleanup']) {
      const record = store.byRunId(runId)
      assert.equal(record?.state, 'stopped', `${runId} 应为已停止`)
      assert.equal(record?.exitCode, -1, `${runId} 退出码应为 -1`)
      assert.equal(record?.failureMark, null, `${runId} 不应带失败标记`)
      assert.equal(record?.interruptedFrom, null, `${runId} 应清空中断来源`)
      assert.equal(Object.hasOwn(record, 'mainLaunchPending'), false, `${runId} 不应保留启动标记`)
    }
    assert.equal(store.byRunId('local-queued'), null, '未拉起主命令的准备记录仍删除')
    assert.equal(store.byRunId('local-exited')?.state, 'exited', '已确认终态原样保留')
    for (const runId of ['remote-ssh', 'remote-wsl', 'remote-container', 'legacy-running']) {
      const record = store.byRunId(runId)
      assert.equal(record?.state, 'stop-unconfirmed-live', `${runId} 应保持原未确认流程`)
      assert.equal(record?.interruptedFrom, runId === 'remote-container' ? 'stopping' : 'running')
    }
  })
})

test('按编号回灌:本地直接运行同样直接落 stopped/-1', async () => {
  await withDir(async (dir) => {
    await writeRuns(dir, [recordOf('local-one', { targetType: 'local' })])
    const store = createRunStore({ dataDir: dir })
    const restored = await store.restoreOne({ workspace: '/work/a', runId: 'local-one' })
    assert.equal(restored.ok, true)
    assert.equal(restored.restored, true)
    assert.equal(restored.record?.state, 'stopped')
    assert.equal(restored.record?.exitCode, -1)
  })
})
